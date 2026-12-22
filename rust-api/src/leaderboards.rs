//! Public cached leaderboards API (`/api/v1/leaderboards` and `/api/v1/leaderboards/:board/:window`).
//!
//! Mirrors the exact leaderboard, rising, velocity, reviewer match-rate, mission-perimeter,
//! track, work-split, agent-attribution, and profile-key derivations of `site/src/lib/data.ts`,
//! `site/src/lib/leaderboard-telemetry.ts`, `site/src/lib/profile-urls.ts`,
//! `site/src/lib/review-match.ts`, and `site/src/lib/agent-attribution.ts`.
use crate::{
    checker::{
        derive::{FindingOutcome, derive_finding},
        follow_ups::follow_up_leads,
        locus::{LocusIndex, MissionInput, Strata, list},
        model::{RecordFile, RepoContent, STRATA},
        points::is_reversal_event,
        text::locale_cmp,
    },
    context::Ctx,
    db::Args,
    js::{self, DAY, HOUR, Ms, iso, utc_day},
    latch::OneMaker,
    ledger_reads::read_ledger_watermark,
    tasks::{derive_ctx, memoized_reads},
    util::{Res, not_found},
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
};

pub const SCHEMA: &str = "shrincs-leaderboards/1";
pub const REVIEWER_MIN: i64 = 10;
pub const VELOCITY_MIN_HOURS: f64 = 24.0;
pub const VELOCITY_MIN_ITEMS: i64 = 10;
pub const VELOCITY_FLOOR_DAYS_BY_ITEMS: f64 = 0.25;

const OVERVIEW_RECENT_TOP: usize = 5;
const OVERVIEW_RISING_TOP: usize = 8;
const OVERVIEW_CONTRIBUTOR_ROLL: usize = 24;
const CACHE_TTL: Ms = 15_000;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum TrackKey {
    Findings,
    Reviews,
    Proofs,
    Crosstest,
    Knowledge,
    Questions,
}

