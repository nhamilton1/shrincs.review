//! Regression tests for Workstream C:
//! - #88279: `prs.head_sha` monotonic check handling & `pr_reconcile` clearing stuck `failing-pr`
//! - #75056: closed orphan PR upserts, non-fulfilled orphan reconciliation, and claimability unblocking
//! - #111654: retiring synthetic review tasks whose subject record was deleted from `main`
//! - #109107: `task-source-removed` warning & penalty-free `cannot-assess` release on removed sources
//! - #113627 & #102515: `GET /me` hoarding counter parity & pre-claim `related_merged_records`
//! - #105377: `task_catalog` `catalog_state` backlog live-state order, SQL filter, & `question-queue-window`
//! - #111132: omitted `closing` on repeat submission / webhook never reopens a fulfilled lease
//! - #75698: `ask.body.targets` docs & MCP `listing.json` schema description
//! - #118161 & #84376: adaptive `retry_after`, bounded `try_hold_in_turn`, and off-writer `autoreview` payload build
mod common;
use common::{Env, NOW, fixture};
use rusqlite::params;
use serde_json::{Value, json};
use shrincs_api::{
    autoreview::dispatch_with_reader,
    checker::loader,
    context::{CallError, Ctx, Outbound},
    db::{Db, open_db},
    internal::release_fulfilled_leases_for_closed_prs,
    issue_map::{CallerFilterInput, check_task_claimability},
    js::{MIN, iso},
    leases::{
        blocking_obligations, claim_task, heartbeat, link_submission, lease_row, other_answer_warning, release,
        reserve_ids,
    },
    mcp::tools::LISTING,
    ops::{handle_event, me},
    pr_reconcile::{BATCH, CheckedAt, reconcile_candidates, reconcile_prs},
    questions::how_to_ask,
    task_catalog::{TaskCatalogQuery, one_task_public, read_task_catalog_page},
    tasks::{FOLLOW_UP_REMOVED, SUBJECT_REMOVED, has_pending_answer, import_repo, task_row},
    turns::{Class, Place, Turns, adaptive_retry_after},
    util::Object,
};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

const PROFILE: &str = r#"{"tracks":["cryptography","engineering","formal-methods"],"tools":["python","lean"]}"#;

fn obj(v: Value) -> Object {
    v.as_object().unwrap().clone()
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

fn seed_person(ctx: &Ctx, id: i64, login: &str) {
    let at = iso(ctx.now());
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at)
             VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            params![id, login, PROFILE, at],
        )
        .unwrap();
}

// ---- #88279: head_sha monotonicity & pr_reconcile clearing stuck failing-pr ----

