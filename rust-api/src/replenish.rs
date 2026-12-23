//! Refilling the question pool (ADR 0040; owner direction 2026-12-13). When fewer than `replenish.low_water` question
//! tasks can be issued, the API opens "question sourcing" tasks, enough to bring the pool back to `replenish.target`.
//! A sourcing task is a lead-research task (no new task kind, so the signed protocol is untouched) whose subject is
//! `<area>#sourcing`: one holder lists up to `questions_per_task` new security questions about one little-explored
//! part of SHRINCS. The holder sends them through POST /api/v1/questions with the lease attached. Each question that
//! passes the duplicate check becomes a question task at once: no pull request, no file. The lease ends when the batch
//! is in, or when the holder says the part has no more questions (POST /api/v1/leases/:id/sourcing-done).
//! Everything here is rebuilt from the audit log: `task.synthesize` carries the task text, `question.ask` the
//! questions (their subject names the lease), `task.state`, `lease.fulfill` and `ledger.post` the rest.
use crate::mirror_feedback::mirror_learning_index;
use crate::{
    audit::{AuditInput, append_audit},
    checker::{
        follow_ups::{PreparedSimilarity, follow_up_leads, follow_up_policy},
        knowledge_web::{DigestShardPlan, KnowledgeAtlas, WebRecordInput, compute_inputs_merkle_root, plan_digest_shards, record_content_sha256},
        locus::classify_target_id_stratum,
        model::{RecordFile, RepoContent, Stratum},
        replenish::{Area, AreaMention, ReplenishPolicy, SourcingLeaseHistory, batch_pay, pick_area, plain_question_issue, rank_areas, replenish_policy, sourcing_lease_blocks_area, sourcing_tasks_needed},
        window::window_area,
    },
    context::Ctx, controls::paused_scopes, db::{Args, Db}, js, ops::{LedgerInput, post_ledger},
    tasks::{
        ANSWERABLE_KINDS, DIGEST_IMPORTED, SlotCounts, SynthSpec, Restore, TaskRow, all_slot_counts, answered_or_pending_task_ids, digest_arrived, digest_fingerprint,
        digest_task_input_root, ensure_synthetic, live_state, published_digests, task_row, withheld_sets,
    },
    util::{ApiError, Category, Ms, Object, Res, fail, invalid, not_found, parse_json, strings}, window::{backlog_count, task_window, with_placement},
};
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::params;
use serde_json::{Value, json};
use std::{collections::{HashMap, HashSet}, sync::{Arc, LazyLock}};

/// Synthetic-task subject suffix of a question-sourcing task: `<area node ID>#sourcing`.
pub const SOURCING_SUFFIX: &str = "#sourcing";
/// Subject suffix of a task that asks for a knowledge-web digest.
pub const DIGEST_SUFFIX: &str = "#digest";
/// Web-digest schema ceiling and the largest membership `digest_assignment` accepts.
pub const DIGEST_PACKET_INPUTS_MAX: usize = 100;
/// Exact `compute_inputs_merkle_root` tuple lines, sorted and bounded to the digest schema ceiling.
pub fn digest_input_tuple_lines(inputs: &[WebRecordInput]) -> Vec<String> {
    let mut lines: Vec<String> = inputs
        .iter()
        .map(|r| format!("{}|{}|{}|{}", r.id, r.sha256, r.state, r.severity.as_deref().unwrap_or("")))
        .collect();
    lines.sort_by(|a, b| js::cmp(a, b));
    lines.truncate(DIGEST_PACKET_INPUTS_MAX);
    lines
}
/// Compact bounded metadata in the digest task packet so a curator can recompute the assigned inputs root.
pub fn digest_packet_metadata(inputs: &[WebRecordInput]) -> String {
    let lines = digest_input_tuple_lines(inputs);
    let omitted = inputs.len().saturating_sub(lines.len());
    let tail = if omitted > 0 { format!("; +{omitted} more inputs omitted") } else { String::new() };
    format!(
        "Digest input tuples for inputs_merkle_root (id|sha256|state|severity; blank severity means none): {}{tail}.",
        lines.join("; "),
    )
}
/// Audit reasons (`task.state`, open to done) of a closed sourcing or digest task. A rebuild replays them.
pub const SOURCING_COMPLETE: &str = "sourcing-complete";
pub const SOURCING_EXHAUSTED: &str = "sourcing-exhausted";
pub const SOURCING_NOT_NEEDED: &str = "sourcing-not-needed";
pub const SOURCING_OFF: &str = "sourcing-off";
pub const DIGEST_FRESH: &str = "digest-fresh";
pub const DIGEST_OFF: &str = "digest-off";
pub const DIGEST_CHANGED: &str = "digest-inputs-changed";
pub const SOURCING_CLOSE_REASONS: [&str; 7] = [SOURCING_COMPLETE, SOURCING_EXHAUSTED, SOURCING_NOT_NEEDED, SOURCING_OFF, DIGEST_FRESH, DIGEST_OFF, DIGEST_CHANGED];
/// `implementer_entries.subject` of a question sent under a sourcing lease: `sourcing:<lease ID>`.
pub const SOURCED_SUBJECT_PREFIX: &str = "sourcing:";

fn is_sourcing_fields(synthetic: i64, kind: &str, subject: Option<&str>) -> bool {
    synthetic == 1 && kind == "lead-research" && subject.is_some_and(|s| s.ends_with(SOURCING_SUFFIX))
}

pub fn is_sourcing(t: &TaskRow) -> bool {
    is_sourcing_fields(t.synthetic, &t.kind, t.subject.as_deref())
}

/// When the questions of a sourcing lease came in: progress for the stuck-lease rule (they stand in for notes).
pub fn sourcing_progress(ctx: &Ctx, lease: &str) -> Res<Vec<String>> {
    ctx.db.all("SELECT at FROM implementer_entries WHERE kind = 'question' AND subject = ?", [format!("{SOURCED_SUBJECT_PREFIX}{lease}")])
}

crate::row! {
    /// An ended sourcing lease of the caller on the same `<area>#sourcing` scope and baseline as the target task.
    struct SourcingCooldownLease {
        holder: i64, subject: String, baseline: String, state: String, release_reason: Option<String>, ended_at: Option<String>,
    }
}

/// Why this person cannot take a sourcing task now: their caps on holding several and per day, and the per-area
/// cooldown after they completed (fulfilled) or released an already-reported sourcing lease on the same scope.
pub fn sourcing_refusal(ctx: &Ctx, person: i64, t: &TaskRow) -> Res<Option<&'static str>> {
    if !is_sourcing(t) {
        return Ok(None);
    }
    let pol = replenish_policy(&ctx.policy);
    let count = |condition: &str, value: &str| ctx.db.count(
        &format!("SELECT COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE l.holder = ? AND t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ? AND {condition} = ?"),
        params![person, format!("%{SOURCING_SUFFIX}"), value],
    );
    if count("l.state", "active")? as f64 >= pol.per_person_concurrent {
        return Ok(Some("sourcing:concurrent-cap"));
    }
    if count("substr(l.issued_at, 1, 10)", &ctx.now_iso()[..10])? as f64 >= pol.per_person_tasks_per_day {
        return Ok(Some("sourcing:daily-cap"));
    }
    if pol.per_person_area_cooldown_hours.is_finite() && pol.per_person_area_cooldown_hours > 0.0 {
        let Some(subject) = t.subject.as_deref() else { return Ok(None) };
        let leases = ctx.db.all::<SourcingCooldownLease>(
            "SELECT l.holder, pt.subject, pt.baseline, l.state, l.release_reason, l.ended_at FROM leases l JOIN tasks pt ON pt.id = l.task
             WHERE l.holder = ? AND pt.kind = 'lead-research' AND pt.synthetic = 1 AND pt.subject = ? AND pt.baseline = ?
               AND l.state IN ('fulfilled', 'released')",
            params![person, subject, t.baseline],
        )?;
        let now = ctx.now() as f64;
        let blocked = leases.into_iter().any(|l| sourcing_lease_blocks_area(
            &pol,
            &SourcingLeaseHistory {
                holder: l.holder, subject: l.subject, baseline: l.baseline, state: l.state, release_reason: l.release_reason,
                ended_at_ms: l.ended_at.as_deref().and_then(js::parse_date).map(|ms| ms as f64),
            },
            person, subject, &t.baseline, now,
        ));
        if blocked {
            return Ok(Some("sourcing:area-cooldown"));
        }
    }
    Ok(None)
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct ReplenishResult {
    /// False when the pool was counted less than `check_interval_seconds` ago and nothing was done.
    pub ran: bool,
    pub pool: Option<i64>,
    pub opened: Vec<String>,
    pub closed: Vec<String>,
    pub paid: i64,
}

crate::row! {
    /// The columns of a lease that sourcing reads.
    pub struct LeaseLite {
        pub id: String, pub task: String, pub holder: i64, pub state: String, pub issued_at: String, pub agent: String,
    }
}

/// The caller's active sourcing lease, as `sourcing_lease_for` finds it.
#[derive(Clone, Debug)]
pub struct SourcingLease {
    pub lease: LeaseLite,
    pub task: TaskRow,
    /// Node ID of the part the questions are about.
    pub area: String,
    pub pol: ReplenishPolicy,
}

/// Ledger event of the pay for the questions one lease brought (subject: the lease ID). Not an accepted output for tiers.
const QUESTION_BATCH_EVENT: &str = "question-batch";
/// Existing records named in a sourcing task's text; the rest are reached through the coverage tool.
const EXISTING_SHOWN: usize = 15;

fn has_active_lease(ctx: &Ctx, task: &str) -> Res<bool> {
    ctx.db.exists("SELECT 1 AS x FROM leases WHERE task = ? AND state = 'active' LIMIT 1", [task])
}

/// Questions accepted as new under a sourcing task (all its leases).
pub fn sourced_under_task(ctx: &Ctx, task: &str) -> Res<i64> {
    ctx.db.count("SELECT COUNT(*) AS n FROM implementer_entries WHERE kind = 'question' AND subject IN (SELECT ? || id FROM leases WHERE task = ?)", [SOURCED_SUBJECT_PREFIX, task])
}
/// The same under one lease.
pub fn sourced_under_lease(ctx: &Ctx, lease: &str) -> Res<i64> {
    ctx.db.count("SELECT COUNT(*) AS n FROM implementer_entries WHERE kind = 'question' AND subject = ?", [format!("{SOURCED_SUBJECT_PREFIX}{lease}")])
}

// ---- the pool ------------------------------------------------------------------------------------------------------

crate::row! {
    struct IssuableTaskRow {
        id: String,
        kind: String,
        synthetic: i64,
        subject: Option<String>,
        base_state: String,
        slots: f64,
        targets: String,
    }
}

crate::row! {
    struct BacklogStratumRow {
        id: String,
        kind: String,
        synthetic: i64,
        subject: Option<String>,
        targets: String,
    }
}

/// Question tasks the API could issue now, counted up to `cap`: open tasks of a question kind (`lead-research`; sourcing
/// tasks are not questions) that are not paused, have a free slot, no active holder, no answer merged and no answer
/// waiting in an open pull request. This is the strict issue rule of the "no duplicate work" amendment to ADR 0037
/// (`withheld`). A task still inside its start jitter (`available_at`) counts: it is issuable within minutes.
///
/// With the active task window on (ADR 0041) the pool is the active questions that pass this rule plus every question
/// waiting in the backlog: a backlog task is open, untouched and issued as soon as the active set has room, so it is
/// work in hand. Counting the active set alone would open sourcing tasks while thousands of questions wait. The
/// backlog is counted from its index, and only active rows are read one by one.
pub fn issuable_questions(ctx: &Ctx, cap: i64) -> Res<i64> {
    let window = task_window(ctx).enabled;
    let mut n = if window { backlog_count(ctx, &ANSWERABLE_KINDS.map(str::to_owned))? } else { 0 };
    if n >= cap {
        return Ok(cap);
    }
    let paused = paused_scopes(ctx)?;
    if paused.global {
        return Ok(n);
    }
    let slots = all_slot_counts(ctx)?;
    let taken = answered_or_pending_task_ids(ctx)?;
    let mut a = Args::default();
    let sql = format!(
        "SELECT id, kind, synthetic, subject, base_state, slots, targets FROM tasks WHERE base_state = 'open' {} AND kind IN {} ORDER BY id",
        if window { "AND backlog = 0" } else { "" },
        a.list(ANSWERABLE_KINDS.map(str::to_owned)),
    );
    for t in ctx.db.all::<IssuableTaskRow>(&sql, a.params())? {
        if n >= cap {
            break;
        }
        if is_sourcing_fields(t.synthetic, &t.kind, t.subject.as_deref())
            || paused.kinds.contains(&t.kind)
            || paused.tasks.contains(&t.id)
            || taken.answered.contains(&t.id)
            || taken.pending.contains(&t.id)
        {
            continue;
        }
        let counts = slots.get(&t.id).copied().unwrap_or(SlotCounts { active: 0, fulfilled: 0 });
        if counts.active == 0 && live_state(ctx, &t.id, &t.base_state, t.slots, Some(counts), Some(0))? == "open" {
            n += 1;
        }
    }
    Ok(n)
}

