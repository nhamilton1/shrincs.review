//! #41061: anonymous MCP work budget per address, exact identifier search ranking, and task siblings in lineage_tree.
mod common;
use common::{
    Env,
    api::{Api, Who},
};
use serde_json::{Value, json};
use shrincs_api::{
    app::addr_key_of,
    checker::{loader::load_repo, model::RecordFile},
    db::Db,
    js,
    mcp::tools::{ToolCaller, call_tool},
};
use std::sync::Arc;

fn mcp_call(api: &Api, address: &str, bearer: Option<&str>, name: &str, arguments: Value) -> (u16, Value) {
    let body = js::stringify(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": arguments } }));
    let auth = bearer.map(|t| format!("Bearer {t}"));
    let mut headers = vec![
        ("x-forwarded-for", address),
        ("content-type", "application/json"),
        ("accept", "application/json, text/event-stream"),
        ("mcp-protocol-version", "2025-06-18"),
    ];
    if let Some(auth) = &auth {
        headers.push(("authorization", auth.as_str()));
    }
    let reply = api.send("POST", "/api/v1/mcp", &headers, &body);
    (reply.status, js::parse(&js::from_utf8(&reply.body)).unwrap_or_default())
}

#[test]
fn anonymous_mcp_work_budget_is_per_address_and_bearer_bypasses_it() {
    let api = Api::new();
    let (burst, share) = {
        let content = api.env.app.content.read();
        (content.policy.rate("mcp_anonymous_work_burst_ms", 10_000.0), content.policy.rate("mcp_anonymous_work_share", 0.5))
    };
    let exhausted = "203.0.113.10";
    let key = {
        let secrets = api.env.app.secrets.read();
        addr_key_of(&secrets, Some(exhausted))
    };
    // Exhaust only this address's allowance, as a burst of anonymous searches from it would.
    api.env.app.mcp_work.lock().charge(&key, 1e12, burst, share, 0.0, 4_096, 300_000.0);
    let (status, body) = mcp_call(&api, exhausted, None, "status", json!({}));
    assert_eq!(status, 429, "{body}");
    assert!(body["error"]["message"].as_str().unwrap_or("").contains("mcp-anonymous-work"), "{body}");
    assert!(body["error"]["data"]["retry_after"].as_f64().is_some_and(|s| s > 0.0), "{body}");

    // A different anonymous caller keeps its own fresh allowance.
    let (status, other) = mcp_call(&api, "203.0.113.11", None, "status", json!({}));
    assert_eq!(status, 200, "{other}");
    assert!(other["result"].is_object(), "{other}");

    // A bearer token on a read call bypasses the anonymous work budget, even at the exhausted address.
    let token = match api.sign_in(9_700_001) {
        Who::Token(token) => token,
        _ => unreachable!(),
    };
    let (status, authed) = mcp_call(&api, exhausted, Some(&token), "status", json!({}));
    assert_eq!(status, 200, "{authed}");
    assert!(authed["result"].is_object(), "{authed}");
}

#[test]
fn anonymous_mcp_work_map_is_bounded_by_policy() {
    let api = Api::new();
    {
        let mut content = api.env.app.content.write();
        let mut policy = (*content.policy).clone();
        policy.0["rates"]["mcp_anonymous_work_max_addresses"] = json!(3);
        content.policy = Arc::new(policy);
    }
    for i in 0..12 {
        let address = format!("198.51.100.{i}");
        let (status, body) = mcp_call(&api, &address, None, "status", json!({}));
        assert_eq!(status, 200, "{address}: {body}");
    }
    assert!(api.env.app.mcp_work.lock().len() <= 3, "budget map exceeded the configured cap");
}

fn node(id: &str, title: &str, summary: &str, body: &str, pins: Value) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("graph/{id}.md"),
        data: json!({
            "id": id,
            "type": "code-location",
            "title": title,
            "summary": summary,
            "authors": [1],
            "created": "2026-12-01",
            "updated": "2026-12-01",
            "baseline": "R0",
            "targets": ["SPC-a"],
            "pins": pins,
        }),
        body: body.into(),
    })
}

