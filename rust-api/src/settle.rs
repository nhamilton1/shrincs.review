//! Ledger settlement (01 §9, REQ-901–903, REQ-908, REQ-1108, REQ-5104).
//!
//! After each import of `main` and each designation change, recompute the points that the published rules assign (checker
//! `derive_finding` + `points_for_outcomes` for decided findings; `object_points` for accepted graph nodes, deliverables and
//! matched object reviews, issue #584) and append the difference to the ledger: new entries for new outcomes, reversal
//! entries when an outcome changed. Entries are never edited or deleted. Runs inside the API so the ledger stays the single
//! source of credit. The first run after a release that widens the rules is the backfill: everything already accepted on
//! `main` is "new" to the ledger and is posted once, with daily caps applied on each record's own acceptance day.
use crate::{
    autoreview::designation_lookup,
    checker::{
        auto_review::{Designation, designation_requires_confirmation, has_unverified_execution_caveat},
        derive::{
            CountedReview, DeriveContext, FindingOutcome, classify_reviews, derive_finding, derive_node_assessment, is_amnesty_promoted_graveyard, latest_round,
            node_decision_outcome, raw_authors, supersessions,
        },
        follow_ups::FOLLOW_UP_SUBJECT_PREFIX,
        governance::bug_credit_subject,
        model::{FindingBundle, RecordFile, RepoContent},
        points::{
            BREADTH_BONUS_EVENT, BUG_REPORT_ACCEPTED_EVENT, LedgerDraft, OBJECT_POINT_EVENTS, OBJECT_REJECTED_EVENT, OBJECT_REVIEW_MATCHED_EVENT,
            OBJECT_REVIEW_MISMATCHED_EVENT, ObjectPointsFacts, OutcomePointsOptions, PaidSoFar, PointsHistory, PointsPolicy, REVERSAL_EVENT,
            SECURITY_REPORT_ACCEPTED_EVENT, finder_shares, is_reversal_event, object_points, points_for_outcomes, reconcile_ledger, split_half_even,
        },
        policy::Policy,
    },
    context::Ctx, db::Args, graveyard_mission::{misalignment_finding_origin_credit, misalignment_origin_bonus_drafts}, implementers::QUESTION_SUFFIX, js, linked_accounts::linked_accounts,
    ops::{LedgerInput, post_ledger}, tasks::{derive_ctx_without_designations, memoized_reads}, util::{Error, Res, numbers, parse_json},
};
use indexmap::IndexMap;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{cell::{OnceCell, RefCell}, collections::{HashMap, HashSet}, rc::Rc, sync::{Arc, LazyLock}};

crate::row! {
    struct LedgerRow {
        seq: i64, person: i64, centipoints: f64, event: String, subject: String, policy_version: String, reverses: Option<i64>,
        /// JSON of the agent declaration stored with the row. Not part of the reconciliation.
        agent: Option<String>,
    }
}

const REVERSAL_OF: &str = "reversal-of:";

/// The event a take-back reverses, from its note.
fn reversed_event(d: &LedgerDraft) -> Option<&str> {
    d.note.as_deref()?.strip_prefix(REVERSAL_OF)
}

/// Ledger rows in the shape `reconcile_ledger` expects (take-backs carry `reversal-of:<event>`).
fn posted_drafts(rows: &[LedgerRow], by_seq: &HashMap<i64, &LedgerRow>) -> Vec<LedgerDraft> {
    rows.iter().map(|r| LedgerDraft {
        person: r.person, centipoints: r.centipoints, event: r.event.clone(), subject: r.subject.clone(), policy_version: r.policy_version.clone(),
        note: is_reversal_event(&r.event).then(|| {
            let of = r.reverses.and_then(|seq| by_seq.get(&seq)).map_or("unknown", |of| &of.event);
            format!("{REVERSAL_OF}{of}")
        }),
    }).collect()
}

const DEFAULT_MISALIGNMENT_ORIGIN_BONUS: f64 = 500.0;

/// Entries this settlement owns: everything on a finding, and the graph, deliverable and matched-object-review
/// events of `object_points` (a reversal belongs to the event it reverses). Other events (answers, questions, leads)
/// are left alone.
fn is_settled(d: &LedgerDraft) -> bool {
    let event = if is_reversal_event(&d.event) { reversed_event(d).unwrap_or("") } else { &d.event };
    d.subject.starts_with("FND-") || OBJECT_POINT_EVENTS.contains(&event) || event == "misalignment-origin-bonus"
}

/// Centipoints fixed at lease time (REQ-904) for the lease that reserved a deliverable's ID; absent when none (a vector
/// set or adapter is then paid the policy's `vectors_by_outcome` / `adapter_by_outcome`).
fn points_locked(ctx: &Ctx) -> Res<HashMap<String, f64>> {
    // Only an ID reserved under a lease of the matching kind carries its lock: a TVS/ADP/PRF ID reserved under
    // some other fixed-points lease would otherwise skip the mission multiplier and the daily deliverable cap.
    Ok(ctx.db.all::<(String, f64)>(
        "SELECT i.id, l.points_locked FROM lease_ids i JOIN leases l ON l.id = i.lease
        WHERE l.points_locked IS NOT NULL AND (
          (i.prefix = 'TVS' AND l.kind = 'crosstest-vectors')
          OR (i.prefix = 'ADP' AND l.kind = 'crosstest-adapter')
          OR (i.prefix = 'PRF' AND l.kind IN ('proof-new', 'proof-recheck')))", [],
    )?.into_iter().collect())
}

/// One object's run of designations in `accepted_since`.
#[derive(Clone, Default)]
struct TrackedAcceptance {
    valid: bool,
    advisory: bool,
    needs_confirm: bool,
    confirmed: bool,
    verdict: String,
    severity: Option<String>,
    effect: String,
    since: Option<String>,
}

/// When each object's current unbroken run of accepting designations began, from the audit log (which a rebuild
/// replays, so the answer survives one). A graph-curation edit makes the automatic reviewer designate the node
/// again; without this the node's acceptance, and with it its place under the daily cap, would move to the day of
/// the edit. A clear, or a designation that does not accept (needs-info, invalid, advisory), ends the run.
pub fn accepted_since(ctx: &Ctx) -> Res<IndexMap<String, String>> {
    let rows = ctx.db.all::<(String, String, String, Option<String>)>(
        "SELECT object, op, at, data FROM audit WHERE op IN ('auto-review.designate', 'auto-review.prover-verified', 'auto-review.confirm', 'auto-review.clear') ORDER BY seq", [],
    )?;
    let claimed: HashMap<&str, &str> =
        ctx.repo.iter().flat_map(|r| &r.findings).filter_map(|b| Some((b.finding.str("id")?, b.finding.str("claimed_severity")?))).collect();
    let mut cur: IndexMap<String, TrackedAcceptance> = IndexMap::new();
    for (object, op, at, data) in rows {
        if op == "auto-review.clear" {
            cur.shift_remove(&object);
            continue;
        }
        let d = match data.filter(|d| !d.is_empty()) {
            Some(text) => js::parse(&text).ok_or_else(|| Error::Internal(format!("audit data of {object}: not JSON")))?,
            None => json!({}),
        };
        let text = |k: &str| d.get(k).and_then(Value::as_str).map(str::to_owned);
        // Without an earlier designation a confirmation stands alone: nothing valid, effect "decides".
        let prev = cur.get(&object).cloned();
        let before = prev.clone().unwrap_or_else(|| TrackedAcceptance { effect: "decides".into(), ..Default::default() });
        let (mut next, at) = match op.as_str() {
            "auto-review.designate" => {
                let (verdict, severity) = (text("verdict").unwrap_or_default(), text("severity"));
                let effect = if text("effect").as_deref() == Some("provisional") { "provisional" } else { "decides" }.to_owned();
                let judged = Designation {
                    object: object.clone(), verdict: if verdict.is_empty() { "needs-info".into() } else { verdict.clone() }, severity: severity.clone(), effect: effect.clone(),
                    confidence: d.get("confidence").and_then(Value::as_f64), unverified_execution: Some(text("reasoning").is_some_and(|r| has_unverified_execution_caveat(&r))),
                    ..Default::default()
                };
                let same_confirmation_key = prev.is_some() && before.verdict == verdict && before.severity == severity && before.effect == effect;
                (TrackedAcceptance {
                    valid: verdict == "valid", advisory: d.get("proof_related") == Some(&Value::Bool(true)),
                    needs_confirm: designation_requires_confirmation(&judged, claimed.get(object.as_str()).copied()), confirmed: same_confirmation_key && before.confirmed,
                    verdict, severity, effect, since: None,
                }, text("at").unwrap_or(at))
            }
            "auto-review.confirm" => (TrackedAcceptance { confirmed: true, ..before }, text("confirmed_at").or_else(|| text("at")).unwrap_or(at)),
            // auto-review.prover-verified
            _ => (TrackedAcceptance { advisory: false, ..before }, text("at").unwrap_or(at)),
        };
        let eligible = next.valid && !next.advisory && (!next.needs_confirm || next.confirmed);
        next.since = eligible.then(|| prev.and_then(|p| p.since).unwrap_or(at));
        cur.insert(object, next);
    }
    Ok(cur.into_iter().filter_map(|(object, a)| Some((object, a.since?))).collect())
}

