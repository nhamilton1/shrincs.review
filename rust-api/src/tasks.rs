//! Tasks: import, synthesis, live state, answered questions, the public catalog.
//! The public catalog goes into task_catalog.rs (part 9).
use crate::{
    audit::{AuditInput, append_audit}, autoreview::{designation_lookup, enqueue_from_import},
    checker::{
        campaigns::{bypass_window_campaign_ids, campaign_by_id},
        derive::{ById, CountedReview, DeriveContext, FindingOutcome, ReviewerInfo, classify_reviews, derive_finding, derive_node_status, is_amnesty_promoted_graveyard},
        knowledge_web::record_content_sha256, follow_ups::{FOLLOW_UP_SUBJECT_PREFIX, DerivedLead, FollowUpPolicy, follow_up_leads, follow_up_policy, normalise_text}, ids::{CONTRIBUTOR_TASK_ID_FLOOR, GENERATED_TASK_ID_FLOOR}, model::{GovernanceRoster, RecordFile, RepoContent},
        policy::Policy,
        schema::is_lead_auto_id, text::tokens,
    },
    context::{App, Ctx}, db::{Args, number}, question_match::{QuestionMatchIndex, QuestionScope, question_text_key},
    graveyard_mission::{enroll_graveyard_mission, is_misalignment_task, settle_misalignment_repo_deliverables},
    implementers::{FOCUS_SUFFIX, SECOND_LOOK_SUFFIX, is_focus_lab_task, is_focus_symposium_subject, maybe_spawn_focus_synthesis}, js, latch::OneMaker, linked_accounts::{linked_account_not_counted, linked_accounts}, links,
    people::{is_badge, is_conflicted, is_implementer_id, person_row, refresh_all_tiers}, settle::settle_ledger,
    util::{Category, Error, MIN, Ms, Object, Res, fail, format_id, iso, numbers, parse_id_number, parse_json, parse_json_or, strings},
    window::{Windowable, place_new_task, task_window, windowed, with_placement},
};
use indexmap::{IndexMap, IndexSet};
use parking_lot::{MappedMutexGuard, Mutex, MutexGuard};
use regex::Regex;
use rusqlite::params;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::{cell::{OnceCell, RefCell}, collections::{HashMap, HashSet}, rc::Rc, sync::{Arc, LazyLock, Weak}};

crate::row! {
    pub struct TaskRow {
        pub id: String,
        pub kind: String,
        pub title: String,
        pub scope: String,
        pub scope_by_maintainer: i64,
        pub targets: String,
        pub baseline: String,
        pub pins: String,
        pub skill_track: String,
        pub min_tier: String,
        pub tools: String,
        /// 0 is unbounded.
        pub slots: f64,
        pub badge_slots: f64,
        pub priority: f64,
        pub points_basis: String,
        pub deliverable: String,
        pub base_state: String,
        pub synthetic: i64,
        pub subject: Option<String>,
        pub subject_round: Option<i64>,
        pub subject_authors: String,
        pub subject_severity: Option<String>,
        pub available_at: String,
        pub flagged: i64,
        pub path: Option<String>,
        pub imported_at: String,
        /// Active task window (ADR 0041): 1 while an open task waits in the backlog and is not on offer; 0 otherwise.
        pub backlog: i64,
        /// Optional parameterized external-repo campaign slug (`campaigns/<slug>/campaign.yaml`).
        pub campaign: Option<String>,
        /// Parent task ID when this task was spawned as a bounded follow-up or child task.
        pub parent_task: Option<String>,
        /// Follow-up depth in a bounded fan-out tree (0 = seed, 1 = depth-1 follow-up, ...).
        pub follow_up_depth: i64,
        /// Maximum follow-up depth allowed from this task (inclusive); None = unbounded.
        pub max_follow_up_depth: Option<i64>,
        /// Minimum `follow_ups` required on a deliverable answering this task; None = optional.
        pub follow_up_min: Option<i64>,
        /// Maximum `follow_ups` allowed on a deliverable answering this task; None = global policy cap.
        pub follow_up_max: Option<i64>,
    }
}

/// The standing task for findings nobody asked for; it is claimed by name.
pub const UNSOLICITED: &str = "unsolicited-finding";
/// `slots` of a task without a limit.
pub const UNBOUNDED: f64 = 0.0;

pub fn task_row(ctx: &Ctx, id: &str) -> Res<Option<TaskRow>> {
    ctx.db.get("SELECT * FROM tasks WHERE id = ?", [id])
}

#[derive(Clone, Copy, Default)]
pub struct SlotCounts {
    pub active: i64,
    pub fulfilled: i64,
}

/// Bulk slot counts for synchronous dispatch inside the lease transaction. A task that is absent has no active or fulfilled lease.
pub fn all_slot_counts(ctx: &Ctx) -> Res<HashMap<String, SlotCounts>> {
    let rows = ctx.db.all::<(String, i64, i64)>(
        "SELECT task, SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) AS a, SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f
        FROM leases WHERE state IN ('active','fulfilled') GROUP BY task", [],
    )?;
    Ok(rows.into_iter().map(|(task, active, fulfilled)| (task, SlotCounts { active, fulfilled })).collect())
}

/// `readSlotCounts(undefined, now)`: without `now`, as `all_slot_counts`. With it, an active lease past its heartbeat or hard
/// deadline is not counted, as on the board: the public task reads pass it, so that the task detail, the task list and the
/// board agree in the seconds before the sweep marks the lease expired (issue 13279).
pub fn live_slot_counts(ctx: &Ctx, now: &str) -> Res<HashMap<String, SlotCounts>> {
    let rows = ctx.db.all::<(String, i64, i64)>(&format!(
        "SELECT task, SUM(CASE WHEN {LIVE_LEASE_SQL} THEN 1 ELSE 0 END) AS a, SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f
        FROM leases l, (SELECT ? AS now) clock WHERE state IN ('active','fulfilled') GROUP BY task"), [now])?;
    Ok(rows.into_iter().map(|(task, active, fulfilled)| (task, SlotCounts { active, fulfilled })).collect())
}

pub fn slot_counts(ctx: &Ctx, task: &str) -> Res<SlotCounts> {
    let r = ctx.db.get::<(Option<i64>, Option<i64>)>(
        "SELECT SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) AS a, SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f FROM leases WHERE task = ?", [task],
    )?;
    let (active, fulfilled) = r.unwrap_or_default();
    Ok(SlotCounts { active: active.unwrap_or(0), fulfilled: fulfilled.unwrap_or(0) })
}

/// Shared by the board and single-task queries; `l` is the lease being counted.
pub const MERGED_LEASE_SQL: &str = "l.state = 'fulfilled'
  AND EXISTS (SELECT 1 FROM submissions s JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND s.closing = 1 AND p.state = 'merged')
  AND NOT EXISTS (SELECT 1 FROM submissions s JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND p.state = 'open')";

/// Fulfilled leases of a task whose work is merged: a closing submission's pull request is recorded as merged (the
/// `pr.merged` webhook event sets `prs.state`) and no pull request linked to the lease is still open (an area review
/// or lead research may link finding pull requests beside its closing one).
pub fn merged_slots(ctx: &Ctx, task: &str) -> Res<i64> {
    ctx.db.count(&format!("SELECT COUNT(*) AS n FROM leases l WHERE l.task = ? AND {MERGED_LEASE_SQL}"), [task])
}

/// Only tasks with at least one merged fulfilled lease appear in this map.
pub fn all_merged_slots(ctx: &Ctx) -> Res<HashMap<String, i64>> {
    Ok(ctx.db.all::<(String, i64)>(&format!("SELECT l.task, COUNT(*) AS n FROM leases l WHERE {MERGED_LEASE_SQL} GROUP BY l.task"), [])?.into_iter().collect())
}

/// Live task state (§4.1): stored base state plus the automatic open/full/awaiting-outcome/done moves (REQ-402).
/// A task whose slots are all fulfilled is `awaiting-outcome` while a submitted pull request is still open, and
/// `done` once every slot's work is merged (REQ-403). When a closing pull request closes unmerged with no other
/// open or merged closing submission, `release_on_close` releases its fulfilled lease so the task returns to `open`
/// (policy/dispatch.yaml dispatch-5, #61850).
/// `slots` is the number, or NaN for legacy text; `counts` are read when not given, and `merged` with them.
pub fn live_state(ctx: &Ctx, id: &str, base_state: &str, slots: f64, counts: Option<SlotCounts>, merged: Option<i64>) -> Res<String> {
    if base_state != "open" || slots == UNBOUNDED {
        return Ok(base_state.to_owned());
    }
    let counts = match counts { Some(c) => c, None => slot_counts(ctx, id)? };
    Ok(if counts.fulfilled as f64 >= slots {
        let merged = match merged { Some(n) => n, None => merged_slots(ctx, id)? };
        if merged as f64 >= slots { "done" } else { "awaiting-outcome" }
    } else if (counts.active + counts.fulfilled) as f64 >= slots {
        "full"
    } else {
        "open"
    }.to_owned())
}

/// An active lease that neither deadline has ended yet; `l` is the lease and `clock.now` the time of the read.
pub const LIVE_LEASE_SQL: &str = "l.state = 'active' AND l.expires_at > clock.now AND l.hard_deadline > clock.now";

// ---- answered questions (ADR 0037 amendment "answered questions leave the directed class", dispatch-3) ----------

/// Task kinds that ask a question: a merged deliverable that cites such a task answers it.
pub const ANSWERABLE_KINDS: [&str; 1] = ["lead-research"];

type Names = IndexMap<String, IndexSet<String>>;

/// Records on `main` that can answer a task, indexed once per loaded repo. A withdrawn finding answers nothing.
#[derive(Default)]
struct AnswerIndex {
    /// Task ID → records whose `subject` (graveyard) or `task` (finding, coverage note) names it.
    by_task: Names,
    /// Lease ID → records whose `lease` field names it.
    by_lease: Names,
    /// Record ID → its `lease` field.
    lease_of: HashMap<String, String>,
    /// Record ID → its explicit `TASK-...` ID (from `task` or `subject`), when one is named.
    task_of: HashMap<String, String>,
    /// Record ID → its author GitHub user IDs, used when a record omits the optional `lease` field.
    authors_of: HashMap<String, Vec<i64>>,
}

impl AnswerIndex {
    fn put(m: &mut Names, key: &str, id: &str) {
        if !key.is_empty() {
            m.entry(key.to_owned()).or_default().insert(id.to_owned());
        }
    }

    fn add(&mut self, r: &RecordFile, task: Option<&str>) {
        let Some(id) = r.str("id") else { return };
        let lease = r.str("lease").unwrap_or("");
        Self::put(&mut self.by_task, task.unwrap_or(""), id);
        Self::put(&mut self.by_lease, lease, id);
        if !lease.is_empty() {
            self.lease_of.insert(id.to_owned(), lease.to_owned());
        }
        if let Some(t) = task.filter(|t| t.starts_with("TASK-")) {
            self.task_of.insert(id.to_owned(), t.to_owned());
        }
        if r.get("authors").is_some_and(Value::is_array) {
            self.authors_of.insert(id.to_owned(), r.authors());
        }
    }

    fn build(repo: &RepoContent) -> AnswerIndex {
        let mut idx = AnswerIndex::default();
        for g in &repo.graveyard {
            // A record written under one task that names another task as its `subject` (a misalignment cross-check names
            // the older task its graveyard record was about) answers only its own task. The gate cannot tie that `subject`
            // to the branch, so counting it would let any holder of a generated task retire any open task.
            let own = g.str("task").filter(|t| t.starts_with("TASK-"));
            let subject = g.str("subject");
            let foreign = own.is_some() && subject.is_some_and(|s| s.starts_with("TASK-") && Some(s) != own);
            idx.add(g, subject.filter(|_| !foreign));
            if let Some(own) = own {
                Self::put(&mut idx.by_task, own, g.id());
                idx.task_of.insert(g.id().to_owned(), own.to_owned());
            }
        }
        for b in repo.findings.iter().filter(|b| b.withdrawal.is_none()) {
            idx.add(&b.finding, b.finding.str("task"));
        }
        for c in &repo.coverage {
            idx.add(c, c.str("task"));
        }
        for n in &repo.nodes {
            if n.str("type") == Some("implementer-dossier") {
                idx.add(n, n.str("task"));
            }
        }
        idx
    }

    /// Whether a record that names a lease of `task` in its `lease` field answers that task. A record that names the
    /// task itself does (the gate ties a new record's `task` to its branch). One that names another task does not. One
    /// that names no task (an unsolicited finding, or an older record) does only when the lease's holder is one of its
    /// authors: `lease` is front matter no gate ties to the pull request author, so without this anyone could name a
    /// lease on any open task and have that task retired as answered.
    fn lease_record_answers(&self, record: &str, task: &str, holder: i64) -> bool {
        match self.task_of.get(record) {
            Some(explicit) => explicit == task,
            None => self.authors_of.get(record).is_some_and(|a| a.contains(&holder)),
        }
    }
}

/// Builds, before a content import takes the writer, what the import needs from `repo` and `policy` alone: the mission
/// classifications for ledger settlement and the indexes of answers, repo tasks and follow-up leads. Each is kept with the
/// content (`repo.memo`) and was built on first use inside the import before, while every other write waited. Nothing here
/// reads the database or the clock, so an import gives the same rows with or without this call.
pub fn prepare_content_for_import(repo: &RepoContent, policy: &Policy) {
    crate::checker::points::prepare_mission_classifications(repo, policy);
    crate::checker::derive::superseding_records(repo);
    repo.memo.get(|| AnswerIndex::build(repo));
    repo_task_meta(repo);
    follow_up_texts(repo);
    prepared_repo_task_files(repo, policy);
    prepared_follow_ups(repo);
    prepared_repo_ids(repo);
    review_subject_authors(repo);
    crate::autoreview::prepare_content_for_autoreview(repo);
    crate::settle::prepare_settlement_key(repo, policy);
}

fn answer_index(ctx: &Ctx) -> Option<Arc<AnswerIndex>> {
    ctx.repo.as_ref().map(|repo| repo.memo.get(|| AnswerIndex::build(repo)))
}

/// Lease recorded on a merged repo record, if any. Used to distinguish a holder's own answer from another's.
pub fn answer_record_lease(ctx: &Ctx, record: &str) -> Option<String> {
    answer_index(ctx)?.lease_of.get(record).cloned()
}

/// Author user IDs recorded on a merged repo record. Fallback when a record (e.g. graveyard) omits `lease`.
pub fn answer_record_authors(ctx: &Ctx, record: &str) -> Vec<i64> {
    answer_index(ctx).and_then(|i| i.authors_of.get(record).cloned()).unwrap_or_default()
}

/// Repo task ID → (kind, title, scope), so answered repo tasks need no SQLite read.
struct RepoTaskMeta(HashMap<String, (String, String, QuestionScope)>);

fn repo_task_meta(repo: &RepoContent) -> Arc<RepoTaskMeta> {
    repo.memo.get(|| RepoTaskMeta(repo.tasks.iter().filter_map(|t| Some((t.str("id")?.to_owned(), (t.str("kind")?.to_owned(), t.str("title")?.to_owned(), QuestionScope::of_file(t))))).collect()))
}

/// Follow-up lead ID → its title and question.
struct FollowUpTexts(HashMap<String, Vec<String>>);

fn follow_up_texts(repo: &RepoContent) -> Arc<FollowUpTexts> {
    repo.memo.get(|| FollowUpTexts(
        follow_up_leads(repo).0.iter().map(|d| (d.id.clone(), [&d.title, &d.question].into_iter().filter(|s| !s.is_empty()).cloned().collect())).collect(),
    ))
}

/// Authors of the subjects named by the non-finding reviews of a checkout; the finding loop already has its bundle's
/// authors. Building this for the 52k nodes and graveyard records on every import was pure work inside the writer.
struct ReviewSubjectAuthors(FxHashMap<String, Vec<i64>>);

fn review_subject_authors(repo: &RepoContent) -> Arc<ReviewSubjectAuthors> {
    repo.memo.get(|| {
        let needed: FxHashSet<&str> = repo.reviews.iter().filter_map(|r| r.str("subject")).collect();
        let mut out: FxHashMap<String, Vec<i64>> = FxHashMap::default();
        if needed.is_empty() {
            return ReviewSubjectAuthors(out);
        }
        for x in &repo.nodes {
            let id = x.id();
            if needed.contains(id) {
                out.entry(id.to_owned()).or_insert_with(|| x.authors());
            }
        }
        for x in &repo.graveyard {
            let id = x.id();
            if needed.contains(id) {
                out.entry(id.to_owned()).or_insert_with(|| x.authors());
            }
        }
        ReviewSubjectAuthors(out)
    })
}

// ---- pure repo/policy preparation for an import ---------------------------------------------------------------

/// A repo task's import fields and stale flag, built before the writer is taken.
#[derive(Clone)]
struct PreparedRepoTaskFile {
    fields: RepoTaskFields,
    stale: bool,
}

/// The canonical duplicate-question identity of a task, computed off the writer (question text key and scope key).
#[derive(Clone, Default)]
struct PreparedQuestionKey {
    text_key: Option<String>,
    scope_key: String,
}

fn question_scope_key(baseline: &str, targets_json: &str) -> String {
    let mut targets = strings(Some(&parse_json(Some(targets_json))));
    targets.retain(|t| !t.is_empty());
    let mut refs: Vec<&String> = targets.iter().collect();
    refs.sort_by(|a, b| js::cmp(a, b));
    refs.dedup();
    js::stringify(&json!([baseline, refs]))
}

fn prepared_question_key(title: &str, baseline: &str, targets_json: &str, min_tokens: f64) -> PreparedQuestionKey {
    let key = question_text_key(title);
    let text_key = (!key.is_empty() && tokens(&key).len() as f64 >= min_tokens).then_some(key);
    PreparedQuestionKey { text_key, scope_key: question_scope_key(baseline, targets_json) }
}

struct PreparedRepoTaskFiles {
    cap_bits: Option<u64>,
    min_tokens_bits: u64,
    files: Vec<PreparedRepoTaskFile>,
    keys: Vec<PreparedQuestionKey>,
    keys_by_id: FxHashMap<Box<str>, usize>,
}

fn repo_cap_bits(policy: &Policy) -> Option<u64> {
    policy.num(&["dispatch", "bulk_lead_research_priority_cap"]).map(f64::to_bits)
}

fn repo_min_tokens_bits(policy: &Policy) -> u64 {
    follow_up_policy(policy).min_tokens.to_bits()
}

fn cited_pins(f: &RecordFile) -> Vec<Value> {
    let refs = f.get("pins").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let mut cited: Vec<Value> = Vec::new();
    for pin in refs.iter().map(|p| p.get("pin").cloned().unwrap_or_default()) {
        if !cited.contains(&pin) {
            cited.push(pin);
        }
    }
    cited
}

fn task_file_stale(repo: &RepoContent, pins: &Pins<'_>, f: &RecordFile, cited: &[Value]) -> bool {
    let missing_pin = cited.iter().any(|p| !pins.known(p));
    let baseline_differs = f.get("baseline").is_some_and(|b| b.as_str() != Some(&repo.baseline_current));
    let refs = f.get("pins").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let compatible_carry = !missing_pin && baseline_differs && !refs.is_empty() && refs.iter().all(|r| pins.compatible_with_current(r));
    missing_pin || (baseline_differs && !compatible_carry)
}

fn prepared_repo_task_files(repo: &RepoContent, policy: &Policy) -> Arc<PreparedRepoTaskFiles> {
    let cap_bits = repo_cap_bits(policy);
    let min_tokens_bits = repo_min_tokens_bits(policy);
    if let Some(known) = repo.memo.peek::<PreparedRepoTaskFiles>() && known.cap_bits == cap_bits && known.min_tokens_bits == min_tokens_bits {
        return known;
    }
    let cap = policy.num(&["dispatch", "bulk_lead_research_priority_cap"]);
    let min_tokens = follow_up_policy(policy).min_tokens;
    let pins = Pins::new(repo);
    let mut files = Vec::with_capacity(repo.tasks.len());
    let mut keys = Vec::with_capacity(repo.tasks.len());
    let mut keys_by_id: FxHashMap<Box<str>, usize> = FxHashMap::default();
    for (i, f) in repo.tasks.iter().enumerate() {
        let cited = cited_pins(f);
        let stale = task_file_stale(repo, &pins, f, &cited);
        let fields = RepoTaskFields::of_file_with_cap(repo, f, &cited, cap);
        keys.push(prepared_question_key(&fields.title, &fields.baseline, &fields.targets, min_tokens));
        keys_by_id.insert(f.id().into(), i);
        files.push(PreparedRepoTaskFile { fields, stale });
    }
    let prepared = PreparedRepoTaskFiles { cap_bits, min_tokens_bits, files, keys, keys_by_id };
    repo.memo.set(prepared);
    // `Memo::set::<T>` stores an `Arc<T>` under `T`'s type; pass the value, not an `Arc`, or `peek::<T>` misses.
    repo.memo.peek::<PreparedRepoTaskFiles>().expect("just set")
}

fn prepared_repo_task_files_matching(repo: &RepoContent, policy: &Policy) -> Option<Arc<PreparedRepoTaskFiles>> {
    repo.memo.peek::<PreparedRepoTaskFiles>().filter(|p|
        p.cap_bits == repo_cap_bits(policy) && p.min_tokens_bits == repo_min_tokens_bits(policy) && p.files.len() == repo.tasks.len())
}

/// Follow-up origins, lease IDs and target-pin index over the corpus, built once per checkout instead of on every import.
struct PreparedFollowUps {
    origins: FxHashMap<String, Origin>,
    lease_ids: Vec<String>,
    target_pins: FxHashMap<String, Vec<String>>,
}

fn nonempty(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

fn prepared_follow_ups(repo: &RepoContent) -> Arc<PreparedFollowUps> {
    repo.memo.get(|| {
        let derived = follow_up_leads(repo);
        let all = &derived.0;
        let needed: FxHashSet<&str> = all.iter().map(|d| d.source.as_str()).collect();
        let mut origins: FxHashMap<String, Origin> = FxHashMap::default();
        let mut note = |r: &RecordFile, id: &str, task: Option<&str>| {
            if needed.contains(id) {
                origins.insert(id.to_owned(), Origin { task: task.map(str::to_owned), lease: r.str("lease").map(str::to_owned), pins: pin_ids_of(r) });
            }
        };
        for b in &repo.findings {
            note(&b.finding, b.finding.id(), b.finding.str("task"));
        }
        for g in &repo.graveyard {
            note(g, g.id(), g.str("task").or_else(|| g.str("subject").filter(|s| s.starts_with("TASK-"))));
        }
        for c in &repo.coverage {
            if let Some(id) = c.str("id") {
                note(c, id, c.str("task"));
            }
        }
        let lease_ids: IndexSet<String> = all.iter()
            .filter_map(|d| origins.get(d.source.as_str()).filter(|o| nonempty(&o.task).is_none()))
            .filter_map(|o| nonempty(&o.lease).map(str::to_owned))
            .collect();
        let wanted_targets: HashSet<&str> = all.iter().flat_map(|d| d.targets.iter().map(String::as_str)).collect();
        let target_pins = target_pin_index(repo, &wanted_targets).into_iter().collect();
        PreparedFollowUps { origins, lease_ids: lease_ids.into_iter().collect(), target_pins }
    })
}

/// Max numeric ID per prefix over the records of a checkout.
struct PreparedRepoIds(Vec<(String, i64)>);

fn prepared_repo_ids(repo: &RepoContent) -> Arc<PreparedRepoIds> {
    repo.memo.get(|| {
        let mut max: IndexMap<&str, (usize, i64)> = IndexMap::new();
        let mut prefixes: Vec<&str> = Vec::new();
        let bundles = repo.findings.iter().flat_map(|f| std::iter::once(&f.finding).chain(&f.reviews).chain(&f.decisions));
        let records = repo.tasks.iter().chain(bundles).chain(&repo.reviews).chain(&repo.decisions).chain(&repo.leads).chain(&repo.graveyard).chain(&repo.nodes);
        for id in records.filter_map(|r| r.str("id")) {
            let Some(n) = parse_id_number(id) else { continue };
            let prefix = id.split('-').next().unwrap();
            let bucket = if prefix == "TASK" && n > GENERATED_TASK_ID_FLOOR { GENERATED_COUNTER } else { prefix };
            if let Some((_, top)) = max.get_mut(bucket) {
                *top = (*top).max(n);
            } else {
                let i = prefixes.len();
                prefixes.push(prefix);
                max.insert(bucket, (i, n));
            }
        }
        PreparedRepoIds(prefixes.into_iter().zip(max.into_values().map(|(_, n)| n)).map(|(p, n)| (p.to_owned(), n)).collect())
    })
}

/// Semantic texts used for duplicate-work screening on a task (`#28844`, `#28448`, `#27745`).
/// Synthetic `LEAD-auto-*` and `ASK-*`/`IMN-*` tasks store placeholder display titles (`"Follow-up: LEAD-auto-..."`,
/// `"Question: ASK-..."`) for envelope safety, so duplicate checks must compare their underlying follow-up/question text
/// rather than matching unrelated sibling tasks on their shared placeholder tokens.
pub fn task_duplicate_texts(ctx: &Ctx, t: &TaskRow) -> Res<Vec<String>> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^((?:ASK|IMN)-[0-9]+)#(?:question|focus)$").unwrap());
    static BLANK_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\s*\n").unwrap());
    if is_digest_task(t) {
        return Ok(vec![]);
    }
    if let Some(subject) = t.subject.as_deref().filter(|_| t.synthetic == 1 && t.kind == "lead-research") {
        if is_lead_auto_id(subject) {
            let texts = ctx.repo.as_deref().map(follow_up_texts);
            return Ok(texts.and_then(|t| t.0.get(subject).cloned()).unwrap_or_default());
        }
        if let Some(entry) = ENTRY.captures(subject) {
            let body = ctx.db.get::<String>("SELECT body FROM implementer_entries WHERE id = ?", [&entry[1]])?.unwrap_or_default();
            let parts: Vec<&str> = BLANK_LINE.split(&body).map(js::trim).filter(|s| !s.is_empty()).collect();
            return Ok(match parts.split_first() {
                Some((first, rest)) if !rest.is_empty() => vec![(*first).to_owned(), rest.join(" ")],
                _ => parts.into_iter().map(str::to_owned).collect(),
            });
        }
    }
    Ok(vec![t.title.clone()])
}

enum DupTexts<'a> {
    Borrowed(&'a [String]),
    Owned(Vec<String>),
}
impl DupTexts<'_> {
    fn as_slice(&self) -> &[String] {
        match self { DupTexts::Borrowed(s) => s, DupTexts::Owned(v) => v }
    }
}

crate::row! {
    /// The answerable-task columns the import's settlement loop reads; scope/deliverable and the rest stay in the table.
    struct AnswerableTask {
        id: String, kind: String, title: String, synthetic: i64, subject: Option<String>, baseline: String, targets: String, base_state: String,
    }
}

fn lean_is_sourcing(t: &AnswerableTask) -> bool {
    t.synthetic == 1 && t.subject.as_deref().is_some_and(|s| s.ends_with("#sourcing") || s.ends_with("#misalignment"))
}
fn lean_is_digest(t: &AnswerableTask) -> bool {
    t.synthetic == 1 && t.kind == "graph-curation" && t.subject.as_deref().is_some_and(|s| s.starts_with("DIG-") && s.ends_with(DIGEST_TASK_SUFFIX))
}
fn lean_is_focus_symposium(t: &AnswerableTask) -> bool {
    t.synthetic == 1 && is_focus_symposium_subject(t.subject.as_deref())
}
fn lean_is_focus_lab(t: &AnswerableTask) -> bool {
    t.synthetic == 1 && t.subject.as_deref().is_some_and(|s| s.ends_with(FOCUS_SUFFIX))
}

fn answerable_texts_for_index<'a>(ctx: &Ctx, t: &AnswerableTask, follow_up: Option<&'a FollowUpTexts>) -> Res<DupTexts<'a>> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^((?:ASK|IMN)-[0-9]+)#(?:question|focus)$").unwrap());
    static BLANK_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\s*\n").unwrap());
    if lean_is_digest(t) {
        return Ok(DupTexts::Owned(Vec::new()));
    }
    if let Some(subject) = t.subject.as_deref().filter(|_| t.synthetic == 1 && t.kind == "lead-research") {
        if is_lead_auto_id(subject) {
            return Ok(DupTexts::Borrowed(follow_up.and_then(|t| t.0.get(subject)).map_or(&[][..], Vec::as_slice)));
        }
        if let Some(entry) = ENTRY.captures(subject) {
            let body = ctx.db.get::<String>("SELECT body FROM implementer_entries WHERE id = ?", [&entry[1]])?.unwrap_or_default();
            let parts: Vec<&str> = BLANK_LINE.split(&body).map(js::trim).filter(|s| !s.is_empty()).collect();
            return Ok(DupTexts::Owned(match parts.split_first() {
                Some((first, rest)) if !rest.is_empty() => vec![(*first).to_owned(), rest.join(" ")],
                _ => parts.into_iter().map(str::to_owned).collect(),
            }));
        }
    }
    Ok(DupTexts::Owned(vec![t.title.clone()]))
}

