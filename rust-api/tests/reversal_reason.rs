//! Issue #56673: settle_ledger stores why a reversal was posted, and every ledger read surfaces it.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    audit::all_audit,
    checker::{
        derive::{FindingOutcome, derive_finding},
        model::{FindingBundle, RecordFile, RepoContent},
    },
    context::Ctx,
    db::{Db, migrate, open_db},
    js,
    ops::{LedgerInput, ledger_entries, my_ledger, post_ledger, reverse_ledger},
    settle::settle_ledger,
    snapshot::{build_snapshot, rebuild_from_audit},
    tasks::derive_ctx,
};
use std::sync::Arc;

const AUTHOR: i64 = 8210;
const R1: i64 = 8211;
const R2: i64 = 8212;
const R3: i64 = 8213;
const R4: i64 = 8214;
const FINDING: &str = "FND-90056673";
const REV_FIRST: &str = "REV-009371";
const REV_SECOND: &str = "REV-009430";

fn review(id: &str, reviewer: i64, round: i64, verdict: &str, created: &str) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("findings/{FINDING}/reviews/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "type": "review",
            "subject": FINDING,
            "title": "Review of fixture finding",
            "summary": "Fixture review.",
            "authors": [reviewer],
            "created": created,
            "updated": created,
            "license": "MIT",
            "review_round": round,
            "verdict": verdict,
            "reproduction": "not-applicable",
            "reviewer_confidence": 0.9
        }),
    })
}

fn repo(reviews: Vec<Arc<RecordFile>>, decisions: Vec<Arc<RecordFile>>) -> Arc<RepoContent> {
    let dir = format!("findings/{FINDING}");
    let finding = Arc::new(RecordFile {
        path: format!("{dir}/finding.md"),
        body: String::new(),
        data: json!({
            "id": FINDING,
            "type": "finding",
            "created": "2026-12-01",
            "updated": "2026-12-01",
            "authors": [AUTHOR],
            "claimed_severity": "low",
            "title": "Desktop Qt label",
            "summary": "Fixture finding.",
            "license": "MIT",
            "targets": ["IMP-net-node"],
            "links": [],
            "pins": [{"pin": "PIN-R4-net-node", "path": "src/qt/bitcoin.cpp", "blob": "a".repeat(40)}]
        }),
    });
    Arc::new(RepoContent {
        findings: vec![FindingBundle { dir, finding, decisions, reviews, withdrawal: None, evidence: vec![] }],
        ..Default::default()
    })
}

fn outcome(ctx: &Ctx, repo: &Arc<RepoContent>) -> FindingOutcome {
    derive_finding(&repo.findings[0], &derive_ctx(ctx, Some(repo)).unwrap()).unwrap()
}

fn reopen_decision(id: &str) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("findings/{FINDING}/decisions/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "subject": FINDING,
            "kind": "reopen",
            "outcome": "reopened",
            "review_round_new": 2,
            "authors": [99],
            "created": "2026-12-02"
        }),
    })
}

fn object_review(id: &str, subject: &str, reviewer: i64, round: i64, verdict: &str, created: &str) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("reviews/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "type": "review",
            "subject": subject,
            "title": "Object review",
            "summary": "Fixture object review.",
            "authors": [reviewer],
            "created": created,
            "updated": created,
            "license": "MIT",
            "review_round": round,
            "verdict": verdict,
            "reproduction": "not-applicable",
            "reviewer_confidence": 0.9
        }),
    })
}

fn graph_repo(nodes: Vec<Arc<RecordFile>>, reviews: Vec<Arc<RecordFile>>, decisions: Vec<Arc<RecordFile>>) -> Arc<RepoContent> {
    let pin = Arc::new(RecordFile {
        path: "pins/bip.md".into(),
        body: String::new(),
        data: json!({"id": "PIN-R0-bip", "type": "baseline-pin", "repo": "SHRINCS/shrincs-bip", "key": "bip", "baseline": "R0"}),
    });
    Arc::new(RepoContent { baseline_current: "R0".into(), pins: vec![pin], nodes, reviews, decisions, ..Default::default() })
}

