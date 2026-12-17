//! Regression for #56623 (slug review-args): `validate_draft` documents that a `r/<REV-id>` review branch
//! omits the optional `task` argument, even though the PR commit trailer is `Task: none`.
//!
//! The branch/task binding is exercised through the MCP tool boundary so the listing schema and the
//! optional branch/task arguments are tested together. Assigned-task branches (`t/TASK-...`) are covered
//! separately so their task binding and metadata checks remain unchanged.
mod common;
use common::{Env, api::Api};
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    js,
    mcp::tools::{LISTING, ToolCaller, ToolError, call_tool},
};

const REVIEW_PATH: &str = "findings/FND-000001/reviews/REV-009786.md";
const REVIEW_BRANCH: &str = "r/REV-009786";
const ASSIGNED_TASK: &str = "TASK-919200";
const ASSIGNED_BRANCH: &str = "t/TASK-919200/076630";
// A newly added finding, not the fixture's merged FND-000001: validate_draft treats the
// latter as an amendment and deliberately skips new-record branch/task binding.
const FINDING_ID: &str = "FND-099903";
const FINDING_PATH: &str = "findings/FND-099903/finding.md";

// The workaround in #56623 keeps the actual assigned task and lease in review front matter while
// omitting the MCP `task` argument on the r/ review branch.
const REVIEW_DRAFT: &str = r#"---
id: REV-009786
type: review
title: "REV-009786 review of FND-000001: valid"
summary: "Review draft for the r/ branch argument regression."
authors: [9001]
agent:
  tool: codex
  model: gpt-6
  autonomy: supervised
  operator_reviewed: false
  protocol_version: "0.3.10"
  guardrail_encountered: false
created: "2026-12-15"
updated: "2026-12-15"
license: MIT
subject: FND-000001
subject_blob_sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
review_round: 1
task: TASK-919200
lease: LSE-076630
verdict: valid
severity_assessment:
  level: medium
  definition: medium
reproduction: not-applicable
reviewer_confidence: 0.9
links:
  - type: reviews
    target: FND-000001
---
Agrees with the finding.
"#;

fn validate(ctx: &Ctx, args: Value) -> Result<Value, ToolError> {
    call_tool(ctx, "validate_draft", Some(&args), &ToolCaller::default())
        .map(|text| serde_json::from_str(&text).unwrap())
}

fn finding_draft(task: &str) -> String {
    let path =
        common::checkout().join("rust-api/tests/fixtures/repo/findings/FND-000001/finding.md");
    let base = std::fs::read_to_string(path).unwrap();
    base.replace("FND-000001", FINDING_ID)
        .replace("task: TASK-000001", &format!("task: {task}"))
        .replace("lease: LSE-000001", "lease: LSE-076630")
}

fn has_rule(parsed: &Value, rule: &str) -> bool {
    parsed["issues"]
        .as_array()
        .is_some_and(|issues| issues.iter().any(|i| i["rule"] == rule))
}

#[test]
fn review_args_validate_draft_documents_task_omission_on_r_branches() {
    let tool = LISTING["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "validate_draft")
        .unwrap();
    let properties = &tool["inputSchema"]["properties"];
    let docs = [
        tool["description"].as_str().unwrap_or(""),
        properties["branch"]["description"].as_str().unwrap_or(""),
        properties["task"]["description"].as_str().unwrap_or(""),
    ]
    .join("\n");
    let lower = docs.to_lowercase();

    assert!(
        lower.contains("r/"),
        "validate_draft schema should name r/ review branches in its task guidance: {docs}"
    );
    let omission = [
        "omit task",
        "omit the task",
        "omitting task",
        "omit this",
        "omit it",
        "do not pass task",
        "don't pass task",
        "not pass task",
        "leave task out",
        "leave the task out",
    ];
    assert!(
        omission.iter().any(|phrase| lower.contains(phrase)),
        "validate_draft schema should tell reviewers to omit the task argument on r/ review branches: {docs}"
    );

    // The assigned-task prose must not imply that the branch argument takes a bare TASK ID:
    // parse_branch requires the full t/TASK-id/lease-number branch name.
    let branch_docs = properties["branch"]["description"].as_str().unwrap_or("");
    assert!(
        branch_docs.contains("full") && branch_docs.contains("not a bare task ID"),
        "branch description should require the full PR branch, not a bare task ID: {branch_docs}"
    );
    let task_docs = properties["task"]["description"].as_str().unwrap_or("");
    assert!(
        task_docs.contains("full branch name"),
        "task description should keep branch and task arguments distinct: {task_docs}"
    );
}

#[test]
fn review_args_review_finding_prompt_documents_task_omission() {
    let api = Api::new();
    let body = js::stringify(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "prompts/get",
        "params": { "name": "review-finding", "arguments": { "finding_id": "FND-000001" } }
    }));
    let reply = api.send(
        "POST",
        "/api/v1/mcp",
        &[
            ("x-forwarded-for", "10.9.250.1"),
            ("content-type", "application/json"),
            ("accept", "application/json, text/event-stream"),
            ("mcp-protocol-version", "2025-06-18"),
        ],
        &body,
    );
    assert_eq!(reply.status, 200);
    let out: Value = js::parse(&js::from_utf8(&reply.body)).unwrap();
    assert!(out.get("result").is_some(), "{out}");
    let prompt = out["result"]["messages"][0]["content"]["text"].as_str().unwrap_or("");
    assert!(
        prompt.contains("validate_draft") && prompt.contains("full branch r/<REV-id>") && prompt.contains("omit the task argument"),
        "review-finding prompt should document validate_draft task omission on r/ branches: {prompt}"
    );
    assert!(prompt.contains("Task: none"), "{prompt}");
}

