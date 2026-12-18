//! #51201: record front-matter `lease` binding and branch lease normalization, mirroring checker/test/lease-copy.test.ts.
mod common;
use common::{Env, NOW, fixture};
use rusqlite::params;
use serde_json::{Value, json};
use shrincs_api::{
    checker::{
        model::{FindingBundle, RecordFile, RepoContent},
        pr::{BranchInfo, check_record_task_binding, parse_branch},
    },
    context::{CallError, Ctx, Outbound},
    db::Db,
    js,
    leases::{Capability, claim_task, ineligible, lease_row, link_submission, preload_eligibility, reserve_ids},
    linked_accounts::linked_account_not_counted,
    mcp::tools::{ToolCaller, call_tool},
    people::person_row,
    pr_reconcile::{CheckedAt, reconcile_prs},
    tasks::task_row,
    util::{Category, Error, Object},
};
use std::{collections::HashMap, sync::Arc};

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

fn object(value: Value) -> Object {
    value.as_object().unwrap().clone()
}

fn person_with_profile(ctx: &Ctx, id: i64, login: &str) {
    let at = js::iso(ctx.now());
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at)
             VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            params![id, login, r#"{"tracks":["cryptography","engineering"],"tools":["python"]}"#, at],
        )
        .unwrap();
}

fn agent() -> Value {
    json!({
        "tool": "test-agent",
        "model": "acme/model-1",
        "autonomy": "supervised",
        "operator_reviewed": true,
        "protocol_version": "0.1.0"
    })
}

#[test]
fn submission_requires_a_pr_bound_to_a_non_review_lease() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 7_400_001;
    person_with_profile(&ctx, holder, "lease-binding-holder");
    let packet = claim_task(&ctx, holder, &object(json!({ "task": "TASK-000001", "agent": agent() })), "claim").unwrap();
    let lease = packet["lease"]["id"].as_str().unwrap().to_owned();
    let row = lease_row(&ctx, &lease).unwrap().unwrap();
    let actor = format!("u{holder}");

    // A merged PR whose stored row carries no lease binding cannot fulfill a non-review lease.
    ctx.db
        .run(
            "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (9201, ?, 'merged', NULL, ?)",
            params![holder, js::iso(ctx.now())],
        )
        .unwrap();
    match link_submission(&ctx, &actor, &row, &object(json!({ "pr": 9201, "closing": true })), "sub-unbound") {
        Err(Error::Api(e)) => {
            assert_eq!(e.category, Category::InvalidInput);
            assert_eq!(e.reason.as_deref(), Some("pr-not-bound-to-lease"));
        }
        other => panic!("expected invalid-input pr-not-bound-to-lease, got {other:?}"),
    }
    assert_eq!(lease_row(&ctx, &lease).unwrap().unwrap().state, "active");
}

#[test]
fn review_submission_rejects_a_merged_pr_older_than_the_lease() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 7_400_002;
    person_with_profile(&ctx, holder, "review-binding-holder");
    let issued = js::iso(ctx.now());
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-740002', 'TASK-000001', 1, ?, 'finding-review', '{}', ?, ?, ?, ?, 'active', ?)",
            params![holder, &issued, &issued, js::iso(ctx.now() + 3_600_000), js::iso(ctx.now() + 86_400_000), &issued],
        )
        .unwrap();
    let row = lease_row(&ctx, "LSE-740002").unwrap().unwrap();
    let actor = format!("u{holder}");

    // Merged before this lease was issued: it cannot fulfill the lease.
    ctx.db
        .run(
            "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (9202, ?, 'merged', NULL, ?)",
            params![holder, js::iso(ctx.now() - 60_000)],
        )
        .unwrap();
    match link_submission(&ctx, &actor, &row, &object(json!({ "pr": 9202, "closing": true })), "sub-old") {
        Err(Error::Api(e)) => {
            assert_eq!(e.category, Category::InvalidInput);
            assert_eq!(e.reason.as_deref(), Some("pr-not-bound-to-lease"));
        }
        other => panic!("expected invalid-input pr-not-bound-to-lease, got {other:?}"),
    }

    // A review PR merged after the lease was issued may fulfill it.
    ctx.db.run("UPDATE prs SET updated_at = ? WHERE pr = 9202", [js::iso(ctx.now())]).unwrap();
    let ok = link_submission(&ctx, &actor, &row, &object(json!({ "pr": 9202, "closing": true })), "sub-new").unwrap();
    assert_eq!(ok["state"], "fulfilled");
}

struct Pulls(HashMap<i64, Value>);

impl Outbound for Pulls {
    fn call(&self, dep: &str, function: &str, args: &[Value]) -> Result<Value, CallError> {
        match (dep, function) {
            ("pullReader", "pull") => Ok(self.0.get(&args.first().and_then(Value::as_i64).unwrap_or(0)).cloned().unwrap_or(Value::Null)),
            ("pullReader", "openPullNumbers") => Ok(json!([])),
            _ => Err(CallError::NotPorted("test pull reader")),
        }
    }
}