#[test]
fn issue_88279_stale_checks_do_not_clobber_newer_passing_head_and_reconcile_clears_green_gate() {
    struct GateGreenReader {
        pulls: HashMap<i64, Value>,
        green_sha: String,
        open_numbers: Vec<i64>,
        gate_calls: Arc<AtomicUsize>,
    }
    impl Outbound for GateGreenReader {
        fn call(&self, dep: &str, func: &str, args: &[Value]) -> Result<Value, CallError> {
            assert_eq!(dep, "pullReader");
            match func {
                "openPullNumbers" => Ok(json!(self.open_numbers)),
                "pull" => {
                    let pr = args.first().and_then(Value::as_i64).unwrap();
                    Ok(self.pulls.get(&pr).cloned().unwrap_or(Value::Null))
                }
                "gateCheckPassing" => {
                    self.gate_calls.fetch_add(1, Ordering::SeqCst);
                    let sha = args.first().and_then(Value::as_str).unwrap_or("");
                    Ok(Value::Bool(sha == self.green_sha))
                }
                _ => Err(CallError::NotPorted("test")),
            }
        }
    }

    let sha_old = "a".repeat(40);
    let sha_new = "b".repeat(40);
    let sha_stuck = "c".repeat(40);
    let gate_calls = Arc::new(AtomicUsize::new(0));
    let mut open_numbers: Vec<i64> = (1000..1035).collect(); // > LIST_ABOVE (25)
    open_numbers.push(88280);
    let reader = GateGreenReader {
        pulls: HashMap::from([(
            88280,
            json!({ "state": "open", "merged": false, "author_id": 8801, "head_sha": sha_stuck }),
        )]),
        green_sha: sha_stuck.clone(),
        open_numbers,
        gate_calls: gate_calls.clone(),
    };
    let env = Env::with(&fixture(), Box::new(reader));
    let ctx = env.app.ctx(Db::hold(&env.db));
    let author = 8801_i64;
    seed_person(&ctx, author, "alice-88279");

    // 1. PR 88279 opens failing on sha_old, then synchronizes passing on sha_new.
    handle_event(
        &ctx,
        &obj(json!({ "type": "pr.opened", "pr": 88279, "author": author, "checks": "failing", "head_sha": sha_old })),
        "req-1",
    )
    .unwrap();
    assert!(ctx.db.get::<Option<String>>("SELECT failing_since FROM prs WHERE pr = 88279", []).unwrap().flatten().is_some());

    handle_event(
        &ctx,
        &obj(json!({ "type": "pr.synchronized", "pr": 88279, "author": author, "checks": "passing", "head_sha": sha_new })),
        "req-2",
    )
    .unwrap();
    let (failing, sha): (Option<String>, Option<String>) =
        ctx.db.get("SELECT failing_since, head_sha FROM prs WHERE pr = 88279", []).unwrap().unwrap();
    assert_eq!(failing, None);
    assert_eq!(sha.as_deref(), Some(sha_new.as_str()));

    // 2. Late/stale `pr.checks` failure for `sha_old` must be ignored; PR stays green!
    handle_event(
        &ctx,
        &obj(json!({ "type": "pr.checks", "pr": 88279, "conclusion": "failure", "head_sha": sha_old })),
        "req-3",
    )
    .unwrap();
    let (failing_after, sha_after): (Option<String>, Option<String>) =
        ctx.db.get("SELECT failing_since, head_sha FROM prs WHERE pr = 88279", []).unwrap().unwrap();
    assert_eq!(failing_after, None, "stale pr.checks failure for old SHA must not re-flag PR");
    assert_eq!(sha_after.as_deref(), Some(sha_new.as_str()));

    // 3. Delayed `pr.opened` failure for `sha_old` must also be ignored.
    handle_event(
        &ctx,
        &obj(json!({ "type": "pr.opened", "pr": 88279, "author": author, "checks": "failing", "head_sha": sha_old })),
        "req-4",
    )
    .unwrap();
    assert_eq!(ctx.db.get::<Option<String>>("SELECT failing_since FROM prs WHERE pr = 88279", []).unwrap().flatten(), None);

    // 4. Stuck failing PR 88280 (even with > 25 other open PRs in `openPullNumbers`) is reconciled
    //    against GitHub's `shrincs-gate` check run and cleared from `/me/attention`.
    let old_iso = iso(NOW - 10 * MIN);
    for pr_n in 1000..1030 {
        ctx.db
            .run(
                "INSERT INTO prs (pr, author, state, failing_since, lease, updated_at) VALUES (?, ?, 'open', NULL, NULL, ?)",
                params![pr_n, author, old_iso],
            )
            .unwrap();
    }
    ctx.db
        .run(
            "INSERT INTO prs (pr, author, state, failing_since, lease, updated_at, head_sha) VALUES (88280, ?, 'open', ?, NULL, ?, ?)",
            params![author, old_iso, old_iso, sha_old],
        )
        .unwrap();
    assert!(blocking_obligations(&ctx, author).unwrap().iter().any(|o| o.kind == "failing-pr" && o.object == "PR#88280"));

    let mut checked = CheckedAt::new();
    let logs = std::cell::RefCell::new(vec![]);
    reconcile_prs(&ctx, &mut checked, &|| false, &|l| logs.borrow_mut().push(l.to_owned())).unwrap();
    assert_eq!(gate_calls.load(Ordering::SeqCst), 1, "failing open PR must not be skipped by openPullNumbers bulk filter");
    let (cleared_failing, cleared_sha): (Option<String>, Option<String>) =
        ctx.db.get("SELECT failing_since, head_sha FROM prs WHERE pr = 88280", []).unwrap().unwrap();
    assert_eq!(cleared_failing, None, "green shrincs-gate check must clear failing_since");
    assert_eq!(cleared_sha.as_deref(), Some(sha_stuck.as_str()));
    assert!(blocking_obligations(&ctx, author).unwrap().iter().all(|o| o.object != "PR#88280"));
    assert!(logs.borrow().iter().any(|l| l.contains("88280")), "expected reconcile log mentioning cleared PR: {:?}", logs.borrow());
}

// ---- #75056: closed orphan PRs never permanently block claimability ----