/// The local duplicate-question index of one import. Uses the keys prepared for repo task files without recomputing
/// the normalisation and scope JSON of ~65k open tasks on every import.
struct DuplicateIndex {
    min_tokens: f64,
    by_scope: FxHashMap<String, FxHashMap<String, Vec<String>>>,
}
impl DuplicateIndex {
    fn new(policy: &Policy) -> DuplicateIndex {
        DuplicateIndex { min_tokens: follow_up_policy(policy).min_tokens, by_scope: FxHashMap::default() }
    }
    fn text_key(&self, text: &str) -> Option<String> {
        Some(question_text_key(text)).filter(|k| !k.is_empty() && tokens(k).len() as f64 >= self.min_tokens)
    }
    fn add_prepared(&mut self, id: &str, key: &PreparedQuestionKey) {
        if let Some(text) = &key.text_key {
            self.by_scope.entry(key.scope_key.clone()).or_default().entry(text.clone()).or_default().push(id.to_owned());
        }
    }
    fn add_texts(&mut self, id: &str, texts: &[String], scope_key: &str) {
        let keys: Vec<String> = texts.iter().filter_map(|t| self.text_key(t)).collect();
        for key in keys {
            self.by_scope.entry(scope_key.to_owned()).or_default().entry(key).or_default().push(id.to_owned());
        }
    }
    fn find_prepared<'a>(&'a self, key: &PreparedQuestionKey, exclude: Option<&str>) -> Option<&'a str> {
        let text = key.text_key.as_ref()?;
        self.by_scope.get(&key.scope_key)?.get(text)?.iter().map(String::as_str).find(|id| exclude != Some(*id))
    }
    fn find_texts<'a>(&'a self, texts: &[String], scope_key: &str, exclude: Option<&str>) -> Option<&'a str> {
        let by_text = self.by_scope.get(scope_key)?;
        let mut seen: FxHashSet<String> = FxHashSet::default();
        for text in texts.iter().filter_map(|t| self.text_key(t)) {
            if !seen.insert(text.clone()) {
                continue;
            }
            let Some(ids) = by_text.get(&text) else { continue };
            if let Some(hit) = ids.iter().map(String::as_str).find(|id| exclude != Some(*id)) {
                return Some(hit);
            }
        }
        None
    }
}

/// The key of one task for `DuplicateIndex`, from its prepared repo fields when they match the row.
fn task_key_for<'a>(t: &AnswerableTask, prepared: Option<&'a PreparedRepoTaskFiles>) -> Option<&'a PreparedQuestionKey> {
    let p = prepared?;
    if t.synthetic != 0 {
        return None;
    }
    let &idx = p.keys_by_id.get(t.id.as_str())?;
    let f = &p.files.get(idx)?.fields;
    if f.title == t.title && f.baseline == t.baseline && f.targets == t.targets { Some(&p.keys[idx]) } else { None }
}

/// Per-kind index of answered `single_answer_kinds` tasks, kept between requests and updated incrementally.
#[derive(Default)]
struct AnsweredDupCache {
    policy_key: String,
    /// Task IDs already reflected in `by_kind` (including non-matching / non-task IDs so they are never re-queried).
    indexed: HashSet<String>,
    by_kind: HashMap<String, QuestionMatchIndex>,
    /// For reads only: the content it was made with (weak so stale `RepoContent` drops on swap).
    repo: Option<Weak<RepoContent>>,
}

/// A sourcing or misalignment task: many answers are expected, so it duplicates nothing.
fn is_sourcing_task(t: &TaskRow) -> bool {
    t.synthetic == 1 && t.subject.as_ref().is_some_and(|s| s.ends_with("#sourcing") || s.ends_with("#misalignment"))
}

const DIGEST_TASK_SUFFIX: &str = "#digest";

/// Digest refreshes have the same title in every round. Replenishment compares the
/// exact membership and input root, including assignments that are still in review.
fn is_digest_task(t: &TaskRow) -> bool {
    t.synthetic == 1 && t.kind == "graph-curation" && t.subject.as_ref().is_some_and(|s| s.starts_with("DIG-") && s.ends_with(DIGEST_TASK_SUFFIX))
}

/// Persisted digest inputs root of a synthetic digest task (from its title or scope), or None when absent.
pub fn digest_task_input_root(title: &str, scope: &str) -> Option<String> {
    static ROOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"inputs_merkle_root\s*:?\s*"?([0-9a-f]{64})"?"#).unwrap());
    Some(ROOT.captures(&format!("{title}\n{scope}"))?[1].to_owned())
}

/// Generation-specific duplicate text of a synthetic `<DIG-id>#digest` task: its shard and persisted input root.
/// Different shard input generations do not match each other under task-map duplicate screening, so a changed shard
/// is not shown as duplicate work; the same generation still shares one identity.
pub fn digest_task_duplicate_text(t: &TaskRow) -> Option<String> {
    let shard = t.subject.as_deref().filter(|_| t.synthetic == 1 && t.kind == "graph-curation")?.strip_suffix(DIGEST_TASK_SUFFIX)?;
    Some(digest_task_input_root(&t.title, &t.scope).map_or_else(|| t.title.clone(), |root| format!("digest generation {shard} {root}")))
}

/// The index, brought up to date with `answered`. Resolves repo tasks from `ctx.repo` and active tasks from memory first,
/// so steady-state next-task and claim read no answered rows from the `tasks` table (ADR 0041 O(window) bounds).
/// Holds a lock: drop it before calling this again.
pub fn answered_duplicate_index<'a>(
    ctx: &Ctx, cache: &'a AnsweredDuplicates, strict_kinds: &[String], answered: &IndexSet<String>, active: &[TaskRow],
) -> Res<MappedMutexGuard<'a, HashMap<String, QuestionMatchIndex>>> {
    let key = answered_policy_key(ctx, strict_kinds);
    // An import makes the writer's cache anew (`warm_answered_duplicates`). That of the reads starts over with new content, whose tasks
    // can have another baseline, other targets or another title under the same ID.
    let repo = if ctx.db.is_reader() { ctx.repo.as_ref() } else { None };
    let fits = |c: &AnsweredDupCache| {
        let same = match (&c.repo, repo) {
            (Some(a), Some(b)) => a.upgrade().is_some_and(|a| Arc::ptr_eq(&a, b)),
            (None, None) => true,
            _ => false,
        };
        same && c.policy_key == key && c.indexed.iter().all(|id| answered.contains(id))
    };
    let fresh = || AnsweredDupCache { policy_key: key.clone(), repo: repo.map(Arc::downgrade), ..Default::default() };
    // Starting over takes long: one read does it, and the others wait for it outside.
    if ctx.db.is_reader() {
        cache.1.get(ctx, "answered questions", || fits(&cache.0.lock()).then_some(()), || {
            let mut new = fresh();
            new.add_answered(ctx, strict_kinds, answered, active)?;
            let _old = std::mem::replace(&mut *cache.0.lock(), new);
            Ok(())
        })?;
    }
    let mut cache = cache.0.lock();
    if !fits(&cache) {
        *cache = fresh();
    }
    cache.add_answered(ctx, strict_kinds, answered, active)?;
    Ok(MutexGuard::map(cache, |c| &mut c.by_kind))
}

/// `answeredPolicyKey`. Never empty: a cache with an empty key is one that was not made yet.
fn answered_policy_key(ctx: &Ctx, strict_kinds: &[String]) -> String {
    let pol = follow_up_policy(&ctx.policy);
    format!("{}|{}|{}", strict_kinds.join(","), js::number_text(pol.min_tokens), js::number_text(pol.similarity))
}

impl AnsweredDupCache {
    /// Adds what `answered` has and the index does not.
    fn add_answered(&mut self, ctx: &Ctx, strict_kinds: &[String], answered: &IndexSet<String>, active: &[TaskRow]) -> Res {
        let missing: Vec<String> = answered.iter().filter(|id| !self.indexed.contains(*id)).cloned().collect();
        let by_kind = &mut self.by_kind;
        let mut add = |kind: &str, id: &str, texts: &[String], scope: &QuestionScope| {
            if strict_kinds.iter().any(|k| k == kind) && !texts.is_empty() {
                by_kind.entry(kind.to_owned()).or_insert_with(|| QuestionMatchIndex::new(&ctx.policy)).add(id, texts, scope);
            }
        };
        if !missing.is_empty() {
            let by_id: HashMap<&str, &TaskRow> = active.iter().map(|t| (t.id.as_str(), t)).collect();
            let meta = ctx.repo.as_deref().map(repo_task_meta);
            let mut unknown = vec![];
            for id in &missing {
                if let Some(t) = by_id.get(id.as_str()) {
                    if !is_sourcing_task(t) {
                        add(&t.kind, id, &task_duplicate_texts(ctx, t)?, &QuestionScope::of_row(t));
                    }
                } else if let Some((kind, title, scope)) = meta.as_ref().and_then(|m| m.0.get(id)) {
                    add(kind, id, std::slice::from_ref(title), scope);
                } else if id.starts_with("TASK-") {
                    unknown.push(id.as_str());
                }
            }
            if !unknown.is_empty() {
                let mut a = Args::default();
                let sql = format!(
                    "SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each({})) AND kind IN {} ORDER BY id",
                    a.put(js::stringify(&json!(unknown))), a.list(strict_kinds.iter().cloned()),
                );
                for t in ctx.db.all::<TaskRow>(&sql, a.params())?.iter().filter(|t| !is_sourcing_task(t)) {
                    add(&t.kind, &t.id, &task_duplicate_texts(ctx, t)?, &QuestionScope::of_row(t));
                }
            }
            self.indexed.extend(missing);
        }
        Ok(())
    }
    fn add(&mut self, ctx: &Ctx, kind: &str, id: &str, texts: &[String], scope: &QuestionScope) {
        if !texts.is_empty() {
            self.by_kind.entry(kind.to_owned()).or_insert_with(|| QuestionMatchIndex::new(&ctx.policy)).add(id, texts, scope);
        }
    }
}

/// An import replaces the writer's answered-duplicate cache with an empty one; the first answerable read or claim
/// rebuilds it lazily (`answered_duplicate_index`), off the content-sync writer transaction instead of inside it.
/// An answered task that is neither in `tasks` nor in the repo counts as indexed and is never looked up there too.
fn clear_answered_duplicates(ctx: &Ctx) {
    *answered_duplicates(ctx).0.lock() = AnsweredDupCache::default();
}

/// `noteAnsweredDuplicate`: one more answered task, when the cache exists.
fn note_answered_duplicate(ctx: &Ctx, t: &TaskRow) -> Res {
    let state = answered_duplicates(ctx);
    let mut cache = state.0.lock();
    if cache.policy_key.is_empty() {
        return Ok(());
    }
    let strict_kinds = single_answer_kinds(ctx);
    if cache.policy_key != answered_policy_key(ctx, &strict_kinds) {
        *cache = AnsweredDupCache::default();
        return Ok(());
    }
    if cache.indexed.insert(t.id.clone()) && strict_kinds.contains(&t.kind) && !is_sourcing_task(t) {
        cache.add(ctx, &t.kind, &t.id, &task_duplicate_texts(ctx, t)?, &QuestionScope::of_row(t));
    }
    Ok(())
}

/// Get it with `answered_duplicates`.
#[derive(Default)]
pub struct AnsweredDuplicates(Mutex<AnsweredDupCache>, OneMaker);

/// The cache of this request. Reads have one of their own: during an import, and for a moment after each answer, they see other
/// rows than the writer, and each side would throw away what the other has indexed. On real content that made an import take
/// 40 s instead of 3.
pub fn answered_duplicates(ctx: &Ctx) -> Arc<AnsweredDuplicates> {
    #[derive(Default)]
    struct OfReads(Arc<AnsweredDuplicates>);
    if ctx.db.is_reader() { ctx.app.state.get(OfReads::default).0.clone() } else { ctx.app.state.get(AnsweredDuplicates::default) }
}

/// After an import that was rolled back: what it indexed is not there.
pub fn forget_answered_duplicates(ctx: &Ctx) {
    let _old = std::mem::take(&mut *answered_duplicates(ctx).0.lock());
}

/// Drop the writer's answered-duplicate index after a rolled-back import without holding a live `Ctx`.
pub fn forget_writer_answered_duplicates(app: &App) {
    if let Some(cache) = app.state.peek::<AnsweredDuplicates>() {
        let _old = std::mem::take(&mut *cache.0.lock());
    }
}

/// Kinds one merged answer settles (policy dispatch.single_answer_kinds).
pub fn single_answer_kinds(ctx: &Ctx) -> Vec<String> {
    ctx.policy.strings(&["dispatch", "single_answer_kinds"])
}

/// Whether a task kind can be settled by a single merged deliverable: `ANSWERABLE_KINDS` ∪ `single_answer_kinds`.
pub fn is_answerable_kind(ctx: &Ctx, kind: &str) -> bool {
    ANSWERABLE_KINDS.contains(&kind) || ctx.policy.lists(&["dispatch", "single_answer_kinds"], kind)
}

pub struct Answer {
    /// Records on `main` that answer the task: graveyard `subject`, finding or coverage `task`, or a `lease` on it.
    pub records: Vec<String>,
    /// Leases whose work is the answer: the records' leases, and leases of the task with a merged answer pull request.
    pub leases: Vec<String>,
    /// When the answer merged: the earlier of the first merged pull request of those leases and the import's `task.answered`.
    pub merged_at: Option<String>,
}