fn graph_node(id: &str) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("graph/spec/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "type": "spec-section",
            "title": "Fixture spec section",
            "summary": "Fixture graph node.",
            "authors": [AUTHOR],
            "created": "2026-12-01",
            "updated": "2026-12-01",
            "license": "MIT",
            "pins": [{"pin": "PIN-R0-bip"}],
            "links": [{"type": "part-of", "target": "PIN-R0-bip"}]
        }),
    })
}

fn reversal_reasons(ctx: &Ctx, subject: &str) -> Vec<(String, Option<String>)> {
    ctx.db
        .all(
            "SELECT o.event, r.reversal_reason FROM ledger r JOIN ledger o ON o.seq = r.reverses WHERE r.event = 'reversal' AND o.subject = ? ORDER BY r.seq",
            [subject],
        )
        .unwrap()
}

type Row = (i64, i64, f64, String, String, Option<i64>, Option<String>);

fn rows(ctx: &Ctx) -> Vec<Row> {
    ctx.db
        .all("SELECT seq, person, centipoints, event, subject, reverses, reversal_reason FROM ledger WHERE subject = ? ORDER BY seq", [FINDING])
        .unwrap()
}

#[test]
fn settle_records_the_outcome_change_round_and_deciding_reviews() {
    let env = Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));

    // Round 1: two invalid reviews refute the finding and pay refutation-correct.
    let refuted = repo(vec![
        review("REV-000001", R1, 1, "invalid", "2026-12-01"),
        review("REV-000002", R2, 1, "invalid", "2026-12-01"),
    ], vec![]);
    ctx.repo = Some(refuted.clone());
    assert_eq!(outcome(&ctx, &refuted).state, "refuted");
    assert!(settle_ledger(&ctx, &refuted, "initial-refuted").unwrap() > 0);
    let initial = rows(&ctx);
    assert!(initial.iter().any(|r| r.3 == "finding-refuted" && r.2 < 0.0 && r.6.is_none()));
    let original_r1 = initial.iter().find(|r| r.1 == R1 && r.3 == "refutation-correct" && r.2 > 0.0 && r.6.is_none()).unwrap().0;

    // Round 2 reopens the finding, and two later valid-narrower reviews move it to accepted.
    let reopened = Arc::new(RecordFile {
        path: format!("findings/{FINDING}/decisions/DEC-90056673.md"),
        body: String::new(),
        data: json!({
            "id": "DEC-90056673",
            "subject": FINDING,
            "kind": "reopen",
            "outcome": "reopened",
            "review_round_new": 2,
            "authors": [99],
            "created": "2026-12-02"
        }),
    });
    let accepted = repo(vec![
        review("REV-000001", R1, 1, "invalid", "2026-12-01"),
        review("REV-000002", R2, 1, "invalid", "2026-12-01"),
        review(REV_FIRST, R3, 2, "valid-narrower", "2026-12-03"),
        review(REV_SECOND, R4, 2, "valid-narrower", "2026-12-03"),
    ], vec![reopened]);
    ctx.repo = Some(accepted.clone());
    let now = outcome(&ctx, &accepted);
    assert_eq!((now.state.as_str(), now.review_round), ("accepted", 2));
    assert!(settle_ledger(&ctx, &accepted, "later-round-accepted").unwrap() > 0);

    let expected = format!("Outcome changed from refuted to accepted (review round 2; reviews {REV_FIRST}, {REV_SECOND})");
    let all_rows = rows(&ctx);
    let reversals: Vec<&Row> = all_rows.iter().filter(|r| r.3 == "reversal").collect();
    assert_eq!(reversals.len(), 3, "finding-refuted and both refutation-correct rows reverse: {reversals:?}");
    for r in &reversals {
        assert_eq!(r.6.as_deref(), Some(expected.as_str()), "reversal row: {r:?}");
        assert!(r.5.is_some(), "reversal links the row it reverses: {r:?}");
    }

    // GET /me/ledger (read_ledger_entries via my_ledger) and the whole-ledger read surface the recorded cause.
    let mine = my_ledger(&ctx, R1).unwrap();
    let entry = mine["entries"].as_array().unwrap().iter().find(|e| e["event"] == "reversal").unwrap();
    assert_eq!(entry["reason_code"], "superseded");
    assert_eq!(
        entry["note"],
        format!("Outcome changed from refuted to accepted (review round 2; reviews REV-009371, REV-009430); reverses seq {original_r1} (refutation-correct).")
    );
    assert!(entry["note"].as_str().unwrap().contains(REV_FIRST));
    assert!(!entry["note"].as_str().unwrap().contains("Reason unknown"));
    let all = ledger_entries(&ctx).unwrap();
    assert!(all.iter().any(|e| e["event"] == "reversal" && e["reason_code"] == "superseded" && e["note"].as_str().unwrap().contains(REV_SECOND)));

    // The public snapshot explanation uses the same recorded cause.
    let snapshot = shrincs_api::snapshot::build_snapshot(&ctx, 10, false).unwrap();
    let snap_entry = snapshot["ledger"].as_array().unwrap().iter().find(|e| e["event"] == "reversal").unwrap();
    assert_eq!(snap_entry["reason_code"], "superseded");
    assert!(snap_entry["note"].as_str().unwrap().contains("Outcome changed from refuted to accepted"));

    // Rebuilding from the audit log restores reversal_reason on the ledger rows.
    let audit = all_audit(&ctx.db).unwrap();
    let fresh = open_db(None).unwrap();
    let fresh_ctx = env.app.ctx(Db::hold(&fresh));
    rebuild_from_audit(&fresh_ctx, &audit).unwrap();
    let restored: Vec<Option<String>> = fresh_ctx
        .db
        .all("SELECT reversal_reason FROM ledger WHERE event = 'reversal' ORDER BY seq", [])
        .unwrap();
    assert!(!restored.is_empty());
    assert!(restored.iter().all(|r| r.as_deref() == Some(expected.as_str())));
}