#[test]
fn search_boosts_exact_identifiers_above_tokenized_overlap() {
    let env = Env::new();
    let mut repo = load_repo(&common::fixture()).unwrap();
    repo.nodes.push(node(
        "COD-rchain",
        "WOTS preprocessing notes",
        "The helper r_chain_pre_coord runs before coordinate aggregation.",
        "Also calls WCP_CONSTANT_SUM and lives in src/script/interpreter.cpp with MemPoolAccept.",
        json!([{ "pin": "PIN-R0-bip", "path": "src/script/interpreter.cpp", "symbol": "MemPoolAccept" }]),
    ));
    repo.nodes.push(node(
        "COD-distractor",
        "chain pre coord sum constant wcp",
        "chain pre coord chain pre coord sum constant wcp constant sum",
        "chain pre coord chain pre coord sum constant wcp constant sum",
        json!([]),
    ));
    env.app.content.write().repo = Some(Arc::new(repo));
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let search = |query: &str| -> Value {
        let raw = call_tool(&ctx, "search", Some(&json!({ "query": query, "limit": 10 })), &caller).unwrap();
        js::parse(&raw).unwrap()
    };

    for (query, expected) in [
        ("r_chain_pre_coord", "COD-rchain"),
        ("R_CHAIN_PRE_COORD", "COD-rchain"),
        ("wcp_constant_sum", "COD-rchain"),
        ("WCP_CONSTANT_SUM", "COD-rchain"),
        ("src/script/interpreter.cpp", "COD-rchain"),
        ("MemPoolAccept", "COD-rchain"),
    ] {
        let results = search(query);
        let ids = results["results"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids.first(), Some(&expected), "query {query}: {results}");
        let scores = results["results"].as_array().unwrap().iter().map(|r| r["score"].as_i64().unwrap()).collect::<Vec<_>>();
        assert!(scores[0] > 100 && scores.windows(2).all(|w| w[0] >= w[1]), "query {query}: {results}");
        if let Some(index) = ids.iter().position(|id| *id == "COD-distractor") {
            assert!(scores[0] > scores[index] * 5, "query {query}: exact identifier must dominate token overlap: {results}");
        }
    }

    // Exact record IDs keep their top score.
    let by_id = search("FND-000001");
    assert_eq!(by_id["results"][0]["id"], "FND-000001");
    assert_eq!(by_id["results"][0]["score"], 1000);
}

fn task_record(template: &RecordFile, id: &str, targets: &[&str], links: Value) -> Arc<RecordFile> {
    let mut data = template.data.clone();
    data["id"] = json!(id);
    data["title"] = json!(format!("Task {id}"));
    data["targets"] = json!(targets);
    data["links"] = links;
    Arc::new(RecordFile { path: format!("tasks/{id}.md"), data, body: template.body.clone() })
}

#[test]
fn lineage_tree_lists_bounded_same_anchor_siblings_for_tasks_without_ticket_edges() {
    let env = Env::new();
    let mut repo = load_repo(&common::fixture()).unwrap();
    let template = (*repo.tasks[0]).clone();
    let root = "TASK-042059";
    repo.tasks.push(task_record(&template, root, &["COD-libshrincs-a", "SPC-x"], json!([{ "type": "about", "target": "COD-libshrincs-a" }])));
    repo.tasks.push(task_record(&template, "TASK-042060", &["COD-libshrincs-a", "SPC-x"], json!([])));
    for i in 1..=12 {
        repo.tasks.push(task_record(&template, &format!("TASK-{:06}", 42_060 + i), &["COD-libshrincs-a"], json!([])));
    }
    repo.tasks.push(task_record(&template, "TASK-042099", &["SPC-other"], json!([])));
    env.app.content.write().repo = Some(Arc::new(repo));
    let ctx = env.app.ctx(Db::hold(&env.db));
    let raw = call_tool(&ctx, "lineage_tree", Some(&json!({ "id": root, "depth": 3 })), &ToolCaller::default()).unwrap();
    let tree: Value = js::parse(&raw).unwrap();
    assert_eq!(tree["ancestors"], json!([]), "{tree}");
    assert_eq!(tree["descendants"], json!([]), "{tree}");
    let siblings = tree["siblings"].as_array().unwrap_or_else(|| panic!("no siblings: {tree}"));
    assert_eq!(siblings.len(), 10);
    assert_eq!(siblings[0]["id"], "TASK-042060");
    assert!(siblings.iter().all(|s| s["relation"] == "sibling-task"));
    assert!(!siblings.iter().any(|s| s["id"] == root || s["id"] == "TASK-042099"));
    let ids = siblings.iter().map(|s| s["id"].as_str().unwrap()).collect::<Vec<_>>();
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    assert_eq!(ids[1..], sorted[1..]);
}