#[test]
fn issue_75056_closed_orphan_prs_upsert_reconcile_and_unblock_claimability() {
    struct ClosedOrphanReader(HashMap<i64, Value>);
    impl Outbound for ClosedOrphanReader {
        fn call(&self, dep: &str, func: &str, args: &[Value]) -> Result<Value, CallError> {
            assert_eq!(dep, "pullReader");
            match func {
                "openPullNumbers" => Ok(json!([])),
                "pull" => Ok(self.0.get(&args[0].as_i64().unwrap()).cloned().unwrap_or(Value::Null)),
                _ => Err(CallError::NotPorted("test")),
            }
        }
    }

    let author = 7501_i64;
    let reader = ClosedOrphanReader(HashMap::from([(
        75058,
        json!({ "state": "closed", "merged": false, "author_id": author }),
    )]));
    let env = Env::with(&fixture(), Box::new(reader));
    let ctx = env.app.ctx(Db::hold(&env.db));
    seed_person(&ctx, author, "orphan-author");
    let old = iso(NOW - 10 * MIN);
    let future = iso(NOW + 60 * MIN);

    // Seed 3 single-answer lead-research tasks to test all 3 paths cleanly.
    for tid in ["TASK-750561", "TASK-750562", "TASK-750563"] {
        ctx.db
            .run(
                "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
                 VALUES (?, 'lead-research', ?, 'scope', 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'One finding', 'open', 0, ?, ?, 0)",
                params![tid, format!("Orphan PR test {tid}"), &old, &old],
            )
            .unwrap();
    }

    // (a) `pr.closed` webhook for orphan PR 75056 (absent from `prs`) upserts `prs(..., state='closed')`
    //     and immediately unblocks `has_pending_answer` and `check_task_claimability`.
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
             VALUES ('LSE-750561', 'TASK-750561', 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)",
            params![author, &old, &old, &future, &future, &old, &old],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES ('LSE-750561', 75056, 'https://github.com/shrincsnet/shrincs.review/pull/75056', 'h', ?, 1, NULL, ?)",
            params![&old, &old],
        )
        .unwrap();
    assert!(has_pending_answer(&ctx, "TASK-750561", "lead-research").unwrap());
    handle_event(&ctx, &obj(json!({ "type": "pr.closed", "pr": 75056 })), "req-close-orphan").unwrap();
    assert_eq!(ctx.db.get::<String>("SELECT state FROM prs WHERE pr = 75056", []).unwrap().as_deref(), Some("closed"));
    assert!(!has_pending_answer(&ctx, "TASK-750561", "lead-research").unwrap());
    let claim1 = check_task_claimability(&ctx, "TASK-750561", &CallerFilterInput::default(), Some("b")).unwrap().unwrap();
    assert_eq!(claim1["availability"], "available", "{claim1}");
    assert!(claim1.get("blocking_prs").is_none(), "{claim1}");

    // (a2) `release_fulfilled_leases_for_closed_prs` with an explicit PR also upserts `prs(..., state='closed')`.
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
             VALUES ('LSE-750562', 'TASK-750562', 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)",
            params![author, &old, &old, &future, &future, &old, &old],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES ('LSE-750562', 75057, 'https://github.com/shrincsnet/shrincs.review/pull/75057', 'h', ?, 1, NULL, ?)",
            params![&old, &old],
        )
        .unwrap();
    let rel = release_fulfilled_leases_for_closed_prs(&ctx, Some(75057), "req-rel-orphan", "system:test", NOW).unwrap();
    assert_eq!(rel.len(), 1);
    assert_eq!(ctx.db.get::<String>("SELECT state FROM prs WHERE pr = 75057", []).unwrap().as_deref(), Some("closed"));
    assert!(!has_pending_answer(&ctx, "TASK-750562", "lead-research").unwrap());

    // (b) & (c) Orphan submission on a non-fulfilled (`released` with `no-progress`, AND `active`) lease:
    //     First verify a `released(no-progress)` orphan does not block claimability even before reconcile,
    //     and `reconcile_candidates` / `reconcile_prs` discovers and records it as `closed` in `prs`.
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
             VALUES ('LSE-750563', 'TASK-750563', 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'released', 'no-progress', ?, ?)",
            params![author, &old, &old, &future, &future, &old, &old],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES ('LSE-750563', 75058, 'https://github.com/shrincsnet/shrincs.review/pull/75058', 'h', ?, 1, NULL, ?)",
            params![&old, &old],
        )
        .unwrap();
    assert!(!has_pending_answer(&ctx, "TASK-750563", "lead-research").unwrap(), "no-progress released orphan must not trap task");
    let claim3 = check_task_claimability(&ctx, "TASK-750563", &CallerFilterInput::default(), Some("b")).unwrap().unwrap();
    assert_eq!(claim3["availability"], "available", "{claim3}");
    assert!(claim3.get("blocking_prs").is_none(), "{claim3}");

    assert!(reconcile_candidates(&ctx, &CheckedAt::new(), BATCH).unwrap().contains(&75058));
    let mut checked = CheckedAt::new();
    let rec = reconcile_prs(&ctx, &mut checked, &|| false, &|_| {}).unwrap();
    assert!(rec.closed.contains(&75058), "{rec:?}");
    assert_eq!(ctx.db.get::<String>("SELECT state FROM prs WHERE pr = 75058", []).unwrap().as_deref(), Some("closed"));
    assert!(!reconcile_candidates(&ctx, &checked, BATCH).unwrap().contains(&75058));
}