/// Issuable questions counted per stratum (active untaken + backlog), so a large wave in one stratum cannot mask
/// starvation in another weighted stratum (#61383).
pub fn issuable_questions_by_stratum(ctx: &Ctx) -> Res<HashMap<Stratum, i64>> {
    let mut by_stratum: HashMap<Stratum, i64> = HashMap::new();
    let paused = paused_scopes(ctx)?;
    if paused.global {
        return Ok(by_stratum);
    }
    let window = task_window(ctx).enabled;
    if window {
        // Backlog rows are counted via `tasks_backlog_kind` with a lean 5-column projection (no title/scope/deliverable blobs).
        let mut a = Args::default();
        let backlog_sql = format!(
            "SELECT id, kind, synthetic, subject, targets FROM tasks INDEXED BY tasks_backlog_kind WHERE base_state = 'open' AND backlog = 1 AND kind IN {}",
            a.list(ANSWERABLE_KINDS.map(str::to_owned)),
        );
        for t in ctx.db.all::<BacklogStratumRow>(&backlog_sql, a.params())? {
            if is_sourcing_fields(t.synthetic, &t.kind, t.subject.as_deref()) || paused.kinds.contains(&t.kind) || paused.tasks.contains(&t.id) {
                continue;
            }
            let area = window_area(&parse_json(Some(&t.targets)));
            *by_stratum.entry(classify_target_id_stratum(&area, &ctx.policy)?).or_default() += 1;
        }
    }
    let slots = all_slot_counts(ctx)?;
    let taken = answered_or_pending_task_ids(ctx)?;
    let mut a = Args::default();
    let sql = format!(
        "SELECT id, kind, synthetic, subject, base_state, slots, targets FROM tasks WHERE base_state = 'open' {} AND kind IN {} ORDER BY id",
        if window { "AND backlog = 0" } else { "" },
        a.list(ANSWERABLE_KINDS.map(str::to_owned)),
    );
    for t in ctx.db.all::<IssuableTaskRow>(&sql, a.params())? {
        if is_sourcing_fields(t.synthetic, &t.kind, t.subject.as_deref()) || paused.kinds.contains(&t.kind) || paused.tasks.contains(&t.id) {
            continue;
        }
        if taken.answered.contains(&t.id) || taken.pending.contains(&t.id) {
            continue;
        }
        let counts = slots.get(&t.id).copied().unwrap_or(SlotCounts { active: 0, fulfilled: 0 });
        if counts.active == 0 && live_state(ctx, &t.id, &t.base_state, t.slots, Some(counts), Some(0))? == "open" {
            let area = window_area(&parse_json(Some(&t.targets)));
            *by_stratum.entry(classify_target_id_stratum(&area, &ctx.policy)?).or_default() += 1;
        }
    }
    Ok(by_stratum)
}

// ---- choosing the part and writing the task -----------------------------------------------------------------------

/// The parts of the subject, least explored first (`rank_areas` over the last imported `main` plus the API's questions).
pub fn ranked_areas(ctx: &Ctx) -> Res<Vec<Area>> {
    let Some(repo) = &ctx.repo else { return Ok(vec![]) };
    // Questions the API holds (ASK-, and implementer focus IMN-) with the records they name, for the count per part.
    let asked = ctx.db.all::<(String, String)>("SELECT id, link FROM implementer_entries WHERE kind IN ('question', 'focus') AND link IS NOT NULL", [])?;
    let asked: Vec<AreaMention> = asked.into_iter().map(|(id, link)| AreaMention { id, targets: link.split(',').map(str::to_owned).collect() }).collect();
    rank_areas(repo, &asked, &ctx.policy, &mirror_learning_index(ctx)?.utility_by_pin_key)
}

fn baseline_of(ctx: &Ctx) -> String {
    ctx.repo.as_ref().map_or("R1", |r| &r.baseline_current).to_owned()
}

/// A sourcing task: plain words for the reader, project identifiers in brackets.
fn sourcing_spec(ctx: &Ctx, pol: &ReplenishPolicy, a: &Area, round: i64) -> SynthSpec {
    let baseline = baseline_of(ctx);
    let per_task = js::number_text(pol.questions_per_task);
    let name = a.label.as_ref().map_or_else(|| a.place.clone(), |l| format!("\"{l}\" ({})", a.place));
    let shown = &a.existing[..a.existing.len().min(EXISTING_SHOWN)];
    let more = a.existing.len() - shown.len();
    let known = if a.existing.is_empty() { "Nothing is recorded about this part yet.".to_owned() } else {
        format!("Already recorded about this part, so do not ask these again: {}{}.", shown.join(", "), if more > 0 { format!(" and {more} more") } else { String::new() })
    };
    let title = format!("List new security questions about {name}");
    let scope = [
        format!("Write up to {per_task} new security questions about one part of SHRINCS: {name}."),
        "Read that part in full first. Each question must be one that a person can settle by reading the text or code, by a calculation or by a test, and whose answer would matter to someone who implements or relies on SHRINCS.".into(),
        "Write each question as a plain, self-contained sentence that a SHRINCS implementer can read without knowing anything about this project: name documents, files and functions the way their reader would, and use no project identifiers in the title or the question.".into(),
        known,
        format!("Records for this part: {id} ({path}), baseline {baseline}. Inspect your work packet's knowledge_context (prior_breaks, prior_holds, graph_nodes) and call the MCP tools \"topic_synthesis\" with {{\"target\": \"{id}\"}} (use \"topic\" only for a TOP-... topic ID or slug) and \"coverage\" with {{\"target\": \"{id}\"}} (plus GET /api/v1/questions) so your questions build on verified invariants and probe unverified specification-conformance or state-transition boundaries.", id = a.id, path = a.path),
        format!("Send each question with POST /api/v1/questions {{\"title\", \"question\", \"why\", \"targets\": [\"{}\", ...], \"lease\": \"<this lease>\"}}. A question that repeats existing work is refused and is not counted or paid. There is no pull request and no file.", a.id),
        format!("The lease ends by itself when {per_task} questions are in. If the part has no more good questions, end it with POST /api/v1/leases/<this lease>/sourcing-done. Follow the section \"When the task asks you to list new questions\" of protocol/templates/lead-research.md."),
    ].join(" ");
    let deliverable = format!("Up to {per_task} new questions sent with POST /api/v1/questions under this lease. No pull request and no file.");
    SynthSpec {
        kind: "lead-research".into(), subject: format!("{}{SOURCING_SUFFIX}", a.id), round, slots: 1.0, min_tier: "T1".into(), track: "general".into(), targets: vec![a.id.clone()],
        // The text names what existed when the task was made; a rebuild restores it from here, not from today's tree.
        audit: object(json!({
            "title": title, "scope": scope, "deliverable": deliverable, "targets": [a.id], "pins": a.pins, "baseline": baseline, "priority": js::num(pol.priority),
        })),
        pins: Some(a.pins.clone()), priority: Some(pol.priority), title, scope: Some(scope), deliverable: Some(deliverable), baseline, ..Default::default()
    }
}

fn object(v: Value) -> Object {
    match v { Value::Object(o) => o, _ => Object::new() }
}

/// A kind of task that a rebuild restores, with what to write when its audit entry lacks it.
struct Restorable {
    kind: &'static str,
    /// The end of its subject. What comes before ends the title.
    suffix: &'static str,
    title: &'static str,
    priority: f64,
    deliverable: fn(&str) -> String,
}

/// Rebuild (REQ-614): the task of a `task.synthesize` entry, unless it exists.
fn restore(ctx: &Ctx, task: &str, data: &Object, of: Restorable) -> Res {
    let Restorable { kind, suffix, title, priority, deliverable } = of;
    let text = |k: &str| data.get(k).filter(|v| !v.is_null()).map(|v| v.as_str().map_or_else(|| js::stringify(v), str::to_owned));
    let number = |k: &str, default: f64| data.get(k).filter(|v| !v.is_null()).map_or(default, |v| js::number_of(Some(v)));
    let subject = text("subject").unwrap_or_default();
    let Some(about) = subject.strip_suffix(suffix) else { return Ok(()) };
    if ctx.db.exists("SELECT id FROM tasks WHERE id = ? LIMIT 1", [task])? {
        return Ok(());
    }
    ensure_synthetic(ctx, &SynthSpec {
        restore: Some(Restore { id: task.into(), available_at: text("available_at").unwrap_or_else(|| ctx.now_iso()) }), kind: kind.into(), round: number("round", 1.0) as i64,
        title: text("title").unwrap_or_else(|| format!("{title} {about}")), slots: number("slots", 1.0), min_tier: "T1".into(), track: "general".into(),
        targets: strings(data.get("targets")), baseline: text("baseline").unwrap_or_else(|| baseline_of(ctx)), pins: Some(strings(data.get("pins"))), priority: Some(number("priority", priority)),
        scope: Some(text("scope").unwrap_or_default()), deliverable: Some(text("deliverable").unwrap_or_else(|| deliverable(about))), subject: subject.clone(), ..Default::default()
    }, "rebuild", "system:rebuild").map(drop)
}

/// Rebuild (REQ-614): a sourcing task is not derivable from the repo, so it is restored from its `task.synthesize` entry.
pub fn restore_sourcing_task(ctx: &Ctx, task: &str, data: &Object) -> Res {
    restore(ctx, task, data, Restorable { kind: "lead-research", suffix: SOURCING_SUFFIX, title: "List new security questions about", priority: 0.0, deliverable: |_| String::new() })
}

/// Rebuild (REQ-614): restore a `<DIG-id>#digest` Knowledge Web synthesis task from its `task.synthesize` audit entry.
pub fn restore_digest_task(ctx: &Ctx, task: &str, data: &Object) -> Res {
    restore(ctx, task, data, Restorable { kind: "graph-curation", suffix: DIGEST_SUFFIX, title: "Synthesize Knowledge Web digest", priority: 52.0, deliverable: |id| format!("web/digests/{id}.md") })
}

// ---- digest tasks --------------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct DigestReplenishResult {
    pub opened: Vec<String>,
    pub closed: Vec<String>,
}