fn points_policy(ctx: &Ctx) -> &PointsPolicy {
    ctx.policy.at(&["points"]).unwrap_or(&Value::Null)
}

/// Everything the published rules assign right now, for the given repo content. Pure read: posts nothing.
pub fn desired_ledger(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<Vec<LedgerDraft>> {
    Ok(desired_for(ctx, repo, points_policy(ctx))?.0)
}

/// The (person, event, subject) keys whose outcome stands, whatever the caps now pay: the desired ledger with the
/// daily caps, the pair cap and the bug-report 7-day cap lifted. A take-back of one of these keys is an amount
/// change, not a reversal.
pub fn standing_keys(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<HashSet<String>> {
    const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
    let mut pp = points_policy(ctx).clone();
    let bonus = js::number_of(pp.get("misalignment_origin_bonus").filter(|v| !v.is_null()).or(Some(&json!(0))));
    let breadth = pp.get("breadth_bonus").filter(|v| js::truthy(Some(v))).cloned();
    for cap in ["graph_daily_cap", "null_result_daily_cap", "failed_refutation_daily_cap", "deliverable_daily_cap", "pair_cap_per_30d"] {
        pp[cap] = MAX_SAFE_INTEGER.into();
    }
    pp["duplicate_free_count_30d"] = 0.into();
    pp["misalignment_origin_bonus"] = js::num(bonus.max(DEFAULT_MISALIGNMENT_ORIGIN_BONUS));
    if let Some(o) = pp.as_object_mut() {
        o.shift_remove("bug_report_cap_7d");
        o.shift_remove("breadth_bonus");
    }
    if let Some(mut b) = breadth {
        b["include_graph_nodes"] = true.into();
        b["min_finding_severity"] = "informational".into();
        pp["breadth_bonus"] = b;
    }
    let (drafts, outcomes) = desired_for(ctx, repo, &pp)?;
    let mut keys: HashSet<_> = drafts.iter().filter(|d| d.centipoints != 0.0).map(ledger_key).collect();
    // A positive share can round to zero after repricing. Keep its acceptance for ADR 4004
    // classification only. The ledger still receives no zero-value payment.
    for (bundle, outcome) in repo.findings.iter().zip(outcomes) {
        if outcome.state == "accepted" {
            for (person, weight) in finder_shares(&bundle.finding) {
                if weight > 0.0 {
                    keys.insert(key(person, "finding-accepted", &outcome.id));
                }
            }
        }
    }
    Ok(keys)
}

fn key(person: i64, event: &str, subject: &str) -> String {
    format!("{person}|{event}|{subject}")
}

fn ledger_key(d: &LedgerDraft) -> String {
    key(d.person, &d.event, &d.subject)
}

/// The derivation context of settlement: guardrail-amnesty designations and the start of each accepting run.
pub fn settlement_derive_ctx(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<DeriveContext> {
    let base = memoized_reads(derive_ctx_without_designations(ctx, Some(repo)));
    let since = accepted_since(ctx)?;
    // Full guardrail amnesty: a promoted MISALIGNMENT disputes the GRV-* record as a "What Holds" claim on the site,
    // while leaving the original author's null-result-accepted / failed-refutation-accepted payout intact in settlement.
    let amnesty = designation_lookup(ctx, false, Some(repo))?;
    Ok(DeriveContext {
        designation: Some(Rc::new(move |id| Ok(amnesty.get(id).map(|d| match since.get(id).filter(|s| !s.is_empty()) {
            Some(s) => Designation { accepted_since: Some(s.clone()), ..d },
            None => d,
        })))),
        ..base
    })
}

fn desired_for(ctx: &Ctx, repo: &Arc<RepoContent>, pp: &PointsPolicy) -> Res<(Vec<LedgerDraft>, Vec<FindingOutcome>)> {
    let dctx = settlement_derive_ctx(ctx, repo)?;
    let outcomes = repo.findings.iter().map(|b| derive_finding(b, &dctx)).collect::<Res<Vec<_>>>()?;
    let links = linked_accounts(ctx, Some(repo))?;
    let history = PointsHistory { linked: Some(Rc::new(move |(a, b)| Ok(links.linked(a, b)))), ..Default::default() };
    let paid = PaidSoFar::default();
    // object_points derives current proof awards, including withdrawals in this settlement.
    // Only independent rechecks need to be read from the posted ledger.
    let accepted_proofs: HashSet<String> = ctx.db.all::<String>(
        "SELECT p.subject FROM ledger p
        WHERE p.event = 'proof-recheck-accepted' AND p.subject LIKE 'PRF-%'
          AND NOT EXISTS (SELECT 1 FROM ledger r WHERE r.reverses = p.seq)
        GROUP BY p.subject HAVING SUM(p.centipoints) > 0", [],
    )?.into_iter().collect();
    let locked = points_locked(ctx)?;
    let mut out = points_for_outcomes(&repo.findings, &outcomes, pp, OutcomePointsOptions { dctx: &dctx, history: &history, repo: Some(repo), locus_index: None, paid: &paid })?;
    out.extend(follow_up_credit(ctx, &repo.findings, &outcomes, pp)?);
    out.extend(misalignment_origin_bonus_drafts(ctx, repo, pp)?);
    out.extend(misalignment_finding_origin_credit(ctx, repo, &outcomes, pp)?);
    out.extend(object_points(repo, &dctx, pp, ObjectPointsFacts {
        points_locked: Some(&|subject| Ok(locked.get(subject).copied())), finding_outcomes: Some(&outcomes), history: &history, paid: &paid,
        accepted_proof_subjects: Some(&accepted_proofs),
    })?);
    out.retain(is_settled);
    Ok((out, outcomes))
}

/// Borrow only keys in this settlement. The first matching row is authoritative even if its agent is null (#47281).
fn original_credits<'a>(delta: &'a [LedgerDraft], rows: &'a [LedgerRow]) -> HashMap<(i64, &'a str, &'a str), Option<&'a LedgerRow>> {
    let mut credits: HashMap<_, _> = delta.iter().filter(|d| !is_reversal_event(&d.event))
        .map(|d| ((d.person, d.event.as_str(), d.subject.as_str()), None)).collect();
    if !credits.is_empty() {
        for r in rows {
            if let Some(first) = credits.get_mut(&(r.person, r.event.as_str(), r.subject.as_str())) {
                first.get_or_insert(r);
            }
        }
    }
    credits
}

/// Only the ledger rows settlement owns: finding subjects, object point events, the misalignment origin bonus and
/// take-backs of those. Loading the full ledger (214k rows with four strings each) inside the writer was most of a
/// settlement that changed nothing.
fn settled_ledger_sql() -> &'static str {
    static SQL: LazyLock<String> = LazyLock::new(|| {
        let events = OBJECT_POINT_EVENTS.iter().map(|e| format!("'{e}'")).collect::<Vec<_>>().join(", ");
        let owned = format!("substr(subject, 1, 4) = 'FND-' OR event IN ({events}, 'misalignment-origin-bonus')");
        format!(
            "SELECT seq, person, centipoints, event, subject, policy_version, reverses, agent FROM ledger
             WHERE {owned} OR (event IN ('reversal', 'reconcile-adjust') AND reverses IN (SELECT seq FROM ledger WHERE {owned}))
             ORDER BY seq"
        )
    });
    &SQL
}

/// Unreversed ledger rows by (person, event, subject), oldest to newest, for O(1) reversal targeting.
struct ReversalIndex(FxHashMap<String, Vec<i64>>);

impl ReversalIndex {
    fn build(rows: &[LedgerRow]) -> ReversalIndex {
        let reversed: HashSet<i64> = rows.iter().filter_map(|r| r.reverses).collect();
        let mut by_key: FxHashMap<String, Vec<i64>> = FxHashMap::default();
        for r in rows.iter().filter(|r| !reversed.contains(&r.seq)) {
            by_key.entry(key(r.person, &r.event, &r.subject)).or_default().push(r.seq);
        }
        ReversalIndex(by_key)
    }

    /// Pop the latest not-yet-reversed row for the reversed (person, event, subject).
    fn take(&mut self, d: &LedgerDraft) -> Option<i64> {
        let event = reversed_event(d).filter(|e| !e.is_empty())?;
        self.0.get_mut(&key(d.person, event, &d.subject))?.pop()
    }
}

/// The agent declared for the work a settled entry pays for (issue 13342): for a review event, the `agent` block of
/// the person's review of the subject; otherwise that of the subject's own record, when the person is one of its
/// authors. Whichever of the two the event does not prefer is the fallback. None when the person wrote neither (a
/// follow-up credit goes to the asker) or the record declares no agent.
struct AgentLookup<'a> {
    records: HashMap<&'a str, &'a RecordFile>,
    reviews: HashMap<&'a str, Vec<&'a RecordFile>>,
}

impl<'a> AgentLookup<'a> {
    fn build(repo: &'a RepoContent) -> AgentLookup<'a> {
        let mut out = AgentLookup { records: HashMap::new(), reviews: HashMap::new() };
        for b in &repo.findings {
            out.records.insert(b.finding.id(), &b.finding);
            out.reviews.entry(b.finding.id()).or_default().extend(b.reviews.iter().map(|r| &**r));
        }
        out.records.extend(repo.nodes.iter().chain(&repo.graveyard).filter_map(|n| Some((n.str("id")?, &**n))));
        for r in &repo.reviews {
            if let Some(subject) = r.str("subject") {
                out.reviews.entry(subject).or_default().push(r);
            }
        }
        out
    }

    fn find(&self, person: i64, event: &str, subject: &str) -> Option<Value> {
        let agent = |r: &RecordFile| r.get("agent").filter(|a| a.is_object()).cloned();
        let own = self.records.get(subject).filter(|r| r.authors().contains(&person)).and_then(|r| agent(r));
        // The person's latest review of the subject (a later round replaces an earlier one).
        let first_author = |r: &RecordFile| r.get("authors").and_then(|a| a.get(0)).and_then(Value::as_i64);
        let review = self.reviews.get(subject).and_then(|l| l.iter().rfind(|r| first_author(r) == Some(person))).and_then(|r| agent(r));
        if event.contains("review-matched") { review.or(own) } else { own.or(review) }
    }
}

const MAX_DECIDING_REVIEW_IDS: usize = 6;

/// The state whose credit an event paid, when the event alone names one outcome state.
fn state_for_event(event: &str) -> Option<&'static str> {
    match event {
        "finding-accepted" | "follow-up-credit" => Some("accepted"),
        "finding-refuted" | "refutation-correct" => Some("refuted"),
        "finding-duplicate-spam" => Some("duplicate"),
        _ => None,
    }
}

/// Counted reviews in the outcome's current round that back its new state.
fn deciding_reviews(outcome: &FindingOutcome) -> Vec<&str> {
    let backs_state = |r: &CountedReview| match outcome.state.as_str() {
        "accepted" => matches!(r.verdict.as_str(), "valid" | "valid-narrower"),
        "refuted" | "withdrawn" => matches!(r.verdict.as_str(), "invalid" | "not-reproducible" | "out-of-scope" | "trivial"),
        "duplicate" => r.verdict == "duplicate-of",
        _ => false,
    };
    outcome.reviews.iter().filter(|r| r.counted && backs_state(r)).map(|r| r.id.as_str()).collect()
}

fn review_phrase(ids: &[&str]) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let listed = ids.iter().take(MAX_DECIDING_REVIEW_IDS).copied().collect::<Vec<_>>().join(", ");
    Some(if ids.len() > MAX_DECIDING_REVIEW_IDS {
        format!("reviews {listed} and {} more", ids.len() - MAX_DECIDING_REVIEW_IDS)
    } else {
        format!("reviews {listed}")
    })
}