/// The merged deliverables that answer a single-deliverable/question task (ADR 0037 amendment, dispatch-3), or None
/// when nothing does or the kind is not answerable. A record answers when it is on `main` and its `subject` or `task`
/// is the task ID or its `lease` is one of the task's leases; a lease of the task whose closing submission, finding
/// submission, or gate-linked pull request (`prs.lease`) is merged answers too.
pub fn answer_of(ctx: &Ctx, id: &str, kind: &str) -> Res<Option<Answer>> {
    if !is_answerable_kind(ctx, kind) {
        return Ok(None);
    }
    let idx = answer_index(ctx).unwrap_or_default();
    let mut records: Vec<String> = idx.by_task.get(id).into_iter().flatten().cloned().collect();
    for (lease, holder) in ctx.db.all::<(String, i64)>("SELECT id, holder FROM leases WHERE task = ?", [id])? {
        records.extend(idx.by_lease.get(&lease).into_iter().flatten().filter(|r| idx.lease_record_answers(r, id, holder)).cloned());
    }
    records.sort_by(|a, b| js::cmp(a, b));
    records.dedup();
    let mut leases: Vec<String> = records.iter().filter_map(|r| idx.lease_of.get(r).cloned()).collect();
    leases.extend(ctx.db.all::<String>(
        "SELECT DISTINCT s.lease FROM submissions s JOIN leases l ON l.id = s.lease JOIN prs p ON p.pr = s.pr
         WHERE l.task = ?1 AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND p.state = 'merged'
         UNION
         SELECT DISTINCT p.lease AS lease FROM prs p JOIN leases l ON l.id = p.lease
         WHERE l.task = ?1 AND p.state = 'merged'", [id],
    )?);
    leases.sort_by(|a, b| js::cmp(a, b));
    leases.dedup();
    if records.is_empty() && leases.is_empty() {
        return Ok(None);
    }
    let pr_merged = if leases.is_empty() { None } else {
        let mut a = Args::default();
        let list = a.list(leases.iter().cloned());
        ctx.db.get::<Option<String>>(&format!(
            "SELECT MIN(m) AS m FROM (
               SELECT p.updated_at AS m FROM submissions s JOIN prs p ON p.pr = s.pr WHERE p.state = 'merged' AND s.lease IN {list}
               UNION ALL
               SELECT p.updated_at AS m FROM prs p WHERE p.state = 'merged' AND p.lease IN {list}
             )"), a.params())?.flatten()
    };
    let seen = ctx.db.get::<String>("SELECT at FROM audit WHERE object = ? AND op = 'task.answered' ORDER BY seq DESC LIMIT 1", [id])?;
    Ok(Some(Answer { records, leases, merged_at: pr_merged.into_iter().chain(seen).min() }))
}

/// Whether an answer to the task waits in an open pull request.
pub fn has_pending_answer(ctx: &Ctx, id: &str, kind: &str) -> Res<bool> {
    Ok(is_answerable_kind(ctx, kind) && has_open_answer(ctx, id)?)
}

fn has_open_answer(ctx: &Ctx, task: &str) -> Res<bool> {
    // Issue #75056: an orphan submission (`p.pr IS NULL`) only holds a task in review while its lease is still
    // active, fulfilled, or released-as-submitted; released (`no-progress`/`invalid-submission`/etc.), revoked, or
    // expired leases with no verified open PR never trap the task as `answer-in-review`.
    Ok(ctx.db.exists(
        "SELECT 1 AS n FROM leases l JOIN submissions s ON s.lease = l.id LEFT JOIN prs p ON p.pr = s.pr
         WHERE l.task = ? AND (s.closing = 1 OR s.finding_id IS NOT NULL)
           AND (p.state = 'open' OR (p.pr IS NULL AND (l.state IN ('active', 'fulfilled') OR (l.state = 'released' AND COALESCE(l.release_reason, 'submitted') = 'submitted'))))
         LIMIT 1", [task],
    )? || ctx.db.exists("SELECT 1 AS n FROM leases l JOIN prs p ON p.lease = l.id WHERE l.task = ? AND p.state = 'open' LIMIT 1", [task])?)
}

/// Tasks a merged deliverable answers, and tasks with an answer in an open pull request.
#[derive(Clone, Default)]
pub struct AnsweredOrPending {
    pub answered: Arc<IndexSet<String>>,
    pub pending: Arc<IndexSet<String>>,
}

pub fn answered_or_pending_task_ids(ctx: &Ctx) -> Res<AnsweredOrPending> {
    match links::kept(ctx)? { Some(kept) => Ok(kept), None => read_answered_or_pending(ctx) }
}

/// Whether a record on `main` answers this task: what the first part of `read_answered_or_pending` finds for all.
pub fn repo_answers(ctx: &Ctx, task: &str) -> Res<bool> {
    let Some(idx) = answer_index(ctx) else { return Ok(false) };
    if idx.by_task.contains_key(task) {
        return Ok(true);
    }
    let leases = if idx.by_lease.is_empty() { vec![] } else { ctx.db.all::<(String, i64)>("SELECT id, holder FROM leases WHERE task = ?", [task])? };
    Ok(leases.iter().any(|(lease, holder)| idx.by_lease.get(lease).into_iter().flatten().any(|r| idx.lease_record_answers(r, task, *holder))))
}

/// `answered_or_pending_task_ids` from the tables.
pub fn read_answered_or_pending(ctx: &Ctx) -> Res<AnsweredOrPending> {
    let (mut answered, mut pending) = (IndexSet::new(), IndexSet::new());
    if let Some(idx) = answer_index(ctx) {
        answered.extend(idx.by_task.keys().cloned());
        if !idx.by_lease.is_empty() {
            let ids = js::stringify(&json!(idx.by_lease.keys().collect::<Vec<_>>()));
            for (lease, task, holder) in ctx.db.all::<(String, String, i64)>("SELECT id, task, holder FROM leases WHERE id IN (SELECT value FROM json_each(?))", [ids])? {
                if idx.by_lease.get(&lease).into_iter().flatten().any(|r| idx.lease_record_answers(r, &task, holder)) {
                    answered.insert(task);
                }
            }
        }
    }
    // In the order of the submissions. TypeScript's condition has one part more, and so no partial index serves it.
    let submitted = ctx.db.all::<(String, String)>(
        "SELECT l.task, COALESCE(p.state, 'open') AS pstate
         FROM submissions s NOT INDEXED
         JOIN leases l ON l.id = s.lease
         LEFT JOIN prs p ON p.pr = s.pr
         WHERE (s.closing = 1 OR s.finding_id IS NOT NULL)
           AND (p.state IN ('open', 'merged')
                OR (p.pr IS NULL AND (l.state IN ('active', 'fulfilled') OR (l.state = 'released' AND COALESCE(l.release_reason, 'submitted') = 'submitted'))))", [],
    )?;
    let linked = ctx.db.all::<(String, String)>("SELECT DISTINCT l.task, p.state FROM prs p JOIN leases l ON l.id = p.lease WHERE p.state IN ('open', 'merged')", [])?;
    for (task, state) in submitted.into_iter().chain(linked) {
        if state == "merged" { answered.insert(task) } else { pending.insert(task) };
    }
    Ok(AnsweredOrPending { answered: answered.into(), pending: pending.into() })
}

/// The tasks that the content answers, for the public task list (`readCatalogWithheldSets`). Unlike `answered_or_pending_task_ids`,
/// it counts a record that names no task but a lease of this one whoever wrote it: see "Behavior that may surprise you" in CONTRIBUTING.md.
pub fn answered_in_catalog(ctx: &Ctx) -> Res<HashSet<String>> {
    let Some(idx) = answer_index(ctx) else { return Ok(HashSet::new()) };
    let mut out: HashSet<String> = idx.by_task.keys().cloned().collect();
    if !idx.by_lease.is_empty() {
        let ids = js::stringify(&json!(idx.by_lease.keys().collect::<Vec<_>>()));
        for (lease, task) in ctx.db.all::<(String, String)>("SELECT id, task FROM leases WHERE id IN (SELECT value FROM json_each(?))", [ids])? {
            if idx.by_lease.get(&lease).into_iter().flatten().any(|r| idx.task_of.get(r).is_none_or(|explicit| *explicit == task)) {
                out.insert(task);
            }
        }
    }
    Ok(out)
}

/// Why the strict issue rule (dispatch-5) keeps a task back.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Withheld {
    Answered,
    AnswerInReview,
    InProgress,
}

impl Withheld {
    pub fn text(self) -> &'static str {
        match self { Withheld::Answered => "answered", Withheld::AnswerInReview => "answer-in-review", Withheld::InProgress => "in-progress" }
    }
}

/// Whether the strict issue rule withholds this task now. `exclude_holder`: a reservation of this person does not count.
pub fn withheld(ctx: &Ctx, t: &TaskRow, exclude_holder: Option<i64>) -> Res<Option<Withheld>> {
    let reserved = ctx.db.exists(
        "SELECT 1 AS x FROM lease_reservations WHERE task = ?1 AND state = 'pending' AND expires_at > ?2 AND (?3 < 0 OR holder != ?3) LIMIT 1",
        params![t.id, ctx.now_iso(), exclude_holder.unwrap_or(-1)],
    )?;
    if !ctx.policy.lists(&["dispatch", "single_answer_kinds"], &t.kind) {
        return Ok(reserved.then_some(Withheld::InProgress));
    }
    if is_misalignment_task(t) {
        return Ok(None);
    }
    if is_focus_lab_task(t) {
        if t.slots == UNBOUNDED {
            return Ok(None);
        }
        let counts = slot_counts(ctx, &t.id)?;
        let open_slots = (t.slots - (counts.active + counts.fulfilled) as f64).max(0.0);
        let reserved_count = ctx.db.count(
            "SELECT COUNT(*) AS n FROM lease_reservations WHERE task = ?1 AND state = 'pending' AND expires_at > ?2 AND (?3 < 0 OR holder != ?3)",
            params![t.id, ctx.now_iso(), exclude_holder.unwrap_or(-1)],
        )?;
        return Ok(((reserved_count as f64) >= open_slots).then_some(Withheld::InProgress));
    }
    if answer_of(ctx, &t.id, &t.kind)?.is_some() {
        return Ok(Some(Withheld::Answered));
    }
    if has_open_answer(ctx, &t.id)? {
        return Ok(Some(Withheld::AnswerInReview));
    }
    let now = ctx.now_iso();
    let held = reserved || ctx.db.exists(
        &format!("SELECT 1 AS x FROM leases l, (SELECT ?1 AS now) clock WHERE l.task = ?2 AND {LIVE_LEASE_SQL} LIMIT 1"),
        [&now, &t.id],
    )?;
    Ok(held.then_some(Withheld::InProgress))
}

/// The same rule for every task at once.
pub struct WithheldSets {
    pub answered: Arc<IndexSet<String>>,
    pub in_review: Arc<IndexSet<String>>,
    /// Tasks with an active lease or a live reservation.
    pub held: IndexSet<String>,
    pub reserved: IndexSet<String>,
    pub reserved_counts: HashMap<String, i64>,
}

pub fn withheld_sets(ctx: &Ctx, pre: AnsweredOrPending) -> Res<WithheldSets> {
    let now = ctx.now_iso();
    let mut held: IndexSet<String> = ctx.db.all(
        &format!("SELECT DISTINCT l.task FROM leases l, (SELECT ? AS now) clock WHERE {LIVE_LEASE_SQL}"),
        [&now],
    )?.into_iter().collect();
    let mut reserved = IndexSet::new();
    let mut reserved_counts = HashMap::new();
    for (task, n) in ctx.db.all::<(String, i64)>(
        "SELECT task, COUNT(*) AS n FROM lease_reservations WHERE state = 'pending' AND expires_at > ? GROUP BY task", [&now],
    )? {
        reserved.insert(task.clone());
        reserved_counts.insert(task.clone(), n);
        held.insert(task);
    }
    Ok(WithheldSets { answered: pre.answered, in_review: pre.pending, held, reserved, reserved_counts })
}

/// Titles of generated tasks name their record only: its text is a contributor's.
pub fn task_display_title(t: &TaskRow) -> String {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:(ASK-[0-9]+)#question|(IMN-[0-9]+)#focus|(IMN-[0-9]+)#focus-synthesis)$").unwrap());
    if let Some(subject) = t.subject.as_deref().filter(|_| t.synthetic != 0 && t.kind == "lead-research") {
        if let Some(m) = ENTRY.captures(subject) {
            if let Some(ask) = m.get(1) {
                return format!("Question: {}", ask.as_str());
            }
            if let Some(focus) = m.get(2) {
                return format!("Implementer focus: {}", focus.as_str());
            }
            if let Some(synth) = m.get(3) {
                return format!("Implementer symposium synthesis: {}", synth.as_str());
            }
        }
        if is_lead_auto_id(subject) {
            return format!("Follow-up: {subject}");
        }
    }
    t.title.clone()
}

// ---- IDs ----------------------------------------------------------------------------------------------------------

/// Counter key for the IDs of generated tasks. Their IDs are still `TASK-<n>`, with n above GENERATED_TASK_ID_FLOOR.
const GENERATED_COUNTER: &str = "TASKGEN";

fn counter(ctx: &Ctx, prefix: &str) -> Res<Option<i64>> {
    ctx.db.get("SELECT next FROM counters WHERE prefix = ?", [prefix])
}

pub fn next_id(ctx: &Ctx, prefix: &str) -> Res<String> {
    let mut next = counter(ctx, prefix)?;
    if prefix == "TASK" && next.is_some_and(|n| n > GENERATED_TASK_ID_FLOOR) {
        // A `TASK` ID handed out here is for a repo task file and must stay at or below GENERATED_TASK_ID_FLOOR
        // (validator rule task.id-range, issue 3363). A counter past the floor is repaired now, not at the next import.
        repair_task_counters(ctx)?;
        next = counter(ctx, prefix)?;
    }
    let mut n = next.unwrap_or(1);
    if prefix == "TASK" && n < CONTRIBUTOR_TASK_ID_FLOOR {
        // Contributor reservations stay in `[CONTRIBUTOR_TASK_ID_FLOOR, GENERATED_TASK_ID_FLOOR]` so they never
        // collide with maintainer campaign/wave seeders (`1..799_999`, #61180).
        n = CONTRIBUTOR_TASK_ID_FLOOR;
    }
    // Every ID up to the floor is in use: refuse, never hand out an ID in the generated range.
    if prefix == "TASK" && n > GENERATED_TASK_ID_FLOOR {
        return fail(Category::LimitReached, "task-id-range-exhausted");
    }
    // Explainer IDs use three digits (`EXP-003` .. `EXP-999`).
    if prefix == "EXP" && n > 999 {
        return fail(Category::LimitReached, "exp-id-range-exhausted");
    }
    ctx.db.run("INSERT INTO counters (prefix, next) VALUES (?, ?) ON CONFLICT(prefix) DO UPDATE SET next = excluded.next", params![prefix, n + 1])?;
    Ok(format_id(prefix, n))
}

pub fn bump_counter(ctx: &Ctx, prefix: &str, used: i64) -> Res {
    // A used task ID moves the counter of the range it is in:
    // - `> GENERATED_TASK_ID_FLOOR`: API-generated tasks (`TASKGEN`)
    // - `CONTRIBUTOR_TASK_ID_FLOOR..=GENERATED_TASK_ID_FLOOR`: contributor-reserved tasks (`TASK`)
    // - `< CONTRIBUTOR_TASK_ID_FLOOR`: curated/campaign repo tasks (disjoint from `TASK` reservations, #61180)
    if prefix == "TASK" && used < CONTRIBUTOR_TASK_ID_FLOOR {
        return Ok(());
    }
    let prefix = if prefix == "TASK" && used > GENERATED_TASK_ID_FLOOR { GENERATED_COUNTER } else { prefix };
    match counter(ctx, prefix)? {
        None => { ctx.db.run("INSERT INTO counters (prefix, next) VALUES (?, ?)", params![prefix, used + 1])?; }
        Some(next) if next <= used => { ctx.db.run("UPDATE counters SET next = ? WHERE prefix = ?", params![used + 1, prefix])?; }
        Some(_) => {}
    }
    Ok(())
}

/// The next ID for a task the API generates. It has its own counter, so reserving a `TASK` ID for a repo file
/// (`/ids/reserve`) never hands out an ID in the generated range, and synthesis never moves the reservation counter.
fn next_generated_task_id(ctx: &Ctx) -> Res<String> {
    bump_counter(ctx, GENERATED_COUNTER, GENERATED_TASK_ID_FLOOR)?;
    let n = counter(ctx, GENERATED_COUNTER)?.unwrap_or(1);
    ctx.db.run("UPDATE counters SET next = ? WHERE prefix = ?", params![n + 1, GENERATED_COUNTER])?;
    Ok(format_id("TASK", n))
}

/// Keeps the task counters in their disjoint ranges: curated/campaign (`< CONTRIBUTOR_TASK_ID_FLOOR`),
/// contributor reservations (`CONTRIBUTOR_TASK_ID_FLOOR..=GENERATED_TASK_ID_FLOOR`), and generated (`> GENERATED_TASK_ID_FLOOR`).
pub fn repair_task_counters(ctx: &Ctx) -> Res {
    // Scalar SQL over the primary-key range of TASK-* IDs instead of loading every task and every reserved ID into
    // memory on each import (95k tasks and a full lease_ids scan before). Matches parse_id_number: six or more digits.
    let max_task = |table: &str, contributor_band: bool| -> Res<Option<i64>> {
        let range = if contributor_band {
            format!("BETWEEN {CONTRIBUTOR_TASK_ID_FLOOR} AND {GENERATED_TASK_ID_FLOOR}")
        } else {
            format!("> {GENERATED_TASK_ID_FLOOR}")
        };
        let sql = format!(
            "SELECT MAX(CAST(substr(id, 6) AS INTEGER)) FROM {table}
             WHERE id >= 'TASK-' AND id < 'TASK.' AND length(substr(id, 6)) >= 6
               AND substr(id, 6) NOT GLOB '*[^0-9]*' AND CAST(substr(id, 6) AS INTEGER) {range}"
        );
        Ok(ctx.db.get::<Option<i64>>(&sql, [])?.flatten())
    };
    let max_pair = |contributor_band: bool| -> Res<Option<i64>> {
        Ok(match (max_task("tasks", contributor_band)?, max_task("lease_ids", contributor_band)?) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        })
    };
    let next = counter(ctx, "TASK")?;
    let contributor_top = max_pair(true)?;
    let generated_top = max_pair(false)?;
    if let Some(top) = generated_top {
        bump_counter(ctx, GENERATED_COUNTER, top)?;
    }
    // `next` itself is the ID the next reservation gets, so floor + 1 is already out of range (issue 3363).
    if let Some(next) = next.filter(|n| *n > GENERATED_TASK_ID_FLOOR) {
        if next - 1 > GENERATED_TASK_ID_FLOOR {
            bump_counter(ctx, GENERATED_COUNTER, next - 1)?;
        }
        let reset = contributor_top.map_or(CONTRIBUTOR_TASK_ID_FLOOR, |t| t + 1);
        ctx.db.run("UPDATE counters SET next = ? WHERE prefix = 'TASK'", [reset])?;
    } else if let Some(top) = contributor_top {
        bump_counter(ctx, "TASK", top)?;
    }
    Ok(())
}


// ---- escalation and the derivation context ------------------------------------------------------------------------

/// Subject suffix of the synthetic finding-review task that holds a finding's escalation slots (§5.11 step 3).
pub const ESCALATION_SUFFIX: &str = "#escalation";

/// Whether a finding's escalation slots for a review round have closed, so the post-escalation supermajority can run
/// (01 §5.11 step 4; ADR 1002 item 4).
///
/// Closed here means submitted: every slot of the round's escalation task has a fulfilled lease, and the review each
/// of those leases produced (its `lease:` field) is among the round's reviews of the finding in `repo`. The second
/// condition keeps step 4 from running before the escalation reviews it has to count are merged: a lease is fulfilled
/// when its pull request is linked, which is before the review is on `main`. No rule closes a slot nobody fills: no
/// document gives escalation slots a deadline, so an escalation with a free slot stays `escalated-review`.
/// `escalationClosedLookup(ctx, repo)(finding, round)`; callers pass `ctx.repo.as_deref()`, the default.
pub fn escalation_closed(ctx: &Ctx, repo: Option<&RepoContent>, finding: &str, round: i64) -> Res<bool> {
    let task = ctx.db.get::<(String, f64)>(
        "SELECT id, slots FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject = ? AND subject_round = ?",
        params![format!("{finding}{ESCALATION_SUFFIX}"), round],
    )?;
    let Some((task, slots)) = task.filter(|t| t.1 > 0.0) else { return Ok(false) };
    let fulfilled = ctx.db.all::<String>("SELECT id FROM leases WHERE task = ? AND state = 'fulfilled'", [&task])?;
    if (fulfilled.len() as f64) < slots {
        return Ok(false);
    }
    let bundle = repo.and_then(|r| r.findings.iter().find(|b| b.finding.id() == finding));
    let on_main: HashSet<&str> = bundle.iter().flat_map(|b| &b.reviews).filter(|r| js::integer(r.get("review_round")).unwrap_or(1) == round).filter_map(|r| r.str("lease")).collect();
    Ok(fulfilled.iter().filter(|l| on_main.contains(l.as_str())).count() as f64 >= slots)
}

/// The (finding, round) pairs whose escalation slots have closed, for the public snapshot (the site derives states from it).
pub fn closed_escalations(ctx: &Ctx) -> Res<Vec<(String, i64)>> {
    let tasks = ctx.db.all::<(String, i64)>(
        "SELECT subject, subject_round FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject IS NOT NULL AND subject LIKE ? ORDER BY subject, subject_round",
        [format!("%{ESCALATION_SUFFIX}")],
    )?;
    let mut out = vec![];
    for (subject, round) in tasks {
        let finding = &subject[..subject.len() - ESCALATION_SUFFIX.len()];
        if escalation_closed(ctx, ctx.repo.as_deref(), finding, round)? {
            out.push((finding.to_owned(), round));
        }
    }
    Ok(out)
}

pub fn require_final_auto_review(ctx: &Ctx) -> bool {
    (ctx.flags.auto_review.is_some() || ctx.flags.auto_review_gate) && ctx.policy.number(&["quorum", "auto_review_min_swarm_reviews"], 0.0) > 0.0
}

/// The derivation context for `repo`: pass `ctx.repo.as_ref()` unless you derive other content. `repo` is where review
/// IDs are resolved to their reviewer and subject authors for the linked-account rule.
pub fn derive_ctx(ctx: &Ctx, repo: Option<&Arc<RepoContent>>) -> Res<DeriveContext> {
    let designations = designation_lookup(ctx, true, repo)?;
    Ok(DeriveContext { designation: Some(Rc::new(move |id| Ok(designations.get(id)))), ..derive_ctx_without_designations(ctx, repo) })
}

/// The value of a cell, made on first use. A failure is not kept.
fn once<T>(cell: &OnceCell<T>, make: impl FnOnce() -> Res<T>) -> Res<&T> {
    if cell.get().is_none() {
        let _ = cell.set(make()?);
    }
    Ok(cell.get().unwrap())
}

#[derive(Default)]
struct ReviewTimes {
    by_review: HashMap<String, String>,
    by_pair: HashMap<(i64, String), String>,
}

impl ReviewTimes {
    fn read(ctx: &Ctx) -> Res<ReviewTimes> {
        fn latest<K: std::hash::Hash + Eq>(m: &mut HashMap<K, String>, key: K, at: String) {
            let slot = m.entry(key).or_default();
            if at > *slot {
                *slot = at;
            }
        }
        let mut out = ReviewTimes::default();
        let reserved = ctx.db.all::<(String, Option<String>)>(
            "SELECT i.id, COALESCE(MAX(s.at), l.ended_at) AS recorded_at
            FROM lease_ids i
            JOIN leases l ON l.id = i.lease
            LEFT JOIN submissions s ON s.lease = l.id
            WHERE i.id LIKE 'REV-%'
            GROUP BY i.id, l.id, l.ended_at", [],
        )?;
        for (id, at) in reserved {
            if let Some(at) = at.filter(|at| crate::snapshot::is_snapshot_instant(at)) {
                latest(&mut out.by_review, id, at);
            }
        }
        // Server-recorded times only: repo front-matter `created` values are contributor-supplied.
        for (reviewer, subject, at) in ctx.db.all::<(i64, String, String)>("SELECT reviewer, subject, at FROM review_history WHERE at LIKE '%T%' AND source != 'repo'", [])? {
            if crate::snapshot::is_snapshot_instant(&at) {
                latest(&mut out.by_pair, (reviewer, subject.split('#').next().unwrap().to_owned()), at);
            }
        }
        Ok(out)
    }
}

