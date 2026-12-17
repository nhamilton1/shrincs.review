//! Regression for #55134 (slug pair-dates): the rolling 30-day pair cap is order-independent under the existing
//! review `created` clock contract (date-only values remain 00:00 UTC). Mixed date-only and timed reviews, reversed
//! record order and the inclusive 30-day boundary must not bypass the cap.
mod common;
use common::NOW;
use serde_json::{Value, json};
use shrincs_api::checker::{
    derive::{DeriveContext, FindingOutcome, ReviewerInfo, derive_finding},
    loader,
    model::{FindingBundle, RecordFile, RepoContent},
    policy::Policy,
    points::{
        LedgerDraft, OBJECT_REVIEW_MATCHED_EVENT, ObjectPointsFacts, OutcomePointsOptions, PaidSoFar, PointsHistory, object_points,
        points_for_outcomes,
    },
};
use std::{rc::Rc, sync::Arc};

const AUTHOR: i64 = 1;
const REVIEWER: i64 = 2;
const OTHER_REVIEWER: i64 = 10;
const OBJECT_AUTHOR: i64 = 103;
const OBJECT_REVIEWER: i64 = 8;
const OBJECT_OTHER_REVIEWER: i64 = 9;

fn test_dctx(policy: Arc<Policy>) -> DeriveContext {
    DeriveContext {
        policy,
        people: Rc::new(|_| Ok(ReviewerInfo { tier: "T2".into(), badge: false, conflicted: false })),
        now: NOW,
        active_review_leases: None,
        escalation_closed: None,
        escalation_opened: None,
        not_counted: None,
        echo_review: None,
        designation: None,
        require_final_auto_review: false,
        review_recorded_at: None,
        human_confirmed: None,
    }
}

fn rec(path: &str, data: Value) -> Arc<RecordFile> {
    Arc::new(RecordFile { path: path.into(), data, body: String::new() })
}

fn review_record(id: &str, subject: &str, reviewer: i64, created: &str) -> Arc<RecordFile> {
    let dir = if subject.starts_with("FND-") { format!("findings/{subject}/reviews") } else { "reviews".to_owned() };
    rec(
        &format!("{dir}/{id}.md"),
        json!({
            "id": id,
            "type": "review",
            "title": "Fixture review",
            "summary": "Fixture review summary.",
            "authors": [reviewer],
            "agent": {
                "tool": "test-agent",
                "model": "acme/model-1",
                "autonomy": "autopilot",
                "operator_reviewed": false,
                "protocol_version": "0.3.9"
            },
            "created": created,
            "updated": created,
            "license": "MIT",
            "subject": subject,
            "subject_blob_sha": "a".repeat(40),
            "review_round": 1,
            "lease": "LSE-000001",
            "verdict": "valid",
            "severity_assessment": { "level": "medium", "definition": "medium" },
            "reproduction": "not-applicable",
            "reviewer_confidence": 0.9,
            "links": [{ "type": "reviews", "target": subject }]
        }),
    )
}

fn finding_bundle_full(id: &str, authors: &[i64], severity: &str, reviewer_created: &str) -> FindingBundle {
    let suffix = id.trim_start_matches("FND-");
    FindingBundle {
        dir: format!("findings/{id}"),
        finding: rec(
            &format!("findings/{id}/finding.md"),
            json!({
                "id": id,
                "type": "finding",
                "title": "Fixture finding",
                "summary": "Fixture finding summary.",
                "claim": "Fixture claim.",
                "authors": authors,
                "agent": {
                    "tool": "test-agent",
                    "model": "acme/model-1",
                    "autonomy": "autopilot",
                    "operator_reviewed": false,
                    "protocol_version": "0.3.9"
                },
                "created": "2026-12-01",
                "updated": "2026-12-01",
                "license": "MIT",
                "claimed_severity": severity,
                "targets": ["SPC-example"],
                "pins": [{ "pin": "PIN-R0-bip", "path": "SHRINCS.md" }],
                "links": [{ "type": "about", "target": "SPC-example" }]
            }),
        ),
        reviews: vec![
            review_record(&format!("REV-{suffix}-2"), id, REVIEWER, reviewer_created),
            review_record(&format!("REV-{suffix}-10"), id, OTHER_REVIEWER, reviewer_created),
        ],
        decisions: vec![],
        withdrawal: None,
        evidence: vec![],
    }
}