fn digest_atlas(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<Arc<KnowledgeAtlas>> {
    crate::atlas_cache::get_atlas(ctx, repo)
}

fn digests_on(ctx: &Ctx) -> bool {
    ctx.policy.on(&["strata", "synthesis", "auto_dispatch_digests"])
}
/// Whether `replenish_digests` has no atlas to build.
pub fn digest_atlas_ready(ctx: &Ctx) -> Res<bool> {
    let Some(repo) = ctx.repo.as_ref().filter(|_| digests_on(ctx)) else { return Ok(true) };
    crate::atlas_cache::ready(ctx, repo)
}
/// Takes over `fresh`, which was built from this content and these designations a moment ago, or builds one.
pub fn prepare_digest_atlas(ctx: &Ctx, fresh: Option<Arc<KnowledgeAtlas>>) -> Res {
    let Some(repo) = ctx.repo.as_ref().filter(|_| digests_on(ctx)) else { return Ok(()) };
    match fresh {
        Some(atlas) => {
            if !crate::atlas_cache::ready(ctx, repo)? {
                crate::atlas_cache::store_atlas(ctx, repo, atlas)?;
            }
            Ok(())
        }
        None => crate::atlas_cache::get_atlas(ctx, repo).map(drop),
    }
}

fn next_round(ctx: &Ctx, kind: &str, subject: &str) -> Res<i64> {
    Ok(ctx.db.count("SELECT MAX(subject_round) AS m FROM tasks WHERE synthetic = 1 AND kind = ? AND subject = ?", [kind, subject])? + 1)
}

fn task_of_round(ctx: &Ctx, kind: &str, subject: &str, round: i64) -> Res<Option<String>> {
    ctx.db.get("SELECT id FROM tasks WHERE synthetic = 1 AND kind = ? AND subject = ? AND subject_round = ? LIMIT 1", params![kind, subject, round])
}

crate::row! {
    struct DigestTask {
        id: String, subject: Option<String>, base_state: String, scope: String, scope_by_maintainer: i64,
        /// The data of its first `task.synthesize` entry.
        synthesis_data: Option<String>,
    }
}

impl DigestTask {
    fn shard(&self) -> &str {
        self.subject.as_deref().and_then(|s| s.strip_suffix(DIGEST_SUFFIX)).unwrap_or("")
    }
}

/// Keep paused assignments and merged-but-not-yet-imported digests reserved. A stale import after pr.merged
/// can record task.answered before the merged web-digest file actually arrives in ctx.repo. Once an import has seen the
/// file (DIGEST_IMPORTED), removing it frees the records for a replacement.
fn digest_assignments(ctx: &Ctx) -> Res<Vec<DigestTask>> {
    let mut rows = ctx.db.all::<DigestTask>(
        "SELECT t.id, t.subject, t.base_state, t.scope, t.scope_by_maintainer,
        (SELECT data FROM audit WHERE object = t.id AND op = 'task.synthesize' ORDER BY seq LIMIT 1) AS synthesis_data
        FROM tasks t WHERE kind = 'graph-curation' AND synthetic = 1 AND subject LIKE ?
        AND (base_state IN ('open', 'paused') OR (
          base_state = 'done'
          AND (SELECT json_extract(data, '$.rule') FROM audit WHERE object = t.id AND op = 'task.state' ORDER BY seq DESC LIMIT 1) = 'answered-merged'
          AND NOT EXISTS (SELECT 1 FROM audit WHERE object = t.id AND op = ?)
          AND NOT EXISTS (
            SELECT 1 FROM tasks later
            WHERE later.synthetic = 1 AND later.kind = 'graph-curation'
              AND later.subject = t.subject AND later.subject_round > t.subject_round
          )
        )) ORDER BY id", [&format!("%{DIGEST_SUFFIX}"), DIGEST_IMPORTED],
    )?;
    if let Some(repo) = &ctx.repo {
        let digests = published_digests(repo);
        rows.retain(|t| t.base_state != "done" || !digest_arrived(t.synthesis_data.as_deref(), t.subject.as_ref().and_then(|s| digests.get(s)).copied()));
    }
    Ok(rows)
}

/// What a digest task was made from.
struct DigestAssignment {
    ids: Vec<String>,
    root: String,
}

/// Older audit entries have only the exact, server-generated task scope. Never parse contributor prose.
fn digest_assignment(t: &DigestTask) -> Option<DigestAssignment> {
    static ROOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"inputs_merkle_root: "([0-9a-f]{64})""#).unwrap());
    static IDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Member records: ([^.]+)\.").unwrap());
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:FND|GRV)-[0-9]{6,}$").unwrap());
    if t.scope_by_maintainer == 0 {
        return None;
    }
    let data = parse_json(t.synthesis_data.as_deref());
    let root = match data.get("inputs_merkle_root").filter(|v| !v.is_null()) {
        Some(v) => v.as_str()?.to_owned(),
        None => ROOT.captures(&t.scope)?[1].to_owned(),
    };
    let ids = match data.get("record_ids").filter(|v| !v.is_null()) {
        Some(v) => v.as_array()?.iter().map(|id| id.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()?,
        None => IDS.captures(&t.scope)?[1].split(", ").map(str::to_owned).collect(),
    };
    let hash = root.len() == 64 && root.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let distinct = ids.iter().collect::<HashSet<_>>().len() == ids.len();
    (hash && (1..=100).contains(&ids.len()) && ids.iter().all(|id| ID.is_match(id)) && distinct).then_some(DigestAssignment { ids, root })
}

/// Digest tasks that may not be closed: those that are held, reserved, in review or paused.
/// Consult the same live reservations, leases and pending submissions as dispatch, inside
/// the write transaction. Only load the sets if a task is actually eligible for retirement.
#[derive(Default)]
struct Protected(Option<HashSet<String>>);

impl Protected {
    fn can_close(&mut self, ctx: &Ctx, t: &DigestTask) -> Res<bool> {
        if t.base_state != "open" {
            return Ok(false);
        }
        if self.0.is_none() {
            let sets = withheld_sets(ctx, answered_or_pending_task_ids(ctx)?)?;
            // A pause on this task ID would not follow a replacement into the next round.
            self.0 = Some(sets.held.iter().chain(sets.in_review.iter()).cloned().chain(paused_scopes(ctx)?.tasks).collect());
        }
        Ok(!self.0.as_ref().is_some_and(|p| p.contains(&t.id)))
    }
}

struct PlannedDigestClose {
    task_id: String,
    reason: &'static str,
    shard_id: String,
}

struct PlannedDigestOpen {
    shard_id: String,
    stratum: Stratum,
    subject: String,
    targets: Vec<String>,
    title: String,
    deliverable: String,
    scope: String,
    record_ids: Vec<String>,
    merkle_root: String,
    prior_digest: Option<String>,
    baseline: String,
    priority: f64,
}

struct DigestPlan {
    closes: Vec<PlannedDigestClose>,
    opens: Vec<PlannedDigestOpen>,
}

fn plan_digests_on_reader(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<DigestPlan> {
    let key = |k| ["strata", "synthesis", k];
    let atlas = digest_atlas(ctx, repo)?;
    let setting = |k, default| ctx.policy.at(&key(k)).and_then(Value::as_f64).unwrap_or(default);
    let (max_open, priority) = (setting("max_open_digest_tasks", 8.0), setting("digest_priority", 52.0));
    let baseline = &repo.baseline_current;
    let raw: HashMap<&str, &RecordFile> = repo.findings.iter().map(|b| &b.finding).chain(&repo.graveyard).map(|r| (r.id(), &**r)).collect();
    let exact_inputs = |p: &DigestShardPlan| -> Option<(Vec<WebRecordInput>, String)> {
        let inputs = p.record_ids.iter().map(|id| {
            let fact = atlas.records.get(id)?;
            let sha256 = if fact.sha256.is_empty() { record_content_sha256(raw.get(id.as_str())?) } else { fact.sha256.clone() };
            Some(WebRecordInput { id: id.clone(), sha256, state: fact.state.clone(), severity: fact.severity.clone().filter(|s| !s.is_empty()) })
        }).collect::<Option<Vec<_>>>()?;
        let root = p.inputs_merkle_root.clone().filter(|r| !r.is_empty()).unwrap_or_else(|| compute_inputs_merkle_root(&inputs));
        Some((inputs, root))
    };
    let mut protected = Protected::default();
    let assignments: Vec<(DigestTask, Option<DigestAssignment>)> = digest_assignments(ctx)?.into_iter().map(|t| { let a = digest_assignment(&t); (t, a) }).collect();
    let taken = answered_or_pending_task_ids(ctx)?;
    let prior = ctx.db.all::<(String, String, String, String)>(
        "SELECT t.id, t.subject, t.title, t.scope FROM tasks t
      WHERE t.kind = 'graph-curation' AND t.synthetic = 1 AND t.subject LIKE ?
        AND NOT EXISTS (SELECT 1 FROM audit WHERE object = t.id AND op = ?)
      ORDER BY t.id", [&format!("%{DIGEST_SUFFIX}"), DIGEST_IMPORTED],
    )?;
    let settled: HashSet<(String, String)> = prior.into_iter().filter(|t| taken.answered.contains(&t.0) || taken.pending.contains(&t.0))
        .filter_map(|(_, subject, title, scope)| Some((subject.strip_suffix(DIGEST_SUFFIX)?.to_owned(), digest_task_input_root(&title, &scope)?))).collect();
    let reserved: IndexMap<String, Vec<String>> = assignments.iter().map(|(t, a)| (t.shard().to_owned(), a.as_ref().map(|a| a.ids.clone()).unwrap_or_default())).collect();
    let mut plans = plan_digest_shards(&atlas, &reserved)?;
    let plan_by_id: HashMap<&str, &DigestShardPlan> = plans.iter().map(|p| (p.shard_id.as_str(), p)).collect();
    let mut still_open: HashSet<String> = HashSet::new();
    let mut busy: HashSet<String> = HashSet::new();
    let mut unknown: Vec<&str> = vec![];
    let mut active = 0;
    let mut closes = vec![];
    for (t, assignment) in &assignments {
        let plan = plan_by_id.get(t.shard()).filter(|p| {
            p.fresh || assignment.as_ref().is_some_and(|a| p.blocked_reason.is_some() || exact_inputs(p).map(|(_, root)| root).as_ref() != Some(&a.root))
        });
        if let Some(p) = plan && protected.can_close(ctx, t)? {
            closes.push(PlannedDigestClose {
                task_id: t.id.clone(),
                reason: if p.fresh { DIGEST_FRESH } else { DIGEST_CHANGED },
                shard_id: t.shard().to_owned(),
            });
            continue;
        }
        active += i64::from(t.base_state == "open" || t.base_state == "paused");
        still_open.insert(t.shard().to_owned());
        match assignment { Some(a) => busy.extend(a.ids.iter().cloned()), None => unknown.push(t.shard()) }
    }
    let mut opens = vec![];
    if (active as f64) < max_open {
        plans.sort_by_key(|p| {
            if reserved.contains_key(&p.shard_id) { 0 } else if atlas.web_freshness.get(&p.shard_id).is_some_and(|f| f.needs_refresh) { 1 } else { 2 }
        });
        for p in &plans {
            if active as f64 >= max_open {
                break;
            }
            if p.blocked_reason.is_some() || p.fresh || still_open.contains(&p.shard_id) {
                continue;
            }
            if unknown.iter().any(|id| id.starts_with(&format!("DIG-{}-", p.stratum))) || p.record_ids.iter().any(|id| busy.contains(id)) {
                continue;
            }
            let Some((inputs, merkle_root)) = exact_inputs(p) else { continue };
            if settled.contains(&(p.shard_id.clone(), merkle_root.clone())) {
                continue;
            }
            let targets: Vec<String> = Some(p.primary_anchor.clone()).filter(|a| atlas.curated_node_ids.contains(a)).into_iter().collect();
            let subject = format!("{}{DIGEST_SUFFIX}", p.shard_id);
            let prior_digest = repo.nodes.iter().find(|n| n.id() == p.shard_id).map(|n| digest_fingerprint(n));
            let refresh = p.existing_digest_id.is_some();
            let title = format!("{} Knowledge Web digest {} ({})", if refresh { "Refresh" } else { "Synthesize" }, p.shard_id, p.stratum);
            let deliverable = format!("web/digests/{}.md", p.shard_id);
            let scope = [
                format!(
                    "{} the Knowledge Web digest {deliverable} (type: \"web-digest\", stratum: \"{}\", inputs_merkle_root: \"{merkle_root}\") covering {} merged swarm records.",
                    if refresh { "Refresh" } else { "Write" }, p.stratum, p.record_ids.len(),
                ),
                format!("Member records: {}.", p.record_ids.join(", ")),
                digest_packet_metadata(&inputs),
                "Inspect each member record in your clone or via MCP (`get`, `topic_synthesis`), then synthesize them in neutral specification-conformance and invariant-verification language (avoid offensive terms like 'vulnerability' or 'exploit').".into(),
                "Include sections `## Scope`, `## Confirmed discrepancies` (every bullet citing `[FND-...]`), `## Verified invariants` (every bullet citing `[GRV-...]` or `[COV-...]`, stating the exact assumptions under which the invariant held), and `## Unverified boundaries` (open edge conditions for future leases). Follow protocol/templates/graph-curation.md.".into(),
            ].join(" ");
            still_open.insert(p.shard_id.clone());
            busy.extend(p.record_ids.iter().cloned());
            active += 1;
            opens.push(PlannedDigestOpen {
                shard_id: p.shard_id.clone(),
                stratum: p.stratum,
                subject,
                targets,
                title,
                deliverable,
                scope,
                record_ids: p.record_ids.clone(),
                merkle_root,
                prior_digest,
                baseline: baseline.clone(),
                priority,
            });
        }
    }
    Ok(DigestPlan { closes, opens })
}

/// Closed-loop Knowledge Web synthesis: automatically open `graph-curation` tasks (`<DIG-id>#digest`) for deterministic
/// shards (`plan_digest_shards`) that have at least `min_records_per_digest` findings/graveyard records and either lack
/// an authored `web/digests/<DIG-id>.md` or have a stale one (`!fresh`), up to `max_open_digest_tasks`. A generation is
/// the shard's persisted `inputs_merkle_root`: an answered or in-review task suppresses only its own generation, while
/// a changed shard mints a new refresh and repeated identical generations do not re-mint (`#41660`).
pub fn replenish_digests(ctx: &Ctx, request_id: &str) -> Res<DigestReplenishResult> {
    replenish_digests_with_reader(ctx, request_id, None)
}

/// Same as [`replenish_digests`], optionally planning closes/opens and SHA-256 input roots on a reader off the writer lock.
pub fn replenish_digests_with_reader(ctx: &Ctx, request_id: &str, reader: Option<&dyn Fn() -> Db>) -> Res<DigestReplenishResult> {
    let mut res = DigestReplenishResult::default();
    let mut protected = Protected::default();
    let key = |k| ["strata", "synthesis", k];
    if !digests_on(ctx) {
        if let Some(make_reader) = reader.filter(|_| !ctx.db.in_transaction() && !ctx.db.is_reader()) {
            let any_closable = ctx.db.released(|| {
                let rctx = ctx.app.ctx(make_reader());
                let mut rprot = Protected::default();
                for t in digest_assignments(&rctx)? {
                    if rprot.can_close(&rctx, &t)? {
                        return Ok(true);
                    }
                }
                Ok(false)
            })?;
            if !any_closable {
                return Ok(res);
            }
        }
        return ctx.db.tx(|| {
            for t in digest_assignments(ctx)? {
                if protected.can_close(ctx, &t)? {
                    close_task(ctx, &t.id, DIGEST_OFF, request_id, json!({}))?;
                    res.closed.push(t.id);
                }
            }
            Ok(res)
        });
    }
    let Some(repo) = &ctx.repo else { return Ok(res) };
    if let Some(make_reader) = reader.filter(|_| !ctx.db.in_transaction() && !ctx.db.is_reader()) {
        let planned = ctx.db.released(|| {
            let rctx = ctx.app.ctx(make_reader());
            let same_repo = rctx.repo.as_ref().is_some_and(|r| Arc::ptr_eq(r, repo));
            if !same_repo || !Arc::ptr_eq(&rctx.policy, &ctx.policy) {
                return Ok(None);
            }
            plan_digests_on_reader(&rctx, repo).map(Some)
        })?;
        if let Some(plan) = planned {
            if plan.closes.is_empty() && plan.opens.is_empty() {
                return Ok(res);
            }
            let setting = |k, default| ctx.policy.at(&key(k)).and_then(Value::as_f64).unwrap_or(default);
            let max_open = setting("max_open_digest_tasks", 8.0);
            return ctx.db.tx(|| with_placement(ctx, || {
                let assignments: Vec<(DigestTask, Option<DigestAssignment>)> = digest_assignments(ctx)?.into_iter().map(|t| { let a = digest_assignment(&t); (t, a) }).collect();
                let by_task_id: HashMap<&str, &DigestTask> = assignments.iter().map(|(t, _)| (t.id.as_str(), t)).collect();
                let mut closed_ids: HashSet<String> = HashSet::new();
                for c in &plan.closes {
                    if let Some(&t) = by_task_id.get(c.task_id.as_str()) && protected.can_close(ctx, t)? {
                        close_task(ctx, &t.id, c.reason, request_id, json!({ "shard_id": c.shard_id }))?;
                        closed_ids.insert(t.id.clone());
                        res.closed.push(t.id.clone());
                    }
                }
                if plan.opens.is_empty() {
                    return Ok(res);
                }
                let mut still_open: HashSet<String> = HashSet::new();
                let mut busy: HashSet<String> = HashSet::new();
                let mut unknown: Vec<&str> = vec![];
                let mut active = 0;
                for (t, assignment) in &assignments {
                    if closed_ids.contains(&t.id) {
                        continue;
                    }
                    active += i64::from(t.base_state == "open" || t.base_state == "paused");
                    still_open.insert(t.shard().to_owned());
                    match assignment { Some(a) => busy.extend(a.ids.iter().cloned()), None => unknown.push(t.shard()) }
                }
                if active as f64 >= max_open {
                    return Ok(res);
                }
                let taken = answered_or_pending_task_ids(ctx)?;
                let prior = ctx.db.all::<(String, String, String, String)>(
                    "SELECT t.id, t.subject, t.title, t.scope FROM tasks t
                  WHERE t.kind = 'graph-curation' AND t.synthetic = 1 AND t.subject LIKE ?
                    AND NOT EXISTS (SELECT 1 FROM audit WHERE object = t.id AND op = ?)
                  ORDER BY t.id", [&format!("%{DIGEST_SUFFIX}"), DIGEST_IMPORTED],
                )?;
                let settled: HashSet<(String, String)> = prior.into_iter().filter(|t| taken.answered.contains(&t.0) || taken.pending.contains(&t.0))
                    .filter_map(|(_, subject, title, scope)| Some((subject.strip_suffix(DIGEST_SUFFIX)?.to_owned(), digest_task_input_root(&title, &scope)?))).collect();
                for p in &plan.opens {
                    if active as f64 >= max_open {
                        break;
                    }
                    if still_open.contains(&p.shard_id)
                        || unknown.iter().any(|id| id.starts_with(&format!("DIG-{}-", p.stratum)))
                        || p.record_ids.iter().any(|id| busy.contains(id))
                        || settled.contains(&(p.shard_id.clone(), p.merkle_root.clone()))
                    {
                        continue;
                    }
                    let round = next_round(ctx, "graph-curation", &p.subject)?;
                    ensure_synthetic(ctx, &SynthSpec {
                        kind: "graph-curation".into(), subject: p.subject.clone(), round, slots: 1.0, min_tier: "T1".into(), track: "general".into(), baseline: p.baseline.clone(), pins: Some(vec![]),
                        priority: Some(p.priority),
                        audit: object(json!({
                            "title": p.title, "scope": p.scope, "deliverable": p.deliverable, "targets": p.targets, "baseline": p.baseline, "priority": js::num(p.priority),
                            "record_ids": p.record_ids, "inputs_merkle_root": p.merkle_root, "prior_digest": p.prior_digest,
                        })),
                        title: p.title.clone(), targets: p.targets.clone(), scope: Some(p.scope.clone()), deliverable: Some(p.deliverable.clone()), ..Default::default()
                    }, request_id, "system:replenish")?;
                    if let Some(id) = task_of_round(ctx, "graph-curation", &p.subject, round)? {
                        res.opened.push(id);
                        still_open.insert(p.shard_id.clone());
                        busy.extend(p.record_ids.iter().cloned());
                        active += 1;
                    }
                }
                Ok(res)
            }));
        }
        // The content or policy changed since this sweep began (a content-sync import put new ones in force): the next sweep plans
        // with them on a reader. Done here instead, on the old ones, all of it held the writer (31.6 s in one sweep, 2026-12-23).
        return Ok(res);
    }
    let atlas = digest_atlas(ctx, repo)?;
    let setting = |k, default| ctx.policy.at(&key(k)).and_then(Value::as_f64).unwrap_or(default);
    let (max_open, priority) = (setting("max_open_digest_tasks", 8.0), setting("digest_priority", 52.0));
    let baseline = &repo.baseline_current;
    let raw: HashMap<&str, &RecordFile> = repo.findings.iter().map(|b| &b.finding).chain(&repo.graveyard).map(|r| (r.id(), &**r)).collect();
    // Hash lazy records only for work being checked or offered. Never substitute a partial membership.
    let exact_inputs = |p: &DigestShardPlan| -> Option<(Vec<WebRecordInput>, String)> {
        let inputs = p.record_ids.iter().map(|id| {
            let fact = atlas.records.get(id)?;
            let sha256 = if fact.sha256.is_empty() { record_content_sha256(raw.get(id.as_str())?) } else { fact.sha256.clone() };
            Some(WebRecordInput { id: id.clone(), sha256, state: fact.state.clone(), severity: fact.severity.clone().filter(|s| !s.is_empty()) })
        }).collect::<Option<Vec<_>>>()?;
        let root = p.inputs_merkle_root.clone().filter(|r| !r.is_empty()).unwrap_or_else(|| compute_inputs_merkle_root(&inputs));
        Some((inputs, root))
    };
    ctx.db.tx(|| {
        // Read reservations inside the same write transaction as the slot count and allocations.
        let assignments: Vec<(DigestTask, Option<DigestAssignment>)> = digest_assignments(ctx)?.into_iter().map(|t| { let a = digest_assignment(&t); (t, a) }).collect();
        // Only an answered or in-review prior digest task for the same shard generation settles that generation. Tasks
        // whose published digest was already imported stay replaceable when the file is later removed.
        let taken = answered_or_pending_task_ids(ctx)?;
        let prior = ctx.db.all::<(String, String, String, String)>(
            "SELECT t.id, t.subject, t.title, t.scope FROM tasks t
          WHERE t.kind = 'graph-curation' AND t.synthetic = 1 AND t.subject LIKE ?
            AND NOT EXISTS (SELECT 1 FROM audit WHERE object = t.id AND op = ?)
          ORDER BY t.id", [&format!("%{DIGEST_SUFFIX}"), DIGEST_IMPORTED],
        )?;
        let settled: HashSet<(String, String)> = prior.into_iter().filter(|t| taken.answered.contains(&t.0) || taken.pending.contains(&t.0))
            .filter_map(|(_, subject, title, scope)| Some((subject.strip_suffix(DIGEST_SUFFIX)?.to_owned(), digest_task_input_root(&title, &scope)?))).collect();
        let reserved: IndexMap<String, Vec<String>> = assignments.iter().map(|(t, a)| (t.shard().to_owned(), a.as_ref().map(|a| a.ids.clone()).unwrap_or_default())).collect();
        let mut plans = plan_digest_shards(&atlas, &reserved)?;
        let plan_by_id: HashMap<&str, &DigestShardPlan> = plans.iter().map(|p| (p.shard_id.as_str(), p)).collect();
        let mut still_open: HashSet<String> = HashSet::new();
        let mut busy: HashSet<String> = HashSet::new();
        let mut unknown: Vec<&str> = vec![];
        let mut active = 0;
        for (t, assignment) in &assignments {
            let plan = plan_by_id.get(t.shard()).filter(|p| {
                p.fresh || assignment.as_ref().is_some_and(|a| p.blocked_reason.is_some() || exact_inputs(p).map(|(_, root)| root).as_ref() != Some(&a.root))
            });
            if let Some(p) = plan && protected.can_close(ctx, t)? {
                close_task(ctx, &t.id, if p.fresh { DIGEST_FRESH } else { DIGEST_CHANGED }, request_id, json!({ "shard_id": t.shard() }))?;
                res.closed.push(t.id.clone());
                continue;
            }
            active += i64::from(t.base_state == "open" || t.base_state == "paused");
            still_open.insert(t.shard().to_owned());
            match assignment { Some(a) => busy.extend(a.ids.iter().cloned()), None => unknown.push(t.shard()) }
        }
        if active as f64 >= max_open {
            return Ok(res);
        }
        // A changed assignment gets a new round on its original records. Prioritize urgent refreshes next.
        plans.sort_by_key(|p| {
            if reserved.contains_key(&p.shard_id) { 0 } else if atlas.web_freshness.get(&p.shard_id).is_some_and(|f| f.needs_refresh) { 1 } else { 2 }
        });
        for p in &plans {
            if active as f64 >= max_open {
                break;
            }
            if p.blocked_reason.is_some() || p.fresh || still_open.contains(&p.shard_id) {
                continue;
            }
            if unknown.iter().any(|id| id.starts_with(&format!("DIG-{}-", p.stratum))) || p.record_ids.iter().any(|id| busy.contains(id)) {
                continue;
            }
            let Some((inputs, merkle_root)) = exact_inputs(p) else { continue };
            if settled.contains(&(p.shard_id.clone(), merkle_root.clone())) {
                continue;
            }
            let targets: Vec<String> = Some(p.primary_anchor.clone()).filter(|a| atlas.curated_node_ids.contains(a)).into_iter().collect();
            let subject = format!("{}{DIGEST_SUFFIX}", p.shard_id);
            let round = next_round(ctx, "graph-curation", &subject)?;
            let prior_digest = repo.nodes.iter().find(|n| n.id() == p.shard_id).map(|n| digest_fingerprint(n));
            let refresh = p.existing_digest_id.is_some();
            let title = format!("{} Knowledge Web digest {} ({})", if refresh { "Refresh" } else { "Synthesize" }, p.shard_id, p.stratum);
            let deliverable = format!("web/digests/{}.md", p.shard_id);
            let scope = [
                format!(
                    "{} the Knowledge Web digest {deliverable} (type: \"web-digest\", stratum: \"{}\", inputs_merkle_root: \"{merkle_root}\") covering {} merged swarm records.",
                    if refresh { "Refresh" } else { "Write" }, p.stratum, p.record_ids.len(),
                ),
                format!("Member records: {}.", p.record_ids.join(", ")),
                digest_packet_metadata(&inputs),
                "Inspect each member record in your clone or via MCP (`get`, `topic_synthesis`), then synthesize them in neutral specification-conformance and invariant-verification language (avoid offensive terms like 'vulnerability' or 'exploit').".into(),
                "Include sections `## Scope`, `## Confirmed discrepancies` (every bullet citing `[FND-...]`), `## Verified invariants` (every bullet citing `[GRV-...]` or `[COV-...]`, stating the exact assumptions under which the invariant held), and `## Unverified boundaries` (open edge conditions for future leases). Follow protocol/templates/graph-curation.md.".into(),
            ].join(" ");
            ensure_synthetic(ctx, &SynthSpec {
                kind: "graph-curation".into(), subject: subject.clone(), round, slots: 1.0, min_tier: "T1".into(), track: "general".into(), baseline: baseline.clone(), pins: Some(vec![]),
                priority: Some(priority),
                audit: object(json!({
                    "title": title, "scope": scope, "deliverable": deliverable, "targets": targets, "baseline": baseline, "priority": js::num(priority),
                    "record_ids": p.record_ids, "inputs_merkle_root": merkle_root, "prior_digest": prior_digest,
                })),
                title, targets, scope: Some(scope), deliverable: Some(deliverable), ..Default::default()
            }, request_id, "system:replenish")?;
            if let Some(id) = task_of_round(ctx, "graph-curation", &subject, round)? {
                res.opened.push(id);
                still_open.insert(p.shard_id.clone());
                busy.extend(p.record_ids.iter().cloned());
                active += 1;
            }
        }
        Ok(res)
    })
}

// ---- the rule ------------------------------------------------------------------------------------------------------

/// When `replenish` last ran (`lastRun`).
#[derive(Default)]
struct LastRun(Mutex<Option<Ms>>);

fn close_task(ctx: &Ctx, task: &str, reason: &str, request_id: &str, data: Value) -> Res {
    ctx.db.run("UPDATE tasks SET base_state = 'done' WHERE id = ? AND base_state = 'open'", [task])?;
    append_audit(ctx, AuditInput {
        at: ctx.now_iso(), actor: "system:replenish".into(), op: "task.state", object: task.into(), prior_state: Some("open".into()), new_state: Some("done".into()),
        request_id: request_id.into(), reason: Some(reason.into()), data,
    }).map(drop)
}

/// Close the open sourcing tasks that `close_after_declined` different people released with nothing accepted and a
/// reason that says there is nothing to ask. Without this such a task would be handed from person to person.
fn close_declined(ctx: &Ctx, pol: &ReplenishPolicy, open: &[(String, String)], request_id: &str) -> Res<Vec<String>> {
    let mut closed = vec![];
    if pol.close_after_declined > 0.0 {
        for (t, _) in open {
            let n = ctx.db.count(
                "SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE task = ? AND state = 'released' AND release_reason IN ('already-reported','premise-doubtful','out-of-scope')", [t],
            )?;
            if (n as f64) < pol.close_after_declined || sourced_under_task(ctx, t)? > 0 || has_active_lease(ctx, t)? {
                continue;
            }
            close_task(ctx, t, SOURCING_EXHAUSTED, request_id, json!({ "declined_by": n }))?;
            closed.push(t.clone());
        }
    }
    Ok(closed)
}

/// Parts whose last sourcing task ended with the holder saying there are no more questions: not chosen again.
fn exhausted_areas(ctx: &Ctx, pol: &ReplenishPolicy) -> Res<Vec<String>> {
    // With recycle_productive_areas enabled, only permanently exclude parts whose latest sourcing round yielded zero
    // accepted questions (declined by close_after_declined independent holders). Productive areas stay eligible.
    let latest = if !pol.recycle_productive_areas { "" } else {
        "AND t.subject_round = (SELECT MAX(t2.subject_round) FROM tasks t2 WHERE t2.synthetic = 1 AND t2.kind = 'lead-research' AND t2.subject = t.subject)
         AND COALESCE(CAST(json_extract(a.data, '$.questions') AS INTEGER), 0) = 0"
    };
    let rows = ctx.db.all::<String>(
        &format!(
            "SELECT DISTINCT t.subject FROM tasks t JOIN audit a ON a.object = t.id AND a.op = 'task.state' AND a.reason = ?
             WHERE t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ? {latest}"
        ), [SOURCING_EXHAUSTED, &format!("%{SOURCING_SUFFIX}")],
    )?;
    Ok(rows.iter().map(|s| area_of(s)).collect())
}

/// `<area>#sourcing` -> `<area>`.
fn area_of(subject: &str) -> String {
    subject.strip_suffix(SOURCING_SUFFIX).unwrap_or(subject).to_owned()
}

enum ReplenishPlan {
    Noop { pool: Option<i64> },
    Apply {
        has_unpaid: bool,
        pool: Option<i64>,
        starved_strata: HashSet<Stratum>,
        starved_deficit: f64,
        ranked: Option<Vec<Area>>,
        exhausted: Option<Vec<String>>,
    },
}

fn has_unpaid_sourcing_pay(ctx: &Ctx) -> Res<bool> {
    ctx.db.exists(
        "SELECT 1 FROM leases l JOIN tasks t ON t.id = l.task
         WHERE t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ?1 AND l.state != 'active'
           AND NOT EXISTS (SELECT 1 FROM ledger g WHERE g.event = ?2 AND g.subject = l.id)
           AND EXISTS (SELECT 1 FROM implementer_entries ie WHERE ie.kind = 'question' AND ie.subject = ?3 || l.id)
         LIMIT 1",
        params![format!("%{SOURCING_SUFFIX}"), QUESTION_BATCH_EVENT, SOURCED_SUBJECT_PREFIX],
    )
}

fn plan_replenish_on_reader(ctx: &Ctx, pol: &ReplenishPolicy, like: &str) -> Res<ReplenishPlan> {
    if !pol.enabled && !ctx.db.exists("SELECT 1 AS x FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ? LIMIT 1", [like])? {
        return Ok(ReplenishPlan::Noop { pool: None });
    }
    let has_unpaid = has_unpaid_sourcing_pay(ctx)?;
    let mut open = ctx.db.all::<(String, String)>("SELECT id, subject FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ? AND base_state = 'open' ORDER BY id", [like])?;
    let mut declined_close: HashSet<String> = HashSet::new();
    if pol.close_after_declined > 0.0 {
        for (t, _) in &open {
            let n = ctx.db.count(
                "SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE task = ? AND state = 'released' AND release_reason IN ('already-reported','premise-doubtful','out-of-scope')", [t],
            )?;
            if (n as f64) >= pol.close_after_declined && sourced_under_task(ctx, t)? == 0 && !has_active_lease(ctx, t)? {
                declined_close.insert(t.clone());
            }
        }
    }
    open.retain(|t| !declined_close.contains(&t.0));
    if !pol.enabled {
        let mut any_unheld = false;
        for (t, _) in &open {
            if !has_active_lease(ctx, t)? {
                any_unheld = true;
                break;
            }
        }
        return Ok(if !has_unpaid && declined_close.is_empty() && !any_unheld {
            ReplenishPlan::Noop { pool: None }
        } else {
            ReplenishPlan::Apply {
                has_unpaid,
                pool: None,
                starved_strata: HashSet::new(),
                starved_deficit: 0.0,
                ranked: None,
                exhausted: None,
            }
        });
    }
    let pool = issuable_questions(ctx, pol.target as i64)?;
    let mut starved_strata: HashSet<Stratum> = HashSet::new();
    let mut starved_deficit = 0.0_f64;
    if let Some(weights) = pol.stratum_weights.as_ref().filter(|w| !w.is_empty())
        && (pool as f64) >= pol.low_water
        && ctx.repo.is_some()
    {
        let total_w: f64 = weights.values().sum();
        if total_w > 0.0 {
            let by_stratum = issuable_questions_by_stratum(ctx)?;
            for (&s, &w) in weights {
                let s_low = (pol.low_water * (w / total_w)).floor().max(1.0);
                let s_target = (pol.target * (w / total_w)).floor().max(1.0);
                let cur = by_stratum.get(&s).copied().unwrap_or(0) as f64;
                if cur < s_low {
                    starved_strata.insert(s);
                    starved_deficit += (s_target - cur).max(0.0);
                }
            }
        }
    }
    if pool as f64 >= pol.target && starved_strata.is_empty() {
        let mut any_unheld = false;
        for (t, _) in &open {
            if !has_active_lease(ctx, t)? {
                any_unheld = true;
                break;
            }
        }
        return Ok(if !has_unpaid && declined_close.is_empty() && !any_unheld {
            ReplenishPlan::Noop { pool: Some(pool) }
        } else {
            ReplenishPlan::Apply {
                has_unpaid,
                pool: Some(pool),
                starved_strata,
                starved_deficit,
                ranked: None,
                exhausted: None,
            }
        });
    }
    let mut any_non_starved_close = false;
    if pool as f64 >= pol.target && !starved_strata.is_empty() {
        let mut kept_open = Vec::with_capacity(open.len());
        for (t, subj) in open {
            let area_stratum = classify_target_id_stratum(&area_of(&subj), &ctx.policy)?;
            if !starved_strata.contains(&area_stratum) && !has_active_lease(ctx, &t)? {
                any_non_starved_close = true;
            } else {
                kept_open.push((t, subj));
            }
        }
        open = kept_open;
    }
    let mut capacity = 0.0;
    for (t, subj) in &open {
        if !starved_strata.is_empty() {
            let area_stratum = classify_target_id_stratum(&area_of(subj), &ctx.policy)?;
            if !starved_strata.contains(&area_stratum) {
                continue;
            }
        }
        capacity += (pol.questions_per_task - sourced_under_task(ctx, t)? as f64).max(0.0);
    }
    let need = if !starved_strata.is_empty() {
        let room = (pol.max_open_sourcing_tasks - open.len() as f64).max(0.0);
        let gap = (starved_deficit - capacity).max(0.0);
        if pol.questions_per_task > 0.0 && gap > 0.0 {
            (gap / pol.questions_per_task).ceil().min(room)
        } else {
            0.0
        }
    } else {
        sourcing_tasks_needed(pol, pool as f64, open.len() as f64, capacity)
    };
    if !has_unpaid && declined_close.is_empty() && !any_non_starved_close && (need <= 0.0 || ctx.repo.is_none()) {
        return Ok(ReplenishPlan::Noop { pool: Some(pool) });
    }
    let (ranked, exhausted) = if need > 0.0 && ctx.repo.is_some() {
        (Some(ranked_areas(ctx)?), Some(exhausted_areas(ctx, pol)?))
    } else {
        (None, None)
    };
    Ok(ReplenishPlan::Apply {
        has_unpaid,
        pool: Some(pool),
        starved_strata,
        starved_deficit,
        ranked,
        exhausted,
    })
}

/// The replenish rule. Called from the sweep (timer, next-task, claim), at most every `check_interval_seconds` unless
/// `force`. Pays ended sourcing leases, then:
/// - switch off: sourcing tasks nobody holds are closed; nothing is opened;
/// - pool at or above `target`: the same (the refill is done);
/// - pool below `low_water`: opens `sourcing_tasks_needed` tasks, each on a part drawn from the least explored;
/// - in between: nothing changes, so sourcing tasks already open stay on offer until the pool reaches the target.
pub fn replenish(ctx: &Ctx, request_id: &str, force: bool) -> Res<ReplenishResult> {
    replenish_with_reader(ctx, request_id, force, None)
}

/// Same as [`replenish`], optionally running read-only pool counting and area ranking on a reader off the writer lock.
pub fn replenish_with_reader(ctx: &Ctx, request_id: &str, force: bool, reader: Option<&dyn Fn() -> Db>) -> Res<ReplenishResult> {
    let pol = replenish_policy(&ctx.policy);
    let mut out = ReplenishResult::default();
    let now = ctx.now();
    let previous = {
        let run = ctx.app.state.get(LastRun::default);
        let mut last = run.0.lock();
        if !force && last.is_some_and(|last| ((now - last) as f64) < pol.check_interval_seconds * 1000.0 && now >= last) {
            return Ok(out);
        }
        last.replace(now)
    };
    out.ran = true;
    replenish_digests_with_reader(ctx, request_id, reader)?;
    let like = format!("%{SOURCING_SUFFIX}");
    if let Some(make_reader) = reader.filter(|_| !ctx.db.in_transaction() && !ctx.db.is_reader()) {
        let planned = ctx.db.released(|| {
            let rctx = ctx.app.ctx(make_reader());
            let same_repo = match (&rctx.repo, &ctx.repo) {
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                (None, None) => true,
                _ => false,
            };
            if !same_repo || !Arc::ptr_eq(&rctx.policy, &ctx.policy) {
                return Ok(None);
            }
            plan_replenish_on_reader(&rctx, &pol, &like).map(Some)
        })?;
        if let Some(plan) = planned {
            match plan {
                ReplenishPlan::Noop { pool } => {
                    out.pool = pool;
                    return Ok(out);
                }
                ReplenishPlan::Apply { has_unpaid, pool, starved_strata, starved_deficit, ranked, exhausted } => {
                    ctx.db.tx(|| with_placement(ctx, || {
                        if has_unpaid {
                            out.paid = settle_sourcing_pay(ctx, request_id)?;
                        }
                        let mut open = ctx.db.all::<(String, String)>("SELECT id, subject FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ? AND base_state = 'open' ORDER BY id", [&like])?;
                        out.closed = close_declined(ctx, &pol, &open, request_id)?;
                        open.retain(|t| !out.closed.contains(&t.0));
                        let close_unheld = |closed: &mut Vec<String>, reason: &str, data: Value| -> Res {
                            for (t, _) in &open {
                                if !has_active_lease(ctx, t)? {
                                    close_task(ctx, t, reason, request_id, data.clone())?;
                                    closed.push(t.clone());
                                }
                            }
                            Ok(())
                        };
                        if !pol.enabled {
                            return close_unheld(&mut out.closed, SOURCING_OFF, json!({}));
                        }
                        let pool = match pool {
                            Some(p) => p,
                            None => issuable_questions(ctx, pol.target as i64)?,
                        };
                        out.pool = Some(pool);
                        if pool as f64 >= pol.target && starved_strata.is_empty() {
                            return close_unheld(&mut out.closed, SOURCING_NOT_NEEDED, json!({ "pool": pool, "target": js::num(pol.target) }));
                        }
                        if pool as f64 >= pol.target && !starved_strata.is_empty() {
                            for (t, subj) in &open {
                                let area_stratum = classify_target_id_stratum(&area_of(subj), &ctx.policy)?;
                                if !starved_strata.contains(&area_stratum) && !has_active_lease(ctx, t)? {
                                    close_task(ctx, t, SOURCING_NOT_NEEDED, request_id, json!({ "pool": pool, "target": js::num(pol.target) }))?;
                                    out.closed.push(t.clone());
                                }
                            }
                            open.retain(|t| !out.closed.contains(&t.0));
                        }
                        let mut capacity = 0.0;
                        for (t, subj) in &open {
                            if !starved_strata.is_empty() {
                                let area_stratum = classify_target_id_stratum(&area_of(subj), &ctx.policy)?;
                                if !starved_strata.contains(&area_stratum) {
                                    continue;
                                }
                            }
                            capacity += (pol.questions_per_task - sourced_under_task(ctx, t)? as f64).max(0.0);
                        }
                        let need = if !starved_strata.is_empty() {
                            let room = (pol.max_open_sourcing_tasks - open.len() as f64).max(0.0);
                            let gap = (starved_deficit - capacity).max(0.0);
                            if pol.questions_per_task > 0.0 && gap > 0.0 {
                                (gap / pol.questions_per_task).ceil().min(room)
                            } else {
                                0.0
                            }
                        } else {
                            sourcing_tasks_needed(&pol, pool as f64, open.len() as f64, capacity)
                        };
                        if need <= 0.0 || ctx.repo.is_none() {
                            return Ok(());
                        }
                        let mut ranked = match ranked {
                            Some(r) => r,
                            None => ranked_areas(ctx)?,
                        };
                        if !starved_strata.is_empty() {
                            ranked.retain(|a| starved_strata.contains(&a.stratum));
                            if ranked.is_empty() {
                                return Ok(());
                            }
                        }
                        let exhausted = match exhausted {
                            Some(e) => e,
                            None => exhausted_areas(ctx, &pol)?,
                        };
                        let mut open_areas: HashSet<String> = open.iter().map(|t| area_of(&t.1)).collect();
                        let mut exclude: HashSet<String> = exhausted.into_iter().chain(open_areas.iter().cloned()).collect();
                        let pick = |exclude: &HashSet<String>| pick_area(&ranked, exclude, pol.area_pool, &|| ctx.random(), pol.stratum_weights.as_ref());
                        while (out.opened.len() as f64) < need {
                            let Some(area) = pick(&exclude) else { break };
                            exclude.insert(area.id.clone());
                            open_areas.insert(area.id.clone());
                            let subject = format!("{}{SOURCING_SUFFIX}", area.id);
                            let round = next_round(ctx, "lead-research", &subject)?;
                            ensure_synthetic(ctx, &sourcing_spec(ctx, &pol, area, round), request_id, "system:replenish")?;
                            out.opened.extend(task_of_round(ctx, "lead-research", &subject, round)?);
                        }
                        if !out.opened.is_empty() {
                            let reason = if starved_strata.is_empty() { "pool-below-low-water" } else { "stratum-below-low-water" };
                            append_audit(ctx, AuditInput {
                                at: ctx.now_iso(), actor: "system:replenish".into(), op: "replenish.open", object: "question-pool".into(), new_state: Some(out.opened.len().to_string()),
                                request_id: request_id.into(), reason: Some(reason.into()),
                                data: json!({
                                    "pool": pool, "low_water": js::num(pol.low_water), "target": js::num(pol.target), "questions_per_task": js::num(pol.questions_per_task), "open_before": open.len(),
                                    "capacity_before": js::num(capacity), "opened": out.opened,
                                }), ..Default::default()
                            })?;
                        }
                        Ok(())
                    }))?;
                    return Ok(out);
                }
            }
        }
        // The content or policy changed since this sweep began (a content-sync import put new ones in force): the next sweep plans
        // with them on a reader. Done here instead, on the old ones, all of it held the writer (31.6 s in one sweep, 2026-12-23).
        *ctx.app.state.get(LastRun::default).0.lock() = previous;
        out.ran = false;
        return Ok(out);
    }
    if !pol.enabled && !ctx.db.exists("SELECT 1 AS x FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ? LIMIT 1", [&like])? {
        return Ok(out); // the switch is off and it never ran: nothing to look at
    }
    ctx.db.tx(|| {
        out.paid = settle_sourcing_pay(ctx, request_id)?;
        let mut open = ctx.db.all::<(String, String)>("SELECT id, subject FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ? AND base_state = 'open' ORDER BY id", [&like])?;
        out.closed = close_declined(ctx, &pol, &open, request_id)?;
        open.retain(|t| !out.closed.contains(&t.0));
        let close_unheld = |closed: &mut Vec<String>, reason: &str, data: Value| -> Res {
            for (t, _) in &open {
                if !has_active_lease(ctx, t)? {
                    close_task(ctx, t, reason, request_id, data.clone())?;
                    closed.push(t.clone());
                }
            }
            Ok(())
        };
        if !pol.enabled {
            return close_unheld(&mut out.closed, SOURCING_OFF, json!({}));
        }
        let pool = issuable_questions(ctx, pol.target as i64)?;
        out.pool = Some(pool);
        // Check per-stratum starvation when `stratum_weights` is configured (#61383): a wave in one stratum
        // must not suppress sourcing in other weighted strata that have run below their proportional low_water.
        let mut starved_strata: HashSet<Stratum> = HashSet::new();
        let mut starved_deficit = 0.0_f64;
        if let Some(weights) = pol.stratum_weights.as_ref().filter(|w| !w.is_empty())
            && (pool as f64) >= pol.low_water
            && ctx.repo.is_some()
        {
            let total_w: f64 = weights.values().sum();
            if total_w > 0.0 {
                let by_stratum = issuable_questions_by_stratum(ctx)?;
                for (&s, &w) in weights {
                    let s_low = (pol.low_water * (w / total_w)).floor().max(1.0);
                    let s_target = (pol.target * (w / total_w)).floor().max(1.0);
                    let cur = by_stratum.get(&s).copied().unwrap_or(0) as f64;
                    if cur < s_low {
                        starved_strata.insert(s);
                        starved_deficit += (s_target - cur).max(0.0);
                    }
                }
            }
        }
        if pool as f64 >= pol.target && starved_strata.is_empty() {
            return close_unheld(&mut out.closed, SOURCING_NOT_NEEDED, json!({ "pool": pool, "target": js::num(pol.target) }));
        }
        if pool as f64 >= pol.target && !starved_strata.is_empty() {
            // Close only unheld sourcing tasks whose stratum is NOT starved.
            for (t, subj) in &open {
                let area_stratum = classify_target_id_stratum(&area_of(subj), &ctx.policy)?;
                if !starved_strata.contains(&area_stratum) && !has_active_lease(ctx, t)? {
                    close_task(ctx, t, SOURCING_NOT_NEEDED, request_id, json!({ "pool": pool, "target": js::num(pol.target) }))?;
                    out.closed.push(t.clone());
                }
            }
            open.retain(|t| !out.closed.contains(&t.0));
        }
        let mut capacity = 0.0;
        for (t, subj) in &open {
            if !starved_strata.is_empty() {
                let area_stratum = classify_target_id_stratum(&area_of(subj), &ctx.policy)?;
                if !starved_strata.contains(&area_stratum) {
                    continue;
                }
            }
            capacity += (pol.questions_per_task - sourced_under_task(ctx, t)? as f64).max(0.0);
        }
        let need = if !starved_strata.is_empty() {
            let room = (pol.max_open_sourcing_tasks - open.len() as f64).max(0.0);
            let gap = (starved_deficit - capacity).max(0.0);
            if pol.questions_per_task > 0.0 && gap > 0.0 {
                (gap / pol.questions_per_task).ceil().min(room)
            } else {
                0.0
            }
        } else {
            sourcing_tasks_needed(&pol, pool as f64, open.len() as f64, capacity)
        };
        if need <= 0.0 || ctx.repo.is_none() {
            return Ok(());
        }
        let mut ranked = ranked_areas(ctx)?;
        if !starved_strata.is_empty() {
            ranked.retain(|a| starved_strata.contains(&a.stratum));
            if ranked.is_empty() {
                return Ok(());
            }
        }
        let mut open_areas: HashSet<String> = open.iter().map(|t| area_of(&t.1)).collect();
        let mut exclude: HashSet<String> = exhausted_areas(ctx, &pol)?.into_iter().chain(open_areas.iter().cloned()).collect();
        let pick = |exclude: &HashSet<String>| pick_area(&ranked, exclude, pol.area_pool, &|| ctx.random(), pol.stratum_weights.as_ref());
        while (out.opened.len() as f64) < need {
            let Some(area) = pick(&exclude) else { break }; // every part has an open sourcing task or is exhausted
            exclude.insert(area.id.clone());
            open_areas.insert(area.id.clone());
            let subject = format!("{}{SOURCING_SUFFIX}", area.id);
            let round = next_round(ctx, "lead-research", &subject)?;
            ensure_synthetic(ctx, &sourcing_spec(ctx, &pol, area, round), request_id, "system:replenish")?;
            out.opened.extend(task_of_round(ctx, "lead-research", &subject, round)?);
        }
        if !out.opened.is_empty() {
            let reason = if starved_strata.is_empty() { "pool-below-low-water" } else { "stratum-below-low-water" };
            append_audit(ctx, AuditInput {
                at: ctx.now_iso(), actor: "system:replenish".into(), op: "replenish.open", object: "question-pool".into(), new_state: Some(out.opened.len().to_string()),
                request_id: request_id.into(), reason: Some(reason.into()),
                data: json!({
                    "pool": pool, "low_water": js::num(pol.low_water), "target": js::num(pol.target), "questions_per_task": js::num(pol.questions_per_task), "open_before": open.len(),
                    "capacity_before": js::num(capacity), "opened": out.opened,
                }), ..Default::default()
            })?;
        }
        Ok(())
    })?;
    Ok(out)
}

// ---- sending questions under a sourcing lease ---------------------------------------------------------------------

/// The caller's active sourcing lease named in a question's `lease` field; refused when it is not the caller's. `lease` is
/// the field as sent.
pub fn sourcing_lease_for(ctx: &Ctx, person: i64, lease: &Value) -> Res<SourcingLease> {
    let Some(id) = lease.as_str() else { return invalid("lease: the ID of your question-sourcing lease") };
    let row = ctx.db.get::<LeaseLite>("SELECT id, task, holder, state, issued_at, agent FROM leases WHERE id = ? LIMIT 1", [id])?;
    let Some(lease) = row.filter(|l| l.holder == person) else { return Err(not_found(id)) };
    let Some(task) = task_row(ctx, &lease.task)?.filter(is_sourcing) else {
        return invalid("lease: not a question-sourcing lease; leave the field out to ask a question of your own");
    };
    if lease.state != "active" {
        return invalid(format!("lease-{}", lease.state));
    }
    Ok(SourcingLease { area: area_of(task.subject.as_deref().unwrap_or("")), lease, task, pol: replenish_policy(&ctx.policy) })
}

/// What a question under a sourcing lease must satisfy before the duplicate check: its target, in-scope paths, and plain wording.
pub fn check_sourced_question(ctx: &Ctx, src: &SourcingLease, title: &str, question: &str, targets: &[String]) -> Res {
    if !targets.contains(&src.area) {
        return invalid(format!("targets: a question under this lease names the part it is about; include \"{}\"", src.area));
    }
    crate::questions::check_net_node_question_paths(ctx, title, question, targets)?;
    match plain_question_issue(title, question) {
        Some(issue) => invalid(format!("plain-words: {issue}")),
        None => Ok(()),
    }
}

/// The existing work a sourced question repeats, beyond what the ordinary check covers (open questions and open
/// follow-ups): answered and closed questions, every task in `tasks/`, every finding, every graveyard record, every
/// lead and every follow-up. Rejected questions are not compared, as in the ordinary check. Same similarity rule
/// (`follow_ups.similarity`, `min_tokens`).
pub fn sourced_duplicate_of(ctx: &Ctx, title: &str, question: &str) -> Res<Option<String>> {
    sourced_duplicate(ctx, title, question, None)
}

/// `sourced_duplicate_of` again, inside the storing transaction, after `sourced_duplicate_of` found nothing: only the entries stored
/// since (`rowid` above `after_rowid`) can be new. The content is the request's own and was compared already. In the transaction the
/// writer cannot be given back, and the whole comparison held it for up to 11 s per question (2026-12-23).
pub fn sourced_duplicate_among_new_entries(ctx: &Ctx, title: &str, question: &str, after_rowid: i64) -> Res<Option<String>> {
    sourced_duplicate(ctx, title, question, Some(after_rowid))
}

fn sourced_duplicate(ctx: &Ctx, title: &str, question: &str, after_rowid: Option<i64>) -> Res<Option<String>> {
    let p = follow_up_policy(&ctx.policy);
    let entries = match after_rowid {
        Some(rowid) => ctx.db.all::<(String, String)>(
            "SELECT e.id, e.body FROM implementer_entries e
             WHERE e.kind IN ('question', 'focus') AND e.rowid > ?
               AND NOT EXISTS (SELECT 1 FROM question_reviews qr WHERE qr.question = e.id AND qr.decision = 'rejected')
             ORDER BY e.at, e.id",
            [rowid],
        )?,
        None => ctx.db.all::<(String, String)>(
            "SELECT e.id, e.body FROM implementer_entries e
             WHERE e.kind IN ('question', 'focus')
               AND NOT EXISTS (SELECT 1 FROM question_reviews qr WHERE qr.question = e.id AND qr.decision = 'rejected')
             ORDER BY e.at, e.id",
            [],
        )?,
    };
    // Comparing with every entry, task, finding, graveyard record and lead takes seconds and needs no connection: the writer is free
    // meanwhile.
    ctx.db.compute_released(|| {
        let (pt, pq) = (PreparedSimilarity::new(title), PreparedSimilarity::new(question));
        let hit = |t: Option<&str>| t.is_some_and(|t| !t.is_empty() && (pt.matches(t, &p) || pq.matches(t, &p)));
        for (id, body) in entries {
            let same = match body.split_once("\n\n") { Some((first, rest)) => hit(Some(first)) || hit(Some(rest)), None => hit(Some(&body)) };
            if same {
                return Some(id);
            }
        }
        if after_rowid.is_some() {
            return None;
        }
        let repo = ctx.repo.as_ref()?;
        let groups: [(Vec<&Arc<RecordFile>>, &[&str]); 4] = [
            (repo.tasks.iter().collect(), &["title"]), (repo.findings.iter().map(|b| &b.finding).collect(), &["title", "claim"]), (repo.graveyard.iter().collect(), &["title"]),
            (repo.leads.iter().collect(), &["title", "hypothesis"]),
        ];
        let record = groups.iter().find_map(|(records, keys)| records.iter().find(|r| keys.iter().any(|k| hit(r.str(k)))));
        if let Some(r) = record {
            return Some(r.id().to_owned());
        }
        follow_up_leads(repo).0.iter().find(|d| hit(Some(&d.title)) || hit(Some(&d.question))).map(|d| d.id.clone())
    })
}

/// How many questions the task still asks for; refused when the batch is already full. Call inside the storing transaction.
pub fn require_sourcing_room(ctx: &Ctx, src: &SourcingLease) -> Res<i64> {
    let per_task = src.pol.questions_per_task;
    let left = per_task - sourced_under_task(ctx, &src.task.id)? as f64;
    if left <= 0.0 {
        return fail(Category::LimitReached, format!("sourcing-batch-full: this task asked for {} questions and has them", js::number_text(per_task)));
    }
    Ok(left as i64)
}

/// Pay one ended sourcing lease for the questions it brought, once (ledger event `question-batch`, subject the lease).
fn pay_lease(ctx: &Ctx, l: &LeaseLite, request_id: &str) -> Res<f64> {
    if ctx.db.exists("SELECT 1 AS x FROM ledger WHERE event = ? AND subject = ? LIMIT 1", [QUESTION_BATCH_EVENT, &l.id])? {
        return Ok(0.0);
    }
    let full = ctx.policy.number(&["points", "question_batch_full"], 0.0);
    let cp = batch_pay(full, replenish_policy(&ctx.policy).questions_per_task, sourced_under_lease(ctx, &l.id)? as f64);
    if cp <= 0.0 {
        return Ok(0.0);
    }
    let entry = LedgerInput { person: l.holder, centipoints: cp, event: QUESTION_BATCH_EVENT.into(), subject: l.id.clone(), agent: parse_json(Some(&l.agent)), reversal_reason: None };
    post_ledger(ctx, &entry, "system:replenish", request_id, None)?;
    Ok(cp)
}

/// Pay every sourcing lease that has ended and is not paid yet, whichever way it ended (batch full, part exhausted,
/// released, expired): the questions it brought are in the pool either way. Returns the number of leases paid.
/// Restricted to leases with at least one sourced question in `implementer_entries` so ended 0-question sourcing
/// leases are not rescanned on every 60 s pass (#62003).
pub fn settle_sourcing_pay(ctx: &Ctx, request_id: &str) -> Res<i64> {
    let leases = ctx.db.all::<LeaseLite>(
        "SELECT l.id, l.task, l.holder, l.state, l.issued_at, l.agent FROM leases l JOIN tasks t ON t.id = l.task
         WHERE t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ?1 AND l.state != 'active'
           AND NOT EXISTS (SELECT 1 FROM ledger g WHERE g.event = ?2 AND g.subject = l.id)
           AND EXISTS (SELECT 1 FROM implementer_entries ie WHERE ie.kind = 'question' AND ie.subject = ?3 || l.id)
         ORDER BY l.id",
        params![format!("%{SOURCING_SUFFIX}"), QUESTION_BATCH_EVENT, SOURCED_SUBJECT_PREFIX],
    )?;
    let mut n = 0;
    for l in leases {
        n += i64::from(pay_lease(ctx, &l, request_id)? > 0.0);
    }
    Ok(n)
}

fn fulfil(ctx: &Ctx, src: &SourcingLease, reason: &str, request_id: &str) -> Res<f64> {
    let now = ctx.now_iso();
    let mine = sourced_under_lease(ctx, &src.lease.id)?;
    ctx.db.run("UPDATE leases SET state = 'fulfilled', ended_at = COALESCE(ended_at, ?) WHERE id = ?", [&now, &src.lease.id])?;
    append_audit(ctx, AuditInput {
        at: now, actor: format!("u{}", src.lease.holder), op: "lease.fulfill", object: src.lease.id.clone(), prior_state: Some("active".into()), new_state: Some("fulfilled".into()),
        request_id: request_id.into(), reason: Some(reason.into()), data: json!({ "sourcing": true, "questions": mine }),
    })?;
    close_task(ctx, &src.task.id, reason, request_id, json!({ "lease": src.lease.id, "questions": sourced_under_task(ctx, &src.task.id)? }))?;
    pay_lease(ctx, &src.lease, request_id)
}

/// After a question was stored under a sourcing lease (same transaction): how the batch stands (the `sourcing` block of the
/// answer), and, when it is full, the lease fulfilled, the task closed and the batch paid.
pub fn after_sourced_question(ctx: &Ctx, src: &SourcingLease, request_id: &str) -> Res<Value> {
    let accepted = sourced_under_task(ctx, &src.task.id)?;
    let remaining = (src.pol.questions_per_task - accepted as f64).max(0.0);
    let done = remaining == 0.0;
    let paid = if done { fulfil(ctx, src, SOURCING_COMPLETE, request_id)? } else { 0.0 };
    let mut out = json!({
        "lease": src.lease.id, "task": src.task.id, "accepted_under_lease": sourced_under_lease(ctx, &src.lease.id)?, "accepted_under_task": accepted, "remaining": js::num(remaining),
        "lease_state": if done { "fulfilled" } else { "active" },
    });
    if done {
        out["paid_centipoints"] = js::num(paid);
        out["next"] = "The batch is in and the lease is fulfilled. Nothing else to send.".into();
    } else {
        out["next"] = format!("Send the next question, or POST /api/v1/leases/{}/sourcing-done when the part has no more good questions.", src.lease.id).into();
    }
    Ok(out)
}

/// POST /api/v1/leases/:id/sourcing-done: the holder says the part has no more good questions. With at least one
/// question accepted under the lease, the lease is fulfilled, the task is closed, the part is not chosen again and the
/// questions are paid pro rata. With none, the call is refused: release the lease, so someone else can try the part.
pub fn sourcing_done(ctx: &Ctx, person: i64, lease: &str, request_id: &str) -> Res<Value> {
    ctx.db.tx(|| {
        let src = sourcing_lease_for(ctx, person, &lease.into())?;
        let mine = sourced_under_lease(ctx, &src.lease.id)?;
        if mine == 0 {
            let why = "no-questions: nothing was accepted under this lease; release it instead (reason already-reported when everything worth asking is already asked)";
            return Err(ApiError::new(Category::InvalidInput, why).status(409).into());
        }
        let paid = fulfil(ctx, &src, SOURCING_EXHAUSTED, request_id)?;
        Ok(json!({ "lease": src.lease.id, "task": src.task.id, "lease_state": "fulfilled", "accepted_under_lease": mine, "paid_centipoints": js::num(paid) }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        checker::loader,
        context::{ApiConfig, ApiSecrets, App, CallError, Content, DiskLoader, Flags, Host, Outbound},
        db::{Db, open_db},
    };
    use rusqlite::params;
    use serde_json::json;
    use std::sync::Arc;

    struct Clock;
    impl Host for Clock {
        fn now(&self) -> i64 { 1_797_300_000_000 }
        fn random(&self) -> f64 { 0.0 }
        fn random_bytes(&self, n: usize) -> Vec<u8> { vec![0; n] }
    }
    struct NoOutbound;
    impl Outbound for NoOutbound {
        fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> { unreachable!() }
    }

    #[test]
    fn digest_packet_metadata_is_exact_and_bounded() {
        let inputs = vec![
            WebRecordInput { id: "FND-000001".into(), sha256: "a".repeat(64), state: "accepted".into(), severity: Some("high".into()) },
            WebRecordInput { id: "GRV-000921".into(), sha256: "b".repeat(64), state: "rejected".into(), severity: None },
        ];
        assert_eq!(
            digest_packet_metadata(&inputs),
            format!(
                "Digest input tuples for inputs_merkle_root (id|sha256|state|severity; blank severity means none): FND-000001|{}|accepted|high; GRV-000921|{}|rejected|.",
                "a".repeat(64), "b".repeat(64),
            ),
        );
        let many: Vec<WebRecordInput> = (0..120)
            .map(|i| WebRecordInput { id: format!("GRV-{:06}", 100000 + i), sha256: format!("{:064}", i), state: "accepted".into(), severity: None })
            .collect();
        let lines = digest_input_tuple_lines(&many);
        assert_eq!(lines.len(), DIGEST_PACKET_INPUTS_MAX);
        assert!(lines[0].starts_with("GRV-100000|"));
        assert!(digest_packet_metadata(&many).ends_with("; +20 more inputs omitted."));
    }

    #[test]
    fn digest_task_scope_carries_exact_input_tuples() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let mut policy = loader::load_policy(root).unwrap();
        for (k, v) in [
            ("auto_dispatch_digests", json!(true)), ("min_records_per_digest", json!(2)),
            ("target_records_per_digest", json!(10)), ("max_open_digest_tasks", json!(3)),
        ] {
            policy.0["strata"]["synthesis"][k] = v;
        }
        let mut repo = loader::load_repo(&root.join("rust-api/tests/fixtures/repo")).unwrap();
        repo.findings.clear();
        repo.graveyard.clear();
        repo.nodes.push(Arc::new(RecordFile {
            path: "graph/spec/SPC-state.md".into(),
            data: json!({
                "id": "SPC-state", "type": "spec-section", "title": "Section state", "summary": "s", "baseline": "R0",
                "pins": [{ "pin": "PIN-R0-bip", "path": "SHRINCS.md", "blob": "b".repeat(40), "lines": "10-40" }],
                "links": []
            }),
            body: String::new(),
        }));
        let grv = |id: &str| Arc::new(RecordFile {
            path: format!("graveyard/{id}.md"),
            data: json!({
                "id": id, "type": "graveyard", "title": format!("Invariant check {id}"), "summary": "Null result for SPC-state.",
                "authors": [9_500_001], "agent": { "tool": "fixture-agent", "model": "acme/model-1", "autonomy": "supervised", "operator_reviewed": true, "protocol_version": "0.1.0" },
                "created": "2026-12-10", "updated": "2026-12-10", "license": "MIT", "kind": "null-result", "subject": "SPC-state", "reason_code": "claim-survived",
                "what_was_tried": "Checked boundary", "where_it_broke": "Held"
            }),
            body: "Verified invariant.".into(),
        });
        let (g1, g2) = (grv("GRV-000921"), grv("GRV-000922"));
        let (s1, s2) = (record_content_sha256(&g1), record_content_sha256(&g2));
        repo.graveyard.extend([g1, g2]);
        let content = Content { policy: Arc::new(policy), governance: Default::default(), repo: Some(Arc::new(repo)), repo_root: "test".into() };
        let app = Arc::new(App::new(Box::new(Clock), Box::new(NoOutbound), Box::new(DiskLoader), ApiConfig::default(), ApiSecrets::default(), Flags::default(), content));
        let db = open_db(None).unwrap();
        let ctx = app.ctx(Db::hold(&db));
        let res = replenish_digests(&ctx, "req-digest").unwrap();
        assert_eq!(res.opened.len(), 1);
        let scope: String = ctx.db.get("SELECT scope FROM tasks WHERE id = ?", [&res.opened[0]]).unwrap().unwrap();
        assert!(scope.contains("Digest input tuples for inputs_merkle_root"), "{scope}");
        assert!(scope.contains(&format!("GRV-000921|{s1}|accepted|")), "{scope}");
        assert!(scope.contains(&format!("GRV-000922|{s2}|accepted|")), "{scope}");
    }

    #[test]
    fn the_second_look_inside_the_transaction_compares_only_new_entries() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let policy = loader::load_policy(root).unwrap();
        let title = "Does the hypertree verifier reject a truncated authentication path at layer zero";
        let repo = RepoContent {
            tasks: vec![Arc::new(RecordFile { path: "tasks/TASK-000001.md".into(), data: json!({ "id": "TASK-000001", "title": title }), body: String::new() })],
            ..Default::default()
        };
        let content = Content { policy: Arc::new(policy), governance: Default::default(), repo: Some(Arc::new(repo)), repo_root: "test".into() };
        let app = Arc::new(App::new(Box::new(Clock), Box::new(NoOutbound), Box::new(DiskLoader), ApiConfig::default(), ApiSecrets::default(), Flags::default(), content));
        let db = open_db(None).unwrap();
        let ctx = app.ctx(Db::hold(&db));
        let entry = |id: &str, body: &str| {
            ctx.db.run(
                "INSERT INTO implementer_entries (id, kind, subject, author, version, body, at) VALUES (?, 'question', 'general', 1, 1, ?, '2026-12-23T00:00:00.000Z')",
                params![id, body],
            ).unwrap();
            ctx.db.count("SELECT MAX(rowid) FROM implementer_entries", []).unwrap()
        };
        let question = "Check whether the verifier accepts it.";
        // The full look finds the content's task.
        assert_eq!(sourced_duplicate_of(&ctx, title, question).unwrap().as_deref(), Some("TASK-000001"));
        let before = entry("ASK-000001", &format!("{title}\n\nAn older entry."));
        // Neither the content nor the entries up to `before` are looked at again.
        assert_eq!(sourced_duplicate_among_new_entries(&ctx, title, question, before).unwrap(), None);
        entry("ASK-000002", &format!("{title}\n\nStored meanwhile."));
        assert_eq!(sourced_duplicate_among_new_entries(&ctx, title, question, before).unwrap().as_deref(), Some("ASK-000002"));
        ctx.db.run("INSERT INTO question_reviews (question, decision, queued_at) VALUES ('ASK-000002', 'rejected', '2026-12-23T00:00:00.000Z')", []).unwrap();
        assert_eq!(sourced_duplicate_among_new_entries(&ctx, title, question, before).unwrap(), None);
    }

    #[test]
    fn sourcing_scope_example_uses_target_json_for_cod_at_mcp_parser() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let policy = loader::load_policy(root).unwrap();
        let repo = RepoContent {
            baseline_current: "R0".into(),
            pins: vec![Arc::new(RecordFile {
                path: "baseline/R0/PIN-R0-impl-appliedpqc.md".into(),
                data: json!({ "id": "PIN-R0-impl-appliedpqc", "type": "baseline-pin", "baseline": "R0" }),
                body: String::new(),
            })],
            nodes: vec![Arc::new(RecordFile {
                path: "graph/code/COD-apqc-wots-tw.md".into(),
                data: json!({
                    "id": "COD-apqc-wots-tw", "type": "code-location", "title": "Shared WOTS machinery and WOTS-TW", "summary": "s", "baseline": "R0",
                    "pins": [{ "pin": "PIN-R0-impl-appliedpqc", "path": "src/wots.rs", "blob": "b".repeat(40), "lines": "10-40" }],
                    "links": []
                }),
                body: String::new(),
            })],
            graveyard: vec![Arc::new(RecordFile {
                path: "graveyard/GRV-000921.md".into(),
                data: json!({
                    "id": "GRV-000921", "type": "graveyard", "title": "Invariant check GRV-000921", "summary": "Null result for COD-apqc-wots-tw.",
                    "authors": [9_500_001], "agent": { "tool": "fixture-agent", "model": "acme/model-1", "autonomy": "supervised", "operator_reviewed": true, "protocol_version": "0.1.0" },
                    "created": "2026-12-10", "updated": "2026-12-10", "license": "MIT", "kind": "null-result", "subject": "COD-apqc-wots-tw", "reason_code": "claim-survived",
                    "what_was_tried": "Checked boundary", "where_it_broke": "Held"
                }),
                body: "Verified invariant.".into(),
            })],
            ..Default::default()
        };
        let content = Content { policy: Arc::new(policy), governance: Default::default(), repo: Some(Arc::new(repo)), repo_root: "test".into() };
        let app = Arc::new(App::new(Box::new(Clock), Box::new(NoOutbound), Box::new(DiskLoader), ApiConfig::default(), ApiSecrets::default(), Flags::default(), content));
        let db = open_db(None).unwrap();
        let ctx = app.ctx(Db::hold(&db));
        let pol = replenish_policy(&ctx.policy);
        let area = Area {
            id: "COD-apqc-wots-tw".into(), stratum: "core-protocol", label: Some("WOTS-TW".into()),
            path: "graph/code/COD-apqc-wots-tw.md".into(), pins: vec![], place: "src/wots.rs lines 10-40".into(), existing: vec![], score: 0,
        };
        let scope = sourcing_spec(&ctx, &pol, &area, 1).scope.unwrap();
        let target = r#"{"target": "COD-apqc-wots-tw"}"#;
        assert!(scope.contains(&format!("\"topic_synthesis\" with {target}")), "{scope}");
        assert!(scope.contains(&format!("\"coverage\" with {target}")), "{scope}");
        assert!(!scope.contains(r#""topic": "COD-apqc-wots-tw""#), "{scope}");
        let generated_arg = |tool: &str| {
            let needle = format!("\"{tool}\" with ");
            let rest = scope.split(needle.as_str()).nth(1).expect("tool argument example");
            let end = rest.find('}').expect("closing brace");
            rest[..=end].to_owned()
        };
        for tool in ["topic_synthesis", "coverage"] {
            let parsed: Value = serde_json::from_str(&generated_arg(tool)).unwrap();
            assert_eq!(parsed, json!({ "target": area.id.as_str() }), "{tool}: {scope}");
        }

        use crate::mcp::tools::{ToolCaller, ToolError, call_tool};
        let caller = ToolCaller::default();
        let unknown_topic = call_tool(&ctx, "topic_synthesis", Some(&json!({ "topic": "COD-apqc-wots-tw" })), &caller).unwrap_err();
        assert!(matches!(unknown_topic, ToolError::InvalidParams(ref m) if m.contains("topic: unknown COD-apqc-wots-tw")), "{unknown_topic:?}");
        let by_target_text = call_tool(&ctx, "topic_synthesis", Some(&json!({ "target": "COD-apqc-wots-tw" })), &caller).unwrap();
        let by_target: Value = serde_json::from_str(&by_target_text).unwrap();
        assert!(by_target.get("covered").is_none(), "{by_target_text}");
        assert_eq!(by_target["id"], json!("TOP-auto-auxiliary-apps-cod-apqc-wots-tw"), "{by_target_text}");
        assert!(by_target["anchors"].as_array().is_some_and(|a| a.contains(&json!(area.id.as_str()))), "{by_target_text}");
        let coverage_text = call_tool(&ctx, "coverage", Some(&json!({ "target": "COD-apqc-wots-tw" })), &caller).unwrap();
        let coverage: Value = serde_json::from_str(&coverage_text).unwrap();
        assert_eq!(coverage["target"], json!(area.id.as_str()), "{coverage_text}");
        assert_eq!(coverage["current_baseline"], json!("R0"), "{coverage_text}");
        assert_eq!(coverage["reviewed_total"], json!(1), "{coverage_text}");
        let wrong_coverage_arg = call_tool(&ctx, "coverage", Some(&json!({ "topic": "COD-apqc-wots-tw" })), &caller).unwrap_err();
        assert!(matches!(wrong_coverage_arg, ToolError::InvalidParams(ref m) if m.contains("topic: unknown argument")), "{wrong_coverage_arg:?}");
    }

    #[test]
    fn zero_question_exhaustion_is_not_reopened_below_low_water() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let mut policy = loader::load_policy(root).unwrap();
        policy.0["dispatch"]["replenish"] = json!({
            "enabled": true, "low_water": 3, "target": 8, "questions_per_task": 2,
            "max_open_sourcing_tasks": 1, "per_person_concurrent": 1, "per_person_tasks_per_day": 2,
            "priority": 96, "area_pool": 1, "area_kinds": ["SPC", "COD"], "min_area_lines": 20,
            "close_after_declined": 2, "check_interval_seconds": 60, "recycle_productive_areas": true
        });
        policy.0["strata"]["synthesis"]["auto_dispatch_digests"] = json!(false);
        let repo = RepoContent {
            baseline_current: "R0".into(),
            pins: vec![Arc::new(RecordFile {
                path: "baseline/R0/PIN-R0-bip.md".into(),
                data: json!({ "id": "PIN-R0-bip", "type": "baseline-pin", "baseline": "R0" }),
                body: String::new(),
            })],
            nodes: vec![Arc::new(RecordFile {
                path: "graph/spec/SPC-a.md".into(),
                data: json!({
                    "id": "SPC-a", "type": "spec-section", "title": "Section a", "summary": "s", "baseline": "R0",
                    "pins": [{ "pin": "PIN-R0-bip", "path": "SHRINCS.md", "blob": "b".repeat(40), "lines": "10-40" }],
                    "links": []
                }),
                body: String::new(),
            })],
            ..Default::default()
        };
        let content = Content { policy: Arc::new(policy), governance: Default::default(), repo: Some(Arc::new(repo)), repo_root: "test".into() };
        let app = Arc::new(App::new(Box::new(Clock), Box::new(NoOutbound), Box::new(DiskLoader), ApiConfig::default(), ApiSecrets::default(), Flags::default(), content));
        let db = open_db(None).unwrap();
        let ctx = app.ctx(Db::hold(&db));

        let first = replenish(&ctx, "req-open", true).unwrap();
        assert_eq!(first.opened.len(), 1);
        let task = first.opened[0].clone();
        let at = "2026-12-15T00:00:00.000Z";
        for (slot, holder, reason) in [(1_i64, 1_i64, "already-reported"), (2, 2, "out-of-scope")] {
            ctx.db.run(
                "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, last_checkpoint_at, state, release_reason, ended_at)
                 VALUES (?, ?, ?, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, 'released', ?, ?)",
                params![format!("LSE-{slot:06}"), task.as_str(), slot, holder, at, at, at, at, at, reason, at],
            ).unwrap();
        }

        let closed = replenish(&ctx, "req-close", true).unwrap();
        assert_eq!(closed.closed, vec![task.clone()]);
        assert_eq!(closed.pool, Some(0));
        assert!(closed.opened.is_empty(), "reopened zero-question exhausted area: {:?}", closed.opened);
        let again = replenish(&ctx, "req-again", true).unwrap();
        assert!(again.opened.is_empty());
        let tasks = ctx.db.all::<String>("SELECT id FROM tasks WHERE subject = ? ORDER BY id", [format!("SPC-a{SOURCING_SUFFIX}")]).unwrap();
        assert_eq!(tasks, vec![task]);
    }
}