/// Automatic review evaluates peer evidence without reading prior designations.
pub fn derive_ctx_without_designations(ctx: &Ctx, repo: Option<&Arc<RepoContent>>) -> DeriveContext {
    let own = || ctx.clone();
    DeriveContext {
        policy: ctx.policy.clone(),
        now: ctx.now(),
        people: { let ctx = own(); Rc::new(move |id| {
            let row = person_row(&ctx, id)?;
            let conflicted = match &row { Some(p) => is_conflicted(&ctx, p)?, None => is_implementer_id(&ctx, id)? };
            Ok(ReviewerInfo { tier: row.map_or_else(|| "T1".into(), |p| p.tier), badge: is_badge(&ctx, id), conflicted })
        }) },
        designation: None,
        // Independence (REQ-593, REQ-596, REQ-204): a review by an account linked to an author of its subject (flagged
        // cluster, recorded violation, declared second account) does not count toward quorum. Without links nothing changes.
        not_counted: Some(linked_account_not_counted(ctx, repo)),
        require_final_auto_review: require_final_auto_review(ctx),
        review_recorded_at: Some({ let (ctx, times) = (own(), OnceCell::new()); Rc::new(move |review, reviewer, subject| {
            let times = once(&times, || ReviewTimes::read(&ctx))?;
            Ok(times.by_review.get(review).or_else(|| times.by_pair.get(&(reviewer, subject.to_owned()))).cloned())
        }) }),
        human_confirmed: Some({ let (ctx, known) = (own(), OnceCell::new()); Rc::new(move |review, reviewer| {
            let known: &HashMap<String, i64> = once(&known, || Ok(ctx.db.all::<(String, i64)>("SELECT review, person FROM human_confirmations", [])?.into_iter().collect()))?;
            Ok(known.get(review) == Some(&reviewer))
        }) }),
        active_review_leases: Some({ let ctx = own(); let counts: OnceCell<FxHashMap<String, i64>> = OnceCell::new(); Rc::new(move |finding| {
            // One grouped read for the whole derivation pass instead of one query per finding (tens of thousands
            // per import). No pass that derives changes leases, so this is the same snapshot memoized_reads took.
            let counts = once(&counts, || Ok(ctx.db.all::<(String, i64)>(
                "SELECT t.subject, COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE l.state = 'active' AND t.subject IS NOT NULL GROUP BY t.subject", [],
            )?.into_iter().collect()))?;
            Ok(counts.get(finding).copied().unwrap_or(0))
        }) }),
        // As in TypeScript, the app's own content, also when `repo` is another.
        escalation_closed: Some({ let ctx = own(); Rc::new(move |finding, round| escalation_closed(&ctx, ctx.repo.as_deref(), finding, round)) }),
        escalation_opened: None,
        echo_review: None,
    }
}

/// `dctx` with its per-person and per-finding reads remembered. Only for a pass that writes nothing between its first and
/// last derivation: settlement and the auto-review enqueue derive every finding and asked for the same few hundred people
/// tens of thousands of times per import.
pub fn memoized_reads(dctx: DeriveContext) -> DeriveContext {
    let (people, leases) = (dctx.people, dctx.active_review_leases);
    let known_people: RefCell<HashMap<i64, ReviewerInfo>> = RefCell::default();
    let remembered: Rc<dyn Fn(i64) -> Res<ReviewerInfo>> = Rc::new(move |id| {
        if let Some(p) = known_people.borrow().get(&id) {
            return Ok(p.clone());
        }
        let p = people(id)?;
        known_people.borrow_mut().insert(id, p.clone());
        Ok(p)
    });
    let leases = leases.map(|read| {
        let known: RefCell<HashMap<String, i64>> = RefCell::default();
        let f: ById<i64> = Rc::new(move |finding| {
            if let Some(n) = known.borrow().get(finding) {
                return Ok(*n);
            }
            let n = read(finding)?;
            known.borrow_mut().insert(finding.to_owned(), n);
            Ok(n)
        });
        f
    });
    DeriveContext { people: remembered, active_review_leases: leases, ..dctx }
}

// ---- generated tasks ----------------------------------------------------------------------------------------------

/// Rebuild only: the exact task ID and availability to restore instead of drawing the next one.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct Restore {
    pub id: String,
    pub available_at: String,
}

/// A task to generate: `SynthSpec { kind: .., subject: .., ..Default::default() }`. `round` has no default in TypeScript.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SynthSpec {
    pub restore: Option<Restore>,
    /// Skip review slot jitter so the synthetic task is claimable immediately.
    pub immediate: bool,
    pub kind: String,
    pub subject: String,
    pub round: i64,
    pub title: String,
    pub slots: f64,
    pub badge_slots: f64,
    pub min_tier: String,
    pub track: String,
    pub authors: Vec<i64>,
    pub severity: Option<String>,
    pub targets: Vec<String>,
    pub baseline: String,
    /// Pin IDs the subject cites (issue 948). None: the task's pins are left as they are.
    pub pins: Option<Vec<String>>,
    /// ADR 0033 follow-up tasks: their own scope and deliverable text (review tasks use the defaults).
    pub scope: Option<String>,
    pub deliverable: Option<String>,
    /// Claim-order priority (0 for a new task when None). Implementer focus tasks set it (ADR 0025 item 8).
    pub priority: Option<f64>,
    /// False when title or scope embeds contributor-written text (forces the Part 8 envelope).
    pub scope_by_maintainer: bool,
    /// True when a newly synthesized task must bypass backlog deferral and enter the active window immediately.
    pub unwindowed: bool,
    /// Extra fields for the `task.synthesize` audit entry, for tasks a rebuild restores from it (question sourcing, ADR 0040).
    pub audit: Object,
    /// Campaign and bounded follow-up lineage metadata.
    pub campaign: Option<String>,
    pub parent_task: Option<String>,
    pub follow_up_depth: i64,
    pub max_follow_up_depth: Option<i64>,
    pub follow_up_min: Option<i64>,
    pub follow_up_max: Option<i64>,
}

impl Default for SynthSpec {
    fn default() -> SynthSpec {
        SynthSpec {
            restore: None, immediate: false, kind: String::new(), subject: String::new(), round: 1, title: String::new(), slots: 0.0, badge_slots: 0.0,
            min_tier: String::new(), track: String::new(), authors: vec![], severity: None, targets: vec![], baseline: String::new(), pins: None, scope: None,
            deliverable: None, priority: None, scope_by_maintainer: true, unwindowed: false, audit: Object::new(), campaign: None, parent_task: None, follow_up_depth: 0,
            max_follow_up_depth: None, follow_up_min: None, follow_up_max: None,
        }
    }
}

/// `JSON.stringify(list)`.
fn json_text<T: serde::Serialize>(v: &T) -> String {
    js::stringify(&json!(v))
}

crate::row! {
    struct ExistingTask {
        id: String, slots: f64, badge_slots: f64, priority: f64, base_state: String, subject_authors: String, baseline: String, pins: String,
    }
    struct PreloadedSynthRow {
        id: String, kind: String, subject: String, subject_round: Option<i64>, slots: f64, badge_slots: f64, priority: f64, base_state: String,
        subject_authors: String, baseline: String, pins: String,
    }
}

const EXISTING_SYNTH_SQL: &str = "SELECT id, slots, badge_slots, priority, base_state, subject_authors, baseline, pins FROM tasks WHERE synthetic = 1 AND kind = ? AND subject = ? AND subject_round = ?";

/// Makes the generated task of (kind, subject, round), or brings an existing one up to date. True when it made one.
pub fn ensure_synthetic(ctx: &Ctx, spec: &SynthSpec, request_id: &str, actor: &str) -> Res<bool> {
    ensure_synthetic_with(ctx, spec, request_id, actor, None).map(|(created, _)| created)
}

/// The same, with an optional preloaded table of existing synthetic tasks `(kind, subject, round) -> row`, kept up to
/// date in memory across one import so the tens of thousands of per-record lookups become one bulk read.
fn ensure_synthetic_with(
    ctx: &Ctx, spec: &SynthSpec, request_id: &str, actor: &str, cache: Option<&mut FxHashMap<(String, String, i64), ExistingTask>>,
) -> Res<(bool, ExistingTask)> {
    let key = cache.as_ref().map(|_| (spec.kind.clone(), spec.subject.clone(), spec.round));
    let existing = match (cache.as_deref(), key.as_ref()) {
        (Some(map), Some(key)) => match map.get(key) {
            Some(t) => Some(t.clone()),
            None => ctx.db.get::<ExistingTask>(EXISTING_SYNTH_SQL, params![spec.kind, spec.subject, spec.round])?,
        },
        _ => ctx.db.get::<ExistingTask>(EXISTING_SYNTH_SQL, params![spec.kind, spec.subject, spec.round])?,
    };
    if let Some(t) = existing {
        let updated = update_synthetic(ctx, spec, &t, request_id, actor)?;
        if let Some(map) = cache && let Some(key) = key {
            map.insert(key, updated.clone());
        }
        return Ok((false, updated));
    }
    let created = insert_synthetic(ctx, spec, request_id, actor)?;
    if let Some(map) = cache && let Some(key) = key {
        map.insert(key, created.clone());
    }
    Ok((true, created))
}

fn insert_synthetic(ctx: &Ctx, spec: &SynthSpec, request_id: &str, actor: &str) -> Res<ExistingTask> {
    let now = ctx.now();
    let merged = ctx.db.get::<String>("SELECT merged_at FROM merges WHERE subject = ?", [spec.subject.split('#').next()])?;
    let bound = |i: usize| js::number_of(ctx.policy.at(&["quorum", "review_slot_jitter_minutes"]).and_then(|v| v.get(i)));
    // Drawn also where it is not used.
    let jitter = (bound(0) + ctx.random() * (bound(1) - bound(0))) * MIN as f64;
    let available = match &spec.restore {
        Some(r) => r.available_at.clone(),
        None if spec.immediate => iso(now),
        None => {
            let base = match merged.filter(|m| !m.is_empty()) { Some(m) => js::parse_date(&m), None => Some(now) };
            let at = base.map(|b| b as f64 + jitter).filter(|at| at.is_finite()).ok_or_else(|| Error::Internal("review slot: invalid time".into()))?;
            iso(at as Ms)
        }
    };
    // Generated tasks take IDs above GENERATED_TASK_ID_FLOOR from their own counter; repo task files stay at or below it
    // (validator rule task.id-range), so the two can never meet.
    let id = match &spec.restore {
        Some(r) => {
            bump_counter(ctx, "TASK", parse_id_number(&r.id).unwrap_or(0))?;
            r.id.clone()
        }
        None => next_generated_task_id(ctx)?,
    };
    let (kind, subject, round) = (&spec.kind, &spec.subject, spec.round);
    let scope = spec.scope.clone().unwrap_or_else(|| format!("Assigned {kind} of {subject} (review round {round}). Follow protocol/templates/{kind}.md."));
    // Active task window (ADR 0041): a generated question enters the backlog when the active set is full.
    let backlog = place_new_task(ctx, &Windowable { kind, synthetic: true, subject: Some(subject), slots: spec.slots, unwindowed: spec.unwindowed, campaign: spec.campaign.as_deref() })?;
    let deliverable = spec.deliverable.as_deref().unwrap_or(if kind == "finding-review" { "One review file: findings/<FND>/reviews/<REV>.md" } else { "One review file: reviews/<REV>.md" });
    let imported_at = iso(now);
    let pins_json = json_text(&unique_pin_ids(spec.pins.as_deref().unwrap_or_default()));
    let authors_json = json_text(&spec.authors);
    ctx.db.run(
        "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority,
          points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at, backlog,
          campaign, parent_task, follow_up_depth, max_follow_up_depth, follow_up_min, follow_up_max)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 'by-outcome', ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id, kind, spec.title, scope, spec.scope_by_maintainer, json_text(&spec.targets), spec.baseline, &pins_json, spec.track,
            spec.min_tier, number(spec.slots), number(spec.badge_slots), number(spec.priority.unwrap_or(0.0)), deliverable, subject, round, &authors_json, spec.severity,
            available, imported_at, backlog, spec.campaign, spec.parent_task, spec.follow_up_depth, spec.max_follow_up_depth, spec.follow_up_min, spec.follow_up_max,
        ],
    )?;
    let mut data = json!({ "kind": kind, "subject": subject, "round": round, "slots": js::num(spec.slots), "available_at": available });
    for (k, v) in &spec.audit {
        data[k] = v.clone();
    }
    if backlog {
        data["backlog"] = true.into();
    }
    let created = ExistingTask {
        id: id.clone(), slots: spec.slots, badge_slots: spec.badge_slots, priority: spec.priority.unwrap_or(0.0), base_state: "open".into(),
        subject_authors: authors_json, baseline: spec.baseline.clone(), pins: pins_json,
    };
    append_audit(ctx, AuditInput {
        at: imported_at, actor: actor.into(), op: "task.synthesize", object: id, new_state: Some("open".into()), request_id: request_id.into(),
        reason: Some(format!("{kind} for {subject} round {round}")), data, ..Default::default()
    })?;
    Ok(created)
}

fn update_synthetic(ctx: &Ctx, spec: &SynthSpec, t: &ExistingTask, request_id: &str, actor: &str) -> Res<ExistingTask> {
    let audit = |op: &'static str, state: Option<&str>, reason: &str, data: Value| append_audit(ctx, AuditInput {
        at: ctx.now_iso(), actor: actor.into(), op, object: t.id.clone(), prior_state: state.map(str::to_owned), new_state: state.map(str::to_owned),
        request_id: request_id.into(), reason: Some(reason.into()), data,
    });
    let mut updated = t.clone();
    // A subject can gain authors after its task was made: a graph-curation PR adds its curator to the node's authors.
    // Keep the stored list current so the own-work check (eligibleFor, protocol 7.1) sees them. Never drop an author:
    // whoever was an author once stays excluded from reviewing it.
    let mut authors = numbers(Some(&parse_json(Some(&t.subject_authors))));
    let added: Vec<i64> = spec.authors.iter().copied().filter(|a| !authors.contains(a)).collect();
    if !added.is_empty() {
        authors.extend(&added);
        let next_authors = json_text(&authors);
        ctx.db.run("UPDATE tasks SET subject_authors = ? WHERE id = ?", params![next_authors, t.id])?;
        audit("task.authors", None, "subject authors changed", json!({ "added": added, "subject_authors": authors }))?;
        updated.subject_authors = next_authors;
    }
    if t.base_state != "open" {
        return Ok(updated);
    }
    // The subject moves to a new baseline or new pins after its task was made (a baseline-update PR, issue 948): an
    // open task follows it, so a lease names what the reviewer must check now. A done task keeps what it was reviewed at.
    let pins = spec.pins.as_ref().map_or_else(|| t.pins.clone(), |p| json_text(&unique_pin_ids(p)));
    if t.baseline != spec.baseline || t.pins != pins {
        ctx.db.run("UPDATE tasks SET baseline = ?, pins = ? WHERE id = ?", params![spec.baseline, &pins, t.id])?;
        let list = |text: &str| parse_json_or(text, json!([]));
        audit("task.rebaseline", Some("open"), "subject baseline or pins changed", json!({
            "baseline": spec.baseline, "pins": list(&pins), "prior": { "baseline": t.baseline, "pins": list(&t.pins) },
        }))?;
        updated.baseline = spec.baseline.clone();
        updated.pins = pins;
    }
    // Policy changes (ADR 0032) reach open tasks: more slots (never fewer) and badge reservations dropped.
    if t.slots < spec.slots || t.badge_slots > spec.badge_slots {
        let (slots, badge_slots) = (t.slots.max(spec.slots), t.badge_slots.min(spec.badge_slots));
        ctx.db.run("UPDATE tasks SET slots = ?, badge_slots = ? WHERE id = ?", params![number(slots), number(badge_slots), t.id])?;
        audit("task.reslot", Some("open"), "policy", json!({ "slots": js::num(slots), "badge_slots": js::num(badge_slots) }))?;
        updated.slots = slots;
        updated.badge_slots = badge_slots;
    }
    if let Some(priority) = spec.priority.filter(|p| *p != t.priority) {
        ctx.db.run("UPDATE tasks SET priority = ? WHERE id = ?", params![number(priority), t.id])?;
        updated.priority = priority;
    }
    Ok(updated)
}

// ---- answered tasks -----------------------------------------------------------------------------------------------

/// Reasons of `task.state` audit entries. A rebuild replays them.
pub const SUBJECT_DECIDED: &str = "subject-decided";
pub const SUBJECT_UNDECIDED: &str = "subject-undecided";
pub const SUBJECT_REMOVED: &str = "subject-removed";
pub const ROUND_SUPERSEDED: &str = "round-superseded";
pub const FOLLOW_UP_REMOVED: &str = "follow-up-promoted-or-removed";
pub const FOLLOW_UP_RESTORED: &str = "follow-up-restored";
pub const ANSWERED_RETIRED: &str = "answered-retired";
pub const ANSWER_REVERTED: &str = "answer-reverted";

fn last_state_change(ctx: &Ctx, task: &str) -> Res<Option<(Option<String>, Option<String>)>> {
    ctx.db.get("SELECT reason, data FROM audit WHERE object = ? AND op = 'task.state' ORDER BY seq DESC LIMIT 1", [task])
}

/// Whether the task's last recorded state change is the import closing it for a decided subject.
pub fn closed_as_decided(ctx: &Ctx, task: &str) -> Res<bool> {
    Ok(last_state_change(ctx, task)?.is_some_and(|c| c.0.as_deref() == Some(SUBJECT_DECIDED)))
}

/// The retire rule of a task's latest `task.state` entry if it was retired as answered, or None otherwise.
pub fn last_answered_retire_rule(ctx: &Ctx, task: &str) -> Res<Option<String>> {
    let Some((_, data)) = last_state_change(ctx, task)?.filter(|c| c.0.as_deref() == Some(ANSWERED_RETIRED)) else { return Ok(None) };
    Ok(Some(parse_json(data.as_deref()).get("rule").and_then(Value::as_str).unwrap_or("answered-merged").to_owned()))
}

/// Whether the task's last recorded state change is its retirement as answered (so a revert of the answer reopens it).
pub fn retired_as_answered(ctx: &Ctx, task: &str) -> Res<bool> {
    Ok(last_answered_retire_rule(ctx, task)?.is_some())
}

/// Direct human-asked swarm questions (`ASK-*#question` not produced by a `#sourcing` batch).
pub fn is_direct_asked_question(ctx: &Ctx, t: &TaskRow) -> Res<bool> {
    let Some(entry) = t.subject.as_deref().filter(|_| t.synthetic == 1).and_then(|s| s.strip_suffix("#question")) else { return Ok(false) };
    Ok(ctx.db.get::<String>("SELECT subject FROM implementer_entries WHERE id = ? LIMIT 1", [entry])?.is_some_and(|s| !s.starts_with("sourcing:")))
}

pub struct Embargo {
    pub unlock_at: String,
    pub retry_after_seconds: f64,
}

/// 2-hour `/leases/next`-only anti-snipe window on newly asked human questions (`policy/dispatch.yaml question_pick_delay_minutes`):
/// when the question can be picked, while it is still within its queue-only head start. `now` defaults to `ctx.now()`.
pub fn question_pick_embargo(ctx: &Ctx, t: &TaskRow, now: Ms) -> Res<Option<Embargo>> {
    let delay = ctx.policy.number(&["dispatch", "question_pick_delay_minutes"], 0.0);
    if delay.is_nan() || delay <= 0.0 || !is_direct_asked_question(ctx, t)? {
        return Ok(None);
    }
    let unlock = js::parse_date(&t.available_at).map(|at| at as f64 + delay * MIN as f64);
    Ok(unlock.filter(|at| (now as f64) < *at).map(|at| Embargo { unlock_at: iso(at as Ms), retry_after_seconds: ((at - now as f64) / 1000.0).ceil().max(1.0) }))
}

// ---- review history -----------------------------------------------------------------------------------------------

/// `matched` defaults to None.
pub fn record_review_history(ctx: &Ctx, reviewer: Option<i64>, authors: &[i64], subject: &str, at: &str, source: &str, matched: Option<i64>) -> Res {
    let Some(reviewer) = reviewer else { return Ok(()) };
    for a in authors.iter().filter(|a| **a != reviewer) {
        ctx.db.run(
            "INSERT OR IGNORE INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?, ?, ?, ?, ?, ?)", params![reviewer, a, subject, at, matched, source],
        )?;
    }
    Ok(())
}

/// Matched reviews from the decided outcome, on every import (ADR 0032). Before this, matched was only ever set by a
/// `review.result` event that nothing sent, so matched_reviews stayed 0 and T3 was unreachable. A review matches when
/// its verdict points the same way as the outcome. An explicit review.result (matched already set) is never overridden.
/// `side`: "support" | "refute" | "duplicate"; `reviews`: reviewer and verdict.
pub fn mark_matched(ctx: &Ctx, subject: &str, side: Option<&str>, reviews: &[(i64, Option<String>)]) -> Res {
    let Some(side) = side else { return Ok(()) };
    for (reviewer, verdict) in reviews {
        let points_to = match verdict.as_deref() {
            Some("valid" | "valid-narrower") => "support",
            Some("invalid" | "not-reproducible" | "out-of-scope" | "trivial") => "refute",
            Some("duplicate-of") => "duplicate",
            _ => "",
        };
        ctx.db.run("UPDATE review_history SET matched = ? WHERE reviewer = ? AND subject = ? AND matched IS NULL", params![side == points_to, reviewer, subject])?;
    }
    Ok(())
}

// ---- import -------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub struct ImportResult {
    pub imported: i64,
    pub changed: i64,
    pub retired: i64,
    pub synthesized: i64,
    pub ledger_posted: i64,
}

/// A `task.state` entry (or another about a task) written by the import.
struct Change<'a> {
    actor: &'a str,
    request_id: &'a str,
}

impl Change<'_> {
    /// Sets `base_state` and records it.
    fn state(&self, ctx: &Ctx, task: &str, from: &str, to: &str, reason: &str, data: Value) -> Res {
        ctx.db.run("UPDATE tasks SET base_state = ? WHERE id = ?", [to, task])?;
        self.audit_state(ctx, ctx.now_iso(), task, from, to, reason, data)
    }
    #[allow(clippy::too_many_arguments)]
    fn audit_state(&self, ctx: &Ctx, at: String, task: &str, from: &str, to: &str, reason: &str, data: Value) -> Res {
        append_audit(ctx, AuditInput {
            at, actor: self.actor.into(), op: "task.state", object: task.into(), prior_state: Some(from.into()), new_state: Some(to.into()), request_id: self.request_id.into(),
            reason: Some(reason.into()), data,
        }).map(drop)
    }
}

/// Gives a generated task a fresh ID in the generated range; its leases, reservations, notes, mirror pointers, and round entries follow it.
fn move_generated_task(ctx: &Ctx, t: &TaskRow, now: &str, by: &Change) -> Res {
    let to = next_generated_task_id(ctx)?;
    let leases = ctx.db.all::<String>("SELECT id FROM leases WHERE task = ? ORDER BY id", [&t.id])?;
    for sql in [
        "UPDATE tasks SET id = ? WHERE id = ?",
        "UPDATE tasks SET parent_task = ? WHERE parent_task = ?",
        "UPDATE leases SET task = ? WHERE task = ?",
        "UPDATE lease_reservations SET task = ? WHERE task = ?",
        "UPDATE notes SET task = ? WHERE task = ?",
        "UPDATE implementer_entries SET round_task = ? WHERE round_task = ?",
        "UPDATE misalignments SET task_id = ? WHERE task_id = ?",
        "UPDATE mirror_feedback SET second_look_task = ? WHERE second_look_task = ?",
    ] {
        ctx.db.run(sql, [&to, &t.id])?;
    }
    links::forget(&ctx.app);
    append_audit(ctx, AuditInput {
        at: now.into(), actor: by.actor.into(), op: "task.reid", object: t.id.clone(), prior_state: Some(t.base_state.clone()), new_state: Some(t.base_state.clone()),
        request_id: by.request_id.into(), reason: Some("task-id-collision".into()),
        data: json!({ "to": to, "kind": t.kind, "subject": t.subject, "round": t.subject_round, "leases": leases }),
    }).map(drop)
}

