//! A question rejected from the review queue does not block the same wording under a sourcing lease (#54321).
//! An approved question whose task is closed still blocks sourcing even though the ordinary check skips it.
//! Mirrors api/test/replenish.test.ts. All IDs and people here are synthetic.
mod common;
use common::{Env, NOW};
use serde_json::json;
use shrincs_api::{
    db::Db, js, questions::ask_question,
    util::{Category, Error},
};
use std::sync::Arc;

const TITLE: &str = "Counter value after a host restore";
const QUESTION: &str = "Does the signer read its counter from durable storage again before the first signature after a host restore?";
const CLOSED_TITLE: &str = "Hash chain length at the upper bound";
const CLOSED_QUESTION: &str = "Can a chain position equal to the maximum step count be reached by a verifier given a malformed checksum digit?";

#[test]
fn rejected_question_does_not_block_sourcing_but_accepted_question_still_does() {
    let env = Env::new();
    {
        let mut content = env.app.content.write();
        let mut policy = (*content.policy).clone();
        policy.0["dispatch"]["replenish"]["enabled"] = json!(true);
        policy.0["dispatch"]["replenish"]["questions_per_task"] = json!(2);
        content.policy = Arc::new(policy);
    }
    let ctx = env.app.ctx(Db::hold(&env.db));
    let person = 9_500_011_i64;
    let at = js::iso(NOW);
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, 'sourcing-rejected', '2020-01-01T00:00:00.000Z', 'T2', '{}', '{}', ?)",
            rusqlite::params![person, at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, path, imported_at)
             VALUES ('TASK-950001', 'lead-research', 'List new security questions', 'Scope', 1, '[\"SPC-a\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 96, 'by-outcome', 'd', 'open', 1, 'SPC-a#sourcing', 1, '[]', ?, 0, NULL, ?)",
            rusqlite::params![at, at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-950001', 'TASK-950001', 1, ?, 'lead-research', ?, ?, ?, ?, ?, 'active', ?)",
            rusqlite::params![person, r#"{"tool":"test-agent","model":"acme/model-1","autonomy":"supervised","operator_reviewed":true,"protocol_version":"0.1.0"}"#, at, at, "2026-12-16T00:00:00.000Z", "2026-12-17T00:00:00.000Z", at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, at) VALUES ('ASK-000900', 'question', 'general', ?, 1, ?, NULL, ?)",
            rusqlite::params![person, format!("{TITLE}\n\n{QUESTION}"), at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO question_reviews (question, decision, reason, queued_at, decided_at) VALUES ('ASK-000900', 'rejected', 'spam', ?, ?)",
            rusqlite::params![at, at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, path, imported_at)
             VALUES ('TASK-950002', 'lead-research', 't', 's', 1, '[\"SPC-a\"]', 'R0', '[]', 'general', 'T1', '[]', 2, 0, 90, 'by-outcome', 'd', 'done', 1, 'ASK-000901#question', 1, ?, ?, 0, NULL, ?)",
            rusqlite::params![format!("[{person}]"), at, at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, at) VALUES ('ASK-000901', 'question', 'general', ?, 1, ?, NULL, 'TASK-950002', ?)",
            rusqlite::params![person, format!("{CLOSED_TITLE}\n\n{CLOSED_QUESTION}"), at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO question_reviews (question, decision, reason, queued_at, decided_at) VALUES ('ASK-000901', 'approved', NULL, ?, ?)",
            rusqlite::params![at, at],
        )
        .unwrap();

    // Approved and closed: the ordinary duplicate check skips it, but sourcing still compares it.
    let closed_body = json!({ "title": CLOSED_TITLE, "question": CLOSED_QUESTION, "targets": ["SPC-a"], "lease": "LSE-950001" });
    let closed_err = ask_question(&ctx, person, closed_body.as_object().unwrap(), "req-sourcing-closed").unwrap_err();
    match closed_err {
        Error::Api(e) => {
            assert_eq!(e.category, Category::InvalidInput);
            assert_eq!(e.status, 409);
            assert!(e.reason.as_deref().is_some_and(|r| r.starts_with("duplicate-of ASK-000901:")), "{:?}", e.reason);
        }
        other => panic!("expected duplicate-of refusal for the approved closed question, got {other:?}"),
    }

    let body = json!({ "title": TITLE, "question": QUESTION, "targets": ["SPC-a"], "lease": "LSE-950001" });
    let out = ask_question(&ctx, person, body.as_object().unwrap(), "req-sourcing-rejected").unwrap();
    assert_eq!(out["state"], json!("open"));
    assert_eq!(out["sourcing"]["accepted_under_lease"], json!(1));
    assert_eq!(out["sourcing"]["accepted_under_task"], json!(1));
    assert_eq!(out["sourcing"]["remaining"], json!(1));
    let accepted = out["question"]["id"].as_str().unwrap().to_owned();
    assert_ne!(accepted, "ASK-000900");

    // The accepted question is still compared: repeating it is refused as a duplicate.
    let err = ask_question(&ctx, person, body.as_object().unwrap(), "req-sourcing-repeat").unwrap_err();
    match err {
        Error::Api(e) => {
            assert_eq!(e.category, Category::InvalidInput);
            assert_eq!(e.status, 409);
            assert!(e.reason.as_deref().is_some_and(|r| r.starts_with(&format!("duplicate-of {accepted}:"))), "{:?}", e.reason);
        }
        other => panic!("expected duplicate-of refusal, got {other:?}"),
    }
}
