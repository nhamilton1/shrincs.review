//! Issue #56621: a contributor who completed or released as already-reported a sourcing lease is not handed the same
//! `<area>#sourcing` scope on the same baseline during `dispatch.replenish.per_person_area_cooldown_hours`; another
//! contributor can claim the next round, and the scope is offered again after the cooldown or a baseline change.
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    js,
    leases::{claim_task, next_task},
    replenish::sourcing_refusal,
    tasks::task_row,
    util::{Category, Error, HOUR, Object, iso},
};
use std::sync::Arc;

const PROFILE: &str = r#"{"tracks":["cryptography","engineering"],"tools":["python"]}"#;

fn env() -> Env {
    let env = Env::new();
    {
        let mut content = env.app.content.write();
        let mut policy = (*content.policy).clone();
        policy.0["dispatch"]["replenish"]["enabled"] = json!(true);
        policy.0["dispatch"]["replenish"]["per_person_area_cooldown_hours"] = json!(24);
        content.policy = Arc::new(policy);
    }
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
    ctx.db.run("DELETE FROM leases", []).unwrap();
    env
}

fn person(ctx: &Ctx, id: i64, login: &str) {
    let at = js::iso(NOW);
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![id, login, PROFILE, at],
        )
        .unwrap();
}

fn task(ctx: &Ctx, id: &str, area: &str, baseline: &str, round: i64, state: &str) {
    let at = "2026-12-01T00:00:00.000Z";
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, path, imported_at)
             VALUES (?, 'lead-research', ?, 'Scope', 1, ?, ?, '[]', 'general', 'T1', '[]', 1, 0, 96, 'by-outcome', 'd', ?, 1, ?, ?, '[]', ?, 0, NULL, ?)",
            rusqlite::params![id, format!("List new security questions about {area}"), json!([area]).to_string(), baseline, state, format!("{area}#sourcing"), round, at, at],
        )
        .unwrap();
}

fn ended_lease(ctx: &Ctx, id: &str, task: &str, holder: i64, state: &str, reason: Option<&str>) {
    let at = iso(NOW);
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
             VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, ?, ?, ?)",
            rusqlite::params![id, task, holder, at, at, at, at, state, reason, at, at],
        )
        .unwrap();
}

fn object(value: Value) -> Object {
    value.as_object().unwrap().clone()
}

fn agent() -> Value {
    json!({
        "tool": "test-agent",
        "model": "acme/model-1",
        "autonomy": "supervised",
        "operator_reviewed": true,
        "protocol_version": "0.1.0"
    })
}

fn next_body() -> Object {
    object(json!({ "agent": agent() }))
}

fn claim_body(task: &str) -> Object {
    object(json!({ "task": task, "agent": agent() }))
}

#[test]
fn same_contributor_gets_fresh_area_while_another_claims_round_two() {
    let env = env();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let (a, b) = (1_i64, 2_i64);
    person(&ctx, a, "cooldown-a");
    person(&ctx, b, "cooldown-b");
    task(&ctx, "TASK-910001", "SPC-a", "R0", 1, "done");
    task(&ctx, "TASK-910002", "SPC-a", "R0", 2, "open");
    task(&ctx, "TASK-910003", "SPC-b", "R0", 1, "open");
    ended_lease(&ctx, "LSE-910001", "TASK-910001", a, "fulfilled", None);

    let round2 = task_row(&ctx, "TASK-910002").unwrap().unwrap();
    assert_eq!(sourcing_refusal(&ctx, a, &round2).unwrap(), Some("sourcing:area-cooldown"));
    assert_eq!(sourcing_refusal(&ctx, b, &round2).unwrap(), None);

    let next = next_task(&ctx, a, &next_body(), "next-a").unwrap();
    assert_eq!(next["task"]["id"], json!("TASK-910003"), "A should get the fresh area, not round 2: {next}");
    let claimed = claim_task(&ctx, b, &claim_body("TASK-910002"), "claim-b").unwrap();
    assert_eq!(claimed["task"]["id"], json!("TASK-910002"));
}

#[test]
fn already_reported_release_cools_down_until_the_window_expires() {
    let env = env();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let (a, b) = (1_i64, 2_i64);
    person(&ctx, a, "cooldown-released");
    person(&ctx, b, "cooldown-other");
    task(&ctx, "TASK-920001", "SPC-a", "R0", 1, "done");
    task(&ctx, "TASK-920002", "SPC-a", "R0", 2, "open");
    ended_lease(&ctx, "LSE-920001", "TASK-920001", a, "released", Some("already-reported"));

    let round2 = task_row(&ctx, "TASK-920002").unwrap().unwrap();
    assert_eq!(sourcing_refusal(&ctx, a, &round2).unwrap(), Some("sourcing:area-cooldown"));
    assert_eq!(sourcing_refusal(&ctx, b, &round2).unwrap(), None);
    match next_task(&ctx, a, &next_body(), "next-blocked") {
        Err(Error::Api(e)) => assert_eq!(e.category, Category::NoWork),
        other => panic!("expected no work during cooldown, got {other:?}"),
    }

    env.clock.store(NOW + 25 * HOUR, std::sync::atomic::Ordering::SeqCst);
    let revisited = next_task(&ctx, a, &next_body(), "next-revisit").unwrap();
    assert_eq!(revisited["task"]["id"], json!("TASK-920002"));
}

#[test]
fn baseline_change_and_other_release_reasons_do_not_cool_down() {
    let env = env();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let (a, b) = (1_i64, 2_i64);
    person(&ctx, a, "cooldown-baseline");
    person(&ctx, b, "cooldown-scope-release");
    task(&ctx, "TASK-930001", "SPC-a", "R0", 1, "done");
    task(&ctx, "TASK-930002", "SPC-a", "R0", 2, "open");
    task(&ctx, "TASK-930003", "SPC-a", "R1", 3, "open");
    ended_lease(&ctx, "LSE-930001", "TASK-930001", a, "fulfilled", None);
    ended_lease(&ctx, "LSE-930002", "TASK-930001", b, "released", Some("out-of-scope"));

    let next_a = next_task(&ctx, a, &next_body(), "next-baseline").unwrap();
    assert_eq!(next_a["task"]["id"], json!("TASK-930003"), "new baseline allows the same scope: {next_a}");
    let next_b = next_task(&ctx, b, &next_body(), "next-other-reason").unwrap();
    assert_eq!(next_b["task"]["id"], json!("TASK-930002"), "out-of-scope release does not cool down: {next_b}");
}
