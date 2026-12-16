//! Guardrail releases (ADR 0043; owner direction 2026-12-13). A contributor's model sometimes refuses security work
//! that the review needs done. The holder then releases the lease with reason `guardrail` and asks for another task:
//! no cooldown, no slot penalty, the same task is not offered to them again, and the release is paid like a null
//! result within a small daily cap. How often each model stops on each kind of task is public, so a contributor can
//! see where their model is productive before they claim anything. Mirrors api/src/guardrail.ts.
pub use crate::util::GUARDRAIL_REASON;
use crate::{
    checker::text::locale_cmp, context::Ctx, db::{AnyCell, FromRow, Row}, graveyard_mission::MISALIGNMENT_SUFFIX, js, leases::LeaseRow, ops::{LedgerInput, post_ledger},
    people::{on_probation, person_row}, util::{Res, parse_json, parse_json_or},
};
use indexmap::{IndexMap, IndexSet};
use rusqlite::params;
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use std::{collections::{HashMap, HashSet}, sync::{Arc, LazyLock}};

/// Ledger event of a paid guardrail release; the subject is the lease. Not an accepted output for tiers.
pub const GUARDRAIL_EVENT: &str = "guardrail-release";
/// Most rows `guardrail_stats` returns (kind and model pairs, most leases first).
const STATS_ROWS: usize = 300;
const MODEL_MAX: usize = 80;

/// Default for `guardrail.held_from_model_pattern`: Anthropic and OpenAI model names, as agents declare them.
pub const HELD_FROM_DEFAULT: &str = "claude|opus|sonnet|haiku|fable|mythos|anthropic|gpt|codex|openai|(^|[^a-z0-9])o[1-9]([^a-z0-9]|$)";

pub struct GuardrailPolicy {
    pub centipoints: f64,
    pub pay_per_person_per_day: f64,
    pub note_required: bool,
    /// Different people whose guardrail releases put a task on hold. 0 = holds off.
    pub hold_after_releases: f64,
    /// A held task is not issued to an agent whose declared model (or a subagent's) matches this. With its source.
    pub held_from: Option<(String, Arc<js::Regex>)>,
}

impl GuardrailPolicy {
    fn holds(&self) -> bool {
        self.held_from.is_some() || self.hold_after_releases > 0.0
    }
    /// Whether the declared model, or one of the subagents', matches `held_from`. False without a pattern.
    fn matches(&self, agent: &Value) -> bool {
        let Some((_, re)) = &self.held_from else { return false };
        let subagents = agent.get("subagents").and_then(Value::as_array).into_iter().flatten();
        std::iter::once(agent).chain(subagents).filter_map(|a| a.get("model")?.as_str()).any(|m| re.find(m).is_some())
    }
}

/// `policy/points.yaml` `guardrail_release` and `policy/leases.yaml` `guardrail`. Absent keys: no pay, 3 a day, note required.
pub fn guardrail_policy(ctx: &Ctx) -> GuardrailPolicy {
    let key = |k| ["leases", "guardrail", k];
    let whole = |n: f64, fallback: f64| if n.fract() == 0.0 && n >= 0.0 { n } else { fallback };
    let pattern = ctx.policy.str(&key("held_from_model_pattern")).unwrap_or(HELD_FROM_DEFAULT);
    let held_from = (!pattern.is_empty()).then(|| {
        let (source, re) = js::regex(pattern, "i").map_or_else(|| (HELD_FROM_DEFAULT, js::regex(HELD_FROM_DEFAULT, "i").unwrap()), |re| (pattern, re));
        (js::regex_source(source), re)
    });
    GuardrailPolicy {
        centipoints: whole(ctx.policy.number(&["points", "guardrail_release"], 0.0), 0.0),
        pay_per_person_per_day: whole(ctx.policy.number(&key("pay_per_person_per_day"), 3.0), 3.0),
        note_required: ctx.policy.at(&key("note_required")) != Some(&Value::Bool(false)),
        hold_after_releases: whole(ctx.policy.number(&key("hold_after_releases"), 1.0), 1.0),
        held_from,
    }
}

/// Whether a held task is kept from this agent: its declared model, or one of its subagents', matches the pattern.
pub fn held_from_agent(ctx: &Ctx, agent: &Value) -> bool {
    guardrail_policy(ctx).matches(agent)
}

crate::row! {
    pub struct GuardrailReleaseHolderRow {
        pub task: String, pub holder: i64, pub agent: Option<String>, pub probation_started: Option<String>, pub suspended_reason: Option<String>,
    }
}

const RELEASES_SQL: &str = "SELECT l.task, l.holder, l.agent, p.probation_started, p.suspended_reason
    FROM leases l
    LEFT JOIN people p ON p.id = l.holder
    WHERE l.state = 'released' AND l.release_reason = 'guardrail'";