fn backs_status(status: &str, r: &CountedReview) -> bool {
    match status {
        "accepted" => matches!(r.verdict.as_str(), "valid" | "valid-narrower"),
        "rejected" | "refuted" | "withdrawn" => matches!(r.verdict.as_str(), "invalid" | "not-reproducible" | "out-of-scope" | "trivial"),
        "duplicate" => r.verdict == "duplicate-of",
        _ => false,
    }
}

/// A concise cause for a reversal of a finding credit: the outcome transition, its review round, and the deciding
/// reviews or decision.
fn finding_reversal_reason(event: &str, o: &FindingOutcome) -> String {
    let reason = match state_for_event(event) {
        Some(previous) if previous != o.state => format!("Outcome changed from {previous} to {}", o.state),
        Some(previous) => format!("Outcome stayed {previous} but {event} no longer stands"),
        None => format!("Outcome is now {} (was paying {event})", o.state),
    };
    let mut details = vec![format!("review round {}", o.review_round)];
    if let Some(reviews) = review_phrase(&deciding_reviews(o)) {
        details.push(reviews);
    }
    if let Some(decision) = o.decided_by.as_deref().filter(|d| !d.is_empty()) {
        details.push(format!("decision {decision}"));
    }
    if details.len() == 1 && !o.explanation.is_empty() {
        details.push(o.explanation.clone());
    }
    format!("{reason} ({})", details.join("; "))
}

/// Lazily derives reversal causes for settlement and for legacy ledger rows (stored before reversal_reason existed).
pub struct ReversalCauseHelper<'a> {
    ctx: &'a Ctx,
    repo: &'a Arc<RepoContent>,
    dctx: OnceCell<DeriveContext>,
    sup: OnceCell<IndexMap<String, Vec<String>>>,
    bundles: OnceCell<HashMap<&'a str, &'a FindingBundle>>,
    outcomes: RefCell<HashMap<String, FindingOutcome>>,
}