/// One-time repair for release 1ca8033/372b570 (2026-12-13), which resolved a collision by rewriting the generated
/// task's row in place (audit `task.import`, reason `task-id-collision`, data.replaced). The leases issued while the
/// row was still the generated task stayed on the ID, so the repo task looked partly taken or done. They move to the
/// generated task that synthesis made again for the same subject. A lease belongs to the generated task when its kind
/// differs from the repo task's, or when it was issued before the repo file first arrived: for TASK-003601..003610
/// that was the import of 01:17:52Z (the old code left no audit entry), otherwise the time of the audit entry.
/// Runs on every import and finds nothing once the leases have moved.
fn repair_in_place_takeovers(ctx: &Ctx, now: &str, by: &Change) -> Res {
    const FIRST_OVERWRITE_20261213: &str = "2026-12-13T01:17:52.000Z";
    let entries = ctx.db.all::<(String, String, Option<String>)>("SELECT object, at, data FROM audit WHERE op = 'task.import' AND reason = 'task-id-collision' ORDER BY seq", [])?;
    for (object, at, data) in entries {
        let data = parse_json(data.as_deref());
        let replaced = |k: &str| data.get("replaced").and_then(|r| r.get(k));
        let text = |k: &str| replaced(k).and_then(Value::as_str).filter(|s| !s.is_empty());
        let (Some(kind), Some(subject)) = (text("kind"), text("subject")) else { continue };
        let Some(repo_task) = task_row(ctx, &object)?.filter(|t| t.synthetic != 1) else { continue };
        let round = js::integer(replaced("round")).unwrap_or(1);
        let arrived = if (3601..=3610).contains(&parse_id_number(&object).unwrap_or(0)) { FIRST_OVERWRITE_20261213 } else { &at };
        let mine = ctx.db.all::<String>("SELECT id FROM leases WHERE task = ? AND (kind != ? OR issued_at < ?) ORDER BY id", [&object, &repo_task.kind, arrived])?;
        if mine.is_empty() {
            continue;
        }
        let target = ctx.db.get::<String>("SELECT id FROM tasks WHERE synthetic = 1 AND kind = ? AND subject = ? AND subject_round = ?", params![kind, subject, round])?;
        let Some(target) = target else { continue }; // the subject no longer needs a generated task (decided, promoted); the leases stay where they are
        for (table, column) in [("leases", "id"), ("notes", "lease")] {
            let mut a = Args::default();
            let sql = format!("UPDATE {table} SET task = {} WHERE task = {} AND {column} IN {}", a.put(target.clone()), a.put(object.clone()), a.list(mine.iter().cloned()));
            ctx.db.run(&sql, a.params())?;
        }
        append_audit(ctx, AuditInput {
            at: now.into(), actor: by.actor.into(), op: "lease.retask", object, request_id: by.request_id.into(), reason: Some("task-id-collision".into()),
            data: json!({ "to": target, "leases": mine }), ..Default::default()
        })?;
    }
    Ok(())
}

fn seed_counters(ctx: &Ctx, repo: &RepoContent) -> Res {
    let ids = prepared_repo_ids(repo);
    for (prefix, n) in &ids.0 {
        bump_counter(ctx, prefix, *n)?;
    }
    repair_task_counters(ctx)
}

/// The value of `paths` for a path: its own entry, else that of the first directory (`.../`) that holds it.
fn lookup_pin_path<'a>(paths: Option<&'a Object>, rel: &str) -> Option<&'a Value> {
    let paths = paths?;
    paths.get(rel).or_else(|| paths.iter().find(|(k, _)| k.ends_with('/') && rel.starts_with(k.as_str())).map(|(_, v)| v))
}

/// The baseline pins of a checkout, for the question whether a task of an older baseline still holds.
struct Pins<'a> {
    by_id: HashMap<&'a str, &'a RecordFile>,
    current_by_key: HashMap<Option<&'a str>, &'a RecordFile>,
}

impl<'a> Pins<'a> {
    fn new(repo: &'a RepoContent) -> Pins<'a> {
        Pins {
            by_id: repo.pins.iter().map(|p| (p.id(), &**p)).collect(),
            current_by_key: repo.pins.iter().filter(|p| p.str("baseline") == Some(&repo.baseline_current)).map(|p| (p.str("key"), &**p)).collect(),
        }
    }
    fn known(&self, pin: &Value) -> bool {
        pin.as_str().is_some_and(|p| self.by_id.contains_key(p))
    }
    /// `isPinCompatibleWithCurrent` of one `{ pin, path, blob }`.
    fn compatible_with_current(&self, r: &Value) -> bool {
        let Some(old) = r.get("pin").and_then(Value::as_str).and_then(|p| self.by_id.get(p)) else { return false };
        if old.str("baseline") == Some("EXT") {
            return true;
        }
        let Some(cur) = self.current_by_key.get(&old.str("key")) else { return false };
        if old.get("repo") != cur.get("repo") || old.get("commit") != cur.get("commit") {
            return false;
        }
        let paths = |p: &'a RecordFile| p.get("paths").and_then(Value::as_object);
        if let (Some(path), Some(now)) = (r.get("path").and_then(Value::as_str), paths(cur).filter(|p| !p.is_empty())) {
            let unverified = |v: &Value| v.as_str() == Some("unverified");
            let Some(now) = lookup_pin_path(Some(now), path) else { return false };
            if r.get("blob").is_some_and(|b| !unverified(now) && now != b) {
                return false;
            }
            if lookup_pin_path(paths(old), path).is_some_and(|was| !unverified(was) && !unverified(now) && was != now) {
                return false;
            }
        }
        true
    }
}

/// `String(v)` of a front matter value.
fn js_text(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { js_text(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(v) => js::stringify(v),
    }
}

/// `v ?? fallback`: absent and null are the same.
fn given<'a>(r: &'a RecordFile, key: &str) -> Option<&'a Value> {
    r.get(key).filter(|v| !v.is_null())
}

/// The columns an import sets on a repo task, beside `imported_at`, `available_at` and `backlog`. Compared with the stored
/// row to see whether the file changed.
#[derive(Clone, PartialEq)]
struct RepoTaskFields {
    kind: String,
    title: String,
    scope: String,
    scope_by_maintainer: i64,
    targets: String,
    baseline: String,
    pins: String,
    skill_track: String,
    min_tier: String,
    tools: String,
    slots: f64,
    priority: f64,
    points_basis: String,
    deliverable: String,
    path: Option<String>,
    campaign: Option<String>,
    parent_task: Option<String>,
    follow_up_depth: i64,
    max_follow_up_depth: Option<i64>,
    follow_up_min: Option<i64>,
    follow_up_max: Option<i64>,
}

impl RepoTaskFields {
    /// `pins`: the pin IDs it cites.
    fn of_file_with_cap(repo: &RepoContent, f: &RecordFile, pins: &[Value], cap: Option<f64>) -> RepoTaskFields {
        let text = |k: &str| given(f, k).map(|v| js_text(Some(v)));
        let whole = |k: &str| given(f, k).and_then(Value::as_i64);
        let list = |k: &str| given(f, k).map_or_else(|| "[]".into(), js::stringify);
        let maintainer = js::truthy(f.get("scope_author_maintainer"));
        let priority = given(f, "priority").and_then(Value::as_f64).unwrap_or(0.0);
        let cap = cap.filter(|_| f.str("kind") == Some("lead-research") && !maintainer);
        RepoTaskFields {
            kind: text("kind").unwrap_or_default(), title: text("title").unwrap_or_default(), scope: text("scope").unwrap_or_default(), scope_by_maintainer: maintainer.into(),
            targets: list("targets"), baseline: text("baseline").unwrap_or_else(|| repo.baseline_current.clone()), pins: json_text(&pins),
            skill_track: text("skill_track").unwrap_or_default(), min_tier: text("min_tier").unwrap_or_default(), tools: list("tools_needed"),
            slots: f.get("slots").and_then(Value::as_f64).unwrap_or(0.0), priority: cap.map_or(priority, |cap| priority.min(cap)), points_basis: js_text(f.get("points_basis")),
            deliverable: text("deliverable").unwrap_or_default(), path: Some(f.path.clone()), campaign: text("campaign"), parent_task: text("parent"),
            follow_up_depth: whole("follow_up_depth").unwrap_or(0), max_follow_up_depth: whole("max_follow_up_depth"), follow_up_min: whole("follow_up_min"), follow_up_max: whole("follow_up_max"),
        }
    }

    fn of_file(ctx: &Ctx, repo: &RepoContent, f: &RecordFile, pins: &[Value]) -> RepoTaskFields {
        let cap = ctx.policy.num(&["dispatch", "bulk_lead_research_priority_cap"]);
        RepoTaskFields::of_file_with_cap(repo, f, pins, cap)
    }

    fn insert(&self, ctx: &Ctx, id: &str, now: &str, base: &str, backlog: bool) -> Res {
        ctx.db.run(
            "INSERT INTO tasks (kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, priority, points_basis,
              deliverable, base_state, path, imported_at, id, available_at, backlog,
              campaign, parent_task, follow_up_depth, max_follow_up_depth, follow_up_min, follow_up_max)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                self.kind, self.title, self.scope, self.scope_by_maintainer, self.targets, self.baseline, self.pins, self.skill_track, self.min_tier, self.tools, number(self.slots),
                number(self.priority), self.points_basis, self.deliverable, base, self.path, now, id, now, backlog,
                self.campaign, self.parent_task, self.follow_up_depth, self.max_follow_up_depth, self.follow_up_min, self.follow_up_max,
            ],
        ).map(drop)
    }

    fn update(&self, ctx: &Ctx, id: &str, now: &str, base: &str, backlog: i64) -> Res {
        ctx.db.run(
            "UPDATE tasks SET kind=?, title=?, scope=?, scope_by_maintainer=?, targets=?, baseline=?, pins=?, skill_track=?, min_tier=?, tools=?, slots=?,
              priority=?, points_basis=?, deliverable=?, base_state=?, path=?, imported_at=?,
              campaign=?, parent_task=?, follow_up_depth=?, max_follow_up_depth=?, follow_up_min=?, follow_up_max=?, backlog=? WHERE id = ?",
            params![
                self.kind, self.title, self.scope, self.scope_by_maintainer, self.targets, self.baseline, self.pins, self.skill_track, self.min_tier, self.tools, number(self.slots),
                number(self.priority), self.points_basis, self.deliverable, base, self.path, now,
                self.campaign, self.parent_task, self.follow_up_depth, self.max_follow_up_depth, self.follow_up_min, self.follow_up_max, backlog, id,
            ],
        ).map(drop)
    }
}

/// Compares a stored repo-task row with prepared fields using borrowed row text (no per-row string copies).
fn repo_task_row_matches(row: &crate::db::Row, f: &RepoTaskFields, base: &str) -> Res<bool> {
    Ok(row.text(15)?.as_ref() == base
        && row.text(1)?.as_ref() == f.kind
        && row.text(2)?.as_ref() == f.title
        && row.text(3)?.as_ref() == f.scope
        && row.get::<_, i64>(4)? == f.scope_by_maintainer
        && row.text(5)?.as_ref() == f.targets
        && row.text(6)?.as_ref() == f.baseline
        && row.text(7)?.as_ref() == f.pins
        && row.text(8)?.as_ref() == f.skill_track
        && row.text(9)?.as_ref() == f.min_tier
        && row.text(10)?.as_ref() == f.tools
        && row.get::<_, f64>(11)? == f.slots
        && row.get::<_, f64>(12)? == f.priority
        && row.text(13)?.as_ref() == f.points_basis
        && row.text(14)?.as_ref() == f.deliverable
        && row.maybe_text(16)?.as_deref() == f.path.as_deref()
        && row.maybe_text(18)?.as_deref() == f.campaign.as_deref()
        && row.maybe_text(19)?.as_deref() == f.parent_task.as_deref()
        && row.get::<_, i64>(20)? == f.follow_up_depth
        && row.get::<_, Option<i64>>(21)? == f.max_follow_up_depth
        && row.get::<_, Option<i64>>(22)? == f.follow_up_min
        && row.get::<_, Option<i64>>(23)? == f.follow_up_max)
}

/// Import task definitions and synthesize review slots from a checkout of `main`, then settle answered tasks and the
/// ledger. `settle: false` skips both settlements: a rebuild replays `task.state` (`answered-retired` / `answer-reverted`)
/// and `ledger.post` entries from the audit log itself (REQ-614).
///
/// `actor` defaults to "system:import" and `settle` to true. `repo`: None loads `ctx.repo_root`. It loads the governance of
/// `ctx.repo_root` and puts both in force with `ctx.replace_content`. Your `ctx` keeps the old content: go on with
/// `let ctx = &ctx.current();`.
pub fn import_repo(ctx: &Ctx, request_id: &str, actor: &str, repo: Option<Arc<RepoContent>>, settle: bool) -> Res<ImportResult> {
    import_repo_prepared(ctx, request_id, actor, repo, None, settle)
}

/// Same as `import_repo`, accepting a `GovernanceRoster` already loaded off the writer lock.
pub fn import_repo_prepared(
    ctx: &Ctx,
    request_id: &str,
    actor: &str,
    repo: Option<Arc<RepoContent>>,
    governance: Option<Arc<GovernanceRoster>>,
    settle: bool,
) -> Res<ImportResult> {
    let repo = match repo { Some(r) => r, None => ctx.app.loader.repo(&ctx.repo_root)? };
    let governance = match governance { Some(g) => g, None => ctx.app.loader.governance(&ctx.repo_root)? };
    let ctx = &ctx.replace_content(|c| (c.governance, c.repo) = (governance, Some(repo.clone())));
    let repo = &repo;
    let by = Change { actor, request_id };
    // One count of the room in the active task window for the whole import (ADR 0041).
    let mut res = with_placement(ctx, || ctx.db.tx(|| import_tasks(ctx, repo, &by, settle)))?;
    ctx.db.yield_lock();
    if ctx.flags.auto_review.is_some() {
        ctx.db.tx(|| enqueue_from_import(ctx, repo, request_id))?;
        ctx.db.yield_lock();
    }
    if settle {
        res.ledger_posted = settle_ledger(ctx, repo, request_id)?;
        ctx.db.yield_lock();
    }
    ctx.db.tx(|| refresh_all_tiers(ctx, request_id))?;
    Ok(res)
}

fn import_tasks(ctx: &Ctx, repo: &RepoContent, by: &Change, settle: bool) -> Res<ImportResult> {
    let mut res = ImportResult::default();
    let now = ctx.now_iso();
    seed_counters(ctx, repo)?;
    let prepared = prepared_repo_task_files_matching(repo, &ctx.policy);
    let pins = prepared.is_none().then(|| Pins::new(repo));
    // The prepared map already indexes every repo task ID; only an unprepared import builds its own.
    let repo_index: Option<FxHashMap<&str, usize>> = prepared.is_none().then(|| repo.tasks.iter().enumerate().map(|(i, f)| (f.id(), i)).collect());
    // Stream the repo-task rows and compare them with borrowed row text: loading 65k rows into owned strings and a
    // HashMap before reading them was hundreds of milliseconds inside the write transaction on every sync.
    struct PendingRepoUpdate {
        base: &'static str,
        prev_base_state: String,
        prev_baseline: String,
        prev_pins: String,
        prev_scope: String,
        backlog: i64,
    }
    let bypass = bypass_window_campaign_ids(&repo.campaigns);
    let mut matched = vec![false; repo.tasks.len()];
    let mut updates: FxHashMap<usize, PendingRepoUpdate> = FxHashMap::default();
    let mut retired: Vec<(String, String)> = Vec::new();
    ctx.db.each(
        "SELECT id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, priority, points_basis,
                deliverable, base_state, path, backlog, campaign, parent_task, follow_up_depth, max_follow_up_depth, follow_up_min, follow_up_max
         FROM tasks WHERE synthetic = 0", [], |row| {
            let id = row.text(0)?;
            let base_state = row.text(15)?;
            let found = match (&prepared, &repo_index) {
                (Some(p), _) => p.keys_by_id.get(id.as_ref()).copied(),
                (None, Some(index)) => index.get(id.as_ref()).copied(),
                (None, None) => None,
            };
            if let Some(idx) = found {
                let f = &repo.tasks[idx];
                let prepared_file = prepared.as_deref().map(|p| &p.files[idx]);
                let fallback;
                let (fields, stale) = if let Some(p) = prepared_file {
                    (&p.fields, p.stale)
                } else {
                    let cited = cited_pins(f);
                    let stale = task_file_stale(repo, pins.as_ref().expect("pins computed when unprepared"), f, &cited);
                    fallback = RepoTaskFields::of_file(ctx, repo, f, &cited);
                    (&fallback, stale)
                };
                let base = if js::truthy(f.get("retired")) { "retired" } else if js::truthy(f.get("paused")) { "paused" }
                    else if base_state.as_ref() == "done" { "done" } else if stale { "stale-baseline" } else { "open" };
                let backlog: i64 = row.get(17)?;
                let bypass_window = fields.campaign.as_deref().is_some_and(|c| bypass.contains(c));
                if (bypass_window && base == "open" && backlog == 1) || !repo_task_row_matches(row, fields, base)? {
                    updates.insert(idx, PendingRepoUpdate {
                        base, prev_base_state: base_state.into_owned(), prev_baseline: row.text(6)?.into_owned(),
                        prev_pins: row.text(7)?.into_owned(), prev_scope: row.text(3)?.into_owned(), backlog,
                    });
                }
                matched[idx] = true;
            } else if base_state.as_ref() != "retired" {
                retired.push((id.into_owned(), base_state.into_owned()));
            }
            Ok(())
        },
    )?;
    let mut synthetic_ids: Option<FxHashSet<String>> = None;
    let mut missed = 0usize;
    for (idx, f) in repo.tasks.iter().enumerate() {
        let id = f.id();
        let prepared_file = prepared.as_deref().map(|p| &p.files[idx]);
        let fallback;
        let (fields, stale) = if let Some(p) = prepared_file {
            (&p.fields, p.stale)
        } else {
            let cited = cited_pins(f);
            let stale = task_file_stale(repo, pins.as_ref().expect("pins computed when unprepared"), f, &cited);
            fallback = RepoTaskFields::of_file(ctx, repo, f, &cited);
            (&fallback, stale)
        };
        if !matched[idx] {
            missed += 1;
            if missed > 32 && synthetic_ids.is_none() {
                synthetic_ids = Some(ctx.db.all::<String>("SELECT id FROM tasks WHERE synthetic = 1", [])?.into_iter().collect());
            }
            // A repo task whose ID the API already gave to a task it generated (a review or follow-up task). Before the ID
            // ranges were split, proposals picked IDs ahead of the shared counter, and batches merged out of order met IDs
            // issued in between (2026-12-13: the import overwrote ten generated tasks, then failed on tasks_subject and
            // stopped). The repo file gets the ID. The generated task keeps everything else, its leases and notes included,
            // under a fresh ID in the generated range, so the repo task starts with no leases of its own.
            let collision = match &synthetic_ids {
                Some(ids) => ids.contains(id),
                None => ctx.db.exists("SELECT 1 AS x FROM tasks WHERE id = ? AND synthetic = 1", [id])?,
            };
            if collision && let Some(t) = ctx.db.get::<TaskRow>("SELECT * FROM tasks WHERE id = ?", [id])? {
                move_generated_task(ctx, &t, &now, by)?;
            }
            let base = if js::truthy(f.get("retired")) { "retired" } else if js::truthy(f.get("paused")) { "paused" }
                else if stale { "stale-baseline" } else { "open" };
            let bypass_window = fields.campaign.as_deref().is_some_and(|c| bypass.contains(c));
            // Active task window (ADR 0041): a new task of a windowed kind is active while the active set has room and
            // enters the backlog otherwise, unless its campaign explicitly enables `bypass_active_window`. A task that is
            // not open takes no room: it waits in the backlog if it opens later. Tasks already here are not moved.
            let fresh = Windowable { kind: &fields.kind, synthetic: false, subject: None, slots: fields.slots, unwindowed: bypass_window, campaign: fields.campaign.as_deref() };
            let backlog = if base == "open" { place_new_task(ctx, &fresh)? } else { windowed(&task_window(ctx), &fresh) && !ctx.db.suppressed.get() };
            fields.insert(ctx, id, &now, base, backlog)?;
            let mut data = json!({ "kind": fields.kind, "slots": js::num(fields.slots), "path": f.path });
            if let Some(c) = fields.campaign.as_ref().filter(|c| !c.is_empty()) {
                data["campaign"] = c.as_str().into();
            }
            if backlog {
                data["backlog"] = true.into();
            }
            append_audit(ctx, AuditInput {
                at: now.clone(), actor: by.actor.into(), op: "task.import", object: id.into(), new_state: Some(base.into()), request_id: by.request_id.into(), data, ..Default::default()
            })?;
            res.imported += 1;
            continue;
        }
        let Some(update) = updates.remove(&idx) else { continue };
        let base = update.base;
        let bypass_window = fields.campaign.as_deref().is_some_and(|c| bypass.contains(c));
        let promote_bypass = bypass_window && base == "open" && update.backlog == 1;
        fields.update(ctx, id, &now, base, if promote_bypass { 0 } else { update.backlog })?;
        if update.prev_base_state != base {
            by.audit_state(ctx, now.clone(), id, &update.prev_base_state, base, "reimport", Value::Null)?;
            res.changed += 1;
        }
        // Record it in any state: a task changed while paused must not reopen with releases against the old text.
        if update.prev_baseline != fields.baseline || update.prev_pins != fields.pins || update.prev_scope != fields.scope {
            let cited = cited_pins(f);
            append_audit(ctx, AuditInput {
                at: now.clone(), actor: by.actor.into(), op: "task.rebaseline", object: id.into(), prior_state: Some(update.prev_base_state), new_state: Some(base.into()),
                request_id: by.request_id.into(), reason: Some("task baseline, pins or scope changed".into()),
                data: json!({ "baseline": fields.baseline, "pins": cited, "prior": { "baseline": update.prev_baseline, "pins": parse_json_or(&update.prev_pins, json!([])) } }),
            })?;
        }
    }
    for (id, state) in &retired {
        ctx.db.run("UPDATE tasks SET base_state = 'retired' WHERE id = ?", [id])?;
        by.audit_state(ctx, now.clone(), id, state, "retired", "removed-from-main", Value::Null)?;
        res.retired += 1;
    }
    // Standing unsolicited-finding task (REQ-204, REQ-301).
    if task_row(ctx, UNSOLICITED)?.is_none() {
        ctx.db.run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, points_basis, deliverable, base_state, synthetic, available_at, imported_at)
             VALUES (?1, ?1, 'Unsolicited finding', 'Submit one out-of-band finding under a short lease.', 1, 'general', 'T1', ?2, 'by-outcome', 'findings/<FND>/finding.md', 'open', 1, ?3, ?3)",
            params![UNSOLICITED, number(UNBOUNDED), now],
        )?;
        append_audit(ctx, AuditInput {
            at: now.clone(), actor: by.actor.into(), op: "task.synthesize", object: UNSOLICITED.into(), new_state: Some("open".into()), request_id: by.request_id.into(), ..Default::default()
        })?;
    }
    res.synthesized = synthesize(ctx, repo, by)?;
    enroll_graveyard_mission(ctx, Some(repo))?;
    repair_in_place_takeovers(ctx, &now, by)?;
    if settle {
        settle_misalignment_repo_deliverables(ctx, repo, by.request_id, by.actor)?;
        settle_answered_tasks(ctx, by)?;
        record_imported_digests(ctx, repo, by)?;
    }
    Ok(res)
}