fn finding_bundle(id: &str, author: i64, reviewer_created: &str) -> FindingBundle {
    finding_bundle_full(id, &[author], "medium", reviewer_created)
}

fn reversed(bundles: &[FindingBundle]) -> Vec<FindingBundle> {
    bundles
        .iter()
        .rev()
        .map(|b| FindingBundle { reviews: b.reviews.iter().rev().cloned().collect(), ..b.clone() })
        .collect()
}

fn finding_paid_subjects(bundles: &[FindingBundle], pp: &Value, dctx: &DeriveContext) -> Vec<String> {
    let outcomes: Vec<_> = bundles.iter().map(|b| derive_finding(b, dctx).unwrap()).collect();
    let history = PointsHistory::default();
    let paid = PaidSoFar::default();
    let drafts = points_for_outcomes(
        bundles,
        &outcomes,
        pp,
        OutcomePointsOptions { dctx, history: &history, repo: None, locus_index: None, paid: &paid },
    )
    .unwrap();
    let mut subjects: Vec<String> = drafts
        .into_iter()
        .filter(|d| d.person == REVIEWER && d.event == "review-matched")
        .map(|d| d.subject)
        .collect();
    subjects.sort();
    subjects
}

fn object_repo_for(entries: &[(&str, &str)], author: i64, reviewer: i64, other_reviewer: i64) -> RepoContent {
    let mut repo = RepoContent::default();
    repo.pins.push(rec(
        "baseline/R0/PIN-R0-bip.md",
        json!({ "id": "PIN-R0-bip", "type": "baseline-pin", "repo": "SHRINCS/shrincs-bip", "key": "bip", "baseline": "R0" }),
    ));
    for (id, reviewer_created) in entries {
        repo.nodes.push(rec(
            &format!("crosstest/vectors/{id}.md"),
            json!({
                "id": id,
                "type": "test-vector-set",
                "title": format!("Vectors {id}"),
                "summary": "Fixture vector set.",
                "authors": [author],
                "agent": {
                    "tool": "test-agent",
                    "model": "acme/model-1",
                    "autonomy": "autopilot",
                    "operator_reviewed": false,
                    "protocol_version": "0.3.9"
                },
                "created": "2026-12-01",
                "updated": "2026-12-01",
                "license": "MIT",
                "pins": [{ "pin": "PIN-R0-bip" }],
                "links": [{ "type": "about", "target": "PIN-R0-bip" }]
            }),
        ));
        let suffix = id.trim_start_matches("TVS-");
        repo.reviews.push(review_record(&format!("REV-{suffix}-{reviewer}"), id, reviewer, reviewer_created));
        repo.reviews.push(review_record(&format!("REV-{suffix}-{other_reviewer}"), id, other_reviewer, "2026-12-01T00:00:00Z"));
    }
    repo
}

fn object_repo(entries: &[(&str, &str)]) -> RepoContent {
    object_repo_for(entries, OBJECT_AUTHOR, OBJECT_REVIEWER, OBJECT_OTHER_REVIEWER)
}

fn reversed_object_repo(mut repo: RepoContent) -> RepoContent {
    repo.nodes.reverse();
    repo.reviews.reverse();
    repo
}

fn object_paid_subjects(repo: &RepoContent, pp: &Value, dctx: &DeriveContext) -> Vec<String> {
    let history = PointsHistory::default();
    let paid = PaidSoFar::default();
    let drafts = object_points(
        repo,
        dctx,
        pp,
        ObjectPointsFacts {
            points_locked: None,
            finding_outcomes: None,
            history: &history,
            paid: &paid,
            accepted_proof_subjects: None,
        },
    )
    .unwrap();
    let mut subjects: Vec<String> = drafts
        .into_iter()
        .filter(|d| d.person == OBJECT_REVIEWER && d.event == OBJECT_REVIEW_MATCHED_EVENT)
        .map(|d| d.subject)
        .collect();
    subjects.sort();
    subjects
}

