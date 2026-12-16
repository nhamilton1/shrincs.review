//! Opt-in recovery of an active lease's work packet for its authenticated holder
//! (issues #51930, #51776, #51501, #40184, #52198). Mirrors api/test/lease-packet-recovery.test.ts.
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use shrincs_api::{
    auth::{SessionOptions, create_session},
    db::Db,
    http_boundary::RawRequest,
    js,
};

fn get(env: &Env, id: &str, query: &str, token: Option<&str>) -> (u16, Value, Vec<(String, String)>) {
    let raw = RawRequest {
        method: "GET".into(),
        path: format!("/api/v1/leases/{id}"),
        query: query.into(),
        headers: token.map(|t| vec![("authorization".into(), format!("Bearer {t}"))]).unwrap_or_default(),
        body: vec![],
    };
    let matched = env.app.route("GET", &raw.path);
    let reply = env.app.run(matched, raw, Db::hold(&env.db));
    let value = js::parse(&String::from_utf8_lossy(&reply.body)).unwrap_or(Value::Null);
    (reply.status, value, reply.headers)
}

#[test]
fn recovers_the_active_unexpired_packet_only_for_the_authenticated_holder() {
    let env = Env::new();
    let (owner, other) = {
        let ctx = env.app.ctx(Db::hold(&env.db));
        for (id, login) in [(42, "holder"), (43, "other")] {
            ctx.db.run(
                "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', '{}', ?)",
                rusqlite::params![id, login, js::iso(NOW)],
            ).unwrap();
        }
        let at = js::iso(NOW);
        ctx.db.run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-000001', 'TASK-000001', 1, 42, 'area-review', '{}', ?1, ?1, ?2, ?3, 'active', ?1)",
            rusqlite::params![at, js::iso(NOW + 3_600_000), js::iso(NOW + 86_400_000)],
        ).unwrap();
        let owner = create_session(&ctx, 42, "contributor", "device", SessionOptions::default()).unwrap().access_token;
        let other = create_session(&ctx, 43, "contributor", "device", SessionOptions::default()).unwrap().access_token;
        (owner, other)
    };

    // Public detail stays unchanged and needs no credentials.
    let (status, detail, headers) = get(&env, "LSE-000001", "", None);
    assert_eq!(status, 200);
    assert_eq!(detail["id"], "LSE-000001");
    assert_eq!(detail["task"], "TASK-000001");
    for field in ["lease", "boundary", "heartbeat", "knowledge_context", "subject", "notes"] {
        assert!(detail.get(field).is_none(), "public detail carried packet field {field}: {detail}");
    }
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "no-store"));

    // The opt-in read without a session is 401; another account gets the same 404 as an absent lease.
    let (status, body, headers) = get(&env, "LSE-000001", "include_packet=1", None);
    assert_eq!((status, body), (401, json!({ "error": "unauthenticated" })));
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "no-store"));
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&other));
    assert_eq!((status, body), (404, json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=0", Some(&owner));
    assert_eq!((status, &body["id"], body.get("knowledge_context")), (200, &json!("LSE-000001"), None));

    // The holder gets the same work-packet shape as POST /leases/next, without any database writes.
    let counts = || env.rows("SELECT (SELECT COUNT(*) FROM leases) AS leases, (SELECT COUNT(*) FROM notes) AS notes, (SELECT COUNT(*) FROM audit) AS audit, (SELECT COUNT(*) FROM idempotency) AS idempotency");
    let before = counts();
    let (status, packet, headers) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!(status, 200, "{packet}");
    assert_eq!(packet["lease"]["id"], "LSE-000001");
    assert_eq!(packet["lease"]["task"], "TASK-000001");
    assert_eq!(packet["task"]["id"], "TASK-000001");
    assert_eq!(packet["task"]["kind"], "area-review");
    assert!(packet["boundary"].is_string() && packet["knowledge_context"].is_object() && packet["heartbeat"].is_object(), "{packet}");
    assert!(packet.get("notes").is_some() && packet.get("reserved_ids").is_some());
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "no-store"));
    assert_eq!(counts(), before);

    // An unswept active lease past expiry cannot be recovered, and the read does not settle or sweep it.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run(
            "UPDATE leases SET expires_at = ?1, hard_deadline = ?2 WHERE id = 'LSE-000001'",
            rusqlite::params![js::iso(NOW + 1_000), js::iso(NOW + 86_400_000)],
        ).unwrap();
    }
    env.clock.store(NOW + 1_000, Ordering::SeqCst);
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!((status, body), (404, json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    assert_eq!(env.rows("SELECT state FROM leases WHERE id = 'LSE-000001'"), vec![json!({ "state": "active" })]);

    // An unswept active lease past its hard deadline gets the same read-only 404.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run(
            "UPDATE leases SET expires_at = ?1, hard_deadline = ?2 WHERE id = 'LSE-000001'",
            rusqlite::params![js::iso(NOW + 86_400_000), js::iso(NOW + 2_000)],
        ).unwrap();
    }
    env.clock.store(NOW + 2_000, Ordering::SeqCst);
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!((status, body), (404, json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    assert_eq!(env.rows("SELECT state FROM leases WHERE id = 'LSE-000001'"), vec![json!({ "state": "active" })]);

    // Before both deadlines the holder still recovers the packet.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run(
            "UPDATE leases SET expires_at = ?1, hard_deadline = ?2 WHERE id = 'LSE-000001'",
            rusqlite::params![js::iso(NOW + 3_600_000), js::iso(NOW + 86_400_000)],
        ).unwrap();
    }
    env.clock.store(NOW + 2_000, Ordering::SeqCst);
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!((status, body["lease"]["id"].clone()), (200, json!("LSE-000001")));

    // After release the holder can no longer recover the packet.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run("UPDATE leases SET state = 'released', ended_at = ? WHERE id = 'LSE-000001'", rusqlite::params![js::iso(NOW)]).unwrap();
    }
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!((status, body), (404, json!({ "error": "invalid-input", "reason": "not-found: lease" })));
}
