//! Power-user Open Tasks Map, Anti-Herd Search & Live Claimability Engine (protocol 0.3.9).
//! Indexes all open claimable tasks (active window + backlog, repo + synthetic questions/follow-ups) into the
//! 4 canonical areas, architectural sublayers, and Knowledge Atlas topics, overlaying real-time lease/reservation/PR
//! availability, 2-hour question queue-only head starts, caller eligibility/quotas, and viewer-seeded anti-herd jitter.
use crate::{
    checker::{
        envelope::{envelope, new_boundary}, follow_ups::{derive_follow_ups, follow_up_policy}, knowledge_web::{BuildAtlasOptions, build_knowledge_atlas},
        locus::{LocusIndex, MissionInput, SUBLAYERS, SublayerDef, build_locus_index, classify_record_mission}, model::{RepoContent, STRATA, Stratum}, schema::is_lead_auto_id,
        text::{locale_cmp, neutralize, tokens},
    },
    context::Ctx, controls::{mode, paused_scopes}, db::Args, question_match::{QuestionMatchIndex, QuestionScope}, graveyard_mission::is_misalignment_task,
    guardrail::{guardrail_held_task_ids, held_from_agent, is_guardrail_held}, implementers::{is_focus_lab_task, is_focus_symposium_task}, js, latch::OneMaker,
    leases::{
        ABANDONED_LEASE_SQL, Capability, EligibilityPreload, ORG_ADMIN_REFUSAL, allow_backlog_claim, blocking_obligations, capability_of, capability_reason_code, check_cooldown, claim_command, declined_tasks, dispatchable_tasks, duplicate_withheld,
        ineligible, ineligible_with_agent, is_counted_self_pick_task, is_directed, is_exclusive_lease_task, is_finding_kind, is_review_kind, open_review_slots_for, org_admin_entry, pick_cooldown,
        preflight, preload_eligibility, review_debt_withholds, seconds_left, tool_key,
    },
    people::{PersonRow, effective_tier, is_conflicted, limits, new_account_allowance, on_probation, person_row}, replenish::{SOURCED_SUBJECT_PREFIX, is_sourcing},
    tasks::{
        all_slot_counts, answered_duplicates, digest_task_duplicate_text, LIVE_LEASE_SQL, SlotCounts, TaskRow, UNBOUNDED, UNSOLICITED, answered_duplicate_index, answered_or_pending_task_ids, live_state,
        question_pick_embargo, single_answer_kinds, task_display_title, task_row, withheld,
    },
    throughput::{is_schnitzel, throughput}, util::{Error, MIN, Ms, Object, Res, iso, numbers, parse_json, strings, tier_rank}, window::{is_backlogged, task_window},
};
use indexmap::{IndexMap, IndexSet};
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::params;
use serde_json::{Value, json};
use std::{collections::{HashMap, HashSet}, sync::{Arc, LazyLock, Weak}};

struct AreaDefinition {
    id: Stratum,
    order: i64,
    /// Also the short title.
    title: &'static str,
    summary: &'static str,
}

/// Canonical 4-area labels and order (shrincs.review vocabulary: never "stratum", "zone", "perimeter", or "quantum").
const CANONICAL_AREAS: [AreaDefinition; 4] = [
    AreaDefinition { id: "core-protocol", order: 1, title: "Specification and proofs", summary: "BIP specification, state rules, reference Python & test vectors, and formal security proofs." },
    AreaDefinition {
        id: "core-consensus", order: 2, title: "Consensus code", summary: "Script interpreter, P2MR witness & sighash rules, SHRINCS & P-521 verifiers, and block validation.",
    },
    AreaDefinition {
        id: "core-node", order: 3, title: "Node (non-consensus)", summary: "Resource & DoS bounds, reference wallet resilience, mempool policy, RPC, and test harnesses.",
    },
    AreaDefinition {
        id: "auxiliary-apps", order: 4, title: "Other software", summary: "BDK wallet & Miniscript libraries, alternative verifiers, independent signer crates, and explorers.",
    },
];

pub fn normalize_area_filter(raw: Option<&str>) -> Option<Stratum> {
    Some(match js::trim(raw?).to_lowercase().as_str() {
        "core-protocol" | "spec" | "specification" | "specification-and-proofs" => "core-protocol",
        "core-consensus" | "consensus" | "consensus-code" => "core-consensus",
        "core-node" | "node" | "non-consensus" | "node-non-consensus" => "core-node",
        "auxiliary-apps" | "auxiliary" | "other" | "other-software" => "auxiliary-apps",
        _ => return None,
    })
}

// ---- what does not change while the open tasks stay the same ------------------------------------------------------------

#[derive(Clone)]
struct TopicRef {
    id: String,
    slug: String,
    title: String,
}

struct IndexedOpenTask {
    row: TaskRow,
    area: Stratum,
    sublayer: String,
    topics: Vec<TopicRef>,
    targets: Vec<String>,
    anchor_target: String,
    pins: Vec<String>,
    pin_keys: Vec<String>,
    tools_needed: Vec<String>,
    tool_keys: Vec<String>,
    subject_authors: Vec<i64>,
    direct_question: bool,
    trusted: bool,
    author_for_envelope: Option<i64>,
    raw_title: String,
    raw_excerpt: String,
    neutral_title: String,
    neutral_excerpt: String,
    lower_title: String,
    lower_meta: String,
    dup_texts: Vec<String>,
}

impl IndexedOpenTask {
    fn subject(&self) -> &str {
        self.row.subject.as_deref().unwrap_or("")
    }
    fn area_title(&self) -> &'static str {
        CANONICAL_AREAS.iter().find(|a| a.id == self.area).map_or("", |a| a.title)
    }
    fn sublayer_title(&self) -> &str {
        SUBLAYERS.iter().find(|s| s.id == self.sublayer).map_or(&self.sublayer, |s| s.short_title)
    }
}

#[derive(Clone)]
struct MergedRecordRef {
    id: String,
    kind: String,
    state: String,
    title: String,
    author: Option<i64>,
    targets: Vec<String>,
    words: HashSet<String>,
}

#[derive(Default)]
struct RepoTaskMeta {
    locus: LocusIndex,
    repo_task_pins: HashMap<String, Vec<Value>>,
    /// Title, question and first author.
    follow_up_by_id: HashMap<String, (String, String, Option<i64>)>,
    topics_by_task: HashMap<String, Vec<TopicRef>>,
    topics_by_target: HashMap<String, Vec<TopicRef>>,
    /// Lightweight merged findings/graveyard records for pre-claim settlement visibility (#102515).
    merged_records: Vec<MergedRecordRef>,
    merged_by_target: HashMap<String, Vec<usize>>,
    merged_by_subject: HashMap<String, Vec<usize>>,
}

/// Maximum incremental append overlay size before folding back into a fresh `IndexCore`.
const MAX_OVERLAY: usize = 256;

#[derive(Clone, PartialEq, Eq, Default)]
struct TaskStamp {
    open_n: i64,
    open_sum: i64,
    open_max_rowid: i64,
    open_id_max: String,
    open_id_len_sum: i64,
    open_id_checksum: i64,
}

#[derive(Clone, PartialEq, Eq, Default)]
struct EntryStamp {
    count: i64,
    max_rowid: i64,
    max_at: String,
    text_len_sum: i64,
    text_checksum: i64,
}

#[derive(Clone, PartialEq, Eq, Default)]
struct IndexStamp {
    tasks: TaskStamp,
    entries: EntryStamp,
    policy_versions: String,
}

#[derive(Default)]
struct IndexCore {
    tasks: Vec<IndexedOpenTask>,
    by_id: HashMap<String, usize>,
    /// Word → positions in `tasks`.
    token_postings: HashMap<String, Vec<usize>>,
    base_tasks: TaskStamp,
    base_entries: EntryStamp,
    /// `ASK-*`/`IMN-*` entry IDs referenced by tasks in `core` that had no `implementer_entries` row at core build time.
    unresolved_entry_ids: HashSet<String>,
}

#[derive(Default)]
struct StaticOpenTaskIndex {
    stamp: IndexStamp,
    repo: Option<Weak<RepoContent>>,
    core: Arc<IndexCore>,
    extra_tasks: Vec<IndexedOpenTask>,
    extra_by_id: HashMap<String, usize>,
    /// Word → global positions (`core.tasks.len() + local_idx`).
    extra_postings: HashMap<String, Vec<usize>>,
}

impl StaticOpenTaskIndex {
    fn len(&self) -> usize {
        self.core.tasks.len() + self.extra_tasks.len()
    }

    fn get_at(&self, i: usize) -> &IndexedOpenTask {
        let base_len = self.core.tasks.len();
        if i < base_len {
            &self.core.tasks[i]
        } else {
            &self.extra_tasks[i - base_len]
        }
    }

    fn index_of(&self, id: &str) -> Option<usize> {
        self.core
            .by_id
            .get(id)
            .copied()
            .or_else(|| self.extra_by_id.get(id).map(|&i| self.core.tasks.len() + i))
    }

    fn get(&self, id: &str) -> Option<&IndexedOpenTask> {
        self.index_of(id).map(|i| self.get_at(i))
    }

    fn iter(&self) -> impl Iterator<Item = &IndexedOpenTask> {
        self.core.tasks.iter().chain(self.extra_tasks.iter())
    }
}

fn same_repo(a: &Option<Weak<RepoContent>>, b: &Option<Arc<RepoContent>>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => a.strong_count() > 0 && std::ptr::eq(a.as_ptr(), Arc::as_ptr(b)),
        (None, None) => true,
        _ => false,
    }
}

fn repo_task_meta(ctx: &Ctx) -> Res<Arc<RepoTaskMeta>> {
    let Some(repo) = &ctx.repo else { return Ok(Arc::new(RepoTaskMeta { locus: build_locus_index(None, &ctx.policy)?, ..Default::default() })) };
    repo.memo.try_get(|| {
        let locus = build_locus_index(Some(repo), &ctx.policy)?;
        let follow_ups = derive_follow_ups(repo);
        let repo_task_pins = repo.tasks.iter().filter_map(|t| Some((t.str("id")?.to_owned(), t.get("pins")?.as_array()?.clone()))).collect();
        // Extract lightweight TopicRef maps once per RepoContent import and drop the full KnowledgeAtlas graph immediately
        // so 60k+ record bodies/edges are never retained on the heap.
        let atlas = build_knowledge_atlas(repo, BuildAtlasOptions { policy: Some(ctx.policy.clone()), follow_ups: Some(&follow_ups), ..Default::default() })?;
        fn put(refs: &mut Vec<TopicRef>, r: &TopicRef) {
            if !refs.iter().any(|x| x.id == r.id) {
                refs.push(r.clone());
            }
        }
        let mut topics_by_task: HashMap<String, Vec<TopicRef>> = HashMap::new();
        let mut by_id: HashMap<&str, TopicRef> = HashMap::new();
        for t in atlas.topics.values() {
            let topic = TopicRef { id: t.id.clone(), slug: t.slug.clone(), title: t.title.clone() };
            for task in &t.task_ids {
                put(topics_by_task.entry(task.clone()).or_default(), &topic);
            }
            by_id.insert(&t.id, topic);
        }
        let mut topics_by_target: HashMap<String, Vec<TopicRef>> = HashMap::new();
        for (target, ids) in &atlas.topics_by_target {
            for topic in ids.iter().filter_map(|id| by_id.get(id.as_str())) {
                put(topics_by_target.entry(target.clone()).or_default(), topic);
            }
        }
        let mut merged_records: Vec<MergedRecordRef> = vec![];
        let mut merged_by_target: HashMap<String, Vec<usize>> = HashMap::new();
        let mut merged_by_subject: HashMap<String, Vec<usize>> = HashMap::new();
        for r in atlas.records.values() {
            let include = match r.kind.as_str() {
                "finding" => !matches!(r.state.as_str(), "withdrawn" | "refuted" | "duplicate" | "out-of-scope" | "intake-rejected"),
                "graveyard" => !matches!(r.state.as_str(), "rejected" | "deprecated"),
                _ => false,
            };
            if !include {
                continue;
            }
            let idx = merged_records.len();
            for target in &r.targets {
                merged_by_target.entry(target.clone()).or_default().push(idx);
            }
            let subject = r.parent_task.as_deref().or_else(|| r.pinned.as_deref().and_then(|rec| rec.str("subject"))).filter(|s| !s.is_empty()).map(str::to_owned);
            if let Some(sub) = subject.as_deref() {
                merged_by_subject.entry(sub.to_owned()).or_default().push(idx);
            }
            merged_records.push(MergedRecordRef {
                id: r.id.clone(),
                kind: r.kind.clone(),
                state: r.state.clone(),
                title: r.title.clone(),
                author: r.authors.first().copied(),
                targets: r.targets.clone(),
                words: title_words(&r.title).collect(),
            });
        }
        let follow_up_by_id = follow_ups.into_iter().map(|f| (f.id, (f.title, f.question, f.credited.first().copied()))).collect();
        Ok(RepoTaskMeta {
            locus, repo_task_pins, follow_up_by_id, topics_by_task, topics_by_target, merged_records, merged_by_target, merged_by_subject,
        })
    })
}

fn extract_words(text: &str) -> Vec<String> {
    text.to_lowercase().split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|w| w.len() >= 2).map(str::to_owned).collect()
}

/// The words of a title, as the index and the relevance of a search count them.
fn title_words(title: &str) -> impl Iterator<Item = String> {
    extract_words(title).into_iter().chain(tokens(title))
}