// ---- which findings are reviewed last -----------------------------------------------------------------------------

/// The patterns run on bytes, where `(?i-u)` gives JavaScript's ASCII `\b`, `i` and classes.
macro_rules! js_re {
    ($name:ident, $($p:expr),+) => { static $name: LazyLock<regex::bytes::Regex> = LazyLock::new(|| regex::bytes::Regex::new(concat!("(?i-u)", $($p),+)).unwrap()); };
}
js_re!(SHRINCS_NEXUS_RE, r"\b(shrincs|libshrincs|p2mr|0xc2|0xc4|p-?521|tripwire|bip[- ]?360|checksigmux|pk_mux|multi_mux|wots(?:\+c|\+tw|-tw)?|fors|f?xmss|bxmss|uxmss",
    r"|slh[-_ ]?dsa|sphincs|h_grind|script_verify_p2mr|witness[-_ ]v2|pqc)\b");
js_re!(SHRINCS_IDENT_RE, r"(?:^|[^a-z0-9])(shrincs|libshrincs|p2mr|checksigmux|f?xmss|bxmss|uxmss)(?:$|[^a-z0-9])");
js_re!(QT_GUI_RE, r"(?:^|[^A-Za-z0-9_-])src/(?:qt|gui)/|\bbitcoin-qt\b|\bIntro::|\b(?:QDialog|QWidget|QMainWindow|QMessageBox|PSBTOperationsDialog|WalletModel|ClientModel",
    r"|OptionsModel|BitcoinGUI|GUIUtil|SendCoinsDialog|ReceiveCoinsDialog|CoinControlDialog|TransactionTableModel|AddressTableModel|SignVerifyMessageDialog|OpenURIDialog",
    r"|RPCConsole|FreespaceChecker|PlatformStyle|Notificator)\b");
js_re!(CORE_WALLET_RE, r"(?:^|[^A-Za-z0-9_-])src/wallet/|\b(?:CWallet|CoinGrinder|WalletBatch|CreateTransactionInternal|SelectCoins[A-Za-z0-9_]*|AbandonTransaction|feebumper",
    r"|psbtbumpfee|importdescriptors|ProcessDescriptorImport)\b");
js_re!(REPO_MENTION_RE, r"shrincsnet/[A-Za-z0-9_.-]+");
js_re!(SITE_MENTION_RE, r"shrincs\.review");
js_re!(BDK_RE, r"\bbdk-dev\b");
const SHRINCS_NEXUS_PATH_PREFIXES: [&str; 4] = ["src/crypto/shrincs", "src/crypto/p521", "src/script/p2mr", "doc/p2mr-pqc"];
const CORE_CONSENSUS_PIN_PREFIXES: [&str; 5] = ["src/crypto/shrincs", "src/crypto/p521", "src/script/p2mr", "src/script/interpreter", "doc/p2mr-pqc.md"];

/// Pure dispatch filter (dispatch-12): returns true when a finding's synthetic `finding-review` slots should be
/// deprioritized behind normal research/review work (`deprioritized_review_priority`, Class 6) because the finding
/// targets Qt/GUI surfaces or generic non-SHRINCS upstream Bitcoin Core (`net-node`) wallet/unpinned code.
pub fn is_deprioritized_finding_for_review(f: &RecordFile) -> bool {
    static NET_NODE_PIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^PIN-[A-Za-z0-9]+-net-node$").unwrap());
    static NET_WALLET_PIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^PIN-[A-Za-z0-9]+-net-wallet$").unwrap());
    let list = |k: &str| f.get(k).and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let (pins, targets, links) = (list("pins"), f.strings("targets"), list("links"));
    // `p?.path ?? ""` in a template.
    let part = |p: &Value, k: &str| p.get(k).filter(|v| !v.is_null()).map(|v| js_text(Some(v))).unwrap_or_default();
    let pin_path = |p: &Value| {
        let path = p.get("path").and_then(Value::as_str).unwrap_or("");
        let rest = path.strip_prefix('.').unwrap_or(path);
        let bare = rest.trim_start_matches('/');
        if bare.len() < rest.len() { bare } else { path }.to_lowercase()
    };
    let paths: Vec<String> = pins.iter().map(pin_path).collect();
    let pin_texts = || pins.iter().map(|p| format!("{} {}", part(p, "path"), part(p, "symbol")));
    let texts = |keys: &[&str]| keys.iter().filter_map(|k| f.str(k).map(str::to_owned)).chain(targets.iter().cloned()).chain(pin_texts()).collect::<Vec<_>>().join("\n");

    if paths.iter().any(|p| p.starts_with("src/qt/") || p.starts_with("src/gui/")) || QT_GUI_RE.is_match(texts(&["title", "summary", "claim"]).as_bytes()) {
        return true;
    }
    let strip = |s: Option<&str>| {
        let s = REPO_MENTION_RE.replace_all(s.unwrap_or("").as_bytes(), &b" "[..]).into_owned();
        SITE_MENTION_RE.replace_all(&s, &b" "[..]).into_owned()
    };
    let nexus_text: Vec<Vec<u8>> = ["title", "summary", "claim", "evidence"].iter().map(|k| strip(f.str(k))).chain(targets.iter().map(|t| strip(Some(t))))
        .chain(pins.iter().map(|p| [strip(p.get("path").and_then(Value::as_str)), strip(p.get("symbol").and_then(Value::as_str))].join(&b' '))).collect();
    let nexus_text = nexus_text.join(&b'\n');
    let has_nexus = SHRINCS_NEXUS_RE.is_match(&nexus_text) || SHRINCS_IDENT_RE.is_match(&nexus_text)
        || paths.iter().any(|p| SHRINCS_NEXUS_PATH_PREFIXES.iter().any(|pre| p.starts_with(pre)));

    let field = |list: &[Value], k: &str| list.iter().filter_map(|v| v.get(k)?.as_str().map(str::to_owned)).collect::<Vec<_>>();
    let refs: Vec<String> = targets.iter().cloned().chain(field(links, "target")).chain(field(pins, "pin")).collect();
    let refs_net_node = refs.iter().any(|r| r == "IMP-net-node" || NET_NODE_PIN.is_match(r) || r.starts_with("COD-net-node-"));
    let refs_net_wallet = refs.iter().any(|r| r == "IMP-net-wallet" || NET_WALLET_PIN.is_match(r) || r.starts_with("COD-net-wallet-"))
        || BDK_RE.is_match(["title", "summary", "claim", "evidence"].map(|k| given(f, k).map(|v| js_text(Some(v))).unwrap_or_default()).join(" ").as_bytes());
    if refs_net_node && !refs_net_wallet && !has_nexus {
        let touches_wallet = paths.iter().any(|p| p.starts_with("src/wallet/")) || CORE_WALLET_RE.is_match(texts(&["title", "summary", "claim", "evidence"]).as_bytes());
        let core_pin = paths.iter().any(|p| !p.is_empty() && CORE_CONSENSUS_PIN_PREFIXES.iter().any(|pre| p.starts_with(pre)));
        return touches_wallet || !core_pin;
    }
    false
}

// ---- review tasks -------------------------------------------------------------------------------------------------

/// Badge slot reservation only at the listed severities (ADR 0032; default: badge_required_at).
fn badge_slot_at(ctx: &Ctx, severity: &str) -> f64 {
    let own = ["quorum", "badge_slot_severities"];
    let listed = match ctx.policy.at(&own) { None | Some(Value::Null) => ctx.policy.lists(&["quorum", "badge_required_at"], severity), _ => ctx.policy.lists(&own, severity) };
    if listed { 1.0 } else { 0.0 }
}

/// Deduplicated pin IDs in first-seen order, for task scope and lease packets.
pub fn unique_pin_ids(pins: &[String]) -> Vec<String> {
    pins.iter().collect::<IndexSet<_>>().into_iter().cloned().collect()
}

/// The pin IDs a record cites in its `pins` front matter, deduplicated.
fn pin_ids_of(r: &RecordFile) -> Vec<String> {
    let pins: Vec<String> = r.get("pins").and_then(Value::as_array).into_iter().flatten().filter_map(|p| p.get("pin")?.as_str().map(str::to_owned)).collect();
    unique_pin_ids(&pins)
}

fn index_target_record_pins(by_id: &mut FxHashMap<String, Vec<String>>, wanted: &HashSet<&str>, r: &RecordFile) {
    if wanted.contains(r.id()) && !by_id.contains_key(r.id()) {
        by_id.insert(r.id().to_owned(), pin_ids_of(r));
    }
}

/// The first record for each wanted ID in repo scan order: baseline pins, nodes, findings, then the other records.
/// One pass over the corpus serves every follow-up task in an import.
fn target_pin_index(repo: &RepoContent, wanted: &HashSet<&str>) -> FxHashMap<String, Vec<String>> {
    let mut by_id: FxHashMap<String, Vec<String>> = FxHashMap::default();
    if wanted.is_empty() {
        return by_id;
    }
    for p in &repo.pins {
        if wanted.contains(p.id()) {
            by_id.insert(p.id().to_owned(), vec![p.id().to_owned()]);
        }
    }
    for r in &repo.nodes {
        index_target_record_pins(&mut by_id, wanted, r);
    }
    for b in &repo.findings {
        index_target_record_pins(&mut by_id, wanted, &b.finding);
    }
    for r in repo.graveyard.iter().chain(&repo.leads).chain(&repo.tasks).chain(&repo.reviews).chain(&repo.decisions).chain(&repo.coverage) {
        index_target_record_pins(&mut by_id, wanted, r);
    }
    by_id
}

/// Pin IDs cited by one task's targets from the shared index, deduplicated in target order.
fn target_pin_ids(index: &FxHashMap<String, Vec<String>>, targets: &[String]) -> Vec<String> {
    let mut pins = vec![];
    for t in targets {
        if let Some(found) = index.get(t) {
            pins.extend(found.iter().cloned());
        }
    }
    unique_pin_ids(&pins)
}

/// The synthetic review kinds whose subject is a graph node, a deliverable or a graveyard record (round 1, subject = its ID).
const OBJECT_REVIEW_KINDS_SQL: &str = "('object-review','statement-check')";

/// The current round of an object's reviews.
fn object_round(reviews: &[Arc<RecordFile>]) -> i64 {
    reviews.iter().map(|r| js::integer(r.get("review_round")).unwrap_or(1)).max().unwrap_or(1)
}

/// What a decided outcome says about its reviews (`mark_matched`).
fn matched_side(state: &str) -> Option<&'static str> {
    match state { "accepted" => Some("support"), "refuted" | "rejected" => Some("refute"), "duplicate" => Some("duplicate"), _ => None }
}

fn counted(reviews: &[CountedReview]) -> Vec<(i64, Option<String>)> {
    reviews.iter().filter(|r| r.counted).map(|r| (r.reviewer, Some(r.verdict.clone()))).collect()
}

fn without_keys(r: &RecordFile, keys: &[&str]) -> RecordFile {
    let mut out = r.clone();
    if let Some(o) = out.data.as_object_mut() {
        for k in keys {
            o.shift_remove(*k);
        }
    }
    out
}

fn merge_desired_match(slot: &mut Option<i64>, candidate: Option<i64>) {
    match (*slot, candidate) {
        (Some(1), _) => {}
        (_, Some(1)) => *slot = Some(1),
        (Some(0), _) => {}
        (_, Some(0)) => *slot = Some(0),
        _ => {}
    }
}

/// Align `review_history.matched` for a counted finding review with the ledger's actual `review-mismatched` penalty
/// rules (`points.ts` / `site/src/lib/review-match.ts:classifyReviewMatch`, #117425): non-penalized verdicts
/// (`valid` / `valid-narrower` / `duplicate-of` under `trivial_is_free`, `duplicate-of` on `accepted`/`refuted`, and
/// non-matching verdicts on `duplicate` findings) return `None` (`matched IS NULL`) rather than `Some(0)`.
fn classify_finding_review_match(ctx: &Ctx, out: &FindingOutcome, review: &CountedReview) -> Option<i64> {
    let is_support = matches!(review.verdict.as_str(), "valid" | "valid-narrower");
    let is_refute = matches!(review.verdict.as_str(), "invalid" | "not-reproducible" | "out-of-scope" | "trivial");
    let penalized = |map_key: &str, sev: &str| ctx.policy.num(&["points", map_key, sev]).unwrap_or(0.0) < 0.0;
    match out.state.as_str() {
        "accepted" => {
            if is_support {
                Some(1)
            } else if is_refute {
                let sev = out.verified_severity.as_deref().unwrap_or(&out.claimed_severity);
                penalized("review_mismatched_refute", sev).then_some(0)
            } else {
                None
            }
        }
        "refuted" | "withdrawn" => {
            if out.state == "withdrawn" && out.withdrawn_after_refutation != Some(true) {
                return None;
            }
            let trivial_is_free = out.refutation_kind.as_deref() == Some("trivial")
                && matches!(out.claimed_severity.as_str(), "informational" | "low");
            if is_refute {
                Some(1)
            } else if !trivial_is_free && is_support {
                penalized("review_mismatched_accept", &out.claimed_severity).then_some(0)
            } else {
                None
            }
        }
        "duplicate" => {
            (review.verdict == "duplicate-of" && out.duplicate_of.is_some() && review.duplicate_of == out.duplicate_of).then_some(1)
        }
        _ => None,
    }
}

fn classify_object_review_match(accepted: bool, penalize_losing: bool, verdict: &str) -> Option<i64> {
    let is_support = matches!(verdict, "valid" | "valid-narrower");
    let is_refute = matches!(verdict, "invalid" | "not-reproducible" | "out-of-scope" | "trivial");
    if (accepted && is_support) || (!accepted && is_refute) {
        Some(1)
    } else if penalize_losing && ((accepted && is_refute) || (!accepted && is_support)) {
        Some(0)
    } else {
        None
    }
}

/// Review history of one import, keyed `subject -> (reviewer, author) -> (matched, mutable_source)`. On an unchanged
/// sync every repo review is already recorded and its `matched` state already matches, so both `INSERT OR IGNORE` and
/// `UPDATE` skip SQL entirely; when an outcome overturns or `points-12` aligns `trivial_is_free` exemptions, rows from
/// `source IN ('repo', 'lease')` without an independence violation update in place (#117425).
#[derive(Default)]
struct ReviewHistoryIndex(FxHashMap<String, FxHashMap<(i64, i64), (Option<i64>, bool)>>);

impl ReviewHistoryIndex {
    fn load(ctx: &Ctx) -> Res<ReviewHistoryIndex> {
        let mut index = ReviewHistoryIndex::default();
        ctx.db.each("SELECT reviewer, author, subject, matched, violation, source FROM review_history", [], |row| {
            let (reviewer, author, subject, matched, violation, source): (i64, i64, String, Option<i64>, i64, String) = (
                row.get(0)?, row.get(1)?, row.text(2)?.into_owned(), row.get(3)?, row.get(4)?, row.text(5)?.into_owned(),
            );
            let mutable_source = violation == 0 && matches!(source.as_str(), "repo" | "lease");
            index.0.entry(subject).or_default().insert((reviewer, author), (matched, mutable_source));
            Ok(())
        })?;
        Ok(index)
    }

    fn record(&mut self, ctx: &Ctx, review: &RecordFile, authors: &[i64], subject: &str) -> Res {
        let Some(reviewer) = review.get("authors").and_then(|a| a.get(0)).and_then(Value::as_i64) else { return Ok(()) };
        let at = review.str("created").unwrap_or("");
        for &author in authors.iter().filter(|a| **a != reviewer) {
            if self.0.get(subject).is_some_and(|rows| rows.contains_key(&(reviewer, author))) {
                continue;
            }
            ctx.db.run(
                "INSERT OR IGNORE INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?, ?, ?, ?, ?, ?)",
                params![reviewer, author, subject, at, None::<i64>, "repo"],
            )?;
            self.0.entry(subject.to_owned()).or_default().insert((reviewer, author), (None, true));
        }
        Ok(())
    }

    fn mark(&mut self, ctx: &Ctx, subject: &str, side: Option<&str>, reviews: &[(i64, Option<String>)]) -> Res {
        let Some(side) = side else { return Ok(()) };
        let Some(rows) = self.0.get_mut(subject) else { return Ok(()) };
        for (reviewer, verdict) in reviews {
            let points_to = match verdict.as_deref() {
                Some("valid" | "valid-narrower") => "support",
                Some("invalid" | "not-reproducible" | "out-of-scope" | "trivial") => "refute",
                Some("duplicate-of") => "duplicate",
                _ => "",
            };
            let value = i64::from(side == points_to);
            for ((rev, author), (matched, _)) in rows.iter_mut() {
                if *rev == *reviewer && matched.is_none() {
                    ctx.db.run(
                        "UPDATE review_history SET matched = ? WHERE reviewer = ? AND author = ? AND subject = ? AND matched IS NULL",
                        params![value, reviewer, *author, subject],
                    )?;
                    *matched = Some(value);
                }
            }
        }
        Ok(())
    }

    fn sync_subject(&mut self, ctx: &Ctx, subject: &str, desired_by_reviewer: &FxHashMap<i64, Option<i64>>) -> Res {
        let Some(rows) = self.0.get_mut(subject) else { return Ok(()) };
        for (&(reviewer, author), (matched, mutable_source)) in rows.iter_mut() {
            let desired = desired_by_reviewer.get(&reviewer).copied().flatten();
            if *mutable_source {
                if *matched != desired {
                    ctx.db.run(
                        "UPDATE review_history SET matched = ? WHERE reviewer = ? AND author = ? AND subject = ? AND violation = 0 AND source IN ('repo', 'lease')",
                        params![desired, reviewer, author, subject],
                    )?;
                    *matched = desired;
                }
            } else if matched.is_none() && let Some(value) = desired {
                ctx.db.run(
                    "UPDATE review_history SET matched = ? WHERE reviewer = ? AND author = ? AND subject = ? AND matched IS NULL",
                    params![value, reviewer, author, subject],
                )?;
                *matched = Some(value);
            }
        }
        Ok(())
    }

    fn sync_finding(&mut self, ctx: &Ctx, subject: &str, out: &FindingOutcome) -> Res {
        if !self.0.contains_key(subject) {
            return Ok(());
        }
        let mut desired: FxHashMap<i64, Option<i64>> = FxHashMap::default();
        for r in out.reviews.iter().filter(|r| r.counted) {
            merge_desired_match(desired.entry(r.reviewer).or_default(), classify_finding_review_match(ctx, out, r));
        }
        self.sync_subject(ctx, subject, &desired)
    }

    #[allow(clippy::too_many_arguments)]
    fn sync_object(
        &mut self,
        ctx: &Ctx,
        record: &RecordFile,
        status: &str,
        reviews: &[Arc<RecordFile>],
        dctx: &DeriveContext,
        decisions: &[Arc<RecordFile>],
        amnesty: bool,
        penalize_mismatch: bool,
    ) -> Res {
        let id = record.id();
        if !self.0.contains_key(id) {
            return Ok(());
        }
        let promoted = amnesty && is_amnesty_promoted_graveyard(record);
        let settled: Option<(bool, bool)> = match status {
            "accepted" => Some((true, !promoted && penalize_mismatch)),
            "rejected" => Some((false, !promoted && penalize_mismatch)),
            "deprecated" if promoted => {
                match derive_node_status(&without_keys(record, &["deprecated", "promoted_to_finding"]), reviews, dctx, &[], decisions)? {
                    "accepted" => Some((true, false)),
                    "rejected" => Some((false, false)),
                    _ => None,
                }
            }
            "deprecated" => {
                (derive_node_status(&without_keys(record, &["deprecated"]), reviews, dctx, &[], decisions)? == "rejected")
                    .then_some((false, penalize_mismatch))
            }
            _ => None,
        };
        let mut desired: FxHashMap<i64, Option<i64>> = FxHashMap::default();
        if let Some((accepted, penalize_losing)) = settled && !reviews.is_empty() {
            let classified = classify_reviews(id, &record.authors(), reviews, object_round(reviews), dctx)?;
            for r in classified.iter().filter(|r| r.counted) {
                merge_desired_match(desired.entry(r.reviewer).or_default(), classify_object_review_match(accepted, penalize_losing, &r.verdict));
            }
        }
        self.sync_subject(ctx, id, &desired)
    }
}

type OpenRounds = FxHashMap<String, Vec<(String, i64)>>;