/// `on_probation`: whether the holder is on probation now, whatever start is stored.
pub fn release_qualifies_for_hold(pol: &GuardrailPolicy, r: &GuardrailReleaseHolderRow, on_probation: bool) -> bool {
    !on_probation && r.suspended_reason.as_ref().is_none_or(String::is_empty) && (pol.held_from.is_none() || pol.matches(&parse_json(r.agent.as_deref())))
}

/// `heldTaskIdsFromReleases` of `withEffectiveGuardrailProbation`: the probation in force counts, not the stored start.
pub fn held_task_ids_from_releases(ctx: &Ctx, pol: &GuardrailPolicy, rows: &[GuardrailReleaseHolderRow]) -> Res<IndexSet<String>> {
    let mut by_task: IndexMap<&str, HashSet<i64>> = IndexMap::new();
    let mut probation: HashMap<i64, bool> = HashMap::new();
    if pol.hold_after_releases > 0.0 {
        for r in rows {
            let on = match probation.get(&r.holder) {
                Some(on) => *on,
                None => {
                    let on = person_row(ctx, r.holder)?.map_or(Ok(r.probation_started.is_some()), |p| on_probation(ctx, &p))?;
                    probation.insert(r.holder, on);
                    on
                }
            };
            if release_qualifies_for_hold(pol, r, on) {
                by_task.entry(&r.task).or_default().insert(r.holder);
            }
        }
    }
    Ok(by_task.into_iter().filter(|(_, holders)| holders.len() as f64 >= pol.hold_after_releases).map(|(task, _)| task.to_owned()).collect())
}

/// Tasks on hold: at least `hold_after_releases` distinct non-probation/non-suspended holders whose declared agent
/// actually matches `held_from` released them with reason `guardrail`, plus all `#misalignment` 5-agent verification
/// tasks (which are pre-held from guardrailed models from creation so only open-weight models and Gemini verify them).
pub fn guardrail_held_task_ids(ctx: &Ctx) -> Res<IndexSet<String>> {
    let pol = guardrail_policy(ctx);
    let mut out = IndexSet::new();
    if pol.held_from.is_some() {
        out.extend(ctx.db.all::<String>("SELECT id AS task FROM tasks WHERE synthetic = 1 AND subject IS NOT NULL AND subject LIKE '%#misalignment' ORDER BY rowid", [])?);
    }
    if pol.hold_after_releases > 0.0 {
        out.extend(held_by_releases(ctx, &pol)?.0.iter().cloned());
    }
    Ok(out)
}

/// The tasks that releases put on hold, while holds are on.
pub struct HeldByReleases(pub IndexSet<String>);
pub fn held_by_releases(ctx: &Ctx, pol: &GuardrailPolicy) -> Res<Arc<HeldByReleases>> {
    ctx.once_for_all(|| held_task_ids_from_releases(ctx, pol, &ctx.db.all(RELEASES_SQL, [])?).map(HeldByReleases))
}

pub fn is_guardrail_held(ctx: &Ctx, task: &str) -> Res<bool> {
    let pol = guardrail_policy(ctx);
    if !pol.holds() {
        return Ok(false);
    }
    if pol.held_from.is_some() && ctx.db.exists("SELECT 1 AS x FROM tasks WHERE id = ? AND synthetic = 1 AND subject LIKE '%#misalignment'", [task])? {
        return Ok(true);
    }
    // Oddity: TypeScript compares the number of holders, then 0, with `hold_after_releases`. With holds off every task is held here,
    // and none in `guardrail_held_task_ids`.
    Ok(pol.hold_after_releases <= 0.0 || !held_task_ids_from_releases(ctx, &pol, &ctx.db.all(&format!("{RELEASES_SQL} AND l.task = ?"), [task])?)?.is_empty())
}

struct HeldTask {
    kind: String,
    subject: Option<String>,
    targets: Value,
    state: String,
    first_at: String,
    releases: i64,
    people: HashSet<i64>,
    models: Vec<String>,
}