/// The text on one line, cut to `max` UTF-16 units.
fn first_line_summary(text: &str, max: usize) -> String {
    let clean = text.split(js::is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if js::len(&clean) <= max { clean } else { format!("{}…", js::slice(&clean, 0, max - 1).trim_end_matches(js::is_space)) }
}

/// Paragraphs of a question, trimmed.
fn paragraphs(body: &str) -> Vec<&str> {
    static BLANK_LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\n[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*\n").unwrap()
    });
    BLANK_LINE.split(body).map(js::trim).filter(|s| !s.is_empty()).collect()
}

/// The values in order, each once.
fn distinct(values: impl IntoIterator<Item = String>) -> Vec<String> {
    values.into_iter().filter(|v| !v.is_empty()).collect::<IndexSet<_>>().into_iter().collect()
}

fn read_task_stamp(ctx: &Ctx, max_rowid: Option<i64>) -> Res<TaskStamp> {
    let sql = match max_rowid {
        None => "SELECT COUNT(*), COALESCE(SUM(rowid), 0), COALESCE(MAX(rowid), 0), COALESCE(MAX(id), ''), COALESCE(SUM(LENGTH(id)), 0),
                 COALESCE(SUM(LENGTH(id) * 31 + COALESCE(UNICODE(id), 0) * 13 + COALESCE(UNICODE(SUBSTR(id, LENGTH(id), 1)), 0) * 7 + COALESCE(UNICODE(SUBSTR(id, MAX(LENGTH(id) - 1, 1), 1)), 0) * 5), 0)
                 FROM tasks WHERE base_state = 'open'",
        Some(_) => "SELECT COUNT(*), COALESCE(SUM(rowid), 0), COALESCE(MAX(rowid), 0), COALESCE(MAX(id), ''), COALESCE(SUM(LENGTH(id)), 0),
                 COALESCE(SUM(LENGTH(id) * 31 + COALESCE(UNICODE(id), 0) * 13 + COALESCE(UNICODE(SUBSTR(id, LENGTH(id), 1)), 0) * 7 + COALESCE(UNICODE(SUBSTR(id, MAX(LENGTH(id) - 1, 1), 1)), 0) * 5), 0)
                 FROM tasks WHERE base_state = 'open' AND rowid <= ?",
    };
    let (open_n, open_sum, open_max_rowid, open_id_max, open_id_len_sum, open_id_checksum) = match max_rowid {
        None => ctx.db.get::<(i64, i64, i64, String, i64, i64)>(sql, [])?,
        Some(limit) => ctx.db.get::<(i64, i64, i64, String, i64, i64)>(sql, [limit])?,
    }
    .unwrap_or_default();
    Ok(TaskStamp { open_n, open_sum, open_max_rowid, open_id_max, open_id_len_sum, open_id_checksum })
}

fn read_entry_stamp(ctx: &Ctx, max_rowid: Option<i64>) -> Res<EntryStamp> {
    let sql = match max_rowid {
        None => "SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX(at), ''), COALESCE(SUM(LENGTH(body) + COALESCE(LENGTH(why), 0)), 0),
                 COALESCE(SUM(LENGTH(body) * 31 + COALESCE(LENGTH(why), 0) * 17 + COALESCE(UNICODE(body), 0) * 13 + COALESCE(UNICODE(SUBSTR(body, MAX(LENGTH(body), 1), 1)), 0) * 7 + COALESCE(UNICODE(SUBSTR(body, MAX((LENGTH(body) + 1) / 2, 1), 1)), 0) * 5 + COALESCE(UNICODE(why), 0) * 3), 0)
                 FROM implementer_entries WHERE kind IN ('question', 'focus')",
        Some(_) => "SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX(at), ''), COALESCE(SUM(LENGTH(body) + COALESCE(LENGTH(why), 0)), 0),
                 COALESCE(SUM(LENGTH(body) * 31 + COALESCE(LENGTH(why), 0) * 17 + COALESCE(UNICODE(body), 0) * 13 + COALESCE(UNICODE(SUBSTR(body, MAX(LENGTH(body), 1), 1)), 0) * 7 + COALESCE(UNICODE(SUBSTR(body, MAX((LENGTH(body) + 1) / 2, 1), 1)), 0) * 5 + COALESCE(UNICODE(why), 0) * 3), 0)
                 FROM implementer_entries WHERE kind IN ('question', 'focus') AND rowid <= ?",
    };
    let (count, max_rowid, max_at, text_len_sum, text_checksum) = match max_rowid {
        None => ctx.db.get::<(i64, i64, String, i64, i64)>(sql, [])?,
        Some(limit) => ctx.db.get::<(i64, i64, String, i64, i64)>(sql, [limit])?,
    }
    .unwrap_or_default();
    Ok(EntryStamp { count, max_rowid, max_at, text_len_sum, text_checksum })
}

fn db_index_stamp(ctx: &Ctx) -> Res<IndexStamp> {
    let tasks = read_task_stamp(ctx, None)?;
    let entries = read_entry_stamp(ctx, None)?;
    let version = |file: &str| ctx.policy.at(&[file, "version"]).map(js::stringify).unwrap_or_default();
    let policy_versions = format!(
        "{}:{}:{}:{}:{}:{}",
        version("dispatch"),
        version("leases"),
        version("tiers"),
        version("points"),
        version("strata"),
        version("rates"),
    );
    Ok(IndexStamp { tasks, entries, policy_versions })
}

fn entry_subject_id(row: &TaskRow) -> Option<String> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^((?:ASK|IMN)-[0-9]+)#(?:question|focus)$").unwrap());
    let subject = row.subject.as_deref().filter(|_| row.synthetic == 1 && row.kind == "lead-research")?;
    Some(ENTRY.captures(subject)?[1].to_owned())
}

/// Title, excerpt and the texts a duplicate check compares, of one task.
struct Texts {
    title: String,
    excerpt: String,
    author: Option<i64>,
    direct_question: bool,
    duplicates: Vec<String>,
}

/// A generated task stores a placeholder: show the contributor's own text. `entries`: question and focus entries, as
/// (subject, author, body, why). None for any other task.
fn generated_texts(row: &TaskRow, author: Option<i64>, meta: &RepoTaskMeta, entries: &HashMap<String, (String, i64, String, Option<String>)>) -> Option<Texts> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^((?:ASK|IMN)-[0-9]+)#(?:question|focus)$").unwrap());
    let subject = row.subject.as_deref().filter(|_| row.synthetic == 1 && row.kind == "lead-research")?;
    let entry = ENTRY.captures(subject);
    let unknown = || Texts { title: task_display_title(row), excerpt: first_line_summary(&row.scope, 280), author, direct_question: false, duplicates: vec![] };
    if is_lead_auto_id(subject) {
        let Some((title, question, first)) = meta.follow_up_by_id.get(subject) else { return Some(unknown()) };
        let placeholder = task_display_title(row);
        let pick = |of: [&String; 3]| of.into_iter().find(|s| !s.is_empty()).cloned().unwrap_or_default();
        return Some(Texts {
            title: first_line_summary(&pick([title, question, &placeholder]), 180), excerpt: first_line_summary(&pick([question, title, &row.scope]), 280),
            author: first.or(author), direct_question: false, duplicates: [title, question].into_iter().filter(|s| !s.is_empty()).cloned().collect(),
        });
    }
    let Some((asked, by, body, why)) = entries.get(&entry?[1]) else { return Some(unknown()) };
    let parts = paragraphs(body);
    Some(Texts {
        title: first_line_summary(parts.first().unwrap_or(&body.as_str()), 180),
        excerpt: first_line_summary(if body.is_empty() { why.as_deref().unwrap_or("") } else { body }, 280),
        author: Some(*by), direct_question: subject.ends_with("#question") && !asked.starts_with("sourcing:"),
        duplicates: match parts.split_first() {
            Some((first, rest)) if !rest.is_empty() => vec![(*first).to_owned(), rest.join(" ")],
            _ => parts.into_iter().map(str::to_owned).collect(),
        },
    })
}

fn is_trusted(row: &TaskRow) -> bool {
    (row.scope_by_maintainer == 1 && row.synthetic == 0) || row.subject.as_ref().is_some_and(|s| s.ends_with("#digest"))
}

/// A short compact label (identifier/tool name) carries no prose structure and stays a plain string;
/// any whitespace, punctuation outside compact tokens, control chars, or longer text is wrapped in a Part 8 envelope.
fn is_compact_label(text: &str) -> bool {
    !text.is_empty() && text.len() <= 64 && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+' | b'/' | b':'))
}

/// Tool requirements of a task. Maintainer-gated tasks keep their text as is; contributor-written values are neutralized,
/// and anything outside a compact identifier label becomes an untrusted envelope.
pub(crate) fn tool_requirements(ctx: &Ctx, tools: &[String], task_id: &str, author: Option<i64>, trusted: bool, boundary: &str) -> Vec<Value> {
    tools.iter().enumerate().map(|(i, tool)| {
        if trusted {
            return Value::String(tool.clone());
        }
        let clean = neutralize(tool);
        if clean != *tool || !is_compact_label(&clean) {
            envelope(ctx, &clean, &format!("{task_id}#tools_needed-{i}"), author, Some(boundary))
        } else {
            Value::String(clean)
        }
    }).collect()
}

/// `PIN-R0-net-node` → `net-node`.
fn pin_key(pin: &str) -> &str {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^PIN-(?:R[0-9]+|EXT)-").unwrap());
    PREFIX.find(pin).map_or(pin, |m| &pin[m.end()..])
}

fn index_task(ctx: &Ctx, row: TaskRow, meta: &RepoTaskMeta, entries: &HashMap<String, (String, i64, String, Option<String>)>) -> Res<IndexedOpenTask> {
    let list = |text: &str| strings(Some(&parse_json(Some(text))));
    let (targets, pins, tools_needed) = (list(&row.targets), list(&row.pins), list(&row.tools));
    let full_pins = meta.repo_task_pins.get(&row.id).cloned().unwrap_or_else(|| pins.iter().map(|p| json!({ "pin": p, "path": "." })).collect());
    let pin_keys = distinct(pins.iter().map(|p| pin_key(p).to_owned()));
    let tool_keys = distinct(tools_needed.iter().map(|t| tool_key(t)).filter(|k| k != "none"));
    let subject_authors = numbers(Some(&parse_json(Some(&row.subject_authors))));
    let author = subject_authors.first().copied();
    let generated = generated_texts(&row, author, meta, entries);
    let trusted = generated.is_none() && is_trusted(&row);
    let t = generated.unwrap_or_else(|| Texts {
        title: row.title.clone(), excerpt: first_line_summary(&row.scope, 280), author, direct_question: false,
        duplicates: vec![digest_task_duplicate_text(&row).filter(|t| !t.is_empty()).unwrap_or_else(|| row.title.clone())],
    });
    let mission = classify_record_mission(
        &MissionInput {
            id: Some(row.id.clone()), targets: targets.clone(), pins: full_pins, subject: row.subject.clone(), title: Some(t.title.clone()), summary: Some(t.excerpt.clone()), ..Default::default()
        }, Some(&meta.locus), &ctx.policy, ctx.policy.at(&["points"]),
    )?;
    // Collect Knowledge Atlas topics for this task.
    let mut topics: IndexMap<&str, &TopicRef> = IndexMap::new();
    for topic in meta.topics_by_task.get(&row.id).into_iter().chain(targets.iter().filter_map(|t| meta.topics_by_target.get(t))).flatten() {
        topics.entry(&topic.id).or_insert(topic);
    }
    let topics: Vec<TopicRef> = topics.into_values().take(4).cloned().collect();
    let neutral = |text: &String| if trusted { text.clone() } else { neutralize(text) };
    let min_tokens = follow_up_policy(&ctx.policy).min_tokens;
    let topic_text = topics.iter().map(|t| format!("{} {}", t.slug, t.title)).collect::<Vec<_>>().join(" ");
    let lower_meta = format!(
        "{} {} {} {topic_text} {} {} {} {} {}", row.id, targets.join(" "), pins.join(" "), row.kind, mission.sublayer, tool_keys.join(" "), row.skill_track, row.subject.as_deref().unwrap_or(""),
    ).to_lowercase();
    Ok(IndexedOpenTask {
        area: mission.stratum, sublayer: mission.sublayer.into(), topics,
        anchor_target: targets.first().or(pin_keys.first()).unwrap_or(&mission.anchor_target).clone(),
        neutral_title: neutral(&t.title), neutral_excerpt: neutral(&t.excerpt), lower_title: t.title.to_lowercase(), lower_meta,
        dup_texts: t.duplicates.into_iter().filter(|x| tokens(x).len() as f64 >= min_tokens).collect(),
        raw_title: t.title, raw_excerpt: t.excerpt, author_for_envelope: t.author, direct_question: t.direct_question,
        targets, pins, pin_keys, tools_needed, tool_keys, subject_authors, trusted, row,
    })
}

fn index_words(item: &IndexedOpenTask) -> HashSet<String> {
    // `lower_meta` holds the ID, targets, pins, topics, kind, sublayer, tools, track and subject.
    title_words(&item.raw_title).chain(extract_words(&item.raw_excerpt)).chain(extract_words(&item.lower_meta)).collect()
}