#[test]
fn v28_migration_is_idempotent_and_legacy_rows_keep_a_null_reason() {
    let shared = open_db(None).unwrap();
    let db = Db::hold(&shared);
    db.run(
        "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses) VALUES (1, 10, -50, 'reversal', 'FND-1', 'v1', '2026-12-16T00:00:00.000Z', NULL, 0)",
        [],
    )
    .unwrap();
    // Put the database back to schema v27 without the new columns, as an existing deployment has it.
    db.batch("ALTER TABLE device_flows DROP COLUMN exchange_enc; ALTER TABLE device_flows DROP COLUMN replay_enc; ALTER TABLE device_flows DROP COLUMN replay_at; ALTER TABLE device_flows DROP COLUMN enc_seq; ALTER TABLE prs DROP COLUMN head_sha; ALTER TABLE ledger DROP COLUMN reversal_reason; UPDATE schema_version SET version = 27;").unwrap();
    assert!(!db.all::<String>("SELECT name FROM pragma_table_info('ledger')", []).unwrap().iter().any(|c| c == "reversal_reason"));

    migrate(&db).unwrap();
    migrate(&db).unwrap(); // already at latest: no-op
    assert_eq!(db.count("SELECT version FROM schema_version", []).unwrap(), shrincs_api::migrations::MIGRATIONS.len() as i64);
    assert!(db.all::<String>("SELECT name FROM pragma_table_info('ledger')", []).unwrap().iter().any(|c| c == "reversal_reason"));
    let legacy: (String, Option<String>) = db.get("SELECT event, reversal_reason FROM ledger WHERE seq = 1", []).unwrap().unwrap();
    assert_eq!(legacy, ("reversal".into(), None));

    // A legacy reversal with no stored cause still explains as explicitly unknown.
    let (code, note) = shrincs_api::checker::ledger_reasons::explain_ledger_entry(&legacy.0, Some(0), legacy.1.as_deref(), |_| Some("finding-accepted")).unwrap();
    assert_eq!(code, "other");
    assert!(note.starts_with("Reason unknown:"));
}