fn orphan_submission(env: &Env, holder: i64, pr: i64, kind: &str, lease_id: &str) {
    let ctx = env.app.ctx(Db::hold(&env.db));
    person_with_profile(&ctx, holder, &format!("orphan-{holder}"));
    let issued = js::iso(NOW);
    let old = js::iso(NOW - 10 * 60_000);
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
             VALUES (?, 'TASK-000001', 1, ?, ?, '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)",
            params![lease_id, holder, kind, &issued, &issued, js::iso(NOW + 3_600_000), js::iso(NOW + 86_400_000), &issued, &issued],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES (?, ?, ?, 'hash', ?, 1, NULL, ?)",
            params![lease_id, pr, format!("https://github.com/shrincsnet/shrincs.review/pull/{pr}"), &old, &old],
        )
        .unwrap();
}

#[test]
fn reconcile_merged_orphan_voids_foreign_submissions_and_records_true_author() {
    let author = 7_401_001;
    let holder = 7_401_002;
    let pr = 9301;
    let pull = json!({ "state": "closed", "merged": true, "merged_at": js::iso(NOW), "author_id": author });
    let env = Env::with(&fixture(), Box::new(Pulls(HashMap::from([(pr, pull)]))));
    orphan_submission(&env, holder, pr, "area-review", "LSE-740101");

    let ctx = env.app.ctx(Db::hold(&env.db));
    let mut checked = CheckedAt::new();
    let res = reconcile_prs(&ctx, &mut checked, &|| false, &|_| {}).unwrap();
    assert!(res.merged.contains(&pr), "{res:?}");
    assert_eq!(ctx.db.count("SELECT COUNT(*) AS n FROM submissions WHERE pr = ?", [pr]).unwrap(), 0);
    let lease = lease_row(&ctx, "LSE-740101").unwrap().unwrap();
    assert_ne!(lease.state, "fulfilled");
    let recorded = ctx.db.get::<(i64, String)>("SELECT author, state FROM prs WHERE pr = ?", [pr]).unwrap().unwrap();
    assert_eq!(recorded, (author, "merged".to_owned()));
}

#[test]
fn reconcile_404_orphan_releases_as_invalid_submission_and_counts_for_cooldown() {
    let holder = 7_402_001;
    let pr = 9302;
    let env = Env::with(&fixture(), Box::new(Pulls(HashMap::from([(pr, Value::Null)]))));
    orphan_submission(&env, holder, pr, "finding-review", "LSE-740201");
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        let now = js::iso(NOW);
        // Six prior counted review releases in the last day: the 404 orphan release crosses the cap of 6.
        for i in 0..6 {
            ctx.db
                .run(
                    "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
                     VALUES (?, 'TASK-000002', ?, ?, 'finding-review', '{}', ?, ?, ?, ?, 'released', 'cannot-assess', ?, ?)",
                    params![format!("LSE-74021{i}"), i + 2, holder, &now, &now, &now, &now, &now, &now],
                )
                .unwrap();
        }
    }

    let ctx = env.app.ctx(Db::hold(&env.db));
    let mut checked = CheckedAt::new();
    let res = reconcile_prs(&ctx, &mut checked, &|| false, &|_| {}).unwrap();
    assert!(res.closed.contains(&pr), "{res:?}");
    let lease = lease_row(&ctx, "LSE-740201").unwrap().unwrap();
    assert_eq!(lease.state, "released");
    assert_eq!(lease.release_reason.as_deref(), Some("invalid-submission"));
    let person = person_row(&ctx, holder).unwrap().unwrap();
    assert!(person.cooldown_until.as_deref().is_some_and(|u| !u.is_empty()), "cooldown should be set: {person:?}");
}

#[test]
fn id_reservation_daily_caps_cover_exp_and_other_lease_free_prefixes() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let person = 7_404_001;
    person_with_profile(&ctx, person, "reserve-cap");

    let exp = reserve_ids(&ctx, person, &object(json!({ "prefix": "EXP", "count": 5 })), "exp-5").unwrap();
    assert_eq!(exp["ids"].as_array().unwrap().len(), 5);
    match reserve_ids(&ctx, person, &object(json!({ "prefix": "EXP" })), "exp-6") {
        Err(Error::Api(e)) => {
            assert_eq!(e.category, Category::LimitReached);
            assert_eq!(e.reason.as_deref(), Some("exp-ids-per-day"));
        }
        other => panic!("expected limit-reached exp-ids-per-day, got {other:?}"),
    }

    for i in 0..5 {
        let lead = reserve_ids(&ctx, person, &object(json!({ "prefix": "LEAD", "count": 5 })), &format!("lead-{i}")).unwrap();
        assert_eq!(lead["ids"].as_array().unwrap().len(), 5);
    }
    match reserve_ids(&ctx, person, &object(json!({ "prefix": "LEAD" })), "lead-26") {
        Err(Error::Api(e)) => {
            assert_eq!(e.category, Category::LimitReached);
            assert_eq!(e.reason.as_deref(), Some("lead-ids-per-day"));
        }
        other => panic!("expected limit-reached lead-ids-per-day, got {other:?}"),
    }
}