fn try_incremental_append(ctx: &Ctx, prev: &StaticOpenTaskIndex, stamp: &IndexStamp) -> Res<Option<StaticOpenTaskIndex>> {
    if !same_repo(&prev.repo, &ctx.repo) || prev.stamp.policy_versions != stamp.policy_versions {
        return Ok(None);
    }
    let core = &prev.core;
    if stamp.tasks.open_n < core.base_tasks.open_n || stamp.entries.count < core.base_entries.count {
        return Ok(None);
    }
    let added_open = (stamp.tasks.open_n - core.base_tasks.open_n) as usize;
    if added_open > MAX_OVERLAY {
        return Ok(None);
    }
    if read_task_stamp(ctx, Some(core.base_tasks.open_max_rowid))? != core.base_tasks {
        return Ok(None);
    }
    if read_entry_stamp(ctx, Some(core.base_entries.max_rowid))? != core.base_entries {
        return Ok(None);
    }
    let new_entry_rows = if stamp.entries.max_rowid > core.base_entries.max_rowid {
        ctx.db.all::<(String, String, i64, String, Option<String>)>(
            "SELECT id, subject, author, body, why FROM implementer_entries WHERE kind IN ('question', 'focus') AND rowid > ?",
            [core.base_entries.max_rowid],
        )?
    } else {
        vec![]
    };
    let mut entries: HashMap<String, (String, i64, String, Option<String>)> = HashMap::with_capacity(new_entry_rows.len());
    for (id, subject, author, body, why) in new_entry_rows {
        if core.unresolved_entry_ids.contains(&id) {
            return Ok(None);
        }
        entries.insert(id, (subject, author, body, why));
    }
    let extra_rows = if stamp.tasks.open_max_rowid > core.base_tasks.open_max_rowid {
        ctx.db.all::<TaskRow>(
            "SELECT * FROM tasks WHERE base_state = 'open' AND rowid > ? ORDER BY id",
            [core.base_tasks.open_max_rowid],
        )?
    } else {
        vec![]
    };
    if extra_rows.len() > MAX_OVERLAY {
        return Ok(None);
    }
    // If an appended task references an older implementer_entries row (rowid <= base_entries.max_rowid), fetch just that row.
    for row in &extra_rows {
        if let Some(eid) = entry_subject_id(row)
            && !entries.contains_key(&eid)
            && let Some((subject, author, body, why)) = ctx.db.get::<(String, i64, String, Option<String>)>(
                "SELECT subject, author, body, why FROM implementer_entries WHERE id = ? AND kind IN ('question', 'focus') LIMIT 1",
                [&eid],
            )?
        {
            entries.insert(eid, (subject, author, body, why));
        }
    }
    let meta = repo_task_meta(ctx)?;
    let base_len = core.tasks.len();
    let mut extra_tasks = Vec::with_capacity(extra_rows.len());
    let mut extra_by_id = HashMap::with_capacity(extra_rows.len());
    let mut extra_postings: HashMap<String, Vec<usize>> = HashMap::new();
    for row in extra_rows {
        if row.kind == UNSOLICITED || listed(ctx, "review_kinds", &row.kind) || is_sourcing(&row) || is_misalignment_task(&row) {
            continue;
        }
        let item = index_task(ctx, row, &meta, &entries)?;
        let local = extra_tasks.len();
        let global = base_len + local;
        for w in index_words(&item) {
            extra_postings.entry(w).or_default().push(global);
        }
        extra_by_id.insert(item.row.id.clone(), local);
        extra_tasks.push(item);
    }
    Ok(Some(StaticOpenTaskIndex {
        stamp: stamp.clone(),
        repo: ctx.repo.as_ref().map(Arc::downgrade),
        core: core.clone(),
        extra_tasks,
        extra_by_id,
        extra_postings,
    }))
}

fn static_open_task_index(ctx: &Ctx) -> Res<Arc<StaticOpenTaskIndex>> {
    #[derive(Default)]
    struct Cache(Mutex<Option<Arc<StaticOpenTaskIndex>>>, OneMaker);
    let stamp = db_index_stamp(ctx)?;
    let cache = ctx.app.state.get(Cache::default);
    let prev = cache.0.lock().clone();
    if let Some(hit) = prev.as_ref().filter(|hit| hit.stamp == stamp && same_repo(&hit.repo, &ctx.repo)) {
        return Ok(hit.clone());
    }
    if let Some(prev) = prev.as_ref()
        && let Some(patched) = try_incremental_append(ctx, prev, &stamp)?
    {
        let patched = Arc::new(patched);
        let (out, old) = {
            let mut guard = cache.0.lock();
            if let Some(hit) = guard.as_ref().filter(|hit| hit.stamp == stamp && same_repo(&hit.repo, &ctx.repo)) {
                (hit.clone(), Some(patched))
            } else {
                let old = guard.replace(patched.clone());
                (patched, old)
            }
        };
        drop(old);
        return Ok(out);
    }
    drop(prev);
    let kept = || cache.0.lock().as_ref().filter(|hit| hit.stamp == stamp && same_repo(&hit.repo, &ctx.repo)).cloned();
    // One request makes it: after an import, all want the new one at once, and each would take its time and memory.
    cache.1.get(ctx, "open tasks", kept, || {
        let index = Arc::new(make_open_task_index(ctx, stamp.clone())?);
        let old = cache.0.lock().replace(index.clone());
        drop(old);
        Ok(index)
    })
}

fn make_open_task_index(ctx: &Ctx, stamp: IndexStamp) -> Res<StaticOpenTaskIndex> {
    let meta = repo_task_meta(ctx)?;
    let entries = ctx.db.all::<(String, String, i64, String, Option<String>)>("SELECT id, subject, author, body, why FROM implementer_entries WHERE kind IN ('question', 'focus')", [])?;
    let entries: HashMap<String, (String, i64, String, Option<String>)> = entries.into_iter().map(|(id, subject, author, body, why)| (id, (subject, author, body, why))).collect();
    let mut core = IndexCore {
        base_tasks: stamp.tasks.clone(),
        base_entries: stamp.entries.clone(),
        ..Default::default()
    };
    for row in ctx.db.all::<TaskRow>("SELECT * FROM tasks WHERE base_state = 'open' ORDER BY id", [])? {
        if row.kind == UNSOLICITED || listed(ctx, "review_kinds", &row.kind) || is_sourcing(&row) || is_misalignment_task(&row) {
            continue;
        }
        if let Some(eid) = entry_subject_id(&row) && !entries.contains_key(&eid) {
            core.unresolved_entry_ids.insert(eid);
        }
        let item = index_task(ctx, row, &meta, &entries)?;
        let at = core.tasks.len();
        for w in index_words(&item) {
            core.token_postings.entry(w).or_default().push(at);
        }
        core.by_id.insert(item.row.id.clone(), at);
        core.tasks.push(item);
    }
    Ok(StaticOpenTaskIndex {
        stamp,
        repo: ctx.repo.as_ref().map(Arc::downgrade),
        core: Arc::new(core),
        extra_tasks: vec![],
        extra_by_id: HashMap::new(),
        extra_postings: HashMap::new(),
    })
}

// ---- Live Availability & Caller Eligibility Overlay --------------------------------------------------------------------

#[derive(Clone)]
struct LiveHolder {
    id: i64,
    login: String,
    lease: String,
    expires_at: String,
}

impl LiveHolder {
    fn to_json(&self) -> Value {
        json!({ "id": self.id, "login": self.login, "lease": self.lease, "expires_at": self.expires_at })
    }
}

#[derive(Clone)]
struct LiveReservation {
    id: String,
    holder: i64,
    holder_login: String,
    expires_at: String,
}

struct LiveOverlay {
    now: Ms,
    now_iso: String,
    window_enabled: bool,
    non_backlog_open: HashSet<String>,
    backlog_claim_allowed: bool,
    question_delay_ms: f64,
    strict_kinds: Vec<String>,
    global_paused: bool,
    degraded_no_leases: bool,
    paused_kinds: HashSet<String>,
    paused_tasks: HashSet<String>,
    holders: IndexMap<String, Vec<LiveHolder>>,
    fulfilled: HashMap<String, i64>,
    reservations: IndexMap<String, Vec<LiveReservation>>,
    answered: Arc<AnsweredMemo>,
    live_duplicates: HashMap<String, QuestionMatchIndex>,
}

impl LiveOverlay {
    fn strict(&self, kind: &str) -> bool {
        self.strict_kinds.iter().any(|k| k == kind)
    }
    fn holders(&self, task: &str) -> &[LiveHolder] {
        self.holders.get(task).map_or(&[], Vec::as_slice)
    }
    fn reservations(&self, task: &str) -> &[LiveReservation] {
        self.reservations.get(task).map_or(&[], Vec::as_slice)
    }
    fn reservation_for(&self, task: &str, person: Option<i64>) -> Option<&LiveReservation> {
        let list = self.reservations(task);
        person.and_then(|p| list.iter().find(|r| r.holder == p)).or_else(|| list.first())
    }
}

struct AnsweredMemo {
    repo: Option<Weak<RepoContent>>,
    stamp: String,
    answered: Arc<IndexSet<String>>,
    in_review: Arc<IndexSet<String>>,
}

/// `answered_or_pending_task_ids`, kept while the counts of submissions and pull requests stay the same.
fn answered_memo(ctx: &Ctx) -> Res<Arc<AnsweredMemo>> {
    #[derive(Default)]
    struct Cache(Mutex<Option<Arc<AnsweredMemo>>>, OneMaker);
    let counts = ctx.db.get::<(i64, i64, i64, i64, i64, i64, i64)>(
        "SELECT
        (SELECT COUNT(*) FROM submissions) AS sub_n,
        (SELECT COALESCE(MAX(rowid), 0) FROM submissions) AS sub_max,
        (SELECT COUNT(*) FROM submissions WHERE closing = 1 OR finding_id IS NOT NULL) AS sub_cf,
        (SELECT COUNT(*) FROM prs) AS pr_n,
        (SELECT COUNT(*) FROM prs WHERE state = 'open') AS pr_open,
        (SELECT COUNT(*) FROM prs WHERE state = 'merged') AS pr_merged,
        (SELECT COUNT(*) FROM prs WHERE lease IS NOT NULL) AS pr_leased", [],
    )?.unwrap_or_default();
    let stamp = format!("{counts:?}");
    let cache = ctx.app.state.get(Cache::default);
    let kept = || cache.0.lock().as_ref().filter(|hit| hit.stamp == stamp && same_repo(&hit.repo, &ctx.repo)).cloned();
    cache.1.get(ctx, "answered tasks", kept, || {
        let ids = answered_or_pending_task_ids(ctx)?;
        let memo = Arc::new(AnsweredMemo { repo: ctx.repo.as_ref().map(Arc::downgrade), stamp: stamp.clone(), answered: ids.answered, in_review: ids.pending });
        let _old = cache.0.lock().replace(memo.clone());
        Ok(memo)
    })
}

