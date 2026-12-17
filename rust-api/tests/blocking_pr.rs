//! #56585: answer-in-review in check_task_claim names the known open blocking PRs, consistently with lease warnings.
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    js::iso,
    leases::heartbeat,
    mcp::tools::{ToolCaller, call_tool},
};

const PROFILE: &str = r#"{"tracks":["cryptography","engineering"],"tools":["python"]}"#;

fn insert_person(ctx: &Ctx, id: i64, login: &str) {
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![id, login, PROFILE, iso(NOW)],
        )
        .unwrap();
}

fn insert_lease(ctx: &Ctx, id: &str, task: &str, kind: &str, slot: i64, holder: i64, state: &str) {
    let at = iso(NOW);
    let expires = iso(NOW + 3_600_000);
    let hard = iso(NOW + 86_400_000);
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?)",
            rusqlite::params![id, task, slot, holder, kind, at, at, expires, hard, state, at],
        )
        .unwrap();
}

fn insert_pr(ctx: &Ctx, pr: i64, author: i64, state: &str, lease: Option<&str>, at: &str) {
    ctx.db
        .run(
            "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (?, ?, ?, ?, ?)",
            rusqlite::params![pr, author, state, lease, at],
        )
        .unwrap();
}

fn insert_submission(ctx: &Ctx, lease: &str, pr: i64, closing: bool, finding_id: Option<&str>, at: &str) {
    let url = format!("https://github.com/shrincsnet/shrincs.review/pull/{pr}");
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES (?, ?, ?, 'claim-hash', ?, ?, ?, ?)",
            rusqlite::params![lease, pr, url, at, closing as i64, finding_id, at],
        )
        .unwrap();
}

fn check_task_claim(ctx: &Ctx, task: &str) -> Value {
    let out = call_tool(
        ctx,
        "check_task_claim",
        Some(&json!({ "task_id": task })),
        &ToolCaller { person: None, request_id: None },
    )
    .unwrap();
    serde_json::from_str(&out).unwrap()
}

fn blocking_prs(claim: &Value) -> Vec<i64> {
    let field = claim
        .get("blocking_prs")
        .unwrap_or_else(|| panic!("check_task_claim must name blocking PRs for answer-in-review: {claim}"));
    field
        .as_array()
        .unwrap_or_else(|| panic!("blocking_prs must be an array: {claim}"))
        .iter()
        .map(|pr| pr.as_i64().unwrap_or_else(|| panic!("blocking PR must be a number: {claim}")))
        .collect()
}

#[test]
fn one_open_pr_without_active_holder_is_named_by_check_task_claim() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert_person(&ctx, 7001, "pr-author");
    insert_lease(&ctx, "LSE-001001", "TASK-000002", "graph-curation", 1, 7001, "released");
    let at = iso(NOW);
    // The answer PR is linked to the task through a closing submission, as in the reported task.
    insert_pr(&ctx, 41050, 7001, "open", None, &at);
    insert_submission(&ctx, "LSE-001001", 41050, true, None, &at);
    // An unrelated open PR must not be named.
    insert_pr(&ctx, 49999, 7001, "open", None, &at);

    let claim = check_task_claim(&ctx, "TASK-000002");
    assert_eq!(claim["task_id"], "TASK-000002");
    assert_eq!(claim["availability"], "in-review", "{claim}");
    assert_eq!(claim["claimable"], false, "{claim}");
    assert!(claim["active_holders"].as_array().unwrap().is_empty(), "{claim}");
    assert!(claim["reasons"].as_array().unwrap().iter().any(|r| r == "answer-in-review"), "{claim}");
    assert_eq!(blocking_prs(&claim), vec![41050]);

    let available = check_task_claim(&ctx, "TASK-000003");
    assert!(available.get("blocking_prs").is_none(), "no blocking PRs, so the field is omitted: {available}");
}

