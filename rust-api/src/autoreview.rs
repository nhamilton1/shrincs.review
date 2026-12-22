//! Automatic AI review and designation (ADR 0035). The API owns the queue, the hard budget, the designation and its
//! effect; a Lambda makes the model call.
//!
//! An import of main enqueues one job per object and content hash; the first import after enabling records the backlog
//! without queueing it (`backfill` queues that). A sweep dispatches: it reserves the per-item worst case against the day and
//! month caps, then invokes the Lambda asynchronously. The Lambda answers with a signed `auto-review.result` event
//! (`apply_result`): validate again, store the designation, settle the spend, audit, then settle the ledger and the tiers.
//!
//! Dispatch has no inline retry. An explicit transient refusal is eligible for the next sweep; a permanent
//! payload rejection fails without charging this attempt. ALERT auto-review-failed with kind "uncertain" means the Event
//! may have been accepted: leave it dispatched, count its reservation, and allow a late result until normal
//! expiry books the worst case. Only an operator can retry after expiry. This protects local accounting,
//! not exactly-once Lambda execution (asynchronous delivery can itself duplicate events).
//!
//! The runtime is `ctx.flags.auto_review`; None means off: nothing is queued, dispatched or invoked, and stored designations
//! keep their effect until a maintainer clears them. The Lambda client is an `Outbound` dependency, `autoReview.invoke`; there
//! is none yet (part 11).
use crate::attestations::{attestations_for_object, has_live_passing_attestation};
use crate::mirror_feedback::{MirrorFeedbackRow, mirror_feedback_rows_for_finding};
use crate::{
    audit::{AuditEntry, AuditInput, append_audit},
    checker::{
        auto_review::{Designation, designation_effect, designation_requires_confirmation, has_unverified_execution_caveat, is_execution_deliverable, is_proof_related, parse_auto_review_output},
        derive::{DeriveContext, classify_reviews, current_round, derive_finding, derive_node_status}, envelope::{envelope, new_boundary}, model::{FindingBundle, RecordFile, Records, RepoContent},
        text::locale_cmp,
    },
    context::{CallError, Ctx}, db::{bind, number}, graveyard_mission::promoted_misalignment_designations, js, people::refresh_all_tiers, settle::settle_ledger,
    tasks::{derive_ctx, derive_ctx_without_designations, memoized_reads}, util::{Error, MIN, Ms, Object, Res, invalid, iso, not_found, sha256},
};
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::{params, types::Value as Sql};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::{collections::{BTreeSet, HashMap, HashSet}, sync::{Arc, LazyLock, Weak}};

/// Hard billing caps aligned under the $1,000/month Bedrock budget (leaving a $200/month buffer): $2 per item,
/// $30 a day and $800 a month. `AUTO_REVIEW_ITEM_CAP_USD`, `AUTO_REVIEW_DAILY_CAP_USD` and
/// `AUTO_REVIEW_MONTHLY_CAP_USD` override positive finite values; invalid values keep these defaults.
pub const PER_ITEM_USD: f64 = 2.0;
pub const PER_DAY_USD: f64 = 30.0;
pub const PER_MONTH_USD: f64 = 800.0;
/// Default in-flight cap matching Lambda reserved_concurrency so async invocations never pile up into 20-min timeouts.
pub const DEFAULT_MAX_IN_FLIGHT: i64 = 20;
/// The auto-reviewer's panel, cheapest first (owner decision 2026-12-14). The Lambda's AUTO_REVIEW_MODELS wins.
pub const DEFAULT_AUTO_REVIEW_MODEL: &str = "global.amazon.ergo-1.0,global.xai.grok-4.7,global.moonshotai.kimi-k3.1";
/// Max jobs dispatched per sweep (bounded by the in-flight backpressure).
const DISPATCH_PER_SWEEP: f64 = 15.0;
/// Max serialized async Lambda Event payload size (AWS hard cap is 256 KiB; leave headroom).
const MAX_LAMBDA_EVENT_BYTES: usize = 240_000;
/// A dispatched job with no result after this long is failed (the Lambda timeout is 10 minutes).
const DISPATCH_TIMEOUT: Ms = 20 * MIN;
/// µUSD per USD.
pub const M: f64 = 1_000_000.0;

crate::row! {
    pub struct DesignationRow {
        pub object: String,
        /// "finding" | "object"
        pub kind: String,
        pub job: String,
        pub content_hash: String,
        pub verdict: String,
        pub severity: Option<String>,
        pub confidence: f64,
        pub duplicate_of: Option<String>,
        pub citations: String,
        pub reasoning: String,
        pub model: String,
        pub cost_micros: f64,
        pub effect: String,
        pub confirmed_by: Option<String>,
        pub confirmed_at: Option<String>,
        pub at: String,
        pub proof_related: i64,
        pub prover_verified_by: Option<String>,
        pub prover_verified_at: Option<String>,
        pub prover_evidence: Option<String>,
        /// Hash of the finding record the designation judged (`finding_content_hash`); None for objects and older rows.
        pub finding_hash: Option<String>,
    }
}

// ---------------------------------------------------------------- designation reads

pub fn designation_row(ctx: &Ctx, object: &str) -> Res<Option<DesignationRow>> {
    ctx.db.get("SELECT * FROM designations WHERE object = ?", [object])
}

/// Finding ID to its place in `repo.findings`: the first one with the ID, and the last one. TypeScript takes the first for
/// the claimed severity and the last for the hash.
struct FindingIndex(HashMap<String, (usize, usize)>);

fn finding_index(repo: &RepoContent) -> Arc<FindingIndex> {
    repo.memo.get(|| {
        let mut index: HashMap<String, (usize, usize)> = HashMap::new();
        for (i, b) in repo.findings.iter().enumerate() {
            index.entry(b.finding.id().to_owned()).and_modify(|at| at.1 = i).or_insert((i, i));
        }
        FindingIndex(index)
    })
}

/// `repo.findings.find((b) => b.finding.data.id === id)`.
fn bundle_of<'a>(repo: &'a RepoContent, id: &str) -> Option<&'a FindingBundle> {
    finding_index(repo).0.get(id).map(|(first, _)| &repo.findings[*first])
}

/// None when there is no such finding. `repo` is `ctx.repo.as_deref()` in most calls.
pub fn claimed_severity_of(repo: Option<&RepoContent>, object: &str) -> Option<String> {
    let repo = repo?;
    let (first, _) = *finding_index(repo).0.get(object)?;
    repo.findings[first].finding.str("claimed_severity").map(str::to_owned)
}

/// Hash of one record: `JSON.stringify([r.path, r.data, r.body])`.
pub fn hash_record(r: &RecordFile) -> String {
    let mut text = String::from("[");
    js::quote(&r.path, &mut text);
    text.push(',');
    js::write(&r.data, &mut text);
    text.push(',');
    js::quote(&r.body, &mut text);
    text.push(']');
    sha256(text)
}

/// Record hashes of findings and nodes, computed before the writer is taken (record text is pure content).
struct PreparedRecordHashes {
    findings: Box<[String]>,
    nodes: Box<[String]>,
}

pub fn prepare_content_for_autoreview(repo: &RepoContent) {
    repo.memo.set(PreparedRecordHashes {
        findings: repo.findings.iter().map(|b| hash_record(&b.finding)).collect::<Vec<_>>().into_boxed_slice(),
        nodes: repo.nodes.iter().map(|n| hash_record(n)).collect::<Vec<_>>().into_boxed_slice(),
    });
}

fn prepared_record_hashes(repo: &RepoContent) -> Arc<PreparedRecordHashes> {
    repo.memo.get(|| PreparedRecordHashes {
        findings: repo.findings.iter().map(|b| hash_record(&b.finding)).collect::<Vec<_>>().into_boxed_slice(),
        nodes: repo.nodes.iter().map(|n| hash_record(n)).collect::<Vec<_>>().into_boxed_slice(),
    })
}

/// Hash of a finding's own record (path, front matter, body), without its reviews: the content a designation judged.
pub fn finding_content_hash(b: &FindingBundle) -> String {
    hash_record(&b.finding)
}

#[derive(Default)]
struct FindingHashes(Mutex<HashMap<String, String>>);

/// `findingHashLookup(repo)(id)`: computed on first use per ID and kept with the content.
fn finding_hash(repo: Option<&RepoContent>, id: &str) -> Option<String> {
    let repo = repo?;
    let hashes = repo.memo.get(FindingHashes::default);
    if let Some(h) = hashes.0.lock().get(id) {
        return Some(h.clone());
    }
    let (_, last) = *finding_index(repo).0.get(id)?;
    let h = match repo.memo.peek::<PreparedRecordHashes>() {
        Some(prepared) => prepared.findings.get(last).cloned(),
        None => None,
    }.unwrap_or_else(|| finding_content_hash(&repo.findings[last]));
    hashes.0.lock().insert(id.to_owned(), h.clone());
    Some(h)
}

impl DesignationRow {
    fn designation(&self, execution_verified: bool) -> Designation {
        Designation {
            object: self.object.clone(), verdict: self.verdict.clone(), severity: self.severity.clone(), duplicate_of: self.duplicate_of.clone(), effect: self.effect.clone(),
            confirmed: self.confirmed_by.is_some(), at: self.at.clone(), accepted_since: None, proof_related: self.proof_related == 1,
            prover_verified: self.prover_verified_by.is_some(), confidence: Some(self.confidence), unverified_execution: Some(has_unverified_execution_caveat(&self.reasoning)),
            execution_verified: execution_verified.then_some(true),
        }
    }
    /// `rowNeedsConfirmation`.
    pub fn needs_confirmation(&self, claimed_severity: Option<&str>, execution_verified: bool) -> bool {
        let effective_effect = if self.kind == "object" && execution_verified && is_execution_deliverable(&self.object) {
            designation_effect(&self.kind, self.severity.as_deref(), &self.verdict, Some(&self.object), claimed_severity, Some(self.confidence), Some(&self.reasoning), true)
        } else {
            &self.effect
        };
        let mut d = self.designation(execution_verified);
        d.effect = effective_effect.into();
        designation_requires_confirmation(&d, claimed_severity)
    }
    /// `rowToDesignation`: None when the finding has changed since it was judged.
    fn to_designation(&self, repo: Option<&RepoContent>, execution_verified: bool) -> Option<Designation> {
        if self.kind == "finding" && let Some(judged) = self.finding_hash.as_ref().filter(|h| !h.is_empty())
            && finding_hash(repo, &self.object).is_some_and(|now| now != *judged)
        {
            return None;
        }
        let mut d = self.designation(execution_verified);
        let needs_confirm = self.needs_confirmation(claimed_severity_of(repo, &self.object).as_deref(), execution_verified);
        d.effect = if needs_confirm {
            "provisional".into()
        } else if execution_verified && self.effect == "provisional" {
            "decides".into()
        } else {
            self.effect.clone()
        };
        Some(d)
    }
}

/// The designations as they were when the lookup was made.
pub struct DesignationLookup {
    rows: HashMap<String, DesignationRow>,
    promoted: IndexMap<String, Designation>,
    execution_verified: HashSet<String>,
    repo: Option<Arc<RepoContent>>,
}

impl DesignationLookup {
    pub fn get(&self, id: &str) -> Option<Designation> {
        match self.rows.get(id) {
            Some(r) => r.to_designation(self.repo.as_deref(), self.execution_verified.contains(&r.object)),
            None => self.promoted.get(id).cloned(),
        }
    }
}

fn row_execution_verified(ctx: &Ctx, r: &DesignationRow) -> Res<bool> {
    if r.kind == "object" && is_execution_deliverable(&r.object) {
        has_live_passing_attestation(ctx, &r.object, "crosstest", Some(&r.content_hash))
    } else {
        Ok(false)
    }
}

/// For `DeriveContext::designation`. Pass `include_promoted_misalignments: false` for ledger settlement guardrail amnesty.
/// `repo` (default `ctx.repo.as_ref()`) is the content being derived: a finding designation bound to a finding hash applies only
/// while that finding's record still hashes the same. An author who amends the finding (for example its
/// `claimed_severity`) after the designation cannot change how the earlier judgement applies; the amended content
/// re-queues the automatic review (its content hash changed) and the next designation is bound to the new record.
/// Rows without a finding hash (objects, designations from before the hash was recorded) apply as before.
pub fn designation_lookup(ctx: &Ctx, include_promoted_misalignments: bool, repo: Option<&Arc<RepoContent>>) -> Res<DesignationLookup> {
    let rows_vec = ctx.db.all::<DesignationRow>("SELECT * FROM designations", [])?;
    let mut execution_verified = HashSet::new();
    for r in &rows_vec {
        if row_execution_verified(ctx, r)? {
            execution_verified.insert(r.object.clone());
        }
    }
    Ok(DesignationLookup {
        rows: rows_vec.into_iter().map(|r| (r.object.clone(), r)).collect(),
        promoted: if include_promoted_misalignments { promoted_misalignment_designations(ctx)? } else { IndexMap::new() },
        execution_verified,
        repo: repo.cloned(),
    })
}

/// Merged effective checker designations from `designations` plus non-overridden promoted misalignments.
pub fn effective_designations(ctx: &Ctx) -> Res<Vec<Designation>> {
    let rows = ctx.db.all::<DesignationRow>("SELECT * FROM designations ORDER BY object", [])?;
    let seen: HashSet<&str> = rows.iter().map(|r| r.object.as_str()).collect();
    let mut out: Vec<Designation> = Vec::with_capacity(rows.len());
    for r in &rows {
        let exec_verified = row_execution_verified(ctx, r)?;
        if let Some(d) = r.to_designation(ctx.repo.as_deref(), exec_verified) {
            out.push(d);
        }
    }
    out.extend(promoted_misalignment_designations(ctx)?.into_values().filter(|d| !seen.contains(d.object.as_str())));
    out.sort_by(|a, b| locale_cmp(&a.object, &b.object));
    Ok(out)
}

/// Cheap fingerprint of live designations and promoted misalignments for Knowledge Atlas cache invalidation.
pub fn designations_fingerprint(ctx: &Ctx) -> Res<String> {
    let part = |sql: &str| -> Res<String> {
        let (n, latest) = ctx.db.get::<(i64, Option<String>)>(sql, [])?.unwrap_or_default();
        Ok(format!("{n}:{}", latest.unwrap_or_default()))
    };
    let designations = part("SELECT COUNT(*) AS n, MAX(COALESCE(confirmed_at, prover_verified_at, at)) AS latest FROM designations")?;
    let promoted = part("SELECT COUNT(*) AS n, MAX(COALESCE(promoted_at, decided_at, created_at)) AS latest FROM misalignments WHERE state = 'promoted'")?;
    Ok(format!("{designations}|{promoted}"))
}

/// Public shape (API, MCP, snapshot, site). `publicDesignation(undefined)` is null: map over the row.
pub fn public_designation(r: &DesignationRow, claimed_severity: Option<&str>, execution_verified: bool) -> Res<Value> {
    let set = |v: &Option<String>| v.as_ref().is_some_and(|v| !v.is_empty());
    let needs_confirm = r.needs_confirmation(claimed_severity, execution_verified);
    let effect = if needs_confirm { "provisional" } else if execution_verified && r.effect == "provisional" { "decides" } else { &r.effect };
    let advisory = r.proof_related == 1 && !set(&r.prover_verified_by);
    let status = if advisory { "advisory" } else if effect != "provisional" { "decided" } else if set(&r.confirmed_by) { "confirmed" } else { "provisional" };
    let citations = js::parse(&r.citations).ok_or_else(|| Error::Internal(format!("designation {}: citations are not JSON", r.object)))?;
    Ok(json!({
        "object": r.object, "kind": r.kind, "verdict": r.verdict, "severity": r.severity, "confidence": js::num(r.confidence), "duplicate_of": r.duplicate_of,
        "citations": citations, "reasoning": r.reasoning, "model": r.model, "cost_usd": js::num(r.cost_micros / M), "effect": effect, "status": status,
        "confirmed_by": r.confirmed_by, "confirmed_at": r.confirmed_at, "at": r.at, "automatic": true, "advisory": advisory, "proof_related": r.proof_related == 1,
        "prover_verification": set(&r.prover_verified_by).then(|| json!({ "by": r.prover_verified_by, "at": r.prover_verified_at, "evidence": r.prover_evidence })),
    }))
}

pub fn all_designations(ctx: &Ctx) -> Res<Vec<Value>> {
    let rows = ctx.db.all::<DesignationRow>("SELECT * FROM designations ORDER BY object", [])?;
    rows.iter().map(|r| {
        let exec_verified = row_execution_verified(ctx, r)?;
        public_designation(r, claimed_severity_of(ctx.repo.as_deref(), &r.object).as_deref(), exec_verified)
    }).collect()
}

/// `{ queued, backlog }` of `enqueueFromImport`.
#[derive(Clone, Copy, Debug, Default)]
pub struct Enqueued {
    pub queued: i64,
    pub backlog: i64,
}

// ---------------------------------------------------------------- designation writes