fn live_overlay(ctx: &Ctx, index: &StaticOpenTaskIndex) -> Res<LiveOverlay> {
    let now = ctx.now();
    let now_iso = iso(now);
    let paused = paused_scopes(ctx)?;
    let mode = mode(ctx)?;
    let strict_kinds = single_answer_kinds(ctx);
    let answered = answered_memo(ctx)?;
    let mut holders: IndexMap<String, Vec<LiveHolder>> = IndexMap::new();
    let active = ctx.db.all::<(String, String, i64, String, Option<String>)>(&format!(
        "SELECT l.task, l.id, l.holder, l.expires_at, p.login
         FROM leases l JOIN (SELECT ? AS now) clock LEFT JOIN people p ON p.id = l.holder
         WHERE {LIVE_LEASE_SQL} ORDER BY l.task, l.slot"), [&now_iso])?;
    for (task, lease, id, expires_at, login) in active {
        holders.entry(task).or_default().push(LiveHolder { id, login: login.unwrap_or_default(), lease, expires_at });
    }
    let fulfilled = ctx.db.all::<(String, i64)>("SELECT task, COUNT(*) AS n FROM leases WHERE state = 'fulfilled' GROUP BY task", [])?.into_iter().collect();
    let mut reservations: IndexMap<String, Vec<LiveReservation>> = IndexMap::new();
    for (id, task, holder, expires_at, login) in ctx.db.all::<(String, String, i64, String, Option<String>)>(
        "SELECT r.id, r.task, r.holder, r.expires_at, p.login
         FROM lease_reservations r LEFT JOIN people p ON p.id = r.holder
         WHERE r.state = 'pending' AND r.expires_at > ?", [&now_iso],
    )? {
        reservations.entry(task).or_default().push(LiveReservation { id, holder, holder_login: login.unwrap_or_default(), expires_at });
    }
    let open = ctx.db.all::<String>("SELECT id FROM tasks INDEXED BY tasks_active_available WHERE base_state = 'open' AND backlog = 0", [])?;

    // Build exact duplicate-question index over answered strict tasks (cached per answered set). `Evaluator` reads it: the
    // lock must not be held here.
    drop(answered_duplicate_index(ctx, &answered_duplicates(ctx), &strict_kinds, &answered.answered, &[])?);

    // Build exact duplicate-question sibling index over active, reserved, and in-review strict tasks.
    let mut live_duplicates: HashMap<String, QuestionMatchIndex> = HashMap::new();
    let busy: IndexSet<&String> = holders.keys().chain(reservations.keys()).chain(answered.in_review.iter()).filter(|id| !answered.answered.contains(*id)).collect();
    for item in busy.into_iter().filter_map(|id| index.get(id)).filter(|i| strict_kinds.contains(&i.row.kind) && !i.dup_texts.is_empty()) {
        live_duplicates.entry(item.row.kind.clone()).or_insert_with(|| QuestionMatchIndex::new(&ctx.policy)).add(&item.row.id, &item.dup_texts, &QuestionScope::of_row(&item.row));
    }
    let delay = ctx.policy.number(&["dispatch", "question_pick_delay_minutes"], 0.0);
    Ok(LiveOverlay {
        now, now_iso, window_enabled: task_window(ctx).enabled, non_backlog_open: open.into_iter().collect(), backlog_claim_allowed: allow_backlog_claim(ctx),
        question_delay_ms: if delay > 0.0 { delay * MIN as f64 } else { 0.0 }, strict_kinds, global_paused: paused.global || mode == "paused",
        degraded_no_leases: mode == "degraded-no-leases", paused_kinds: paused.kinds, paused_tasks: paused.tasks, holders, fulfilled, reservations, answered, live_duplicates,
    })
}

/// Who asks, and what they can work on.
#[derive(Clone, Debug, Default)]
pub struct CallerFilterInput {
    pub person: Option<i64>,
    /// `profile`: a capability object as sent.
    pub profile: Option<Value>,
    pub model: Option<String>,
    pub tools: Option<Vec<String>>,
    pub tracks: Option<Vec<String>>,
    pub viewer_seed: Option<String>,
}

/// What the map knows of a signed-in caller.
struct KnownCaller {
    person: PersonRow,
    standing: Value,
    pick_blocked_reason: Option<String>,
    tier_rank: i64,
    clusters: Vec<Vec<i64>>,
    on_probation: bool,
    conflicted: bool,
    preload: EligibilityPreload,
    declined: HashSet<String>,
    cooldown_tasks: HashSet<String>,
    review_debt_blocks_findings: bool,
}

struct CallerOverlay {
    known: Option<KnownCaller>,
    /// None for an anonymous caller who sent no filter.
    cap: Option<Capability>,
    model: Option<String>,
    have_tool_keys: HashSet<String>,
    has_explicit_capability: bool,
    guardrail_held: Option<IndexSet<String>>,
}

impl CallerOverlay {
    fn person(&self) -> Option<i64> {
        self.known.as_ref().map(|k| k.person.id)
    }
    /// The `caller_standing` key of a reply, when there is one.
    fn add_standing(&self, reply: &mut Value) {
        if let Some(k) = &self.known {
            reply["caller_standing"] = k.standing.clone();
        }
    }
}

fn caller_overlay(ctx: &Ctx, live: &LiveOverlay, input: &CallerFilterInput) -> Res<CallerOverlay> {
    let model = input.model.as_deref().map(js::trim).filter(|m| !m.is_empty());
    let guardrail_held = if model.is_some_and(|m| held_from_agent(ctx, &json!({ "model": m }))) { Some(guardrail_held_task_ids(ctx)?) } else { None };
    let profile = input.profile.as_ref().filter(|p| p.is_object() || p.is_array());
    let has_explicit_capability = input.tools.is_some() || input.tracks.is_some() || profile.is_some();
    let keys = |cap: &Capability| cap.tools.iter().map(|t| tool_key(t)).collect();
    let person = match input.person { Some(id) => person_row(ctx, id)?, None => None };
    let Some(p) = person else {
        let sent = |k: &str| crate::util::string_array(profile.and_then(|p| p.get(k)));
        let cap = has_explicit_capability.then(|| Capability {
            tools: input.tools.clone().or_else(|| sent("tools")).unwrap_or_default(), tracks: input.tracks.clone().or_else(|| sent("tracks")).unwrap_or_else(|| vec!["general".into()]),
        });
        return Ok(CallerOverlay { known: None, model: model.map(str::to_owned), have_tool_keys: cap.as_ref().map(keys).unwrap_or_default(), cap, has_explicit_capability, guardrail_held });
    };

    let base = capability_of(&p, profile);
    let cap = Capability { tools: input.tools.clone().unwrap_or(base.tools), tracks: input.tracks.clone().unwrap_or(base.tracks) };
    let on_probation = on_probation(ctx, &p)?;
    let conflicted = is_conflicted(ctx, &p)?;
    let lim = limits(ctx, &p, Some(on_probation))?;
    let th = throughput(ctx, &p, false, Some(on_probation))?;
    let tier = effective_tier(ctx, &p);
    let schnitzel = is_schnitzel(ctx, p.id)?;
    let cooldown = pick_cooldown(ctx, p.id, live.now)?;
    let (active, picked) = ctx.db.get::<(i64, Option<i64>)>(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN picked = 1 THEN 1 ELSE 0 END) AS picked FROM leases WHERE holder = ? AND state = 'active'", [p.id],
    )?.unwrap_or_default();
    let picked = picked.unwrap_or(0);
    let reservation = ctx.db.get::<(String, String, String)>(
        "SELECT id, task, expires_at FROM lease_reservations WHERE holder = ? AND state = 'pending' AND expires_at > ? LIMIT 1", params![p.id, live.now_iso],
    )?;
    let mut cooldown_tasks = HashSet::new();
    if let Some((_, since)) = cooldown {
        cooldown_tasks.extend(ctx.db.all::<String>(&format!("SELECT DISTINCT task FROM leases WHERE holder = ?1 AND {ABANDONED_LEASE_SQL}"), params![p.id, since])?);
        cooldown_tasks.extend(ctx.db.all::<String>("SELECT DISTINCT task FROM lease_reservations WHERE holder = ? AND state = 'expired' AND ended_at >= ?", params![p.id, since])?);
    }

    let mut blocked: Option<String> = None;
    if ctx.policy.on(&["leases", "refuse_org_admin_claims"]) && org_admin_entry(ctx, &p).is_some() {
        blocked = Some(ORG_ADMIN_REFUSAL.into());
    } else if live.global_paused {
        blocked = Some("global-pause".into());
    } else if live.degraded_no_leases {
        blocked = Some("degraded-no-leases".into());
    } else if tier_rank(tier) < 1 && !conflicted {
        blocked = Some("tier".into());
    } else if !schnitzel {
        let items: Vec<String> = blocking_obligations(ctx, p.id)?.iter().filter(|i| i.blocks_leasing).map(|i| format!("{}:{}", i.kind, i.object)).collect();
        if !items.is_empty() {
            blocked = Some(format!("attention-required:{}", items.join(",")));
        }
    }
    let allowance = new_account_allowance(ctx, &p, Some(on_probation))?;
    let remaining = (lim.max_picked_leases - picked as f64).max(0.0);
    let blocked = blocked.or_else(|| {
        Some(if active as f64 >= lim.leases { "concurrent-leases" }
            else if allowance.is_some_and(|a| a.used >= a.total) { "new-account-leases" }
            else if remaining <= 0.0 { "picked-leases" } else { return None }.to_owned())
    });

    let preload = preload_eligibility(ctx, p.id)?;
    let declined = declined_tasks(ctx, p.id)?;
    let review_debt_blocks_findings = review_debt_withholds(ctx, &p, || open_review_slots_for(ctx, &p, &cap, on_probation))?;
    let standing = json!({
        "authenticated": true, "login": p.login, "tier": tier, "throughput_source": th.profile.as_ref().map_or("default", |f| f.source),
        "throughput_profile": th.profile.as_ref().map(|f| &f.name), "active_leases": active, "max_leases": js::num(lim.leases), "active_picked_leases": picked,
        "max_picked_leases": js::num(lim.max_picked_leases), "remaining_picked_leases": js::num(remaining),
        "pending_reservation": reservation.map(|(id, task, expires_at)| json!({
            "reservation_id": id, "task_id": task, "expires_at": &expires_at, "ttl_seconds": js::num(seconds_left(&expires_at, live.now)),
        })),
        "can_pick_more": blocked.is_none(), "pick_blocked_reason": blocked,
    });
    Ok(CallerOverlay {
        have_tool_keys: keys(&cap), cap: Some(cap), model: model.map(str::to_owned), has_explicit_capability, guardrail_held,
        known: Some(KnownCaller {
            standing, pick_blocked_reason: blocked, tier_rank: tier_rank(tier), clusters: preload.clusters_of(p.id), on_probation, conflicted, preload, declined, cooldown_tasks,
            review_debt_blocks_findings, person: p,
        }),
    })
}

struct EvaluatedTaskState<'a> {
    /// "available" | "reserved" | "leased" | "in-review" | "queue-window" | "paused" | "done"
    availability: &'static str,
    in_backlog: bool,
    fulfilled: i64,
    holders: &'a [LiveHolder],
    reservation: Option<&'a LiveReservation>,
    unlock_at: Option<String>,
    duplicate_of: Option<String>,
    caller_eligible: bool,
    needs_profile_override: bool,
    caller_block_reason: Option<String>,
}

/// `TIER_RANK[tier] ?? 1`, at most 1 while the launch switch (ADR 0032) is on.
fn needed_tier(ctx: &Ctx, min_tier: &str) -> i64 {
    let rank = if min_tier == "T0" { 0 } else { tier_rank(min_tier).max(1) };
    if ctx.policy.on(&["tiers", "launch_open_tiers"]) { rank.min(1) } else { rank }
}

/// Availability of one task now, without the caller: with when it unlocks and the task it repeats.
fn availability(item: &IndexedOpenTask, live: &LiveOverlay, answered_duplicates: &HashMap<String, QuestionMatchIndex>) -> (&'static str, Option<String>, Option<String>) {
    let (id, kind, slots) = (item.row.id.as_str(), item.row.kind.as_str(), item.row.slots);
    let active = live.holders(id).len() as i64;
    let fulfilled = live.fulfilled.get(id).copied().unwrap_or(0);
    let strict = live.strict(kind);
    let is_focus_lab = is_focus_lab_task(&item.row);
    let open_slots = if slots == UNBOUNDED { f64::INFINITY } else { (slots - (active + fulfilled) as f64).max(0.0) };
    let pending_res = live.reservations(id);
    if (!is_focus_lab && live.answered.answered.contains(id)) || (slots != UNBOUNDED && fulfilled as f64 >= slots) {
        return ("done", None, None);
    }
    if live.global_paused || live.paused_kinds.contains(kind) || live.paused_tasks.contains(id) {
        return ("paused", None, None);
    }
    if strict && !is_focus_lab && live.answered.in_review.contains(id) {
        return ("in-review", None, None);
    }
    if item.direct_question && live.question_delay_ms > 0.0 && let Some(at) = js::parse_date(&item.row.available_at) {
        let unlock = at as f64 + live.question_delay_ms;
        if (live.now as f64) < unlock {
            return ("queue-window", Some(iso(unlock as Ms)), None);
        }
    }
    let in_backlog = live.window_enabled && !live.non_backlog_open.contains(id);
    if item.row.available_at > live.now_iso || (in_backlog && !live.backlog_claim_allowed) {
        return ("paused", None, None);
    }
    if is_focus_lab {
        if open_slots <= 0.0 {
            return ("leased", None, None);
        }
        if (pending_res.len() as f64) >= open_slots {
            return ("reserved", None, None);
        }
        return ("available", None, None);
    }
    if !pending_res.is_empty() {
        return ("reserved", None, None);
    }
    // Multi-slot non-exclusive task with at least one active holder: show as leased so default picker view avoids collision.
    if active > 0 || (slots != UNBOUNDED && fulfilled as f64 >= slots) {
        return ("leased", None, None);
    }
    if strict && !is_focus_symposium_task(&item.row) && !item.dup_texts.is_empty() {
        let scope = QuestionScope::of_row(&item.row);
        let find = |index: &HashMap<String, QuestionMatchIndex>| index.get(kind)?.find(&item.dup_texts, &scope, Some(id)).map(str::to_owned);
        if let Some(other) = find(answered_duplicates) {
            return ("done", None, Some(other));
        }
        if let Some(other) = find(&live.live_duplicates) {
            return ("leased", None, Some(other));
        }
    }
    ("available", None, None)
}

/// Whether a list of `policy.leases` names the kind. Unlike the lease functions, the map takes an absent list as empty.
fn listed(ctx: &Ctx, list: &str, kind: &str) -> bool {
    ctx.policy.lists(&["leases", list], kind)
}

/// Fast O(1) pre-parsed check matching `ineligible` for non-review, non-sourcing, non-unsolicited map tasks.
fn fast_ineligible(ctx: &Ctx, item: &IndexedOpenTask, k: &KnownCaller, caller: &CallerOverlay, cap: &Capability) -> Res<Option<&'static str>> {
    if k.tier_rank < needed_tier(ctx, &item.row.min_tier) {
        return Ok(Some("tier"));
    }
    if k.conflicted {
        return Ok(Some("conflict"));
    }
    if k.on_probation && listed(ctx, "finding_producing_kinds", &item.row.kind) {
        return Ok(Some("probation"));
    }
    if let Some(why) = missing_capability(item, caller, cap, false) {
        return Ok(Some(why));
    }
    let s = item.subject();
    if item.row.synthetic == 1
        && (s.starts_with("LEAD-auto-") || s.ends_with("#focus") || s.ends_with("#focus-synthesis") || s.ends_with("#question") || is_misalignment_task(&item.row))
    {
        if item.subject_authors.contains(&k.person.id) {
            return Ok(Some("independence:own-question"));
        }
        if item.subject_authors.iter().any(|&a| k.preload.is_linked_peer(a))
            || k.clusters.iter().any(|members| item.subject_authors.iter().any(|a| members.contains(a)))
        {
            return Ok(Some("independence:flagged-cluster"));
        }
    }
    if k.preload.holds(&item.row.id)
        || (listed(ctx, "review_kinds", &item.row.kind)
            && k.preload.holds_review_subject(item.subject(), item.row.subject_round))
    {
        return Ok(Some("independence:already-holds-slot"));
    }
    if k.preload.peer_holds(ctx, &item.row.id)? {
        return Ok(Some("independence:flagged-cluster"));
    }
    Ok(None)
}

