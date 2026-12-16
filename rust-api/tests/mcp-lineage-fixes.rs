//! MCP fixes for bounded lineage trees (#53352, #44547) and validate_draft text alias (#52434, #50317).
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    checker::{loader::load_repo, model::RecordFile},
    db::Db,
    js,
    mcp::tools::{LISTING, MAX_RESULT_BYTES, ToolCaller, ToolError, call_tool},
};
use std::sync::Arc;

fn task_record(template: &RecordFile, id: &str, title: &str, parent: Option<&str>) -> Arc<RecordFile> {
    let mut data = template.data.clone();
    data["id"] = json!(id);
    data["title"] = json!(title);
    match parent {
        Some(parent) => data["parent"] = json!(parent),
        None => {
            if let Some(object) = data.as_object_mut() {
                object.shift_remove("parent");
            }
        }
    }
    Arc::new(RecordFile { path: format!("tasks/{id}.md"), data, body: template.body.clone() })
}

#[test]
fn lineage_tree_stays_under_the_cap_with_truncation_metadata() {
    let env = Env::new();
    let root_dir = common::fixture();
    let mut repo = load_repo(&root_dir).unwrap();
    let template = (*repo.tasks[0]).clone();
    let title = format!("Lineage node {}", "x".repeat(320));
    let root = "TASK-900000";
    repo.tasks.push(task_record(&template, root, &format!("{title} {root}"), None));
    for i in 0..30 {
        let child = format!("TASK-9001{i:02}");
        repo.tasks.push(task_record(&template, &child, &format!("{title} {child}"), Some(root)));
        for j in 0..30 {
            let leaf = format!("TASK-{}", 910000 + i * 30 + j);
            repo.tasks.push(task_record(&template, &leaf, &format!("{title} {leaf}"), Some(&child)));
        }
    }
    env.app.content.write().repo = Some(Arc::new(repo));
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();

    let raw = call_tool(&ctx, "lineage_tree", Some(&json!({ "id": root, "depth": 3 })), &caller).unwrap();
    assert!(js::byte_len(&raw) <= MAX_RESULT_BYTES);
    let tree: Value = js::parse(&raw).unwrap();
    assert_eq!(tree["id"], root);
    assert_eq!(tree["truncated"], true);
    assert_eq!(tree["requested_depth"], 3);
    let effective = tree["effective_depth"].as_i64().unwrap();
    assert!(effective < 3 && effective >= 1);
    assert_eq!(tree["max_bytes"], MAX_RESULT_BYTES);
    let (total, returned) = (tree["total_nodes"].as_u64().unwrap(), tree["returned_nodes"].as_u64().unwrap());
    assert!(returned > 1 && total > returned);
    assert_eq!(tree["omitted_nodes"].as_u64().unwrap(), total - returned);
    assert!(!tree["ancestors"].as_array().unwrap().is_empty() || !tree["descendants"].as_array().unwrap().is_empty());

    let shallow: Value = js::parse(&call_tool(&ctx, "lineage_tree", Some(&json!({ "id": root, "depth": 1 })), &caller).unwrap()).unwrap();
    assert!(shallow.get("truncated").is_none());
}

#[test]
fn validate_draft_accepts_text_only_as_an_alias() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let draft = "---\nid: LEAD-000123\ntype: lead\ntitle: x\n---\nbody";
    let by_content = call_tool(&ctx, "validate_draft", Some(&json!({ "path": "leads/LEAD-000123.md", "content": draft })), &caller).unwrap();
    let by_text = call_tool(&ctx, "validate_draft", Some(&json!({ "path": "leads/LEAD-000123.md", "text": draft })), &caller).unwrap();
    assert_eq!(by_text, by_content);
    let both = call_tool(&ctx, "validate_draft", Some(&json!({ "path": "leads/LEAD-000123.md", "content": draft, "text": draft })), &caller).unwrap_err();
    assert!(matches!(both, ToolError::InvalidParams(ref m) if m.contains("not both")), "{both:?}");
    let none = call_tool(&ctx, "validate_draft", Some(&json!({ "path": "leads/LEAD-000123.md" })), &caller).unwrap_err();
    assert!(matches!(none, ToolError::InvalidParams(ref m) if m.contains("content") && m.contains("text")), "{none:?}");
    let schema = LISTING["tools"].as_array().unwrap().iter().find(|t| t["name"] == "validate_draft").unwrap();
    assert_eq!(schema["inputSchema"]["properties"]["text"]["type"], "string");
    assert_eq!(schema["inputSchema"]["required"], json!(["path"]));
}