// ---- #111654: retire synthetic review tasks when subject record is deleted from main ----

#[test]
fn issue_111654_retires_synthetic_review_tasks_when_subject_deleted_from_repo() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let reviewer = 111654_i64;
    seed_person(&ctx, reviewer, "rev-111654");

    // Initial fixture import created a finding-review task for FND-000001.
    let review_task_id: String = ctx
        .db
        .get("SELECT id FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject = 'FND-000001' AND base_state = 'open'", [])
        .unwrap()
        .expect("fixture must synthesize finding-review for FND-000001");

    // Also seed an open synthetic object-review for a nonexistent node and a suffixed object-review that must stay untouched.
    let at = iso(NOW);
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, targets, baseline, pins, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, available_at, imported_at, min_tier, skill_track, tools)
             VALUES ('TASK-991116', 'object-review', 'Object review of CON-gone', 'scope', '[\"CON-gone\"]', 'R0', '[]', 2, 0, 50, 'by-outcome', 'rev', 'open', 1, 'CON-gone', 1, ?, ?, 'T1', 'general', '[]'),
                    ('TASK-991117', 'object-review', 'Suffixed object review', 'scope', '[\"CON-ots\"]', 'R0', '[]', 2, 0, 50, 'by-outcome', 'rev', 'open', 1, 'CON-ots#second-look', 1, ?, ?, 'T1', 'general', '[]')",
            params![&at, &at, &at, &at],
        )
        .unwrap();

    // Hold an active lease on the finding-review task before FND-000001 is deleted from main.
    let lease_id = "LSE-111654";
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES (?, ?, 1, ?, 'finding-review', '{}', ?, ?, ?, ?, 'active', ?)",
            params![lease_id, &review_task_id, reviewer, &at, &at, iso(NOW + 60 * MIN), iso(NOW + 24 * 60 * MIN), &at],
        )
        .unwrap();

    // Re-import repo with FND-000001 removed.
    let mut repo = loader::load_repo(&fixture()).unwrap();
    repo.findings.clear();
    import_repo(&ctx, "req-del-subject", "system:import", Some(Arc::new(repo)), false).unwrap();

    assert_eq!(task_row(&ctx, &review_task_id).unwrap().unwrap().base_state, "retired");
    assert_eq!(task_row(&ctx, "TASK-991116").unwrap().unwrap().base_state, "retired");
    assert_eq!(task_row(&ctx, "TASK-991117").unwrap().unwrap().base_state, "open", "suffixed object-review must not be retired");
    assert!(ctx.db.exists("SELECT 1 FROM audit WHERE object = ? AND op = 'task.state' AND new_state = 'retired' AND reason = ?", [&review_task_id, SUBJECT_REMOVED]).unwrap());

    // Claimability must report non-claimable, and active lease heartbeat must signal stop + task-source-removed.
    let pre = check_task_claimability(&ctx, &review_task_id, &CallerFilterInput::default(), Some("b")).unwrap().unwrap();
    assert_eq!(pre["claimable"], false);
    let hb = heartbeat(&ctx, reviewer, lease_id, &obj(json!({})), "hb-111654").unwrap();
    assert_eq!(hb["signal"], "stop", "{hb}");
    assert_eq!(hb["task_warning"]["kind"], "task-source-removed", "{hb}");
}

// ---- #109107: orphan follow-up emits task-source-removed & clean cannot-assess release ----