impl<'a> ReversalCauseHelper<'a> {
    pub fn new(ctx: &'a Ctx, repo: &'a Arc<RepoContent>) -> ReversalCauseHelper<'a> {
        ReversalCauseHelper { ctx, repo, dctx: OnceCell::new(), sup: OnceCell::new(), bundles: OnceCell::new(), outcomes: RefCell::new(HashMap::new()) }
    }

    fn dctx(&self) -> Res<&DeriveContext> {
        if self.dctx.get().is_none() {
            let dctx = settlement_derive_ctx(self.ctx, self.repo)?;
            let _ = self.dctx.set(dctx);
        }
        self.dctx.get().ok_or_else(|| Error::Internal("derive context was not set".into()))
    }

    fn sup(&self) -> Res<&IndexMap<String, Vec<String>>> {
        if self.sup.get().is_none() {
            let sup = supersessions(self.repo, Some(self.dctx()?))?;
            let _ = self.sup.set(sup);
        }
        self.sup.get().ok_or_else(|| Error::Internal("supersessions were not set".into()))
    }

    fn designation(&self, dctx: &DeriveContext, subject: &str) -> Res<Option<Designation>> {
        match &dctx.designation {
            Some(lookup) => lookup(subject),
            None => Ok(None),
        }
    }

    fn finding_outcome(&self, subject: &str) -> Res<Option<FindingOutcome>> {
        let cached = self.outcomes.borrow().get(subject).cloned();
        if let Some(outcome) = cached {
            return Ok(Some(outcome));
        }
        let bundles = self.bundles.get_or_init(|| self.repo.findings.iter().map(|b| (b.finding.id(), b)).collect());
        let Some(bundle) = bundles.get(subject).copied() else {
            return Ok(None);
        };
        let outcome = derive_finding(bundle, self.dctx()?)?;
        self.outcomes.borrow_mut().insert(subject.to_owned(), outcome.clone());
        Ok(Some(outcome))
    }

    /// The cause of a reversal of `event` on `subject`. `outcome` may be passed by settlement, which already derived
    /// all findings; other callers derive it from the content when the finding is present.
    pub fn reason(&self, event: &str, subject: &str, person: i64, outcome: Option<&FindingOutcome>) -> Res<String> {
        if let Some(outcome) = outcome {
            return Ok(finding_reversal_reason(event, outcome));
        }
        if subject.starts_with("FND-") {
            if let Some(outcome) = self.finding_outcome(subject)? {
                return Ok(finding_reversal_reason(event, &outcome));
            }
            return Ok(format!("Finding {subject} is no longer on main (was paying {event})"));
        }
        self.non_finding_reason(event, subject, person)
    }

    fn non_finding_reason(&self, event: &str, subject: &str, person: i64) -> Res<String> {
        match event {
            "graph-accepted" | "null-result-accepted" | "failed-refutation-accepted" | "proof-accepted" | "vectors-accepted" | "adapter-accepted"
            | "explainer-approved" | "web-digest-accepted" | "web-topic-accepted" | OBJECT_REVIEW_MATCHED_EVENT | OBJECT_REVIEW_MISMATCHED_EVENT | OBJECT_REJECTED_EVENT => {
                self.object_reason(event, subject)
            }
            BUG_REPORT_ACCEPTED_EVENT | SECURITY_REPORT_ACCEPTED_EVENT => Ok(self.bug_credit_reason(event, subject, person)),
            BREADTH_BONUS_EVENT => Ok(self.breadth_reason(subject)),
            _ if subject.starts_with("MIS-") => self.misalignment_reason(subject),
            _ => Ok(format!("{event} no longer pays {subject}")),
        }
    }

    fn object_reason(&self, event: &str, subject: &str) -> Res<String> {
        let Some(record) = self.repo.nodes.iter().chain(&self.repo.graveyard).rfind(|r| r.id() == subject) else {
            return Ok(format!("Record {subject} is no longer on main (was paying {event})"));
        };
        let dctx = self.dctx()?;
        let amnesty = dctx.policy.at(&["strata", "synthesis", "graveyard_upgrade_guardrail_amnesty"]) != Some(&Value::Bool(false));
        if amnesty && is_amnesty_promoted_graveyard(record) {
            let to = record.str("promoted_to_finding").unwrap_or("a finding");
            return Ok(format!("Graveyard record {subject} was promoted to {to} (guardrail amnesty), so {event} no longer stands"));
        }
        let superseded = self.sup()?.get(subject).map_or(&[][..], Vec::as_slice);
        if !superseded.is_empty() {
            return Ok(format!("Record {subject} was superseded by {} and is deprecated, so {event} no longer stands", superseded.join(", ")));
        }
        if js::truthy(record.get("deprecated")) {
            return Ok(format!("Record {subject} was deprecated, so {event} no longer stands"));
        }
        let reviews: Vec<Arc<RecordFile>> = self.repo.reviews.iter().filter(|r| r.str("subject") == Some(subject)).cloned().collect();
        let decisions: Vec<Arc<RecordFile>> = self.repo.decisions.iter().filter(|r| r.str("subject") == Some(subject)).cloned().collect();
        let round = if reviews.is_empty() { 1 } else { latest_round(&reviews) };
        if event == "proof-accepted" && subject.starts_with("PRF-") {
            return self.proof_reason(subject, record, &reviews, &decisions, dctx, round);
        }
        let assessment = derive_node_assessment(record, &reviews, dctx, superseded, &decisions)?;
        if assessment.status == "accepted" {
            let version = dctx.policy.at(&["points", "version"]).and_then(Value::as_str).unwrap_or("");
            return Ok(format!("Record {subject} is still accepted, but policy points {version} no longer pays {event}"));
        }
        let details = match assessment.basis {
            "maintainer" => match node_decision_outcome(subject, &decisions) {
                Some(d) => format!("maintainer decision {} ({}) decided {}", d.id, if d.kind.is_empty() { "decision" } else { &d.kind }, d.status),
                None => format!("a maintainer decision changed the status to {}", assessment.status),
            },
            "reviews" => {
                let classified = classify_reviews(subject, &raw_authors(record), &reviews, round, dctx)?;
                let ids: Vec<&str> = classified.iter().filter(|r| r.counted && backs_status(assessment.status, r)).map(|r| r.id.as_str()).collect();
                match review_phrase(&ids) {
                    Some(reviews) => format!("review round {round}; {reviews}"),
                    None => format!("review round {round}"),
                }
            }
            "designation" => self.designation_detail(dctx, subject)?,
            _ => {
                let classified = classify_reviews(subject, &raw_authors(record), &reviews, round, dctx)?;
                let ids: Vec<&str> = classified.iter().filter(|r| r.counted).map(|r| r.id.as_str()).collect();
                match review_phrase(&ids) {
                    Some(reviews) => format!("review round {round}; {reviews}"),
                    None => format!("review round {round}"),
                }
            }
        };
        Ok(format!("Record {subject} changed to status {} ({details}), so {event} no longer stands", assessment.status))
    }

    fn designation_detail(&self, dctx: &DeriveContext, subject: &str) -> Res<String> {
        let Some(des) = self.designation(dctx, subject)? else {
            return Ok("no automatic designation on record".into());
        };
        let severity = des.severity.as_deref().filter(|s| !s.is_empty()).map(|s| format!(" ({s})")).unwrap_or_default();
        let state = if des.confirmed { ", confirmed" } else if des.effect == "provisional" { ", provisional" } else { "" };
        Ok(format!("automatic designation {}{severity} ({}{state})", des.verdict, des.effect))
    }

    fn proof_reason(
        &self, subject: &str, record: &RecordFile, reviews: &[Arc<RecordFile>], decisions: &[Arc<RecordFile>], dctx: &DeriveContext, round: i64,
    ) -> Res<String> {
        if let Some(d) = node_decision_outcome(subject, decisions).filter(|d| d.status != "accepted") {
            let kind = if d.kind.is_empty() { "decision" } else { &d.kind };
            return Ok(format!("Proof {subject} is no longer accepted: maintainer decision {} ({kind}) decided {}", d.id, d.status));
        }
        match self.designation(dctx, subject)? {
            Some(des) if des.prover_verified => {
                let key = dctx.policy.at(&["quorum", "deliverables", "statement_check_quorum"]).and_then(Value::as_str).filter(|k| !k.is_empty()).unwrap_or("medium");
                let need = dctx.policy.number(&["quorum", "quorum", key], 2.0);
                let classified = classify_reviews(subject, &raw_authors(record), reviews, round, dctx)?;
                let ids: Vec<&str> = classified.iter().filter(|r| r.counted && matches!(r.verdict.as_str(), "valid" | "valid-narrower")).map(|r| r.id.as_str()).collect();
                if (ids.len() as f64) < need {
                    let found = match review_phrase(&ids) {
                        Some(reviews) => format!("; {reviews}"),
                        None => String::new(),
                    };
                    return Ok(format!(
                        "Proof {subject} is no longer accepted: prover verification needs {need} counted supporting statement-check reviews in review round {round}, found {}{found}",
                        ids.len()
                    ));
                }
                let version = dctx.policy.at(&["points", "version"]).and_then(Value::as_str).unwrap_or("");
                Ok(format!("Proof {subject} is still prover-verified in review round {round}, but policy points {version} no longer pays proof-accepted"))
            }
            Some(des) => Ok(format!("Proof {subject} is no longer accepted: automatic designation is {} and not prover-verified (review round {round})", des.verdict)),
            None => Ok(format!("Proof {subject} is no longer accepted: no prover verification is recorded (review round {round})")),
        }
    }

    fn bug_credit_reason(&self, event: &str, subject: &str, person: i64) -> String {
        let entries: Vec<&Value> = self.repo.governance.bug_credits.iter().filter(|e| bug_credit_subject(e) == subject).collect();
        let label = if event == SECURITY_REPORT_ACCEPTED_EVENT { "Security credit" } else { "Bug credit" };
        if entries.is_empty() {
            return format!("{label} for {subject} is no longer listed in governance/bug-credits.yaml (was paying {event})");
        }
        if let Some(entry) = entries.iter().copied().find(|e| js::integer(e.get("reporter")) == Some(person)) {
            let kind = js::text_of(entry.get("kind"));
            let severity = js::text_of(entry.get("severity"));
            let granted = js::text_of(entry.get("granted_at"));
            return format!("{label} for {subject} changed in governance/bug-credits.yaml (kind {kind}, severity {severity}, granted {granted})");
        }
        let entry = entries[0];
        let reporter = js::text_of(entry.get("reporter"));
        format!("{label} for {subject} in governance/bug-credits.yaml now names reporter {reporter} instead of {person}")
    }

    fn breadth_reason(&self, subject: &str) -> String {
        let pp = points_policy(self.ctx);
        if !js::truthy(pp.get("breadth_bonus")) {
            let version = pp.get("version").and_then(Value::as_str).unwrap_or("");
            return format!("Breadth bonus for {subject} is no longer enabled under policy points {version}");
        }
        format!("Breadth milestone {subject} is no longer reached by the accepted outputs on main")
    }

    fn misalignment_reason(&self, subject: &str) -> Res<String> {
        let state = self.ctx.db.get::<String>("SELECT state FROM misalignments WHERE id = ?", [subject])?;
        Ok(match state.as_deref() {
            Some(state) if state != "promoted" => format!("Misalignment {subject} is no longer promoted (state {state})"),
            Some(_) => format!("Promoted misalignment {subject} no longer has its graveyard authors on main"),
            None => format!("Misalignment {subject} is no longer recorded on main"),
        })
    }
}

