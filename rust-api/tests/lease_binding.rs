//! #51201: record front-matter `lease` binding and branch lease normalization, mirroring checker/test/lease-copy.test.ts.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    checker::pr::{BranchInfo, check_record_task_binding, parse_branch},
    db::Db,
    js,
    mcp::tools::{ToolCaller, call_tool},
};

const FND: &str = "findings/FND-000401/finding.md";
const COV: &str = "findings/coverage/COV-000012.md";
const GRV: &str = "graveyard/GRV-000401.md";
const DOS: &str = "web/dossiers/DOS-IMN-000001.md";

fn rules(branch: &BranchInfo, path: &str, data: &Value) -> Vec<String> {
    check_record_task_binding(branch, path, data).into_iter().map(|i| i.rule).collect()
}

fn record(task: &str, lease: Option<Value>) -> Value {
    let mut data = json!({ "id": "GRV-000401", "task": task });
    if let Some(lease) = lease {
        data["lease"] = lease;
    }
    data
}

#[test]
fn parse_branch_keeps_and_normalizes_the_lease() {
    let finding = parse_branch("t/TASK-000005/12/FND-000401").expect("finding branch");
    assert_eq!(finding.kind, "finding");
    assert_eq!(finding.task.as_deref(), Some("TASK-000005"));
    assert_eq!(finding.lease.as_deref(), Some("LSE-000012"));

    let spelled = parse_branch("t/TASK-000005/LSE-000012").expect("LSE-spelled branch");
    assert_eq!(spelled.kind, "deliverable");
    assert_eq!(spelled.task.as_deref(), Some("TASK-000005"));
    assert_eq!(spelled.lease.as_deref(), Some("LSE-000012"));

    let unsolicited = parse_branch("t/unsolicited-finding/7/FND-000401").expect("unsolicited branch");
    assert_eq!(unsolicited.task.as_deref(), Some("unsolicited-finding"));
    assert_eq!(unsolicited.lease.as_deref(), Some("LSE-000007"));

    let long = parse_branch("t/TASK-000005/1234567").expect("long lease branch");
    assert_eq!(long.lease.as_deref(), Some("LSE-1234567"));

    let lease_free = parse_branch("m/fix").expect("maintainer branch");
    assert_eq!(lease_free.task, None);
    assert_eq!(lease_free.lease, None);
}

#[test]
fn record_lease_binding_covers_record_types_and_branch_spellings() {
    let deliverable = parse_branch("t/TASK-000005/12").expect("deliverable branch");
    for path in [FND, COV, GRV, DOS] {
        assert!(rules(&deliverable, path, &record("TASK-000005", Some(json!("LSE-000012")))).is_empty(), "{path}");
        assert_eq!(
            rules(&deliverable, path, &record("TASK-000005", Some(json!("LSE-000013")))),
            vec!["record.lease-mismatch"],
            "{path}"
        );
    }

    let spelled = parse_branch("t/TASK-000005/LSE-000012").expect("LSE-spelled branch");
    assert!(rules(&spelled, FND, &record("TASK-000005", Some(json!("LSE-000012")))).is_empty());
    assert_eq!(
        rules(&spelled, FND, &record("TASK-000005", Some(json!("LSE-000013")))),
        vec!["record.lease-mismatch"]
    );
}

#[test]
fn record_lease_binding_keeps_documented_exceptions_and_task_only_inputs() {
    let branch = parse_branch("t/TASK-000005/12").expect("deliverable branch");

    // Graveyard and dossier `lease` fields are optional in the schema; omitting them is not a lease mismatch.
    assert!(rules(&branch, GRV, &record("TASK-000005", None)).is_empty());
    assert!(rules(&branch, DOS, &record("TASK-000005", None)).is_empty());
    assert!(rules(&branch, GRV, &record("TASK-000005", Some(json!("")))).is_empty());

    // Task-only draft context has no branch lease to bind against.
    let task_only = BranchInfo { kind: "finding", task: Some("TASK-000005".into()), lease: None };
    assert!(rules(&task_only, FND, &record("TASK-000005", Some(json!("LSE-000001")))).is_empty());

    // Lease-free branches have no branch lease to bind against.
    let lease_free = parse_branch("m/fix").expect("maintainer branch");
    assert!(rules(&lease_free, FND, &json!({ "id": "FND-000401", "lease": "LSE-000001" })).is_empty());

    // Task and lease mismatches are both reported, task first.
    assert_eq!(
        rules(&branch, FND, &record("TASK-000777", Some(json!("LSE-000013")))),
        vec!["record.task-mismatch", "record.lease-mismatch"]
    );
}