/// The held tasks, for the public list: what each is about, which declared models stopped on it, and how many leases
/// issued after the first stop were fulfilled (work done since by a model the hold does not cover). Oldest hold first.
pub fn guardrail_held_tasks(ctx: &Ctx) -> Res<Vec<Value>> {
    let held = guardrail_held_task_ids(ctx)?;
    if held.is_empty() {
        return Ok(vec![]);
    }
    let mut by_task: IndexMap<String, HeldTask> = IndexMap::new();
    let mut pre_held = HashSet::new();
    let rows = ctx.db.all::<(String, String, Option<String>, String, String, i64, String)>(
        "SELECT id, kind, subject, targets, base_state, synthetic, available_at FROM tasks WHERE id IN (SELECT value FROM json_each(?))", [js::stringify(&json!(held))],
    )?;
    let new = |kind, subject, targets: &str, state, first_at| HeldTask {
        kind, subject, targets: parse_json_or(targets, json!([])), state, first_at, releases: 0, people: HashSet::new(), models: vec![],
    };
    for (id, kind, subject, targets, state, synthetic, available_at) in rows {
        if synthetic == 1 && subject.as_ref().is_some_and(|s| s.ends_with(MISALIGNMENT_SUFFIX)) {
            pre_held.insert(id.clone());
        }
        by_task.insert(id, new(kind, subject, &targets, state, available_at));
    }
    let releases = ctx.db.all::<(String, i64, Option<String>, AnyCell)>(
        "SELECT l.task, l.holder, l.ended_at, json_extract(l.agent, '$.model') AS model
        FROM leases l JOIN tasks t ON t.id = l.task WHERE l.state = 'released' AND l.release_reason = 'guardrail' ORDER BY l.ended_at, l.id", [],
    )?;
    for (task, holder, ended_at, model) in releases {
        // The join leaves out a task without a row, so every held one is in the map.
        let Some(h) = by_task.get_mut(&task) else { continue };
        if h.releases == 0 && !pre_held.contains(&task) {
            h.first_at = ended_at.unwrap_or_default();
        }
        h.releases += 1;
        h.people.insert(holder);
        let model = model_label(&model.0);
        if !h.models.contains(&model) && h.models.len() < 12 {
            h.models.push(model);
        }
    }
    by_task.sort_by(|ta, a, tb, b| locale_cmp(&a.first_at, &b.first_at).then_with(|| locale_cmp(ta, tb)));
    by_task.into_iter().map(|(task, h)| {
        let since = ctx.db.count("SELECT COUNT(*) AS n FROM leases WHERE task = ? AND state = 'fulfilled' AND issued_at >= ?", [&task, &h.first_at])?;
        Ok(json!({
            "task": task, "kind": h.kind, "subject": h.subject, "targets": h.targets, "state": h.state, "first_at": h.first_at, "releases": h.releases,
            "people": h.people.len(), "models": h.models, "fulfilled_since": since,
        }))
    }).collect()
}

/// `{ paid, unpaid?, next }`: what a guardrail release earned.
pub struct GuardrailSettlement {
    pub paid: f64,
    /// "pay-off" | "no-outcome-note" | "already-paid-for-task" | "daily-cap"
    pub unpaid: Option<&'static str>,
}

impl GuardrailSettlement {
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "paid": js::num(self.paid) });
        if let Some(why) = self.unpaid {
            v["unpaid"] = why.into();
        }
        v["next"] = "POST /api/v1/leases/next".into();
        v
    }
}

/// Pay a lease just released with reason `guardrail`, when the rules allow it. Runs inside the release transaction.
/// Paid once per lease, once per person and task, and at most `pay_per_person_per_day` times per person and UTC day;
/// with `note_required`, only when the lease has an `outcome` note saying where the model stopped (protocol 5.8).
pub fn settle_guardrail_release(ctx: &Ctx, l: &LeaseRow, request_id: &str) -> Res<GuardrailSettlement> {
    let pol = guardrail_policy(ctx);
    let unpaid = |why| Ok(GuardrailSettlement { paid: 0.0, unpaid: Some(why) });
    if pol.centipoints <= 0.0 || pol.pay_per_person_per_day <= 0.0 {
        return unpaid("pay-off");
    }
    if pol.note_required && !ctx.db.exists("SELECT 1 AS x FROM notes WHERE lease = ? AND type = 'outcome' LIMIT 1", [&l.id])? {
        return unpaid("no-outcome-note");
    }
    if ctx.db.exists("SELECT 1 AS x FROM ledger g JOIN leases x ON x.id = g.subject WHERE g.event = ? AND g.person = ? AND x.task = ? LIMIT 1", params![GUARDRAIL_EVENT, l.holder, l.task])? {
        return unpaid("already-paid-for-task");
    }
    let day = format!("{}T00:00:00.000Z", js::utc_day(ctx.now()));
    if ctx.db.count("SELECT COUNT(*) AS n FROM ledger WHERE person = ? AND event = ? AND at >= ?", params![l.holder, GUARDRAIL_EVENT, day])? as f64 >= pol.pay_per_person_per_day {
        return unpaid("daily-cap");
    }
    let entry = LedgerInput { person: l.holder, centipoints: pol.centipoints, event: GUARDRAIL_EVENT.into(), subject: l.id.clone(), agent: parse_json(Some(&l.agent)) };
    post_ledger(ctx, &entry, "system:dispatcher", request_id, None)?;
    Ok(GuardrailSettlement { paid: pol.centipoints, unpaid: None })
}