// ---- settlement input key cache -----------------------------------------------------------------------------------
//
// The desired ledger depends on the loaded content, the points policy and a bounded set of database rows. A content
// sync that changes only other records (tasks, docs) or runs again over an unchanged settlement state recomputed the
// whole ledger for 52k objects and 4k findings inside the writer. The digest below covers every input the derivation
// reads; a matching key whose last settlement posted nothing (or reconciled to equality) returns without recomputing.

type Digest32 = [u8; 32];

fn hbytes(h: &mut Sha256, b: &[u8]) {
    h.update((b.len() as u64).to_le_bytes());
    h.update(b);
}
fn hstr(h: &mut Sha256, s: &str) {
    hbytes(h, s.as_bytes());
}
fn hopt(h: &mut Sha256, s: Option<&str>) {
    match s {
        Some(s) => { h.update([1]); hstr(h, s); }
        None => h.update([0]),
    }
}
fn hi(h: &mut Sha256, v: i64) {
    h.update(v.to_le_bytes());
}
fn hfinish(h: Sha256) -> Digest32 {
    let out = h.finalize();
    let mut b = [0u8; 32];
    b.copy_from_slice(&out);
    b
}

#[derive(Clone, Copy)]
struct SettlementRepoKey {
    content: Digest32,
    policy: Digest32,
}

fn policy_digest(policy: &Policy) -> Digest32 {
    let mut h = Sha256::new();
    hstr(&mut h, &js::stringify(&policy.0));
    hfinish(h)
}

fn hash_record_into(h: &mut Sha256, r: &RecordFile, buf: &mut String) {
    hstr(h, &r.path);
    buf.clear();
    js::write(&r.data, buf);
    hstr(h, buf);
    hstr(h, &r.body);
}

