//! Issue #49561: claimability timing distinguishes a direct ASK question's 2-hour direct-pick
//! window from a question-sourcing-batch ASK question, which is exempt. Both sources are checked
//! before the unlock time and exactly at it.
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    issue_map::{CallerFilterInput, check_task_claimability},
    util::iso,
};
use std::sync::atomic::Ordering;

fn seed_ask_task(ctx: &Ctx, task: &str, ask: &str, entry_subject: &str, available_at: i64) {
    let at = iso(available_at);
    ctx.db
        .run(
            "INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, at)
             VALUES (?, 'question', ?, 1, 1, ?, NULL, ?, ?)",
            rusqlite::params![ask, entry_subject, format!("Question {ask}\n\nWhat does {ask} ask?"), task, &at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, imported_at, backlog)
             VALUES (?, 'lead-research', ?, ?, 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', 2, 0, 92, 'by-outcome', 'One finding or graveyard record', 'open', 1, ?, 1, ?, ?, ?, 0)",
            rusqlite::params![task, format!("Question: {ask}"), format!("Research the question {ask}."), format!("{ask}#question"), "[1]", &at, &at],
        )
        .unwrap();
}

fn check(ctx: &Ctx, task: &str) -> Value {
    check_task_claimability(ctx, task, &CallerFilterInput::default(), Some("boundary")).unwrap().expect("task exists")
}

#[test]
fn direct_ask_claimability_discloses_unlock_window_then_opens_at_unlock() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
    let opened = NOW;
    seed_ask_task(&ctx, "TASK-951201", "ASK-951201", "general", opened);
    let unlock = opened + 120 * 60_000;

    let before = check(&ctx, "TASK-951201");
    assert_eq!(before["availability"], "queue-window", "{before}");
    assert_eq!(before["claimable"], false, "{before}");
    assert_eq!(before["reservable_in_browser"], false, "{before}");
    assert_eq!(before["reasons"], json!(["question-queue-window"]), "{before}");
    assert_eq!(before["unlock_at"], json!(iso(unlock)), "{before}");
    assert!(before["retry_after"].as_f64().is_some_and(|s| s > 0.0), "{before}");
    assert_eq!(before["direct_pick"]["source"], "direct", "{before}");
    assert_eq!(before["direct_pick"]["eligible"], false, "{before}");
    assert_eq!(before["direct_pick"]["unlock_at"], json!(iso(unlock)), "{before}");
    assert!(before["direct_pick"]["exempt_reason"].is_null(), "{before}");

    env.clock.store(unlock - 1, Ordering::SeqCst);
    let just_before = check(&ctx, "TASK-951201");
    assert_eq!(just_before["availability"], "queue-window", "{just_before}");
    assert_eq!(just_before["claimable"], false, "{just_before}");
    assert_eq!(just_before["reasons"], json!(["question-queue-window"]), "{just_before}");
    assert_eq!(just_before["unlock_at"], json!(iso(unlock)), "{just_before}");
    assert_eq!(just_before["direct_pick"]["eligible"], false, "{just_before}");
    assert_eq!(just_before["direct_pick"]["unlock_at"], json!(iso(unlock)), "{just_before}");
    assert_eq!(just_before["retry_after"].as_f64(), Some(1.0), "{just_before}");

    env.clock.store(unlock, Ordering::SeqCst);
    let at_unlock = check(&ctx, "TASK-951201");
    assert_eq!(at_unlock["availability"], "available", "{at_unlock}");
    assert_eq!(at_unlock["claimable"], true, "{at_unlock}");
    assert_eq!(at_unlock["reservable_in_browser"], true, "{at_unlock}");
    assert_eq!(at_unlock["reasons"], json!([]), "{at_unlock}");
    assert!(at_unlock.get("unlock_at").is_none(), "{at_unlock}");
    assert_eq!(at_unlock["direct_pick"]["source"], "direct", "{at_unlock}");
    assert_eq!(at_unlock["direct_pick"]["eligible"], true, "{at_unlock}");
    assert!(at_unlock["direct_pick"]["exempt_reason"].is_null(), "{at_unlock}");
    assert!(at_unlock["direct_pick"].get("unlock_at").is_none(), "{at_unlock}");
}

#[test]
fn sourced_ask_claimability_discloses_exemption_before_and_at_unlock() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
    let opened = NOW;
    seed_ask_task(&ctx, "TASK-951202", "ASK-951202", "sourcing:LSE-951202", opened);
    let unlock = opened + 120 * 60_000;

    for now in [opened, unlock] {
        env.clock.store(now, Ordering::SeqCst);
        let view = check(&ctx, "TASK-951202");
        assert_eq!(view["availability"], "available", "{view}");
        assert_eq!(view["claimable"], true, "{view}");
        assert_eq!(view["reservable_in_browser"], true, "{view}");
        assert_eq!(view["reasons"], json!([]), "{view}");
        assert!(view.get("unlock_at").is_none(), "{view}");
        assert_eq!(view["direct_pick"]["source"], "sourced", "{view}");
        assert_eq!(view["direct_pick"]["eligible"], true, "{view}");
        assert_eq!(view["direct_pick"]["exempt_reason"], "sourced-question", "{view}");
        assert!(view["direct_pick"].get("unlock_at").is_none(), "{view}");
    }
}