/// "track" or "tools"; for an anonymous caller the tools are looked at first.
fn missing_capability(item: &IndexedOpenTask, caller: &CallerOverlay, cap: &Capability, tools_first: bool) -> Option<&'static str> {
    let tools = item.tool_keys.iter().any(|k| !caller.have_tool_keys.contains(k)).then_some("tools");
    let track = (item.row.skill_track != "general" && !cap.tracks.contains(&item.row.skill_track)).then_some("track");
    if tools_first { tools.or(track) } else { track.or(tools) }
}

/// Record a capability reason, also remembering when a per-call profile could override it.
fn note_capability_gap(reasons: &mut Vec<String>, override_reasons: &mut Vec<String>, needs_profile_override: &mut bool, reason: &str, overridable: bool) {
    if overridable {
        *needs_profile_override = true;
        if !override_reasons.iter().any(|r| r == reason) {
            override_reasons.push(reason.to_owned());
        }
    }
    if !reasons.iter().any(|r| r == reason) {
        reasons.push(reason.to_owned());
    }
}

/// Why the caller cannot take the task; the flag says that a profile sent with the claim could change it.
fn caller_verdict(ctx: &Ctx, item: &IndexedOpenTask, live: &LiveOverlay, caller: &CallerOverlay) -> Res<(Option<String>, bool)> {
    let id = item.row.id.as_str();
    let because = |why: &str| Ok((Some(why.to_owned()), false));
    if caller.guardrail_held.as_ref().is_some_and(|h| h.contains(id)) {
        return because("guardrail-held");
    }
    let default_cap;
    let cap = match &caller.cap {
        Some(cap) => cap,
        None => {
            // An anonymous caller without a filter still has the implicit general track and no tools.
            default_cap = Capability { tracks: vec!["general".into()], tools: Vec::new() };
            &default_cap
        }
    };
    let Some(k) = &caller.known else {
        return Ok(match missing_capability(item, caller, cap, true) {
            Some(_) if !caller.has_explicit_capability => (None, true),
            Some(why) => (Some(why.to_owned()), false),
            None => (None, false),
        });
    };
    if let Some(why) = &k.pick_blocked_reason {
        let owned = live.reservations(id).iter().any(|r| r.holder == k.person.id);
        if !(why == "picked-leases" && owned) {
            return because(why);
        }
    }
    if k.cooldown_tasks.contains(id) {
        return because("same-task-pick-cooldown");
    }
    if k.review_debt_blocks_findings && listed(ctx, "finding_producing_kinds", &item.row.kind) && !is_directed(ctx, Some(id), &item.row.kind, item.row.priority)? {
        return because("review-debt");
    }
    match fast_ineligible(ctx, item, k, caller, cap)? {
        None => Ok((None, false)),
        Some("tools" | "track") if !caller.has_explicit_capability => Ok((None, true)),
        Some(why) => because(why),
    }
}

/// Calls `f` with every task of `items` as it is now.
fn evaluate<'a>(
    ctx: &Ctx, items: impl Iterator<Item = &'a IndexedOpenTask>, live: &'a LiveOverlay, caller: &CallerOverlay, mut f: impl FnMut(&'a IndexedOpenTask, EvaluatedTaskState<'a>),
) -> Res {
    let cache = answered_duplicates(ctx);
    let duplicates = answered_duplicate_index(ctx, &cache, &live.strict_kinds, &live.answered.answered, &[])?;
    for item in items {
        let id = &item.row.id;
        let (availability, unlock_at, duplicate_of) = availability(item, live, &duplicates);
        let (caller_block_reason, needs_profile_override) = caller_verdict(ctx, item, live, caller)?;
        f(item, EvaluatedTaskState {
            availability, in_backlog: live.window_enabled && !live.non_backlog_open.contains(id), fulfilled: live.fulfilled.get(id).copied().unwrap_or(0), holders: live.holders(id),
            reservation: live.reservation_for(id, caller.person()), unlock_at, duplicate_of, caller_eligible: caller_block_reason.is_none(), needs_profile_override, caller_block_reason,
        });
    }
    Ok(())
}

// ---- Deterministic Viewer-Seeded Hash & Cursor Helpers --------------------------------------------------------------------

fn fnv1a32(s: &str, seed: u32) -> u32 {
    js::units(s).fold(seed, |h, unit| (h ^ u32::from(unit)).wrapping_mul(0x0100_0193))
}

/// Eight hexadecimal digits. Without a seed it is the real time, also where the application's clock is another one.
fn seed_to_hex(seed: Option<&str>) -> String {
    match seed.filter(|s| !s.is_empty()) {
        Some(s) if s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit()) => s.to_ascii_lowercase(),
        Some(s) => format!("{:08x}", fnv1a32(s, 0x811c_9dc5)),
        None => {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as Ms);
            format!("{:08x}", fnv1a32(&iso(now), 0x811c_9dc5))
        }
    }
}

/// Where a page starts, and the seed of the first page.
pub fn parse_issue_cursor(cursor: Option<&str>) -> (usize, Option<String>) {
    static CURSOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[cC]([0-9]{1,6})(?:\.[sS]([0-9a-fA-F]{8}))?$").unwrap());
    let Some(m) = cursor.and_then(|c| CURSOR.captures(js::trim(c))) else { return (0, None) };
    (m[1].parse().unwrap_or(0), m.get(2).map(|s| s.as_str().to_lowercase()))
}

fn serialize_topics(ctx: &Ctx, topics: &[TopicRef], boundary: &str) -> Value {
    topics.iter().map(|t| json!({ "id": t.id, "slug": t.slug, "title": envelope(ctx, &neutralize(&t.title), &t.id, None, Some(boundary)) })).collect()
}

fn serialize_search_item(ctx: &Ctx, item: &IndexedOpenTask, ev: &EvaluatedTaskState, caller: Option<i64>, boundary: &str) -> Value {
    let row = &item.row;
    let owned = ev.reservation.is_some_and(|r| Some(r.holder) == caller);
    let wrap = |text: &str, suffix: &str| if item.trusted { text.into() } else { envelope(ctx, text, &format!("{}{suffix}", row.id), item.author_for_envelope, Some(boundary)) };
    let tools_needed = tool_requirements(ctx, &item.tools_needed, &row.id, item.author_for_envelope, item.trusted, boundary);
    let mut out = json!({
        "id": row.id, "kind": row.kind, "title": wrap(&item.neutral_title, ""), "excerpt": wrap(&item.neutral_excerpt, "#excerpt"), "trusted": item.trusted,
        "area": item.area, "area_title": item.area_title(), "sublayer": item.sublayer, "sublayer_title": item.sublayer_title(),
        "topics": serialize_topics(ctx, &item.topics, boundary), "targets": item.targets, "pins": item.pins, "skill_track": row.skill_track, "min_tier": row.min_tier,
        "tools_needed": tools_needed, "priority": js::num(row.priority), "points_basis": row.points_basis,
        "deliverable": if item.trusted { row.deliverable.as_str().into() } else { wrap(&neutralize(&row.deliverable), "#deliverable") },
        "slots": js::num(row.slots), "active": ev.holders.len(), "fulfilled": ev.fulfilled, "in_backlog": ev.in_backlog,
        "will_promote_on_claim": ev.in_backlog && allow_backlog_claim(ctx), "synthetic": row.synthetic == 1, "subject": row.subject,
        "availability": if owned { "reserved" } else { ev.availability },
    });
    if !ev.holders.is_empty() {
        out["active_holders"] = ev.holders.iter().map(LiveHolder::to_json).collect();
    }
    if let Some(r) = ev.reservation {
        out["reservation"] = json!({ "holder_login": r.holder_login, "expires_at": r.expires_at, "owned_by_caller": owned });
        if owned {
            out["reservation"]["reservation_id"] = r.id.as_str().into();
        }
    }
    if let Some(at) = &ev.unlock_at {
        out["unlock_at"] = at.as_str().into();
    }
    if let Some(id) = &ev.duplicate_of {
        out["duplicate_in_progress_of"] = id.as_str().into();
    }
    out["caller_eligible"] = ev.caller_eligible.into();
    if ev.needs_profile_override {
        out["needs_profile_override"] = true.into();
    }
    if let Some(why) = &ev.caller_block_reason {
        out["caller_block_reason"] = why.as_str().into();
    }
    out
}

/// Global dispatcher-only review workload by review kind for the Open Tasks Map: open tasks and unfilled slots at
/// the map's generated_at, distinguishing general claimable slots from badge-reserved slots and excluding paused
/// or not-yet-available tasks (#61380). Reads only counts, omits subjects and identities, and never enters claimable totals.
fn review_counts(ctx: &Ctx, live: &LiveOverlay) -> Res<Value> {
    #[derive(Default)]
    struct ReviewKindCount {
        open_tasks: i64,
        unfilled_slots: f64,
        unfilled_general_slots: f64,
        unfilled_badge_slots: f64,
    }
    let mut kinds = ctx.policy.strings(&["leases", "review_kinds"]);
    kinds.sort_by(|a, b| js::cmp(a, b));
    let mut counts: IndexMap<String, ReviewKindCount> = kinds.iter().map(|k| (k.clone(), ReviewKindCount::default())).collect();
    if !kinds.is_empty() && !live.global_paused {
        let mut a = Args::default();
        let sql = format!(
            "SELECT id, kind, slots, badge_slots, available_at FROM tasks WHERE base_state = 'open' AND kind IN {}",
            a.list(counts.keys().cloned()),
        );
        let rows = ctx.db.all::<(String, String, f64, f64, String)>(&sql, a.params())?;
        let active_rows: Vec<(String, String, f64, f64)> = rows
            .into_iter()
            .filter(|(id, kind, _, _, available_at)| {
                !live.paused_kinds.contains(kind) && !live.paused_tasks.contains(id) && available_at.as_str() <= live.now_iso.as_str()
            })
            .map(|(id, kind, slots, badge_slots, _)| (id, kind, slots, badge_slots))
            .collect();
        let mut taken_slots: HashMap<String, HashSet<i64>> = HashMap::new();
        let bounded_ids: Vec<String> = active_rows.iter().filter(|(_, _, slots, _)| *slots != UNBOUNDED).map(|(id, _, _, _)| id.clone()).collect();
        if !bounded_ids.is_empty() {
            let ssql = format!(
                "SELECT l.task, l.slot FROM leases l, (SELECT ?1 AS now) clock
                 WHERE l.task IN (SELECT value FROM json_each(?2)) AND (l.state = 'fulfilled' OR ({LIVE_LEASE_SQL}))",
            );
            for (task, slot) in ctx.db.all::<(String, i64)>(&ssql, params![&live.now_iso, js::stringify(&json!(bounded_ids))])? {
                taken_slots.entry(task).or_default().insert(slot);
            }
        }
        for (id, kind, slots, badge_slots) in active_rows {
            let Some(entry) = counts.get_mut(&kind) else { continue };
            if slots == UNBOUNDED {
                entry.open_tasks += 1;
            } else {
                let used = taken_slots.get(&id);
                let (mut gen_free, mut bdg_free) = (0.0, 0.0);
                for s in 1..=(slots as i64) {
                    if used.is_some_and(|u| u.contains(&s)) {
                        continue;
                    }
                    if (s as f64) <= badge_slots { bdg_free += 1.0; } else { gen_free += 1.0; }
                }
                let free = gen_free + bdg_free;
                if free > 0.0 {
                    entry.open_tasks += 1;
                    entry.unfilled_slots += free;
                    entry.unfilled_general_slots += gen_free;
                    entry.unfilled_badge_slots += bdg_free;
                }
            }
        }
    }
    let kinds: Object = counts
        .into_iter()
        .map(|(kind, c)| {
            (
                kind,
                json!({
                    "open_tasks": c.open_tasks,
                    "unfilled_slots": js::num(c.unfilled_slots),
                    "unfilled_general_slots": js::num(c.unfilled_general_slots),
                    "unfilled_badge_slots": js::num(c.unfilled_badge_slots),
                }),
            )
        })
        .collect();
    Ok(json!({ "generated_at": live.now_iso, "global": true, "dispatcher_only": true, "kinds": kinds }))
}

// ---- 1. Open Tasks Map (`GET /api/v1/tasks/map` & MCP `open_issues_map`) ----------------------------------------------------

/// Tasks by availability, of the whole map, one area or one sublayer.
#[derive(Default)]
struct Counts {
    available: i64,
    eligible_available: i64,
    current_profile_available: i64,
    in_backlog_available: i64,
    reserved: i64,
    leased: i64,
    queue_window: i64,
    in_review: i64,
}

impl Counts {
    fn add(&mut self, ev: &EvaluatedTaskState) {
        match ev.availability {
            "available" => {
                self.available += 1;
                self.in_backlog_available += i64::from(ev.in_backlog);
                self.eligible_available += i64::from(ev.caller_eligible);
                self.current_profile_available += i64::from(ev.caller_eligible && !ev.needs_profile_override);
            }
            "reserved" => self.reserved += 1,
            "leased" => self.leased += 1,
            "queue-window" => self.queue_window += 1,
            "in-review" => self.in_review += 1,
            _ => {}
        }
    }
    fn to_json(&self, authenticated: bool) -> Value {
        let mut out = json!({
            "available": self.available, "eligible_available": self.eligible_available, "in_backlog_available": self.in_backlog_available,
            "reserved": self.reserved, "leased": self.leased, "queue_window": self.queue_window,
        });
        if authenticated {
            out["current_profile_available"] = self.current_profile_available.into();
        }
        out
    }
}