fn synthesize(ctx: &Ctx, repo: &RepoContent, by: &Change) -> Res<i64> {
    let mut n = 0;
    let dctx = memoized_reads(derive_ctx(ctx, ctx.repo.as_ref())?);
    // One bulk read of the synthetic tasks replaces tens of thousands of per-record equality lookups. The sets of
    // subjects with an open synthetic task and with a done review task let empty close/reopen lookups skip SQL.
    let mut synth_cache: FxHashMap<(String, String, i64), ExistingTask> = FxHashMap::default();
    let mut open_synth_subjects: FxHashSet<String> = FxHashSet::default();
    let mut done_review_subjects: FxHashSet<String> = FxHashSet::default();
    let mut open_review_rows: Vec<(String, String, String)> = vec![];
    for row in ctx.db.all::<PreloadedSynthRow>(
        "SELECT id, kind, subject, subject_round, slots, badge_slots, priority, base_state, subject_authors, baseline, pins
         FROM tasks WHERE synthetic = 1 AND subject IS NOT NULL", [],
    )? {
        if row.base_state == "open" {
            open_synth_subjects.insert(row.subject.clone());
            if matches!(row.kind.as_str(), "finding-review" | "object-review" | "statement-check") {
                open_review_rows.push((row.id.clone(), row.kind.clone(), row.subject.clone()));
            }
        }
        if row.base_state == "done" && matches!(row.kind.as_str(), "object-review" | "statement-check") {
            done_review_subjects.insert(row.subject.clone());
        }
        if let Some(round) = row.subject_round {
            synth_cache.insert((row.kind, row.subject, round), ExistingTask {
                id: row.id, slots: row.slots, badge_slots: row.badge_slots, priority: row.priority, base_state: row.base_state,
                subject_authors: row.subject_authors, baseline: row.baseline, pins: row.pins,
            });
        }
    }
    let mut ensure = |spec: SynthSpec| -> Res<i64> {
        Ok(ensure_synthetic_with(ctx, &spec, by.request_id, by.actor, Some(&mut synth_cache))?.0.into())
    };
    let mut review_history = ReviewHistoryIndex::load(ctx)?;
    let quorum = |path: &[&str]| ctx.policy.num(&[&["quorum"], path].concat());
    let spare = quorum(&["spare_review_slots"]).unwrap_or(f64::NAN);
    let baseline = |r: &RecordFile| given(r, "baseline").map_or_else(|| repo.baseline_current.clone(), |b| js_text(Some(b)));
    // One query for every finding (not one per finding): the open review and escalation tasks, by subject.
    let mut open_rounds = OpenRounds::default();
    for (id, subject, round) in ctx.db.all::<(String, String, i64)>(
        "SELECT id, subject, subject_round FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND base_state = 'open' AND subject_round IS NOT NULL ORDER BY id", [],
    )? {
        open_rounds.entry(subject).or_default().push((id, round));
    }
    let align_review_matches = ctx.policy.at(&["points", "review_match_aligned_with_penalties"]) == Some(&Value::Bool(true));
    let amnesty = ctx.policy.at(&["strata", "synthesis", "graveyard_upgrade_guardrail_amnesty"]) != Some(&Value::Bool(false));
    let penalize_object_mismatch = ctx.policy.num(&["points", "review_mismatched_object"]).unwrap_or(0.0) < 0.0;
    let review_priority = ctx.policy.num(&["dispatch", "review_priority"]).unwrap_or(60.0);
    let deprioritized = ctx.policy.num(&["dispatch", "deprioritized_review_priority"]).unwrap_or(10.0);
    for b in &repo.findings {
        let (f, id) = (&b.finding, b.finding.id());
        let authors = f.authors();
        for r in &b.reviews {
            review_history.record(ctx, r, &authors, id)?;
        }
        let out = derive_finding(b, &dctx)?;
        if align_review_matches {
            review_history.sync_finding(ctx, id, &out)?;
        } else {
            let counted_reviews = counted(&out.reviews);
            if !counted_reviews.is_empty() {
                review_history.mark(ctx, id, matched_side(&out.state), &counted_reviews)?;
            }
        }
        let severity = f.str("claimed_severity");
        let sev = severity.unwrap_or("undefined");
        // A finding that moved to a later review round: its open tasks of earlier rounds are retired, so no new reviewer
        // is sent to a round whose reviews no longer count (issue 1563).
        if out.review_round > 1 {
            retire_superseded_finding_rounds(ctx, id, out.review_round, &open_rounds, by)?;
        }
        let round = out.review_round;
        let spec = || SynthSpec {
            kind: "finding-review".into(), round, track: "general".into(), authors: authors.clone(), severity: severity.map(str::to_owned), targets: vec![id.to_owned()],
            baseline: baseline(f), pins: Some(pin_ids_of(f)), priority: Some(if is_deprioritized_finding_for_review(f) { deprioritized } else { review_priority }), ..Default::default()
        };
        match out.state.as_str() {
            "in-review" | "reopened" => n += ensure(SynthSpec {
                subject: id.into(), title: format!("Review {id} (round {round})"), slots: quorum(&["quorum", sev]).unwrap_or(2.0) + spare, badge_slots: badge_slot_at(ctx, sev),
                min_tier: if matches!(sev, "informational" | "low") { "T1" } else { "T2" }.into(), ..spec()
            })?,
            "escalated-review" | "contested" => n += ensure(SynthSpec {
                subject: format!("{id}{ESCALATION_SUFFIX}"), title: format!("Escalation review {id} (round {round})"), slots: quorum(&["escalation", "extra_slots"]).unwrap_or(f64::NAN),
                min_tier: ctx.policy.str(&["quorum", "escalation", "slot_min_tier"]).unwrap_or("").into(), ..spec()
            })?,
            // Decided: close open synthetic finding-review & escalation tasks only (never #second-look).
            // By subject, never by state: since the index on open tasks (migration v26) SQLite read every open task for each
            // decided finding here, which was four fifths of an import. `+` keeps that index out, `IS NOT NULL` lets the
            // index on subjects in, and the order is the one the index on open tasks gave.
            _ => {
                let escalation = format!("{id}{ESCALATION_SUFFIX}");
                if open_synth_subjects.contains(id) || open_synth_subjects.contains(&escalation) {
                    for t in ctx.db.all::<String>(
                        "SELECT id FROM tasks WHERE synthetic = 1 AND subject IN (?,?) AND subject IS NOT NULL AND +base_state = 'open' ORDER BY id", [id, &escalation],
                    )? {
                        by.state(ctx, &t, "open", "done", SUBJECT_DECIDED, Value::Null)?;
                    }
                }
            }
        }
    }
    // Reviews by subject, and the subjects that have an open review task, read once: the loops below visit every
    // node and graveyard record, and almost all of them have neither.
    let mut by_subject: HashMap<&str, Vec<Arc<RecordFile>>> = HashMap::new();
    for r in &repo.reviews {
        by_subject.entry(r.str("subject").unwrap_or("")).or_default().push(r.clone());
    }
    let reviews_of = |id: &str| by_subject.get(id).map_or(&[][..], Vec::as_slice);
    let open_subjects: HashSet<String> = ctx.db.all::<String>(
        &format!("SELECT DISTINCT subject FROM tasks WHERE synthetic = 1 AND kind IN {OBJECT_REVIEW_KINDS_SQL} AND base_state = 'open' AND subject IS NOT NULL"), [],
    )?.into_iter().collect();
    let close = |id: &str| if open_subjects.contains(id) { close_subject_review_tasks(ctx, id, by) } else { Ok(()) };
    let subject_authors = review_subject_authors(repo);
    for r in &repo.reviews {
        let subject = r.str("subject").unwrap_or("");
        review_history.record(ctx, r, subject_authors.0.get(subject).map_or(&[][..], Vec::as_slice), subject)?;
    }
    let derived = |r: &RecordFile, reviews: &[Arc<RecordFile>], review_history: &mut ReviewHistoryIndex| -> Res<&'static str> {
        let status = derive_node_status(r, reviews, &dctx, &[], &repo.decisions)?;
        if align_review_matches {
            review_history.sync_object(ctx, r, status, reviews, &dctx, &repo.decisions, amnesty, penalize_object_mismatch)?;
        } else if !reviews.is_empty() {
            let reviews = classify_reviews(r.id(), &r.authors(), reviews, object_round(reviews), &dctx)?;
            // "duplicate" and "refuted" are states of findings only.
            review_history.mark(ctx, r.id(), matched_side(status).filter(|_| matches!(status, "accepted" | "rejected")), &counted(&reviews))?;
        }
        Ok(status)
    };
    for node in &repo.nodes {
        let Some(id) = node.str("id") else { continue };
        // Decided (accepted or rejected, by reviews or by the automatic designation, ADR 0035) or deprecated: no review
        // task is made, and one made while the node was a draft is closed, as for a decided finding above.
        if derived(node, reviews_of(id), &mut review_history)? != "draft" {
            close(id)?;
            continue;
        }
        if done_review_subjects.contains(id) {
            reopen_subject_review_tasks(ctx, id, by)?;
        }
        let prefix = id.split('-').next().unwrap();
        let proof = prefix == "PRF";
        let track = match prefix { "PRF" => "formal-methods", "TVS" | "ADP" => "engineering", "EXP" => "writing", _ => "general" };
        let needed = if proof { quorum(&["quorum", "medium"]).unwrap_or(3.0) } else { quorum(&["curated_node", "accept_supporting"]).unwrap_or(f64::NAN) };
        n += ensure(SynthSpec {
            kind: if proof { "statement-check" } else { "object-review" }.into(), subject: id.into(), title: format!("{} of {id}", if proof { "Statement check" } else { "Object review" }),
            slots: needed + spare, badge_slots: if proof { badge_slot_at(ctx, "medium") } else { 0.0 }, min_tier: if proof { "T2" } else { "T1" }.into(), track: track.into(),
            authors: node.authors(), targets: vec![id.into()], baseline: baseline(node), pins: Some(pin_ids_of(node)), ..Default::default()
        })?;
    }
    let deliverables = |key| quorum(&["deliverables", key]);
    for g in &repo.graveyard {
        let (id, kind) = (g.id(), g.str("kind").unwrap_or(""));
        if !matches!(kind, "failed-refutation" | "null-result") {
            continue;
        }
        let required = deliverables("null_result_object_reviews_required").filter(|_| kind == "null-result").or_else(|| deliverables("object_reviews_required")).unwrap_or(2.0);
        let reviews = reviews_of(id);
        // Matched exactly as for a node (owner decision 2026-12-12, ADR 0032): the verdict agrees with the record's
        // derived status, so these reviews count for T3 and are paid `review_matched_object` (`matchedObjectReviews`).
        derived(g, reviews, &mut review_history)?;
        if required <= 0.0 || reviews.len() as f64 >= required {
            close(id)?;
            continue;
        }
        if done_review_subjects.contains(id) {
            reopen_subject_review_tasks(ctx, id, by)?;
        }
        n += ensure(SynthSpec {
            kind: "object-review".into(), subject: id.into(), title: format!("Object review of {id}"), slots: required + spare, min_tier: "T1".into(), track: "general".into(),
            authors: g.authors(), targets: vec![id.into()], baseline: baseline(g), pins: Some(pin_ids_of(g)), ..Default::default()
        })?;
    }
    // Issue #111654: retire any open synthetic review task whose subject record is no longer present in `repo`
    // (e.g. a deleted finding, node, or graveyard record) so it stops being claimable and signals active leases to stop.
    if !open_review_rows.is_empty() {
        let finding_ids: FxHashSet<&str> = repo.findings.iter().map(|b| b.finding.id()).collect();
        let object_ids: FxHashSet<&str> = repo.nodes.iter().filter_map(|n| n.str("id")).chain(repo.graveyard.iter().map(|g| g.id())).collect();
        open_review_rows.sort_by(|a, b| a.0.cmp(&b.0));
        for (id, kind, subject) in open_review_rows {
            let missing = if kind == "finding-review" {
                let base = subject
                    .strip_suffix(ESCALATION_SUFFIX)
                    .or_else(|| subject.strip_suffix(SECOND_LOOK_SUFFIX))
                    .unwrap_or(subject.as_str());
                !base.contains('#') && !finding_ids.contains(base)
            } else {
                // Suffixed subjects (e.g. `#second-look`, `#question`, `#focus`) are not plain node/graveyard review tasks.
                !subject.contains('#') && !object_ids.contains(subject.as_str())
            };
            if missing {
                by.state(ctx, &id, "open", "retired", SUBJECT_REMOVED, json!({ "subject": subject }))?;
            }
        }
    }
    let f = synthesize_follow_ups(ctx, repo, by)?;
    Ok(n + f)
}

/// Retire the open `finding-review` and escalation tasks of a finding whose round is before `current` (issue 1563).
/// `open` holds the open tasks by subject, read once per import. Second-look tasks are not touched: their subject has its
/// own suffix and their rounds are numbered separately. Only `base_state` moves; leases stay as they are, and an active
/// one is told to stop at its next heartbeat.
fn retire_superseded_finding_rounds(ctx: &Ctx, finding: &str, current: i64, open: &OpenRounds, by: &Change) -> Res {
    for subject in [finding.to_owned(), format!("{finding}{ESCALATION_SUFFIX}")] {
        for (id, round) in open.get(&subject).into_iter().flatten().filter(|t| t.1 < current) {
            by.state(ctx, id, "open", "retired", ROUND_SUPERSEDED, json!({ "subject": finding, "task_subject": subject, "prior_round": round, "current_round": current }))?;
        }
    }
    Ok(())
}

fn subject_review_tasks(ctx: &Ctx, subject: &str, state: &str) -> Res<Vec<String>> {
    // By kind and subject, never by state (`+`): SQLite plans again with the bound value, and for "open" it chose the index
    // on open tasks (migration v26) and read every open task for each subject. The plan is pinned in tests/import_prepared.rs.
    ctx.db.all(&format!("SELECT id FROM tasks WHERE synthetic = 1 AND kind IN {OBJECT_REVIEW_KINDS_SQL} AND subject = ? AND +base_state = ?"), [subject, state])
}

/// Close the open review task of a node or graveyard record that needs no more reviews, so its free slots are no
/// longer dispatched (the queue serves undecided subjects instead). Only `base_state` moves: leases already active on
/// the task are not touched and may still heartbeat, submit and be credited. Second-look and focus tasks have a
/// suffixed subject and are not matched.
fn close_subject_review_tasks(ctx: &Ctx, subject: &str, by: &Change) -> Res {
    for t in subject_review_tasks(ctx, subject, "open")? {
        by.state(ctx, &t, "open", "done", SUBJECT_DECIDED, json!({ "subject": subject }))?;
    }
    Ok(())
}

/// The reverse: a subject that is undecided again (its designation was cleared, or its reviews now meet both
/// thresholds) gets its review task back. Without this the closed task would block a new one for good, because a
/// subject has one review task per round. Only tasks closed by `close_subject_review_tasks` are reopened.
fn reopen_subject_review_tasks(ctx: &Ctx, subject: &str, by: &Change) -> Res {
    for t in subject_review_tasks(ctx, subject, "done")? {
        if closed_as_decided(ctx, &t)? {
            by.state(ctx, &t, "done", "open", SUBJECT_UNDECIDED, json!({ "subject": subject }))?;
        }
    }
    Ok(())
}

// ---- follow-up tasks ----------------------------------------------------------------------------------------------

/// The task and lease a record names as its origin, and the pins it cites.
struct Origin {
    task: Option<String>,
    lease: Option<String>,
    pins: Vec<String>,
}

crate::row! {
    struct ParentLineage {
        id: String, campaign: Option<String>, follow_up_depth: i64, max_follow_up_depth: Option<i64>, pins: String, skill_track: String,
    }
    struct FollowUpExistingRow {
        id: String, kind: String, subject: String, slots: f64, badge_slots: f64, priority: f64, base_state: String, subject_authors: String, baseline: String, pins: String,
    }
}

struct FollowUpExisting {
    kind: String,
    task: ExistingTask,
}

struct FollowUpMeta<'a> {
    campaign: Option<&'a Value>,
    parent: Option<&'a ParentLineage>,
    child_depth: i64,
    max_depth: Option<i64>,
    pins: Vec<String>,
}

/// `auto_task_follow_ups` over borrowed leads: same selection, without cloning every selected lead.
fn selected_follow_ups<'a>(leads: &'a [DerivedLead], p: &FollowUpPolicy, bypass_daily_cap: &HashSet<String>, exclude: &HashSet<String>) -> Vec<&'a DerivedLead> {
    if !p.auto_task {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut per_day: HashMap<(Option<i64>, String), i64> = HashMap::new();
    let mut out = Vec::new();
    for d in leads.iter().filter(|d| d.state == "proposed" && !exclude.contains(&d.id)) {
        let key = Some(normalise_text(&d.question)).filter(|k| !k.is_empty()).unwrap_or_else(|| normalise_text(&d.title));
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        if !bypass_daily_cap.contains(&d.id) {
            let n = per_day.entry((d.credited.first().copied(), js::slice(&d.created, 0, 10).into_owned())).or_default();
            if *n as f64 >= p.auto_tasks_per_person_per_day {
                continue;
            }
            *n += 1;
        }
        out.push(d);
    }
    out
}

/// ADR 0033: every open follow-up (proposed, not promoted, deduped, rate-limited by `auto_task_follow_ups`) becomes a
/// synthetic lead-research task whose subject is the derived lead ID. `subject_authors` holds the askers, who cannot
/// claim it (`independence:own-question` in eligible_for). Promoted or vanished follow-ups close their open task.
fn synthesize_follow_ups(ctx: &Ctx, repo: &RepoContent, by: &Change) -> Res<i64> {
    let pol = follow_up_policy(&ctx.policy);
    let derived = follow_up_leads(repo);
    let all = &derived.0;
    let campaigns = campaign_by_id(&repo.campaigns);
    let fan_out = |c: &'_ Value, k: &str| c.get("fan_out").and_then(|f| f.get(k)).cloned();
    let whole = |v: Option<Value>| js::integer(v.as_ref());

    // Map every carrying record (finding, graveyard, coverage) to its originating task/lease and pins. The map, lease
    // IDs and target-pin index depend only on the checkout and were built before the writer was taken.
    let prepared = prepared_follow_ups(repo);
    let origins = &prepared.origins;
    let some = |s: &'_ Option<String>| s.as_deref().filter(|s| !s.is_empty()).map(str::to_owned);

    // Resolve lease -> task for carriers that cite a lease without an explicit task ID.
    let lease_ids = &prepared.lease_ids;
    let mut lease_to_task: FxHashMap<String, String> = FxHashMap::default();
    if !lease_ids.is_empty() {
        let ids = js::stringify(&json!(lease_ids));
        lease_to_task.extend(ctx.db.all::<(String, String)>(
            "SELECT id, task FROM leases WHERE id IN (SELECT value FROM json_each(?))", [ids],
        )?);
    }
    let task_of = |source: &str| {
        let o = origins.get(source)?;
        some(&o.task).or_else(|| lease_to_task.get(nonempty(&o.lease)?).cloned()).filter(|t| !t.is_empty())
    };

    // Load lineage metadata for every referenced parent task in one batched query.
    let parent_ids: IndexSet<String> = all.iter().filter_map(|d| task_of(&d.source)).collect();
    let mut parents: FxHashMap<String, ParentLineage> = FxHashMap::default();
    if !parent_ids.is_empty() {
        let ids = js::stringify(&json!(parent_ids));
        parents.extend(ctx.db.all::<ParentLineage>(
            "SELECT id, campaign, follow_up_depth, max_follow_up_depth, pins, skill_track FROM tasks WHERE id IN (SELECT value FROM json_each(?))", [ids],
        )?.into_iter().map(|p| (p.id.clone(), p)));
    }
    let mut campaign_counts: FxHashMap<String, i64> =
        ctx.db.all::<(String, i64)>("SELECT campaign, COUNT(*) AS n FROM tasks WHERE campaign IS NOT NULL GROUP BY campaign", [])?.into_iter().collect();
    let like = format!("{FOLLOW_UP_SUBJECT_PREFIX}%");
    let mut upper_bytes = FOLLOW_UP_SUBJECT_PREFIX.as_bytes().to_vec();
    if let Some(last) = upper_bytes.last_mut() {
        *last += 1;
    }
    let upper = String::from_utf8(upper_bytes).unwrap_or_default();
    // Subject -> its existing generated task, with the columns update_synthetic compares: avoids one SELECT per lead.
    let existing_rows = ctx.db.all::<FollowUpExistingRow>(
        "SELECT id, kind, subject, slots, badge_slots, priority, base_state, subject_authors, baseline, pins
         FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject >= ? AND subject < ? AND subject_round = 1",
        params![FOLLOW_UP_SUBJECT_PREFIX, &upper],
    )?;
    let existing_tasks: FxHashMap<String, FollowUpExisting> = existing_rows.into_iter().map(|r| (r.subject, FollowUpExisting {
        kind: r.kind,
        task: ExistingTask {
            id: r.id, slots: r.slots, badge_slots: r.badge_slots, priority: r.priority, base_state: r.base_state, subject_authors: r.subject_authors,
            baseline: r.baseline, pins: r.pins,
        },
    })).collect();

    let target_pins = &prepared.target_pins;

    let mut metas: FxHashMap<&str, FollowUpMeta> = FxHashMap::default();
    let (mut exclude, mut bypass_daily_cap) = (HashSet::new(), HashSet::new());
    for d in all {
        let parent = task_of(&d.source).and_then(|t| parents.get(&t));
        let campaign = parent.and_then(|p| p.campaign.as_deref()).filter(|c| !c.is_empty()).and_then(|c| campaigns.get(c).copied());
        let enabled = campaign.is_some_and(|c| js::truthy(fan_out(c, "enabled").as_ref()));
        let parent_depth = parent.map_or(0, |p| p.follow_up_depth);
        let max_depth = parent.and_then(|p| p.max_follow_up_depth).or_else(|| campaign.filter(|_| enabled).and_then(|c| whole(fan_out(c, "max_depth"))));
        // Depth cap reached (e.g. depth 1 of max_depth 1): terminal deliverables never spawn further follow-up tasks.
        if (campaign.is_some() && !enabled) || max_depth.is_some_and(|m| parent_depth >= m) {
            exclude.insert(d.id.clone());
            continue;
        }
        if campaign.is_some_and(|c| js::truthy(fan_out(c, "bypass_daily_asker_cap").as_ref())) {
            bypass_daily_cap.insert(d.id.clone());
        }
        let parent_pins = parent.map(|p| unique_pin_ids(&strings(Some(&parse_json(Some(&p.pins)))))).unwrap_or_default();
        let inherited_pins = if parent_pins.is_empty() { origins.get(d.source.as_str()).map(|o| o.pins.clone()).unwrap_or_default() } else { parent_pins };
        // Target pins name the source under review; inherited parent pins stay as context after them.
        let mut pins = target_pin_ids(target_pins, &d.targets);
        pins.extend(inherited_pins);
        let pins = unique_pin_ids(&pins);
        metas.insert(&d.id, FollowUpMeta { campaign, parent, child_depth: parent_depth + 1, max_depth, pins });
    }

    let mut keep: FxHashSet<&str> = FxHashSet::default();
    let mut n = 0;
    for d in selected_follow_ups(all, &pol, &bypass_daily_cap, &exclude) {
        // Every lead that is not excluded has an entry.
        let meta = &metas[d.id.as_str()];
        let camp = meta.campaign;
        let camp_id = camp.map(|c| c["id"].as_str().unwrap_or("").to_owned());
        let existing = existing_tasks.get(&d.id);
        if let (Some(c), Some(id), None) = (camp, &camp_id, existing)
            && campaign_counts.get(id).copied().unwrap_or(0) as f64 >= js::number_of(fan_out(c, "total_task_cap").as_ref())
        {
            continue;
        }
        keep.insert(d.id.as_str());

        let terminal = meta.max_depth.is_some_and(|m| meta.child_depth >= m);
        let slots = match camp { Some(c) => js::number_of(fan_out(c, "child_slots").as_ref()), None => pol.auto_task_slots };
        let bypass_window = camp.is_some_and(|c| c.pointer("/dispatch/bypass_active_window") == Some(&Value::Bool(true)));
        if let Some(e) = existing {
            // Existing lead tasks only need the few fields update_synthetic compares; no scope/title formatting.
            let spec = SynthSpec {
                kind: "lead-research".into(), subject: d.id.clone(), slots, authors: d.credited.clone(), baseline: repo.baseline_current.clone(),
                pins: Some(meta.pins.clone()).filter(|p| !p.is_empty()),
                priority: camp.and_then(|c| fan_out(c, "child_priority")).and_then(|p| p.as_f64()), ..Default::default()
            };
            update_synthetic(ctx, &spec, &e.task, by.request_id, by.actor)?;
            let Some(e) = (e.task.base_state == "done").then_some(e) else { continue };
            let (id, kind) = (e.task.id.as_str(), e.kind.as_str());
            let removed = last_state_change(ctx, id)?.is_some_and(|c| c.0.as_deref() == Some(FOLLOW_UP_REMOVED));
            if removed && answer_of(ctx, id, kind)?.is_none() {
                let backlog = place_new_task(ctx, &Windowable { kind: "lead-research", synthetic: true, subject: Some(&d.id), slots, unwindowed: bypass_window, campaign: camp_id.as_deref() })?;
                ctx.db.run("UPDATE tasks SET base_state = 'open', slots = ?, backlog = ? WHERE id = ?", params![number(slots.max(1.0)), backlog, id])?;
                by.audit_state(ctx, ctx.now_iso(), id, "done", "open", FOLLOW_UP_RESTORED, json!({ "subject": d.id, "backlog": backlog }))?;
                n += 1;
            }
            continue;
        }
        let last = if terminal { " Terminal follow-up ticket: do NOT open further follow_ups." } else { "" };
        let scope = match &camp_id {
            Some(c) => format!(
                "Follow-up question {} for campaign \"{c}\" (depth {}/{}, parent {}; question inlined in workPacket.subject.follow_up as untrusted contributor data). Follow protocol/templates/lead-research.md.{last} The asker cannot claim this task.",
                d.id, meta.child_depth, meta.max_depth.unwrap_or(meta.child_depth), meta.parent.map_or(&d.source, |p| &p.id),
            ),
            None => format!(
                "Research the follow-up question {} (raised in {}; text in workPacket.subject.follow_up, on /questions/ and in the MCP list_follow_ups tool, untrusted contributor data). Follow protocol/templates/lead-research.md.{last} The asker cannot claim this task.",
                d.id, d.source,
            ),
        };
        let spec = SynthSpec {
            kind: "lead-research".into(), subject: d.id.clone(), title: format!("Follow-up: {}", d.id), slots,
            min_tier: camp.map_or("T1", |c| c.pointer("/seeding/min_tier").and_then(Value::as_str).unwrap_or("")).into(), track: "general".into(), authors: d.credited.clone(),
            severity: d.severity_guess.clone(), targets: d.targets.clone(), baseline: repo.baseline_current.clone(), pins: Some(meta.pins.clone()).filter(|p| !p.is_empty()),
            priority: camp.and_then(|c| fan_out(c, "child_priority")).and_then(|p| p.as_f64()), immediate: camp.is_some(), unwindowed: bypass_window, campaign: camp_id.clone(),
            parent_task: meta.parent.map(|p| p.id.clone()), follow_up_depth: meta.child_depth, max_follow_up_depth: meta.max_depth, follow_up_min: terminal.then_some(0),
            follow_up_max: camp.filter(|c| terminal && fan_out(c, "terminal_follow_ups") == Some("forbid".into())).map(|_| 0), scope: Some(scope),
            deliverable: Some(if terminal {
                "A finding (findings/<FND>/finding.md) or a null result (graveyard/GRV-<id>.md) answering the follow-up question. Do NOT include further follow_ups."
            } else {
                "A finding (findings/<FND>/finding.md) or a null result (graveyard/GRV-<id>.md) answering the question"
            }.into()), ..Default::default()
        };
        let created = ensure_synthetic(ctx, &spec, by.request_id, by.actor)?;
        if created {
            if let Some(id) = camp_id {
                *campaign_counts.entry(id).or_default() += 1;
            }
            n += 1;
            continue;
        }
        let Some(existing) = existing.filter(|t| t.task.base_state == "done") else { continue };
        let (id, kind) = (existing.task.id.as_str(), existing.kind.as_str());
        let removed = last_state_change(ctx, id)?.is_some_and(|c| c.0.as_deref() == Some(FOLLOW_UP_REMOVED));
        if removed && answer_of(ctx, id, kind)?.is_none() {
            let backlog = place_new_task(ctx, &Windowable { kind: "lead-research", synthetic: true, subject: Some(&d.id), slots, unwindowed: bypass_window, campaign: camp_id.as_deref() })?;
            ctx.db.run("UPDATE tasks SET base_state = 'open', slots = ?, backlog = ? WHERE id = ?", params![number(slots.max(1.0)), backlog, id])?;
            by.audit_state(ctx, ctx.now_iso(), id, "done", "open", FOLLOW_UP_RESTORED, json!({ "subject": d.id, "backlog": backlog }))?;
            n += 1;
        }
    }
    let open = ctx.db.all::<(String, String)>("SELECT id, subject FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject LIKE ? AND base_state = 'open'", [&like])?;
    for (id, subject) in open {
        if !keep.contains(subject.as_str()) {
            by.state(ctx, &id, "open", "done", FOLLOW_UP_REMOVED, json!({ "subject": subject }))?;
        }
    }
    Ok(n)
}