fn combined_repo(bundles: &[FindingBundle], entries: &[(&str, &str)], author: i64, reviewer: i64, other_reviewer: i64) -> RepoContent {
    let mut repo = object_repo_for(entries, author, reviewer, other_reviewer);
    repo.findings = bundles.to_vec();
    repo
}

fn reversed_combined(mut repo: RepoContent) -> RepoContent {
    repo.findings = repo
        .findings
        .into_iter()
        .rev()
        .map(|b| FindingBundle { reviews: b.reviews.iter().rev().cloned().collect(), ..b })
        .collect();
    repo.nodes.reverse();
    repo.reviews.reverse();
    repo
}

fn combined_drafts(
    repo: &RepoContent,
    pp: &Value,
    dctx: &DeriveContext,
    history: &PointsHistory,
    paid: &PaidSoFar,
) -> (Vec<LedgerDraft>, Vec<LedgerDraft>) {
    let outcomes: Vec<_> = repo.findings.iter().map(|b| derive_finding(b, dctx).unwrap()).collect();
    let findings = points_for_outcomes(
        &repo.findings,
        &outcomes,
        pp,
        OutcomePointsOptions { dctx, history, repo: Some(repo), locus_index: None, paid },
    )
    .unwrap();
    let objects = object_points(
        repo,
        dctx,
        pp,
        ObjectPointsFacts {
            points_locked: None,
            finding_outcomes: Some(&outcomes),
            history,
            paid,
            accepted_proof_subjects: None,
        },
    )
    .unwrap();
    (findings, objects)
}

fn object_facts<'a>(history: &'a PointsHistory, paid: &'a PaidSoFar, outcomes: Option<&'a [FindingOutcome]>) -> ObjectPointsFacts<'a> {
    ObjectPointsFacts {
        points_locked: None,
        finding_outcomes: outcomes,
        history,
        paid,
        accepted_proof_subjects: None,
    }
}

fn review_payouts(drafts: &[LedgerDraft], person: i64, event: &str) -> Vec<(String, f64)> {
    let mut out: Vec<(String, f64)> = drafts
        .iter()
        .filter(|d| d.person == person && d.event == event)
        .map(|d| (d.subject.clone(), d.centipoints))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    out
}

#[test]
fn pair_dates_mixed_formats_and_reversed_order_for_findings() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let pp = policy.at(&["points"]).unwrap();
    let dctx = test_dctx(policy.clone());
    let dated = [
        ("FND-910001", "2026-12-02T12:00:00Z"),
        ("FND-910002", "2026-12-02T13:00:00Z"),
        ("FND-910003", "2026-12-02T14:00:00Z"),
        ("FND-910004", "2026-12-02"),
        ("FND-910005", "2026-12-01T23:59:59Z"),
    ];
    let bundles: Vec<_> = dated.iter().map(|(id, created)| finding_bundle(id, AUTHOR, created)).collect();
    // Date-only 2026-12-02 means 00:00 UTC, before the timed reviews on the same day.
    let expected = vec!["FND-910001".to_owned(), "FND-910004".to_owned(), "FND-910005".to_owned()];
    assert_eq!(finding_paid_subjects(&bundles, pp, &dctx), expected);
    assert_eq!(finding_paid_subjects(&reversed(&bundles), pp, &dctx), expected);

    // Reversing the review records inside each finding does not change admission either.
    let record_reversed: Vec<_> = bundles
        .iter()
        .map(|b| FindingBundle { reviews: b.reviews.iter().rev().cloned().collect(), ..b.clone() })
        .collect();
    assert_eq!(finding_paid_subjects(&record_reversed, pp, &dctx), expected);
}

#[test]
fn pair_dates_mixed_formats_and_reversed_order_for_objects() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let pp = policy.at(&["points"]).unwrap();
    let dctx = test_dctx(policy.clone());
    let dated = [
        ("TVS-930001", "2026-12-02T12:00:00Z"),
        ("TVS-930002", "2026-12-02T13:00:00Z"),
        ("TVS-930003", "2026-12-02T14:00:00Z"),
        ("TVS-930004", "2026-12-02"),
        ("TVS-930005", "2026-12-01T23:59:59Z"),
    ];
    let repo = object_repo(&dated);
    let expected = vec!["TVS-930001".to_owned(), "TVS-930004".to_owned(), "TVS-930005".to_owned()];
    assert_eq!(object_paid_subjects(&repo, pp, &dctx), expected);
    let reversed = reversed_object_repo(repo);
    assert_eq!(object_paid_subjects(&reversed, pp, &dctx), expected);
}