impl TrackKey {
    pub const ALL: [TrackKey; 6] = [
        TrackKey::Findings,
        TrackKey::Reviews,
        TrackKey::Proofs,
        TrackKey::Crosstest,
        TrackKey::Knowledge,
        TrackKey::Questions,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            TrackKey::Findings => "findings",
            TrackKey::Reviews => "reviews",
            TrackKey::Proofs => "proofs",
            TrackKey::Crosstest => "crosstest",
            TrackKey::Knowledge => "knowledge",
            TrackKey::Questions => "questions",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum MissionBoardKey {
    CoreProtocol,
    CoreConsensus,
    CoreNode,
    CoreLibraries,
    AuxiliaryApps,
}

impl MissionBoardKey {
    pub const ALL: [MissionBoardKey; 5] = [
        MissionBoardKey::CoreProtocol,
        MissionBoardKey::CoreConsensus,
        MissionBoardKey::CoreNode,
        MissionBoardKey::CoreLibraries,
        MissionBoardKey::AuxiliaryApps,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            MissionBoardKey::CoreProtocol => "core-protocol",
            MissionBoardKey::CoreConsensus => "core-consensus",
            MissionBoardKey::CoreNode => "core-node",
            MissionBoardKey::CoreLibraries => "core-libraries",
            MissionBoardKey::AuxiliaryApps => "auxiliary-apps",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum BoardKey {
    Overall,
    Rising,
    Velocity,
    Reviewers,
    Track(TrackKey),
    Mission(MissionBoardKey),
}

impl BoardKey {
    pub fn parse(s: &str) -> Option<BoardKey> {
        Some(match s {
            "overall" => BoardKey::Overall,
            "rising" => BoardKey::Rising,
            "velocity" => BoardKey::Velocity,
            "reviewers" => BoardKey::Reviewers,
            "findings" => BoardKey::Track(TrackKey::Findings),
            "reviews" => BoardKey::Track(TrackKey::Reviews),
            "proofs" => BoardKey::Track(TrackKey::Proofs),
            "crosstest" => BoardKey::Track(TrackKey::Crosstest),
            "knowledge" => BoardKey::Track(TrackKey::Knowledge),
            "questions" => BoardKey::Track(TrackKey::Questions),
            "core-protocol" => BoardKey::Mission(MissionBoardKey::CoreProtocol),
            "core-consensus" => BoardKey::Mission(MissionBoardKey::CoreConsensus),
            "core-node" => BoardKey::Mission(MissionBoardKey::CoreNode),
            "core-libraries" => BoardKey::Mission(MissionBoardKey::CoreLibraries),
            "auxiliary-apps" => BoardKey::Mission(MissionBoardKey::AuxiliaryApps),
            _ => return None,
        })
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            BoardKey::Overall => "overall",
            BoardKey::Rising => "rising",
            BoardKey::Velocity => "velocity",
            BoardKey::Reviewers => "reviewers",
            BoardKey::Track(t) => t.as_str(),
            BoardKey::Mission(m) => m.as_str(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum WindowKey {
    All,
    Days30,
    Days7,
    Hours24,
}

impl WindowKey {
    pub fn parse(s: &str) -> Option<WindowKey> {
        Some(match s {
            "all" => WindowKey::All,
            "30d" => WindowKey::Days30,
            "7d" => WindowKey::Days7,
            "24h" => WindowKey::Hours24,
            _ => return None,
        })
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            WindowKey::All => "all",
            WindowKey::Days30 => "30d",
            WindowKey::Days7 => "7d",
            WindowKey::Hours24 => "24h",
        }
    }

    pub const fn days(self) -> Option<i64> {
        match self {
            WindowKey::All => None,
            WindowKey::Days30 => Some(30),
            WindowKey::Days7 => Some(7),
            WindowKey::Hours24 => Some(1),
        }
    }
}

// ---- pure classification helpers (parity with leaderboard-telemetry.ts, profile-urls.ts, review-match.ts) ----

pub fn is_valid_github_login(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=39).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[b.len() - 1].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
        && !s.contains("--")
}

fn is_u_digits(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && matches!(b[0], b'u' | b'U') && b[1..].iter().all(u8::is_ascii_digit)
}

fn is_safe_segment(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
        && !s.contains("..")
}

/// Parity with `classifyTrackEvent` in `site/src/lib/leaderboard-telemetry.ts`.
pub fn classify_track_event(event: &str, subject: &str) -> Option<TrackKey> {
    if is_reversal_event(event) {
        return None;
    }
    if event == "object-rejected" {
        return Some(if subject.starts_with("TVS-") || subject.starts_with("ADP-") {
            TrackKey::Crosstest
        } else {
            TrackKey::Knowledge
        });
    }
    match event {
        "finding-accepted" | "finding-refuted" | "finding-duplicate-spam" | "lead-produced-finding" => Some(TrackKey::Findings),
        "review-matched"
        | "review-mismatched"
        | "object-review-matched"
        | "object-review-mismatched"
        | "refutation-correct"
        | "failed-refutation-accepted"
        | "misalignment-verify-matched" => Some(TrackKey::Reviews),
        "proof-accepted" | "proof-recheck-accepted" => Some(TrackKey::Proofs),
        "vectors-accepted" | "adapter-accepted" | "model-accepted" => Some(TrackKey::Crosstest),
        "graph-accepted"
        | "explainer-approved"
        | "web-digest-accepted"
        | "web-topic-accepted"
        | "breadth-bonus"
        | "null-result-accepted"
        | "guardrail-release" => Some(TrackKey::Knowledge),
        "answer-accepted" | "question-promoted" | "question-batch" | "follow-up-credit" => Some(TrackKey::Questions),
        _ if subject.starts_with("FND-") => Some(TrackKey::Findings),
        _ => None,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SplitBucket {
    Findings,
    Reviews,
    Nulls,
    Other,
}

fn classify_split_event(event: &str, subject: &str) -> SplitBucket {
    match event {
        "finding-accepted"
        | "finding-refuted"
        | "finding-duplicate-spam"
        | "lead-produced-finding"
        | "misalignment-promoted"
        | "misalignment-finding-origin-credit" => SplitBucket::Findings,
        "review-matched"
        | "review-mismatched"
        | "object-review-matched"
        | "object-review-mismatched"
        | "refutation-correct"
        | "failed-refutation-accepted"
        | "graveyard-mission-check"
        | "misalignment-verify-matched" => SplitBucket::Reviews,
        "null-result-accepted" | "guardrail-release" | "misalignment-origin-bonus" => SplitBucket::Nulls,
        "object-rejected" if subject.starts_with("GRV-") => SplitBucket::Nulls,
        _ => SplitBucket::Other,
    }
}

#[derive(Clone, Copy, Default)]
struct WorkSplit {
    total_cp: i64,
    findings_cp: i64,
    reviews_cp: i64,
    nulls_cp: i64,
    other_cp: i64,
}

impl WorkSplit {
    fn add(&mut self, bucket: SplitBucket, cp: i64) {
        self.total_cp += cp;
        match bucket {
            SplitBucket::Findings => self.findings_cp += cp,
            SplitBucket::Reviews => self.reviews_cp += cp,
            SplitBucket::Nulls => self.nulls_cp += cp,
            SplitBucket::Other => self.other_cp += cp,
        }
    }

    fn substantive_cp(&self) -> i64 {
        self.findings_cp + self.reviews_cp + self.other_cp
    }

    fn to_json(self) -> Value {
        json!({
            "total_cp": self.total_cp,
            "findings_cp": self.findings_cp,
            "reviews_cp": self.reviews_cp,
            "nulls_cp": self.nulls_cp,
            "other_cp": self.other_cp,
            "substantive_cp": self.substantive_cp(),
        })
    }
}

#[derive(Clone, Copy, Default)]
struct ConfirmedFindingStats {
    accepted: i64,
    refuted: i64,
    duplicate: i64,
    in_review: i64,
}

impl ConfirmedFindingStats {
    fn decided(&self) -> i64 {
        self.accepted + self.refuted + self.duplicate
    }

    fn rate(&self) -> Option<f64> {
        let d = self.decided();
        (d > 0).then(|| self.accepted as f64 / d as f64)
    }

    fn to_json(self) -> Value {
        json!({
            "accepted": self.accepted,
            "refuted": self.refuted,
            "duplicate": self.duplicate,
            "in_review": self.in_review,
            "decided": self.decided(),
            "rate": self.rate().map(js::num),
        })
    }
}

/// Parity with `formatActiveSpan` in `site/src/lib/leaderboard-telemetry.ts`.
pub fn format_active_span(hours: f64) -> String {
    if !hours.is_finite() || hours < 1.0 {
        return "<1h".into();
    }
    if hours < 48.0 {
        let h = (js::round(hours) as i64).max(1);
        return format!("{h}h");
    }
    // Exact ECMAScript Number.prototype.toFixed(1) parity (decimal round half away from zero
    // on the exact binary f64 value, avoiding both `(hours / 24.0) * 10.0` rounding drift and
    // Rust `{:.1}` round-half-to-even).
    let days = hours / 24.0;
    let exact = format!("{days:.20}");
    let (int_s, frac_s) = exact.split_once('.').unwrap_or((&exact, "00"));
    let mut whole: u64 = int_s.parse().unwrap_or(0);
    let bytes = frac_s.as_bytes();
    let mut tenth = (bytes.first().copied().unwrap_or(b'0') - b'0') as u64;
    let hundredth = bytes.get(1).copied().unwrap_or(b'0');
    if hundredth >= b'5' {
        tenth += 1;
        if tenth == 10 {
            tenth = 0;
            whole += 1;
        }
    }
    format!("{whole}.{tenth}d")
}

#[derive(Clone)]
struct PersonTelemetry {
    joined_at: Option<String>,
    joined_date: Option<String>,
    active_span_label: String,
    credited_items: i64,
    velocity_qualified: bool,
    velocity_cp_per_day: Option<i64>,
    confirmed_findings: ConfirmedFindingStats,
}

fn agent_label(a: &Value) -> String {
    let tool = a.get("tool").and_then(Value::as_str).unwrap_or("?");
    let model = a.get("model").and_then(Value::as_str).unwrap_or("?");
    format!("{tool} / {model}")
}

fn authorship_events_for(node_type: &str) -> Option<&'static [&'static str]> {
    Some(match node_type {
        "web-digest" => &["web-digest-accepted"],
        "web-topic" => &["web-topic-accepted"],
        "finding" => &["finding-accepted", "finding-refuted", "finding-duplicate-spam"],
        "explainer" => &["explainer-approved"],
        "proof" => &["proof-accepted", "proof-recheck-accepted"],
        "test-vector-set" => &["vectors-accepted"],
        "adapter" => &["adapter-accepted"],
        "graveyard" => &["null-result-accepted", "failed-refutation-accepted"],
        "concept" | "spec-section" | "code-location" | "implementation" => &["graph-accepted"],
        _ => return None,
    })
}

fn classify_outcome_match(outcome: &FindingOutcome, verdict: &str, duplicate_of: Option<&str>) -> Option<bool> {
    match outcome.state.as_str() {
        "accepted" => Some(matches!(verdict, "valid" | "valid-narrower")),
        "refuted" => Some(matches!(verdict, "invalid" | "not-reproducible" | "out-of-scope" | "trivial")),
        "duplicate" => Some(verdict == "duplicate-of" && duplicate_of == outcome.duplicate_of.as_deref()),
        _ => None,
    }
}

// ---- internal state & rows ----

struct LedgerEntry {
    seq: i64,
    person: i64,
    centipoints: i64,
    event: String,
    subject: String,
    at: String,
    at_ms: Ms,
    agent: Option<Value>,
    reverses: Option<i64>,
}

struct NodeEntry {
    id: String,
    node_type: String,
    title: String,
    summary: String,
    authors: Vec<i64>,
    created: String,
    record: Arc<RecordFile>,
}

#[derive(Default)]
struct PersonMeta {
    login: Option<String>,
    tier: Option<String>,
    exception_tier: Option<String>,
}

#[derive(Clone)]
struct BoardRow {
    id: i64,
    centipoints: i64,
    entries: i64,
}

#[derive(Clone)]
struct RisingRow {
    id: i64,
    gain_cp: i64,
    total_cp: i64,
    overall_rank: i64,
    prior_rank: Option<i64>,
    rank_climb: Option<i64>,
    split: WorkSplit,
}

#[derive(Clone)]
struct ReviewerRow {
    id: i64,
    matched: i64,
    decided: i64,
    rate: f64,
}

struct ComputedLeaderboards {
    generated_at: String,
    at_ms: Ms,
    watermark_key: CacheKey,
    ledger_entry_count: i64,
    ledger_max_seq: Option<i64>,
    people: BTreeMap<i64, PersonMeta>,
    profile_keys: HashMap<i64, String>,
    unranked_ids: HashSet<i64>,
    agents: HashMap<i64, Vec<String>>,
    points_by_person: HashMap<i64, i64>,
    telemetry: HashMap<i64, PersonTelemetry>,
    ledger: Vec<LedgerEntry>,
    ledger_by_person: HashMap<i64, Vec<usize>>,
    entry_tracks: Vec<Option<TrackKey>>,
    entry_missions: Vec<Option<MissionBoardKey>>,
    entry_splits: Vec<SplitBucket>,
    review_outcomes: Vec<(i64, Option<Ms>, bool)>,
    overall_all: Vec<BoardRow>,
    overall_rank_by_id: HashMap<i64, i64>,
}

#[derive(Clone, PartialEq, Eq)]
struct CacheKey {
    repo_ptr: usize,
    policy_ptr: usize,
    governance_ptr: usize,
    ledger_count: i64,
    ledger_max_seq: Option<i64>,
    designations_n: i64,
    designations_latest: String,
    people_n: i64,
    people_latest: String,
}

#[derive(Default)]
struct ActiveOverlay {
    agents: HashMap<i64, Vec<String>>,
    holders: Vec<i64>,
}

fn read_active_overlay(ctx: &Ctx) -> Res<ActiveOverlay> {
    let mut by_holder: HashMap<i64, BTreeSet<String>> = HashMap::new();
    let mut holders_set: BTreeSet<i64> = BTreeSet::new();
    for (holder, agent_text) in ctx.db.all::<(i64, String)>("SELECT holder, agent FROM leases WHERE state = 'active'", [])? {
        holders_set.insert(holder);
        let parsed = js::parse(&agent_text).unwrap_or_else(|| json!({}));
        if !parsed.is_null() {
            by_holder.entry(holder).or_default().insert(agent_label(&parsed));
        }
    }
    let agents = by_holder
        .into_iter()
        .map(|(id, set)| {
            let mut list: Vec<String> = set.into_iter().collect();
            list.sort_by(|a, b| js::cmp(a, b));
            (id, list)
        })
        .collect();
    Ok(ActiveOverlay { agents, holders: holders_set.into_iter().collect() })
}

impl ComputedLeaderboards {
    fn login_of(&self, id: i64) -> String {
        self.people
            .get(&id)
            .and_then(|p| p.login.clone())
            .unwrap_or_else(|| format!("u{id}"))
    }

    fn profile_key_of(&self, id: i64) -> String {
        self.profile_keys.get(&id).cloned().unwrap_or_else(|| format!("u{id}"))
    }

    fn tier_of(&self, id: i64) -> Option<&str> {
        let p = self.people.get(&id)?;
        p.tier.as_deref().or(p.exception_tier.as_deref())
    }

    fn is_ranked(&self, id: i64) -> bool {
        if self.unranked_ids.contains(&id) {
            return false;
        }
        self.people.get(&id).and_then(|p| p.tier.as_deref()) != Some("T0")
    }

    fn agents_of<'a>(&'a self, id: i64, overlay: &'a ActiveOverlay) -> Cow<'a, [String]> {
        let base = self.agents.get(&id).map_or(&[][..], Vec::as_slice);
        let Some(extra) = overlay.agents.get(&id).filter(|v| !v.is_empty()) else {
            return Cow::Borrowed(base);
        };
        if base.is_empty() {
            return Cow::Borrowed(extra.as_slice());
        }
        let mut merged = base.to_vec();
        for a in extra {
            if !merged.contains(a) {
                merged.push(a.clone());
            }
        }
        merged.sort_by(|a, b| js::cmp(a, b));
        Cow::Owned(merged)
    }

    fn points_of(&self, id: i64) -> i64 {
        self.points_by_person.get(&id).copied().unwrap_or(0)
    }

    fn telemetry_of(&self, id: i64) -> PersonTelemetry {
        self.telemetry.get(&id).cloned().unwrap_or(PersonTelemetry {
            joined_at: None,
            joined_date: None,
            active_span_label: "—".into(),
            credited_items: 0,
            velocity_qualified: false,
            velocity_cp_per_day: None,
            confirmed_findings: ConfirmedFindingStats::default(),
        })
    }

    fn since_ms(&self, window: WindowKey) -> Option<Ms> {
        window.days().map(|d| self.at_ms - d * DAY)
    }

    fn leaderboard_rows(&self, board: BoardKey, window: WindowKey) -> Vec<BoardRow> {
        if board == BoardKey::Overall && window == WindowKey::All {
            return self.overall_all.clone();
        }
        let since = self.since_ms(window);
        let mut by_person: HashMap<i64, BoardRow> = HashMap::new();
        for (idx, e) in self.ledger.iter().enumerate() {
            if since.is_some_and(|s| e.at_ms < s) {
                continue;
            }
            match board {
                BoardKey::Overall => {}
                BoardKey::Track(t) if self.entry_tracks[idx] != Some(t) => continue,
                BoardKey::Mission(m) if self.entry_missions[idx] != Some(m) => continue,
                BoardKey::Track(_) | BoardKey::Mission(_) => {}
                BoardKey::Rising | BoardKey::Velocity | BoardKey::Reviewers => continue,
            }
            if !self.is_ranked(e.person) {
                continue;
            }
            let r = by_person.entry(e.person).or_insert(BoardRow { id: e.person, centipoints: 0, entries: 0 });
            r.centipoints += e.centipoints;
            r.entries += 1;
        }
        let mut out: Vec<BoardRow> = by_person.into_values().collect();
        out.sort_by(|a, b| b.centipoints.cmp(&a.centipoints).then_with(|| a.id.cmp(&b.id)));
        out
    }

    fn work_split_of(&self, id: i64, window: WindowKey) -> WorkSplit {
        let since = self.since_ms(window);
        let mut split = WorkSplit::default();
        if let Some(indices) = self.ledger_by_person.get(&id) {
            for &idx in indices {
                let e = &self.ledger[idx];
                if since.is_some_and(|s| e.at_ms < s) {
                    continue;
                }
                split.add(self.entry_splits[idx], e.centipoints);
            }
        }
        split
    }

    fn rising_rows(&self, window: WindowKey) -> Vec<RisingRow> {
        let since = self.since_ms(window);
        let mut prior_totals: HashMap<i64, i64> = HashMap::new();
        let mut window_splits: HashMap<i64, WorkSplit> = HashMap::new();
        for (idx, e) in self.ledger.iter().enumerate() {
            if !self.is_ranked(e.person) {
                continue;
            }
            if since.is_some_and(|s| e.at_ms < s) {
                *prior_totals.entry(e.person).or_default() += e.centipoints;
            } else {
                window_splits.entry(e.person).or_default().add(self.entry_splits[idx], e.centipoints);
            }
        }
        let mut prior_ranked: Vec<(i64, i64)> = prior_totals.into_iter().collect();
        prior_ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let prior_rank_by_id: HashMap<i64, i64> = prior_ranked
            .into_iter()
            .enumerate()
            .map(|(i, (id, _))| (id, (i + 1) as i64))
            .collect();

        let fallback_rank = (self.overall_all.len() + 1) as i64;
        let mut out = Vec::new();
        for (id, split) in window_splits {
            if split.total_cp <= 0 {
                continue;
            }
            let t = self.telemetry_of(id);
            let overall_rank = self.overall_rank_by_id.get(&id).copied().unwrap_or(fallback_rank);
            let joined_in_window = since.is_some_and(|s| {
                t.joined_at
                    .as_deref()
                    .and_then(js::parse_date)
                    .is_some_and(|j| j >= s)
            });
            let prior_rank = if joined_in_window { None } else { prior_rank_by_id.get(&id).copied() };
            let rank_climb = prior_rank.map(|pr| pr - overall_rank);
            out.push(RisingRow {
                id,
                gain_cp: split.total_cp,
                total_cp: self.points_of(id),
                overall_rank,
                prior_rank,
                rank_climb,
                split,
            });
        }
        out.sort_by(|a, b| {
            let va = self.telemetry.get(&a.id).and_then(|t| t.velocity_cp_per_day);
            let vb = self.telemetry.get(&b.id).and_then(|t| t.velocity_cp_per_day);
            b.gain_cp
                .cmp(&a.gain_cp)
                .then_with(|| b.split.substantive_cp().cmp(&a.split.substantive_cp()))
                .then_with(|| cmp_opt_i64_desc(va, vb))
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    fn velocity_rows(&self, window: WindowKey) -> Vec<RisingRow> {
        let since = self.since_ms(window);
        let mut active: HashSet<i64> = HashSet::new();
        for e in &self.ledger {
            if self.is_ranked(e.person) && since.is_none_or(|s| e.at_ms >= s) {
                active.insert(e.person);
            }
        }
        let fallback_rank = (self.overall_all.len() + 1) as i64;
        let mut out = Vec::new();
        for id in active {
            let Some(t) = self.telemetry.get(&id) else { continue };
            if !t.velocity_qualified || t.velocity_cp_per_day.is_none() {
                continue;
            }
            let split = self.work_split_of(id, window);
            if window != WindowKey::All && split.total_cp <= 0 {
                continue;
            }
            out.push(RisingRow {
                id,
                gain_cp: split.total_cp,
                total_cp: self.points_of(id),
                overall_rank: self.overall_rank_by_id.get(&id).copied().unwrap_or(fallback_rank),
                prior_rank: None,
                rank_climb: None,
                split,
            });
        }
        out.sort_by(|a, b| {
            let va = self.telemetry.get(&a.id).and_then(|t| t.velocity_cp_per_day);
            let vb = self.telemetry.get(&b.id).and_then(|t| t.velocity_cp_per_day);
            cmp_opt_i64_desc(va, vb)
                .then_with(|| b.split.substantive_cp().cmp(&a.split.substantive_cp()))
                .then_with(|| b.total_cp.cmp(&a.total_cp))
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    fn reviewer_rows(&self, window: WindowKey) -> Vec<ReviewerRow> {
        let since = self.since_ms(window);
        let mut by_person: HashMap<i64, (i64, i64)> = HashMap::new();
        for &(reviewer, created_ms, matched) in &self.review_outcomes {
            if let (Some(s), Some(ms)) = (since, created_ms)
                && ms < s
            {
                continue;
            }
            if !self.is_ranked(reviewer) {
                continue;
            }
            let entry = by_person.entry(reviewer).or_default();
            entry.1 += 1;
            if matched {
                entry.0 += 1;
            }
        }
        let mut out: Vec<ReviewerRow> = by_person
            .into_iter()
            .filter(|(_, (_, decided))| *decided >= REVIEWER_MIN)
            .map(|(id, (matched, decided))| ReviewerRow {
                id,
                matched,
                decided,
                rate: if decided > 0 { matched as f64 / decided as f64 } else { 0.0 },
            })
            .collect();
        out.sort_by(|a, b| {
            b.rate
                .total_cmp(&a.rate)
                .then_with(|| b.decided.cmp(&a.decided))
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    // ---- JSON serializers ----

    fn split_rows_json(&self, window: WindowKey, overlay: &ActiveOverlay) -> (Vec<Value>, bool) {
        let rows = self.leaderboard_rows(BoardKey::Overall, window);
        let mut track_maps: [HashMap<i64, i64>; 6] = Default::default();
        for (i, t) in TrackKey::ALL.iter().enumerate() {
            for r in self.leaderboard_rows(BoardKey::Track(*t), window) {
                track_maps[i].insert(r.id, r.centipoints);
            }
        }
        let mut show_other = false;
        let mut out = Vec::with_capacity(rows.len());
        for (idx, r) in rows.iter().enumerate() {
            let vals: [i64; 6] = std::array::from_fn(|i| track_maps[i].get(&r.id).copied().unwrap_or(0));
            let other = r.centipoints - vals.iter().sum::<i64>();
            if other != 0 {
                show_other = true;
            }
            let t = self.telemetry_of(r.id);
            out.push(json!({
                "rank": idx + 1,
                "id": r.id,
                "login": self.login_of(r.id),
                "profile_key": self.profile_key_of(r.id),
                "centipoints": r.centipoints,
                "entries": r.entries,
                "joined_date": t.joined_date,
                "active_span_label": t.active_span_label,
                "velocity_qualified": t.velocity_qualified,
                "velocity_cp_per_day": t.velocity_cp_per_day,
                "tracks": {
                    "findings": vals[0],
                    "reviews": vals[1],
                    "proofs": vals[2],
                    "crosstest": vals[3],
                    "knowledge": vals[4],
                    "questions": vals[5],
                    "other": other,
                },
                "agents": self.agents_of(r.id, overlay),
            }));
        }
        (out, show_other)
    }

    fn board_rows_json(&self, rows: &[BoardRow], overlay: &ActiveOverlay) -> Vec<Value> {
        rows.iter()
            .enumerate()
            .map(|(idx, r)| {
                json!({
                    "rank": idx + 1,
                    "id": r.id,
                    "login": self.login_of(r.id),
                    "profile_key": self.profile_key_of(r.id),
                    "centipoints": r.centipoints,
                    "entries": r.entries,
                    "agents": self.agents_of(r.id, overlay),
                })
            })
            .collect()
    }

    fn rising_rows_json(&self, rows: &[RisingRow], overlay: &ActiveOverlay) -> Vec<Value> {
        rows.iter()
            .enumerate()
            .map(|(idx, r)| {
                let t = self.telemetry_of(r.id);
                json!({
                    "rank": idx + 1,
                    "id": r.id,
                    "login": self.login_of(r.id),
                    "profile_key": self.profile_key_of(r.id),
                    "gain_cp": r.gain_cp,
                    "total_cp": r.total_cp,
                    "overall_rank": r.overall_rank,
                    "prior_rank": r.prior_rank,
                    "rank_climb": r.rank_climb,
                    "joined_date": t.joined_date,
                    "active_span_label": t.active_span_label,
                    "credited_items": t.credited_items,
                    "velocity_qualified": t.velocity_qualified,
                    "velocity_cp_per_day": t.velocity_cp_per_day,
                    "confirmed_findings": t.confirmed_findings.to_json(),
                    "split": r.split.to_json(),
                    "agents": self.agents_of(r.id, overlay),
                })
            })
            .collect()
    }

    fn reviewer_rows_json(&self, rows: &[ReviewerRow], overlay: &ActiveOverlay) -> Vec<Value> {
        rows.iter()
            .enumerate()
            .map(|(idx, r)| {
                json!({
                    "rank": idx + 1,
                    "id": r.id,
                    "login": self.login_of(r.id),
                    "profile_key": self.profile_key_of(r.id),
                    "matched": r.matched,
                    "decided": r.decided,
                    "rate": js::num(r.rate),
                    "agents": self.agents_of(r.id, overlay),
                })
            })
            .collect()
    }

    fn overview_json(&self, overlay: &ActiveOverlay) -> Value {
        let (overall_rows, show_other) = self.split_rows_json(WindowKey::All, overlay);
        let rising_24h = self.rising_rows(WindowKey::Hours24);
        let rising_7d = self.rising_rows(WindowKey::Days7);
        let recent_30d = self.leaderboard_rows(BoardKey::Overall, WindowKey::Days30);
        let recent_7d = self.leaderboard_rows(BoardKey::Overall, WindowKey::Days7);
        let velocity_all = self.velocity_rows(WindowKey::All);
        let reviewers_all = self.reviewer_rows(WindowKey::All);

        let missions: Vec<Value> = MissionBoardKey::ALL
            .iter()
            .map(|&m| {
                let rows = self.leaderboard_rows(BoardKey::Mission(m), WindowKey::All);
                let leader = rows.first().map(|r| {
                    json!({
                        "id": r.id,
                        "login": self.login_of(r.id),
                        "profile_key": self.profile_key_of(r.id),
                        "centipoints": r.centipoints,
                    })
                });
                json!({ "key": m.as_str(), "total_ranked": rows.len(), "leader": leader })
            })
            .collect();

        let tracks: Vec<Value> = TrackKey::ALL
            .iter()
            .map(|&t| {
                let rows = self.leaderboard_rows(BoardKey::Track(t), WindowKey::All);
                let leader = rows.first().map(|r| {
                    json!({
                        "id": r.id,
                        "login": self.login_of(r.id),
                        "profile_key": self.profile_key_of(r.id),
                        "centipoints": r.centipoints,
                    })
                });
                json!({ "key": t.as_str(), "total_ranked": rows.len(), "leader": leader })
            })
            .collect();

        let velocity_leader = velocity_all.first().and_then(|r| {
            let t = self.telemetry_of(r.id);
            t.velocity_cp_per_day.map(|v| {
                json!({
                    "id": r.id,
                    "login": self.login_of(r.id),
                    "profile_key": self.profile_key_of(r.id),
                    "velocity_cp_per_day": v,
                    "active_span_label": t.active_span_label,
                })
            })
        });
        let rising_leader = rising_7d.first().map(|r| {
            json!({
                "id": r.id,
                "login": self.login_of(r.id),
                "profile_key": self.profile_key_of(r.id),
                "gain_cp": r.gain_cp,
            })
        });
        let reviewers_leader = reviewers_all.first().map(|r| {
            json!({
                "id": r.id,
                "login": self.login_of(r.id),
                "profile_key": self.profile_key_of(r.id),
                "matched": r.matched,
                "decided": r.decided,
                "rate": js::num(r.rate),
            })
        });

        let mut contributor_set: BTreeSet<i64> = self.people.keys().copied().collect();
        contributor_set.extend(overlay.holders.iter().copied());
        let mut contributor_ids: Vec<(i64, String)> = contributor_set
            .into_iter()
            .map(|id| (id, self.login_of(id).to_lowercase()))
            .collect();
        contributor_ids.sort_by(|a, b| locale_cmp(&a.1, &b.1).then_with(|| a.0.cmp(&b.0)));
        let total_contributors = contributor_ids.len();
        let contributor_rows: Vec<Value> = contributor_ids
            .into_iter()
            .take(OVERVIEW_CONTRIBUTOR_ROLL)
            .map(|(id, _)| {
                json!({
                    "id": id,
                    "login": self.login_of(id),
                    "profile_key": self.profile_key_of(id),
                    "tier": self.tier_of(id),
                    "centipoints": self.points_of(id),
                })
            })
            .collect();

        json!({
            "schema": SCHEMA,
            "generated_at": self.generated_at,
            "ledger_entry_count": self.ledger_entry_count,
            "ledger_max_seq": self.ledger_max_seq,
            "view": "overview",
            "overall": {
                "total_ranked": overall_rows.len(),
                "show_other": show_other,
                "rows": overall_rows,
            },
            "rising_24h": {
                "total_ranked": rising_24h.len(),
                "rows": self.rising_rows_json(&rising_24h[..rising_24h.len().min(OVERVIEW_RISING_TOP)], overlay),
            },
            "rising_7d": {
                "total_ranked": rising_7d.len(),
                "rows": self.rising_rows_json(&rising_7d[..rising_7d.len().min(OVERVIEW_RISING_TOP)], overlay),
            },
            "recent_30d": {
                "total_ranked": recent_30d.len(),
                "rows": self.board_rows_json(&recent_30d[..recent_30d.len().min(OVERVIEW_RECENT_TOP)], overlay),
            },
            "recent_7d": {
                "total_ranked": recent_7d.len(),
                "rows": self.board_rows_json(&recent_7d[..recent_7d.len().min(OVERVIEW_RECENT_TOP)], overlay),
            },
            "missions": missions,
            "tracks": tracks,
            "special_tracks": {
                "velocity": { "total_ranked": velocity_all.len(), "leader": velocity_leader },
                "rising": { "total_ranked": rising_7d.len(), "leader": rising_leader },
                "reviewers": { "total_ranked": reviewers_all.len(), "leader": reviewers_leader },
            },
            "contributors": {
                "total_count": total_contributors,
                "rows": contributor_rows,
            },
        })
    }

    fn board_json(&self, board: BoardKey, window: WindowKey, overlay: &ActiveOverlay) -> Value {
        match board {
            BoardKey::Overall => {
                let (rows, show_other) = self.split_rows_json(window, overlay);
                json!({
                    "schema": SCHEMA,
                    "generated_at": self.generated_at,
                    "ledger_entry_count": self.ledger_entry_count,
                    "ledger_max_seq": self.ledger_max_seq,
                    "view": "board",
                    "board": board.as_str(),
                    "window": window.as_str(),
                    "kind": "split",
                    "total_ranked": rows.len(),
                    "show_other": show_other,
                    "rows": rows,
                })
            }
            BoardKey::Rising => {
                let rows = self.rising_rows(window);
                json!({
                    "schema": SCHEMA,
                    "generated_at": self.generated_at,
                    "ledger_entry_count": self.ledger_entry_count,
                    "ledger_max_seq": self.ledger_max_seq,
                    "view": "board",
                    "board": board.as_str(),
                    "window": window.as_str(),
                    "kind": "rising",
                    "total_ranked": rows.len(),
                    "rows": self.rising_rows_json(&rows, overlay),
                })
            }
            BoardKey::Velocity => {
                let rows = self.velocity_rows(window);
                json!({
                    "schema": SCHEMA,
                    "generated_at": self.generated_at,
                    "ledger_entry_count": self.ledger_entry_count,
                    "ledger_max_seq": self.ledger_max_seq,
                    "view": "board",
                    "board": board.as_str(),
                    "window": window.as_str(),
                    "kind": "velocity",
                    "total_ranked": rows.len(),
                    "rows": self.rising_rows_json(&rows, overlay),
                })
            }
            BoardKey::Reviewers => {
                let rows = self.reviewer_rows(window);
                json!({
                    "schema": SCHEMA,
                    "generated_at": self.generated_at,
                    "ledger_entry_count": self.ledger_entry_count,
                    "ledger_max_seq": self.ledger_max_seq,
                    "view": "board",
                    "board": board.as_str(),
                    "window": window.as_str(),
                    "kind": "reviewers",
                    "total_ranked": rows.len(),
                    "rows": self.reviewer_rows_json(&rows, overlay),
                })
            }
            BoardKey::Track(_) | BoardKey::Mission(_) => {
                let rows = self.leaderboard_rows(board, window);
                json!({
                    "schema": SCHEMA,
                    "generated_at": self.generated_at,
                    "ledger_entry_count": self.ledger_entry_count,
                    "ledger_max_seq": self.ledger_max_seq,
                    "view": "board",
                    "board": board.as_str(),
                    "window": window.as_str(),
                    "kind": "board",
                    "total_ranked": rows.len(),
                    "rows": self.board_rows_json(&rows, overlay),
                })
            }
        }
    }
}

fn cmp_opt_i64_desc(a: Option<i64>, b: Option<i64>) -> Ordering {
    match (a, b) {
        (Some(x), Some(y)) => y.cmp(&x),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

// ---- builders & derivation ----

fn note_login(people: &mut BTreeMap<i64, PersonMeta>, id: i64, login: Option<&str>) {
    let p = people.entry(id).or_default();
    if p.login.is_none()
        && let Some(l) = login.filter(|l| is_valid_github_login(l))
    {
        p.login = Some(l.to_owned());
    }
}

fn touch_person(people: &mut BTreeMap<i64, PersonMeta>, id: i64) {
    people.entry(id).or_default();
}

fn touch_authors(people: &mut BTreeMap<i64, PersonMeta>, ids: &[i64]) {
    for &id in ids {
        touch_person(people, id);
    }
}

fn profile_keys(people: &BTreeMap<i64, PersonMeta>) -> HashMap<i64, String> {
    let mut used: HashSet<String> = HashSet::new();
    let mut keys: HashMap<i64, String> = HashMap::with_capacity(people.len());
    for (&id, meta) in people {
        if let Some(login) = meta.login.as_deref()
            && is_valid_github_login(login)
            && !is_u_digits(login)
        {
            let lower = login.to_ascii_lowercase();
            if used.insert(lower) {
                keys.insert(id, login.to_owned());
                continue;
            }
        }
        keys.insert(id, format!("u{id}"));
    }
    keys
}

fn resolve_root_entry<'a>(seq: i64, entries: &'a [LedgerEntry], seq_index: &HashMap<i64, usize>) -> Option<&'a LedgerEntry> {
    let mut cur = seq_index.get(&seq).map(|&i| &entries[i]);
    let mut seen: HashSet<i64> = HashSet::new();
    while let Some(e) = cur {
        if !is_reversal_event(&e.event) {
            break;
        }
        let Some(rev) = e.reverses else { break };
        if !seen.insert(e.seq) {
            break;
        }
        cur = seq_index.get(&rev).map(|&i| &entries[i]);
    }
    cur
}

fn build_node_index(repo: &RepoContent, people: &mut BTreeMap<i64, PersonMeta>) -> HashMap<String, NodeEntry> {
    const PERSON_FIELDS: [&str; 4] = ["asker", "answerer", "asker_credit", "holder"];
    let mut index: HashMap<String, NodeEntry> = HashMap::new();
    let mut add = |rec: &Arc<RecordFile>, default_type: &str| {
        let id = rec.id();
        if !is_safe_segment(id) || index.contains_key(id) {
            return;
        }
        let authors = rec.authors();
        touch_authors(people, &authors);
        for key in PERSON_FIELDS {
            match rec.get(key) {
                Some(Value::Number(n)) if n.is_i64() => {
                    if let Some(id) = n.as_i64() {
                        touch_person(people, id);
                    }
                }
                Some(Value::Array(arr)) if !arr.is_empty() && arr.iter().all(|v| v.as_i64().is_some()) => {
                    for v in arr {
                        if let Some(id) = v.as_i64() {
                            touch_person(people, id);
                        }
                    }
                }
                _ => {}
            }
        }
        let node_type = rec.str("type").unwrap_or(default_type).to_owned();
        let title = rec.str("title").unwrap_or(id).to_owned();
        let summary = rec.str("summary").unwrap_or("").to_owned();
        let created = rec.str("created").or_else(|| rec.str("date_pinned")).unwrap_or("").to_owned();
        index.insert(
            id.to_owned(),
            NodeEntry {
                id: id.to_owned(),
                node_type,
                title,
                summary,
                authors,
                created,
                record: rec.clone(),
            },
        );
    };

    for p in &repo.pins {
        add(p, "baseline-pin");
    }
    for n in &repo.nodes {
        add(n, n.str("type").unwrap_or("concept"));
    }
    for t in &repo.tasks {
        add(t, "task");
    }
    for b in &repo.findings {
        add(&b.finding, "finding");
        for r in &b.reviews {
            add(r, "review");
        }
        for d in &b.decisions {
            add(d, "decision");
        }
    }
    for r in &repo.reviews {
        add(r, "review");
    }
    for d in &repo.decisions {
        add(d, "decision");
    }
    for l in &repo.leads {
        add(l, "lead");
    }
    for g in &repo.graveyard {
        add(g, "graveyard");
    }
    for c in &repo.coverage {
        add(c, "coverage");
    }
    index
}

fn mission_board_of_subject(
    subject: &str,
    lease_tasks: &HashMap<String, String>,
    node_index: &HashMap<String, NodeEntry>,
    strata: &Strata<'_>,
    locus_index: &LocusIndex,
    points_policy: Option<&Value>,
    cache: &mut HashMap<String, Option<MissionBoardKey>>,
) -> Res<Option<MissionBoardKey>> {
    if subject.is_empty()
        || subject.starts_with("BREADTH-")
        || subject.starts_with("ISSUE-")
        || subject.starts_with("GHSA-")
        || subject.starts_with("MIS-")
    {
        return Ok(None);
    }
    if let Some(&hit) = cache.get(subject) {
        return Ok(hit);
    }
    let resolved_id = if subject.starts_with("LSE-") {
        lease_tasks.get(subject).map_or(subject, String::as_str)
    } else {
        subject
    };
    let input = if let Some(n) = node_index.get(resolved_id) {
        let r = &n.record;
        let subj = match r.str("task") {
            Some(t) if t.starts_with("TASK-") => Some(t.to_owned()),
            _ => r.str("subject").map(str::to_owned),
        };
        let explicit_stratum = r
            .str("stratum")
            .filter(|s| STRATA.contains(s))
            .map(str::to_owned);
        MissionInput {
            id: Some(resolved_id.to_owned()),
            targets: r.strings("targets"),
            pins: list(r, "pins").to_vec(),
            links: list(r, "links").to_vec(),
            finding_type: r.str("finding_type").map(str::to_owned),
            subject: subj,
            title: Some(n.title.clone()),
            summary: Some(n.summary.clone()),
            claim: r.str("claim").map(str::to_owned),
            explicit_stratum,
        }
    } else {
        MissionInput { id: Some(resolved_id.to_owned()), ..MissionInput::default() }
    };
    let cls = strata.classify_record_mission(&input, Some(locus_index), points_policy)?;
    let board = match cls.mission_tier {
        "deprioritized" => None,
        "inventory-only" | "auxiliary-apps" => Some(MissionBoardKey::AuxiliaryApps),
        "core-protocol" => Some(MissionBoardKey::CoreProtocol),
        "core-consensus" => Some(MissionBoardKey::CoreConsensus),
        "core-node" => Some(MissionBoardKey::CoreNode),
        "core-libraries" => Some(MissionBoardKey::CoreLibraries),
        _ => None,
    };
    cache.insert(subject.to_owned(), board);
    Ok(board)
}

fn read_cache_key(ctx: &Ctx) -> Res<CacheKey> {
    let (ledger_count, ledger_max_seq) = read_ledger_watermark(ctx)?;
    let (designations_n, designations_latest) = ctx
        .db
        .get::<(i64, Option<String>)>(
            "SELECT COUNT(*) AS n, MAX(COALESCE(confirmed_at, at)) AS latest FROM designations",
            [],
        )?
        .unwrap_or_default();
    let (people_n, people_latest) = ctx
        .db
        .get::<(i64, Option<String>)>("SELECT COUNT(*) AS n, MAX(updated_at) AS latest FROM people", [])?
        .unwrap_or_default();
    Ok(CacheKey {
        repo_ptr: ctx.repo.as_ref().map_or(0, |r| Arc::as_ptr(r) as usize),
        policy_ptr: Arc::as_ptr(&ctx.policy) as usize,
        governance_ptr: Arc::as_ptr(&ctx.governance) as usize,
        ledger_count,
        ledger_max_seq,
        designations_n,
        designations_latest: designations_latest.unwrap_or_default(),
        people_n,
        people_latest: people_latest.unwrap_or_default(),
    })
}

fn build_computed(ctx: &Ctx, watermark_key: CacheKey) -> Res<ComputedLeaderboards> {
    let now_ms = ctx.now();
    let generated_at = iso(now_ms);
    let today = utc_day(now_ms);
    let ledger_entry_count = watermark_key.ledger_count;
    let ledger_max_seq = watermark_key.ledger_max_seq;

    // 1. People, logins, tiers, exceptions, unranked roster
    let mut people: BTreeMap<i64, PersonMeta> = BTreeMap::new();
    for (id, login, tier) in ctx.db.all::<(i64, String, String)>("SELECT id, login, tier FROM people ORDER BY id", [])? {
        let p = people.entry(id).or_default();
        if is_valid_github_login(&login) {
            p.login = Some(login);
        }
        p.tier = Some(tier);
    }
    if let Some(repo) = &ctx.repo {
        for f in &repo.people {
            let raw_id = match f.get("id") {
                Some(Value::Number(n)) => n.as_i64(),
                Some(Value::String(s)) => s.strip_prefix('u').unwrap_or(s).parse::<i64>().ok(),
                _ => f
                    .path
                    .rsplit('/')
                    .next()
                    .and_then(|name| name.strip_suffix(".md"))
                    .and_then(|s| s.strip_prefix('u').unwrap_or(s).parse::<i64>().ok()),
            };
            if let Some(id) = raw_id {
                note_login(&mut people, id, f.str("login"));
            }
        }
    }
    for m in &ctx.governance.maintainers {
        note_login(&mut people, m.id, Some(&m.login));
    }
    for b in &ctx.governance.badges {
        note_login(&mut people, b.id, Some(&b.login));
    }
    for x in &ctx.governance.exceptions {
        note_login(&mut people, x.id, x.raw.get("login").and_then(Value::as_str));
        if x.granted_at <= today && today < x.expires {
            people.entry(x.id).or_default().exception_tier = Some(x.tier.clone());
        }
    }
    let mut unranked_ids: HashSet<i64> = HashSet::new();
    for u in &ctx.governance.unranked {
        if let Some(id) = u.get("id").and_then(Value::as_i64) {
            note_login(&mut people, id, u.get("login").and_then(Value::as_str));
            unranked_ids.insert(id);
        }
    }
    for e in &ctx.governance.implementers {
        note_login(&mut people, e.id, Some(&e.login));
    }
    for (author, login) in ctx.db.all::<(i64, String)>("SELECT author, author_login FROM intake", [])? {
        note_login(&mut people, author, Some(&login));
    }
    for id in ctx.db.all::<i64>(
        "SELECT DISTINCT holder AS id FROM leases UNION SELECT DISTINCT author AS id FROM implementer_entries",
        [],
    )? {
        touch_person(&mut people, id);
    }

    // 2. Node index, locus index, derived finding outcomes, confirmed findings, and reviewer outcomes
    let strata = Strata::of(&ctx.policy)?;
    let mut node_index: HashMap<String, NodeEntry> = HashMap::new();
    let mut locus_index = LocusIndex::default();
    let mut confirmed_by_person: HashMap<i64, ConfirmedFindingStats> = HashMap::new();
    let mut review_outcomes: Vec<(i64, Option<Ms>, bool)> = Vec::new();

    if let Some(repo) = &ctx.repo {
        node_index = build_node_index(repo, &mut people);
        for f in &follow_up_leads(repo).0 {
            touch_authors(&mut people, &f.credited);
        }
        locus_index = strata.build_locus_index(repo)?;
        let dctx = memoized_reads(derive_ctx(ctx, Some(repo))?);
        for b in &repo.findings {
            let outcome = derive_finding(b, &dctx)?;
            let is_refuted = outcome.state == "refuted"
                || (outcome.state == "withdrawn" && outcome.withdrawn_after_refutation == Some(true));
            let is_in_review = matches!(
                outcome.state.as_str(),
                "in-review" | "contested" | "escalated-review" | "maintainer-decision" | "reopened"
            );
            for author in b.finding.authors() {
                let cur = confirmed_by_person.entry(author).or_default();
                if outcome.state == "accepted" {
                    cur.accepted += 1;
                } else if is_refuted {
                    cur.refuted += 1;
                } else if outcome.state == "duplicate" {
                    cur.duplicate += 1;
                } else if is_in_review {
                    cur.in_review += 1;
                }
            }
            let counted_map: HashMap<&str, bool> = outcome.reviews.iter().map(|cr| (cr.id.as_str(), cr.counted)).collect();
            for r in &b.reviews {
                if counted_map.get(r.id()).copied() == Some(false) {
                    continue;
                }
                let Some(matched) = classify_outcome_match(&outcome, r.str("verdict").unwrap_or(""), r.str("duplicate_of")) else {
                    continue;
                };
                let Some(reviewer) = r.get("authors").and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_i64) else {
                    continue;
                };
                let created_ms = r.str("created").and_then(js::parse_date);
                review_outcomes.push((reviewer, created_ms, matched));
            }
        }
    }

    // 3. Load as-of ranking ledger (`Date.parse(entry.at) <= now_ms`)
    let mut ledger: Vec<LedgerEntry> = Vec::new();
    let mut seq_index: HashMap<i64, usize> = HashMap::new();
    let mut ledger_by_person: HashMap<i64, Vec<usize>> = HashMap::new();
    let mut points_by_person: HashMap<i64, i64> = HashMap::new();
    let mut earliest_credits: HashMap<(i64, String, String), usize> = HashMap::new();

    ctx.db.each(
        "SELECT seq, person, centipoints, event, subject, at, agent, reverses FROM ledger ORDER BY seq",
        [],
        |r| {
            let at = r.text(5)?.into_owned();
            let Some(at_ms) = js::parse_date(&at).filter(|&ms| ms <= now_ms) else {
                return Ok(());
            };
            let seq: i64 = r.get(0)?;
            let person: i64 = r.get(1)?;
            let cp: f64 = r.get(2)?;
            let centipoints = js::round(cp) as i64;
            let event = r.text(3)?.into_owned();
            let subject = r.text(4)?.into_owned();
            let agent = r
                .maybe_text(6)?
                .and_then(|t| js::parse(&t))
                .filter(|v| !v.is_null());
            let reverses: Option<i64> = r.get(7)?;
            touch_person(&mut people, person);
            let idx = ledger.len();
            seq_index.insert(seq, idx);
            ledger_by_person.entry(person).or_default().push(idx);
            *points_by_person.entry(person).or_default() += centipoints;
            if !is_reversal_event(&event) && reverses.is_none() {
                earliest_credits.entry((person, event.clone(), subject.clone())).or_insert(idx);
            }
            ledger.push(LedgerEntry { seq, person, centipoints, event, subject, at, at_ms, agent, reverses });
            Ok(())
        },
    )?;

    // 4. Resolve lease task IDs for any LSE-* root subjects in the ledger
    let lse_subjects: HashSet<String> = ledger
        .iter()
        .filter_map(|e| resolve_root_entry(e.seq, &ledger, &seq_index))
        .filter(|orig| orig.subject.starts_with("LSE-"))
        .map(|orig| orig.subject.clone())
        .collect();
    let mut lease_tasks: HashMap<String, String> = HashMap::new();
    if !lse_subjects.is_empty() {
        let mut a = Args::default();
        let sql = format!("SELECT id, task FROM leases WHERE id IN {}", a.list(lse_subjects));
        for (id, task) in ctx.db.all::<(String, String)>(&sql, a.params())? {
            lease_tasks.insert(id, task);
        }
    }

    // 5. Pre-classify each ledger entry's track, mission board, and work-split bucket
    let points_policy = ctx.policy.at(&["points"]);
    let mut mission_cache: HashMap<String, Option<MissionBoardKey>> = HashMap::new();
    let mut entry_tracks = Vec::with_capacity(ledger.len());
    let mut entry_missions = Vec::with_capacity(ledger.len());
    let mut entry_splits = Vec::with_capacity(ledger.len());
    for e in &ledger {
        let orig = resolve_root_entry(e.seq, &ledger, &seq_index);
        entry_tracks.push(orig.and_then(|o| classify_track_event(&o.event, &o.subject)));
        entry_missions.push(match orig {
            Some(o) => mission_board_of_subject(
                &o.subject,
                &lease_tasks,
                &node_index,
                &strata,
                &locus_index,
                points_policy,
                &mut mission_cache,
            )?,
            None => None,
        });
        entry_splits.push(orig.map_or(SplitBucket::Other, |o| classify_split_event(&o.event, &o.subject)));
    }

    // 6. Agent attribution (parity with agent-attribution.ts and data.ts lines 1114-1132)
    let mut declared_agents: HashMap<i64, BTreeSet<String>> = HashMap::new();
    let note_agent = |map: &mut HashMap<i64, BTreeSet<String>>, id: i64, agent: Option<&Value>| {
        if let Some(a) = agent.filter(|v| !v.is_null()) {
            map.entry(id).or_default().insert(agent_label(a));
        }
    };
    for node in node_index.values() {
        let mut author_agent: Option<&Value> = node.record.get("agent").filter(|v| !v.is_null());
        if let Some(events) = authorship_events_for(&node.node_type)
            && !node.authors.is_empty()
        {
            let mut earliest_idx: Option<usize> = None;
            for &author in &node.authors {
                for &ev in events {
                    if let Some(&idx) = earliest_credits.get(&(author, ev.to_owned(), node.id.clone()))
                        && earliest_idx.is_none_or(|prev| ledger[idx].seq < ledger[prev].seq)
                    {
                        earliest_idx = Some(idx);
                    }
                }
            }
            if let Some(idx) = earliest_idx {
                if let Some(a) = ledger[idx].agent.as_ref() {
                    author_agent = Some(a);
                } else if matches!(node.node_type.as_str(), "web-digest" | "web-topic") {
                    let updated = node.record.str("updated").unwrap_or("");
                    if !updated.is_empty() && !node.created.is_empty() && updated != node.created {
                        author_agent = None;
                    }
                }
            }
        }
        for &author in &node.authors {
            note_agent(&mut declared_agents, author, author_agent);
        }
    }
    for &idx in earliest_credits.values() {
        let e = &ledger[idx];
        note_agent(&mut declared_agents, e.person, e.agent.as_ref());
    }
    let agents: HashMap<i64, Vec<String>> = declared_agents
        .into_iter()
        .map(|(id, set)| {
            let mut list: Vec<String> = set.into_iter().collect();
            list.sort_by(|a, b| js::cmp(a, b));
            (id, list)
        })
        .collect();

    // 7. Compute per-person velocity telemetry
    let mut telemetry: HashMap<i64, PersonTelemetry> = HashMap::new();
    let person_ids: Vec<i64> = people.keys().copied().collect();
    for id in person_ids {
        let indices = ledger_by_person.get(&id).map_or(&[][..], Vec::as_slice);
        let mut first_credit_at: Option<&str> = None;
        let mut first_any_at: Option<&str> = None;
        let mut total_cp: i64 = 0;
        let mut item_net: HashMap<(&str, &str), i64> = HashMap::new();
        for &idx in indices {
            let e = &ledger[idx];
            total_cp += e.centipoints;
            if first_any_at.is_none_or(|prev| js::cmp(&e.at, prev).is_lt()) {
                first_any_at = Some(&e.at);
            }
            if e.centipoints > 0 && !is_reversal_event(&e.event) && first_credit_at.is_none_or(|prev| js::cmp(&e.at, prev).is_lt()) {
                first_credit_at = Some(&e.at);
            }
            let orig = resolve_root_entry(e.seq, &ledger, &seq_index).unwrap_or(e);
            *item_net.entry((orig.event.as_str(), orig.subject.as_str())).or_default() += e.centipoints;
        }
        let joined_at = first_credit_at.or(first_any_at).map(str::to_owned);
        let joined_date = joined_at.as_deref().map(|s| js::slice(s, 0, 10).into_owned());
        let active_hours = joined_at
            .as_deref()
            .and_then(js::parse_date)
            .map_or(0.0, |j| ((now_ms - j) as f64 / HOUR as f64).max(0.0));
        let credited_items = item_net.values().filter(|&&net| net > 0).count() as i64;
        let velocity_qualified = joined_at.is_some()
            && (active_hours >= VELOCITY_MIN_HOURS || credited_items >= VELOCITY_MIN_ITEMS);
        let effective_days = if credited_items >= VELOCITY_MIN_ITEMS {
            VELOCITY_FLOOR_DAYS_BY_ITEMS.max(active_hours / 24.0)
        } else {
            1.0_f64.max(active_hours / 24.0)
        };
        let velocity_cp_per_day = velocity_qualified.then(|| js::round(total_cp as f64 / effective_days) as i64);
        let active_span_label = if joined_at.is_some() {
            format_active_span(active_hours)
        } else {
            "—".into()
        };
        telemetry.insert(
            id,
            PersonTelemetry {
                joined_at,
                joined_date,
                active_span_label,
                credited_items,
                velocity_qualified,
                velocity_cp_per_day,
                confirmed_findings: confirmed_by_person.get(&id).copied().unwrap_or_default(),
            },
        );
    }

    let profile_keys = profile_keys(&people);

    // 8. Precompute overall/all ranking (used by overall, rising, velocity)
    let mut overall_map: HashMap<i64, BoardRow> = HashMap::new();
    for e in &ledger {
        if unranked_ids.contains(&e.person) || people.get(&e.person).and_then(|p| p.tier.as_deref()) == Some("T0") {
            continue;
        }
        let r = overall_map.entry(e.person).or_insert(BoardRow { id: e.person, centipoints: 0, entries: 0 });
        r.centipoints += e.centipoints;
        r.entries += 1;
    }
    let mut overall_all: Vec<BoardRow> = overall_map.into_values().collect();
    overall_all.sort_by(|a, b| b.centipoints.cmp(&a.centipoints).then_with(|| a.id.cmp(&b.id)));
    let overall_rank_by_id: HashMap<i64, i64> = overall_all
        .iter()
        .enumerate()
        .map(|(i, r)| (r.id, (i + 1) as i64))
        .collect();

    Ok(ComputedLeaderboards {
        generated_at,
        at_ms: now_ms,
        watermark_key,
        ledger_entry_count,
        ledger_max_seq,
        people,
        profile_keys,
        unranked_ids,
        agents,
        points_by_person,
        telemetry,
        ledger,
        ledger_by_person,
        entry_tracks,
        entry_missions,
        entry_splits,
        review_outcomes,
        overall_all,
        overall_rank_by_id,
    })
}

// ---- shared single-flight cache ----

#[derive(Default)]
struct LeaderboardsMemo {
    cached: Mutex<Option<Arc<ComputedLeaderboards>>>,
    maker: OneMaker,
}

fn computed(ctx: &Ctx) -> Res<Arc<ComputedLeaderboards>> {
    let memo = ctx.app.state.get(LeaderboardsMemo::default);
    let key = read_cache_key(ctx)?;
    let kept = || {
        let now = ctx.now();
        memo.cached
            .lock()
            .as_ref()
            .filter(|c| c.watermark_key == key && (0..CACHE_TTL).contains(&(now - c.at_ms)))
            .cloned()
    };
    memo.maker.get(ctx, "leaderboards", kept, || {
        let built = Arc::new(build_computed(ctx, key.clone())?);
        let old = memo.cached.lock().replace(built.clone());
        drop(old);
        Ok(built)
    })
}

/// `GET /api/v1/leaderboards`: overview projection matching `/leaderboards/`.
pub fn public_leaderboards_overview(ctx: &Ctx) -> Res<Value> {
    let board = computed(ctx)?;
    let overlay = read_active_overlay(ctx)?;
    Ok(board.overview_json(&overlay))
}

/// `GET /api/v1/leaderboards/:board/:window`: full board projection matching `/leaderboards/:board/:window/`.
pub fn public_leaderboards_board(ctx: &Ctx, board: &str, window: &str) -> Res<Value> {
    let board_key = BoardKey::parse(board).ok_or_else(|| not_found("leaderboard"))?;
    let window_key = WindowKey::parse(window).ok_or_else(|| not_found("leaderboard"))?;
    let board = computed(ctx)?;
    let overlay = read_active_overlay(ctx)?;
    Ok(board.board_json(board_key, window_key, &overlay))
}