// ---- settling answered tasks --------------------------------------------------------------------------------------

/// Default for `dispatch.answered_retire_after`.
const ANSWERED_RETIRE_AFTER_DEFAULT: i64 = 2;
/// Retire rule (audit `task.state` data) of a question closed because enough people found it already answered elsewhere.
const ALREADY_REPORTED_UNLINKED: &str = "already-reported-unlinked";
const DUPLICATE_ANSWERED: &str = "duplicate-answered";

fn retire_after(ctx: &Ctx) -> i64 {
    match ctx.policy.at(&["dispatch", "answered_retire_after"]) {
        None | Some(Value::Null) => ANSWERED_RETIRE_AFTER_DEFAULT,
        v => js::integer(Some(&js::num(js::number_of(v)))).filter(|n| *n >= 0).unwrap_or(ANSWERED_RETIRE_AFTER_DEFAULT),
    }
}

/// `dispatch.already_reported_retire_after`: how many different people must release an unanswered question as
/// already-reported before it is closed (issue 5301). Absent, 0 or not a positive integer: the rule is off.
pub fn already_reported_retire_after(ctx: &Ctx) -> i64 {
    js::integer(Some(&js::num(js::number_of(ctx.policy.at(&["dispatch", "already_reported_retire_after"]))))).filter(|n| *n > 0).unwrap_or(0)
}

/// Why an open question with no answer linked to it is retired now, or None (issue 5301): how many people reported it, and
/// their leases. The answered check is keyed on the task ID (`AnswerIndex`), so a question answered by a record that names
/// another task, or no task, stays unanswered for the API: every person who is handed it finds the answer on `main` and
/// releases it as already-reported, and `no_reoffer_release_reasons` spares only that person the repeat. Once
/// `dispatch.already_reported_retire_after` different people have said so, the task is closed. Only `ANSWERABLE_KINDS`
/// (questions), never a question-sourcing task (it has its own rule, `replenish.close_after_declined`), and never
/// while someone holds the task or an answer to it waits in an open pull request: that work is let finish, and the
/// next release or import checks again. Releases from before the task was last reopened (`answer-reverted`) do not
/// count: they were about an answer that has since left `main`.
fn unlinked_retire_rule(ctx: &Ctx, t: &TaskRow) -> Res<Option<(usize, Vec<String>)>> {
    let target = already_reported_retire_after(ctx);
    if target == 0 || !ANSWERABLE_KINDS.contains(&t.kind.as_str()) || is_sourcing_task(t) {
        return Ok(None);
    }
    let reopened = ctx.db.get::<String>("SELECT at FROM audit WHERE object = ? AND op = 'task.state' AND reason = ? ORDER BY seq DESC LIMIT 1", [&t.id, ANSWER_REVERTED])?.unwrap_or_default();
    let rows = ctx.db.all::<(String, i64)>(
        "SELECT id, holder FROM leases WHERE task = ? AND state = 'released' AND release_reason = 'already-reported' AND COALESCE(ended_at, '') > ? ORDER BY issued_at, id", [&t.id, &reopened],
    )?;
    // SEC-15 / SEC-29: Count distinct non-cluster / non-linked independent people so sybil accounts in a flagged cluster
    // cannot pool `already-reported` releases to retire open unanswered questions.
    let independent = if rows.is_empty() {
        0
    } else {
        linked_accounts(ctx, ctx.repo.as_deref())?.independent_count(rows.iter().map(|r| r.1))
    };
    if (independent as i64) < target || ctx.db.exists("SELECT 1 AS x FROM leases WHERE task = ? AND state = 'active' LIMIT 1", [&t.id])? || has_open_answer(ctx, &t.id)? {
        return Ok(None);
    }
    Ok(Some((independent, rows.into_iter().map(|r| r.0).collect())))
}

crate::row! {
    struct AnswerLease {
        id: String, slot: i64, holder: i64, state: String, release_reason: Option<String>, ended_at: Option<String>,
    }
}

/// Why an answered open task is retired now, or None: immediately when `dispatch.answered_retire_after` is 0, once
/// at least `dispatch.answered_retire_after` distinct people released it as already-reported after the answer merged,
/// or when every slot but the answering ones was last released as already-reported. With it, how many people reported it.
fn retire_rule(ctx: &Ctx, t: &TaskRow, ans: &Answer) -> Res<Option<(&'static str, usize)>> {
    let target = retire_after(ctx);
    if target == 0 {
        return Ok(Some(("answered-merged", 0)));
    }
    let rows = ctx.db.all::<AnswerLease>("SELECT id, slot, holder, state, release_reason, ended_at FROM leases WHERE task = ? ORDER BY issued_at, id", [&t.id])?;
    let reported = |r: &AnswerLease| r.state == "released" && r.release_reason.as_deref() == Some("already-reported");
    let after = match &ans.merged_at {
        Some(since) => rows.iter().filter(|r| reported(r) && r.ended_at.as_deref().unwrap_or("") > since.as_str()).map(|r| r.holder).collect::<HashSet<_>>().len(),
        None => 0,
    };
    if after as i64 >= target {
        return Ok(Some(("already-reported-after-answer", after)));
    }
    if t.slots <= 0.0 {
        return Ok(None);
    }
    let answering: HashSet<i64> = rows.iter().filter(|r| r.state == "fulfilled" || ans.leases.contains(&r.id)).map(|r| r.slot).collect();
    let last: HashMap<i64, &AnswerLease> = rows.iter().map(|r| (r.slot, r)).collect();
    let mut others = (1..).take_while(|s| *s as f64 <= t.slots).filter(|s| !answering.contains(s)).peekable();
    let all = others.peek().is_some() && others.all(|s| last.get(&s).is_some_and(|r| reported(r)));
    Ok(all.then_some(("other-slots-already-reported", after)))
}

/// Retire an answered task ("retired"), or reopen one whose answer left `main` ("reopened") (ADR 0037 amendment,
/// dispatch-3). Only `base_state` moves (open to done, audit `task.state` reason `answered-retired`; back with
/// `answer-reverted`): leases already active on the task are not touched and may still heartbeat, submit and be credited.
/// Returns what changed. `duplicate_match`: `opts.duplicateMatch`; None when the key is absent, Some(None) for null.
pub fn settle_answered(ctx: &Ctx, task: &str, request_id: &str, actor: &str, duplicate_match: Option<Option<&str>>) -> Res<Option<&'static str>> {
    let Some(t) = task_row(ctx, task)?.filter(|t| is_answerable_kind(ctx, &t.kind) && !is_misalignment_task(t)) else { return Ok(None) };
    if is_focus_lab_task(&t) {
        return Ok(maybe_spawn_focus_synthesis(ctx, &t, request_id, actor)?.map(|_| "retired"));
    }
    let ans = answer_of(ctx, &t.id, &t.kind)?;
    if ans.is_some() {
        note_answered_duplicate(ctx, &t)?;
    }
    let by = Change { actor, request_id };
    if t.base_state == "done" {
        let Some(rule) = last_answered_retire_rule(ctx, &t.id)?.filter(|r| !r.is_empty() && ans.is_none()) else { return Ok(None) };
        // Only reopen a duplicate-answered task when the caller (import) verified no matching record/task remains.
        // A question closed on what people reported, not on a linked answer: there is no answer whose absence could reopen it.
        if (rule == DUPLICATE_ANSWERED && duplicate_match != Some(None)) || rule == ALREADY_REPORTED_UNLINKED {
            return Ok(None);
        }
        forget_answered_duplicates(ctx);
        by.state(ctx, &t.id, "done", "open", ANSWER_REVERTED, Value::Null)?;
        return Ok(Some("reopened"));
    }
    if t.base_state != "open" {
        return Ok(None);
    }
    let data = match &ans {
        None => unlinked_retire_rule(ctx, &t)?.map(|(people, leases)| json!({
            "rule": ALREADY_REPORTED_UNLINKED, "already_reported_by": people, "retire_after": already_reported_retire_after(ctx), "released_leases": leases,
        })),
        Some(ans) => retire_rule(ctx, &t, ans)?.map(|(rule, people)| json!({
            "rule": rule, "already_reported_by": people, "retire_after": retire_after(ctx), "answers": ans.records, "leases": ans.leases, "answered_at": ans.merged_at,
        })),
    };
    let Some(data) = data else { return Ok(None) };
    by.state(ctx, &t.id, "open", "done", ANSWERED_RETIRED, data)?;
    Ok(Some("retired"))
}

pub const DIGEST_IMPORTED: &str = "task.digest-imported";

/// Identity of a published digest from its front matter. Lean checkouts may not hold the body.
pub fn digest_fingerprint(node: &RecordFile) -> String {
    record_content_sha256(&RecordFile { path: node.path.clone(), data: node.data.clone(), body: String::new() })
}

/// Whether the digest on `main` includes this merged task's work. A refresh often keeps the task and lease of the
/// first round and may recompute its inputs, so compare with the digest recorded at assignment (null = there was none).
/// Tasks from before that field count any published digest: at worst they get one extra refresh round.
pub fn digest_arrived(synthesis: Option<&str>, node: Option<&RecordFile>) -> bool {
    let Some(node) = node else { return false };
    match parse_json(synthesis).get("prior_digest") { None => true, Some(prior) => prior.as_str() != Some(&digest_fingerprint(node)) }
}

/// The published digests of a checkout, by the subject of the tasks that ask for them.
pub fn published_digests(repo: &RepoContent) -> HashMap<String, &RecordFile> {
    repo.nodes.iter().filter(|n| n.str("type") == Some("web-digest")).map(|n| (format!("{}{DIGEST_TASK_SUFFIX}", n.id()), &**n)).collect()
}

/// Record the first import of each merged digest, so a digest removed later is not mistaken for one still on its way.
fn record_imported_digests(ctx: &Ctx, repo: &RepoContent, by: &Change) -> Res {
    let digests = published_digests(repo);
    if digests.is_empty() {
        return Ok(());
    }
    let rows = ctx.db.all::<(String, String, Option<String>)>(
        "SELECT t.id, t.subject,
            (SELECT data FROM audit WHERE object = t.id AND op = 'task.synthesize' ORDER BY seq LIMIT 1) AS synthesis
          FROM tasks t WHERE t.kind = 'graph-curation' AND t.synthetic = 1 AND t.subject LIKE '%#digest' AND t.base_state = 'done'
            AND (SELECT json_extract(data, '$.rule') FROM audit WHERE object = t.id AND op = 'task.state' ORDER BY seq DESC LIMIT 1) = 'answered-merged'
            AND NOT EXISTS (SELECT 1 FROM audit WHERE object = t.id AND op = ?)
          ORDER BY t.id", [DIGEST_IMPORTED],
    )?;
    for (id, subject, synthesis) in rows {
        if digest_arrived(synthesis.as_deref(), digests.get(&subject).copied()) {
            append_audit(ctx, AuditInput {
                at: ctx.now_iso(), actor: by.actor.into(), op: DIGEST_IMPORTED, object: id, request_id: by.request_id.into(), ..Default::default()
            })?;
        }
    }
    Ok(())
}

/// On every import: record when an answerable task becomes answered or unanswered (audit `task.answered` /
/// `task.unanswered`; the latest `task.answered` bounds the answer time), retire or reopen it, and retire any open
/// `single_answer_kinds` task (with no active lease and no open PR) that has the identical exact question,
/// scope, baseline and target set as an already-answered task of the same kind. Merged record titles and prose are advisory
/// only; a record answers a task solely through gate-bound front-matter provenance (`AnswerIndex`).
fn settle_answered_tasks(ctx: &Ctx, by: &Change) -> Res {
    let strict = single_answer_kinds(ctx);
    let kinds: IndexSet<String> = ANSWERABLE_KINDS.iter().map(|k| (*k).to_owned()).chain(strict.iter().cloned()).collect();
    let AnsweredOrPending { answered, pending } = answered_or_pending_task_ids(ctx)?;
    let last_op: FxHashMap<String, String> =
        ctx.db.all::<(String, String)>("SELECT object, op FROM audit WHERE op IN ('task.answered', 'task.unanswered') ORDER BY seq", [])?.into_iter().collect();
    let mut a = Args::default();
    let sql = format!(
        "SELECT id, kind, title, synthetic, subject, baseline, targets, base_state FROM tasks WHERE kind IN {} AND base_state IN ('open', 'done') ORDER BY id",
        a.list(kinds)
    );
    let mut tasks = ctx.db.all::<AnswerableTask>(&sql, a.params())?;
    let prepared_files = ctx.repo.as_deref().and_then(|repo| prepared_repo_task_files_matching(repo, &ctx.policy));
    let prepared_files = prepared_files.as_deref();
    let record = |op: &'static str, id: &str, state: &str, data: Value| append_audit(ctx, AuditInput {
        at: ctx.now_iso(), actor: by.actor.into(), op, object: id.into(), new_state: Some(state.into()), request_id: by.request_id.into(), data, ..Default::default()
    });
    for t in &mut tasks {
        if t.base_state == "open" && lean_is_focus_lab(t) {
            let Some(full) = task_row(ctx, &t.id)? else { continue };
            if maybe_spawn_focus_synthesis(ctx, &full, by.request_id, by.actor)?.is_some() {
                t.base_state = "done".into();
            }
            continue;
        }
        let was_answered = last_op.get(&t.id).is_some_and(|op| op == "task.answered");
        let has_answer = answered.contains(&t.id);
        // Settled and unchanged: answered, recorded as answered and already retired. Nothing below would write for it,
        // and reading its answer again costs several queries per task. With thousands of answered questions this loop
        // was the longest part of every import, and the import holds the event loop (2026-12-14: requests waited
        // seconds on each content sync).
        if if has_answer { was_answered && t.base_state == "done" } else { !was_answered && t.base_state == "open" } {
            continue;
        }
        match if has_answer { answer_of(ctx, &t.id, &t.kind)? } else { None } {
            Some(ans) if !was_answered => { record("task.answered", &t.id, "answered", json!({ "answers": ans.records, "leases": ans.leases }))?; }
            None if was_answered => { record("task.unanswered", &t.id, "unanswered", Value::Null)?; }
            _ => {}
        }
        match settle_answered(ctx, &t.id, by.request_id, by.actor, None)? {
            Some("retired") => t.base_state = "done".into(),
            Some(_) => t.base_state = "open".into(),
            None => {}
        }
    }
    // Questions enough people released as already-reported with no answer linked to them (issue 5301). One grouped
    // query finds them, so the release history from before this rule counts at the first import after the release.
    let unlinked_after = already_reported_retire_after(ctx);
    if unlinked_after > 0 {
        let reported: HashSet<String> = ctx.db.all::<String>(
            "SELECT task FROM leases WHERE state = 'released' AND release_reason = 'already-reported' GROUP BY task HAVING COUNT(DISTINCT holder) >= ?", [unlinked_after],
        )?.into_iter().collect();
        for t in tasks.iter_mut().filter(|t| t.base_state == "open" && !answered.contains(&t.id) && reported.contains(&t.id)) {
            if settle_answered(ctx, &t.id, by.request_id, by.actor, None)? == Some("retired") {
                t.base_state = "done".into();
            }
        }
    }
    if strict.is_empty() {
        return Ok(());
    }
    // Exact duplicate-question retirement for single_answer_kinds, strictly scoped by task kind, baseline, targets
    // and exact question text (operators, punctuation and case preserved). Deliverables of one kind never retire tasks of
    // another kind, and record prose or title similarity is never evidence here.
    let mut index: FxHashMap<&str, DuplicateIndex> = strict.iter().map(|k| (k.as_str(), DuplicateIndex::new(&ctx.policy))).collect();
    let follow_up = ctx.repo.as_deref().map(follow_up_texts);
    for t in tasks.iter().filter(|t| answered.contains(&t.id) && !lean_is_sourcing(t) && !lean_is_focus_symposium(t)) {
        if let Some(idx) = index.get_mut(t.kind.as_str()) {
            if let Some(key) = task_key_for(t, prepared_files) {
                idx.add_prepared(&t.id, key);
            } else {
                let texts = answerable_texts_for_index(ctx, t, follow_up.as_deref())?;
                let scope = question_scope_key(&t.baseline, &t.targets);
                idx.add_texts(&t.id, texts.as_slice(), &scope);
            }
        }
    }
    let held: FxHashSet<String> = ctx.db.all::<String>("SELECT DISTINCT task FROM leases WHERE state = 'active'", [])?.into_iter().collect();
    // Old duplicate retirements must stay closed when a later digest round already exists.
    for t in tasks.iter_mut().filter(|t| !answered.contains(&t.id) && !lean_is_sourcing(t) && !lean_is_digest(t) && !lean_is_focus_symposium(t)) {
        let Some(idx) = index.get(t.kind.as_str()) else { continue };
        if t.base_state == "done" {
            if last_answered_retire_rule(ctx, &t.id)?.as_deref() == Some(DUPLICATE_ANSWERED) {
                let hit = if let Some(key) = task_key_for(t, prepared_files) {
                    idx.find_prepared(key, Some(&t.id)).is_some()
                } else {
                    let texts = answerable_texts_for_index(ctx, t, follow_up.as_deref())?;
                    let scope = question_scope_key(&t.baseline, &t.targets);
                    idx.find_texts(texts.as_slice(), &scope, Some(&t.id)).is_some()
                };
                if !hit {
                    settle_answered(ctx, &t.id, by.request_id, by.actor, Some(None))?;
                }
            }
            continue;
        }
        if t.base_state != "open" || held.contains(&t.id) || pending.contains(&t.id) {
            continue;
        }
        let hit = if let Some(key) = task_key_for(t, prepared_files) {
            idx.find_prepared(key, Some(&t.id)).map(str::to_owned)
        } else {
            let texts = answerable_texts_for_index(ctx, t, follow_up.as_deref())?;
            let scope = question_scope_key(&t.baseline, &t.targets);
            idx.find_texts(texts.as_slice(), &scope, Some(&t.id)).map(str::to_owned)
        };
        if let Some(hit) = hit {
            by.state(ctx, &t.id, "open", "done", ANSWERED_RETIRED, json!({ "rule": DUPLICATE_ANSWERED, "matched_id": hit }))?;
            t.base_state = "done".into();
        }
    }
    clear_answered_duplicates(ctx);
    Ok(())
}