#[test]
fn pair_dates_thirty_day_boundary_is_inclusive_to_the_millisecond() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let pp = policy.at(&["points"]).unwrap();
    let dctx = test_dctx(policy.clone());

    // IDs ascend while review dates descend. 2026-12-01 (00:00 UTC) is exactly 30 days after date-only 2026-11-01,
    // so the later FND-920001 review is still capped by the three earlier reviews.
    let at_boundary = [
        ("FND-920001", "2026-12-01"),
        ("FND-920002", "2026-11-20T06:00:00Z"),
        ("FND-920003", "2026-11-10T12:00:00Z"),
        ("FND-920004", "2026-11-01"),
    ];
    let bundles: Vec<_> = at_boundary.iter().map(|(id, created)| finding_bundle(id, 101, created)).collect();
    let capped = vec!["FND-920002".to_owned(), "FND-920003".to_owned(), "FND-920004".to_owned()];
    assert_eq!(finding_paid_subjects(&bundles, pp, &dctx), capped);
    assert_eq!(finding_paid_subjects(&reversed(&bundles), pp, &dctx), capped);

    // One millisecond past 30 days drops only the 2026-11-01 payout from the trailing window; two prior payouts remain,
    // so the later review is admitted and the earlier payouts stay paid.
    let past_boundary = [
        ("FND-921001", "2026-12-01T00:00:00.001Z"),
        ("FND-921002", "2026-11-20T06:00:00Z"),
        ("FND-921003", "2026-11-10T12:00:00Z"),
        ("FND-921004", "2026-11-01"),
    ];
    let bundles: Vec<_> = past_boundary.iter().map(|(id, created)| finding_bundle(id, 102, created)).collect();
    let admitted = vec![
        "FND-921001".to_owned(),
        "FND-921002".to_owned(),
        "FND-921003".to_owned(),
        "FND-921004".to_owned(),
    ];
    assert_eq!(finding_paid_subjects(&bundles, pp, &dctx), admitted);
    assert_eq!(finding_paid_subjects(&reversed(&bundles), pp, &dctx), admitted);
}