#[test]
fn review_args_review_branch_omits_task_while_task_none_is_only_the_trailer() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));

    // Omitting `task` works on an r/ review branch and keeps the assigned task in the review front matter.
    let accepted = validate(
        &ctx,
        json!({ "path": REVIEW_PATH, "content": REVIEW_DRAFT, "branch": REVIEW_BRANCH }),
    )
    .unwrap();
    assert!(
        !has_rule(&accepted, "record.task-mismatch"),
        "omitting task on r/ branch should not bind record metadata: {accepted}"
    );

    // Supplying the assigned task alongside an r/ branch is rejected: the branch has no task.
    let assigned = validate(
        &ctx,
        json!({ "path": REVIEW_PATH, "content": REVIEW_DRAFT, "branch": REVIEW_BRANCH, "task": ASSIGNED_TASK }),
    )
    .unwrap_err();
    assert!(
        matches!(assigned, ToolError::InvalidParams(ref message) if message.contains(ASSIGNED_TASK) && message.contains("does not match branch task none")),
        "{assigned:?}"
    );

    // The commit trailer `Task: none` is not an MCP task argument; the input schema still accepts task IDs only.
    let trailer_value = validate(
        &ctx,
        json!({ "path": REVIEW_PATH, "content": REVIEW_DRAFT, "branch": REVIEW_BRANCH, "task": "none" }),
    )
    .unwrap_err();
    assert!(
        matches!(trailer_value, ToolError::InvalidParams(ref message) if message.contains("task") && message.contains("does not match")),
        "{trailer_value:?}"
    );
    let standalone_none = validate(
        &ctx,
        json!({ "path": REVIEW_PATH, "content": REVIEW_DRAFT, "task": "none" }),
    )
    .unwrap_err();
    assert!(
        matches!(standalone_none, ToolError::InvalidParams(ref message) if message.contains("task") && message.contains("does not match")),
        "{standalone_none:?}"
    );
}

#[test]
fn review_args_assigned_task_branches_keep_their_task_binding() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let path = FINDING_PATH;

    // Matching task on an assigned-task branch is accepted; the branch task alone binds front matter as before.
    let matching = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft(ASSIGNED_TASK), "branch": ASSIGNED_BRANCH, "task": ASSIGNED_TASK }),
    )
    .unwrap();
    assert!(!has_rule(&matching, "record.task-mismatch"), "{matching}");
    assert!(!has_rule(&matching, "record.lease-mismatch"), "{matching}");

    let inferred = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft(ASSIGNED_TASK), "branch": ASSIGNED_BRANCH }),
    )
    .unwrap();
    assert!(!has_rule(&inferred, "record.task-mismatch"), "{inferred}");
    assert!(!has_rule(&inferred, "record.lease-mismatch"), "{inferred}");

    // A record whose front-matter task disagrees with the assigned branch is still flagged.
    let wrong_record = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft("TASK-000001"), "branch": ASSIGNED_BRANCH }),
    )
    .unwrap();
    assert!(
        has_rule(&wrong_record, "record.task-mismatch"),
        "{wrong_record}"
    );

    // A conflicting task argument is refused on the assigned-task branch.
    let mismatch = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft(ASSIGNED_TASK), "branch": ASSIGNED_BRANCH, "task": "TASK-919201" }),
    )
    .unwrap_err();
    assert!(
        matches!(mismatch, ToolError::InvalidParams(ref message) if message.contains("TASK-919201") && message.contains("does not match branch task TASK-919200")),
        "{mismatch:?}"
    );

    // Standalone assigned-task context (no branch) retains the same binding behavior.
    let standalone = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft(ASSIGNED_TASK), "task": ASSIGNED_TASK }),
    )
    .unwrap();
    assert!(
        !has_rule(&standalone, "record.task-mismatch"),
        "{standalone}"
    );
    let standalone_wrong = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft("TASK-000001"), "task": ASSIGNED_TASK }),
    )
    .unwrap();
    assert!(
        has_rule(&standalone_wrong, "record.task-mismatch"),
        "{standalone_wrong}"
    );

    // Form 1 review branches are assigned-task branches too: matching task or omission is accepted separately from r/.
    let form_one_review = validate(
        &ctx,
        json!({ "path": REVIEW_PATH, "content": REVIEW_DRAFT, "branch": ASSIGNED_BRANCH, "task": ASSIGNED_TASK }),
    )
    .unwrap();
    assert!(
        !has_rule(&form_one_review, "record.task-mismatch"),
        "{form_one_review}"
    );
    let form_one_review_mismatch = validate(
        &ctx,
        json!({ "path": REVIEW_PATH, "content": REVIEW_DRAFT, "branch": ASSIGNED_BRANCH, "task": "TASK-919201" }),
    )
    .unwrap_err();
    assert!(
        matches!(form_one_review_mismatch, ToolError::InvalidParams(ref message) if message.contains("TASK-919201") && message.contains("does not match branch task TASK-919200")),
        "{form_one_review_mismatch:?}"
    );

    // The branch argument takes the full t/TASK-id/lease-number name, never a bare task ID; the
    // task argument remains the separate place for a bare TASK ID.
    let bare_branch = validate(
        &ctx,
        json!({ "path": path, "content": finding_draft(ASSIGNED_TASK), "branch": ASSIGNED_TASK, "task": ASSIGNED_TASK }),
    )
    .unwrap_err();
    assert!(
        matches!(bare_branch, ToolError::InvalidParams(ref message) if message.contains("branch") && message.contains("not a recognised PR branch")),
        "{bare_branch:?}"
    );
}