struct DesignationUpsert<'a> {
    object: &'a str,
    kind: &'a str,
    job: &'a str,
    content_hash: &'a str,
    verdict: &'a str,
    severity: Sql,
    confidence: f64,
    duplicate_of: Sql,
    citations: String,
    reasoning: &'a str,
    model: &'a str,
    cost_micros: f64,
    effect: &'a str,
    at: &'a str,
    proof_related: bool,
    finding_hash: Option<&'a str>,
}

/// Insert or update a designation. A maintainer's confirmation survives a later automatic review of the same item
/// (its content hash changed, for example when a review of it merged) as long as that review reaches the same verdict,
/// severity and effect. A different verdict or severity drops it, and a maintainer has to confirm again. The live path
/// and the audit replay share this rule, so a rebuilt database agrees with the running one.
///
/// `at` follows the same rule: a re-review that reaches the same verdict, severity and effect keeps the original `at`.
/// Reviews merged after a designation re-queue the automatic review; if each unchanged re-designation moved `at` past
/// them, no review could ever be "created after the designation" and peer overturns would never count.
fn upsert_designation(ctx: &Ctx, d: DesignationUpsert) -> Res {
    ctx.db.run(
        "INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related, finding_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
    ON CONFLICT(object) DO UPDATE SET
      kind=excluded.kind,
      job=excluded.job,
      content_hash=excluded.content_hash,
      verdict=excluded.verdict,
      severity=excluded.severity,
      confidence=excluded.confidence,
      duplicate_of=excluded.duplicate_of,
      citations=excluded.citations,
      reasoning=excluded.reasoning,
      model=excluded.model,
      cost_micros=excluded.cost_micros,
      effect=excluded.effect,
      confirmed_by=CASE WHEN designations.verdict IS excluded.verdict AND designations.severity IS excluded.severity AND designations.effect IS excluded.effect THEN designations.confirmed_by ELSE NULL END,
      confirmed_at=CASE WHEN designations.verdict IS excluded.verdict AND designations.severity IS excluded.severity AND designations.effect IS excluded.effect THEN designations.confirmed_at ELSE NULL END,
      at=CASE WHEN designations.verdict IS excluded.verdict AND designations.severity IS excluded.severity AND designations.effect IS excluded.effect THEN designations.at ELSE excluded.at END,
      proof_related=excluded.proof_related,
      finding_hash=excluded.finding_hash,
      prover_verified_by=CASE WHEN (designations.finding_hash IS NOT NULL AND designations.finding_hash = excluded.finding_hash) OR (designations.finding_hash IS NULL AND excluded.finding_hash IS NULL AND designations.content_hash = excluded.content_hash) THEN designations.prover_verified_by ELSE NULL END,
      prover_verified_at=CASE WHEN (designations.finding_hash IS NOT NULL AND designations.finding_hash = excluded.finding_hash) OR (designations.finding_hash IS NULL AND excluded.finding_hash IS NULL AND designations.content_hash = excluded.content_hash) THEN designations.prover_verified_at ELSE NULL END,
      prover_evidence=CASE WHEN (designations.finding_hash IS NOT NULL AND designations.finding_hash = excluded.finding_hash) OR (designations.finding_hash IS NULL AND excluded.finding_hash IS NULL AND designations.content_hash = excluded.content_hash) THEN designations.prover_evidence ELSE NULL END",
        params![
            d.object, d.kind, d.job, d.content_hash, d.verdict, d.severity, number(d.confidence), d.duplicate_of, d.citations, d.reasoning, d.model, number(d.cost_micros), d.effect,
            d.at, d.proof_related, d.finding_hash,
        ],
    ).map(drop)
}

// ---------------------------------------------------------------- runtime

/// Per item, per day and per month caps in USD.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AutoReviewLimits {
    pub per_item_usd: f64,
    pub per_day_usd: f64,
    pub per_month_usd: f64,
}

impl Default for AutoReviewLimits {
    fn default() -> Self {
        Self { per_item_usd: PER_ITEM_USD, per_day_usd: PER_DAY_USD, per_month_usd: PER_MONTH_USD }
    }
}

impl AutoReviewLimits {
    pub fn to_json(&self) -> Value {
        json!({ "perItemUsd": js::num(self.per_item_usd), "perDayUsd": js::num(self.per_day_usd), "perMonthUsd": js::num(self.per_month_usd) })
    }
}

/// `autoReviewEnabled(env)`: the configuration a process with these environment variables would start with.
#[derive(Clone, Debug, PartialEq)]
pub struct AutoReviewSettings {
    pub function_name: String,
    pub model: String,
    pub max_in_flight: f64,
    pub limits: AutoReviewLimits,
}

/// The process environment, by name.
pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// A positive finite USD cap from `env(name)`, else `fallback` (also for empty, NaN, infinite, sub-micro, <= 0 or overflow values).
pub fn cap_from_env(env: Env, name: &str, fallback: f64) -> f64 {
    let Some(raw) = env(name) else { return fallback };
    match raw.trim().parse::<f64>() {
        Ok(v) if v.is_finite() && v > 0.0 && v <= 1_000_000.0 && (v * M).is_finite() && js::round(v * M) >= 1.0 => v,
        _ => fallback,
    }
}

/// The configured hard caps (`AUTO_REVIEW_*_CAP_USD`), falling back to the safe defaults.
pub fn limits_from_env(env: Env) -> AutoReviewLimits {
    AutoReviewLimits {
        per_item_usd: cap_from_env(env, "AUTO_REVIEW_ITEM_CAP_USD", PER_ITEM_USD),
        per_day_usd: cap_from_env(env, "AUTO_REVIEW_DAILY_CAP_USD", PER_DAY_USD),
        per_month_usd: cap_from_env(env, "AUTO_REVIEW_MONTHLY_CAP_USD", PER_MONTH_USD),
    }
}

pub fn auto_review_enabled(env: Env) -> Option<AutoReviewSettings> {
    let set = |key: &str| env(key).map(|v| js::trim(&v).to_owned()).filter(|v| !v.is_empty());
    if env("AUTO_REVIEW").as_deref() == Some("0") {
        return None;
    }
    let function_name = set("AUTO_REVIEW_FUNCTION_NAME")?;
    let parsed = env("AUTO_REVIEW_MAX_IN_FLIGHT").map_or(f64::NAN, |v| js::to_number(&v));
    let max_in_flight = if parsed.is_finite() && parsed >= 1.0 { parsed.floor() } else { DEFAULT_MAX_IN_FLIGHT as f64 };
    let model = set("AUTO_REVIEW_MODELS").or_else(|| set("AUTO_REVIEW_MODEL")).unwrap_or_else(|| DEFAULT_AUTO_REVIEW_MODEL.into());
    Some(AutoReviewSettings { function_name, model, max_in_flight, limits: limits_from_env(env) })
}

/// `ctx.autoReview`.
pub fn runtime(ctx: &Ctx) -> Option<&Value> {
    ctx.flags.auto_review.as_ref().filter(|v| !v.is_null())
}

fn runtime_text<'a>(ctx: &'a Ctx, key: &str) -> Option<&'a str> {
    runtime(ctx)?.get(key)?.as_str()
}

/// `ctx.autoReview?.model ?? DEFAULT_AUTO_REVIEW_MODEL`.
fn model(ctx: &Ctx) -> &str {
    runtime_text(ctx, "model").unwrap_or(DEFAULT_AUTO_REVIEW_MODEL)
}

/// `ctx.autoReview?.limits ?? AUTO_REVIEW_LIMITS`.
pub fn limits(ctx: &Ctx) -> Value {
    runtime(ctx).and_then(|r| r.get("limits")).filter(|l| !l.is_null()).cloned()
        .unwrap_or_else(|| json!({ "perItemUsd": js::num(PER_ITEM_USD), "perDayUsd": js::num(PER_DAY_USD), "perMonthUsd": js::num(PER_MONTH_USD) }))
}

/// Validated auto-review budget limits in USD; non-numeric / `null` overrides fall back to defaults instead of `$0`.
#[derive(Clone, Copy, Debug)]
pub struct ResolvedLimits {
    pub per_item_usd: f64,
    pub per_day_usd: f64,
    pub per_month_usd: f64,
}

fn finite_num(v: Option<&Value>, allow_zero: bool, default: f64) -> f64 {
    match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() && (if allow_zero { f >= 0.0 } else { f > 0.0 }) => f,
            _ => default,
        },
        _ => default,
    }
}

pub fn limits_resolved(ctx: &Ctx) -> ResolvedLimits {
    let l = limits(ctx);
    ResolvedLimits {
        per_item_usd: finite_num(l.get("perItemUsd"), false, PER_ITEM_USD),
        per_day_usd: finite_num(l.get("perDayUsd"), true, PER_DAY_USD),
        per_month_usd: finite_num(l.get("perMonthUsd"), true, PER_MONTH_USD),
    }
}

/// Active auto-review budget cap (`"month-cap"` or `"day-cap"`) when auto-review is enabled and cannot fit one item.
pub fn active_budget_cap(ctx: &Ctx, now: Ms) -> Res<Option<&'static str>> {
    if runtime(ctx).is_none() {
        return Ok(None);
    }
    budget_check(ctx, js::round(limits_resolved(ctx).per_item_usd * M), now)
}

/// One line for the operator's log. The server prints it.
fn log(ctx: &Ctx, marker: &str, detail: &Value) {
    ctx.tell("autoReview", "log", &[format!("ALERT {marker} {}", js::stringify(detail)).into()]);
}

/// `ctx.autoReview?.[hook]?.(...)`: the server sets the flag of a hook it serves (`onResult`, `scheduleResettle`).
fn hook(ctx: &Ctx, name: &str, args: &[Value]) -> bool {
    let wired = runtime(ctx).is_some_and(|r| js::truthy(r.get(name)));
    if wired {
        ctx.tell("autoReview", name, args);
    }
    wired
}

// ---------------------------------------------------------------- enqueue

/// Swarm reviews of the current round that count, by ID.
fn counted_swarm_reviews(b: &FindingBundle, dctx: &DeriveContext) -> Res<Records> {
    let classified = classify_reviews(b.finding.id(), &b.finding.authors(), &b.reviews, current_round(b), dctx)?;
    let counted: HashSet<String> = classified.into_iter().filter(|r| r.counted).map(|r| r.id).collect();
    let mut out: Records = b.reviews.iter().filter(|r| counted.contains(r.id())).cloned().collect();
    out.sort_by(|a, b| locale_cmp(a.id(), b.id()));
    Ok(out)
}

fn hash_finding_with_reviews(b: &FindingBundle, reviews: &Records) -> String {
    if reviews.is_empty() {
        return hash_record(&b.finding);
    }
    let record = |r: &RecordFile, text: &mut String| {
        js::quote(&r.path, text);
        text.push(',');
        js::write(&r.data, text);
        text.push(',');
        js::quote(&r.body, text);
    };
    let mut text = String::from("[");
    record(&b.finding, &mut text);
    text.push_str(",[");
    for (i, r) in reviews.iter().enumerate() {
        text.push_str(if i > 0 { ",[" } else { "[" });
        record(r, &mut text);
        text.push(']');
    }
    text.push_str("]]");
    sha256(text)
}

struct Candidate {
    kind: &'static str,
    object: String,
    hash: String,
    /// Still open for review (in-review finding, draft node). Decided items are recorded but not reviewed.
    open: bool,
}

fn candidates(ctx: &Ctx, repo: &RepoContent) -> Res<Vec<Candidate>> {
    let min_swarm = ctx.policy.number(&["quorum", "auto_review_min_swarm_reviews"], 0.0);
    // One context for the whole pass: it only reads, so the people and lease lookups behind it cannot change midway.
    let base = memoized_reads(derive_ctx_without_designations(ctx, ctx.repo.as_ref()));
    let dctx = DeriveContext { require_final_auto_review: min_swarm > 0.0, ..base.clone() };
    let hashes = prepared_record_hashes(repo);
    let mut out = vec![];
    for (i, b) in repo.findings.iter().enumerate() {
        let outcome = derive_finding(b, &dctx)?;
        let state = outcome.state.as_str();
        let open = ["in-review", "reopened", "contested", "escalated-review"].contains(&state);
        // The same counted reviews as `counted_swarm_reviews(b, &base)`, without classifying every review twice.
        let swarm = if b.reviews.is_empty() {
            Vec::new()
        } else {
            let counted: FxHashSet<&str> = outcome.reviews.iter().filter(|r| r.counted).map(|r| r.id.as_str()).collect();
            let mut reviews: Records = b.reviews.iter().filter(|r| counted.contains(r.id())).cloned().collect();
            reviews.sort_by(|a, b| locale_cmp(a.id(), b.id()));
            reviews
        };
        // Owner decision 2026-12-13: for findings, wait until at least `auto_review_min_swarm_reviews` (2) counted
        // independent swarm reviews have merged before enqueueing Claude to review the cumulative reviews and classify.
        if min_swarm > 0.0 && open && (swarm.len() as f64) < min_swarm {
            continue;
        }
        let hash = if swarm.is_empty() {
            hashes.findings.get(i).cloned().unwrap_or_else(|| hash_record(&b.finding))
        } else {
            hash_finding_with_reviews(b, &swarm)
        };
        out.push(Candidate { kind: "finding", object: b.finding.id().to_owned(), hash, open });
    }
    let mut by_subject: FxHashMap<&str, Records> = FxHashMap::default();
    for r in &repo.reviews {
        if let Some(subject) = r.str("subject") {
            by_subject.entry(subject).or_default().push(r.clone());
        }
    }
    for (i, n) in repo.nodes.iter().enumerate() {
        let Some(id) = n.str("id") else { continue };
        let status = derive_node_status(n, by_subject.get(id).map_or(&[][..], Vec::as_slice), &dctx, &[], &[])?;
        let hash = hashes.nodes.get(i).cloned().unwrap_or_else(|| hash_record(n));
        out.push(Candidate { kind: "object", object: id.to_owned(), hash, open: status == "draft" });
    }
    Ok(out)
}

const INSERT_JOB: &str = "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)";

/// Called by `import_repo` when auto review is configured, inside a transaction. New or changed open items are queued; on the
/// first import after enabling, everything is recorded as `backlog` (queued only by an explicit backfill). `ctx.repo` is already `repo`.
pub fn enqueue_from_import(ctx: &Ctx, repo: &RepoContent, request_id: &str) -> Res<Enqueued> {
    let mut out = Enqueued::default();
    if runtime(ctx).is_none() {
        return Ok(out);
    }
    let list = candidates(ctx, repo)?;
    let now = ctx.now_iso();
    ctx.db.tx(|| {
        // One read of the existing (object, content_hash) pairs instead of one point query per finding and node.
        let mut existing: FxHashMap<Box<str>, FxHashSet<Box<str>>> = FxHashMap::default();
        for (object, hash) in ctx.db.all::<(String, String)>("SELECT object, content_hash FROM auto_review_jobs", [])? {
            existing.entry(object.into_boxed_str()).or_default().insert(hash.into_boxed_str());
        }
        let first = existing.is_empty();
        for c in list {
            if existing.get(c.object.as_str()).is_some_and(|hashes| hashes.contains(c.hash.as_str())) {
                continue;
            }
            let state = if !c.open { "skipped" } else if first { "backlog" } else { "queued" };
            if !first {
                // Any newer content hash (open or closed) supersedes older still-queued reviews of the same object.
                // Remove unstarted zero-spend rows so reverting to an earlier hash can still be queued cleanly;
                // retain rows with recorded attempts/spend as `skipped` so spend accounting stays exact.
                ctx.db.run(
                    "DELETE FROM auto_review_jobs WHERE kind = ? AND object = ? AND state = 'queued' AND attempts = 0 AND actual_micros = 0",
                    params![c.kind, c.object],
                )?;
                ctx.db.run(
                    "UPDATE auto_review_jobs SET state = 'skipped', updated_at = ? WHERE kind = ? AND object = ? AND state = 'queued'",
                    params![now, c.kind, c.object],
                )?;
            }
            let id = format!("ARJ-{}", ctx.random_uuid());
            ctx.db.run(INSERT_JOB, params![id, c.kind, c.object, c.hash, state, now, now])?;
            existing.entry(c.object.clone().into_boxed_str()).or_default().insert(c.hash.clone().into_boxed_str());
            match state {
                "queued" => {
                    out.queued += 1;
                    append_audit(ctx, AuditInput {
                        at: now.clone(), actor: "system:auto-review".into(), op: "auto-review.enqueue", object: c.object, new_state: Some("queued".into()), request_id: request_id.into(),
                        data: json!({ "job": id, "kind": c.kind, "content_hash": c.hash }), ..Default::default()
                    })?;
                }
                "backlog" => out.backlog += 1,
                _ => {}
            }
        }
        Ok(())
    })?;
    Ok(out)
}