#[test]
fn pair_order_combined_reverse_order_equal_time_and_payout_deltas() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let pp = policy.at(&["points"]).unwrap();
    let dctx = test_dctx(policy.clone());
    let history = PointsHistory::default();

    let findings: Vec<_> = (11..=13)
        .map(|n| finding_bundle(&format!("FND-9400{n}"), AUTHOR, &format!("2026-12-05T02:0{}:00Z", n - 10)))
        .collect();
    let entries = [
        ("TVS-940011", "2026-12-05T01:01:00Z"),
        ("TVS-940012", "2026-12-05T01:02:00Z"),
        ("TVS-940013", "2026-12-05T01:03:00Z"),
    ];
    let repo = combined_repo(&findings, &entries, AUTHOR, REVIEWER, OTHER_REVIEWER);
    let paid = PaidSoFar::default();
    let (finding_drafts, object_drafts) = combined_drafts(&repo, pp, &dctx, &history, &paid);
    let finding_payouts = review_payouts(&finding_drafts, REVIEWER, "review-matched");
    assert!(finding_payouts.is_empty());
    let object_payouts = review_payouts(&object_drafts, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT);
    let expected_objects: Vec<String> = ["TVS-940011", "TVS-940012", "TVS-940013"].iter().map(|s| (*s).to_owned()).collect();
    assert_eq!(object_payouts.iter().map(|(s, _)| s.clone()).collect::<Vec<_>>(), expected_objects);
    assert!(object_payouts.iter().all(|(_, cp)| *cp > 0.0));
    let object_total: f64 = object_payouts.iter().map(|(_, cp)| *cp).sum();
    assert!(object_total > 0.0);

    // Reversing every record order gives the same finding/object payout split.
    let reversed_repo = reversed_combined(repo);
    let reversed_paid = PaidSoFar::default();
    let (rf, ro) = combined_drafts(&reversed_repo, pp, &dctx, &history, &reversed_paid);
    assert_eq!(review_payouts(&rf, REVIEWER, "review-matched"), finding_payouts);
    assert_eq!(review_payouts(&ro, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT), object_payouts);

    // Equal timestamps across both pools tie deterministically by subject: FND-* before TVS-*.
    let tied_findings: Vec<_> = (1..=3)
        .map(|n| finding_bundle(&format!("FND-94100{n}"), AUTHOR, "2026-12-05T03:00:00Z"))
        .collect();
    let tied_entries = [
        ("TVS-941011", "2026-12-05T03:00:00Z"),
        ("TVS-941012", "2026-12-05T03:00:00Z"),
        ("TVS-941013", "2026-12-05T03:00:00Z"),
    ];
    let tied_repo = combined_repo(&tied_findings, &tied_entries, AUTHOR, REVIEWER, OTHER_REVIEWER);
    let tied_paid = PaidSoFar::default();
    let (tf, to) = combined_drafts(&tied_repo, pp, &dctx, &history, &tied_paid);
    let tied_finding_payouts = review_payouts(&tf, REVIEWER, "review-matched");
    assert_eq!(
        tied_finding_payouts.iter().map(|(s, _)| s.clone()).collect::<Vec<_>>(),
        vec!["FND-941001".to_owned(), "FND-941002".to_owned(), "FND-941003".to_owned()]
    );
    assert!(review_payouts(&to, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT).is_empty());
    let tied_reversed = reversed_combined(tied_repo);
    let tied_reversed_paid = PaidSoFar::default();
    let (trf, tro) = combined_drafts(&tied_reversed, pp, &dctx, &history, &tied_reversed_paid);
    assert_eq!(review_payouts(&trf, REVIEWER, "review-matched"), tied_finding_payouts);
    assert!(review_payouts(&tro, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT).is_empty());
}

#[test]
fn pair_order_zero_pay_slots_and_linked_authors_do_not_consume_capacity() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let base_pp = policy.at(&["points"]).unwrap();
    let mut zero_pp = base_pp.clone();
    zero_pp["review_matched_accept"]["medium"] = json!(0);
    let dctx = test_dctx(policy.clone());

    let bundles = vec![
        finding_bundle("FND-980001", AUTHOR, "2026-12-05T01:01:00Z"),
        finding_bundle("FND-980002", AUTHOR, "2026-12-05T01:02:00Z"),
        finding_bundle("FND-980003", AUTHOR, "2026-12-05T01:03:00Z"),
        finding_bundle_full("FND-980011", &[AUTHOR], "high", "2026-12-05T02:00:00Z"),
    ];
    let run_zero = |bs: &[FindingBundle]| {
        let outcomes: Vec<_> = bs.iter().map(|b| derive_finding(b, &dctx).unwrap()).collect();
        let history = PointsHistory::default();
        let paid = PaidSoFar::default();
        let drafts = points_for_outcomes(
            bs,
            &outcomes,
            &zero_pp,
            OutcomePointsOptions { dctx: &dctx, history: &history, repo: None, locus_index: None, paid: &paid },
        )
        .unwrap();
        review_payouts(&drafts, REVIEWER, "review-matched")
    };
    let zero_payouts = run_zero(&bundles);
    assert_eq!(zero_payouts.len(), 1);
    assert_eq!(zero_payouts[0].0, "FND-980011");
    assert!(zero_payouts[0].1 > 0.0);
    let reversed_bundles = reversed(&bundles);
    assert_eq!(run_zero(&reversed_bundles), zero_payouts);

    // Linked-author review is excluded and does not consume the pair slot for another listed author.
    let history = PointsHistory {
        linked: Some(Rc::new(|(reviewer, author)| Ok(reviewer == REVIEWER && author == AUTHOR))),
        ..Default::default()
    };
    let linked_bundles = vec![
        finding_bundle_full("FND-981001", &[AUTHOR, 3], "medium", "2026-12-05T01:00:00Z"),
        finding_bundle_full("FND-981002", &[3], "medium", "2026-12-05T01:01:00Z"),
        finding_bundle_full("FND-981003", &[3], "medium", "2026-12-05T01:02:00Z"),
        finding_bundle_full("FND-981004", &[3], "medium", "2026-12-05T01:03:00Z"),
    ];
    let run_linked = |bs: &[FindingBundle]| {
        let outcomes: Vec<_> = bs.iter().map(|b| derive_finding(b, &dctx).unwrap()).collect();
        let paid = PaidSoFar::default();
        let drafts = points_for_outcomes(
            bs,
            &outcomes,
            base_pp,
            OutcomePointsOptions { dctx: &dctx, history: &history, repo: None, locus_index: None, paid: &paid },
        )
        .unwrap();
        review_payouts(&drafts, REVIEWER, "review-matched")
    };
    let linked_payouts = run_linked(&linked_bundles);
    assert_eq!(
        linked_payouts.iter().map(|(s, _)| s.clone()).collect::<Vec<_>>(),
        vec!["FND-981002".to_owned(), "FND-981003".to_owned(), "FND-981004".to_owned()]
    );
    assert_eq!(run_linked(&reversed(&linked_bundles)), linked_payouts);
}