#[test]
fn overlapping_blockers_keep_direct_pick_timing_independent() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
    let opened = NOW;
    let unlock = opened + 120 * 60_000;

    // A paused direct question inside the window still reports the closed direct-pick timing.
    seed_ask_task(&ctx, "TASK-951203", "ASK-951203", "general", opened);
    ctx.db.run("UPDATE tasks SET base_state = 'paused' WHERE id = 'TASK-951203'", []).unwrap();
    let paused = check(&ctx, "TASK-951203");
    assert_eq!(paused["availability"], "paused", "{paused}");
    assert_eq!(paused["claimable"], false, "{paused}");
    assert_eq!(paused["reasons"], json!(["task-paused"]), "{paused}");
    assert_eq!(paused["direct_pick"]["source"], "direct", "{paused}");
    assert_eq!(paused["direct_pick"]["eligible"], false, "{paused}");
    assert_eq!(paused["direct_pick"]["unlock_at"], json!(iso(unlock)), "{paused}");

    // The same direct question in review (open answer PR) keeps the closed timing too.
    let at = iso(opened);
    seed_ask_task(&ctx, "TASK-951204", "ASK-951204", "general", opened);
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-951204', 'TASK-951204', 1, 1, 'lead-research', '{}', ?, ?, ?, ?, 'released', ?)",
            rusqlite::params![&at, &at, iso(NOW + 3_600_000), iso(NOW + 86_400_000), &at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES ('LSE-951204', 951204, 'https://github.com/shrincsnet/shrincs.review/pull/951204', 'claim-hash', ?, 1, NULL, ?)",
            rusqlite::params![&at, &at],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (951204, 1, 'open', NULL, ?)",
            rusqlite::params![&at],
        )
        .unwrap();
    let in_review = check(&ctx, "TASK-951204");
    assert_eq!(in_review["availability"], "in-review", "{in_review}");
    assert_eq!(in_review["claimable"], false, "{in_review}");
    assert!(in_review["reasons"].as_array().unwrap().iter().any(|r| r == "answer-in-review"), "{in_review}");
    assert_eq!(in_review["direct_pick"]["source"], "direct", "{in_review}");
    assert_eq!(in_review["direct_pick"]["eligible"], false, "{in_review}");
    assert_eq!(in_review["direct_pick"]["unlock_at"], json!(iso(unlock)), "{in_review}");
    assert!(in_review.get("unlock_at").is_none(), "{in_review}");

    // At unlock the timing opens even while the paused blocker remains, without making the task claimable.
    env.clock.store(unlock, Ordering::SeqCst);
    let still_paused = check(&ctx, "TASK-951203");
    assert_eq!(still_paused["availability"], "paused", "{still_paused}");
    assert_eq!(still_paused["claimable"], false, "{still_paused}");
    assert_eq!(still_paused["reservable_in_browser"], false, "{still_paused}");
    assert_eq!(still_paused["reasons"], json!(["task-paused"]), "{still_paused}");
    assert_eq!(still_paused["direct_pick"]["eligible"], true, "{still_paused}");
    assert!(still_paused["direct_pick"].get("unlock_at").is_none(), "{still_paused}");

    // The in-review hold also survives unlock timing and keeps naming the blocking PR.
    let in_review_open = check(&ctx, "TASK-951204");
    assert_eq!(in_review_open["availability"], "in-review", "{in_review_open}");
    assert_eq!(in_review_open["claimable"], false, "{in_review_open}");
    assert!(in_review_open["reasons"].as_array().unwrap().iter().any(|r| r == "answer-in-review"), "{in_review_open}");
    assert_eq!(in_review_open["direct_pick"]["eligible"], true, "{in_review_open}");
    assert!(in_review_open["direct_pick"].get("unlock_at").is_none(), "{in_review_open}");
    assert!(in_review_open.get("unlock_at").is_none(), "{in_review_open}");
    assert_eq!(in_review_open["blocking_prs"], json!([951204]), "{in_review_open}");

    // A sourced question overlapping a paused blocker remains exempt and timing-eligible, but not claimable.
    seed_ask_task(&ctx, "TASK-951205", "ASK-951205", "sourcing:LSE-951205", opened);
    ctx.db.run("UPDATE tasks SET base_state = 'paused' WHERE id = 'TASK-951205'", []).unwrap();
    env.clock.store(opened, Ordering::SeqCst);
    let sourced_paused = check(&ctx, "TASK-951205");
    assert_eq!(sourced_paused["availability"], "paused", "{sourced_paused}");
    assert_eq!(sourced_paused["claimable"], false, "{sourced_paused}");
    assert_eq!(sourced_paused["reasons"], json!(["task-paused"]), "{sourced_paused}");
    assert_eq!(sourced_paused["direct_pick"]["source"], "sourced", "{sourced_paused}");
    assert_eq!(sourced_paused["direct_pick"]["eligible"], true, "{sourced_paused}");
    assert_eq!(sourced_paused["direct_pick"]["exempt_reason"], "sourced-question", "{sourced_paused}");
    assert!(sourced_paused["direct_pick"].get("unlock_at").is_none(), "{sourced_paused}");
}