fn review_task(ctx: &Ctx, id: &str, subject: &str) {
    let at = js::iso(NOW);
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, tools, slots, points_basis, base_state, synthetic, subject, subject_round, subject_authors, available_at, imported_at)
             VALUES (?, 'finding-review', 'Review task', 'Review', 'general', 'T1', '[]', 3, 'by-outcome', 'open', 1, ?, 1, '[9001]', ?, ?)",
            params![id, subject, &at, &at],
        )
        .unwrap();
}

#[test]
fn review_eligibility_rejects_cluster_peers_holding_or_reviewing_the_subject() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let at = js::iso(NOW);
    let (p, peer) = (7_405_001, 7_405_002);
    person_with_profile(&ctx, p, "cluster-reviewer");
    person_with_profile(&ctx, peer, "cluster-peer");
    ctx.db
        .run(
            "INSERT INTO controls (scope, value, reason, by, at) VALUES ('cluster:binding', ?, 'test', 'maintainer', ?)",
            params![json!({ "members": [p, peer] }).to_string(), &at],
        )
        .unwrap();
    review_task(&ctx, "TASK-740501", "FND-000991");
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-740501', 'TASK-740501', 1, ?, 'finding-review', '{}', ?, ?, ?, ?, 'active', ?)",
            params![peer, &at, &at, &at, &at, &at],
        )
        .unwrap();
    let cap = Capability { tracks: vec![], tools: vec![] };
    let p_row = person_row(&ctx, p).unwrap().unwrap();
    let task = task_row(&ctx, "TASK-740501").unwrap().unwrap();
    let pre = preload_eligibility(&ctx, p).unwrap();
    assert_eq!(ineligible(&ctx, &p_row, &task, &cap, false, false, &pre).unwrap().as_deref(), Some("independence:flagged-cluster"));

    // A peer who previously reviewed the subject also blocks an independent slot.
    review_task(&ctx, "TASK-740502", "FND-000992");
    ctx.db
        .run(
            "INSERT INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?, 9001, 'FND-000992', ?, NULL, 'test')",
            params![peer, &at],
        )
        .unwrap();
    let task = task_row(&ctx, "TASK-740502").unwrap().unwrap();
    let pre = preload_eligibility(&ctx, p).unwrap();
    assert_eq!(ineligible(&ctx, &p_row, &task, &cap, false, false, &pre).unwrap().as_deref(), Some("independence:flagged-cluster"));
}

fn review_record(id: &str, reviewer: i64, subject: &str) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("findings/FND-000001/reviews/{id}.md"),
        data: json!({ "id": id, "type": "review", "subject": subject, "authors": [reviewer] }),
        body: String::new(),
    })
}

#[test]
fn linked_accounts_exclude_later_linked_peer_reviews_of_the_same_subject() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let at = js::iso(NOW);
    for (scope, members) in [("cluster:binding-1", json!([50, 51])), ("cluster:binding-2", json!([9001, 53]))] {
        ctx.db
            .run(
                "INSERT INTO controls (scope, value, reason, by, at) VALUES (?, ?, 'test', 'maintainer', ?)",
                params![scope, json!({ "members": members }).to_string(), &at],
            )
            .unwrap();
    }
    let finding = Arc::new(RecordFile {
        path: "findings/FND-000001/finding.md".into(),
        data: json!({ "id": "FND-000001", "type": "finding", "authors": [9001] }),
        body: String::new(),
    });
    let repo = Arc::new(RepoContent {
        findings: vec![FindingBundle {
            dir: "findings/FND-000001".into(),
            finding,
            reviews: vec![
                review_record("REV-000009", 52, "FND-000001"),
                review_record("REV-000010", 50, "FND-000001"),
                review_record("REV-000011", 51, "FND-000001"),
                review_record("REV-000012", 53, "FND-000001"),
            ],
            decisions: vec![],
            withdrawal: None,
            evidence: vec![],
        }],
        ..Default::default()
    });
    let not_counted = linked_account_not_counted(&ctx, Some(&repo));
    assert_eq!(not_counted("REV-000009").unwrap(), None);
    assert_eq!(not_counted("REV-000010").unwrap(), None);
    assert_eq!(not_counted("REV-000011").unwrap(), Some("linked-account".to_owned()));
    assert_eq!(not_counted("REV-000012").unwrap(), Some("linked-account".to_owned()));
}