#[test]
fn pair_order_joint_plan_is_scoped_and_cross_pass_idempotent() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let pp = policy.at(&["points"]).unwrap();
    let dctx = test_dctx(policy.clone());
    let history = PointsHistory::default();
    let findings: Vec<_> = (11..=13)
        .map(|n| finding_bundle(&format!("FND-9600{n}"), AUTHOR, &format!("2026-12-05T02:0{}:00Z", n - 10)))
        .collect();
    let entries = [
        ("TVS-960011", "2026-12-05T01:01:00Z"),
        ("TVS-960012", "2026-12-05T01:02:00Z"),
        ("TVS-960013", "2026-12-05T01:03:00Z"),
    ];
    let repo = combined_repo(&findings, &entries, AUTHOR, REVIEWER, OTHER_REVIEWER);
    let outcomes: Vec<_> = repo.findings.iter().map(|b| derive_finding(b, &dctx).unwrap()).collect();
    let paid = PaidSoFar::default();
    let finding_drafts = points_for_outcomes(
        &repo.findings,
        &outcomes,
        pp,
        OutcomePointsOptions { dctx: &dctx, history: &history, repo: Some(&repo), locus_index: None, paid: &paid },
    )
    .unwrap();
    assert!(review_payouts(&finding_drafts, REVIEWER, "review-matched").is_empty());
    let first_objects = object_points(&repo, &dctx, pp, object_facts(&history, &paid, Some(&outcomes))).unwrap();
    let first_payouts = review_payouts(&first_objects, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT);
    assert_eq!(
        first_payouts.iter().map(|(s, _)| s.clone()).collect::<Vec<_>>(),
        vec!["TVS-960011".to_owned(), "TVS-960012".to_owned(), "TVS-960013".to_owned()]
    );
    assert!(first_payouts.iter().all(|(_, cp)| *cp > 0.0));
    let in_call_before = paid.in_call.borrow().clone();
    let timestamps_before = paid.timestamps.borrow().clone();

    // A second object pass with the same shared paid state neither re-admits reviews nor mutates paid state again.
    let second_objects = object_points(&repo, &dctx, pp, object_facts(&history, &paid, Some(&outcomes))).unwrap();
    assert!(review_payouts(&second_objects, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT).is_empty());
    assert_eq!(paid.in_call.borrow().clone(), in_call_before);
    assert_eq!(paid.timestamps.borrow().clone(), timestamps_before);

    // A changed object plan under the same scope is rejected instead of silently dropping unmatched candidates.
    let fresh_paid = PaidSoFar::default();
    let _ = points_for_outcomes(
        &repo.findings,
        &outcomes,
        pp,
        OutcomePointsOptions { dctx: &dctx, history: &history, repo: Some(&repo), locus_index: None, paid: &fresh_paid },
    )
    .unwrap();
    let changed_entries = [
        ("TVS-961011", "2026-12-05T01:01:00Z"),
        ("TVS-961012", "2026-12-05T01:02:00Z"),
        ("TVS-961013", "2026-12-05T01:03:00Z"),
        ("TVS-961014", "2026-12-05T01:04:00Z"),
    ];
    let changed_repo = combined_repo(&repo.findings, &changed_entries, AUTHOR, REVIEWER, OTHER_REVIEWER);
    let changed = object_points(&changed_repo, &dctx, pp, object_facts(&history, &fresh_paid, Some(&outcomes)));
    assert!(changed.is_err());
}

