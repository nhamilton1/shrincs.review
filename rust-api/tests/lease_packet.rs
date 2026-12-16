//! Opt-in recovery of an active lease's work packet for its authenticated holder
//! (issues #51930, #51776, #51501, #40184, #52198).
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

fn get_path(env: &Env, path: &str, query: &str, token: Option<&str>) -> (u16, Value, Vec<(String, String)>) {
    let raw = RawRequest {
        method: "GET".into(),
        path: path.into(),
        query: query.into(),
        headers: token.map(|t| vec![("authorization".into(), format!("Bearer {t}"))]).unwrap_or_default(),
        body: vec![],
    };
    let matched = env.app.route("GET", &raw.path);
    let reply = env.app.run(matched, raw, Db::hold(&env.db));
    let value = js::parse(&String::from_utf8_lossy(&reply.body)).unwrap_or(Value::Null);
    (reply.status, value, reply.headers)
}

fn get(env: &Env, id: &str, query: &str, token: Option<&str>) -> (u16, Value, Vec<(String, String)>) {
    get_path(env, &format!("/api/v1/leases/{id}"), query, token)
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

#[test]
fn discovers_active_mine_lease_ids_and_recovers_packets_per_id() {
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
        for (id, task, holder, state) in [
            ("LSE-000001", "TASK-000001", 42, "active"),
            ("LSE-000002", "TASK-000002", 42, "active"),
            ("LSE-000003", "TASK-000003", 43, "active"),
            ("LSE-000004", "TASK-000004", 42, "released"),
        ] {
            ctx.db.run(
                "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
                 VALUES (?1, ?2, 1, ?3, 'area-review', '{}', ?4, ?4, ?5, ?6, ?7, ?4)",
                rusqlite::params![id, task, holder, at, js::iso(NOW + 3_600_000), js::iso(NOW + 86_400_000), state],
            ).unwrap();
        }
        let owner = create_session(&ctx, 42, "contributor", "device", SessionOptions::default()).unwrap().access_token;
        let other = create_session(&ctx, 43, "contributor", "device", SessionOptions::default()).unwrap().access_token;
        (owner, other)
    };

    // Prime the public cache; the cache holds only the public active-lease projection.
    let (status, public_before, headers) = get_path(&env, "/api/v1/leases", "", None);
    assert_eq!(status, 200);
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "public, max-age=15"), "{headers:?}");
    let public_ids = public_before["leases"].as_array().unwrap().iter().map(|l| l["id"].as_str().unwrap()).collect::<Vec<_>>();
    assert_eq!(public_ids, vec!["LSE-000001", "LSE-000002", "LSE-000003"]);
    for lease in public_before["leases"].as_array().unwrap() {
        for field in ["boundary", "knowledge_context", "lease"] {
            assert!(lease.get(field).is_none(), "public list carried packet field {field}: {lease}");
        }
    }

    // An unauthenticated mine query is 401 (not the cached public list) and private.
    let (status, body, headers) = get_path(&env, "/api/v1/leases", "mine=1", None);
    assert_eq!((status, body), (401, json!({ "error": "unauthenticated" })));
    for (name, want) in [("cache-control", "no-store"), ("x-frame-options", "DENY"), ("referrer-policy", "no-referrer"), ("x-robots-tag", "noindex, nofollow")] {
        assert!(headers.iter().any(|(k, v)| k == name && v == want), "{name}: {headers:?}");
    }

    // Another holder sees only its own active lease.
    let (status, other_body, _) = get_path(&env, "/api/v1/leases", "mine=1", Some(&other));
    assert_eq!(status, 200);
    assert_eq!(other_body["leases"], json!([{ "id": "LSE-000003" }]));

    // The public cache still serves its original response unchanged.
    let (status, public_after, headers) = get_path(&env, "/api/v1/leases", "", None);
    assert_eq!((status, &public_after), (200, &public_before));
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "public, max-age=15"), "{headers:?}");

    let counts = || env.rows("SELECT (SELECT COUNT(*) FROM leases) AS leases, (SELECT COUNT(*) FROM notes) AS notes, (SELECT COUNT(*) FROM audit) AS audit, (SELECT COUNT(*) FROM idempotency) AS idempotency");
    let before = counts();

    // Lightweight IDs only, for the holder's active unexpired leases, ordered by ID.
    let (status, meta, headers) = get_path(&env, "/api/v1/leases", "mine=1", Some(&owner));
    assert_eq!(status, 200);
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "no-store"), "{headers:?}");
    assert!(meta["generated_at"].is_string());
    assert_eq!(meta["leases"], json!([{ "id": "LSE-000001" }, { "id": "LSE-000002" }]));
    for lease in meta["leases"].as_array().unwrap() {
        let fields = lease.as_object().unwrap();
        assert_eq!(fields.len(), 1, "{lease}");
        assert!(fields.contains_key("id"), "{lease}");
    }

    // include_packet is not an aggregation switch on the listing: it still returns IDs only, never packets.
    let (status, listed, headers) = get_path(&env, "/api/v1/leases", "mine=1&include_packet=1", Some(&owner));
    assert_eq!(status, 200, "{listed}");
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "no-store"), "{headers:?}");
    assert_eq!(listed["leases"], json!([{ "id": "LSE-000001" }, { "id": "LSE-000002" }]));
    for lease in listed["leases"].as_array().unwrap() {
        for field in ["notes", "knowledge_context", "lease", "boundary"] {
            assert!(lease.get(field).is_none(), "mine listing carried {field}: {lease}");
        }
    }
    assert_eq!(counts(), before);

    // Existing per-ID recovery rebuilds the same work-packet shape as /leases/next, one lease per read.
    let (status, packet, headers) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!(status, 200, "{packet}");
    assert!(headers.iter().any(|(k, v)| k == "cache-control" && v == "no-store"), "{headers:?}");
    assert_eq!(packet["lease"]["id"], "LSE-000001");
    assert!(packet["boundary"].is_string() && packet["knowledge_context"].is_object() && packet["heartbeat"].is_object(), "{packet}");
    assert!(packet.get("reserved_ids").is_some() && packet.get("notes").is_some());
    assert_eq!(counts(), before);

    // Packets are rebuilt from current data rather than a stored response.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run(
            "INSERT INTO notes (lease, task, author, type, content, at) VALUES ('LSE-000001', 'TASK-000001', 42, 'progress', 'Recovered after lost reply.', ?)",
            rusqlite::params![js::iso(NOW)],
        ).unwrap();
    }
    let (status, rebuilt, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!(status, 200);
    assert!(rebuilt.to_string().contains("Recovered after lost reply."), "{rebuilt}");

    // Either deadline independently hides an unswept active lease without settling it.
    let set = |expires: i64, hard: i64| {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run(
            "UPDATE leases SET expires_at = ?1, hard_deadline = ?2 WHERE id = 'LSE-000001'",
            rusqlite::params![js::iso(expires), js::iso(hard)],
        ).unwrap();
    };
    let mine_ids = || {
        let (status, body, _) = get_path(&env, "/api/v1/leases", "mine=1", Some(&owner));
        assert_eq!(status, 200);
        body["leases"].as_array().unwrap().iter().map(|l| l["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
    };
    set(NOW - 1, NOW + 86_400_000);
    assert_eq!(mine_ids(), vec!["LSE-000002"]);
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!((status, body), (404, json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    assert_eq!(env.rows("SELECT state FROM leases WHERE id = 'LSE-000001'"), vec![json!({ "state": "active" })]);
    set(NOW + 86_400_000, NOW - 1);
    assert_eq!(mine_ids(), vec!["LSE-000002"]);
    let (status, body, _) = get(&env, "LSE-000001", "include_packet=1", Some(&owner));
    assert_eq!((status, body), (404, json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    assert_eq!(env.rows("SELECT state FROM leases WHERE id = 'LSE-000001'"), vec![json!({ "state": "active" })]);
    set(NOW + 86_400_000, NOW + 172_800_000);
    assert_eq!(mine_ids(), vec!["LSE-000001", "LSE-000002"]);

    // Released leases are excluded, and repeated mine values use the first value like include_grace.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run("UPDATE leases SET state = 'released', release_reason = 'other', ended_at = ? WHERE id = 'LSE-000002'", rusqlite::params![js::iso(NOW)]).unwrap();
    }
    assert_eq!(mine_ids(), vec!["LSE-000001"]);
    let (status, body, _) = get_path(&env, "/api/v1/leases", "mine=0&mine=1", None);
    assert_eq!((status, body), (200, public_before));
}