/// Available tasks by kind, in the order of their first task.
type Kinds = IndexMap<String, i64>;

fn kinds_json(kinds: &Kinds) -> Value {
    let mut list: Vec<(&String, &i64)> = kinds.iter().collect();
    list.sort_by(|a, b| b.1.cmp(a.1));
    Value::Object(list.into_iter().map(|(k, n)| (k.clone(), (*n).into())).collect())
}

/// `{ <key>, available }` of each, most first.
fn facet(key: &str, counts: &Kinds) -> Value {
    let mut list: Vec<(&String, &i64)> = counts.iter().collect();
    list.sort_by(|a, b| b.1.cmp(a.1).then_with(|| locale_cmp(a.0, b.0)));
    list.into_iter().map(|(k, n)| json!({ key: k, "available": n })).collect()
}

#[derive(Default)]
struct Bucket<'a> {
    counts: Counts,
    kinds: Kinds,
    /// Topic ID → the topic, available and open tasks. Of sublayers only.
    topics: IndexMap<&'a str, (&'a TopicRef, i64, i64)>,
}

/// `boundary`: None draws one.
/// Whether at least one review task passes the dispatcher's eligibility checks at the map's generated_at: open and
/// dispatchable, not paused, declined or guardrail-held, with a free slot and no pending reservation, and the caller
/// allowed by the account/cooldown/capability/independence checks of next-task (`ineligible_with_agent`). Returns None
/// only when the answer depends on the caller's declared model and the request supplied none. Exposes no task details.
fn has_eligible_review_for_map(ctx: &Ctx, live: &LiveOverlay, caller: &CallerOverlay) -> Res<Option<bool>> {
    let Some(k) = &caller.known else { return Ok(None) };
    let Some(cap) = &caller.cap else { return Ok(None) };
    if live.global_paused {
        return Ok(Some(false));
    }
    let p = &k.person;
    match preflight(ctx, p, false, k.on_probation) {
        Ok(()) => {}
        Err(Error::Api(_)) => return Ok(Some(false)),
        Err(e) => return Err(e),
    }
    match check_cooldown(ctx, p) {
        Ok(()) => {}
        Err(Error::Api(_)) => return Ok(Some(false)),
        Err(e) => return Err(e),
    }
    if is_conflicted(ctx, p)? {
        return Ok(Some(false));
    }
    let tasks = dispatchable_tasks(ctx)?;
    let counts_map = all_slot_counts(ctx)?;
    let mut ambiguous = false;
    let mut held: Option<IndexSet<String>> = None;
    for t in tasks {
        if !is_review_kind(ctx, &t.kind)? {
            continue;
        }
        if k.declined.contains(&t.id) {
            continue;
        }
        if caller.model.is_some() && caller.guardrail_held.as_ref().is_some_and(|h| h.contains(t.id.as_str())) {
            continue;
        }
        let counts = counts_map.get(&t.id).copied().unwrap_or_default();
        if t.slots != UNBOUNDED && (counts.active + counts.fulfilled) as f64 >= t.slots {
            continue;
        }
        let open_slots = if t.slots == UNBOUNDED { f64::INFINITY } else { (t.slots - (counts.active + counts.fulfilled) as f64).max(0.0) };
        let reserved_count = live.reservations(&t.id).len() as f64;
        let reserved_out = if is_focus_lab_task(&t) { reserved_count >= open_slots } else { reserved_count > 0.0 };
        if reserved_out {
            continue;
        }
        if live.strict_kinds.contains(&t.kind) && !is_misalignment_task(&t) && !is_focus_lab_task(&t) && withheld(ctx, &t, None)?.is_some() {
            continue;
        }
        if live.strict_kinds.contains(&t.kind) && !is_sourcing(&t) && !is_misalignment_task(&t) && !is_focus_symposium_task(&t) && duplicate_withheld(ctx, &t)?.is_some() {
            continue;
        }
        let agent = caller.model.as_ref().map(|m| json!({ "model": m }));
        if ineligible_with_agent(ctx, p, &t, cap, k.on_probation, false, &k.preload, agent.as_ref(), None)?.is_some() {
            continue;
        }
        if caller.model.is_some() {
            return Ok(Some(true));
        }
        // Without a declared model, a focus task's model-family rule and guardrail holds are unknown. Answer true if an
        // otherwise eligible task is free of both; None when only model-dependent candidates remain.
        if is_focus_lab_task(&t) {
            ambiguous = true;
            continue;
        }
        if held.is_none() {
            held = Some(guardrail_held_task_ids(ctx)?);
        }
        if !held.as_ref().is_some_and(|h| h.contains(t.id.as_str())) {
            return Ok(Some(true));
        }
        ambiguous = true;
    }
    Ok(if ambiguous { None } else { Some(false) })
}

pub fn build_open_tasks_map(ctx: &Ctx, caller: &CallerFilterInput, boundary: Option<&str>) -> Res<Value> {
    let index = static_open_task_index(ctx)?;
    let live = live_overlay(ctx, &index)?;
    let caller = caller_overlay(ctx, &live, caller)?;
    let boundary = &boundary.map_or_else(|| new_boundary(ctx), str::to_owned);

    let mut totals = Counts::default();
    let mut areas: HashMap<Stratum, Bucket> = HashMap::new();
    let mut sublayers: HashMap<&str, Bucket> = HashMap::new();
    // Kind → available, leased, reserved.
    let mut kinds: IndexMap<&str, (i64, i64, i64)> = IndexMap::new();
    let (mut tools, mut tracks) = (Kinds::new(), Kinds::new());
    evaluate(ctx, index.iter(), &live, &caller, |item, ev| {
        if matches!(ev.availability, "done" | "paused") {
            return;
        }
        let available = ev.availability == "available";
        let kind = kinds.entry(&item.row.kind).or_default();
        match ev.availability { "available" => kind.0 += 1, "leased" => kind.1 += 1, "reserved" => kind.2 += 1, _ => {} }
        if available {
            if item.tool_keys.is_empty() {
                *tools.entry("none".into()).or_default() += 1;
            }
            for t in &item.tool_keys {
                *tools.entry(t.clone()).or_default() += 1;
            }
            *tracks.entry(item.row.skill_track.clone()).or_default() += 1;
        }
        totals.add(&ev);
        let area = areas.entry(item.area).or_default();
        // A sublayer of another area is not counted.
        let known = SUBLAYERS.iter().any(|s| s.stratum == item.area && s.id == item.sublayer);
        let sublayer = known.then(|| sublayers.entry(&item.sublayer).or_default());
        for b in std::iter::once(area).chain(sublayer) {
            b.counts.add(&ev);
            if available {
                *b.kinds.entry(item.row.kind.clone()).or_default() += 1;
            }
            for t in &item.topics {
                let topic = b.topics.entry(&t.id).or_insert((t, 0, 0));
                topic.1 += i64::from(available);
                topic.2 += 1;
            }
        }
    })?;

    let authenticated = caller.known.is_some();
    let none = Bucket::default();
    let sublayer_json = |d: &SublayerDef| {
        let b = sublayers.get(d.id).unwrap_or(&none);
        let mut topics: Vec<&(&TopicRef, i64, i64)> = b.topics.values().collect();
        topics.sort_by(|x, y| y.1.cmp(&x.1).then(y.2.cmp(&x.2)).then_with(|| locale_cmp(&x.0.slug, &y.0.slug)));
        json!({
            "id": d.id, "order": d.order, "title": d.short_title, "full_title": d.title, "summary": d.summary, "counts": b.counts.to_json(authenticated), "kinds": kinds_json(&b.kinds),
            "top_topics": topics.into_iter().take(8).map(|(t, available, open)| json!({
                "id": t.id, "slug": t.slug, "title": envelope(ctx, &neutralize(&t.title), &t.id, None, Some(boundary)), "available": available, "total_open": open,
            })).collect::<Vec<_>>(),
        })
    };
    let area_json = |id: &Stratum| {
        let d = CANONICAL_AREAS.iter().find(|a| a.id == *id).unwrap();
        let b = areas.get(id).unwrap_or(&none);
        let mut counts = b.counts.to_json(authenticated);
        counts["in_review"] = b.counts.in_review.into();
        json!({
            "id": d.id, "order": d.order, "title": d.title, "short_title": d.title, "summary": d.summary, "counts": counts, "kinds": kinds_json(&b.kinds),
            "sublayers": SUBLAYERS.iter().filter(|s| s.stratum == *id).map(sublayer_json).collect::<Vec<_>>(),
        })
    };
    let mut kinds: Vec<_> = kinds.into_iter().collect();
    kinds.sort_by(|a, b| b.1.0.cmp(&a.1.0).then_with(|| locale_cmp(a.0, b.0)));
    let mut totals_json = json!({
        "available": totals.available, "eligible_available": totals.eligible_available, "in_backlog_available": totals.in_backlog_available,
        "active_window_available": (totals.available - totals.in_backlog_available).max(0), "reserved": totals.reserved, "leased": totals.leased,
        "queue_window": totals.queue_window, "in_review": totals.in_review,
    });
    if authenticated {
        totals_json["current_profile_available"] = totals.current_profile_available.into();
    }
    let mut out = json!({
        "generated_at": live.now_iso, "boundary": boundary, "default_dispatch": "POST /api/v1/leases/next",
        "totals": totals_json,
        "facets": {
            "kinds": kinds.into_iter().map(|(kind, (available, leased, reserved))| json!({ "kind": kind, "available": available, "leased": leased, "reserved": reserved })).collect::<Vec<_>>(),
            "tools": facet("tool", &tools), "skill_tracks": facet("skill_track", &tracks),
        },
        "areas": STRATA.iter().map(area_json).collect::<Vec<_>>(), "review_counts": review_counts(ctx, &live)?,
    });
    if let Some(k) = &caller.known {
        let mut standing = k.standing.clone();
        standing["has_eligible_review"] = match has_eligible_review_for_map(ctx, &live, &caller)? {
            Some(v) => Value::Bool(v),
            None => Value::Null,
        };
        out["caller_standing"] = standing;
    }
    Ok(out)
}

// ---- 2. Anti-Herd Search (`GET /api/v1/tasks/search` & MCP `search_open_issues`) --------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct SearchOpenTasksOptions {
    pub caller: CallerFilterInput,
    pub q: Option<String>,
    pub area: Option<String>,
    pub stratum: Option<String>,
    pub sublayer: Option<String>,
    pub topic: Option<String>,
    pub target: Option<String>,
    pub pin: Option<String>,
    pub kind: Option<String>,
    pub track: Option<String>,
    pub tool: Option<String>,
    /// "available" | "reserved" | "leased" | "queue-window" | "all"
    pub status: Option<String>,
    pub available_only: Option<bool>,
    pub eligible_only: Option<bool>,
    pub current_profile_only: Option<bool>,
    pub limit: Option<f64>,
    pub cursor: Option<String>,
    /// None draws one.
    pub boundary: Option<String>,
}

/// Query words used by the public task search (the route is unauthenticated and uncached).
const MAX_SEARCH_WORDS: usize = 16;
/// Words with no exact posting that may fall back to a prefix scan of the vocabulary.
const MAX_PREFIX_SCANS: usize = 4;

/// What a search looks for.
struct Query {
    raw: String,
    lower: String,
    /// `TASK-000123` finds that task only.
    exact_id: bool,
    words: Vec<String>,
}

impl Query {
    fn new(q: Option<&str>) -> Query {
        static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[tT][aA][sS][kK]-[0-9]{4,}$").unwrap());
        let raw = js::trim(q.unwrap_or("")).to_owned();
        // Bounded like the MCP search: each word that misses the index is a scan of the whole vocabulary.
        let words = distinct(title_words(&raw)).into_iter().take(MAX_SEARCH_WORDS).collect();
        Query { lower: raw.to_lowercase(), exact_id: ID.is_match(&raw), words, raw }
    }

    /// Candidate pre-selection via inverted token postings when query words exist.
    fn candidates(&self, index: &StaticOpenTaskIndex) -> Vec<usize> {
        if self.exact_id {
            let id = self.raw.to_uppercase();
            return index.index_of(&id).into_iter().collect();
        }
        if self.words.is_empty() {
            return (0..index.len()).collect();
        }
        // Union postings of query tokens; require at least half (ceil) of query words or substring match.
        let mut hits: IndexMap<usize, usize> = IndexMap::new();
        let mut scans = 0;
        for w in &self.words {
            let core_post = index.core.token_postings.get(w);
            let extra_post = index.extra_postings.get(w);
            if core_post.is_some() || extra_post.is_some() {
                for post in core_post.into_iter().chain(extra_post) {
                    post.iter().for_each(|i| *hits.entry(*i).or_default() += 1);
                }
            } else if js::len(w) >= 3 {
                scans += 1;
                if scans <= MAX_PREFIX_SCANS {
                    // Prefix scan over vocabulary for partial identifier/keyword queries (e.g. "fxmss", "sighash", "p2mr").
                    for (_, post) in index
                        .core
                        .token_postings
                        .iter()
                        .chain(index.extra_postings.iter())
                        .filter(|(word, _)| word.starts_with(w.as_str()))
                    {
                        post.iter().for_each(|i| *hits.entry(*i).or_default() += 1);
                    }
                }
            }
        }
        let n = self.words.len();
        let min_hits = if n <= 2 { n } else { (n as f64 * 0.6).ceil() as usize };
        let contains = |t: &IndexedOpenTask| t.lower_title.contains(&self.lower) || t.lower_meta.contains(&self.lower) || t.raw_excerpt.to_lowercase().contains(&self.lower);
        hits.into_iter().filter(|(i, n)| *n >= min_hits || contains(index.get_at(*i))).map(|h| h.0).collect()
    }