#[test]
fn manual_reversal_records_its_cause_too() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let award = LedgerInput {
        person: AUTHOR, centipoints: 400.0, event: "proof-recheck-accepted".into(), subject: FINDING.into(), agent: Value::Null, reversal_reason: None,
    };
    let seq = post_ledger(&ctx, &award, "system:test", "award", None).unwrap();
    let back = reverse_ledger(&ctx, seq, "system:test", "manual").unwrap();
    let (reason, reverses): (Option<String>, Option<i64>) = ctx.db.get("SELECT reversal_reason, reverses FROM ledger WHERE seq = ?", [back]).unwrap().unwrap();
    assert_eq!(reason.as_deref(), Some("Manual reversal requested by system:test"));
    assert_eq!(reverses, Some(seq));
    let entry = ledger_entries(&ctx).unwrap().into_iter().find(|e| e["seq"] == back).unwrap();
    assert_eq!(entry["reason_code"], "superseded");
    assert!(entry["note"].as_str().unwrap().starts_with("Manual reversal requested by system:test; reverses"));
}

#[test]
fn legacy_reported_reversal_derives_the_outcome_change_after_migration() {
    let env = Env::new();
    let shared = open_db(None).unwrap();
    {
        let db = Db::hold(&shared);
        // The reported rows, as schema v27 stored them: no reversal_reason column yet.
        db.run(
            "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses) VALUES
             (189710, 8211, 2970, 'refutation-correct', 'FND-90056673', 'points-11', '2026-12-16T20:00:00.000Z', NULL, NULL),
             (192880, 8211, -2970, 'reversal', 'FND-90056673', 'points-11', '2026-12-16T21:15:54.000Z', NULL, 189710)",
            [],
        )
        .unwrap();
        db.batch("ALTER TABLE device_flows DROP COLUMN exchange_enc; ALTER TABLE device_flows DROP COLUMN replay_enc; ALTER TABLE device_flows DROP COLUMN replay_at; ALTER TABLE device_flows DROP COLUMN enc_seq; ALTER TABLE prs DROP COLUMN head_sha; ALTER TABLE ledger DROP COLUMN reversal_reason; UPDATE schema_version SET version = 27;").unwrap();
        migrate(&db).unwrap();
    }
    let mut ctx = env.app.ctx(Db::hold(&shared));
    let accepted = repo(vec![
        review("REV-000001", R1, 1, "invalid", "2026-12-01"),
        review(REV_FIRST, R3, 2, "valid-narrower", "2026-12-03"),
        review(REV_SECOND, R4, 2, "valid-narrower", "2026-12-03"),
    ], vec![reopen_decision("DEC-90056673")]);
    ctx.repo = Some(accepted.clone());
    assert_eq!(outcome(&ctx, &accepted).state, "accepted");
    let mine = my_ledger(&ctx, R1).unwrap();
    let entry = mine["entries"].as_array().unwrap().iter().find(|e| e["seq"] == 192880).unwrap();
    assert_eq!(entry["reason_code"], "superseded");
    assert_eq!(
        entry["note"],
        "Outcome changed from refuted to accepted (review round 2; reviews REV-009371, REV-009430); reverses seq 189710 (refutation-correct)."
    );
    assert!(!entry["note"].as_str().unwrap().contains("Reason unknown"));
    let snapshot = build_snapshot(&ctx, 10, false).unwrap();
    let snap = snapshot["ledger"].as_array().unwrap().iter().find(|e| e["seq"] == 192880).unwrap();
    assert_eq!(snap["reason_code"], "superseded");
    assert_eq!(snap["note"], entry["note"]);
}

#[test]
fn legacy_reported_reversal_of_an_absent_finding_names_the_missing_record() {
    let env = Env::new();
    let shared = open_db(None).unwrap();
    {
        let db = Db::hold(&shared);
        db.run(
            "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses) VALUES
             (1, 8211, 100, 'finding-accepted', 'FND-000001', 'points-11', '2026-12-01T00:00:00.000Z', NULL, NULL),
             (2, 8211, -100, 'reversal', 'FND-000001', 'points-11', '2026-12-02T00:00:00.000Z', NULL, 1)",
            [],
        )
        .unwrap();
    }
    let mut ctx = env.app.ctx(Db::hold(&shared));
    ctx.repo = Some(graph_repo(vec![], vec![], vec![]));
    let entry = ledger_entries(&ctx).unwrap().into_iter().find(|e| e["seq"] == 2).unwrap();
    assert_eq!(entry["reason_code"], "superseded");
    assert_eq!(entry["note"], "Finding FND-000001 is no longer on main (was paying finding-accepted); reverses seq 1 (finding-accepted).");
}