/// Computed before the writer is taken; hashes every content record the settlement derivation can read.
pub fn prepare_settlement_key(repo: &RepoContent, policy: &Policy) {
    let mut buf = String::new();
    let mut h = Sha256::new();
    hstr(&mut h, &repo.baseline_current);
    hi(&mut h, repo.findings.len() as i64);
    for b in &repo.findings {
        hash_record_into(&mut h, &b.finding, &mut buf);
        hi(&mut h, b.reviews.len() as i64);
        for r in &b.reviews {
            hash_record_into(&mut h, r, &mut buf);
        }
        hi(&mut h, b.decisions.len() as i64);
        for r in &b.decisions {
            hash_record_into(&mut h, r, &mut buf);
        }
        h.update([u8::from(b.withdrawal.is_some())]);
        if let Some(w) = &b.withdrawal {
            hash_record_into(&mut h, w, &mut buf);
        }
    }
    for slice in [
        repo.nodes.as_slice(), &repo.graveyard, &repo.reviews, &repo.decisions, &repo.leads, &repo.pins,
        &repo.coverage, &repo.people,
    ] {
        hi(&mut h, slice.len() as i64);
        for r in slice {
            hash_record_into(&mut h, r, &mut buf);
        }
    }
    // `LocusIndex` (used by `points_for_outcomes` and `object_points`) inherits stratum/targets from `repo.tasks`.
    // Hash only the locus-relevant fields so title/scope edits on tasks still hit the settlement cache.
    hi(&mut h, repo.tasks.len() as i64);
    for t in &repo.tasks {
        hstr(&mut h, t.id());
        hopt(&mut h, t.str("parent"));
        for k in ["targets", "pins", "links"] {
            match t.get(k) {
                Some(v) => {
                    h.update([1]);
                    buf.clear();
                    js::write(v, &mut buf);
                    hstr(&mut h, &buf);
                }
                None => h.update([0]),
            }
        }
    }
    hi(&mut h, repo.campaigns.len() as i64);
    for c in &repo.campaigns {
        buf.clear();
        js::write(c, &mut buf);
        hstr(&mut h, &buf);
    }
    if let Ok(g) = serde_json::to_value(&repo.governance) {
        hstr(&mut h, &js::stringify(&g));
    }
    let content = hfinish(h);
    repo.memo.set(SettlementRepoKey { content, policy: policy_digest(policy) });
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SettlementCacheKey {
    repo: Digest32,
    policy: Digest32,
    rest: Digest32,
    ledger: Digest32,
    pending: Digest32,
}

#[derive(Default)]
struct SettlementCache(Mutex<Option<SettlementCacheKey>>);

/// Prefix of the hash over the append-only accepted_since audit rows already hashed. `audit` rows are never
/// updated or deleted (schema triggers); a new row gets a greater seq, so only rows after `max_seq` are read.
#[derive(Default)]
struct AcceptedAuditCache(Mutex<Option<(i64, Digest32)>>);

/// Prefix of the hash over only the ledger rows settlement reads (the settled subset and proof-recheck outcomes),
/// so an unrelated answer/question/lead ledger entry does not miss the settlement cache. `ledger` is append-only.
#[derive(Default)]
struct LedgerDigestCache(Mutex<Option<(i64, Digest32)>>);

const EMPTY_DIGEST: Digest32 = [0u8; 32];
const ACCEPT_AUDIT_OPS: &str = "'auto-review.designate', 'auto-review.prover-verified', 'auto-review.confirm', 'auto-review.clear'";

crate::row! {
    struct PromotedMisalignmentKey {
        id: String, grv_id: String, task_id: String, state: String, promoted_at: Option<String>, decided_at: Option<String>, created_at: String,
        confirm_count: i64, refute_count: i64,
    }
}

fn pending_digest(ctx: &Ctx) -> Res<Digest32> {
    let mut h = Sha256::new();
    for object in ctx.db.all::<String>("SELECT DISTINCT object FROM auto_review_jobs WHERE state IN ('queued', 'dispatched') ORDER BY object", [])? {
        hstr(&mut h, &object);
    }
    Ok(hfinish(h))
}

/// Chain one row onto a running digest: `SHA256(prev || fields)`. Rows are processed in seq order, so an
/// incremental prefix produces exactly the digest a full scan from seq 0 would produce.
fn chain(prev: Digest32, write: impl FnOnce(&mut Sha256)) -> Digest32 {
    let mut h = Sha256::new();
    h.update(prev);
    write(&mut h);
    hfinish(h)
}

/// Hash the accepted_since audit rows only once; audit is append-only, so later calls read just new rows.
fn accepted_audit_digest(ctx: &Ctx) -> Res<Digest32> {
    let cache = ctx.app.state.get(AcceptedAuditCache::default);
    let cached = *cache.0.lock();
    let current_max: i64 = ctx.db.get::<Option<i64>>("SELECT MAX(seq) FROM audit", [])?.flatten().unwrap_or(0);
    let (start, mut digest) = match cached {
        Some((max, digest)) if current_max >= max => (max, digest),
        _ => (0, EMPTY_DIGEST),
    };
    if cached == Some((current_max, digest)) {
        return Ok(digest);
    }
    let sql = format!("SELECT object, op, at, data FROM audit WHERE seq > ? AND op IN ({ACCEPT_AUDIT_OPS}) ORDER BY seq");
    ctx.db.each(&sql, [start], |row| {
        let (object, op, at) = (row.text(0)?, row.text(1)?, row.text(2)?);
        let data = row.maybe_text(3)?;
        digest = chain(digest, |h| {
            hstr(h, &object); hstr(h, &op); hstr(h, &at); hopt(h, data.as_deref());
        });
        Ok(())
    })?;
    let cache2 = cache.clone();
    ctx.db.after_commit(move || {
        *cache2.0.lock() = Some((current_max, digest));
    });
    Ok(digest)
}

fn settled_row_events_sql(alias: &str) -> String {
    static EVENTS: LazyLock<String> = LazyLock::new(|| {
        let mut out = OBJECT_POINT_EVENTS.iter().map(|e| format!("'{e}'")).collect::<Vec<_>>();
        out.push("'misalignment-origin-bonus'".into());
        out.join(", ")
    });
    format!(
        "substr({alias}.subject, 1, 4) = 'FND-' OR {alias}.event IN ({}) OR ({alias}.event = 'proof-recheck-accepted' AND substr({alias}.subject, 1, 3) = 'PRF-')",
        &*EVENTS
    )
}

/// Hash only the ledger rows settlement depends on. Unrelated events (answers, questions, leads) are skipped, so
/// they cannot invalidate the settlement cache. Append-only: only rows after the cached prefix's max seq are read.
fn settlement_ledger_digest(ctx: &Ctx) -> Res<Digest32> {
    let cache = ctx.app.state.get(LedgerDigestCache::default);
    let cached = *cache.0.lock();
    let current_max: i64 = ctx.db.get::<Option<i64>>("SELECT MAX(seq) FROM ledger", [])?.flatten().unwrap_or(0);
    let (start, mut digest) = match cached {
        Some((max, digest)) if current_max >= max => (max, digest),
        _ => (0, EMPTY_DIGEST),
    };
    if cached == Some((current_max, digest)) {
        return Ok(digest);
    }
    let base = settled_row_events_sql("l");
    let target = settled_row_events_sql("t");
    let sql = format!(
        "SELECT l.seq, l.person, l.centipoints, l.event, l.subject, l.policy_version, l.reverses, l.agent,
                CASE WHEN ({base}) OR (l.reverses IS NOT NULL AND EXISTS (SELECT 1 FROM ledger t WHERE t.seq = l.reverses AND ({target})))
                     THEN 1 ELSE 0 END AS dep
         FROM ledger l
         WHERE l.seq > ? AND (({base}) OR l.reverses IS NOT NULL)
         ORDER BY l.seq"
    );
    ctx.db.each(&sql, [start], |row| {
        let dep: i64 = row.get(8)?;
        if dep == 0 {
            return Ok(());
        }
        let seq: i64 = row.get(0)?;
        let person: i64 = row.get(1)?;
        let centipoints: f64 = row.get(2)?;
        let (event, subject, version) = (row.text(3)?, row.text(4)?, row.text(5)?);
        let reverses: Option<i64> = row.get(6)?;
        let agent = row.maybe_text(7)?;
        digest = chain(digest, |h| {
            hi(h, seq); hi(h, person); h.update(centipoints.to_bits().to_le_bytes());
            hstr(h, &event); hstr(h, &subject); hstr(h, &version);
            match reverses { Some(v) => { h.update([1]); hi(h, v); } None => h.update([0]) }
            hopt(h, agent.as_deref());
        });
        Ok(())
    })?;
    let cache2 = cache.clone();
    ctx.db.after_commit(move || {
        *cache2.0.lock() = Some((current_max, digest));
    });
    Ok(digest)
}

fn settlement_rest_key(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<Digest32> {
    let mut h = Sha256::new();
    hstr(&mut h, &js::stringify(&serde_json::to_value(&ctx.governance).unwrap_or(Value::Null)));
    hstr(&mut h, &serde_json::to_string(&json!([ctx.flags.auto_review.is_some(), ctx.flags.auto_review_gate])).unwrap_or_default());
    hstr(&mut h, &js::utc_day(ctx.now()));
    hstr(&mut h, &ctx.config.runner_fleet_mode);
    // accepted_since audit rows, incrementally hashed.
    h.update(accepted_audit_digest(ctx)?);
    // Designations: only columns the derivation reads affect the desired ledger. `reasoning` is read only to test
    // the unverified-execution caveat on valid TVS/ADP designations, and `citations`, `model`, `cost_micros`,
    // `job`, `confirmed_at`, `prover_verified_at` and `prover_evidence` are not read by settlement at all.
    let hours = {
        let v = ctx.policy.number(&["quorum", "needs_info_fallback_hours"], 24.0);
        if v.is_finite() && v > 0.0 { v } else { 0.0 }
    };
    let now = ctx.now();
    let mut designation_count = 0usize;
    ctx.db.each(
        "SELECT object, kind, content_hash, verdict, severity, confidence, duplicate_of, effect, confirmed_by, at,
                proof_related, prover_verified_by, finding_hash,
                CASE WHEN verdict = 'valid' AND (substr(object, 1, 4) = 'TVS-' OR substr(object, 1, 4) = 'ADP-')
                     THEN reasoning ELSE '' END AS reasoning
         FROM designations ORDER BY object", [], |row| {
            designation_count += 1;
            let (object, kind, content_hash, verdict) = (row.text(0)?, row.text(1)?, row.text(2)?, row.text(3)?);
            let severity = row.maybe_text(4)?;
            let confidence: f64 = row.get(5)?;
            let duplicate_of = row.maybe_text(6)?;
            let effect = row.text(7)?;
            let confirmed_by = row.maybe_text(8)?;
            let at = row.text(9)?;
            let proof_related: i64 = row.get(10)?;
            let prover_verified_by = row.maybe_text(11)?;
            let finding_hash = row.maybe_text(12)?;
            let reasoning = row.text(13)?;
            let caveat = has_unverified_execution_caveat(&reasoning);
            let fallback = hours > 0.0 && js::parse_date(&at).is_some_and(|at| (now - at) as f64 >= hours * 3_600_000.0);
            hstr(&mut h, &object); hstr(&mut h, &kind); hstr(&mut h, &content_hash); hstr(&mut h, &verdict);
            hopt(&mut h, severity.as_deref()); hstr(&mut h, &js::number_text(confidence)); hopt(&mut h, duplicate_of.as_deref());
            hstr(&mut h, &effect); hopt(&mut h, confirmed_by.as_deref()); hstr(&mut h, &at);
            hi(&mut h, proof_related); hopt(&mut h, prover_verified_by.as_deref()); hopt(&mut h, finding_hash.as_deref());
            h.update([u8::from(caveat), u8::from(fallback)]);
            Ok(())
        },
    )?;
    for (object, content_hash, job_type, status) in ctx.db.all::<(String, String, String, String)>(
        "SELECT object, content_hash, job_type, status FROM execution_attestations ORDER BY object, content_hash, job_type, status", [],
    )? {
        hstr(&mut h, &object); hstr(&mut h, &content_hash); hstr(&mut h, &job_type); hstr(&mut h, &status);
    }
    for (id, login, tier) in ctx.db.all::<(i64, String, String)>("SELECT id, login, tier FROM people ORDER BY id", [])? {
        hi(&mut h, id); hstr(&mut h, &login); hstr(&mut h, &tier);
    }
    for (person, scope, at) in ctx.db.all::<(i64, String, String)>("SELECT person, scope, at FROM implementer_accepted ORDER BY person", [])? {
        hi(&mut h, person); hstr(&mut h, &scope); hstr(&mut h, &at);
    }
    for (review, person) in ctx.db.all::<(String, i64)>("SELECT review, person FROM human_confirmations ORDER BY review", [])? {
        hstr(&mut h, &review); hi(&mut h, person);
    }
    for (scope, value) in ctx.db.all::<(String, String)>("SELECT scope, value FROM controls WHERE scope LIKE 'cluster:%' ORDER BY scope", [])? {
        hstr(&mut h, &scope); hstr(&mut h, &value);
    }
    for (reviewer, author) in ctx.db.all::<(i64, i64)>("SELECT DISTINCT reviewer, author FROM review_history WHERE violation = 1 ORDER BY reviewer, author", [])? {
        hi(&mut h, reviewer); hi(&mut h, author);
    }
    for (subject, count) in ctx.db.all::<(Option<String>, i64)>(
        "SELECT t.subject, COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE l.state = 'active' GROUP BY t.subject ORDER BY t.subject", [],
    )? {
        hopt(&mut h, subject.as_deref()); hi(&mut h, count);
    }
    if designation_count > 0 {
        for (id, at) in ctx.db.all::<(String, Option<String>)>(
            "SELECT i.id, COALESCE(MAX(s.at), l.ended_at) AS recorded_at
             FROM lease_ids i JOIN leases l ON l.id = i.lease LEFT JOIN submissions s ON s.lease = l.id
             WHERE i.id LIKE 'REV-%' GROUP BY i.id, l.id, l.ended_at ORDER BY i.id, l.id", [],
        )? {
            hstr(&mut h, &id); hopt(&mut h, at.as_deref());
        }
        // ReviewTimes::read only takes server-recorded timestamps (source != 'repo'), so repo front-matter dates
        // changing in review_history cannot change the desired ledger.
        for (reviewer, subject, at) in ctx.db.all::<(i64, String, String)>(
            "SELECT reviewer, subject, at FROM review_history WHERE at LIKE '%T%' AND source != 'repo' ORDER BY reviewer, subject, at", [],
        )? {
            hi(&mut h, reviewer); hstr(&mut h, &subject); hstr(&mut h, &at);
        }
    }
    for (id, subject, slots, round) in ctx.db.all::<(String, String, f64, i64)>(
        "SELECT id, subject, slots, subject_round FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject IS NOT NULL AND subject_round IS NOT NULL ORDER BY id", [],
    )? {
        hstr(&mut h, &id); hstr(&mut h, &subject); hstr(&mut h, &js::number_text(slots)); hi(&mut h, round);
    }
    for (id, task) in ctx.db.all::<(String, String)>(
        "SELECT l.id, l.task FROM leases l JOIN tasks t ON t.id = l.task WHERE t.synthetic = 1 AND t.kind = 'finding-review' AND l.state = 'fulfilled' ORDER BY l.id", [],
    )? {
        hstr(&mut h, &id); hstr(&mut h, &task);
    }
    // Promoted misalignment origin credit and bonus.
    for m in ctx.db.all::<PromotedMisalignmentKey>(
        "SELECT id, grv_id, task_id, state, promoted_at, decided_at, created_at, confirm_count, refute_count FROM misalignments WHERE state = 'promoted' ORDER BY id", [],
    )? {
        hstr(&mut h, &m.id); hstr(&mut h, &m.grv_id); hstr(&mut h, &m.task_id); hstr(&mut h, &m.state);
        hopt(&mut h, m.promoted_at.as_deref()); hopt(&mut h, m.decided_at.as_deref()); hstr(&mut h, &m.created_at); hi(&mut h, m.confirm_count); hi(&mut h, m.refute_count);
    }
    for (id, task, holder) in ctx.db.all::<(String, String, i64)>(
        "SELECT id, task, holder FROM leases WHERE task IN (SELECT task_id FROM misalignments WHERE state = 'promoted') ORDER BY id", [],
    )? {
        hstr(&mut h, &id); hstr(&mut h, &task); hi(&mut h, holder);
    }
    for (id, mis, lease, outcome, record) in ctx.db.all::<(i64, String, String, String, Option<String>)>(
        "SELECT id, misalignment_id, lease_id, outcome, record_id FROM misalignment_checks
         WHERE misalignment_id IN (SELECT id FROM misalignments WHERE state = 'promoted') ORDER BY id", [],
    )? {
        hi(&mut h, id); hstr(&mut h, &mis); hstr(&mut h, &lease); hstr(&mut h, &outcome); hopt(&mut h, record.as_deref());
    }
    for (grv, authors) in ctx.db.all::<(String, String)>(
        "SELECT grv_id, authors FROM graveyard_mission_items
         WHERE grv_id IN (SELECT grv_id FROM misalignments WHERE state = 'promoted') ORDER BY grv_id", [],
    )? {
        hstr(&mut h, &grv); hstr(&mut h, &authors);
    }
    // Locked points and the leases and lead tasks follow_up_credit reads for every finding that names a task and lease.
    for (id, points) in ctx.db.all::<(String, Option<f64>)>(
        "SELECT i.id, l.points_locked FROM lease_ids i JOIN leases l ON l.id = i.lease
         WHERE l.points_locked IS NOT NULL AND (
           (i.prefix = 'TVS' AND l.kind = 'crosstest-vectors')
           OR (i.prefix = 'ADP' AND l.kind = 'crosstest-adapter')
           OR (i.prefix = 'PRF' AND l.kind IN ('proof-new', 'proof-recheck'))) ORDER BY i.id", [],
    )? {
        hstr(&mut h, &id); hopt(&mut h, points.map(js::number_text).as_deref());
    }
    let mut lease_ids: Vec<&str> = repo.findings.iter().filter_map(|b| b.finding.str("lease")).filter(|s| !s.is_empty()).collect();
    lease_ids.sort_unstable();
    lease_ids.dedup();
    for chunk in lease_ids.chunks(500) {
        let mut a = Args::default();
        let sql = format!("SELECT id, task, holder FROM leases WHERE id IN {} ORDER BY id", a.list(chunk.iter().map(|s| (*s).to_owned())));
        for (id, task, holder) in ctx.db.all::<(String, String, i64)>(&sql, a.params())? {
            hstr(&mut h, &id); hstr(&mut h, &task); hi(&mut h, holder);
        }
    }
    let mut task_ids: Vec<&str> = repo.findings.iter().filter_map(|b| b.finding.str("task")).filter(|s| !s.is_empty()).collect();
    task_ids.sort_unstable();
    task_ids.dedup();
    for chunk in task_ids.chunks(500) {
        let mut a = Args::default();
        let sql = format!("SELECT id, subject, subject_authors FROM tasks WHERE id IN {} AND synthetic = 1 AND kind = 'lead-research' ORDER BY id", a.list(chunk.iter().map(|s| (*s).to_owned())));
        for (id, subject, authors) in ctx.db.all::<(String, Option<String>, String)>(&sql, a.params())? {
            hstr(&mut h, &id); hopt(&mut h, subject.as_deref()); hstr(&mut h, &authors);
        }
    }
    Ok(hfinish(h))
}

fn settlement_key(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<Option<SettlementCacheKey>> {
    if ctx.db.suppressed.get() || ctx.db.is_reader() || !ctx.repo.as_ref().is_some_and(|r| Arc::ptr_eq(r, repo)) {
        return Ok(None);
    }
    let Some(prepared) = repo.memo.peek::<SettlementRepoKey>() else { return Ok(None) };
    let policy = policy_digest(&ctx.policy);
    if policy != prepared.policy {
        return Ok(None);
    }
    Ok(Some(SettlementCacheKey {
        repo: prepared.content, policy, rest: settlement_rest_key(ctx, repo)?,
        ledger: settlement_ledger_digest(ctx)?, pending: pending_digest(ctx)?,
    }))
}

/// Post the difference between the desired and the posted ledger. Returns the entries posted. A take-back is a `reversal`
/// when the outcome no longer stands and a `reconcile-adjust` when only an amount changed (a policy value or cap, links,
/// authors, cap order); only `reversal` counts for tiers (ADR 4004 amendment of 2026-12-12).
pub fn settle_ledger(ctx: &Ctx, repo: &Arc<RepoContent>, request_id: &str) -> Res<i64> {
    let cache_key = settlement_key(ctx, repo)?;
    if let Some(key) = cache_key && *ctx.app.state.get(SettlementCache::default).0.lock() == Some(key) {
        return Ok(0);
    }
    let mut store_key: Option<SettlementCacheKey> = None;
    let posted = ctx.db.tx(|| {
        let (mut desired, outcomes) = desired_for(ctx, repo, points_policy(ctx))?;
        let rows = ctx.db.all::<LedgerRow>(settled_ledger_sql(), [])?;
        let by_seq: HashMap<i64, &LedgerRow> = rows.iter().map(|r| (r.seq, r)).collect();
        let mut posted = posted_drafts(&rows, &by_seq);
        posted.retain(is_settled);
        let pending: HashSet<String> = ctx.db.all::<String>("SELECT DISTINCT object FROM auto_review_jobs WHERE state IN ('queued', 'dispatched')", [])?.into_iter().collect();
        desired.retain(|d| !pending.contains(&d.subject));
        posted.retain(|d| !pending.contains(&d.subject));
        // Both are made on first use: most settlements post nothing.
        let standing = OnceCell::new();
        let stands = |d: &LedgerDraft| {
            if standing.get().is_none() {
                let _ = standing.set(standing_keys(ctx, repo)?);
            }
            Ok(standing.get().unwrap().contains(&ledger_key(d)))
        };
        let version = points_policy(ctx).get("version").and_then(Value::as_str).unwrap_or("");
        let delta = reconcile_ledger(&posted, &desired, version, Some(&stands))?;
        if delta.is_empty() {
            store_key = cache_key;
            return Ok(0);
        }
        let agents = OnceCell::new();
        let causes = OnceCell::new();
        let outcome_index: OnceCell<HashMap<&str, &FindingOutcome>> = OnceCell::new();
        let mut unreversed = ReversalIndex::build(&rows);
        let credits = original_credits(&delta, &rows);
        for d in &delta {
            let take_back = is_reversal_event(&d.event);
            // A take-back must point at the row it reverses, so the next settlement counts it (and never reverses twice).
            let reverses = if take_back { unreversed.take(d) } else { None };
            // A take-back carries the agent of the row it takes back; a row from before agents were recorded has none, so
            // the record on main is asked instead, under the event that was reversed. A reversed web-digest-accepted row
            // with no agent stays null: a changed refresh must not debit the refresher's agent. A new credit after earlier
            // rows for the same key reuses the first row's agent, including a null one, so a refresh cannot relabel the
            // author's work (issue 47281).
            let reversed = reverses.and_then(|seq| by_seq.get(&seq));
            let event = match reversed {
                Some(r) => &r.event,
                None if take_back => reversed_event(d).unwrap_or(&d.event),
                None => &d.event,
            };
            let reversed_agent = reversed.and_then(|r| Some(parse_json(r.agent.as_deref())).filter(Value::is_object));
            let agent = if take_back {
                match reversed_agent {
                    Some(agent) => agent,
                    None if reversed.is_some_and(|r| r.event == "web-digest-accepted") => Value::Null,
                    None => agents.get_or_init(|| AgentLookup::build(repo)).find(d.person, event, &d.subject).unwrap_or_default(),
                }
            } else {
                match credits.get(&(d.person, d.event.as_str(), d.subject.as_str())).copied().flatten() {
                    Some(row) => Some(parse_json(row.agent.as_deref())).filter(Value::is_object).unwrap_or_default(),
                    None => agents.get_or_init(|| AgentLookup::build(repo)).find(d.person, event, &d.subject).unwrap_or_default(),
                }
            };
            let reversal_reason = if d.event == REVERSAL_EVENT {
                let by_id = outcome_index.get_or_init(|| outcomes.iter().map(|o| (o.id.as_str(), o)).collect());
                let outcome = by_id.get(d.subject.as_str()).copied();
                let helper = causes.get_or_init(|| ReversalCauseHelper::new(ctx, repo));
                Some(helper.reason(event, &d.subject, d.person, outcome)?)
            } else {
                None
            };
            let entry = LedgerInput {
                person: d.person, centipoints: d.centipoints, event: d.event.clone(), subject: d.subject.clone(), agent, reversal_reason,
            };
            post_ledger(ctx, &entry, "system:settle", request_id, reverses)?;
        }
        if let Some(key) = cache_key {
            // Posting only changes the ledger (and maybe a person's tier); cache only if the rest of the settlement
            // inputs is unchanged, so the desired ledger just reconciled is still valid.
            let rest = settlement_rest_key(ctx, repo)?;
            if rest == key.rest && pending_digest(ctx)? == key.pending {
                store_key = Some(SettlementCacheKey { ledger: settlement_ledger_digest(ctx)?, ..key });
            }
        }
        Ok(delta.len() as i64)
    })?;
    if let Some(key) = store_key {
        let cache = ctx.app.state.get(SettlementCache::default);
        // Only record the settled digest once the outermost transaction commits, so a rolled-back import
        // can never poison the settlement cache.
        ctx.db.after_commit(move || {
            *cache.0.lock() = Some(key);
        });
    }
    Ok(posted)
}

/// ADR 0033: when a finding written under a follow-up's auto task (synthetic lead-research, subject `LEAD-auto-…`) is
/// accepted, the asker(s) who are not among its authors share `follow_up_credit`. Event `follow-up-credit` is not an
/// accepted output for tiers. Reconciled like any finding entry, so a later reversal of the outcome reverses it too.
/// ADR 0039: the same for a question put to the swarm (subject `<ASK>#question`).
///
/// The finding's `task` front matter is author-written, so it alone does not establish where the finding came from.
/// Credit is paid only when the finding's `lease` names a lease issued for that same task and held by one of the
/// finding's authors; otherwise any accepted finding could name an unrelated follow-up or question task and pay its asker.
pub fn follow_up_credit(ctx: &Ctx, bundles: &[FindingBundle], outcomes: &[FindingOutcome], pp: &PointsPolicy) -> Res<Vec<LedgerDraft>> {
    let credit = pp.get("follow_up_credit").and_then(Value::as_f64).unwrap_or(0.0);
    let mut out = vec![];
    if credit <= 0.0 {
        return Ok(out);
    }
    let version = pp.get("version").and_then(Value::as_str).unwrap_or("");
    let by_id: FxHashMap<&str, &RecordFile> = bundles.iter().map(|b| (b.finding.id(), &*b.finding)).collect();
    let mut candidates: Vec<(&RecordFile, &str, &str, Vec<i64>)> = Vec::new();
    for f in outcomes.iter().filter(|o| o.state == "accepted").filter_map(|o| by_id.get(o.id.as_str())) {
        let (Some(task), Some(lease)) = (f.str("task"), f.str("lease")) else { continue };
        candidates.push((f, task, lease, f.authors()));
    }
    if candidates.is_empty() {
        return Ok(out);
    }
    // Two batched reads instead of two point queries per accepted finding with a task and lease.
    let mut lease_holders: FxHashMap<String, (String, i64)> = FxHashMap::default();
    for chunk in candidates.chunks(500) {
        let mut a = Args::default();
        let sql = format!("SELECT id, task, holder FROM leases WHERE id IN {}", a.list(chunk.iter().map(|c| c.2.to_owned())));
        lease_holders.extend(ctx.db.all::<(String, String, i64)>(&sql, a.params())?.into_iter().map(|(id, task, holder)| (id, (task, holder))));
    }
    let mut matched: Vec<(&RecordFile, &str, Vec<i64>)> = Vec::new();
    for (f, task, lease, authors) in candidates {
        let holder = lease_holders.get(lease).filter(|(lease_task, _)| lease_task.as_str() == task).map(|(_, holder)| *holder);
        if holder.is_none_or(|h| !authors.contains(&h)) {
            continue;
        }
        matched.push((f, task, authors));
    }
    if matched.is_empty() {
        return Ok(out);
    }
    let mut task_rows: FxHashMap<String, (Option<String>, String)> = FxHashMap::default();
    for chunk in matched.chunks(500) {
        let mut a = Args::default();
        let sql = format!("SELECT id, subject, subject_authors FROM tasks WHERE id IN {} AND synthetic = 1 AND kind = 'lead-research'", a.list(chunk.iter().map(|c| c.1.to_owned())));
        task_rows.extend(ctx.db.all::<(String, Option<String>, String)>(&sql, a.params())?.into_iter().map(|(id, subject, authors)| (id, (subject, authors))));
    }
    for (f, task, authors) in matched {
        // ADR 0039: a question put to the swarm (`<ASK>#question`) pays its asker the same way. Implementer focus does not.
        let Some((Some(subject), askers)) = task_rows.get(task) else { continue };
        if !subject.starts_with(FOLLOW_UP_SUBJECT_PREFIX) && !subject.ends_with(QUESTION_SUFFIX) {
            continue;
        }
        // `JSON.parse(t.subject_authors || "[]")`, which throws: a credit must not be dropped because its row is damaged.
        let askers = if askers.is_empty() { json!([]) } else { js::parse(askers).filter(Value::is_array).ok_or_else(|| Error::Internal(format!("task {task}: subject_authors is no JSON list")))? };
        let mut askers = numbers(Some(&askers));
        askers.retain(|a| !authors.contains(a));
        for (person, centipoints) in askers.iter().zip(split_half_even(credit, &vec![1.0; askers.len()])).filter(|p| p.1 > 0.0) {
            out.push(LedgerDraft { person: *person, centipoints, event: "follow-up-credit".into(), subject: f.id().into(), policy_version: version.into(), note: Some(subject.clone()) });
        }
    }
    Ok(out)
}
