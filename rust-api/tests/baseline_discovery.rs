//! #54132 (slug baseline-route): every baseline discovery description advertised by the MCP
//! listing must match the read routes and the `baseline` tool that actually exist, and
//! `lineage_tree` must document its accepted `id` argument rather than `target`.
mod common;
use common::Env;
use regex::Regex;
use serde_json::{Value, json};
use shrincs_api::{
    app,
    db::Db,
    js,
    mcp::tools::{LISTING, ToolCaller, ToolError, call_tool},
};

fn collect_strings<'a>(value: &'a Value, out: &mut Vec<&'a str>) {
    match value {
        Value::String(s) => out.push(s),
        Value::Array(items) => items.iter().for_each(|v| collect_strings(v, out)),
        Value::Object(map) => map.values().for_each(|v| collect_strings(v, out)),
        _ => {}
    }
}

#[test]
fn baseline_route_advertised_paths_exist_and_baseline_tool_serves_current() {
    // Every baseline argument description in the listing must advertise a real discovery path.
    let baseline_descriptions: Vec<&str> = LISTING["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["inputSchema"]["properties"]["baseline"]["description"].as_str())
        .collect();
    assert!(
        !baseline_descriptions.is_empty(),
        "MCP listing should describe the baseline argument somewhere"
    );
    for description in &baseline_descriptions {
        assert!(
            description.contains("baseline/CURRENT") && description.contains("MCP baseline tool"),
            "baseline description should point at baseline/CURRENT and the MCP baseline tool: {description}"
        );
        assert!(
            !description.contains("GET /api/v1/baseline"),
            "baseline description must not advertise the nonexistent GET /api/v1/baseline route: {description}"
        );
    }

    // Any GET /api/v1/... route named in the listing must be a registered readable route and
    // must not answer 404. In particular, descriptions must not point at GET /api/v1/baseline
    // when that route does not exist.
    let mut listing_strings = Vec::new();
    collect_strings(&LISTING, &mut listing_strings);
    assert!(
        !listing_strings.iter().any(|text| text.contains("GET /api/v1/baseline")),
        "MCP listing must not advertise the nonexistent GET /api/v1/baseline route"
    );
    let route_ref = Regex::new(r"\bGET (/api/v1/[A-Za-z0-9_./:-]+)").unwrap();
    let api = common::api::Api::new();
    for text in &listing_strings {
        for caps in route_ref.captures_iter(text) {
            let path = caps.get(1).unwrap().as_str();
            let route = app::routes()
                .find(|r| r.method == "GET" && r.path == path)
                .unwrap_or_else(|| {
                    panic!("MCP listing advertises GET {path} in {text:?}, but no GET route is registered")
                });
            assert!(
                matches!(route.kind, app::Kind::Cached(_) | app::Kind::Plain(_)),
                "MCP listing advertises GET {path} as a read route, but it is not a plain/cached read"
            );
            let (status, body) = api.get(&common::api::Who::Nobody, path);
            assert_ne!(
                status, 404,
                "MCP listing advertises GET {path}, but it returned 404: {body}"
            );
        }
    }

    // The advertised baseline tool must actually serve the active baseline and accept its
    // documented arguments.
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let current = env
        .app
        .content
        .read()
        .repo
        .as_ref()
        .unwrap()
        .baseline_current
        .clone();
    let parse = |args: Option<&Value>| -> Value {
        let raw = call_tool(&ctx, "baseline", args, &caller).unwrap();
        js::parse(&raw).unwrap()
    };

    let default_view = parse(None);
    assert_eq!(default_view["current"], current.as_str());
    assert_eq!(default_view["baseline"], current.as_str());
    assert!(
        default_view["baselines"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["id"] == current.as_str() && b["current"] == true),
        "baseline tool should mark {current} as the active baseline: {default_view}"
    );

    let selected = parse(Some(&json!({
        "baseline": current.clone(),
        "lane": "spec",
        "include_paths": true
    })));
    assert_eq!(selected["baseline"], current.as_str());
    let pins = selected["pins"].as_array().unwrap();
    let pin_id = format!("PIN-{current}-bip");
    let pin = pins
        .iter()
        .find(|p| p["id"] == pin_id.as_str())
        .unwrap_or_else(|| panic!("baseline tool should return {pin_id}: {selected}"));
    assert!(
        pin.get("paths").is_some(),
        "baseline tool should include paths when include_paths is true: {selected}"
    );
}

#[test]
fn baseline_route_lineage_tree_documents_id_not_target() {
    let tool = LISTING["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "lineage_tree")
        .unwrap();
    let schema = &tool["inputSchema"];
    let properties = schema["properties"].as_object().unwrap();
    assert!(
        properties.contains_key("id"),
        "lineage_tree schema should document the id argument: {schema}"
    );
    assert!(
        !properties.contains_key("target"),
        "lineage_tree does not accept target; its schema must not advertise it: {schema}"
    );
    assert_eq!(
        schema["required"],
        json!(["id"]),
        "lineage_tree should require id"
    );

    let mut docs = vec![tool["description"].as_str().unwrap_or("")];
    for property in properties.values() {
        if let Some(description) = property["description"].as_str() {
            docs.push(description);
        }
    }
    let docs = docs.join("\n");
    let target_word = Regex::new(r"(?i)\btarget\b").unwrap();
    assert!(
        !target_word.is_match(&docs),
        "lineage_tree documentation should name id, not target: {docs}"
    );
    assert!(
        docs.contains("same subject ID as id"),
        "lineage_tree review_subject documentation should refer only to id: {docs}"
    );

    // The tool boundary agrees with the schema: target is rejected, id is accepted.
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let rejected = call_tool(
        &ctx,
        "lineage_tree",
        Some(&json!({ "target": "TASK-000001" })),
        &caller,
    )
    .unwrap_err();
    assert!(
        matches!(rejected, ToolError::InvalidParams(ref message) if message == "target: unknown argument"),
        "{rejected:?}"
    );
    let raw = call_tool(
        &ctx,
        "lineage_tree",
        Some(&json!({ "id": "TASK-000001" })),
        &caller,
    )
    .unwrap();
    let tree: Value = js::parse(&raw).unwrap();
    assert_eq!(tree["id"], "TASK-000001");
}