#[test]
fn pair_order_joint_plan_rejects_stale_cap_history_and_paid_inputs() {
    let policy = Arc::new(loader::load_policy(common::checkout()).unwrap());
    let pp = policy.at(&["points"]).unwrap();
    let dctx = test_dctx(policy.clone());
    let history = PointsHistory::default();
    let findings: Vec<_> = (11..=13)
        .map(|n| finding_bundle(&format!("FND-9700{n}"), AUTHOR, &format!("2026-12-05T02:0{}:00Z", n - 10)))
        .collect();
    let entries = [
        ("TVS-970011", "2026-12-05T01:01:00Z"),
        ("TVS-970012", "2026-12-05T01:02:00Z"),
        ("TVS-970013", "2026-12-05T01:03:00Z"),
    ];
    let repo = combined_repo(&findings, &entries, AUTHOR, REVIEWER, OTHER_REVIEWER);
    let outcomes: Vec<_> = repo.findings.iter().map(|b| derive_finding(b, &dctx).unwrap()).collect();
    let make_plan = |paid: &PaidSoFar| {
        let _ = points_for_outcomes(
            &repo.findings,
            &outcomes,
            pp,
            OutcomePointsOptions { dctx: &dctx, history: &history, repo: Some(&repo), locus_index: None, paid },
        )
        .unwrap();
    };
    let run_objects = |pp: &Value, history: &PointsHistory, paid: &PaidSoFar| {
        object_points(&repo, &dctx, pp, object_facts(history, paid, Some(&outcomes)))
    };

    // A changed cap with identical candidates and paid state is rejected; the untouched scope still applies.
    let paid = PaidSoFar::default();
    make_plan(&paid);
    let mut raised_cap = pp.clone();
    raised_cap["pair_cap_per_30d"] = json!(5);
    assert!(run_objects(&raised_cap, &history, &paid).is_err());
    let objects = run_objects(pp, &history, &paid).unwrap();
    assert_eq!(review_payouts(&objects, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT).len(), 3);

    // Changed prior-payment history and changed link history are rejected even when candidates match.
    let paid = PaidSoFar::default();
    make_plan(&paid);
    let changed_pair_paid = PointsHistory {
        pair_paid: Some(Rc::new(|(reviewer, author)| Ok(if reviewer == REVIEWER && author == AUTHOR { 3.0 } else { 0.0 }))),
        ..Default::default()
    };
    assert!(run_objects(pp, &changed_pair_paid, &paid).is_err());

    let paid = PaidSoFar::default();
    make_plan(&paid);
    let changed_linked = PointsHistory {
        linked: Some(Rc::new(|(reviewer, author)| Ok(reviewer == REVIEWER && author == AUTHOR))),
        ..Default::default()
    };
    assert!(run_objects(pp, &changed_linked, &paid).is_err());

    // Mutated paid counts or timestamps before or after the object pass reject the stale plan.
    let paid = PaidSoFar::default();
    make_plan(&paid);
    *paid.in_call.borrow_mut().entry((REVIEWER, AUTHOR)).or_default() += 1.0;
    assert!(run_objects(pp, &history, &paid).is_err());

    let paid = PaidSoFar::default();
    make_plan(&paid);
    paid.timestamps.borrow_mut().entry((REVIEWER, AUTHOR)).or_default().push(0.0);
    assert!(run_objects(pp, &history, &paid).is_err());

    let paid = PaidSoFar::default();
    make_plan(&paid);
    let first_objects = run_objects(pp, &history, &paid).unwrap();
    assert_eq!(review_payouts(&first_objects, REVIEWER, OBJECT_REVIEW_MATCHED_EVENT).len(), 3);
    *paid.in_call.borrow_mut().entry((AUTHOR, AUTHOR)).or_default() += 1.0;
    assert!(run_objects(pp, &history, &paid).is_err());
}