/// `shrincs-admin auto-review backfill [--kind finding|object] [--dry-run]`: queue backlog and never-seen open items.
pub fn backfill(ctx: &Ctx, kind: Option<&str>, dry_run: bool, actor: &str, request_id: &str) -> Res<Value> {
    let object = kind.unwrap_or("all");
    let kind = kind.filter(|k| !k.is_empty());
    if kind.is_some_and(|k| k != "finding" && k != "object") {
        return invalid("kind must be finding or object");
    }
    let Some(repo) = &ctx.repo else { return invalid("no content imported yet") };
    let mut list = vec![];
    for c in candidates(ctx, repo)? {
        if !c.open || kind.is_some_and(|k| k != c.kind) {
            continue;
        }
        let state = ctx.db.get::<String>("SELECT state FROM auto_review_jobs WHERE object = ? AND content_hash = ?", [&c.object, &c.hash])?;
        if state.is_some_and(|s| s != "backlog") || designation_row(ctx, &c.object)?.is_some_and(|d| d.content_hash == c.hash) {
            continue;
        }
        list.push(c);
    }
    let ids: Vec<&str> = list.iter().map(|c| c.object.as_str()).collect();
    if dry_run {
        return Ok(json!({ "would_queue": ids, "queued": 0, "dry_run": true }));
    }
    let now = ctx.now_iso();
    ctx.db.tx(|| {
        for c in &list {
            // Drawn also when the row exists.
            let id = format!("ARJ-{}", ctx.random_uuid());
            let queued = ctx.db.run("UPDATE auto_review_jobs SET state = 'queued', updated_at = ? WHERE object = ? AND content_hash = ? AND state = 'backlog'", [&now, &c.object, &c.hash])?;
            if queued == 0 {
                ctx.db.run(INSERT_JOB, params![id, c.kind, c.object, c.hash, "queued", now, now])?;
            }
        }
        append_audit(ctx, AuditInput {
            at: now.clone(), actor: actor.into(), op: "auto-review.backfill", object: object.into(), new_state: Some("queued".into()), request_id: request_id.into(),
            data: json!({ "count": list.len(), "objects": ids[..ids.len().min(200)] }), ..Default::default()
        }).map(drop)
    })?;
    Ok(json!({ "would_queue": ids, "queued": list.len(), "dry_run": false }))
}

// ---------------------------------------------------------------- budget

/// In µUSD. A dispatched job counts with its reservation.
#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct Spend {
    #[serde(serialize_with = "js::serialize_num")]
    pub day_micros: f64,
    #[serde(serialize_with = "js::serialize_num")]
    pub month_micros: f64,
}

pub fn spend(ctx: &Ctx, now: Ms) -> Res<Spend> {
    let day = js::utc_day(now);
    let sum = |column: &str, value: &str| -> Res<f64> {
        let sql = format!("SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE {column} = ?");
        Ok(ctx.db.get::<Option<f64>>(&sql, [value])?.flatten().unwrap_or(0.0))
    };
    Ok(Spend { day_micros: sum("day", &day)?, month_micros: sum("month", &day[..day.len() - 3])? })
}

/// Why `per_item` µUSD do not fit: "month-cap" or "day-cap".
/// Refuses cleanly when the remaining day or month budget cannot cover `per_item` so jobs stay `queued`
/// instead of being dispatched with a tiny clamped budget that causes terminal `auto-review-failed`.
pub fn budget_check(ctx: &Ctx, per_item: f64, now: Ms) -> Res<Option<&'static str>> {
    let (l, s) = (limits_resolved(ctx), spend(ctx, now)?);
    let month_cap = l.per_month_usd * M;
    let day_cap = l.per_day_usd * M;
    Ok(if s.month_micros + per_item > month_cap {
        Some("month-cap")
    } else if s.day_micros + per_item > day_cap {
        Some("day-cap")
    } else {
        None
    })
}

/// The per-item budget when it fits inside the remaining day and month caps, or the cap that cannot fit it.
fn item_budget(ctx: &Ctx, per_item: f64, now: Ms) -> Res<Result<f64, &'static str>> {
    match budget_check(ctx, per_item, now)? {
        Some(refused) => Ok(Err(refused)),
        None => Ok(Ok(per_item)),
    }
}

// ---------------------------------------------------------------- job payload

crate::row! {
    pub struct JobRow {
        pub id: String,
        pub kind: String,
        pub object: String,
        pub content_hash: String,
        /// "backlog" | "queued" | "dispatched" | "done" | "skipped" | "auto-review-failed"
        pub state: String,
        pub reserved_micros: f64,
        pub actual_micros: f64,
        pub day: Option<String>,
        pub month: Option<String>,
        pub error: Option<String>,
        pub created_at: String,
        pub updated_at: String,
        pub attempts: i64,
        /// Hash of the finding record alone (`finding_content_hash`) as sent at the latest dispatch; None for objects and older rows.
        pub finding_hash: Option<String>,
    }
}

fn items(v: Option<&Value>) -> impl Iterator<Item = &Value> {
    v.and_then(Value::as_array).into_iter().flatten()
}

fn first_author(r: &RecordFile) -> Option<i64> {
    js::integer(r.get("authors").and_then(|a| a.get(0)))
}

/// Page numbers mentioned in a PDF pin's `symbol` (`"(pp. 7-8, 12)"`, `"p. 109"`), as a sorted comma-separated list.
fn page_hints_for_pdf(symbol: &str) -> Option<String> {
    static HINT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:pp?|pages?)\.?\s*(\d+(?:\s*[-\x{2013}\x{2014}]\s*\d+)?(?:\s*(?:,|and|;)\s*\d+(?:\s*[-\x{2013}\x{2014}]\s*\d+)?)*)").unwrap()
    });
    static RANGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d+)(?:\s*[-\x{2013}\x{2014}]\s*(\d+))?").unwrap());
    let mut pages = std::collections::BTreeSet::new();
    for caps in HINT.captures_iter(symbol) {
        let list = caps[1].to_owned();
        for m in RANGE.captures_iter(&list) {
            let Some(a) = m[1].parse::<i64>().ok() else { continue };
            let b = m.get(2).and_then(|x| x.as_str().parse::<i64>().ok()).unwrap_or(a);
            if a < 1 || b < a { continue; }
            for p in a..=b.min(a + 200) {
                pages.insert(p);
                if pages.len() >= 200 { break; }
            }
            if pages.len() >= 200 { break; }
        }
    }
    (!pages.is_empty()).then(|| pages.into_iter().map(|p| p.to_string()).collect::<Vec<_>>().join(","))
}

fn citations_for(repo: &RepoContent, r: &RecordFile) -> Vec<Value> {
    let pins: HashMap<&str, &RecordFile> = repo.pins.iter().map(|p| (p.id(), p.as_ref())).collect();
    let (mut seen, mut out) = (HashSet::new(), vec![]);
    for c in items(r.get("pins")) {
        let text = |k: &str| c.get(k).and_then(Value::as_str);
        let (Some(pin), Some(path), lines) = (text("pin").filter(|p| !p.is_empty()), text("path"), text("lines")) else { continue };
        let Some(p) = pins.get(pin) else { continue };
        if !seen.insert((pin, path, lines.unwrap_or(""))) {
            continue;
        }
        let mut citation = Object::new();
        citation.insert("pin".into(), pin.into());
        for key in ["repo", "commit"] {
            if let Some(v) = p.get(key) {
                citation.insert(key.into(), v.clone());
            }
        }
        citation.insert("path".into(), path.into());
        if let Some(lines) = lines {
            citation.insert("lines".into(), lines.into());
        }
        if path.to_ascii_lowercase().ends_with(".pdf")
            && let Some(pages) = text("symbol").and_then(page_hints_for_pdf)
        {
            citation.insert("pages".into(), pages.into());
        }
        out.push(citation.into());
    }
    out.truncate(20);
    out
}

/// Finding IDs are allocated in order, so a lower number is an earlier finding.
fn finding_number(id: &str) -> Option<u64> {
    let n = id.strip_prefix("FND-")?;
    (n.len() >= 6 && n.bytes().all(|b| b.is_ascii_digit())).then(|| n.parse().ok()).flatten()
}

/// A finding can only be a duplicate of an earlier one. Without this rule two findings could each be marked a
/// duplicate of the other and neither would stand (FND-000331 and FND-000443, 2026-12-12).
pub fn is_earlier_finding(target: &str, own: &str) -> bool {
    finding_number(target).zip(finding_number(own)).is_some_and(|(a, b)| a < b)
}

const NEIGHBOUR_STOPWORDS: &[&str] = &[
    "about", "after", "also", "because", "been", "before", "being", "between", "both", "claim", "could", "does",
    "each", "finding", "from", "have", "into", "issue", "just", "made", "make", "more", "most", "must", "only",
    "other", "over", "same", "should", "shrincs", "some", "such", "than", "that", "their", "them", "then",
    "there", "these", "they", "this", "those", "through", "under", "used", "using", "very", "when", "where",
    "which", "while", "will", "with", "without", "would",
];

fn tokens(s: &str) -> BTreeSet<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit())
        .filter(|w| w.len() > 3 && NEIGHBOUR_STOPWORDS.binary_search(w).is_err())
        .map(str::to_owned)
        .collect()
}

fn record_targets(r: &RecordFile) -> HashSet<String> {
    r.get("targets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn record_pin_paths(r: &RecordFile) -> HashSet<(String, String)> {
    r.get("pins")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|p| Some((p.get("pin")?.as_str()?.to_owned(), p.get("path")?.as_str()?.to_owned())))
        .collect()
}

fn set_jaccard<T: Eq + std::hash::Hash>(a: &HashSet<T>, b: &HashSet<T>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.iter().filter(|x| b.contains(*x)).count();
    if inter == 0 {
        return 0.0;
    }
    let union = a.len() + b.len() - inter;
    inter as f64 / union.max(1) as f64
}

/// `String(v ?? "")`.
fn text_of(r: &RecordFile, key: &str) -> String {
    r.get(key).filter(|v| !v.is_null()).map_or_else(String::new, |v| js::string_of(Some(v)))
}

/// What `neighbours` compares of a finding. Made once per content.
struct NeighbourEntry {
    id: String,
    num: Option<u64>,
    author: Option<i64>,
    text: String,
    tokens: BTreeSet<String>,
    targets: HashSet<String>,
    pins: HashSet<(String, String)>,
}

/// Pure-content neighbour features and inverted posting lists, built once per `RepoContent`.
struct NeighbourIndex {
    entries: Vec<Arc<NeighbourEntry>>,
    by_token: FxHashMap<String, Vec<usize>>,
    by_target: FxHashMap<String, Vec<usize>>,
    by_pin: FxHashMap<(String, String), Vec<usize>>,
}

impl NeighbourIndex {
    /// One entry for each of `repo.findings`, in their order, with inverted indexes so `neighbours()`
    /// only visits candidates sharing at least one token, target, or pinned path.
    fn of(repo: &RepoContent) -> NeighbourIndex {
        let mut entries = Vec::with_capacity(repo.findings.len());
        let mut by_token: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        let mut by_target: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        let mut by_pin: FxHashMap<(String, String), Vec<usize>> = FxHashMap::default();
        for (idx, b) in repo.findings.iter().enumerate() {
            let f = b.finding.as_ref();
            let text = format!("{}\n{}", js::slice(&text_of(f, "title"), 0, 240), js::slice(&text_of(f, "claim"), 0, 800));
            let toks = tokens(&text);
            let targets = record_targets(f);
            let pins = record_pin_paths(f);
            for w in &toks {
                by_token.entry(w.clone()).or_default().push(idx);
            }
            for t in &targets {
                by_target.entry(t.clone()).or_default().push(idx);
            }
            for p in &pins {
                by_pin.entry(p.clone()).or_default().push(idx);
            }
            entries.push(Arc::new(NeighbourEntry {
                id: f.id().to_owned(),
                num: finding_number(f.id()),
                author: first_author(f),
                text,
                tokens: toks,
                targets,
                pins,
            }));
        }
        NeighbourIndex { entries, by_token, by_target, by_pin }
    }
}

/// Cheap O(1)/O(log N) DB stamp covering every table that can alter `derive_finding(b, &dctx)?.state`.
#[derive(Clone, PartialEq, Eq)]
struct NeighbourStateKey {
    desig_ver: (i64, i64, String, i64),
    promoted_ver: (i64, String),
    non_desig_ver: (i64, i64, i64),
}

crate::row! {
    #[derive(PartialEq, Eq)]
    struct FindingDesigStamp {
        object: String,
        verdict: String,
        severity: Option<String>,
        duplicate_of: Option<String>,
        effect: String,
        confirmed_by: Option<String>,
        prover_verified_by: Option<String>,
        proof_related: i64,
        finding_hash: Option<String>,
    }
}

/// Cached finding eligibility and token document frequencies across `build_job()` calls.
/// Amortizes `derive_ctx` + `derive_finding` to O(1) on cache hits and O(|changed|) on incremental designation updates.
struct NeighbourStateSnapshot {
    repo: Weak<RepoContent>,
    key: NeighbourStateKey,
    eligible: Vec<bool>,
    eligible_count: usize,
    df: FxHashMap<String, usize>,
    desig_rows: FxHashMap<String, FindingDesigStamp>,
}

#[derive(Default)]
struct NeighbourStateCache(Mutex<Option<Arc<NeighbourStateSnapshot>>>);

const MAX_NEIGHBOUR_INCREMENTAL_PATCH: usize = 64;

fn is_eligible_neighbour_state(state: &str) -> bool {
    !matches!(state, "withdrawn" | "refuted" | "duplicate" | "out-of-scope" | "intake-rejected")
}

fn neighbour_state_key(ctx: &Ctx) -> Res<NeighbourStateKey> {
    let audit_seq = ctx.db.get::<i64>(
        "SELECT MAX(s) FROM (
            SELECT COALESCE(MAX(seq), 0) AS s FROM audit WHERE op = 'auto-review.designate'
            UNION ALL SELECT COALESCE(MAX(seq), 0) FROM audit WHERE op = 'auto-review.confirm'
            UNION ALL SELECT COALESCE(MAX(seq), 0) FROM audit WHERE op = 'auto-review.prover-verified'
            UNION ALL SELECT COALESCE(MAX(seq), 0) FROM audit WHERE op = 'auto-review.clear'
        )",
        [],
    )?.unwrap_or(0);
    let (d_count, d_latest, d_sum) = ctx.db.get::<(i64, String, i64)>(
        "SELECT COUNT(*),
            COALESCE(MAX(COALESCE(confirmed_at, prover_verified_at, at)), ''),
            COALESCE(SUM(
                LENGTH(object) * 31
                + LENGTH(verdict) * 7
                + COALESCE(UNICODE(verdict), 0) * 13
                + COALESCE(UNICODE(SUBSTR(verdict, 2, 1)), 0) * 17
                + COALESCE(UNICODE(effect), 0) * 5
                + COALESCE(UNICODE(severity), 0) * 3
                + COALESCE(LENGTH(duplicate_of), 0) * 11
                + COALESCE(LENGTH(confirmed_at), 0) * 19
                + COALESCE(LENGTH(prover_verified_at), 0) * 23
                + proof_related * 29
                + COALESCE(LENGTH(finding_hash), 0) * 37
            ), 0)
         FROM designations WHERE kind = 'finding'",
        [],
    )?.unwrap_or((0, String::new(), 0));
    let (p_count, p_latest) = ctx.db.get::<(i64, String)>(
        "SELECT COUNT(*), COALESCE(MAX(COALESCE(promoted_at, decided_at, created_at)), '') FROM misalignments WHERE state = 'promoted'",
        [],
    )?.unwrap_or((0, String::new()));
    let people_sum = ctx.db.get::<i64>(
        "SELECT COALESCE(COUNT(*) * 1000003 + SUM(COALESCE(UNICODE(tier), 0) * 7 + COALESCE(UNICODE(SUBSTR(tier, 2, 1)), 0) * 13), 0) FROM people",
        [],
    )?.unwrap_or(0);
    let viol_count = ctx.db.count("SELECT COUNT(*) AS n FROM review_history WHERE violation = 1", [])?;
    let cluster_sum = ctx.db.get::<i64>(
        "SELECT COALESCE(COUNT(*) * 1009 + SUM(LENGTH(value)), 0) FROM controls WHERE scope LIKE 'cluster:%'",
        [],
    )?.unwrap_or(0);
    Ok(NeighbourStateKey {
        desig_ver: (audit_seq, d_count, d_latest, d_sum),
        promoted_ver: (p_count, p_latest),
        non_desig_ver: (people_sum, viol_count, cluster_sum),
    })
}

fn load_finding_desig_stamps(ctx: &Ctx) -> Res<FxHashMap<String, FindingDesigStamp>> {
    let rows = ctx.db.all::<FindingDesigStamp>(
        "SELECT object, verdict, severity, duplicate_of, effect, confirmed_by, prover_verified_by, proof_related, finding_hash
         FROM designations WHERE kind = 'finding'",
        [],
    )?;
    Ok(rows.into_iter().map(|r| (r.object.clone(), r)).collect())
}