#[test]
fn settlement_bounds_more_than_six_deciding_reviews_and_post_ledger_bounds_the_reason() {
    let env = Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));
    let refuted = repo(vec![
        review("REV-000001", R1, 1, "invalid", "2026-12-01"),
        review("REV-000002", R2, 1, "invalid", "2026-12-01"),
    ], vec![]);
    ctx.repo = Some(refuted.clone());
    settle_ledger(&ctx, &refuted, "refuted").unwrap();
    let mut reviews = vec![
        review("REV-000001", R1, 1, "invalid", "2026-12-01"),
        review("REV-000002", R2, 1, "invalid", "2026-12-01"),
    ];
    for i in 0..8 {
        let id = format!("REV-{:06}", 100 + i);
        reviews.push(review(&id, 9000 + i, 2, "valid-narrower", "2026-12-03"));
    }
    let accepted = repo(reviews, vec![reopen_decision("DEC-90056673")]);
    ctx.repo = Some(accepted.clone());
    let now = outcome(&ctx, &accepted);
    assert_eq!((now.state.as_str(), now.review_round), ("accepted", 2));
    assert_eq!(now.reviews.iter().filter(|r| r.counted).count(), 8);
    settle_ledger(&ctx, &accepted, "accepted").unwrap();
    let reason: Option<String> = ctx
        .db
        .get("SELECT reversal_reason FROM ledger WHERE subject = ? AND event = 'reversal' ORDER BY seq DESC LIMIT 1", [FINDING])
        .unwrap()
        .unwrap();
    let reason = reason.unwrap();
    assert_eq!(
        reason,
        "Outcome changed from refuted to accepted (review round 2; reviews REV-000100, REV-000101, REV-000102, REV-000103, REV-000104, REV-000105 and 2 more)"
    );

    // post_ledger bounds the stored reason and mirrors it into the audit payload, dropping empty reasons.
    let long = "x".repeat(1500);
    let seq = post_ledger(
        &ctx,
        &LedgerInput { person: AUTHOR, centipoints: -1.0, event: "reversal".into(), subject: "X".into(), agent: Value::Null, reversal_reason: Some(long) },
        "system:test",
        "long",
        None,
    )
    .unwrap();
    let stored: Option<String> = ctx.db.get("SELECT reversal_reason FROM ledger WHERE seq = ?", [seq]).unwrap().unwrap();
    assert_eq!(stored.as_deref(), Some("x".repeat(1000).as_str()));
    let data: String = ctx.db.get("SELECT data FROM audit WHERE op = 'ledger.post' AND object = 'X' ORDER BY seq DESC LIMIT 1", []).unwrap().unwrap();
    let data = js::parse(&data).unwrap();
    assert_eq!(data["reversal_reason"], stored.unwrap());

    let emoji = post_ledger(
        &ctx,
        &LedgerInput { person: AUTHOR, centipoints: -1.0, event: "reversal".into(), subject: "E".into(), agent: Value::Null, reversal_reason: Some("😀".repeat(600)) },
        "system:test",
        "emoji",
        None,
    )
    .unwrap();
    let stored: Option<String> = ctx.db.get("SELECT reversal_reason FROM ledger WHERE seq = ?", [emoji]).unwrap().unwrap();
    assert_eq!(stored.as_deref().map(js::len), Some(1000));
    let blank = post_ledger(
        &ctx,
        &LedgerInput { person: AUTHOR, centipoints: -1.0, event: "reversal".into(), subject: "B".into(), agent: Value::Null, reversal_reason: Some("   \n ".into()) },
        "system:test",
        "blank",
        None,
    )
    .unwrap();
    let blank: Option<String> = ctx.db.get("SELECT reversal_reason FROM ledger WHERE seq = ?", [blank]).unwrap().unwrap();
    assert_eq!(blank, None);
    let data: String = ctx.db.get("SELECT data FROM audit WHERE op = 'ledger.post' AND object = 'B' ORDER BY seq DESC LIMIT 1", []).unwrap().unwrap();
    assert!(js::parse(&data).unwrap().get("reversal_reason").is_none());
}

