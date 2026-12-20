//! A corrected price does not create a new finding decision (ADR 4004).
mod common;
use common::{Env, NOW};
use rusqlite::params;
use shrincs_api::{context::Ctx, db::Db, people::{compute_tier, probation, project_inputs, require_person}, util::{DAY, iso}};

fn post(ctx: &Ctx, event: &str, subject: &str, amount: i64, at: i64, reverses: Option<i64>) -> i64 {
    ctx.db.run("INSERT INTO ledger (person, event, subject, centipoints, at, policy_version, reverses) VALUES (42, ?, ?, ?, ?, 'points-11', ?)",
        params![event, subject, amount, iso(at), reverses]).unwrap();
    ctx.db.get("SELECT last_insert_rowid()", []).unwrap().unwrap()
}

#[test]
fn repricing_one_refutation_preserves_precision_and_balance() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    for n in 1..=4 {
        post(&ctx, "finding-accepted", &format!("FND-{n:06}"), 900, NOW, None);
    }
    let old = post(&ctx, "finding-refuted", "FND-000005", -400, NOW, None);
    post(&ctx, "reconcile-adjust", "FND-000005", 400, NOW, Some(old));
    let replacement = post(&ctx, "finding-refuted", "FND-000005", -600, NOW, None);
    let mut i = project_inputs(&ctx, 42, NOW).unwrap();
    assert_eq!((i.findings_refuted, i.findings_accepted, i.centipoints), (1.0, 4.0, 3000.0));
    i.matched_reviews = 50.0;
    i.matched_distinct_days = 2.0;
    i.match_rate = 1.0;
    assert_eq!(compute_tier(&ctx, true, &i), "T4");
    post(&ctx, "reversal", "FND-000005", 600, NOW, Some(replacement));
    assert_eq!(project_inputs(&ctx, 42, NOW).unwrap().findings_refuted, 0.0);
}

#[test]
fn repricing_does_not_rearm_a_served_pause_but_a_new_refutation_does() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let then = NOW - 9 * DAY;
    ctx.db.run("INSERT INTO people (id, login, tier, created_at, updated_at) VALUES (42, 'test', 'T1', ?, ?)", params![iso(then), iso(NOW)]).unwrap();
    let p = require_person(&ctx, 42).unwrap();
    for n in 1..=2 {
        post(&ctx, "finding-refuted", &format!("FND-{n:06}"), -100, then, None);
    }
    let old = post(&ctx, "finding-refuted", "FND-000003", -100, then, None);
    assert_eq!(probation(&ctx, &p).unwrap(), None);
    post(&ctx, "reconcile-adjust", "FND-000003", 100, NOW, Some(old));
    let replacement = post(&ctx, "finding-refuted", "FND-000003", -200, NOW, None);
    assert_eq!(probation(&ctx, &p).unwrap(), None);
    post(&ctx, "reconcile-adjust", "FND-000003", 200, NOW, Some(replacement));
    post(&ctx, "finding-refuted", "FND-000003", -300, NOW, None);
    assert_eq!(probation(&ctx, &p).unwrap(), None);
    let new = post(&ctx, "finding-refuted", "FND-000004", -100, NOW, None);
    assert_eq!(probation(&ctx, &p).unwrap(), Some(iso(NOW + 7 * DAY)));
    post(&ctx, "reversal", "FND-000004", 100, NOW, Some(new));
    assert_eq!(probation(&ctx, &p).unwrap(), None);
}