fn neighbour_state(ctx: &Ctx, repo: &Arc<RepoContent>, index: &NeighbourIndex) -> Res<Arc<NeighbourStateSnapshot>> {
    let key = neighbour_state_key(ctx)?;
    let cache = ctx.app.state.get(NeighbourStateCache::default);
    let prev = {
        let guard = cache.0.lock();
        if let Some(hit) = guard.as_ref().filter(|s| s.repo.upgrade().is_some_and(|r| Arc::ptr_eq(&r, repo)) && s.key == key) {
            return Ok(hit.clone());
        }
        guard.clone()
    };

    let desig_rows = load_finding_desig_stamps(ctx)?;
    // Incremental patch when only a small batch of finding designations changed (common during live sweeps).
    if let Some(prev) = prev.as_ref().filter(|s| {
        s.repo.upgrade().is_some_and(|r| Arc::ptr_eq(&r, repo)) && s.key.promoted_ver == key.promoted_ver && s.key.non_desig_ver == key.non_desig_ver
    }) {
        let mut changed: Vec<&str> = Vec::new();
        for (id, stamp) in &desig_rows {
            if prev.desig_rows.get(id) != Some(stamp) {
                changed.push(id.as_str());
            }
        }
        for id in prev.desig_rows.keys() {
            if !desig_rows.contains_key(id) {
                changed.push(id.as_str());
            }
        }
        if changed.len() <= MAX_NEIGHBOUR_INCREMENTAL_PATCH {
            let mut eligible = prev.eligible.clone();
            let mut eligible_count = prev.eligible_count;
            let mut df = prev.df.clone();
            if !changed.is_empty() {
                let dctx = memoized_reads(derive_ctx(ctx, Some(repo))?);
                let find_idx = finding_index(repo);
                for id in changed {
                    let Some(&(first, last)) = find_idx.0.get(id) else { continue };
                    for (i, elig) in eligible.iter_mut().enumerate().take(last + 1).skip(first) {
                        let b = &repo.findings[i];
                        if b.finding.id() != id {
                            continue;
                        }
                        let now_eligible = b.withdrawal.is_none() && is_eligible_neighbour_state(&derive_finding(b, &dctx)?.state);
                        if *elig != now_eligible {
                            *elig = now_eligible;
                            if now_eligible {
                                eligible_count += 1;
                                for w in &index.entries[i].tokens {
                                    *df.entry(w.clone()).or_default() += 1;
                                }
                            } else {
                                eligible_count = eligible_count.saturating_sub(1);
                                for w in &index.entries[i].tokens {
                                    if let Some(c) = df.get_mut(w) {
                                        *c = c.saturating_sub(1);
                                        if *c == 0 {
                                            df.remove(w);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            let snap = Arc::new(NeighbourStateSnapshot { repo: Arc::downgrade(repo), key, eligible, eligible_count, df, desig_rows });
            let _old = cache.0.lock().replace(snap.clone());
            return Ok(snap);
        }
    }

    // Cold build once per repo import or bulk state change.
    let dctx = memoized_reads(derive_ctx(ctx, Some(repo))?);
    let mut eligible = vec![false; repo.findings.len()];
    let mut eligible_count = 0usize;
    let mut df: FxHashMap<String, usize> = FxHashMap::default();
    for (i, (b, entry)) in repo.findings.iter().zip(&index.entries).enumerate() {
        if b.withdrawal.is_some() {
            continue;
        }
        if is_eligible_neighbour_state(&derive_finding(b, &dctx)?.state) {
            eligible[i] = true;
            eligible_count += 1;
            for w in &entry.tokens {
                *df.entry(w.clone()).or_default() += 1;
            }
        }
    }
    let snap = Arc::new(NeighbourStateSnapshot { repo: Arc::downgrade(repo), key, eligible, eligible_count, df, desig_rows });
    let _old = cache.0.lock().replace(snap.clone());
    Ok(snap)
}

/// Cached `policy/severity.yaml` text per checkout root on `repo.memo`, avoiding disk reads on every `build_job`.
#[derive(Default)]
struct SeverityPolicyCache(Mutex<HashMap<String, String>>);

fn severity_policy_text(ctx: &Ctx, repo: &RepoContent) -> String {
    let cache = repo.memo.get(SeverityPolicyCache::default);
    let mut guard = cache.0.lock();
    if let Some(hit) = guard.get(ctx.repo_root.as_ref()) {
        return hit.clone();
    }
    let text = match crate::checker::loader::read_content(std::path::Path::new(&*ctx.repo_root), "policy/severity.yaml") {
        Ok(b) => truncate_json_bytes(&js::from_utf8(&b), 20_000).to_owned(),
        Err(_) => "(policy/severity.yaml unavailable)".into(),
    };
    guard.insert(ctx.repo_root.to_string(), text.clone());
    text
}

fn neighbours(ctx: &Ctx, repo: &Arc<RepoContent>, own: &str, own_record: &RecordFile, text: &str) -> Res<Vec<Arc<NeighbourEntry>>> {
    let Some(own_num) = finding_number(own) else { return Ok(vec![]) };
    // Ordered, so that the sums below add up in the same order each time.
    let mine = tokens(text);
    let own_targets = record_targets(own_record);
    let own_pins = record_pin_paths(own_record);
    let index = repo.memo.get(|| NeighbourIndex::of(repo));
    let state = neighbour_state(ctx, repo, &index)?;

    // Gather only earlier eligible candidates sharing at least one token, target, or pinned file via inverted indexes.
    let mut candidate_idxs: FxHashSet<usize> = FxHashSet::default();
    let mut add_list = |list: &[usize]| {
        for &idx in list {
            if state.eligible[idx] {
                let f = &index.entries[idx];
                if f.id != own && f.num.is_some_and(|n| n < own_num) {
                    candidate_idxs.insert(idx);
                }
            }
        }
    };
    for w in &mine {
        if let Some(list) = index.by_token.get(w) {
            add_list(list);
        }
    }
    for t in &own_targets {
        if let Some(list) = index.by_target.get(t) {
            add_list(list);
        }
    }
    for p in &own_pins {
        if let Some(list) = index.by_pin.get(p) {
            add_list(list);
        }
    }
    if candidate_idxs.is_empty() {
        return Ok(vec![]);
    }

    let own_in_eligible = finding_index(repo).0.get(own).is_some_and(|&(first, _)| state.eligible.get(first).copied().unwrap_or(false));
    let total_docs = state.eligible_count + usize::from(!own_in_eligible);
    let idf = |w: &str| -> f64 {
        let mut count = state.df.get(w).copied().unwrap_or(0);
        if !own_in_eligible && mine.contains(w) {
            count += 1;
        }
        ((total_docs as f64 + 1.0) / (count.max(1) as f64 + 1.0)).ln() + 1.0
    };
    let mut near: Vec<(f64, &Arc<NeighbourEntry>)> = candidate_idxs
        .into_iter()
        .filter_map(|idx| {
            let f = &index.entries[idx];
            let mut inter_w = 0.0;
            let mut union_w = 0.0;
            for w in &mine {
                let weight = idf(w);
                union_w += weight;
                if f.tokens.contains(w) {
                    inter_w += weight;
                }
            }
            for w in &f.tokens {
                if !mine.contains(w) {
                    union_w += idf(w);
                }
            }
            let text_score = if union_w > 0.0 { inter_w / union_w } else { 0.0 };
            let target_bonus = 0.25 * set_jaccard(&own_targets, &f.targets);
            let pin_bonus = 0.35 * set_jaccard(&own_pins, &f.pins);
            let score = text_score + target_bonus + pin_bonus;
            (score > 0.0).then_some((score, f))
        })
        .collect();
    near.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
    Ok(near.into_iter().take(5).map(|(_, f)| f.clone()).collect())
}

fn json_char_len(c: char) -> usize {
    match c {
        '"' | '\\' | '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    }
}

fn json_encoded_len(s: &str) -> usize {
    s.chars().map(json_char_len).sum()
}

/// Longest valid UTF-8 prefix of `s` whose serialized JSON string body length is <= `max_json_bytes`.
fn truncate_json_bytes(s: &str, max_json_bytes: usize) -> &str {
    let mut used = 0usize;
    let mut end = 0usize;
    for (idx, c) in s.char_indices() {
        let clen = json_char_len(c);
        if used + clen > max_json_bytes {
            break;
        }
        used += clen;
        end = idx + c.len_utf8();
    }
    &s[..end]
}

/// A record as the reviewer reads it: front matter as JSON, then the body.
fn record_text(r: &RecordFile, max_json_bytes: usize) -> String {
    let full = format!("---\n{}\n---\n{}", js::stringify_indented(&r.data, 1), r.body);
    truncate_json_bytes(&full, max_json_bytes).to_owned()
}

const MAX_JOB_REVIEWS: usize = 16;
/// Fair-share byte cap applied to the finding's own `record` BEFORE trimming neighbours, mirror feedback,
/// attestations, or swarm reviews so an attacker-padded 120 KB finding cannot evict adversarial evidence.
const RECORD_FAIR_SHARE_BYTES: usize = 48_000;

struct RawReview {
    id: String,
    reviewer: Option<i64>,
    verdict: String,
    severity: Option<String>,
    confidence: Option<Value>,
    reproduction: Option<String>,
    duplicate_of: Option<String>,
    narrower_claim: Option<String>,
    evidence_receipts: Vec<String>,
    created: String,
    text: String,
}

fn compact_receipt_summary(r: &RecordFile) -> Vec<String> {
    let clean = |s: &str| -> String { s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect() };
    r.get("evidence_receipts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(8)
        .filter_map(|item| {
            let method = clean(item.get("method")?.as_str()?);
            let result = clean(item.get("result")?.as_str()?);
            (!method.is_empty() && !result.is_empty()).then(|| format!("{method}:{result}"))
        })
        .collect()
}

/// Select up to `limit` review indices in verdict-diversity-first order: at least one latest review per
/// distinct verdict, then remaining newest reviews (breaking ties by descending ID).
fn select_diverse_review_indices(reviews: &[RawReview], limit: usize) -> Vec<usize> {
    if reviews.len() <= limit {
        return (0..reviews.len()).collect();
    }
    let mut order: Vec<usize> = (0..reviews.len()).collect();
    order.sort_by(|&a, &b| reviews[b].created.cmp(&reviews[a].created).then_with(|| reviews[b].id.cmp(&reviews[a].id)));
    let mut picked: Vec<usize> = Vec::with_capacity(limit);
    let mut seen_verdicts: HashSet<&str> = HashSet::new();
    for &idx in &order {
        if picked.len() >= limit {
            break;
        }
        if seen_verdicts.insert(reviews[idx].verdict.as_str()) {
            picked.push(idx);
        }
    }
    for &idx in &order {
        if picked.len() >= limit {
            break;
        }
        if !picked.contains(&idx) {
            picked.push(idx);
        }
    }
    picked
}

fn raw_reviews_for_job(ctx: &Ctx, b: &FindingBundle) -> Res<Vec<RawReview>> {
    let reviews = counted_swarm_reviews(b, &derive_ctx_without_designations(ctx, ctx.repo.as_ref()))?;
    let all: Vec<RawReview> = reviews
        .iter()
        .map(|r| {
            let verdict = text_of(r, "verdict");
            let narrower_claim = (verdict == "valid-narrower")
                .then(|| r.str("narrower_claim").map(js::trim).filter(|s| !s.is_empty()).map(|s| truncate_json_bytes(s, 1_000).to_owned()))
                .flatten();
            RawReview {
                id: r.id().to_owned(),
                reviewer: first_author(r),
                verdict,
                severity: r.get("severity_assessment").and_then(|s| s.get("level")).and_then(Value::as_str).map(str::to_owned),
                confidence: r.get("reviewer_confidence").filter(|c| c.is_number()).cloned(),
                reproduction: r.str("reproduction").map(str::to_owned),
                duplicate_of: r.str("duplicate_of").map(str::to_owned),
                narrower_claim,
                evidence_receipts: compact_receipt_summary(r),
                created: text_of(r, "created"),
                text: record_text(r, 12_000),
            }
        })
        .collect();
    if all.len() <= MAX_JOB_REVIEWS {
        return Ok(all);
    }
    let mut picked = select_diverse_review_indices(&all, MAX_JOB_REVIEWS);
    picked.sort_unstable();
    let mut out = Vec::with_capacity(picked.len());
    let mut indexed: HashMap<usize, RawReview> = all.into_iter().enumerate().collect();
    for idx in picked {
        if let Some(r) = indexed.remove(&idx) {
            out.push(r);
        }
    }
    Ok(out)
}

fn review_to_json(ctx: &Ctx, r: &RawReview, body_cap: usize, narrower_cap: usize) -> Value {
    let body = truncate_json_bytes(&r.text, body_cap);
    let mut obj = json!({
        "id": r.id,
        "reviewer": r.reviewer,
        "verdict": r.verdict,
        "severity": r.severity,
        "confidence": r.confidence,
        "reproduction": r.reproduction,
        "duplicate_of": r.duplicate_of,
        "created": r.created,
        "text": envelope(ctx, body, &r.id, r.reviewer, None),
    });
    if let Some(nc) = r.narrower_claim.as_deref() {
        let trimmed = truncate_json_bytes(nc, narrower_cap);
        if !trimmed.is_empty() {
            obj["narrower_claim"] = envelope(ctx, trimmed, &format!("{}#narrower_claim", r.id), r.reviewer, None);
        }
    }
    if !r.evidence_receipts.is_empty() {
        obj["evidence_receipts"] = json!(r.evidence_receipts);
    }
    obj
}

struct RawAttestation {
    job_type: String,
    status: String,
    exit_code: i64,
    duration_s: i64,
    toolchain_digest: Option<String>,
    check_url: Option<String>,
    at: String,
    log_excerpt: String,
}

fn attestation_to_json(ctx: &Ctx, object: &str, a: &RawAttestation, log_cap: usize) -> Value {
    let label = format!("{object}:{}", a.job_type);
    let excerpt = truncate_json_bytes(&a.log_excerpt, log_cap);
    json!({
        "job_type": a.job_type,
        "status": a.status,
        "exit_code": a.exit_code,
        "duration_s": a.duration_s,
        "toolchain_digest": a.toolchain_digest,
        "check_url": a.check_url,
        "at": a.at,
        "log_excerpt": envelope(ctx, excerpt, &label, None, None),
    })
}

fn mirror_tier_rank(r: &MirrorFeedbackRow) -> u8 {
    if r.authoritative == 1 {
        0
    } else if r.actor_tier == "trusted" {
        1
    } else {
        2
    }
}

fn mirror_row_to_json(ctx: &Ctx, r: &MirrorFeedbackRow, boundary: &str, body_cap: usize) -> Value {
    let trimmed = truncate_json_bytes(&r.body, body_cap);
    let body = (!js::trim(trimmed).is_empty()).then(|| envelope(ctx, trimmed, &r.id, Some(r.actor_github_id), Some(boundary)));
    json!({
        "id": r.id,
        "actor_login": r.actor_login,
        "actor_tier": r.actor_tier,
        "authoritative": r.authoritative == 1,
        "usefulness": r.usefulness,
        "disposition": r.disposition,
        "severity_signal": r.severity_signal,
        "at": r.created_at,
        "text": body,
    })
}

fn neighbour_to_json(ctx: &Ctx, n: &NeighbourEntry, body_cap: usize) -> Value {
    let trimmed = truncate_json_bytes(&n.text, body_cap);
    json!({ "id": n.id, "text": envelope(ctx, trimmed, &n.id, n.author, None) })
}

/// The `AutoReviewJob` sent to the Lambda. `now` defaults to `ctx.now()`.
pub fn build_job(ctx: &Ctx, j: &JobRow, budget_micros: f64, now: Ms) -> Res<Value> {
    let repo = ctx.repo.as_ref().ok_or_else(|| Error::Internal("no content imported".into()))?;
    let bundle = if j.kind == "finding" { bundle_of(repo, &j.object) } else { None };
    let record = match bundle { Some(b) => Some(&b.finding), None => repo.nodes.iter().find(|n| n.str("id") == Some(&j.object)) };
    let record = record.ok_or_else(|| Error::Internal(format!("object {} not in content", j.object)))?;
    let author = first_author(record);
    let text = record_text(record, 120_000);
    let severity_policy = severity_policy_text(ctx, repo);
    // Each envelope draws a boundary: reviews, attestations, mirror_feedback, record, neighbours.
    let raw_reviews = match bundle { Some(b) => raw_reviews_for_job(ctx, b)?, None => vec![] };
    let reviews: Vec<Value> = raw_reviews.iter().map(|r| review_to_json(ctx, r, 12_000, 1_000)).collect();
    let finding_hash = bundle.map(finding_content_hash);
    let mut match_hashes: Vec<&str> = vec![j.content_hash.as_str()];
    if let Some(fh) = finding_hash.as_deref() {
        match_hashes.push(fh);
    }
    let raw_attestations: Vec<RawAttestation> = attestations_for_object(ctx, &j.object, Some(&match_hashes))?
        .into_iter()
        .map(|a| RawAttestation {
            job_type: a.job_type,
            status: a.status,
            exit_code: a.exit_code,
            duration_s: a.duration_s,
            toolchain_digest: a.toolchain_digest,
            check_url: a.check_url,
            at: a.at,
            log_excerpt: a.log_excerpt,
        })
        .collect();
    let attestations: Vec<Value> = raw_attestations.iter().map(|a| attestation_to_json(ctx, &j.object, a, 16_000)).collect();
    let mut raw_feedback: Vec<MirrorFeedbackRow> = if bundle.is_some() { mirror_feedback_rows_for_finding(ctx, &j.object)? } else { vec![] };
    // Prioritize authoritative maintainer/implementer feedback before trusted and community rows (keeping newest-first within each tier).
    raw_feedback.sort_by_key(mirror_tier_rank);
    raw_feedback.truncate(10);
    let mirror_boundary = (!raw_feedback.is_empty()).then(|| new_boundary(ctx));
    let raw_neighbours = if j.kind == "finding" {
        neighbours(ctx, repo, &j.object, record, &format!("{}\n{}", js::string_of(record.get("title")), text_of(record, "claim")))?
    } else {
        vec![]
    };
    let mut job = json!({
        "job_id": j.id, "kind": j.kind, "object": j.object, "content_hash": j.content_hash, "record": envelope(ctx, &text, &j.object, author, None),
        "citations": citations_for(repo, record),
        "neighbours": raw_neighbours.iter().map(|n| neighbour_to_json(ctx, n, 1_200)).collect::<Vec<_>>(),
    });
    if !reviews.is_empty() {
        job["reviews"] = reviews.into();
    }
    if !attestations.is_empty() {
        job["attestations"] = attestations.into();
    }
    if let Some(boundary) = mirror_boundary.as_deref() {
        job["mirror_feedback"] = raw_feedback.iter().map(|m| mirror_row_to_json(ctx, m, boundary, 16_000)).collect::<Vec<_>>().into();
    }
    job["severity_policy"] = severity_policy.clone().into();
    job["budget_micros"] = js::num(budget_micros);
    job["model"] = model(ctx).into();
    job["dispatched_at"] = iso(now).into();

    // Enforce strict serialized UTF-8 byte budget (AWS Lambda async Event hard cap is 256 KiB; MAX_LAMBDA_EVENT_BYTES leaves headroom).
    let fits = |job: &Value| js::byte_len(&js::stringify(job)) <= MAX_LAMBDA_EVENT_BYTES;
    if !fits(&job) {
        let mut record_cap = json_encoded_len(&text);

        // Pass 0: Cap an attacker-padded `record` to its bounded fair share (48 KB) FIRST so a large finding body
        // can never evict duplicate neighbours, authoritative mirror feedback, failing attestations, or refuting reviews.
        if record_cap > RECORD_FAIR_SHARE_BYTES {
            record_cap = RECORD_FAIR_SHARE_BYTES;
            let trimmed = truncate_json_bytes(&text, record_cap);
            job["record"] = envelope(ctx, trimmed, &j.object, author, None);
        }

        // Pass 1: Drop non-authoritative mirror_feedback bodies/rows and softly trim neighbour bodies (keeping all neighbours
        // and all authoritative mirror feedback intact).
        if !fits(&job) && let Some(boundary) = mirror_boundary.as_deref() {
            let auth_only: Vec<&MirrorFeedbackRow> = raw_feedback.iter().filter(|m| m.authoritative == 1).collect();
            if auth_only.len() < raw_feedback.len() {
                job["mirror_feedback"] = raw_feedback
                    .iter()
                    .map(|m| mirror_row_to_json(ctx, m, boundary, if m.authoritative == 1 { 8_000 } else { 0 }))
                    .collect::<Vec<_>>()
                    .into();
            }
            if !fits(&job) && auth_only.len() < raw_feedback.len() {
                if auth_only.is_empty() {
                    job.as_object_mut().map(|o| o.remove("mirror_feedback"));
                } else {
                    job["mirror_feedback"] = auth_only.iter().map(|m| mirror_row_to_json(ctx, m, boundary, 8_000)).collect::<Vec<_>>().into();
                }
            }
        }
        if !fits(&job) && !raw_neighbours.is_empty() {
            job["neighbours"] = raw_neighbours.iter().map(|n| neighbour_to_json(ctx, n, 400)).collect::<Vec<_>>().into();
        }

        // Pass 2: Soft-trim large attestation logs, swarm review bodies, and authoritative mirror_feedback bodies while
        // preserving substantive evidence from every section.
        if !fits(&job) && !raw_attestations.is_empty() {
            for cap in [4_000usize, 1_500] {
                if fits(&job) {
                    break;
                }
                job["attestations"] = raw_attestations.iter().map(|a| attestation_to_json(ctx, &j.object, a, cap)).collect::<Vec<_>>().into();
            }
        }
        if !fits(&job) && !raw_reviews.is_empty() {
            for (body_cap, nc_cap) in [(6_000usize, 500usize), (3_000, 400), (1_500, 300)] {
                if fits(&job) {
                    break;
                }
                job["reviews"] = raw_reviews.iter().map(|r| review_to_json(ctx, r, body_cap, nc_cap)).collect::<Vec<_>>().into();
            }
        }
        if !fits(&job) && let Some(boundary) = mirror_boundary.as_deref() {
            let auth_only: Vec<&MirrorFeedbackRow> = raw_feedback.iter().filter(|m| m.authoritative == 1).collect();
            for cap in [4_000usize, 1_500] {
                if fits(&job) || auth_only.is_empty() {
                    break;
                }
                job["mirror_feedback"] = auth_only.iter().map(|m| mirror_row_to_json(ctx, m, boundary, cap)).collect::<Vec<_>>().into();
            }
        }

        // Pass 3: Shrink `record` further (24 KB -> 12 KB -> 4 KB) before zeroing or dropping evidence sections.
        for cap in [24_000usize, 12_000, 4_096] {
            if fits(&job) {
                break;
            }
            if record_cap > cap {
                record_cap = cap;
                let trimmed = truncate_json_bytes(&text, record_cap);
                job["record"] = envelope(ctx, trimmed, &j.object, author, None);
            }
        }

        // Pass 4: Aggressively trim evidence bodies while preserving metadata and verdict diversity.
        if !fits(&job) && !raw_attestations.is_empty() {
            for cap in [400usize, 0] {
                if fits(&job) {
                    break;
                }
                job["attestations"] = raw_attestations.iter().map(|a| attestation_to_json(ctx, &j.object, a, cap)).collect::<Vec<_>>().into();
            }
            if !fits(&job) && raw_attestations.len() > 3 {
                job["attestations"] = raw_attestations.iter().take(3).map(|a| attestation_to_json(ctx, &j.object, a, 0)).collect::<Vec<_>>().into();
            }
        }
        if !fits(&job) && !raw_reviews.is_empty() {
            for (body_cap, nc_cap) in [(600usize, 200usize), (200, 120), (0, 0)] {
                if fits(&job) {
                    break;
                }
                job["reviews"] = raw_reviews.iter().map(|r| review_to_json(ctx, r, body_cap, nc_cap)).collect::<Vec<_>>().into();
            }
            if !fits(&job) && raw_reviews.len() > 4 {
                // Keep verdict-diversity order (not ID-sorted!) so late refutation/escalation reviews are preserved.
                let diverse = select_diverse_review_indices(&raw_reviews, 4);
                job["reviews"] = diverse.into_iter().map(|idx| review_to_json(ctx, &raw_reviews[idx], 0, 0)).collect::<Vec<_>>().into();
            }
        }
        if !fits(&job) && let Some(boundary) = mirror_boundary.as_deref() {
            let auth_only: Vec<&MirrorFeedbackRow> = raw_feedback.iter().filter(|m| m.authoritative == 1).collect();
            for cap in [400usize, 0] {
                if fits(&job) || auth_only.is_empty() {
                    break;
                }
                job["mirror_feedback"] = auth_only.iter().map(|m| mirror_row_to_json(ctx, m, boundary, cap)).collect::<Vec<_>>().into();
            }
        }
        if !fits(&job) && !raw_neighbours.is_empty() {
            job["neighbours"] = json!([]);
        }

        // Pass 5: Trim record body down to 0 using exact serialized JSON byte budget if still over.
        if !fits(&job) {
            let mut cap = record_cap;
            while !fits(&job) && cap > 0 {
                let over = js::byte_len(&js::stringify(&job)).saturating_sub(MAX_LAMBDA_EVENT_BYTES) + 512;
                cap = cap.saturating_sub(over.max(cap / 2).max(1));
                let trimmed = truncate_json_bytes(&text, cap);
                job["record"] = envelope(ctx, trimmed, &j.object, author, None);
            }
        }

        // Pass 6: Last-resort eviction of optional sections, keeping `severity_policy` intact until the very end
        // to preserve Bedrock's static system prompt cache.
        for key in ["mirror_feedback", "attestations", "reviews"] {
            if fits(&job) {
                break;
            }
            job.as_object_mut().map(|o| o.remove(key));
        }
        if !fits(&job) {
            job["citations"] = json!([]);
        }
        for cap in [2_000usize, 500, 128] {
            if fits(&job) {
                break;
            }
            job["severity_policy"] = truncate_json_bytes(&severity_policy, cap).into();
        }
    }
    Ok(job)
}

// ---------------------------------------------------------------- dispatch (sweep)

/// The last budget refusal that was reported: `<day>:<reason>`.
#[derive(Default)]
struct LastBudgetAlert(Mutex<String>);

enum Claim {
    Claimed { payload: Value, at: String },
    Refused(&'static str),
    Skip,
    Full,
}

fn in_flight_count(ctx: &Ctx) -> Res<i64> {
    ctx.db.count("SELECT COUNT(*) AS n FROM auto_review_jobs WHERE state = 'dispatched'", [])
}

/// The text of an error where TypeScript reads `error.message`. A gap stays a gap.
fn message_of(e: Error) -> Res<String> {
    match e {
        Error::Api(e) => Ok(e.message()),
        Error::Internal(text) => Ok(text.strip_prefix("sqlite: ").map_or_else(|| text.clone(), str::to_owned)),
        e => Err(e),
    }
}

fn report_budget_refusal(ctx: &Ctx, refused: &'static str, now: Ms, at: String) -> Res<Claim> {
    let key = format!("{}:{refused}", &at[..10]);
    let last = ctx.app.state.get(LastBudgetAlert::default);
    if *last.0.lock() != key {
        let s = spend(ctx, now)?;
        append_audit(ctx, AuditInput {
            at, actor: "system:auto-review".into(), op: "auto-review.budget", object: refused.into(), new_state: Some("refused".into()), request_id: "auto-review".into(),
            data: json!(s), ..Default::default()
        })?;
        *last.0.lock() = key;
        log(ctx, "auto-review-budget-exhausted", &json!({ "refused": refused, "day_micros": js::num(s.day_micros), "month_micros": js::num(s.month_micros) }));
    }
    Ok(Claim::Refused(refused))
}

/// A sweep's snapshot can be stale after any invoke. Precheck capacity/budget and run `build_job`
/// (which scans `repo.findings` and reads cached policy) outside `BEGIN IMMEDIATE`, then recheck
/// capacity and spend under the short SQLite write lock of the claim.
fn claim_review(ctx: &Ctx, j: &JobRow, per_item: f64, max_in_flight: f64, reader: Option<&dyn Fn() -> crate::db::Db>) -> Res<Claim> {
    if in_flight_count(ctx)? as f64 >= max_in_flight {
        return Ok(Claim::Full);
    }
    if !ctx.db.exists("SELECT 1 AS x FROM auto_review_jobs WHERE id = ? AND state = 'queued' AND updated_at = ?", [&j.id, &j.updated_at])? {
        return Ok(Claim::Skip);
    }
    let now = ctx.now();
    let at = iso(now);
    let budget = match item_budget(ctx, per_item, now)? {
        Ok(budget) => budget,
        Err(_) => {
            return ctx.db.tx(|| {
                if in_flight_count(ctx)? as f64 >= max_in_flight {
                    return Ok(Claim::Full);
                }
                if !ctx.db.exists("SELECT 1 AS x FROM auto_review_jobs WHERE id = ? AND state = 'queued' AND updated_at = ?", [&j.id, &j.updated_at])? {
                    return Ok(Claim::Skip);
                }
                match item_budget(ctx, per_item, now)? {
                    Err(refused) => report_budget_refusal(ctx, refused, now, at.clone()),
                    Ok(_) => Ok(Claim::Skip),
                }
            });
        }
    };
    // Issue #118161: build the read-only review payload (neighbour index, file reads, 240 KiB JSON) off the
    // writer lock on a reader connection when one is available so live writes never wait behind payload assembly.
    let built = match reader {
        Some(make_reader) => ctx.db.released(|| {
            let rctx = ctx.app.ctx(make_reader());
            build_job(&rctx, j, budget, now)
        }),
        None => build_job(ctx, j, budget, now),
    };
    let mut payload = match built {
        Ok(p) => p,
        Err(e) => {
            fail_job(ctx, j, &message_of(e)?, "auto-review-failed", None)?;
            return Ok(Claim::Skip);
        }
    };
    // The finding record this dispatch sends (`build_job` reads the same `ctx.repo`); the result's
    // designation is bound to it, not to whatever the finding says when the result arrives.
    let hash = if j.kind == "finding" { ctx.repo.as_deref().and_then(|r| bundle_of(r, &j.object)).map(finding_content_hash) } else { None };
    ctx.db.tx(|| {
        if in_flight_count(ctx)? as f64 >= max_in_flight {
            return Ok(Claim::Full);
        }
        if !ctx.db.exists("SELECT 1 AS x FROM auto_review_jobs WHERE id = ? AND state = 'queued' AND updated_at = ?", [&j.id, &j.updated_at])? {
            return Ok(Claim::Skip);
        }
        let budget = match item_budget(ctx, per_item, now)? {
            Ok(budget) => budget,
            Err(refused) => return report_budget_refusal(ctx, refused, now, at.clone()),
        };
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("budget_micros".into(), js::num(budget));
        }
        let claimed = ctx.db.run(
            "UPDATE auto_review_jobs SET state = 'dispatched', attempts = attempts + 1, reserved_micros = ?, day = ?, month = ?, finding_hash = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
            params![number(budget), &at[..10], &at[..7], hash, at, j.id],
        )?;
        Ok(if claimed == 1 { Claim::Claimed { payload, at } } else { Claim::Skip })
    })
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum FailureKind {
    Rejected,
    Transient,
    Uncertain,
}

impl FailureKind {
    fn text(self) -> &'static str {
        match self { FailureKind::Rejected => "rejected", FailureKind::Transient => "transient", FailureKind::Uncertain => "uncertain" }
    }
}

/// Event acceptance and receiving the response are separate. Only an explicit rejection or
/// pre-connect failure proves it is safe to release spend. Never infer HTTP status from prose.
/// `error`: the failure's own fields, `{ name, message, code, $metadata }`. A message that is missing or no text is an
/// error nobody could read.
fn invoke_failure(error: &Value) -> (FailureKind, String) {
    static PERMANENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:Request(?:Entity)?TooLargeException|InvalidParameter(?:Value)?Exception|InvalidRequestContentException|ValidationException)$").unwrap()
    });
    let retryable = |c: &str| matches!(c, "TooManyRequestsException" | "Throttling" | "ThrottlingException" | "ECONNREFUSED" | "ENOTFOUND" | "EAI_AGAIN");
    let ambiguous = |c: &str| matches!(c, "EPIPE" | "ETIMEDOUT" | "ECONNRESET" | "AbortError" | "TimeoutError" | "RequestTimeoutException");
    let Some(message) = error.get("message").and_then(Value::as_str) else { return (FailureKind::Uncertain, "unreadable invoke failure".into()) };
    let message = js::slice(message, 0, 300).into_owned();
    // `decodeInvokeError`: one field of a wrong type makes all of them unknown.
    let metadata = error.get("$metadata");
    let text = |k: &str| error.get(k).is_none_or(Value::is_string);
    let count = |k: &str| metadata.and_then(|m| m.get(k)).is_none_or(Value::is_number);
    let known = text("name") && text("code") && metadata.is_none_or(Value::is_object) && count("httpStatusCode") && count("attempts");
    let field = |k: &str| error.get(k).filter(|_| known).and_then(Value::as_str).unwrap_or("");
    let number = |k: &str| metadata.filter(|_| known).and_then(|m| m.get(k)).and_then(Value::as_f64);
    let name = error.get("name").and_then(Value::as_str).unwrap_or("");
    let code = [field("code"), field("name"), name].into_iter().find(|c| !c.is_empty()).unwrap_or("");
    let (status, attempts) = (number("httpStatusCode"), number("attempts"));
    let is = |n: f64| status == Some(n);
    // A final rejection cannot rule out acceptance on an earlier SDK attempt.
    if attempts.is_some_and(|a| a != 1.0) || ambiguous(code) || ambiguous(field("name")) || status.is_some_and(|s| s >= 500.0 || s == 408.0) {
        return (FailureKind::Uncertain, message);
    }
    if attempts == Some(1.0) && ((code == "AccessDeniedException" && is(403.0)) || (code == "ResourceNotFoundException" && is(404.0))) {
        return (FailureKind::Transient, code.to_owned());
    }
    if is(403.0) || is(404.0) || code == "AccessDeniedException" || code == "ResourceNotFoundException" {
        return (FailureKind::Uncertain, message);
    }
    if is(429.0) || retryable(code) {
        return (FailureKind::Transient, message);
    }
    if is(400.0) || is(413.0) || PERMANENT.is_match(code) {
        return (FailureKind::Rejected, message);
    }
    // Legacy adapters report just the exception prefix or a literal busy rejection.
    if status.is_none() && (code.is_empty() || code == "Error") {
        if message == "service busy" {
            return (FailureKind::Transient, message);
        }
        if PERMANENT.is_match(message.split(':').next().unwrap_or("")) {
            return (FailureKind::Rejected, message);
        }
    }
    (FailureKind::Uncertain, message)
}

/// What one pass did: job IDs.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Dispatched {
    pub dispatched: Vec<String>,
    /// "day-cap" | "month-cap"
    pub refused: Option<&'static str>,
    pub timed_out: Vec<String>,
}

/// `Effect.try`: whatever the step throws, the pass fails with this text. A gap stays a gap.
fn effect_try<T>(r: Res<T>) -> Res<T> {
    r.map_err(|e| match e {
        Error::NotPorted(what) => Error::NotPorted(what),
        Error::Api(_) | Error::Internal(_) => Error::Internal("An error occurred in Effect.try".into()),
    })
}

/// One sequential dispatch pass. Only the next scheduled pass retries a known transient rejection.
/// `stopped`: the server is shutting down; the next reservation is left for the restart.
pub fn dispatch(ctx: &Ctx, stopped: &dyn Fn() -> bool) -> Res<Dispatched> {
    dispatch_with_reader(ctx, stopped, None)
}

/// Same as `dispatch`, optionally running read-only `build_job` payload assembly off the writer lock on a reader (#118161).
pub fn dispatch_with_reader(ctx: &Ctx, stopped: &dyn Fn() -> bool, reader: Option<&dyn Fn() -> crate::db::Db>) -> Res<Dispatched> {
    let mut out = Dispatched::default();
    let Some(rt) = runtime(ctx) else { return Ok(out) };
    let per_item = js::round(limits_resolved(ctx).per_item_usd * M);
    let max_in_flight = rt.get("maxInFlight").and_then(Value::as_f64).unwrap_or(DEFAULT_MAX_IN_FLIGHT as f64).max(1.0);
    let function = runtime_text(ctx, "functionName").unwrap_or("");
    let jobs = effect_try(due_jobs(ctx, max_in_flight, &mut out.timed_out))?;
    ctx.db.yield_lock();
    for j in jobs {
        // Account for the current invoke, but leave the next reservation for restart.
        if stopped() {
            break;
        }
        // An import during the last invoke may have replaced the content.
        let ctx = &ctx.current();
        let (payload, at) = match effect_try(claim_review(ctx, &j, per_item, max_in_flight, reader))? {
            Claim::Full => break,
            Claim::Refused(reason) => {
                out.refused = Some(reason);
                break;
            }
            Claim::Skip => {
                ctx.db.yield_lock();
                continue;
            }
            Claim::Claimed { payload, at } => (payload, at),
        };
        let model = payload["model"].clone();
        let reserved = payload["budget_micros"].as_f64().unwrap_or(per_item);
        let (kind, message) = match ctx.try_call("autoReview", "invoke", &[function.into(), payload])? {
            Ok(_) => {
                // Audit failure is not a transport rejection. The reviewer may already be running.
                effect_try(append_audit(ctx, AuditInput {
                    at, actor: "system:auto-review".into(), op: "auto-review.dispatch", object: j.object.clone(), prior_state: Some("queued".into()), new_state: Some("dispatched".into()),
                    request_id: "auto-review".into(), data: json!({ "job": j.id, "reserved_micros": js::num(reserved), "model": model }), ..Default::default()
                }))?;
                out.dispatched.push(j.id);
                continue;
            }
            // The client waits 10 seconds.
            Err(CallError::Pending) => (FailureKind::Uncertain, "invoke timed out".to_owned()),
            Err(CallError::Other(e)) => invoke_failure(&e),
            Err(CallError::Api(e)) => invoke_failure(&json!({ "name": "Error", "message": e.message() })),
            Err(CallError::NotPorted(what)) => return Err(Error::NotPorted(what)),
        };
        // A timeout or interruption cannot prove non-delivery. Leave the reservation for a late
        // result or the normal 20-minute expiry. Never overwrite a result received during invoke.
        if kind != FailureKind::Uncertain {
            effect_try(ctx.db.tx(|| {
                let superseded = kind == FailureKind::Transient && ctx.db.exists(
                    "SELECT 1 AS x FROM auto_review_jobs WHERE kind = ? AND object = ? AND state = 'queued' AND id != ?",
                    [&j.kind, &j.object, &j.id],
                )?;
                let next_state = if superseded { "skipped" } else { "queued" };
                let released = ctx.db.run(
                    "UPDATE auto_review_jobs SET state = ?, attempts = CASE WHEN ? = 'transient' AND attempts > 0 THEN attempts - 1 ELSE attempts END, reserved_micros = 0, day = ?, month = ?, error = ?, updated_at = ?
              WHERE id = ? AND state = 'dispatched' AND updated_at = ?",
                    params![next_state, kind.text(), j.day, j.month, message, at, j.id, at],
                )?;
                if released > 0 && kind == FailureKind::Rejected {
                    fail_job(ctx, &JobRow { updated_at: at.clone(), ..j.clone() }, &format!("invoke rejected: {message}"), "auto-review-failed", Some(0.0))?;
                }
                Ok(())
            }))?;
            if kind == FailureKind::Rejected {
                continue;
            }
        }
        log(ctx, "auto-review-failed", &json!({ "job": j.id, "object": j.object, "stage": "invoke", "kind": kind.text() }));
        break;
    }
    Ok(out)
}

/// Settles the jobs whose result never came, then takes the oldest queued ones that fit. A job that just went back to the
/// queue waits for the next pass.
fn due_jobs(ctx: &Ctx, max_in_flight: f64, timed_out: &mut Vec<String>) -> Res<Vec<JobRow>> {
    let mut requeued = HashSet::new();
    for j in ctx.db.all::<JobRow>("SELECT * FROM auto_review_jobs WHERE state = 'dispatched' AND updated_at < ?", [iso(ctx.now() - DISPATCH_TIMEOUT)])? {
        if j.attempts <= 1 {
            if retry_timed_out_job(ctx, &j)? {
                timed_out.push(j.id.clone());
                requeued.insert(j.id);
            }
        } else if fail_job(ctx, &j, "no result before the dispatch timeout", "auto-review-timeout", None)? {
            timed_out.push(j.id);
        }
    }
    let limit = DISPATCH_PER_SWEEP.min((max_in_flight - in_flight_count(ctx)? as f64).max(0.0));
    if limit <= 0.0 {
        return Ok(vec![]);
    }
    let queued = ctx.db.all::<JobRow>("SELECT * FROM auto_review_jobs INDEXED BY auto_review_jobs_queued_created WHERE state = 'queued' ORDER BY created_at, id LIMIT ?", [number(limit + requeued.len() as f64)])?;
    Ok(queued.into_iter().filter(|j| !requeued.contains(&j.id)).take(limit as usize).collect())
}

fn retry_timed_out_job(ctx: &Ctx, j: &JobRow) -> Res<bool> {
    let now = ctx.now_iso();
    let booked = if j.state == "dispatched" { j.reserved_micros } else { 0.0 };
    let attempts = j.attempts.max(1);
    let retried = ctx.db.tx(|| {
        let superseded = ctx.db.exists(
            "SELECT 1 AS x FROM auto_review_jobs WHERE kind = ? AND object = ? AND state = 'queued' AND id != ?",
            [&j.kind, &j.object, &j.id],
        )?;
        let next_state = if superseded { "skipped" } else { "queued" };
        let updated = ctx.db.run(
            "UPDATE auto_review_jobs SET state = ?, attempts = ?, reserved_micros = 0, actual_micros = actual_micros + ?, error = ?, updated_at = ?
          WHERE id = ? AND state = 'dispatched' AND updated_at = ?",
            params![next_state, attempts, number(booked), "no result before the dispatch timeout", now, j.id, j.updated_at],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        append_audit(ctx, AuditInput {
            at: now, actor: "system:auto-review".into(), op: "auto-review.retry", object: j.object.clone(), prior_state: Some("dispatched".into()), new_state: Some(next_state.into()),
            reason: Some("dispatch-timeout".into()), request_id: "auto-review".into(), data: json!({ "job": j.id, "attempt": attempts, "booked_micros": js::num(booked) }),
        })?;
        Ok(!superseded)
    })?;
    if retried {
        log(ctx, "auto-review-timeout-retry", &json!({ "job": j.id, "object": j.object, "attempt": attempts }));
    }
    Ok(retried)
}

/// `actual_micros` carries spend from earlier attempts of a retried job (0 on a first attempt); this attempt adds to it.
/// Without a reported cost (timeout), a dispatched job books its whole reservation.
fn fail_job(ctx: &Ctx, j: &JobRow, error: &str, marker: &str, actual_micros: Option<f64>) -> Res<bool> {
    let now = ctx.now_iso();
    let booked = actual_micros.unwrap_or(if j.state == "dispatched" { j.reserved_micros } else { 0.0 });
    let short = js::slice(error, 0, 300);
    let failed = ctx.db.tx(|| {
        let updated = ctx.db.run(
            "UPDATE auto_review_jobs SET state = 'auto-review-failed', error = ?, actual_micros = actual_micros + ?, updated_at = ?
          WHERE id = ? AND state = ? AND updated_at = ?",
            params![js::slice(error, 0, 500), number(booked), now, j.id, j.state, j.updated_at],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        append_audit(ctx, AuditInput {
            at: now, actor: "system:auto-review".into(), op: "auto-review.fail", object: j.object.clone(), prior_state: Some(j.state.clone()), new_state: Some("auto-review-failed".into()),
            reason: Some(short.clone().into_owned()), request_id: "auto-review".into(), data: json!({ "job": j.id }),
        })?;
        Ok(true)
    })?;
    if failed {
        log(ctx, marker, &json!({ "job": j.id, "object": j.object, "error": short }));
    }
    Ok(failed)
}

// ---------------------------------------------------------------- result (HMAC /internal/events)

/// Recompute outcomes, ledger and tiers after a designation changed (points and tiers re-check every time).
pub fn resettle(ctx: &Ctx, request_id: &str) -> Res<i64> {
    let Some(repo) = &ctx.repo else { return Ok(0) };
    let n = settle_ledger(ctx, repo, request_id)?;
    ctx.db.yield_lock();
    ctx.db.tx(|| refresh_all_tiers(ctx, request_id))?;
    Ok(n)
}

/// The `auto-review.result` event. `ev.result` is checked again here: the API does not trust the Lambda's parse any more
/// than the model's output.
pub fn apply_result(ctx: &Ctx, ev: &Object, request_id: &str) -> Res<Value> {
    let Some(j) = ctx.db.get::<JobRow>("SELECT * FROM auto_review_jobs WHERE id = ?", [ev.get("job_id").and_then(Value::as_str).unwrap_or("")])? else {
        return Err(not_found("job"));
    };
    if j.state != "dispatched" {
        return Ok(json!({ "job": j.id, "ignored": true, "state": j.state }));
    }
    let cost = ev.get("cost_micros").and_then(Value::as_f64).filter(|c| c.is_finite() && *c >= 0.0).map_or(j.reserved_micros, f64::ceil);
    let failed = |error: &str| -> Res<Value> {
        fail_job(ctx, &j, error, "auto-review-failed", Some(cost))?;
        hook(ctx, "onResult", &[]);
        Ok(json!({ "job": j.id, "state": "auto-review-failed" }))
    };
    if ev.get("ok") != Some(&Value::Bool(true)) {
        return failed(ev.get("error").and_then(Value::as_str).unwrap_or("auto reviewer reported failure"));
    }
    let citations = ev.get("input_citations").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    // Only this signed callback supplies a panel size. Older results and single-model jobs carry no split votes.
    let panel_size = ev.get("model").and_then(Value::as_str).map_or(0, |m| m.split('+').filter(|m| !m.is_empty()).count());
    let v = match parse_auto_review_output(&js::stringify(ev.get("result").unwrap_or(&Value::Null)), &j.kind, citations, panel_size)? {
        Ok(v) => v,
        Err(error) => return failed(&format!("result failed validation: {error}")),
    };
    let finding = j.kind == "finding";
    let repo = ctx.repo.as_deref();
    if let Some(original) = v.duplicate_of.as_deref().filter(|o| !o.is_empty()) {
        if repo.is_some_and(|r| original == j.object || bundle_of(r, original).is_none()) {
            return failed(&format!("duplicate_of {original} is not an existing finding"));
        }
        if finding && !is_earlier_finding(original, &j.object) {
            return failed(&format!("duplicate_of {original} is not earlier than {}", j.object));
        }
    }
    let now = ctx.now_iso();
    let model = ev.get("model").and_then(Value::as_str).map_or_else(|| model(ctx).to_owned(), |m| js::slice(m, 0, 200).into_owned());
    let bundle = if finding { repo.and_then(|r| bundle_of(r, &j.object)) } else { None };
    let node = if !finding { repo.and_then(|r| r.nodes.iter().find(|n| n.str("id") == Some(j.object.as_str()))) } else { None };
    let claimed = bundle.and_then(|b| b.finding.str("claimed_severity"));
    let execution_verified = j.kind == "object" && is_execution_deliverable(&j.object)
        && has_live_passing_attestation(ctx, &j.object, "crosstest", Some(&j.content_hash))?;
    let effect = designation_effect(&j.kind, v.severity.as_deref(), &v.verdict, Some(&j.object), claimed, Some(v.confidence), Some(&v.reasoning), execution_verified);
    // Prover rule detection from the current content (PRF-* ID, targets, links, pins), or the model's own flag (SEC-09).
    let proof_related = j.object.starts_with("PRF-")
        || bundle.is_some_and(|b| is_proof_related(&b.finding))
        || node.is_some_and(|n| is_proof_related(n))
        || v.proof_related;
    // Bind the designation to the finding record the reviewer was sent (recorded at dispatch). A job dispatched before
    // that column existed falls back to the current record.
    let hash = if finding { j.finding_hash.clone().or_else(|| bundle.map(finding_content_hash)) } else { None };
    let prior = designation_row(ctx, &j.object)?;
    let applied = ctx.db.tx(|| {
        let updated = ctx.db.run(
            "UPDATE auto_review_jobs SET state = 'done', actual_micros = actual_micros + ?, updated_at = ?
          WHERE id = ? AND state = 'dispatched' AND updated_at = ?",
            params![number(cost), now, j.id, j.updated_at],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        upsert_designation(ctx, DesignationUpsert {
            object: &j.object, kind: &j.kind, job: &j.id, content_hash: &j.content_hash, verdict: &v.verdict, severity: v.severity.clone().into(), confidence: v.confidence,
            duplicate_of: v.duplicate_of.clone().into(), citations: js::stringify(&json!(v.citations)), reasoning: &v.reasoning, model: &model, cost_micros: cost, effect, at: &now,
            proof_related, finding_hash: hash.as_deref(),
        })?;
        append_audit(ctx, AuditInput {
            at: now.clone(), actor: "system:auto-review".into(), op: "auto-review.designate", object: j.object.clone(), prior_state: prior.map(|p| p.verdict),
            new_state: Some(v.verdict.clone()), request_id: request_id.into(), reason: None,
            data: json!({
                "job": j.id, "kind": j.kind, "content_hash": j.content_hash, "verdict": v.verdict, "severity": v.severity, "confidence": js::num(v.confidence),
                "duplicate_of": v.duplicate_of, "citations": v.citations, "reasoning": v.reasoning, "model": model, "cost_micros": js::num(cost), "effect": effect, "at": now,
                "proof_related": proof_related, "finding_hash": hash,
            }),
        })?;
        Ok(true)
    })?;
    if !applied {
        let state = ctx.db.get::<String>("SELECT state FROM auto_review_jobs WHERE id = ?", [&j.id])?;
        return Ok(json!({ "job": j.id, "ignored": true, "state": state }));
    }
    let posted = if hook(ctx, "scheduleResettle", &[request_id.into()]) { 0 } else { resettle(ctx, request_id)? };
    hook(ctx, "onResult", &[]);
    Ok(json!({ "job": j.id, "state": "done", "object": j.object, "verdict": v.verdict, "effect": effect, "advisory": proof_related, "ledger_posted": posted }))
}

// ---------------------------------------------------------------- maintainer actions

fn existing_designation(ctx: &Ctx, object: &str) -> Res<DesignationRow> {
    designation_row(ctx, object)?.ok_or_else(|| not_found(&format!("designation {object}")))
}

/// `shrincs-admin auto-review confirm <object>`: a maintainer confirms a provisional (high/critical) designation.
pub fn confirm_designation(ctx: &Ctx, object: &str, actor: &str, reason: &str, request_id: &str) -> Res<Value> {
    let d = existing_designation(ctx, object)?;
    let exec_verified = row_execution_verified(ctx, &d)?;
    if !d.needs_confirmation(claimed_severity_of(ctx.repo.as_deref(), object).as_deref(), exec_verified) {
        return invalid(format!("{object}: designation is not provisional"));
    }
    if d.confirmed_by.is_some_and(|by| !by.is_empty()) {
        return Ok(json!({ "object": object, "confirmed": true, "already": true }));
    }
    if js::trim(reason).is_empty() {
        return invalid("reason is required");
    }
    let now = ctx.now_iso();
    ctx.db.tx(|| {
        ctx.db.run("UPDATE designations SET confirmed_by = ?, confirmed_at = ? WHERE object = ?", [actor, &now, object])?;
        append_audit(ctx, AuditInput {
            at: now.clone(), actor: actor.into(), op: "auto-review.confirm", object: object.into(), prior_state: Some("provisional".into()), new_state: Some("confirmed".into()),
            reason: Some(js::slice(reason, 0, 500).into_owned()), request_id: request_id.into(), data: json!({ "confirmed_by": actor, "confirmed_at": now }),
        })
    })?;
    Ok(json!({ "object": object, "confirmed": true, "ledger_posted": resettle(ctx, request_id)? }))
}

/// `shrincs-admin auto-review prover-verified <FND> --evidence "…"`: record that a completed proof development compiles
/// and the verifier agrees it is valid. Only then does a proof-related (advisory) designation take effect; high and
/// critical still need `confirm`. The evidence (CI run, commit, verifier) is public in the audit log.
pub fn prover_verified(ctx: &Ctx, object: &str, actor: &str, evidence: &str, request_id: &str) -> Res<Value> {
    let d = existing_designation(ctx, object)?;
    if d.proof_related != 1 {
        return invalid(format!("{object}: designation is not proof-related"));
    }
    if js::trim(evidence).is_empty() {
        return invalid("evidence is required (the proof development, its compiling CI run and the verifier's verdict)");
    }
    if d.prover_verified_by.is_some_and(|by| !by.is_empty()) {
        return Ok(json!({ "object": object, "prover_verified": true, "already": true }));
    }
    let now = ctx.now_iso();
    let evidence = js::slice(js::trim(evidence), 0, 2000);
    let ledger_posted = ctx.db.tx(|| {
        ctx.db.run("UPDATE designations SET prover_verified_by = ?, prover_verified_at = ?, prover_evidence = ? WHERE object = ?", [actor, &now, &evidence, object])?;
        append_audit(ctx, AuditInput {
            at: now.clone(), actor: actor.into(), op: "auto-review.prover-verified", object: object.into(), prior_state: Some("advisory".into()), new_state: Some("prover-verified".into()),
            reason: Some(js::slice(&evidence, 0, 500).into_owned()), request_id: request_id.into(), data: json!({ "by": actor, "at": now, "evidence": evidence }),
        })?;
        resettle(ctx, request_id)
    })?;
    Ok(json!({ "object": object, "prover_verified": true, "ledger_posted": ledger_posted }))
}

/// `shrincs-admin auto-review clear <object>`: withdraw a designation (its effect and ledger entries reverse).
pub fn clear_designation(ctx: &Ctx, object: &str, actor: &str, reason: &str, request_id: &str) -> Res<Value> {
    let d = existing_designation(ctx, object)?;
    if js::trim(reason).is_empty() {
        return invalid("reason is required");
    }
    let now = ctx.now_iso();
    ctx.db.tx(|| {
        ctx.db.run("DELETE FROM designations WHERE object = ?", [object])?;
        append_audit(ctx, AuditInput {
            at: now, actor: actor.into(), op: "auto-review.clear", object: object.into(), prior_state: Some(d.verdict), new_state: Some("cleared".into()),
            reason: Some(js::slice(reason, 0, 500).into_owned()), request_id: request_id.into(), ..Default::default()
        })
    })?;
    Ok(json!({ "object": object, "cleared": true, "ledger_posted": resettle(ctx, request_id)? }))
}

/// A failure recorded before the Lambda told rejections apart (session 23): Bedrock refused the request before any
/// inference (a ValidationException, e.g. "`temperature` is deprecated for this model"), yet the worst case was booked.
/// Newer rows say MODEL_CALL_REJECTED in the Lambda and already book only real usage, so they are never reset.
pub fn failed_without_usage(error: Option<&str>) -> bool {
    static LEGACY_REJECTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
        r"^model call failed: (?:ValidationException: |AccessDeniedException: |ResourceNotFoundException: )?The model returned the following errors",
        r"|^model call failed: (?:ValidationException|AccessDeniedException|ResourceNotFoundException)(?-u:\b)",
    )).unwrap());
    error.is_some_and(|e| LEGACY_REJECTED.is_match(e))
}

/// `shrincs-admin auto-review retry [--object <ID>] [--dry-run]`: requeue `auto-review-failed` jobs. Spend wrongly
/// booked for a call the provider rejected before inference is reset to zero; any other recorded spend stays on the
/// row and the retry's cost is added to it. One audit row per requeued job.
pub fn retry_failed(ctx: &Ctx, object: Option<&str>, dry_run: bool, actor: &str, request_id: &str) -> Res<Value> {
    let rows = match object.filter(|o| !o.is_empty()) {
        Some(object) => {
            let rows = ctx.db.all::<JobRow>("SELECT * FROM auto_review_jobs WHERE state = 'auto-review-failed' AND object = ? ORDER BY created_at, id", [object])?;
            if rows.is_empty() {
                return Err(not_found(&format!("no auto-review-failed job for {object}")));
            }
            rows
        }
        None => ctx.db.all::<JobRow>("SELECT * FROM auto_review_jobs WHERE state = 'auto-review-failed' ORDER BY created_at, id", [])?,
    };
    let reset = |j: &JobRow| if failed_without_usage(j.error.as_deref()) { j.actual_micros } else { 0.0 };
    let retried: Vec<Value> = rows.iter().map(|j| {
        json!({ "job": j.id, "object": j.object, "reset_micros": js::num(reset(j)), "kept_micros": js::num(j.actual_micros - reset(j)) })
    }).collect();
    if !dry_run {
        let now = ctx.now_iso();
        ctx.db.tx(|| rows.iter().try_for_each(|j| {
            let (reset, kept) = (reset(j), j.actual_micros - reset(j));
            ctx.db.run(
                "UPDATE auto_review_jobs SET state = 'queued', reserved_micros = 0, actual_micros = ?, error = NULL, updated_at = ? WHERE id = ? AND state = 'auto-review-failed'",
                params![number(kept), now, j.id],
            )?;
            append_audit(ctx, AuditInput {
                at: now.clone(), actor: actor.into(), op: "auto-review.retry", object: j.object.clone(), prior_state: Some("auto-review-failed".into()), new_state: Some("queued".into()),
                reason: Some(js::slice(j.error.as_deref().unwrap_or(""), 0, 300).into_owned()), request_id: request_id.into(),
                data: json!({ "job": j.id, "prior_actual_micros": js::num(j.actual_micros), "reset_micros": js::num(reset), "kept_micros": js::num(kept) }),
            }).map(drop)
        }))?;
    }
    Ok(json!({ "retried": retried, "dry_run": dry_run }))
}

/// `env` is the process environment of the caller: the shrincs-admin CLI builds a context without the
/// dispatcher runtime, so it reports the configuration the API service would start with (same api.env).
pub fn auto_review_status(ctx: &Ctx, env: Option<Env>) -> Res<Value> {
    let (cfg, limits_usd) = match runtime(ctx) {
        Some(_) => (Some((model(ctx).to_owned(), runtime_text(ctx, "functionName").map(str::to_owned))), limits(ctx)),
        None => {
            let s = env.and_then(auto_review_enabled);
            let lim = s.as_ref().map_or_else(|| env.map_or_else(|| limits(ctx), |e| limits_from_env(e).to_json()), |s| s.limits.to_json());
            (s.map(|s| (s.model, Some(s.function_name))), lim)
        }
    };
    let states = ctx.db.all::<(String, i64)>("SELECT state, COUNT(*) AS n FROM auto_review_jobs GROUP BY state ORDER BY state", [])?;
    let unconfirmed = ctx.db.all::<DesignationRow>("SELECT * FROM designations WHERE confirmed_by IS NULL ORDER BY object", [])?;
    let advisory = ctx.db.all::<String>("SELECT object FROM designations WHERE proof_related = 1 AND prover_verified_by IS NULL ORDER BY object", [])?;
    let mut provisional: Vec<&str> = vec![];
    for r in &unconfirmed {
        let exec_verified = row_execution_verified(ctx, r)?;
        if r.needs_confirmation(claimed_severity_of(ctx.repo.as_deref(), &r.object).as_deref(), exec_verified) {
            provisional.push(r.object.as_str());
        }
    }
    let s = spend(ctx, ctx.now())?;
    Ok(json!({
        "enabled": cfg.is_some(), "model": cfg.as_ref().map(|c| &c.0), "function_name": cfg.as_ref().map(|c| &c.1), "jobs": states.into_iter().map(|(s, n)| (s, n.into())).collect::<Object>(),
        "spend_usd": { "day": js::num(s.day_micros / M), "month": js::num(s.month_micros / M) }, "limits_usd": limits_usd, "provisional": provisional, "advisory": advisory,
    }))
}

// ---------------------------------------------------------------- rebuild replay (snapshot.ts)

/// Rebuild: one audit entry into the designations and jobs tables. True when it was an auto-review entry.
pub fn replay_auto_review(ctx: &Ctx, e: &AuditEntry) -> Res<bool> {
    // `String(d[key] ?? fallback)`.
    let or = |key: &str, fallback: &str| e.data.get(key).filter(|v| !v.is_null()).map_or_else(|| fallback.to_owned(), |v| js::string_of(Some(v)));
    let text = |key: &str| js::string_of(e.data.get(key));
    match e.op.as_str() {
        "auto-review.designate" => {
            let (job, kind, content_hash) = (text("job"), text("kind"), text("content_hash"));
            let cost = js::number_of(e.data.get("cost_micros").filter(|v| !v.is_null()).or(Some(&json!(0))));
            let confidence = js::number_of(e.data.get("confidence"));
            if !cost.is_finite() || !confidence.is_finite() {
                return Err(Error::Internal("SQLite bind parameter must be a finite number".into()));
            }
            upsert_designation(ctx, DesignationUpsert {
                object: &e.object, kind: &kind, job: &job, content_hash: &content_hash, verdict: &text("verdict"), severity: bind(e.data.get("severity"))?,
                confidence, duplicate_of: bind(e.data.get("duplicate_of"))?,
                citations: js::stringify(e.data.get("citations").filter(|v| !v.is_null()).unwrap_or(&json!([]))), reasoning: &or("reasoning", ""), model: &or("model", ""),
                cost_micros: cost, effect: &text("effect"), at: &or("at", &e.at), proof_related: e.data.get("proof_related") == Some(&Value::Bool(true)),
                finding_hash: e.data.get("finding_hash").and_then(Value::as_str),
            })?;
            ctx.db.run(
                "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, actual_micros, day, month, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET state = 'done', actual_micros = excluded.actual_micros",
                params![job, kind, e.object, content_hash, number(cost), js::slice(&e.at, 0, 10), js::slice(&e.at, 0, 7), e.at, e.at],
            )?;
        }
        "auto-review.confirm" => {
            ctx.db.run("UPDATE designations SET confirmed_by = ?, confirmed_at = ? WHERE object = ?", [&or("confirmed_by", &e.actor), &or("confirmed_at", &e.at), &e.object])?;
        }
        "auto-review.prover-verified" => {
            ctx.db.run(
                "UPDATE designations SET prover_verified_by = ?, prover_verified_at = ?, prover_evidence = ? WHERE object = ?",
                [&or("by", &e.actor), &or("at", &e.at), &or("evidence", ""), &e.object],
            )?;
        }
        "auto-review.clear" => {
            ctx.db.run("DELETE FROM designations WHERE object = ?", [&e.object])?;
        }
        // Queue state is operational; a rebuilt API re-queues from the next import.
        "auto-review.enqueue" | "auto-review.dispatch" | "auto-review.fail" | "auto-review.backfill" | "auto-review.budget" | "auto-review.retry" => {}
        _ => return Ok(false),
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        checker::{loader, model::{FindingBundle, RecordFile, RepoContent}},
        context::{ApiConfig, ApiSecrets, App, CallError, Content, DiskLoader, Flags, Host, Outbound},
        db::{Db, open_db},
        mirror_feedback::{record_mirror_feedback, record_mirror_published},
    };
    use std::sync::Arc;

    struct FixedClock;
    impl Host for FixedClock {
        fn now(&self) -> Ms { 1_797_400_000_000 }
        fn random(&self) -> f64 { 0.0 }
        fn random_bytes(&self, n: usize) -> Vec<u8> {
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let i = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            i.to_be_bytes().into_iter().cycle().take(n).collect()
        }
    }
    struct NoOutbound;
    impl Outbound for NoOutbound {
        fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> { unreachable!() }
    }

    fn make_record(id: &str, data: Value, body: &str) -> Arc<RecordFile> {
        Arc::new(RecordFile { path: format!("findings/{id}/finding.md"), data, body: body.to_owned() })
    }

    fn test_ctx_with_repo(repo: RepoContent) -> (Arc<App>, crate::db::Shared, Ctx) {
        test_ctx_with_flags(repo, Flags::default(), Box::new(NoOutbound))
    }

    fn test_ctx_with_flags(repo: RepoContent, flags: Flags, outbound: Box<dyn Outbound>) -> (Arc<App>, crate::db::Shared, Ctx) {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let content = Content {
            policy: loader::load_policy(root).unwrap().into(),
            governance: loader::load_governance(root).unwrap().into(),
            repo: Some(Arc::new(repo)),
            repo_root: root.to_string_lossy().into_owned().into(),
        };
        let app = Arc::new(App::new(
            Box::new(FixedClock), outbound, Box::new(DiskLoader),
            ApiConfig::default(), ApiSecrets::default(), flags, content,
        ));
        let db = open_db(None).unwrap();
        let ctx = app.ctx(Db::hold(&db));
        (app, db, ctx)
    }

    struct RecordingOutbound(Arc<Mutex<Vec<Value>>>);
    impl Outbound for RecordingOutbound {
        fn call(&self, dep: &str, function: &str, args: &[Value]) -> Result<Value, CallError> {
            if dep == "autoReview" && function == "invoke" {
                self.0.lock().push(args[1].clone());
            }
            Ok(Value::Null)
        }
    }

    fn simple_repo(body: &str) -> RepoContent {
        let finding = FindingBundle {
            dir: "findings/FND-000010".into(),
            finding: make_record("FND-000010", json!({
                "id": "FND-000010", "authors": [10], "title": "Nonce reuse in WOTS+TW signing path",
                "claim": "Repeated tweak index causes WOTS+TW forgery in signing path.",
                "claimed_severity": "high", "created": "2026-12-15T00:00:00Z",
                "targets": ["COD-libshrincs-sign"],
            }), body),
            reviews: vec![],
            decisions: vec![],
            withdrawal: None,
            evidence: vec![],
        };
        RepoContent { findings: vec![finding], ..Default::default() }
    }

    #[test]
    fn caps_default_and_env_overrides_are_positive_finite() {
        assert_eq!((PER_ITEM_USD, PER_DAY_USD, PER_MONTH_USD), (2.0, 30.0, 800.0));
        let vars: HashMap<&str, &str> = [
            ("AUTO_REVIEW_FUNCTION_NAME", "reviewer"),
            ("AUTO_REVIEW_ITEM_CAP_USD", "1.5"),
            ("AUTO_REVIEW_DAILY_CAP_USD", " 12.5 "),
            ("AUTO_REVIEW_MONTHLY_CAP_USD", "500"),
        ].into_iter().collect();
        let env = |k: &str| vars.get(k).map(|v| (*v).to_owned());
        let s = auto_review_enabled(&env).unwrap();
        assert_eq!((s.function_name.as_str(), s.model.as_str()), ("reviewer", DEFAULT_AUTO_REVIEW_MODEL));
        assert_eq!(s.limits, AutoReviewLimits { per_item_usd: 1.5, per_day_usd: 12.5, per_month_usd: 500.0 });
        for bad in ["", "  ", "private-value", "NaN", "inf", "Infinity", "-Infinity", "0", "-1", "1e-10", "1e305", "1e309"] {
            let vars: HashMap<&str, &str> = [
                ("AUTO_REVIEW_FUNCTION_NAME", "reviewer"),
                ("AUTO_REVIEW_ITEM_CAP_USD", bad),
                ("AUTO_REVIEW_DAILY_CAP_USD", bad),
                ("AUTO_REVIEW_MONTHLY_CAP_USD", bad),
            ].into_iter().collect();
            let env = |k: &str| vars.get(k).map(|v| (*v).to_owned());
            let s = auto_review_enabled(&env).unwrap();
            assert_eq!(s.limits, AutoReviewLimits::default(), "{bad:?}");
        }
    }

    fn node_repo(body: &str) -> RepoContent {
        RepoContent {
            nodes: vec![Arc::new(RecordFile {
                path: "graph/spec/SPEC-000001.md".into(),
                data: json!({ "id": "SPEC-000001", "authors": [10], "title": "Spec node", "kind": "spec" }),
                body: body.to_owned(),
            })],
            ..Default::default()
        }
    }

    #[test]
    fn enqueue_from_import_supersedes_older_queued_jobs_for_same_object() {
        let base_flags = Flags { auto_review: Some(json!({ "functionName": "reviewer", "model": "m" })), ..Default::default() };
        let (_app, _db, ctx) = test_ctx_with_flags(node_repo("body one"), base_flags, Box::new(NoOutbound));
        let first_hash = hash_record(&ctx.repo.as_ref().unwrap().nodes[0]);
        // An existing row makes the next import queue instead of recording backlog.
        ctx.db.run(
            "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES ('ARJ-seed', 'object', 'SPEC-999999', 'seed', 'done', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();
        let repo = ctx.repo.clone().unwrap();
        let e1 = enqueue_from_import(&ctx, &repo, "req-1").unwrap();
        assert_eq!((e1.queued, e1.backlog), (1, 0));
        let second = node_repo("body two");
        let e2 = enqueue_from_import(&ctx, &second, "req-2").unwrap();
        assert_eq!((e2.queued, e2.backlog), (1, 0));
        // Unstarted zero-spend row was removed cleanly so reverting to `first_hash` can be queued again.
        let rows = ctx.db.all::<(String, String)>("SELECT content_hash, state FROM auto_review_jobs WHERE object = 'SPEC-000001' ORDER BY rowid", []).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].1, "queued");
        assert_ne!(rows[0].0, first_hash);

        // Reverting back to `first_hash` queues cleanly without UNIQUE collision.
        let e3 = enqueue_from_import(&ctx, &repo, "req-3").unwrap();
        assert_eq!((e3.queued, e3.backlog), (1, 0));
        let rows = ctx.db.all::<(String, String)>("SELECT content_hash, state FROM auto_review_jobs WHERE object = 'SPEC-000001' ORDER BY rowid", []).unwrap();
        assert_eq!(rows, vec![(first_hash.clone(), "queued".into())]);

        // A retried queued row with recorded spend is kept as `skipped` (not deleted) so spend accounting stays exact.
        ctx.db.run("UPDATE auto_review_jobs SET attempts = 1, actual_micros = 50000 WHERE object = 'SPEC-000001'", []).unwrap();
        let e4 = enqueue_from_import(&ctx, &second, "req-4").unwrap();
        assert_eq!((e4.queued, e4.backlog), (1, 0));
        let rows = ctx.db.all::<(String, String)>("SELECT content_hash, state FROM auto_review_jobs WHERE object = 'SPEC-000001' ORDER BY rowid", []).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], (first_hash, "skipped".into()));
        assert_eq!(rows[1].1, "queued");
    }

    #[test]
    fn dispatch_refuses_when_remaining_day_or_month_cap_cannot_fit_per_item() {
        let limits = json!({ "perItemUsd": 2.0, "perDayUsd": 30.0, "perMonthUsd": 800.0 });
        let flags = Flags { auto_review: Some(json!({ "functionName": "reviewer", "model": "m", "limits": limits })), ..Default::default() };
        for (spent_micros, spent_day_offset, expected_refusal) in [
            (29_500_000.0, 0, Some("day-cap")),    // $29.50 spent today of $30/day -> $0.50 left < $2/item -> refuse & keep queued
            (799_000_000.0, 1, Some("month-cap")), // $799 spent this month of $800/month -> $1 left < $2/item -> refuse & keep queued
            (28_000_000.0, 0, None),               // $28.00 spent today -> $2.00 left fits per_item -> dispatch
        ] {
            let invocations = Arc::new(Mutex::new(Vec::new()));
            let (_app, _db, ctx) = test_ctx_with_flags(
                simple_repo("body"),
                flags.clone(),
                Box::new(RecordingOutbound(invocations.clone())),
            );
            let now = ctx.now();
            let day = js::utc_day(now);
            let month = day[..7].to_owned();
            let spent_day = if spent_day_offset == 0 { day.clone() } else { "1999-01-01".into() };
            ctx.db.run(
                "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, actual_micros, day, month, created_at, updated_at) VALUES ('ARJ-spent', 'finding', 'FND-000001', 's', 'done', ?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![number(spent_micros), spent_day, month],
            ).unwrap();
            let hash = finding_content_hash(&ctx.repo.as_ref().unwrap().findings[0]);
            ctx.db.run(
                "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES ('ARJ-target', 'finding', 'FND-000010', ?, 'queued', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [&hash],
            ).unwrap();
            let out = dispatch(&ctx, &|| false).unwrap();
            assert_eq!(out.refused, expected_refusal);
            let invoked = invocations.lock();
            if expected_refusal.is_some() {
                assert!(out.dispatched.is_empty());
                assert!(invoked.is_empty());
                let state: String = ctx.db.get("SELECT state FROM auto_review_jobs WHERE id = 'ARJ-target'", []).unwrap().unwrap();
                assert_eq!(state, "queued");
            } else {
                assert_eq!(out.dispatched, vec!["ARJ-target".to_owned()]);
                assert_eq!(invoked.len(), 1);
                assert_eq!(invoked[0]["budget_micros"].as_f64(), Some(2_000_000.0));
                let reserved: f64 = ctx.db.get("SELECT reserved_micros FROM auto_review_jobs WHERE id = 'ARJ-target'", []).unwrap().unwrap();
                assert_eq!(reserved, 2_000_000.0);
            }
        }
    }

    #[test]
    fn page_hints_extract_page_ranges_from_pdf_symbols() {
        assert_eq!(page_hints_for_pdf("Section 2.2 H_grind (pp. 7-8, 12), Appendix D.4 (p. 109)"), Some("7,8,12,109".into()));
        assert_eq!(page_hints_for_pdf("Sections 6.3, 6.6 (pp. 77–78, 82, 85–86)"), Some("77,78,82,85,86".into()));
        assert_eq!(page_hints_for_pdf("Definition 4.12 and Table 5"), None);
        assert_eq!(page_hints_for_pdf("Theorem 4.2 and Remark 4.4 (p. 48)"), Some("48".into()));
    }

    #[test]
    fn padded_record_does_not_evict_evidence_and_preserves_review_diversity() {
        let earlier = FindingBundle {
            dir: "findings/FND-000001".into(),
            finding: make_record("FND-000001", json!({
                "id": "FND-000001", "authors": [10], "title": "Nonce reuse in WOTS+TW signing path",
                "claim": "Repeated tweak index causes WOTS+TW forgery in signing path.",
                "claimed_severity": "high", "created": "2026-12-15T00:00:00Z",
                "targets": ["COD-libshrincs-sign"],
            }), "Earlier finding body"),
            reviews: vec![],
            decisions: vec![],
            withdrawal: None,
            evidence: vec![],
        };
        let mut reviews = Vec::new();
        for i in 1..=6 {
            let verdict = match i { 5 => "invalid", 6 => "duplicate-of", _ => "valid" };
            let mut data = json!({
                "id": format!("REV-00000{i}"), "authors": [100 + i], "subject": "FND-000002",
                "verdict": verdict, "created": format!("2026-12-16T0{i}:00:00Z"),
                "severity_assessment": { "level": "medium" }, "reviewer_confidence": 0.9,
            });
            if verdict == "duplicate-of" {
                data["duplicate_of"] = json!("FND-000001");
            }
            reviews.push(Arc::new(RecordFile {
                path: format!("findings/FND-000002/reviews/REV-00000{i}.md"),
                data,
                body: "r".repeat(12_000),
            }));
        }
        let target = FindingBundle {
            dir: "findings/FND-000002".into(),
            finding: make_record("FND-000002", json!({
                "id": "FND-000002", "authors": [20], "title": "Nonce reuse in WOTS+TW signing path variant",
                "claim": "Repeated tweak index causes WOTS+TW forgery in signing path.",
                "claimed_severity": "high", "created": "2026-12-16T00:00:00Z",
                "targets": ["COD-libshrincs-sign"],
            }), &"P".repeat(120_000)),
            reviews,
            decisions: vec![],
            withdrawal: None,
            evidence: vec![],
        };
        let repo = RepoContent { findings: vec![earlier, target], ..Default::default() };
        let (_app, _db, ctx) = test_ctx_with_repo(repo);

        // Publish mirror thread (SEC-13) and record authoritative maintainer feedback + community noise.
        let pub_ev = json!({
            "finding_id": "FND-000002", "mirror_key": "libshrincs", "mirror_repo": "shrincsnet/libshrincs",
            "kind": "issue", "github_number": 77, "github_url": "https://github.com/shrincsnet/libshrincs/issues/77",
            "pinned_commit": "a".repeat(40), "state": "open",
        });
        assert_eq!(record_mirror_published(&ctx, pub_ev.as_object().unwrap(), "req-pub").unwrap()["recorded"], true);
        let auth_ev = json!({
            "finding_id": "FND-000002", "mirror_key": "libshrincs", "mirror_repo": "shrincsnet/libshrincs",
            "github_number": 77, "github_event_id": "evt-auth-1", "actor_github_id": 999,
            "actor_login": "maintainer", "repo_permission": "maintain",
            "labels": ["shrincs:invalid"], "body": format!("AUTHORITATIVE_MARKER {}", "m".repeat(15_000)),
        });
        assert_eq!(record_mirror_feedback(&ctx, auth_ev.as_object().unwrap(), "req-fb").unwrap()["recorded"], true);

        // Insert large failing execution attestations to push initial payload > 240 KB alongside the 120 KB padded record.
        for (idx, jt) in ["harness-untrusted", "crosstest", "lean-build", "rocq-build"].iter().enumerate() {
            let marker = if idx == 0 { "FAIL_LOG_MARKER" } else { "EXTRA_FAIL_LOG" };
            ctx.db.run(
                "INSERT INTO execution_attestations (object, content_hash, job_type, status, exit_code, duration_s, log_excerpt, at, delivery_key)
                 VALUES ('FND-000002', 'h1', ?, 'failed', 1, 5, ?, '2026-12-16T10:00:00Z', ?)",
                params![jt, format!("{marker} {}", "x".repeat(15_000)), format!("dk-{idx}")],
            ).unwrap();
        }
        let job_row = JobRow {
            id: "ARJ-1".into(), kind: "finding".into(), object: "FND-000002".into(),
            content_hash: "h1".into(), state: "queued".into(), ..Default::default()
        };
        let payload = build_job(&ctx, &job_row, 2_000_000.0, ctx.now()).unwrap();
        let serialized_len = js::byte_len(&js::stringify(&payload));
        assert!(serialized_len <= MAX_LAMBDA_EVENT_BYTES, "payload {serialized_len} > {MAX_LAMBDA_EVENT_BYTES}");

        // Attacker-padded record MUST be trimmed first; neighbours, authoritative mirror_feedback, attestations, and reviews survive!
        let nbrs = payload["neighbours"].as_array().unwrap();
        assert_eq!(nbrs.len(), 1);
        assert_eq!(nbrs[0]["id"], "FND-000001");
        let mfs = payload["mirror_feedback"].as_array().unwrap();
        assert_eq!(mfs.len(), 1);
        assert!(mfs[0]["text"]["content"].as_str().unwrap().contains("AUTHORITATIVE_MARKER"));
        let atts = payload["attestations"].as_array().unwrap();
        assert_eq!(atts.len(), 4);
        assert!(atts.iter().any(|a| a["log_excerpt"]["content"].as_str().unwrap().contains("FAIL_LOG_MARKER")));
        let revs = payload["reviews"].as_array().unwrap();
        let verdicts: HashSet<&str> = revs.iter().filter_map(|r| r["verdict"].as_str()).collect();
        assert!(verdicts.contains("invalid") && verdicts.contains("duplicate-of") && verdicts.contains("valid"));
        // Record was capped from 120 KB down to <= 48 KB fair share.
        assert!(payload["record"]["content"].as_str().unwrap().len() < 60_000);

        // Also directly test verdict-diversity ordering when capping > 4 reviews.
        let mut raw_list = Vec::new();
        for i in 1..=10 {
            raw_list.push(RawReview {
                id: format!("REV-{i:06}"), reviewer: Some(i), verdict: "valid".into(),
                severity: None, confidence: None, reproduction: None, duplicate_of: None,
                narrower_claim: None, evidence_receipts: vec![], created: format!("2026-12-16T00:{i:02}:00Z"),
                text: String::new(),
            });
        }
        for (i, v) in [(11, "invalid"), (12, "duplicate-of"), (13, "valid-narrower")] {
            raw_list.push(RawReview {
                id: format!("REV-{i:06}"), reviewer: Some(i), verdict: v.into(),
                severity: None, confidence: None, reproduction: None, duplicate_of: None,
                narrower_claim: None, evidence_receipts: vec![], created: format!("2026-12-16T01:{i:02}:00Z"),
                text: String::new(),
            });
        }
        let picked = select_diverse_review_indices(&raw_list, 4);
        let picked_verdicts: HashSet<&str> = picked.iter().map(|&idx| raw_list[idx].verdict.as_str()).collect();
        assert_eq!(picked_verdicts, HashSet::from(["valid", "invalid", "duplicate-of", "valid-narrower"]));
    }

    #[test]
    fn neighbours_excludes_closed_states_and_caches_with_incremental_patch() {
        let mk = |id: &str, withdrawn: bool| FindingBundle {
            dir: format!("findings/{id}"),
            finding: make_record(id, json!({
                "id": id, "authors": [10], "title": "Goldilocks modular reduction carry bug",
                "claim": "Modular reduction overflows on canonical Goldilocks prime limb.",
                "claimed_severity": "medium", "created": "2026-12-15T00:00:00Z",
                "targets": ["COD-goldilocks-mod"],
            }), "body"),
            reviews: vec![],
            decisions: vec![],
            withdrawal: withdrawn.then(|| make_record("WDL-1", json!({"id": "WDL-1"}), "")),
            evidence: vec![],
        };
        let repo = RepoContent {
            findings: vec![mk("FND-000001", false), mk("FND-000002", true), mk("FND-000003", false), mk("FND-1000001", false)],
            ..Default::default()
        };
        let (_app, _db, ctx) = test_ctx_with_repo(repo);
        let repo_arc = ctx.repo.as_ref().unwrap();
        let target = &repo_arc.findings[3].finding;
        let query_text = "Goldilocks modular reduction carry bug\nModular reduction overflows on canonical Goldilocks prime limb.";

        // 7-digit ID ordering works.
        assert!(is_earlier_finding("FND-999999", "FND-1000001"));
        assert!(is_earlier_finding("FND-000001", "FND-1000001"));

        // First call populates cache; withdrawn FND-000002 is excluded, live FND-000001 & FND-000003 are returned.
        let n1 = neighbours(&ctx, repo_arc, "FND-1000001", target, query_text).unwrap();
        let ids1: Vec<&str> = n1.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids1, vec!["FND-000001", "FND-000003"]);
        let snap1 = ctx.app.state.get(NeighbourStateCache::default).0.lock().clone().unwrap();

        // Second call reuses the exact same cached Arc snapshot (O(1) hit, zero derive_finding calls).
        let n2 = neighbours(&ctx, repo_arc, "FND-1000001", target, query_text).unwrap();
        assert_eq!(n2.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["FND-000001", "FND-000003"]);
        let snap2 = ctx.app.state.get(NeighbourStateCache::default).0.lock().clone().unwrap();
        assert!(Arc::ptr_eq(&snap1, &snap2));

        // Designate FND-000003 as `invalid` (refuted); incremental patch updates eligibility immediately.
        ctx.db.run(
            "INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, citations, reasoning, model, cost_micros, effect, at, proof_related)
             VALUES ('FND-000003', 'finding', 'ARJ-3', 'h3', 'invalid', NULL, 0.9, '[]', 'nope', 'm', 0, 'decides', '2026-12-16T12:00:00Z', 0)",
            [],
        ).unwrap();
        let n3 = neighbours(&ctx, repo_arc, "FND-1000001", target, query_text).unwrap();
        assert_eq!(n3.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["FND-000001"]);
    }
}