#[test]
fn finding_review_matched_and_mismatched_reversals_name_the_new_outcome() {
    let env = Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));
    let accept = Arc::new(RecordFile {
        path: format!("findings/{FINDING}/decisions/DEC-90056672.md"),
        body: String::new(),
        data: json!({
            "id": "DEC-90056672",
            "subject": FINDING,
            "kind": "decision",
            "outcome": "accepted",
            "verified_severity": "low",
            "authors": [99],
            "created": "2026-12-01"
        }),
    });
    let accepted = repo(vec![
        review("REV-000101", R1, 1, "valid", "2026-12-01"),
        review("REV-000102", R2, 1, "valid", "2026-12-01"),
        review("REV-000103", R3, 1, "invalid", "2026-12-01"),
    ], vec![accept.clone()]);
    ctx.repo = Some(accepted.clone());
    assert_eq!(outcome(&ctx, &accepted).state, "accepted");
    settle_ledger(&ctx, &accepted, "accepted").unwrap();
    let posted: Vec<String> = ctx.db.all("SELECT DISTINCT event FROM ledger WHERE subject = ?", [FINDING]).unwrap();
    assert!(posted.iter().any(|e| e == "review-matched") && posted.iter().any(|e| e == "review-mismatched"), "{posted:?}");

    let refuted = repo(vec![
        review("REV-000101", R1, 1, "valid", "2026-12-01"),
        review("REV-000102", R2, 1, "valid", "2026-12-01"),
        review("REV-000103", R3, 1, "invalid", "2026-12-01"),
        review("REV-000104", R4, 2, "invalid", "2026-12-03"),
        review("REV-000105", 9005, 2, "invalid", "2026-12-03"),
    ], vec![accept, reopen_decision("DEC-90056673")]);
    ctx.repo = Some(refuted.clone());
    assert_eq!(outcome(&ctx, &refuted).state, "refuted");
    settle_ledger(&ctx, &refuted, "refuted").unwrap();
    let reasons = reversal_reasons(&ctx, FINDING);
    let matched = reasons.iter().find(|(event, _)| event == "review-matched").and_then(|(_, reason)| reason.clone()).unwrap();
    let mismatched = reasons.iter().find(|(event, _)| event == "review-mismatched").and_then(|(_, reason)| reason.clone()).unwrap();
    for reason in [matched, mismatched] {
        assert!(reason.contains("Outcome is now refuted"), "{reason}");
        assert!(reason.contains("review round 2; reviews REV-000104, REV-000105"), "{reason}");
    }
}

#[test]
fn graph_reversals_name_reviews_or_maintainer_decision() {
    let env = Env::new();
    let shared = open_db(None).unwrap();
    let mut ctx = env.app.ctx(Db::hold(&shared));
    let a = "SPC-graph-reviews";
    let b = "SPC-graph-decision";
    let base = graph_repo(
        vec![graph_node(a), graph_node(b)],
        vec![
            object_review("REV-000201", a, 910, 1, "valid", "2026-12-01"),
            object_review("REV-000202", a, 911, 1, "valid", "2026-12-01"),
            object_review("REV-000203", b, 912, 1, "valid", "2026-12-01"),
            object_review("REV-000204", b, 913, 1, "valid", "2026-12-01"),
        ],
        vec![],
    );
    ctx.repo = Some(base.clone());
    assert!(settle_ledger(&ctx, &base, "graph-accepted").unwrap() >= 2, "both graph nodes pay");

    let decision = Arc::new(RecordFile {
        path: "decisions/DEC-90056674.md".into(),
        body: String::new(),
        data: json!({
            "id": "DEC-90056674",
            "subject": b,
            "kind": "veto",
            "outcome": "rejected",
            "authors": [99],
            "created": "2026-12-02"
        }),
    });
    let changed = graph_repo(
        vec![graph_node(a), graph_node(b)],
        vec![
            object_review("REV-000201", a, 910, 1, "valid", "2026-12-01"),
            object_review("REV-000202", a, 911, 1, "valid", "2026-12-01"),
            object_review("REV-000205", a, 914, 2, "invalid", "2026-12-03"),
            object_review("REV-000206", a, 915, 2, "invalid", "2026-12-03"),
            object_review("REV-000203", b, 912, 1, "valid", "2026-12-01"),
            object_review("REV-000204", b, 913, 1, "valid", "2026-12-01"),
        ],
        vec![decision],
    );
    ctx.repo = Some(changed.clone());
    assert!(settle_ledger(&ctx, &changed, "graph-reversed").unwrap() >= 2);
    let reasons_a = reversal_reasons(&ctx, a);
    let reason_a = reasons_a.iter().find(|(event, _)| event == "graph-accepted").and_then(|(_, r)| r.clone()).unwrap();
    assert_eq!(
        reason_a,
        format!("Record {a} changed to status rejected (review round 2; reviews REV-000205, REV-000206), so graph-accepted no longer stands")
    );
    let reasons_b = reversal_reasons(&ctx, b);
    let reason_b = reasons_b.iter().find(|(event, _)| event == "graph-accepted").and_then(|(_, r)| r.clone()).unwrap();
    assert_eq!(reason_b, format!("Record {b} changed to status rejected (maintainer decision DEC-90056674 (veto) decided rejected), so graph-accepted no longer stands"));
}

