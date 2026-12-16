//! #40580: MCP `validate_draft` accepts a citation of an indexed prior record dated later than the draft.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    checker::{frontmatter::parse_front_matter, loader::load_repo, model::RecordFile},
    db::Db,
    js,
    mcp::tools::{ToolCaller, call_tool},
};
use std::sync::Arc;

fn graveyard(links: Value) -> Value {
    json!({
        "id": "GRV-030219",
        "type": "graveyard",
        "title": "Null result citing a later-dated merged record",
        "summary": "Checked the boundary on SPC-state.",
        "authors": [9001],
        "agent": {
            "tool": "fixture-agent",
            "model": "acme/model-1",
            "autonomy": "supervised",
            "operator_reviewed": true,
            "protocol_version": "0.3.7",
            "guardrail_encountered": false,
        },
        "created": "2026-12-16",
        "updated": "2026-12-16",
        "baseline": "R0",
        "license": "MIT",
        "lease": "LSE-030219",
        "kind": "null-result",
        "subject": "SPC-state",
        "reason_code": "claim-survived",
        "what_was_tried": "Tested the boundary inputs.",
        "where_it_broke": "All tested inputs held.",
        "links": links,
    })
}

fn draft(extra_links: &str) -> String {
    format!(
        r#"---
id: GRV-032076
type: graveyard
title: Null result citing a later-dated merged record
summary: Checked the boundary on SPC-state.
authors: [9001]
agent: {{ tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: "0.3.7", guardrail_encountered: false }}
created: "2026-12-15"
updated: "2026-12-15"
baseline: R0
license: MIT
lease: LSE-032076
kind: null-result
subject: SPC-state
reason_code: claim-survived
what_was_tried: Tested the boundary inputs.
where_it_broke: All tested inputs held.
links:
  - type: about
    target: SPC-state
{extra_links}---
Invariant held at a different boundary.
"#
    )
}

fn rule_present(res: &Value, rule: &str) -> bool {
    res["issues"].as_array().unwrap().iter().any(|i| i["rule"] == rule)
}

fn prior_work_issue(res: &Value) -> bool {
    rule_present(res, "prior-work.citation-required")
}

#[test]
fn validate_draft_accepts_citing_a_later_dated_merged_record() {
    let env = Env::new();
    let root = common::fixture();
    let mut repo = load_repo(&root).unwrap();
    repo.graveyard.push(Arc::new(RecordFile {
        path: "graveyard/GRV-030219.md".into(),
        data: graveyard(json!([{ "type": "about", "target": "SPC-state" }])),
        body: "Invariant held.\n".into(),
    }));
    env.app.content.write().repo = Some(Arc::new(repo));
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let validate = |content: &str| -> Value {
        let out = call_tool(&ctx, "validate_draft", Some(&json!({ "path": "graveyard/GRV-032076.md", "content": content })), &caller).unwrap();
        js::parse(&out).unwrap()
    };

    let cited_content = draft("  - type: cites\n    target: GRV-030219\n");
    let (cited_data, _) = parse_front_matter(&cited_content, "graveyard/GRV-032076.md").expect("cited draft front matter parses");
    assert_eq!(cited_data["links"][0]["target"], "SPC-state");
    assert_eq!(cited_data["links"][1]["target"], "GRV-030219");
    let cited = validate(&cited_content);
    assert!(!rule_present(&cited, "frontmatter.malformed"), "{cited}");
    assert!(!prior_work_issue(&cited), "{cited}");

    let uncited_content = draft("");
    let (uncited_data, _) = parse_front_matter(&uncited_content, "graveyard/GRV-032076.md").expect("uncited draft front matter parses");
    assert_eq!(uncited_data["links"][0]["target"], "SPC-state");
    let uncited = validate(&uncited_content);
    assert!(!rule_present(&uncited, "frontmatter.malformed"), "{uncited}");
    assert!(prior_work_issue(&uncited), "{uncited}");

    // A non-merged record is not in the index and cannot satisfy the requirement.
    let unmerged_content = draft("  - type: cites\n    target: GRV-039999\n");
    let (unmerged_data, _) = parse_front_matter(&unmerged_content, "graveyard/GRV-032076.md").expect("unmerged control front matter parses");
    assert_eq!(unmerged_data["links"][1]["target"], "GRV-039999");
    let unmerged = validate(&unmerged_content);
    assert!(!rule_present(&unmerged, "frontmatter.malformed"), "{unmerged}");
    assert!(prior_work_issue(&unmerged), "{unmerged}");
}
