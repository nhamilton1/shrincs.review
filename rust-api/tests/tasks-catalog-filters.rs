//! Task catalog filters, compact projection, summary counts and conditional reads (#50713).
//! Mirrors api/test/http-catalog-pagination.test.ts.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    db::Db,
    http_boundary::RawRequest,
    js,
};
use std::sync::atomic::Ordering;

fn get(env: &Env, path: &str, query: &str, headers: &[(&str, &str)]) -> (u16, Vec<(String, String)>, Vec<u8>, Value) {
    let mut h = vec![("x-forwarded-for".to_string(), "203.0.113.9".to_string())];
    for (k, v) in headers {
        h.push(((*k).to_ascii_lowercase(), (*v).to_string()));
    }
    let raw = RawRequest { method: "GET".into(), path: path.into(), query: query.into(), headers: h, body: vec![] };
    let matched = env.app.route("GET", path);
    let reply = env.app.run(matched, raw, Db::hold(&env.db));
    let value = js::parse(&String::from_utf8_lossy(&reply.body)).unwrap_or(Value::Null);
    (reply.status, reply.headers, (*reply.body).to_vec(), value)
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

#[test]
fn filters_compact_summary_and_conditional_reads() {
    let env = Env::new();
    {
        let db = Db::hold(&env.db);
        db.run("UPDATE tasks SET priority = 10, campaign = 'bdk-hashcover' WHERE id = 'TASK-000001'", []).unwrap();
        db.run("UPDATE tasks SET priority = 55, campaign = 'bdk-hashcover' WHERE id = 'TASK-000002'", []).unwrap();
        db.run("UPDATE tasks SET priority = 95, campaign = 'other' WHERE id = 'TASK-000003'", []).unwrap();
    }

    let (status, _, _, body) = get(&env, "/api/v1/tasks", "campaign=bdk-hashcover&min_priority=50&limit=1", &[]);
    assert_eq!(status, 200);
    assert_eq!(body["total"], 1);
    assert_eq!(body["next_cursor"], Value::Null);
    assert_eq!(body["tasks"][0]["id"], "TASK-000002");

    let (status, _, _, body) = get(&env, "/api/v1/tasks", "campaign=bdk-hashcover&fields=compact", &[]);
    assert_eq!(status, 200);
    let tasks = body["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 2);
    let keys: Vec<&str> = tasks[0].as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, vec!["id", "kind", "priority", "campaign", "skill_track", "slots", "active", "fulfilled", "title"]);
    assert_eq!(tasks[0]["campaign"], "bdk-hashcover");
    assert!(tasks[0].get("holders").is_none());
    assert!(tasks[0].get("tools_needed").is_none());

    for (query, reason) in [("min_priority=abc", "min_priority: finite number"), ("min_priority=Infinity", "min_priority: finite number"), ("fields=full", "fields: compact")] {
        let (status, _, _, body) = get(&env, "/api/v1/tasks", query, &[]);
        assert_eq!(status, 400, "{query}");
        assert_eq!(body, json!({ "error": "invalid-input", "reason": reason }));
    }

    let (status, _, _, body) = get(&env, "/api/v1/tasks/summary", "", &[]);
    assert_eq!(status, 200);
    let total = body["total"].as_u64().unwrap();
    assert_eq!(body["by_campaign"]["bdk-hashcover"], 2);
    assert_eq!(body["by_campaign"]["other"], 1);
    assert_eq!(body["by_campaign"]["uncampaigned"], total - 3);
    assert!(body["by_priority_bucket"]["90+"].as_u64().unwrap() >= 1);
    for field in ["by_kind", "by_campaign", "by_priority_bucket"] {
        let sum: u64 = body[field].as_object().unwrap().values().map(|v| v.as_u64().unwrap()).sum();
        assert_eq!(sum, total, "{field}");
    }

    let (status, headers, body, _) = get(&env, "/api/v1/tasks", "fields=compact", &[]);
    assert_eq!(status, 200);
    let etag = header(&headers, "etag").unwrap().to_owned();
    assert!(etag.starts_with("W/\"") && etag.ends_with('"'));
    assert_eq!(header(&headers, "cache-control"), Some("public, max-age=15"));
    let (status, headers304, body304, _) = get(&env, "/api/v1/tasks", "fields=compact&junk=1", &[("if-none-match", etag.as_str())]);
    assert_eq!(status, 304);
    assert!(body304.is_empty());
    assert_eq!(header(&headers304, "etag"), Some(etag.as_str()));
    assert_eq!(header(&headers304, "cache-control"), Some("public, max-age=15"));
    let listed = format!("\"other\", {etag}");
    let (status, _, body_listed, _) = get(&env, "/api/v1/tasks", "fields=compact", &[("if-none-match", listed.as_str())]);
    assert_eq!((status, body_listed.is_empty()), (304, true));
    let (status, headers_mismatch, body_mismatch, _) = get(&env, "/api/v1/tasks", "fields=compact", &[("if-none-match", "\"other\"")]);
    assert_eq!(status, 200);
    assert_eq!(header(&headers_mismatch, "etag"), Some(etag.as_str()));
    assert_eq!(body_mismatch, body);

    let (_, headers, _, _) = get(&env, "/api/v1/tasks/summary", "", &[]);
    let summary_etag = header(&headers, "etag").unwrap().to_owned();
    assert!(summary_etag.starts_with("W/\"") && summary_etag.ends_with('"'));
    let (status, _, body304, _) = get(&env, "/api/v1/tasks/summary", "", &[("if-none-match", summary_etag.as_str())]);
    assert_eq!((status, body304.is_empty()), (304, true));

    // A refresh with unchanged tasks keeps the semantic validator even though generated_at moves.
    env.clock.fetch_add(16_000, Ordering::SeqCst);
    let (status, headers, body304, _) = get(&env, "/api/v1/tasks", "fields=compact", &[("if-none-match", etag.as_str())]);
    assert_eq!(status, 304);
    assert!(body304.is_empty());
    assert_eq!(header(&headers, "etag"), Some(etag.as_str()));
    let (status, headers, unchanged, _) = get(&env, "/api/v1/tasks", "fields=compact", &[]);
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "etag"), Some(etag.as_str()));
    assert_ne!(unchanged, body);

    // A changed row changes the validator and downloads a fresh 200.
    Db::hold(&env.db).run("UPDATE tasks SET priority = 20, campaign = 'changed' WHERE id = 'TASK-000001'", []).unwrap();
    env.clock.fetch_add(16_000, Ordering::SeqCst);
    let (status, headers, changed, _) = get(&env, "/api/v1/tasks", "fields=compact", &[("if-none-match", etag.as_str())]);
    assert_eq!(status, 200);
    assert_ne!(header(&headers, "etag"), Some(etag.as_str()));
    assert_ne!(changed, unchanged);

    // Unrelated cached public reads do not gain an ETag.
    for path in ["/api/v1/tasks/TASK-000001", "/api/v1/status"] {
        let (status, headers, _, _) = get(&env, path, "", &[]);
        assert_eq!(status, 200, "{path}");
        assert_eq!(header(&headers, "etag"), None, "{path}");
    }
}

#[test]
fn caches_new_task_filter_parameters_separately() {
    let env = Env::new();
    let (_, headers, _, _) = get(&env, "/api/v1/tasks", "min_priority=1", &[]);
    assert_eq!(header(&headers, "cache-control"), Some("public, max-age=15"));
    env.clock.fetch_add(4_000, Ordering::SeqCst);
    let (_, headers, _, _) = get(&env, "/api/v1/tasks", "junk=1&min_priority=1", &[]);
    assert_eq!(header(&headers, "cache-control"), Some("public, max-age=11"));
    env.clock.fetch_add(2_000, Ordering::SeqCst);
    let (_, headers, _, _) = get(&env, "/api/v1/tasks", "campaign=bdk-hashcover&min_priority=1", &[]);
    assert_eq!(header(&headers, "cache-control"), Some("public, max-age=15"));
    env.clock.fetch_add(2_000, Ordering::SeqCst);
    let (_, headers, _, _) = get(&env, "/api/v1/tasks", "min_priority=1&fields=compact", &[]);
    assert_eq!(header(&headers, "cache-control"), Some("public, max-age=15"));
}