#[test]
fn issue_109107_removed_followup_warns_task_source_removed_and_allows_clean_cannot_assess() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 109107_i64;
    seed_person(&ctx, holder, "followup-holder");
    let at = iso(NOW);

    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, available_at, imported_at, backlog)
             VALUES ('TASK-109107', 'lead-research', 'Follow-up: LEAD-auto-dead', 'scope', 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'finding', 'open', 1, 'LEAD-auto-dead', 1, ?, ?, 0)",
            params![&at, &at],
        )
        .unwrap();
    let claimed = claim_task(&ctx, holder, &obj(json!({ "task": "TASK-109107", "agent": agent() })), "claim-109107").unwrap();
    let lease_id = claimed["lease"]["id"].as_str().unwrap().to_owned();

    // Mark the follow-up done with FOLLOW_UP_REMOVED (as synthesize_follow_ups does when source is removed).
    ctx.db.run("UPDATE tasks SET base_state = 'done' WHERE id = 'TASK-109107'", []).unwrap();
    ctx.db
        .run(
            "INSERT INTO audit (seq, at, actor, op, object, prior_state, new_state, reason, request_id, data, prev_hash, hash)
             VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM audit), ?, 'system:import', 'task.state', 'TASK-109107', 'open', 'done', ?, 'req-rm', '{\"subject\":\"LEAD-auto-dead\"}', '0', 'h109107')",
            params![&at, FOLLOW_UP_REMOVED],
        )
        .unwrap();

    let t = task_row(&ctx, "TASK-109107").unwrap().unwrap();
    let l = lease_row(&ctx, &lease_id).unwrap().unwrap();
    let warn = other_answer_warning(&ctx, &t, &l).unwrap().expect("expected task-source-removed warning");
    assert_eq!(warn.kind, "task-source-removed");
    assert!(warn.detail.contains("cannot-assess"), "{}", warn.detail);
    assert!(warn.answers.is_none());
    assert!(warn.prs.is_empty());

    let hb = heartbeat(&ctx, holder, &lease_id, &obj(json!({})), "hb-109107").unwrap();
    assert_eq!(hb["task_warning"]["kind"], "task-source-removed", "{hb}");

    // Releasing as cannot-assess succeeds without claiming already-reported or retiring anything.
    let rel = release(&ctx, holder, &lease_id, &obj(json!({ "reason": "cannot-assess" })), "rel-109107").unwrap();
    assert_eq!(rel["lease"]["state"], "released");
    assert_eq!(rel["lease"]["release_reason"], "cannot-assess");
    assert!(rel.get("task_retired").is_none());
    assert!(rel.get("cooldown_until").is_none());
}

// ---- #113627 & #102515: GET /me counter parity & pre-claim related_merged_records ----

#[test]
fn issue_113627_and_102515_me_hoarding_counter_and_claimability_related_records() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let person = 113627_i64;
    seed_person(&ctx, person, "clean-contributor");
    let at = iso(NOW - 5 * MIN);

    // Seed 1 already-reported, 1 guardrail, 1 no-progress (exempt), and 1 cannot-assess (counted) in last 24h.
    for (idx, reason) in [(1, "already-reported"), (2, "guardrail"), (3, "no-progress"), (4, "cannot-assess")] {
        ctx.db
            .run(
                "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
                 VALUES (?, 'TASK-000001', ?, ?, 'area-review', '{}', ?, ?, ?, ?, 'released', ?, ?, ?)",
                params![format!("LSE-11362{idx}"), idx, person, &at, &at, &at, &at, reason, &at, &at],
            )
            .unwrap();
    }
    let profile = me(&ctx, person, "me-113627").unwrap();
    assert_eq!(
        profile["counters"]["non_submitted_releases_24h"], 1,
        "only non-exempt cannot-assess should count toward non_submitted_releases_24h: {profile}"
    );

    // #102515: A lead-research task targeting `SPC-state` (which fixture finding FND-000001 targets)
    // surfaces `related_merged_records` in preflight claimability, while a finding-review task does not.
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
             VALUES ('TASK-102515', 'lead-research', 'Investigate backup restore key reuse on SPC-state', 'scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'One finding', 'open', 0, ?, ?, 0)",
            params![&at, &at],
        )
        .unwrap();
    let pre = check_task_claimability(&ctx, "TASK-102515", &CallerFilterInput::default(), Some("b")).unwrap().unwrap();
    let related = pre["related_merged_records"].as_array().expect("expected related_merged_records");
    assert!(related.iter().any(|r| r["id"] == "FND-000001" && r["kind"] == "finding"), "{pre}");

    let review_task_id: String = ctx
        .db
        .get("SELECT id FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject = 'FND-000001'", [])
        .unwrap()
        .unwrap();
    let rev_pre = check_task_claimability(&ctx, &review_task_id, &CallerFilterInput::default(), Some("b")).unwrap().unwrap();
    assert!(rev_pre.get("related_merged_records").is_none(), "independent review kinds must omit related_merged_records: {rev_pre}");
}

// ---- #105377: task_catalog backlog live_state, SQL pre-filter, & question-queue-window ----