fn graveyard_draft(lease_line: &str) -> String {
    format!(
        r#"---
id: GRV-030748
type: graveyard
title: Null result for branch lease parity
summary: Checked the boundary and confirmed the invariant holds.
authors: [9001]
agent: {{ tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: "0.3.9", guardrail_encountered: false }}
created: "2026-12-15"
updated: "2026-12-15"
baseline: R0
license: MIT
{lease_line}kind: null-result
subject: SPC-example
reason_code: claim-survived
what_was_tried: Tested the boundary inputs against the specification rule.
where_it_broke: All tested inputs satisfied the invariant.
task: TASK-000123
links:
  - type: about
    target: SPC-example
---
Checked the invariant; it holds.
"#
    )
}

#[test]
fn validate_draft_binds_new_findings_but_not_amendments() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let content = include_str!("fixtures/repo/findings/FND-000001/finding.md")
        .replace("task: TASK-000001", "task: TASK-000002")
        .replace("lease: LSE-000001", "lease: LSE-000099");
    for (id, added) in [("FND-000001", false), ("FND-099903", true)] {
        let args = json!({
            "path": format!("findings/{id}/finding.md"),
            "branch": format!("t/TASK-000001/1/{id}"),
            "content": content.replace("FND-000001", id),
        });
        let out = call_tool(&ctx, "validate_draft", Some(&args), &ToolCaller::default()).unwrap();
        let parsed = js::parse(&out).unwrap();
        for rule in ["record.task-mismatch", "record.lease-mismatch"] {
            assert_eq!(parsed["issues"].as_array().unwrap().iter().any(|i| i["rule"] == rule), added, "{id}: {rule}: {out}");
        }
    }
}

#[test]
fn validate_draft_binds_the_record_lease_to_a_supplied_branch() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let validate = |content: &str, extra: Value| -> Value {
        let mut args = json!({ "path": "graveyard/GRV-030748.md", "content": content });
        for (k, v) in extra.as_object().unwrap() {
            args[k.as_str()] = v.clone();
        }
        let out = call_tool(&ctx, "validate_draft", Some(&args), &caller).unwrap();
        js::parse(&out).unwrap()
    };
    let has_rule = |res: &Value, rule: &str| {
        res["issues"].as_array().unwrap().iter().any(|i| i["level"] == "error" && i["rule"] == rule)
    };

    let mismatched = validate(&graveyard_draft("lease: LSE-000999\n"), json!({ "branch": "t/TASK-000123/12" }));
    assert_eq!(mismatched["ok"], false, "{mismatched}");
    assert!(has_rule(&mismatched, "record.lease-mismatch"), "{mismatched}");

    let matched = validate(&graveyard_draft("lease: LSE-000012\n"), json!({ "branch": "t/TASK-000123/12" }));
    assert!(!has_rule(&matched, "record.lease-mismatch"), "{matched}");

    let spelled = validate(&graveyard_draft("lease: LSE-000012\n"), json!({ "branch": "t/TASK-000123/LSE-000012" }));
    assert!(!has_rule(&spelled, "record.lease-mismatch"), "{spelled}");

    let omitted = validate(&graveyard_draft(""), json!({ "branch": "t/TASK-000123/12" }));
    assert!(!has_rule(&omitted, "record.lease-mismatch"), "{omitted}");

    let task_only = validate(&graveyard_draft("lease: LSE-000999\n"), json!({ "task": "TASK-000123" }));
    assert!(!has_rule(&task_only, "record.lease-mismatch"), "{task_only}");
}