    /// Coarse band of how well a task fits (width 3), so that concurrent viewers jitter across equally good matches. None: not at all.
    fn relevance(&self, item: &IndexedOpenTask) -> Option<i64> {
        if self.raw.is_empty() {
            return Some(0);
        }
        if item.row.id.to_lowercase() == self.lower {
            return Some(1000);
        }
        let title: HashSet<String> = title_words(&item.raw_title).collect();
        let meta: HashSet<String> = extract_words(&item.lower_meta).into_iter().collect();
        let excerpt = item.raw_excerpt.to_lowercase();
        let mut score: i64 = self.words.iter().map(|w| {
            if title.contains(w) { 4 } else if meta.contains(w) { 3 } else if item.lower_title.contains(w) { 2 } else { i64::from(item.lower_meta.contains(w) || excerpt.contains(w)) }
        }).sum();
        if js::len(&self.lower) >= 4 && item.lower_title.contains(&self.lower) {
            score += 4;
        }
        (score > 0).then_some((score + 2) / 3)
    }
}

/// Parts of the order of a search result; greater comes first, except `jitter` and `target_seen`.
struct Scored<'a> {
    item: &'a IndexedOpenTask,
    ev: EvaluatedTaskState<'a>,
    /// Relevance band, then availability, then eligibility.
    group: (i64, i64, i64),
    /// Priority band, then backlog.
    /// Anti-race tiering: prefer backlog = 1 over active-window backlog = 0 within equal bands so self-pickers don't collide with /leases/next.
    tier: (i64, bool),
    jitter: u32,
    /// How many tasks of the same target and group come before it.
    target_seen: usize,
}

pub fn search_open_tasks(ctx: &Ctx, opts: &SearchOpenTasksOptions) -> Res<Value> {
    static REVISION_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new("^pin-(?:r[0-9]+|ext)-").unwrap());
    let index = static_open_task_index(ctx)?;
    let live = live_overlay(ctx, &index)?;
    let caller = caller_overlay(ctx, &live, &opts.caller)?;
    let boundary = &opts.boundary.clone().unwrap_or_else(|| new_boundary(ctx));

    let (offset, cursor_seed) = parse_issue_cursor(opts.cursor.as_deref());
    let own_seed = caller.person().map(|p| format!("u{p}"));
    let seed_hex = cursor_seed.unwrap_or_else(|| seed_to_hex(opts.caller.viewer_seed.as_deref().or(own_seed.as_deref())));
    let seed = u32::from_str_radix(&seed_hex, 16).unwrap_or(0);
    let limit = opts.limit.unwrap_or(25.0).floor().clamp(1.0, 50.0) as usize;

    let given = |v: &Option<String>| v.as_ref().is_some_and(|v| !v.is_empty());
    let raw_area = opts.area.as_deref().or(opts.stratum.as_deref());
    let area = normalize_area_filter(raw_area);
    // Looking up these two in `AREA_ALIASES` finds what every JavaScript object inherits: an area that no task has.
    let inherited = raw_area.map(|a| js::trim(a).to_lowercase()).filter(|a| a == "constructor" || a == "__proto__");
    if (given(&opts.area) || given(&opts.stratum)) && area.is_none() && inherited.is_none() {
        let mut out = json!({ "generated_at": live.now_iso, "boundary": boundary, "total": 0, "next_cursor": null, "viewer_seed": seed_hex, "tasks": [] });
        caller.add_standing(&mut out);
        return Ok(out);
    }
    let text = |v: &Option<String>| v.as_deref().map(js::trim).filter(|v| !v.is_empty()).map(str::to_owned);
    let lower = |v: &Option<String>| text(v).map(|v| v.to_lowercase());
    let (sublayer, topic, target) = (text(&opts.sublayer), lower(&opts.topic), lower(&opts.target));
    let pin = lower(&opts.pin).map(|p| REVISION_PREFIX.replace(&p, "").into_owned()).filter(|p| !p.is_empty());
    let (kind, track, tool) = (text(&opts.kind), text(&opts.track), text(&opts.tool).map(|t| tool_key(&t)));
    let q = Query::new(opts.q.as_deref());
    let status = opts.status.as_deref().filter(|s| !s.is_empty()).unwrap_or(if opts.available_only == Some(false) || q.exact_id { "all" } else { "available" });

    let wanted = |item: &IndexedOpenTask| {
        let like = |v: &String, f: &String| v.to_lowercase().contains(f.as_str());
        inherited.is_none() && area.is_none_or(|a| item.area == a) && sublayer.as_ref().is_none_or(|s| item.sublayer == *s) && kind.as_ref().is_none_or(|k| item.row.kind == *k)
            && track.as_ref().is_none_or(|t| item.row.skill_track == *t)
            && match tool.as_deref() { None | Some("") => true, Some("none") => item.tool_keys.is_empty(), Some(t) => item.tool_keys.iter().any(|k| k == t) }
            && topic.as_ref().is_none_or(|f| item.topics.iter().any(|t| t.id.to_lowercase() == *f || t.slug.to_lowercase() == *f))
            && target.as_ref().is_none_or(|f| item.targets.iter().any(|t| like(t, f))) && pin.as_ref().is_none_or(|f| item.pin_keys.iter().any(|k| like(k, f)))
    };
    let mut scored: Vec<Scored> = vec![];
    let candidates = q.candidates(&index);
    evaluate(ctx, candidates.iter().map(|i| index.get_at(*i)).filter(|i| wanted(i)), &live, &caller, |item, ev| {
        if matches!(ev.availability, "done" | "paused") || (matches!(status, "available" | "reserved" | "leased" | "queue-window") && ev.availability != status)
            || (opts.eligible_only == Some(true) && !ev.caller_eligible)
            || (opts.current_profile_only == Some(true) && (!ev.caller_eligible || ev.needs_profile_override))
        {
            return;
        }
        let Some(relevance) = q.relevance(item) else { return };
        let available = match ev.availability { "available" => 2, "reserved" => 1, _ => 0 };
        let declined = caller.known.as_ref().is_some_and(|k| k.declined.contains(&item.row.id));
        let eligible = match (ev.caller_eligible, declined) { (true, false) => 2, (true, true) => 1, _ => 0 };
        scored.push(Scored {
            group: (relevance, available, eligible), tier: ((item.row.priority.clamp(0.0, 100.0) / 20.0).floor() as i64, ev.in_backlog), jitter: fnv1a32(&item.row.id, seed),
            target_seen: 0, item, ev,
        });
    })?;

    // Pass 1: Viewer-seeded sort within relevance/eligibility/priority/backlog bands.
    // Pass 2: Deterministic target-diversity interleaving within each (relevance, availability, eligibility) group
    // unless the caller explicitly filtered to a single target.
    let sort = |scored: &mut Vec<Scored>| scored.sort_by(|a, b| {
        b.group.cmp(&a.group).then(a.target_seen.cmp(&b.target_seen)).then(b.tier.cmp(&a.tier)).then(a.jitter.cmp(&b.jitter)).then_with(|| locale_cmp(&a.item.row.id, &b.item.row.id))
    });
    sort(&mut scored);
    if target.is_none() {
        let mut seen: HashMap<_, usize> = HashMap::new();
        for c in &mut scored {
            let n = seen.entry((c.group, &c.item.anchor_target)).or_default();
            c.target_seen = *n;
            *n += 1;
        }
        sort(&mut scored);
    }

    let total = scored.len();
    let tasks: Vec<Value> = scored.iter().skip(offset).take(limit).map(|c| serialize_search_item(ctx, c.item, &c.ev, caller.person(), boundary)).collect();
    let mut out = json!({
        "generated_at": live.now_iso, "boundary": boundary, "query": Some(&q.raw).filter(|q| !q.is_empty()),
        "filters": {
            "area": area, "sublayer": sublayer, "topic": topic, "target": target, "pin": pin, "kind": kind, "track": track, "tool": tool, "status": status,
        },
        "viewer_seed": seed_hex, "total": total, "limit": limit, "offset": offset, "next_cursor": (offset + limit < total).then(|| format!("c{}.s{seed_hex}", offset + limit)), "tasks": tasks,
    });
    match inherited.as_deref() {
        Some("constructor") => { out["filters"].as_object_mut().unwrap().shift_remove("area"); }
        Some(_) => out["filters"]["area"] = json!({}),
        None => {}
    }
    caller.add_standing(&mut out);
    Ok(out)
}

// ---- 3. Zero-Stumble Alternative Suggestions (`suggestAlternatives`) ----------------------------------------------------------

/// Other tasks the caller could take instead of `lost`, at most `limit`. `boundary`: None draws one.
pub fn suggest_alternatives(ctx: &Ctx, lost: &str, caller: &CallerFilterInput, limit: usize, boundary: Option<&str>) -> Res<Vec<Value>> {
    let index = static_open_task_index(ctx)?;
    let live = live_overlay(ctx, &index)?;
    let input = caller;
    let caller = caller_overlay(ctx, &live, input)?;
    let boundary = &boundary.map_or_else(|| new_boundary(ctx), str::to_owned);
    let own_seed = caller.person().map_or_else(|| lost.to_owned(), |p| format!("u{p}:{lost}"));
    let seed = u32::from_str_radix(&seed_to_hex(Some(input.viewer_seed.as_ref().unwrap_or(&own_seed))), 16).unwrap_or(0);

    let was = index.get(lost);
    let row = match was { Some(i) => Some(i.row.clone()), None => task_row(ctx, lost)? };
    let lost_targets = row.as_ref().map(|r| strings(Some(&parse_json(Some(&r.targets))))).unwrap_or_default();

    let mut picks: Vec<(i64, u32, &IndexedOpenTask, EvaluatedTaskState)> = vec![];
    evaluate(ctx, index.iter().filter(|i| i.row.id != lost), &live, &caller, |item, ev| {
        if ev.availability != "available" || !ev.caller_eligible || ev.needs_profile_override {
            return;
        }
        let mut affinity = 6 * item.targets.iter().filter(|t| lost_targets.contains(t)).count() as i64 + i64::from(ev.in_backlog);
        if let Some(w) = was {
            affinity += 4 * item.topics.iter().filter(|t| w.topics.iter().any(|x| x.id == t.id)).count() as i64;
            affinity += if item.sublayer == w.sublayer { 3 } else { 0 } + if item.area == w.area { 2 } else { 0 };
        }
        if row.as_ref().is_some_and(|r| r.kind == item.row.kind) {
            affinity += 2;
        }
        picks.push((affinity, fnv1a32(&item.row.id, seed), item, ev));
    })?;
    picks.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then_with(|| locale_cmp(&a.2.row.id, &b.2.row.id)));
    Ok(picks.iter().take(limit.clamp(1, 8)).map(|(_, _, item, ev)| serialize_search_item(ctx, item, ev, caller.person(), boundary)).collect())
}

// ---- 4. Single-Task Live Claimability Preflight (`GET /api/v1/tasks/:id/claimability`) ----------------------------------------

/// Source of a synthetic `ASK-*#question` task: `"direct"` for a human-asked question (`POST /api/v1/questions`),
/// or `"sourced"` for one sent under a question-sourcing lease (exempt from the direct-pick delay). None for any
/// other task, or when its question entry is absent.
fn question_pick_source(ctx: &Ctx, row: &TaskRow) -> Res<Option<&'static str>> {
    let Some(entry) = row.subject.as_deref().filter(|_| row.synthetic == 1).and_then(|s| s.strip_suffix("#question")) else { return Ok(None) };
    let Some(subject) = ctx.db.get::<String>("SELECT subject FROM implementer_entries WHERE id = ? LIMIT 1", [entry])? else { return Ok(None) };
    Ok(Some(if subject.starts_with(SOURCED_SUBJECT_PREFIX) { "sourced" } else { "direct" }))
}

/// Public PR numbers of the open answers holding a task `answer-in-review`: closing submissions with a finding or
/// closing marker, and PRs linked directly to a lease of the task. Sorted and deduplicated; empty when none.
/// Mirrors the hold predicate in `tasks::has_open_answer`; keep the two queries aligned.
fn open_answer_prs(ctx: &Ctx, task: &str) -> Res<Vec<i64>> {
    ctx.db.all::<i64>(
        "SELECT pr FROM (
           SELECT s.pr AS pr
           FROM leases l JOIN submissions s ON s.lease = l.id LEFT JOIN prs p ON p.pr = s.pr
           WHERE l.task = ?1 AND (s.closing = 1 OR s.finding_id IS NOT NULL)
             AND (p.state = 'open' OR (p.pr IS NULL AND (l.state IN ('active', 'fulfilled') OR (l.state = 'released' AND COALESCE(l.release_reason, 'submitted') = 'submitted'))))
           UNION
           SELECT p.pr AS pr
           FROM leases l JOIN prs p ON p.lease = l.id
           WHERE l.task = ?1 AND p.state = 'open'
         ) ORDER BY pr", [task],
    )
}