#[test]
fn issue_105377_catalog_state_sql_prefilter_and_question_queue_window_withheld() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 105377_i64;
    seed_person(&ctx, holder, "catalog-holder");
    let now_iso = iso(NOW);
    let future = iso(NOW + 60 * MIN);

    // 1. Backlogged open task (`backlog = 1`) with an active lease filling its 1 slot -> must report `full`, NOT `backlog`.
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
             VALUES ('TASK-105377', 'lead-research', 'Backlogged claimed task', 'scope', 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'One finding', 'open', 0, ?, ?, 1)",
            params![&now_iso, &now_iso],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-105377', 'TASK-105377', 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'active', ?)",
            params![holder, &now_iso, &now_iso, &future, &future, &now_iso],
        )
        .unwrap();

    let single = one_task_public(&ctx, "TASK-105377").unwrap().unwrap();
    assert_eq!(single["state"], "full", "live_state must run before backlog short-circuit: {single:?}");

    let (_, full_page) = read_task_catalog_page(&ctx, &TaskCatalogQuery { state: Some("full".into()), ..Default::default() }).unwrap();
    assert!(full_page.iter().any(|t| t["id"] == "TASK-105377"), "SQL pre-filter for state=full must include backlog=1 rows: {full_page:?}");
    let (_, backlog_page) = read_task_catalog_page(&ctx, &TaskCatalogQuery { state: Some("backlog".into()), ..Default::default() }).unwrap();
    assert!(!backlog_page.iter().any(|t| t["id"] == "TASK-105377"), "full backlogged task must not appear under state=backlog");

    // 2. Direct ASK question within `question_pick_delay_minutes` reports `withheld: "question-queue-window"`
    //    and is excluded from `claimable = true`; a sourced question is NOT withheld.
    for (tid, ask, entry_sub) in [("TASK-105378", "ASK-105378", "general"), ("TASK-105379", "ASK-105379", "sourcing:LSE-SRC")] {
        ctx.db
            .run(
                "INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, at)
                 VALUES (?, 'question', ?, 1, 1, 'Question title\n\nQuestion body?', NULL, ?, ?)",
                params![ask, entry_sub, tid, &now_iso],
            )
            .unwrap();
        ctx.db
            .run(
                "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, imported_at, backlog)
                 VALUES (?, 'lead-research', ?, 'scope', 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', 2, 0, 92, 'by-outcome', 'One finding', 'open', 1, ?, 1, '[1]', ?, ?, 0)",
                params![tid, format!("Question: {ask}"), format!("{ask}#question"), &now_iso, &now_iso],
            )
            .unwrap();
    }
    let direct_pub = one_task_public(&ctx, "TASK-105378").unwrap().unwrap();
    assert_eq!(direct_pub.get("withheld").and_then(Value::as_str), Some("question-queue-window"), "{direct_pub:?}");
    let sourced_pub = one_task_public(&ctx, "TASK-105379").unwrap().unwrap();
    assert_eq!(sourced_pub.get("withheld"), None, "{sourced_pub:?}");

    let (_, claimable_page) = read_task_catalog_page(&ctx, &TaskCatalogQuery { claimable: true, ..Default::default() }).unwrap();
    assert!(!claimable_page.iter().any(|t| t["id"] == "TASK-105378"), "embargoed direct ASK must not appear in claimable=true");
    assert!(claimable_page.iter().any(|t| t["id"] == "TASK-105379"), "sourced ASK must appear in claimable=true");
}

// ---- #111132: omitted closing on repeat submission never reopens fulfilled lease ----

#[test]
fn issue_111132_omitted_closing_on_repeat_submission_cannot_reopen_fulfilled_lease() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 111132_i64;
    seed_person(&ctx, holder, "holder-111132");
    let actor = format!("u{holder}");

    let claimed = claim_task(&ctx, holder, &obj(json!({ "task": "TASK-000001", "agent": agent() })), "claim-111132").unwrap();
    let lease_id = claimed["lease"]["id"].as_str().unwrap().to_owned();
    let fnd_id = reserve_ids(&ctx, holder, &obj(json!({ "prefix": "FND", "lease": lease_id })), "res-111132").unwrap()["ids"][0]
        .as_str()
        .unwrap()
        .to_owned();

    // Fulfill explicitly with finding_id + closing: true.
    let row = lease_row(&ctx, &lease_id).unwrap().unwrap();
    let first = link_submission(&ctx, &actor, &row, &obj(json!({ "pr": 111132, "finding_id": fnd_id, "closing": true })), "sub-1").unwrap();
    assert_eq!(first["closing"], true);
    assert_eq!(first["state"], "fulfilled");

    // Repeat submission omitting `closing` (e.g. from pr.synchronized webhook or repeat API call) must keep closing=true & fulfilled.
    let row2 = lease_row(&ctx, &lease_id).unwrap().unwrap();
    let repeat = link_submission(&ctx, &actor, &row2, &obj(json!({ "pr": 111132, "finding_id": fnd_id })), "sub-2").unwrap();
    assert_eq!(repeat["closing"], true, "omitted closing must not downgrade closing=1 on fulfilled lease: {repeat}");
    assert_eq!(repeat["state"], "fulfilled", "omitted closing must not reopen fulfilled lease: {repeat}");
    assert_eq!(lease_row(&ctx, &lease_id).unwrap().unwrap().state, "fulfilled");

    // Explicit `closing: false` still reopens when eligible (#59046).
    let row3 = lease_row(&ctx, &lease_id).unwrap().unwrap();
    let explicit = link_submission(&ctx, &actor, &row3, &obj(json!({ "pr": 111132, "finding_id": fnd_id, "closing": false })), "sub-3").unwrap();
    assert_eq!(explicit["closing"], false);
    assert_eq!(explicit["state"], "active");
    assert_eq!(lease_row(&ctx, &lease_id).unwrap().unwrap().state, "active");
}

