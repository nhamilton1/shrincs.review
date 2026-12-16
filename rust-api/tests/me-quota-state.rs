//! Issue #50715: GET /api/v1/me exposes sourcing quotas and self-pick headroom.
mod common;
use common::Env;
use rusqlite::params;
use serde_json::json;
use shrincs_api::{
    checker::replenish::replenish_policy,
    context::Ctx,
    db::Db,
    ops::me,
    util::{DAY, HOUR, iso},
};

fn insert_task(ctx: &Ctx, id: &str, subject: &str, at: &str) {
    ctx.db.run(
        "INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, subject_round, available_at, imported_at)
         VALUES (?, 'lead-research', ?, 'test', 'general', 'T1', 1, 'fixed', 'open', 1, ?, 1, ?, ?)",
        params![id, subject, subject, at, at],
    ).unwrap();
}

fn insert_lease(ctx: &Ctx, id: &str, task: &str, holder: i64, issued: &str, state: &str, picked: i64, expires: &str) {
    ctx.db.run(
        "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, picked, last_checkpoint_at)
         VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, ?, ?)",
        params![id, task, holder, issued, issued, expires, expires, state, picked, issued],
    ).unwrap();
}

fn insert_person(ctx: &Ctx, id: i64, login: &str, at: &str) {
    ctx.db.run(
        "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{\"accepted_outputs\":5}', '{}', ?)",
        params![id, login, at],
    ).unwrap();
}

// Function name kept for the wave-two review's Cargo selector; credit-cap accounting is intentionally not exposed.
#[test]
fn me_reports_actual_daily_usage_sourcing_quotas_and_self_pick_headroom() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let id = 7_101_001;
    let now = ctx.now();
    let now_iso = iso(now);
    let yesterday = iso(now - DAY);
    let expires = iso(now + HOUR);
    insert_person(&ctx, id, "quota-reader", &now_iso);

    for (task, subject) in [
        ("TASK-971001", "SPC-quota#sourcing"),
        ("TASK-971002", "SPC-quota-2#sourcing"),
        ("TASK-971003", "SPC-quota-3#sourcing"),
        ("TASK-971004", "SPC-quota-4#sourcing"),
    ] {
        insert_task(&ctx, task, subject, &now_iso);
    }

    // Two sourcing leases issued today (one active, one fulfilled), plus one active lease issued yesterday.
    insert_lease(&ctx, "LSE-q1", "TASK-971001", id, &now_iso, "active", 0, &expires);
    insert_lease(&ctx, "LSE-q2", "TASK-971002", id, &now_iso, "fulfilled", 0, &expires);
    insert_lease(&ctx, "LSE-q3", "TASK-971003", id, &yesterday, "active", 0, &expires);

    // Two active self-picked leases and an active dispatcher lease; one pending reservation on a sourcing task (which
    // counts only toward picked headroom) plus an expired reservation.
    insert_lease(&ctx, "LSE-p1", "TASK-000001", id, &now_iso, "active", 1, &expires);
    insert_lease(&ctx, "LSE-p2", "TASK-000002", id, &now_iso, "active", 1, &expires);
    insert_lease(&ctx, "LSE-p3", "TASK-000003", id, &now_iso, "active", 0, &expires);
    let res_expires = iso(now + 180_000);
    ctx.db.run(
        "INSERT INTO lease_reservations (id, task, holder, state, created_at, expires_at) VALUES ('RES-q1', 'TASK-971004', ?, 'pending', ?, ?)",
        params![id, now_iso, res_expires],
    ).unwrap();
    ctx.db.run(
        "INSERT INTO lease_reservations (id, task, holder, state, created_at, expires_at, ended_at) VALUES ('RES-q2', 'TASK-000005', ?, 'expired', ?, ?, ?)",
        params![id, now_iso, res_expires, now_iso],
    ).unwrap();

    let body = me(&ctx, id, "test").unwrap();
    let q = &body["quota_state"];
    assert_eq!(q.as_object().unwrap().len(), 2);
    let policy = replenish_policy(&ctx.policy);
    let resets_at = "2026-12-16T00:00:00.000Z";
    assert_eq!(q["sourcing_tasks"], json!({
        "used": 2, "cap": policy.per_person_tasks_per_day as i64,
        "concurrent_active": 2, "concurrent_cap": policy.per_person_concurrent as i64, "resets_at": resets_at,
    }));
    let picked = &q["picked_leases"];
    assert_eq!(picked["active"], json!(2));
    assert_eq!(picked["pending"], json!(1));
    let max = picked["max"].as_i64().unwrap();
    assert!(max >= 3, "{max}");
    assert_eq!(body["limits"]["max_picked_leases"], json!(max));
    assert_eq!(picked["remaining"], json!(max - 3));

    // Another caller's /me shows none of this usage.
    let other_id = 7_101_002;
    insert_person(&ctx, other_id, "other-reader", &now_iso);
    let other = me(&ctx, other_id, "test").unwrap();
    let oq = &other["quota_state"];
    assert_eq!(oq.as_object().unwrap().len(), 2);
    assert_eq!(oq["sourcing_tasks"]["used"], json!(0));
    assert_eq!(oq["sourcing_tasks"]["concurrent_active"], json!(0));
    assert_eq!(oq["picked_leases"]["active"], json!(0));
    assert_eq!(oq["picked_leases"]["pending"], json!(0));
    assert_eq!(oq["picked_leases"]["remaining"], oq["picked_leases"]["max"]);
}