#[test]
fn bug_and_security_credit_reversals_name_the_removed_credit() {
    let env = Env::new();
    let shared = open_db(None).unwrap();
    let mut ctx = env.app.ctx(Db::hold(&shared));
    let advisory = "GHSA-2345-6789-cfmr";
    let roster = shrincs_api::checker::model::GovernanceRoster {
        bug_credits: vec![
            json!({
                "issue": 4242, "reporter": 777, "login": "reporter", "kind": "bug", "severity": "low", "pr": 1,
                "reason": "fixture", "granted_by": "maintainer", "granted_at": "2026-12-14"
            }),
            json!({
                "issue": 4243, "reporter": 778, "login": "security-reporter", "kind": "security", "severity": "low", "advisory": advisory,
                "reason": "fixture", "granted_by": "maintainer", "granted_at": "2026-12-14"
            }),
        ],
        ..Default::default()
    };
    let credits = Arc::new(RepoContent { governance: roster, ..Default::default() });
    ctx.repo = Some(credits.clone());
    assert_eq!(settle_ledger(&ctx, &credits, "credits").unwrap(), 2);
    let removed = Arc::new(RepoContent::default());
    ctx.repo = Some(removed.clone());
    assert_eq!(settle_ledger(&ctx, &removed, "removed").unwrap(), 2);
    let bug = reversal_reasons(&ctx, "ISSUE-4242");
    assert_eq!(
        bug[0].1.as_deref(),
        Some("Bug credit for ISSUE-4242 is no longer listed in governance/bug-credits.yaml (was paying bug-report-accepted)")
    );
    let sec = reversal_reasons(&ctx, advisory);
    assert_eq!(
        sec[0].1.as_deref(),
        Some(format!("Security credit for {advisory} is no longer listed in governance/bug-credits.yaml (was paying security-report-accepted)").as_str())
    );
}

#[test]
fn snapshot_time_example_ledger_insert_matches_the_ledger_columns() {
    let source = include_str!("../load/snapshot_time.rs");
    assert!(source.contains("reverses, reversal_reason FROM ledger"), "snapshot_time example copies every ledger column");
    let env = Env::new();
    let shared = open_db(None).unwrap();
    let ctx = env.app.ctx(Db::hold(&shared));
    post_ledger(
        &ctx,
        &LedgerInput { person: AUTHOR, centipoints: 10.0, event: "task-done".into(), subject: "SNAPSHOT".into(), agent: Value::Null, reversal_reason: None },
        "system:test",
        "seed",
        None,
    )
    .unwrap();
    ctx.db
        .run(
            "INSERT INTO ledger SELECT seq + 120, person, centipoints, event, subject, policy_version, ?1, agent, reverses, reversal_reason FROM ledger ORDER BY seq DESC LIMIT 120",
            ["2026-12-16T00:00:00.000Z"],
        )
        .unwrap();
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM ledger", []).unwrap(), 2);
}