#[test]
fn multiple_blocking_prs_agree_between_lease_warning_and_check_task_claim() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert_person(&ctx, 7101, "active-holder");
    insert_person(&ctx, 7102, "answer-author");
    insert_lease(&ctx, "LSE-002001", "TASK-000002", "graph-curation", 1, 7101, "active");
    insert_lease(&ctx, "LSE-002002", "TASK-000002", "graph-curation", 2, 7102, "released");
    insert_lease(&ctx, "LSE-002003", "TASK-000001", "area-review", 1, 7102, "released");
    let at = iso(NOW);
    // Two blocking PRs for TASK-000002, one gate-linked and one submission-linked.
    insert_pr(&ctx, 42001, 7102, "open", Some("LSE-002002"), &at);
    insert_pr(&ctx, 41050, 7102, "open", Some("LSE-002002"), &at);
    insert_submission(&ctx, "LSE-002002", 41050, true, None, &at);
    // Non-blocking PRs: closed on this task, open but unlinked, open on a different task.
    insert_pr(&ctx, 43000, 7102, "closed", Some("LSE-002002"), &at);
    insert_submission(&ctx, "LSE-002002", 43000, true, None, &at);
    insert_pr(&ctx, 49999, 7102, "open", None, &at);
    insert_pr(&ctx, 49998, 7102, "open", Some("LSE-002003"), &at);

    let hb = heartbeat(
        &ctx,
        7101,
        "LSE-002001",
        json!({}).as_object().unwrap(),
        "blocking-prs-heartbeat",
    )
    .unwrap();
    assert_eq!(hb["state"], "active", "{hb}");
    assert_eq!(hb["task_warning"]["kind"], "answer-in-review", "{hb}");
    assert_eq!(hb["task_warning"]["detail"], "another pull request is already open for this task; review before continuing");
    let warned = hb["task_warning"]["prs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|pr| pr.as_i64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(warned, vec![41050, 42001], "{hb}");

    let claim = check_task_claim(&ctx, "TASK-000002");
    assert_eq!(claim["availability"], "in-review", "{claim}");
    assert!(claim["reasons"].as_array().unwrap().iter().any(|r| r == "answer-in-review"), "{claim}");
    assert_eq!(blocking_prs(&claim), warned, "claim and lease warning must name the same blocking PRs: {claim}");
}

#[test]
fn pending_answer_without_prs_row_is_named_by_check_task_claim() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert_person(&ctx, 7301, "pending-answer-author");
    insert_lease(&ctx, "LSE-004001", "TASK-000002", "graph-curation", 1, 7301, "released");
    let at = iso(NOW);
    // No `prs` row yet: the hold predicate treats a missing row as open, and the named PR must agree.
    insert_submission(&ctx, "LSE-004001", 47001, true, None, &at);

    let claim = check_task_claim(&ctx, "TASK-000002");
    assert_eq!(claim["availability"], "in-review", "{claim}");
    assert_eq!(claim["claimable"], false, "{claim}");
    assert!(claim["active_holders"].as_array().unwrap().is_empty(), "{claim}");
    assert!(claim["reasons"].as_array().unwrap().iter().any(|r| r == "answer-in-review"), "{claim}");
    assert_eq!(blocking_prs(&claim), vec![47001]);
}

#[test]
fn own_lease_warning_stays_quiet_while_claim_names_the_open_pr() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert_person(&ctx, 7201, "own-lease-author");
    insert_lease(&ctx, "LSE-003001", "TASK-000002", "graph-curation", 1, 7201, "active");
    let at = iso(NOW);
    insert_pr(&ctx, 45001, 7201, "open", Some("LSE-003001"), &at);
    insert_submission(&ctx, "LSE-003001", 45001, true, None, &at);

    let hb = heartbeat(&ctx, 7201, "LSE-003001", json!({}).as_object().unwrap(), "blocking-prs-own-lease").unwrap();
    assert_eq!(hb["state"], "active", "{hb}");
    assert!(hb.get("task_warning").is_none(), "the holder's own open PR must not warn its own lease: {hb}");

    let claim = check_task_claim(&ctx, "TASK-000002");
    assert_eq!(claim["availability"], "in-review", "{claim}");
    assert_eq!(blocking_prs(&claim), vec![45001]);
}