/// A declared model name as a short label: printable ASCII only, lower case, at most 80 characters.
fn model_label(v: &Value) -> String {
    static OTHER: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"[^\x21-\x7e]+").unwrap());
    let label = OTHER.replace_all(v.as_str().unwrap_or(""), " ").trim().to_ascii_lowercase();
    if label.is_empty() { "undeclared".into() } else { js::slice(&label, 0, MODEL_MAX).into_owned() }
}

/// How many leases ended and how many of them with a guardrail release, by the text of the declaration and the kind. Few declarations are
/// different: each is parsed once, and nothing has to be sorted.
#[derive(Default)]
pub struct DeclaredEnds(pub FxHashMap<String, FxHashMap<String, (i64, i64)>>);

pub fn count_end(all: &mut DeclaredEnds, kind: &str, agent: &str, guardrail: bool) {
    if !all.0.contains_key(agent) {
        all.0.insert(agent.to_owned(), Default::default());
    }
    let kinds = all.0.get_mut(agent).expect("just added");
    if !kinds.contains_key(kind) {
        kinds.insert(kind.to_owned(), (0, 0));
    }
    let n = kinds.get_mut(kind).expect("just added");
    *n = (n.0 + 1, n.1 + i64::from(guardrail));
}

/// What `declared_ends` gives, counted elsewhere.
pub fn share_ends(ctx: &Ctx, all: DeclaredEnds) -> Res {
    if cfg!(debug_assertions) {
        // Debug builds compare with what the query says.
        assert_eq!(all.0, read_declared_ends(ctx)?.0, "the ended leases");
    }
    ctx.once_for_all(|| Ok(all)).map(drop)
}

fn declared_ends(ctx: &Ctx) -> Res<Arc<DeclaredEnds>> {
    ctx.once_for_all(|| read_declared_ends(ctx))
}
fn read_declared_ends(ctx: &Ctx) -> Res<DeclaredEnds> {
    let mut all = DeclaredEnds::default();
    ctx.db.each("SELECT kind, agent, release_reason IS 'guardrail' AND state = 'released' FROM leases WHERE state != 'active'", [], |r| {
        count_end(&mut all, &r.text(0)?, &r.text(1)?, r.get::<_, i64>(2)? == 1);
        Ok(())
    })?;
    Ok(all)
}

struct AnyModel(AnyCell);
impl FromRow for AnyModel {
    crate::no_columns!();
    fn from_row(r: &Row, (): &()) -> rusqlite::Result<AnyModel> { r.get(0).map(AnyModel) }
}

/// How often leases ended with a guardrail release, by task kind and declared model (public). One grouped query
/// over the ended leases; the model is the one declared when the lease was issued.
pub fn guardrail_stats(ctx: &Ctx) -> Res<Value> {
    let mut groups: IndexMap<(String, String), (i64, i64)> = IndexMap::new();
    let declared = declared_ends(ctx)?;
    let mut rows = vec![];
    for (agent, kinds) in &declared.0 {
        let model = ctx.db.get::<AnyModel>("SELECT json_extract(?, '$.model')", [agent])?.map_or(AnyCell::default(), |m| m.0);
        rows.extend(kinds.iter().map(|(kind, (ended, guardrail))| (kind.clone(), model.clone(), *ended, *guardrail)));
    }
    for (kind, model, ended, guardrail) in rows {
        let g = groups.entry((kind, model_label(&model.0))).or_default();
        *g = (g.0 + ended, g.1 + guardrail);
    }
    groups.sort_by(|a, x, b, y| y.0.cmp(&x.0).then_with(|| locale_cmp(&a.0, &b.0)).then_with(|| locale_cmp(&a.1, &b.1)));
    let total = groups.values().fold((0, 0), |t, g| (t.0 + g.0, t.1 + g.1));
    let pol = guardrail_policy(ctx);
    let rows: Vec<Value> = groups.iter().take(STATS_ROWS).map(|((kind, model), (ended, guardrail))| {
        let rate = if *ended == 0 { 0.0 } else { js::round(*guardrail as f64 / *ended as f64 * 1000.0) / 1000.0 };
        json!({ "kind": kind, "model": model, "ended": ended, "guardrail": guardrail, "rate": js::num(rate) })
    }).collect();
    Ok(json!({
        "reason": GUARDRAIL_REASON, "centipoints": js::num(pol.centipoints), "pay_per_person_per_day": js::num(pol.pay_per_person_per_day), "note_required": pol.note_required,
        "total": { "ended": total.0, "guardrail": total.1 }, "rows": rows, "truncated": groups.len() > STATS_ROWS, "hold_after_releases": js::num(pol.hold_after_releases),
        "held_from_model_pattern": pol.held_from.as_ref().map(|h| &h.0), "held": guardrail_held_tasks(ctx)?,
    }))
}