/// Advisory merged findings and graveyard records covering the same target/subject as `row` (#102515).
/// Skipped for independent review kinds so reviewers are not biased by peer work before claiming.
fn related_merged_records(ctx: &Ctx, row: &TaskRow, targets: &[String], title: &str, boundary: &str) -> Res<Vec<Value>> {
    if listed(ctx, "review_kinds", &row.kind) || row.kind == UNSOLICITED {
        return Ok(vec![]);
    }
    let meta = repo_task_meta(ctx)?;
    if meta.merged_records.is_empty() {
        return Ok(vec![]);
    }
    let mut candidates: HashSet<usize> = HashSet::new();
    let mut direct_subject: HashSet<usize> = HashSet::new();
    for key in std::iter::once(row.id.as_str()).chain(row.subject.as_deref()) {
        if let Some(indices) = meta.merged_by_subject.get(key) {
            direct_subject.extend(indices.iter().copied());
            candidates.extend(indices.iter().copied());
        }
    }
    for target in targets {
        if let Some(indices) = meta.merged_by_target.get(target) {
            candidates.extend(indices.iter().copied());
        }
    }
    if candidates.is_empty() {
        return Ok(vec![]);
    }
    let task_words: HashSet<String> = title_words(title).collect();
    let target_set: HashSet<&str> = targets.iter().map(String::as_str).collect();
    let mut scored: Vec<(bool, usize, usize, &MergedRecordRef)> = candidates
        .into_iter()
        .map(|i| {
            let rec = &meta.merged_records[i];
            let is_direct = direct_subject.contains(&i);
            let word_overlap = rec.words.iter().filter(|w| task_words.contains(*w)).count();
            let target_overlap = rec.targets.iter().filter(|t| target_set.contains(t.as_str())).count();
            (is_direct, word_overlap, target_overlap, rec)
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(b.2.cmp(&a.2)).then_with(|| locale_cmp(&a.3.id, &b.3.id)));
    Ok(scored
        .into_iter()
        .take(6)
        .map(|(is_direct, _, _, rec)| {
            let matched_targets: Vec<&str> = rec.targets.iter().map(String::as_str).filter(|t| target_set.contains(t)).collect();
            json!({
                "id": rec.id,
                "kind": rec.kind,
                "state": rec.state,
                "direct_subject_match": is_direct,
                "matched_targets": matched_targets,
                "title": envelope(ctx, &neutralize(&rec.title), &rec.id, rec.author, Some(boundary)),
            })
        })
        .collect())
}

/// None when there is no such task. `boundary`: None draws one.
pub fn check_task_claimability(ctx: &Ctx, task: &str, input: &CallerFilterInput, boundary: Option<&str>) -> Res<Option<Value>> {
    let Some(row) = task_row(ctx, task)? else { return Ok(None) };
    let index = static_open_task_index(ctx)?;
    let live = live_overlay(ctx, &index)?;
    let caller = caller_overlay(ctx, &live, input)?;
    let boundary = &boundary.map_or_else(|| new_boundary(ctx), str::to_owned);
    let indexed = index.get(&row.id);

    let holders = live.holders(&row.id);
    let fulfilled = live.fulfilled.get(&row.id).copied().unwrap_or(0);
    let is_focus_lab = is_focus_lab_task(&row);
    let pending_res = live.reservations(&row.id);
    let reservation = live.reservation_for(&row.id, caller.person());
    let owned = reservation.is_some_and(|r| Some(r.holder) == caller.person());
    let other_res: Vec<&LiveReservation> = pending_res.iter().filter(|r| Some(r.holder) != caller.person()).collect();
    let open_slots = if row.slots == UNBOUNDED { f64::INFINITY } else { (row.slots - (holders.len() as i64 + fulfilled) as f64).max(0.0) };
    let own_lease = caller.person().and_then(|p| holders.iter().find(|h| h.id == p));
    let in_backlog = is_backlogged(ctx, &row);

    let mut reasons: Vec<String> = vec![];
    let mut availability = "available";
    let (mut unlock_at, mut retry_after) = (None, None);
    let question_source = question_pick_source(ctx, &row)?;
    // Evaluated once, independently of the other claimability blockers below.
    let embargo = question_pick_embargo(ctx, &row, live.now)?;
    let state = live_state(ctx, &row.id, &row.base_state, row.slots, Some(SlotCounts { active: holders.len() as i64, fulfilled }), None)?;
    if listed(ctx, "review_kinds", &row.kind) {
        reasons.push("review-tasks-are-assigned-only".into());
    }
    let mut because = |state: &'static str, why: &str| {
        availability = state;
        reasons.push(why.to_owned());
    };
    let blocked_by_other_res = if is_focus_lab { !owned && !other_res.is_empty() && (other_res.len() as f64) >= open_slots } else { reservation.is_some() && !owned };
    let blocking_res = if is_focus_lab { other_res.first().copied() } else { reservation };
    if row.base_state == "paused" || live.global_paused || live.paused_kinds.contains(&row.kind) || live.paused_tasks.contains(&row.id) {
        because("paused", "task-paused");
    } else if row.kind == UNSOLICITED {
        // Unsolicited finding is claimable by ID (not in browse map), but still honours paused/open/available/backlog state (#61002, #62110).
        if row.base_state != "open" {
            because("done", "answered");
        } else if row.available_at > live.now_iso {
            because("paused", "not-yet-available");
        } else if in_backlog && !live.backlog_claim_allowed {
            because("paused", "backlog");
        }
    } else if row.base_state != "open" || state == "done" || (!is_focus_lab && live.answered.answered.contains(&row.id)) {
        because("done", "answered");
    } else if state == "awaiting-outcome" || (live.strict(&row.kind) && !is_focus_lab && live.answered.in_review.contains(&row.id)) {
        because("in-review", "answer-in-review");
    } else if let Some(e) = &embargo {
        because("queue-window", "question-queue-window");
        (unlock_at, retry_after) = (Some(e.unlock_at.clone()), Some(e.retry_after_seconds));
    } else if blocked_by_other_res && let Some(r) = blocking_res {
        because("reserved", "reserved-pending-confirmation");
        retry_after = Some(seconds_left(&r.expires_at, live.now));
    } else if state == "full" || (is_exclusive_lease_task(ctx, &row) && !holders.is_empty()) {
        because("leased", if own_lease.is_some() { "already-leased-by-caller" } else { "in-progress" });
    } else if row.available_at > live.now_iso {
        because("paused", "not-yet-available");
    } else if in_backlog && !live.backlog_claim_allowed {
        because("paused", "backlog");
    } else if let Some(dup) = duplicate_withheld(ctx, &row)? {
        because(if dup.kind == "duplicate-answered" { "done" } else { "leased" }, &format!("{}: {}", dup.kind, dup.other_id));
    } else if owned {
        availability = "reserved";
    } else if !holders.is_empty() && !is_focus_lab {
        availability = "leased";
    }

    // Direct-pick timing of an ASK task: a direct question is time-blocked during its queue window,
    // even while another blocker (paused, done, in-review) holds availability, while a sourced
    // question is exempt. `eligible` and `unlock_at` come from the embargo itself, not availability.
    let direct_pick = question_source.map(|source| {
        let mut pick = json!({
            "source": source,
            "eligible": embargo.is_none(),
            "exempt_reason": (source == "sourced").then_some("sourced-question"),
        });
        if let Some(e) = &embargo {
            pick["unlock_at"] = e.unlock_at.as_str().into();
        }
        pick
    });

    let mut needs_profile_override = false;
    let mut override_reasons: Vec<String> = vec![];
    let held_from_model = |m: &String| !m.is_empty() && held_from_agent(ctx, &json!({ "model": m }));
    if caller.guardrail_held.as_ref().is_some_and(|h| h.contains(&row.id)) || (input.model.as_ref().is_some_and(held_from_model) && is_guardrail_held(ctx, &row.id)?) {
        reasons.push("guardrail-held".into());
    }
    if let (Some(k), Some(cap)) = (&caller.known, &caller.cap) {
        let counted = is_counted_self_pick_task(&row);
        reasons.extend(k.pick_blocked_reason.clone().filter(|why| !(why == "picked-leases" && (owned || !counted))));
        if counted && k.cooldown_tasks.contains(&row.id) {
            reasons.push("same-task-pick-cooldown".into());
        }
        if is_finding_kind(ctx, &row.kind)? && !is_directed(ctx, Some(&row.id), &row.kind, row.priority)? && k.review_debt_blocks_findings {
            reasons.push("review-debt".into());
        }
        if let Some(why) = ineligible(ctx, &k.person, &row, cap, k.on_probation, k.conflicted, &k.preload)? {
            let code = capability_reason_code(&why);
            let overridable = !caller.has_explicit_capability && code.is_some();
            note_capability_gap(&mut reasons, &mut override_reasons, &mut needs_profile_override, code.unwrap_or(&why), overridable);
        }
    } else {
        // An anonymous caller with no filter still has no declared tools and only the always-eligible general track.
        let default_cap = Capability { tracks: vec!["general".into()], tools: Vec::new() };
        let cap = caller.cap.as_ref().unwrap_or(&default_cap);
        let overridable = !caller.has_explicit_capability;
        let needed = strings(Some(&parse_json(Some(&row.tools))));
        if needed.iter().map(|t| tool_key(t)).any(|k| !k.is_empty() && k != "none" && !caller.have_tool_keys.contains(&k)) {
            note_capability_gap(&mut reasons, &mut override_reasons, &mut needs_profile_override, "tools", overridable);
        }
        if row.skill_track != "general" && !cap.tracks.contains(&row.skill_track) {
            note_capability_gap(&mut reasons, &mut override_reasons, &mut needs_profile_override, "track", overridable);
        }
    }

    let reservable = reasons.is_empty();
    // Browser reservations without a profile may still reserve a tool/track task so the agent can pass a profile at claim.
    let reservable_in_browser = reservable || (needs_profile_override && reasons.iter().all(|r| override_reasons.contains(r)));
    let list = |text: &str| strings(Some(&parse_json(Some(text))));
    // The index can be older than the row: it is built again only when a task opens or closes.
    let (targets, pins, tools_needed) = match indexed {
        Some(i) => (i.targets.clone(), i.pins.clone(), i.tools_needed.clone()),
        None => (list(&row.targets), list(&row.pins), list(&row.tools)),
    };
    let trusted = indexed.map_or_else(|| is_trusted(&row), |i| i.trusted);
    let author = indexed.and_then(|i| i.author_for_envelope).or_else(|| numbers(Some(&parse_json(Some(&row.subject_authors)))).first().copied());
    let tools_needed = tool_requirements(ctx, &tools_needed, &row.id, author, trusted, boundary);
    let (title, excerpt) = match indexed {
        Some(i) => (i.neutral_title.clone(), i.neutral_excerpt.clone()),
        None if trusted => (task_display_title(&row), first_line_summary(&row.scope, 280)),
        None => (neutralize(&row.title), neutralize(&first_line_summary(&row.scope, 280))),
    };
    let wrap = |text: &str, suffix: &str| if trusted { text.into() } else { envelope(ctx, text, &format!("{}{suffix}", row.id), author, Some(boundary)) };
    let alternatives = if !reservable && own_lease.is_none() { suggest_alternatives(ctx, &row.id, input, 4, Some(boundary))? } else { vec![] };
    let related = related_merged_records(ctx, &row, &targets, &title, boundary)?;

    let mut out = json!({
        "generated_at": live.now_iso, "boundary": boundary, "task_id": row.id, "kind": row.kind, "availability": availability,
        "claimable": reservable && !needs_profile_override, "reservable_in_browser": reservable_in_browser, "needs_profile_override": needs_profile_override, "reasons": reasons,
    });
    if let Some(s) = retry_after {
        out["retry_after"] = js::num(s);
    }
    if let Some(at) = unlock_at {
        out["unlock_at"] = at.into();
    }
    if let Some(pick) = direct_pick {
        out["direct_pick"] = pick;
    }
    if availability == "in-review" {
        let prs = open_answer_prs(ctx, &row.id)?;
        if !prs.is_empty() {
            out["blocking_prs"] = json!(prs);
        }
    }
    if let Some(l) = own_lease {
        out["caller_active_lease_id"] = l.lease.as_str().into();
    }
    out["active_holders"] = holders.iter().map(LiveHolder::to_json).collect();
    out["reservation"] = reservation.map_or(Value::Null, |r| {
        let mut v = json!({
            "holder_login": r.holder_login, "expires_at": r.expires_at, "ttl_seconds": js::num(seconds_left(&r.expires_at, live.now)), "owned_by_caller": owned,
        });
        if owned {
            v["reservation_id"] = r.id.as_str().into();
        }
        v
    });
    out["requirements"] = json!({
        "min_tier": row.min_tier, "skill_track": row.skill_track, "tools_needed": tools_needed, "points_basis": row.points_basis,
        "deliverable": if trusted { row.deliverable.as_str().into() } else { wrap(&neutralize(&row.deliverable), "#deliverable") },
        "slots": js::num(row.slots), "active": holders.len(), "fulfilled": fulfilled, "in_backlog": in_backlog, "will_promote_on_claim": in_backlog && live.backlog_claim_allowed,
    });
    out["classification"] = json!({
        "area": indexed.map(|i| i.area), "area_title": indexed.map(IndexedOpenTask::area_title), "sublayer": indexed.map(|i| &i.sublayer),
        "sublayer_title": indexed.map(IndexedOpenTask::sublayer_title), "topics": serialize_topics(ctx, indexed.map_or(&[], |i| &i.topics), boundary), "targets": targets, "pins": pins,
    });
    out["preview"] = json!({ "trusted": trusted, "title": wrap(&title, ""), "excerpt": wrap(&excerpt, "#excerpt") });
    out["claim_command"] = claim_command(ctx, &row.id).into();
    if !alternatives.is_empty() {
        out["alternatives"] = alternatives.into();
    }
    if !related.is_empty() {
        out["related_merged_records"] = related.into();
    }
    caller.add_standing(&mut out);
    Ok(Some(out))
}
