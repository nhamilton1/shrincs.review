//! Issue #42882: the same-task pick cooldown applies to self-picked leases only, not to
//! dispatcher-assigned leases from POST /leases/next. Mirrors api/test/same-task-pick-cooldown.test.ts.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    issue_map::{CallerFilterInput, check_task_claimability},
    leases::{claim_task, next_task, release, settle_lease},
    util::{Category, Error, Object, iso},
};
use std::sync::atomic::Ordering;

const PROFILE: &str = r#"{"tracks":["cryptography","engineering"],"tools":["python"]}"#;

fn person(ctx: &Ctx, id: i64, login: &str) {
    let at = iso(ctx.now());
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![id, login, PROFILE, at],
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

fn claim_body(task: &str) -> Object {
    object(json!({ "task": task, "agent": agent() }))
}

fn next_body() -> Object {
    object(json!({ "agent": agent() }))
}

fn lease_of(packet: &Value) -> String {
    packet["lease"]["id"].as_str().unwrap().to_owned()
}

fn task_of(packet: &Value) -> String {
    packet["task"]["id"].as_str().unwrap().to_owned()
}

fn picked(ctx: &Ctx, lease: &str) -> i64 {
    ctx.db.get("SELECT picked FROM leases WHERE id = ?", [lease]).unwrap().unwrap()
}

fn release_other(ctx: &Ctx, id: i64, lease: &str) {
    release(ctx, id, lease, &object(json!({ "reason": "other" })), "release-other").unwrap();
}

fn expire(ctx: &Ctx, env: &Env, lease: &str) {
    let now = ctx.now();
    ctx.db
        .run("UPDATE leases SET expires_at = ? WHERE id = ?", rusqlite::params![iso(now + 1_000), lease])
        .unwrap();
    let at = now + 2_000;
    env.clock.store(at, Ordering::SeqCst);
    settle_lease(ctx, lease, at, Some("expire-in-test")).unwrap();
    let state: String = ctx.db.get("SELECT state FROM leases WHERE id = ?", [lease]).unwrap().unwrap();
    assert_eq!(state, "expired");
}

fn reasons(ctx: &Ctx, id: i64, task: &str) -> Vec<String> {
    let input = CallerFilterInput { person: Some(id), ..Default::default() };
    let view = check_task_claimability(ctx, task, &input, None).unwrap().expect("task exists");
    view["reasons"].as_array().unwrap().iter().filter_map(|r| r.as_str().map(str::to_owned)).collect()
}

fn assert_cooldown(err: Error) {
    match err {
        Error::Api(e) => {
            assert_eq!(e.category, Category::LimitReached);
            assert!(e.reason.as_deref().is_some_and(|r| r.contains("same-task-pick-cooldown")), "{:?}", e.reason);
        }
        other => panic!("expected same-task-pick-cooldown, got {other:?}"),
    }
}

#[test]
fn picked_lease_release_blocks_repick() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let id = 7_100_001;
    person(&ctx, id, "picked-released");
    let packet = claim_task(&ctx, id, &claim_body("TASK-000002"), "claim").unwrap();
    let lease = lease_of(&packet);
    assert_eq!(picked(&ctx, &lease), 1);
    release_other(&ctx, id, &lease);

    assert!(reasons(&ctx, id, "TASK-000002").iter().any(|r| r == "same-task-pick-cooldown"));
    assert_cooldown(claim_task(&ctx, id, &claim_body("TASK-000002"), "reclaim").unwrap_err());
}

#[test]
fn picked_lease_expiry_blocks_repick() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let id = 7_100_002;
    person(&ctx, id, "picked-expired");
    let packet = claim_task(&ctx, id, &claim_body("TASK-000001"), "claim").unwrap();
    let lease = lease_of(&packet);
    assert_eq!(picked(&ctx, &lease), 1);
    expire(&ctx, &env, &lease);

    assert!(reasons(&ctx, id, "TASK-000001").iter().any(|r| r == "same-task-pick-cooldown"));
    assert_cooldown(claim_task(&ctx, id, &claim_body("TASK-000001"), "reclaim").unwrap_err());
}

#[test]
fn dispatcher_lease_release_allows_repick() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    // Review kinds are assigned-only and cannot be claimed back by name, so let dispatch pick a lead task.
    ctx.db.run("DELETE FROM tasks WHERE kind IN ('finding-review', 'object-review', 'statement-check')", []).unwrap();
    let id = 7_100_003;
    person(&ctx, id, "assigned-released");
    let packet = next_task(&ctx, id, &next_body(), "next").unwrap();
    let (task, lease) = (task_of(&packet), lease_of(&packet));
    assert_eq!(picked(&ctx, &lease), 0);
    release_other(&ctx, id, &lease);

    let rs = reasons(&ctx, id, &task);
    assert!(!rs.iter().any(|r| r == "same-task-pick-cooldown"), "{rs:?}");
    let re_picked = claim_task(&ctx, id, &claim_body(&task), "reclaim").unwrap();
    assert_eq!(picked(&ctx, &lease_of(&re_picked)), 1);
}

#[test]
fn dispatcher_lease_expiry_allows_repick() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db.run("DELETE FROM tasks WHERE kind IN ('finding-review', 'object-review', 'statement-check')", []).unwrap();
    let id = 7_100_004;
    person(&ctx, id, "assigned-expired");
    let packet = next_task(&ctx, id, &next_body(), "next").unwrap();
    let (task, lease) = (task_of(&packet), lease_of(&packet));
    assert_eq!(picked(&ctx, &lease), 0);
    expire(&ctx, &env, &lease);

    let rs = reasons(&ctx, id, &task);
    assert!(!rs.iter().any(|r| r == "same-task-pick-cooldown"), "{rs:?}");
    let re_picked = claim_task(&ctx, id, &claim_body(&task), "reclaim").unwrap();
    assert_eq!(picked(&ctx, &lease_of(&re_picked)), 1);
}
