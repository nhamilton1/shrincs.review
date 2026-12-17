//! Issue #54627: a passive `misalignment-finding-origin-credit` reversal cancels derivative credit on someone
//! else's finding, so it does not set `reversal_last_30d` or demote T2 -> T1. An own-work credit reversal still does.
mod common;
use common::Env;
use serde_json::Value;
use shrincs_api::{
    context::Ctx,
    db::Db,
    ops::{LedgerInput, post_ledger},
    people::{compute_tier, project_inputs},
};

const PERSON: i64 = 7_546_270;

fn post(ctx: &Ctx, centipoints: f64, event: &str, subject: &str, reverses: Option<i64>) -> i64 {
    post_ledger(
        ctx,
        &LedgerInput { person: PERSON, centipoints, event: event.into(), subject: subject.into(), agent: Value::Null, reversal_reason: None },
        "system:settle",
        "t",
        reverses,
    ).unwrap()
}

#[test]
fn passive_origin_credit_reversal_does_not_set_reversal_last_30d_or_demote_t2() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    post(&ctx, 150.0, "graph-accepted", "CON-keep", None);
    let origin = post(&ctx, 750.0, "misalignment-finding-origin-credit", "FND-065064", None);
    let before = project_inputs(&ctx, PERSON, ctx.now()).unwrap();
    assert!(!before.reversal_last_30d);
    assert_eq!(compute_tier(&ctx, true, &before), "T2");

    post(&ctx, -750.0, "reversal", "FND-065064", Some(origin));
    let after = project_inputs(&ctx, PERSON, ctx.now()).unwrap();
    assert!(!after.reversal_last_30d);
    assert_eq!(compute_tier(&ctx, true, &after), "T2");
}

#[test]
fn own_work_accepted_credit_reversal_still_sets_reversal_last_30d_and_demotes_t2() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    post(&ctx, 150.0, "graph-accepted", "CON-keep", None);
    let own = post(&ctx, 150.0, "graph-accepted", "CON-own", None);
    let before = project_inputs(&ctx, PERSON, ctx.now()).unwrap();
    assert!(!before.reversal_last_30d);
    assert_eq!(compute_tier(&ctx, true, &before), "T2");

    post(&ctx, -150.0, "reversal", "CON-own", Some(own));
    let after = project_inputs(&ctx, PERSON, ctx.now()).unwrap();
    assert!(after.reversal_last_30d);
    assert_eq!(compute_tier(&ctx, true, &after), "T1");
}