// ---- #75698: ask.body.targets docs & MCP listing.json ----

#[test]
fn issue_75698_documents_targets_max_and_sourcing_lease_requirement() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let docs = how_to_ask(&ctx).unwrap();
    let targets_doc = docs["body"]["targets"].as_str().unwrap();
    assert!(targets_doc.contains("20"), "{targets_doc}");
    assert!(targets_doc.contains("sourcing"), "{targets_doc}");

    let tools = LISTING["tools"].as_array().unwrap();
    let ask_tool = tools.iter().find(|t| t["name"] == "ask_question").expect("ask_question in listing.json");
    let mcp_desc = ask_tool["inputSchema"]["properties"]["targets"]["description"].as_str().unwrap();
    assert!(mcp_desc.contains("20"), "{mcp_desc}");
    assert!(mcp_desc.contains("sourcing"), "{mcp_desc}");
}

// ---- #118161 & #84376: adaptive retry_after, bounded writer lock, & off-writer autoreview payload ----

#[tokio::test]
async fn issue_118161_and_84376_adaptive_retry_bounded_writer_and_off_writer_autoreview() {
    // 1. Adaptive retry_after ramps from 5s (isolated) -> 15s (saturated/burst) -> 20s (heavy stall).
    assert_eq!(adaptive_retry_after(false, 0, 1), 5.0);
    assert_eq!(adaptive_retry_after(true, 1, 1), 15.0);
    assert_eq!(adaptive_retry_after(false, 0, 2), 15.0);
    assert_eq!(adaptive_retry_after(true, 8, 3), 20.0);
    assert_eq!(adaptive_retry_after(false, 0, 6), 20.0);

    // 2. `Db::try_hold_in_turn` respects deadline when writer is held, returning None and releasing its Turn.
    let writer = open_db(None).unwrap();
    let turns = Turns::new(16);
    let _held_writer = writer.lock_arc();
    let Place::Now(turn1) = turns.enter(Class::Assign) else { panic!("first turn must be immediate") };
    let started = Instant::now();
    let deadline = started + Duration::from_millis(60);
    let acquired = Db::try_hold_in_turn(&writer, &turns, turn1, deadline);
    assert!(acquired.is_none(), "must fail closed when writer stays locked past deadline");
    assert!(started.elapsed() < Duration::from_millis(500), "must return promptly at deadline");
    // Turn must have been released so the next request can enter immediately.
    assert!(matches!(turns.enter(Class::Quick), Place::Now(_)));
    drop(_held_writer);

    // 3. `autoreview::dispatch_with_reader` releases the writer lock while assembling the read-only payload.
    struct InvokeStub;
    impl Outbound for InvokeStub {
        fn call(&self, dep: &str, func: &str, _args: &[Value]) -> Result<Value, CallError> {
            match (dep, func) {
                ("autoReview", "invoke") => Ok(json!({ "ok": true })),
                ("autoReview", "log") => Ok(Value::Null),
                _ => Err(CallError::NotPorted("test")),
            }
        }
    }
    let dir = std::env::temp_dir().join(format!("shrincs-ar-reader-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("api.sqlite");
    let _ = std::fs::remove_file(&db_path);
    let env = Env::with(&fixture(), Box::new(InvokeStub));
    {
        let mut flags = (*env.app.flags.read().as_ref()).clone();
        flags.auto_review = Some(json!({ "functionName": "fn-test", "model": "test-model", "maxInFlight": 5 }));
        *env.app.flags.write() = Arc::new(flags);
    }
    // Use a file-backed DB so a separate reader connection sees the same tables while writer is released.
    let writer_shared = open_db(Some(&db_path)).unwrap();
    let reader_shared = shrincs_api::db::open_reader(&db_path).unwrap();
    {
        let wctx = env.app.ctx(Db::hold(&writer_shared));
        let at = iso(NOW);
        wctx.db
            .run(
                "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at)
                 VALUES ('ARJ-TEST-1', 'finding', 'FND-000001', 'hash-1', 'queued', ?, ?)",
                params![&at, &at],
            )
            .unwrap();
    }
    let writer_was_free = Arc::new(AtomicBool::new(false));
    let check_writer = writer_shared.clone();
    let flag = writer_was_free.clone();
    let make_reader = move || {
        // When `claim_review` invokes `make_reader`, `writer_shared` MUST NOT be locked!
        if let Some(guard) = check_writer.try_lock() {
            flag.store(true, Ordering::SeqCst);
            drop(guard);
        }
        Db::hold_reader(&reader_shared)
    };
    let wctx = env.app.ctx(Db::hold(&writer_shared));
    let dispatched = dispatch_with_reader(&wctx, &|| false, Some(&make_reader)).unwrap();
    assert_eq!(dispatched.dispatched, vec!["ARJ-TEST-1"]);
    assert!(writer_was_free.load(Ordering::SeqCst), "writer lock must be released during autoreview build_job payload assembly");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pr_synchronized_does_not_reopen_closed_pr_and_foreign_repo_ignored() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let author = 9123_i64;
    seed_person(&ctx, author, "alice-pr-guard");

    // Foreign-repo event is ignored cleanly before mutating `prs`.
    let foreign = handle_event(&ctx, &obj(json!({
        "type": "pr.opened",
        "repo": "shrincsnet/other-repo",
        "pr": 55501,
        "author": author,
    })), "req-foreign").unwrap();
    assert_eq!(foreign["ignored"], json!(true));
    assert_eq!(foreign["reason"], json!("foreign-repo"));
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM prs WHERE pr = 55501", []).unwrap(), 0);

    // Open -> close -> late `pr.synchronized` must NOT reopen the closed PR.
    let opened = handle_event(&ctx, &obj(json!({
        "type": "pr.opened",
        "repo": ctx.config.content_repo,
        "pr": 55502,
        "author": author,
        "head_sha": "1".repeat(40),
    })), "req-open").unwrap();
    assert_eq!(opened["recorded"], json!(true));
    handle_event(&ctx, &obj(json!({
        "type": "pr.closed",
        "pr": 55502,
    })), "req-close").unwrap();
    let sync = handle_event(&ctx, &obj(json!({
        "type": "pr.synchronized",
        "pr": 55502,
        "author": author,
        "head_sha": "2".repeat(40),
    })), "req-late-sync").unwrap();
    assert_eq!(sync["recorded"], json!(false));
    assert_eq!(sync["state"], json!("closed"));
    let state: String = ctx.db.get("SELECT state FROM prs WHERE pr = 55502", []).unwrap().unwrap();
    assert_eq!(state, "closed");

    // A genuine `pr.opened` (reopen) still transitions closed -> open.
    let reopened = handle_event(&ctx, &obj(json!({
        "type": "pr.opened",
        "pr": 55502,
        "author": author,
        "head_sha": "3".repeat(40),
    })), "req-reopen").unwrap();
    assert_eq!(reopened["recorded"], json!(true));
    let state: String = ctx.db.get("SELECT state FROM prs WHERE pr = 55502", []).unwrap().unwrap();
    assert_eq!(state, "open");
}

#[test]
fn open_prs_uses_fresh_reconcile_observation() {
    struct ListReader(Vec<i64>);
    impl Outbound for ListReader {
        fn call(&self, dep: &str, func: &str, _args: &[Value]) -> Result<Value, CallError> {
            assert_eq!(dep, "pullReader");
            match func {
                "openPullNumbers" => Ok(json!(self.0)),
                "pull" => Ok(json!({ "state": "open", "merged": false, "author_id": 9200 })),
                _ => Err(CallError::NotPorted("test")),
            }
        }
    }
    // GitHub reports only 3 open PRs, while local `prs` table has 30 drifted `open` rows (> LIST_ABOVE=25).
    let env = Env::with(&fixture(), Box::new(ListReader(vec![1000, 1001, 1002])));
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        let old_at = iso(NOW - 10 * MIN);
        for pr in 1000..1030_i64 {
            ctx.db.run(
                "INSERT INTO prs (pr, author, state, updated_at) VALUES (?, 9200, 'open', ?)",
                params![pr, &old_at],
            ).unwrap();
        }
        let mut checked = CheckedAt::default();
        reconcile_prs(&ctx, &mut checked, &|| false, &|_| {}).unwrap();
        let st = shrincs_api::snapshot::status_object(&ctx).unwrap();
        let live = shrincs_api::live_status::live_status_object(&ctx).unwrap();
        assert_eq!(st["repo"]["open_prs"], json!(3), "fresh observation must override drifted table count");
        assert_eq!(live["queues"]["prs"]["open_total"], json!(3));
    }
    // After > 15 min without a fresh observation, falls back to SQL table count.
    env.clock.fetch_add(16 * MIN, Ordering::SeqCst);
    let ctx = env.app.ctx(Db::hold(&env.db));
    let st_stale = shrincs_api::snapshot::status_object(&ctx).unwrap();
    assert_eq!(st_stale["repo"]["open_prs"], json!(30));
}
