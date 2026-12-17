//! Issue #36401: the 2026-12-15 startup/content-sync batches posted temporary credits and reversed each of them
//! exactly. Those historical temporary pairs no longer set `reversal_last_30d` (174 -> 151 published flags); genuine
//! reversals, non-isolated pairs and mismatched amounts still do.
mod common;
use common::{Env, NOW};
use rusqlite::params;
use serde_json::Value;
use shrincs_api::{
    context::Ctx,
    db::Db,
    ops::{LedgerInput, post_ledger},
    people::project_inputs,
};
use std::sync::atomic::Ordering;

const PERSON: i64 = 7_546_271;

fn insert(ctx: &Ctx, seq: i64, centipoints: f64, event: &str, subject: &str, at: &str, reverses: Option<i64>) {
    ctx.db.run(
        "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses) VALUES (?, ?, ?, ?, ?, 'points-11', ?, NULL, ?)",
        params![seq, PERSON, centipoints as i64, event, subject, at, reverses],
    ).unwrap();
}

fn post(ctx: &Ctx, centipoints: f64, event: &str, subject: &str, reverses: Option<i64>) -> i64 {
    post_ledger(
        ctx,
        &LedgerInput { person: PERSON, centipoints, event: event.into(), subject: subject.into(), agent: Value::Null, reversal_reason: None },
        "system:settle",
        "t",
        reverses,
    ).unwrap()
}

fn flagged(ctx: &Ctx) -> bool {
    project_inputs(ctx, PERSON, ctx.now()).unwrap().reversal_last_30d
}

#[test]
fn historical_startup_sync_temporary_pair_does_not_set_reversal_flag() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert(&ctx, 145_826, 100.0, "finding-accepted", "FND-022270", "2026-12-15T21:36:10Z", None);
    insert(&ctx, 156_850, -100.0, "reversal", "FND-022270", "2026-12-15T22:53:25Z", Some(145_826));
    let inputs = project_inputs(&ctx, PERSON, ctx.now()).unwrap();
    assert!(!inputs.reversal_last_30d);
    assert_eq!(inputs.centipoints, 0.0, "both legs still count for balance");
}

#[test]
fn temporary_pair_confirmed_by_time_window_does_not_set_flag() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert(&ctx, 10, 250.0, "review-matched", "FND-900001", "2026-12-15T21:35:58Z", None);
    insert(&ctx, 20, -250.0, "reversal", "FND-900001", "2026-12-15T22:53:20Z", Some(10));
    assert!(!flagged(&ctx));
}

#[test]
fn short_lived_isolated_pair_is_paired_but_same_time_genuine_reversal_is_not() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));

    // A temporary pair with an arbitrary ledger position, separated by the batch gap.
    let credit = post(&ctx, 150.0, "finding-accepted", "FND-TEMP", None);
    env.clock.fetch_add(77 * 60_000, Ordering::SeqCst);
    post(&ctx, -150.0, "reversal", "FND-TEMP", Some(credit));
    assert!(!flagged(&ctx));

    // A real same-time reversal of a sole credit still counts.
    env.clock.store(NOW, Ordering::SeqCst);
    let real = post(&ctx, 150.0, "review-matched", "FND-REAL", None);
    post(&ctx, -150.0, "reversal", "FND-REAL", Some(real));
    assert!(flagged(&ctx));
}

#[test]
fn non_isolated_mismatched_or_unconfirmed_pairs_still_set_reversal_flag() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));

    // Earlier positive for the same key: the batch credit is not a sole temporary credit.
    insert(&ctx, 145_820, 50.0, "finding-accepted", "FND-EARLIER", "2026-12-14T00:00:00Z", None);
    insert(&ctx, 145_821, 100.0, "finding-accepted", "FND-EARLIER", "2026-12-15T21:36:00Z", None);
    insert(&ctx, 156_851, -100.0, "reversal", "FND-EARLIER", "2026-12-15T22:53:30Z", Some(145_821));
    assert!(flagged(&ctx));

    // Amount does not cancel exactly.
    insert(&ctx, 145_830, 100.0, "finding-accepted", "FND-PARTIAL", "2026-12-15T21:36:00Z", None);
    insert(&ctx, 156_860, -75.0, "reversal", "FND-PARTIAL", "2026-12-15T22:53:30Z", Some(145_830));
    assert!(flagged(&ctx));
}
