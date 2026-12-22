//! Content-sync write-lock regression and micro-benchmark:
//! - pure repo/policy preparation off the writer gives the same rows as preparing inside the writer;
//! - follow-up synthesis, ledger settlement, tier refresh and a small incremental re-sync keep their exact semantics;
//! - the SQLite writer hold for an incremental re-sync is smaller when content sync prepares before `BEGIN IMMEDIATE`.
mod common;

use common::{Env, Temp, checkout, content_tree, hash_of_all_tables};
use serde_json::{Value, json};
use shrincs_api::{
    checker::{loader, model::{RecordFile, RepoContent}},
    context::Ctx,
    db::{Db, params},
    people::project_inputs,
    tasks::{ImportResult, import_repo, prepare_content_for_import},
};
use std::{
    path::Path,
    sync::Arc,
    time::Instant,
};

const FINDER: i64 = 9001;
const REVIEWER_A: i64 = 9101;
const REVIEWER_B: i64 = 9102;

fn add_person(env: &Env, id: i64, login: &str) {
    let db = Db::hold(&env.db);
    db.run(
        "INSERT INTO people (id, login, created_at, tier_inputs, updated_at)
         VALUES (?, ?, '2026-01-01T00:00:00Z', '{\"entry_bar_met\":true,\"account_age_days\":0,\"contributions\":0,\"distinct_months\":0,\"window_days\":365}', '2026-01-01T00:00:00Z')",
        params![id, login],
    )
    .unwrap();
}

/// Content v2: the fixture plus a reviewable finding (two independent valid medium reviews), one follow-up on it,
/// and one added repo task, written to disk so reloads and load_repo_after share the files.
fn content_v2(root: &Path) -> RepoContent {
    content_tree(root, Some("TASK-000900"));
    let finding_path = root.join("findings/FND-000001/finding.md");
    let text = std::fs::read_to_string(&finding_path).unwrap();
    let close = text.find("\n---\n").expect("finding front matter");
    let inserted = "\nfollow_ups:\n  - title: \"Can a restore reuse the one-time key after a restart?\"\n    question: \"Does restoring a signer backup and signing the same message reuse the one-time key?\"\n    targets: [SPC-state]";
    std::fs::write(&finding_path, format!("{}{inserted}\n{}", &text[..close], &text[close + 1..])).unwrap();
    let reviews = root.join("findings/FND-000001/reviews");
    std::fs::create_dir_all(&reviews).unwrap();
    for (id, reviewer) in [("REV-000001", REVIEWER_A), ("REV-000002", REVIEWER_B)] {
        std::fs::write(
            reviews.join(format!("{id}.md")),
            format!(
                "---\nid: {id}\ntype: review\nsubject: FND-000001\nauthors: [{reviewer}]\ncreated: \"2026-12-05\"\nverdict: valid\n\
                 severity_assessment: {{ level: medium }}\nreview_round: 1\n\
                 agent: {{ tool: fixture, model: fixture, autonomy: manual, operator_reviewed: true, protocol_version: \"0.1.0\" }}\n---\n\
                 Independent reproduction of the counter rollback.\n"
            ),
        )
        .unwrap();
    }
    loader::load_repo(root).unwrap()
}

fn import_into(env: &Env, root: &Path, repo: Arc<RepoContent>, prepare: bool) -> ImportResult {
    let policy = Arc::new(loader::load_policy(root).unwrap());
    if prepare {
        prepare_content_for_import(&repo, &policy);
    }
    let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy, root.to_string_lossy().into()));
    ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(repo), true)).unwrap()
}

fn result_tuple(r: ImportResult) -> (i64, i64, i64, i64, i64) {
    (r.imported, r.changed, r.retired, r.synthesized, r.ledger_posted)
}

fn assert_semantics(env: &Env) {
    let rows = |sql: &str| Db::hold(&env.db).all::<Value>(sql, []).unwrap();
    // Follow-up synthesis: one open synthetic lead-research task owned by the asker.
    let follow = rows("SELECT id, kind, base_state, synthetic, subject, subject_authors, parent_task FROM tasks WHERE subject = 'LEAD-auto-FND-000001-1'");
    assert_eq!(follow.len(), 1, "one follow-up task synthesized: {follow:?}");
    assert_eq!(follow[0]["kind"], "lead-research");
    assert_eq!(follow[0]["base_state"], "open");
    assert_eq!(follow[0]["synthetic"], 1);
    assert_eq!(follow[0]["subject_authors"], json!(format!("[{FINDER}]")));

    // Settlement: the accepted finding paid the finder and a positive ledger entry exists.
    let finding_rows = rows("SELECT person, centipoints, event FROM ledger WHERE event = 'finding-accepted' AND subject = 'FND-000001'");
    assert_eq!(finding_rows.len(), 1, "finding accepted entry: {finding_rows:?}");
    assert_eq!(finding_rows[0]["person"], FINDER);
    assert!(finding_rows[0]["centipoints"].as_i64().unwrap() > 0);

    // Tier refresh: the stored inputs agree with the single-person projection, and the finder is T2 (entry met, 1 output).
    let p = rows("SELECT tier, tier_inputs, tier_checked_at FROM people WHERE id = 9001");
    assert_eq!(p.len(), 1);
    let stored: Value = serde_json::from_str(p[0]["tier_inputs"].as_str().unwrap()).unwrap();
    {
        let ctx: Ctx = env.app.ctx(Db::hold(&env.db));
        let projected = project_inputs(&ctx, FINDER, common::NOW).unwrap().to_object();
        for (k, v) in projected {
            assert_eq!(stored.get(&k), Some(&v), "tier input {k}");
        }
    }
    assert_eq!(p[0]["tier"], "T2");
    assert!(p[0]["tier_checked_at"].is_string());
    // Sanity: the extra task landed.
    assert_eq!(rows("SELECT id FROM tasks WHERE id = 'TASK-000900'").len(), 1);
}

#[test]
fn prepared_and_unprepared_content_sync_write_the_same_rows_and_semantics() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    let (repo_a, repo_b) = (content_v2(&root), content_v2(&root));

    let (env_prepared, env_unprepared) = (Env::new(), Env::new());
    for env in [&env_prepared, &env_unprepared] {
        add_person(env, FINDER, "finder");
    }
    let a = import_into(&env_prepared, &root, Arc::new(repo_a), true);
    let b = import_into(&env_unprepared, &root, Arc::new(repo_b), false);
    assert_eq!(result_tuple(a), result_tuple(b));
    assert_eq!(a.imported, 1, "TASK-000900 imported");
    assert_eq!(a.retired, 0);
    assert!(a.synthesized >= 1, "follow-up task synthesized");
    assert!(a.ledger_posted >= 1, "accepted finding settled");

    let hash = |env: &Env| {
        let db = Db::hold(&env.db);
        hash_of_all_tables(&db)
    };
    assert_eq!(hash(&env_prepared), hash(&env_unprepared), "prepared and unprepared imports wrote different rows");
    assert_semantics(&env_prepared);
    assert_semantics(&env_unprepared);
}

#[test]
fn incremental_resync_of_a_small_delta_keeps_unchanged_rows_and_semantics() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    let env = Env::new();
    add_person(&env, FINDER, "finder");
    let v2 = Arc::new(content_v2(&root));
    let first = import_into(&env, &root, v2.clone(), true);
    assert!(first.imported >= 1);
    let before = Db::hold(&env.db).get::<(String, String)>("SELECT title, imported_at FROM tasks WHERE id = 'TASK-000001'", []).unwrap();

    // Small delta: add one more repo task file to the same content directory.
    let text = std::fs::read_to_string(checkout().join("rust-api/tests/fixtures/repo/tasks/TASK-000001.md")).unwrap();
    std::fs::write(root.join("tasks/TASK-000901.md"), text.replace("TASK-000001", "TASK-000901").replace("Area review of the signing state machine", "Incremental synced task")).unwrap();
    let policy = Arc::new(loader::load_policy(&root).unwrap());
    let v3 = Arc::new(loader::load_repo_after(&root, Some(v2.as_ref())).unwrap());
    prepare_content_for_import(&v3, &policy);
    let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy, root.to_string_lossy().into()));
    let before_audit = ctx.db.count("SELECT COUNT(*) AS n FROM audit", []).unwrap();
    let started = Instant::now();
    let second = ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(v3), true)).unwrap();
    let tx_ms = started.elapsed().as_secs_f64() * 1000.0;
    let after_audit = ctx.db.count("SELECT COUNT(*) AS n FROM audit", []).unwrap();
    assert_eq!(second.imported, 1, "only the new task imported");
    assert_eq!(second.changed, 0);
    assert_eq!(second.retired, 0);
    assert_eq!(second.ledger_posted, 0, "unchanged content settles nothing");
    assert_eq!(ctx.db.get::<(String, String)>("SELECT title, imported_at FROM tasks WHERE id = 'TASK-000001'", []).unwrap(), before);
    assert_eq!(ctx.db.get::<String>("SELECT title FROM tasks WHERE id = 'TASK-000901'", []).unwrap().as_deref(), Some("Incremental synced task"));
    // An unchanged full re-sync writes no audit entries at all (only TASK-000901's task.import was added).
    assert!(after_audit > before_audit, "the new task has its import audit entry");
    eprintln!("incremental_resync_tx_ms={tx_ms:.2} audit_delta={}", after_audit - before_audit);
    drop(ctx);
    assert_semantics(&env);
}

fn stress_repo(root: &Path, extra_tasks: usize, changed: bool) -> RepoContent {
    let mut repo = loader::load_repo(root).unwrap();
    let template = repo.tasks[0].clone();
    for i in 0..extra_tasks {
        let id = format!("TASK-{:06}", 10_000 + i);
        let mut data = template.data.clone();
        let title = if changed && i == 0 { "Changed stress task".to_string() } else { format!("Stress task {i}") };
        data["id"] = json!(id);
        data["title"] = json!(title);
        data["scope"] = json!(format!("Stress scope for task {i} with enough text to compile fields."));
        data["targets"] = json!(["SPC-state"]);
        data["pins"] = json!([{ "pin": "PIN-R0-bip", "path": "SHRINCS.md" }]);
        repo.tasks.push(Arc::new(RecordFile { path: format!("tasks/{id}.md"), data, body: String::new() }));
    }
    if changed {
        let id = format!("TASK-{:06}", 10_000 + extra_tasks);
        let mut data = template.data.clone();
        data["id"] = json!(id);
        data["title"] = json!("Added stress task");
        data["targets"] = json!(["SPC-state"]);
        data["pins"] = json!([{ "pin": "PIN-R0-bip", "path": "SHRINCS.md" }]);
        repo.tasks.push(Arc::new(RecordFile { path: format!("tasks/{id}.md"), data, body: String::new() }));
    }
    repo
}

/// Times the SQLite writer hold of the same incremental re-sync with content prepared before the writer is taken
/// (content sync's verify step) and unprepared (all pure repo work inside `BEGIN IMMEDIATE`).
#[test]
fn lock_hold_is_smaller_when_content_is_prepared_before_the_writer() {
    const TASKS: usize = 4_000;
    const LEDGER_ROWS: i64 = 20_000;
    const PEOPLE: i64 = 100;
    let tmp = Temp::new();
    let root = tmp.join("content");
    content_tree(&root, None);
    let policy = Arc::new(loader::load_policy(&root).unwrap());

    let (env_a, env_b) = (Env::new(), Env::new());
    // Identical baseline in both databases: fixture + 4000 repo tasks.
    let baseline = Arc::new(stress_repo(&root, TASKS, false));
    prepare_content_for_import(&baseline, &policy);
    for env in [&env_a, &env_b] {
        {
            let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy.clone(), root.to_string_lossy().into()));
            ctx.db.tx(|| import_repo(&ctx, "baseline", "system:import", Some(baseline.clone()), true)).unwrap();
        }
        // Stress the full-ledger tier refresh and settlement filter with non-settled ledger rows and people.
        let db = Db::hold(&env.db);
        db.tx(|| {
            for i in 0..PEOPLE {
                db.run("INSERT INTO people (id, login, created_at, updated_at) VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')", params![50_000 + i, format!("stress{i}")])?;
            }
            db.run(
                "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?)
                 INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at)
                 SELECT 1_000_000 + x, 50_000 + (x % ?), 10, 'answer-accepted', 'MIS-' || x, 'points-11', '2026-12-01T00:00:00Z' FROM c",
                params![LEDGER_ROWS, PEOPLE],
            )?;
            Ok(())
        }).unwrap();
    }

    // Same small delta in both: one task title changed and one task added.
    let run = |env: &Env, prepare: bool| -> (f64, ImportResult) {
        let repo = Arc::new(stress_repo(&root, TASKS, true));
        if prepare {
            prepare_content_for_import(&repo, &policy);
        }
        let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy.clone(), root.to_string_lossy().into()));
        let started = Instant::now();
        let result = ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(repo), true)).unwrap();
        (started.elapsed().as_secs_f64() * 1000.0, result)
    };
    let (prepared_ms, prepared) = run(&env_a, true);
    let (unprepared_ms, unprepared) = run(&env_b, false);
    assert_eq!(result_tuple(prepared), result_tuple(unprepared));
    assert_eq!(prepared.imported, 1);
    assert_eq!(prepared.changed, 0, "a title edit is not a base-state change");
    for env in [&env_a, &env_b] {
        assert_eq!(
            Db::hold(&env.db).get::<String>("SELECT title FROM tasks WHERE id = 'TASK-010000'", []).unwrap().as_deref(),
            Some("Changed stress task"),
        );
    }
    assert_eq!(
        hash_of_all_tables(&Db::hold(&env_a.db)),
        hash_of_all_tables(&Db::hold(&env_b.db)),
        "prepared and unprepared stress imports must produce identical database state",
    );
    eprintln!(
        "content_sync_lock benchmark: tasks={} ledger_rows={} people={} prepared_tx_ms={prepared_ms:.2} unprepared_tx_ms={unprepared_ms:.2} reduction={:.1}%",
        TASKS + 4, LEDGER_ROWS + 100, PEOPLE,
        100.0 * (1.0 - prepared_ms / unprepared_ms.max(f64::MIN_POSITIVE)),
    );
}

#[test]
fn rolled_back_import_does_not_poison_settlement_cache() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    let repo = Arc::new(content_v2(&root));
    let policy = Arc::new(loader::load_policy(&root).unwrap());
    prepare_content_for_import(&repo, &policy);

    let env = Env::new();
    add_person(&env, FINDER, "finder");

    // Simulate a content-sync transaction that succeeds through settle_ledger and then rolls back (e.g., rename error).
    {
        let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy.clone(), root.to_string_lossy().into()));
        let aborted: Result<(), shrincs_api::util::Error> = ctx.db.tx(|| {
            let r = import_repo(&ctx, "content-sync", "system:content-sync", Some(repo.clone()), true)?;
            assert!(r.ledger_posted >= 1);
            Err(shrincs_api::util::Error::Internal("simulated publish failure".into()))
        });
        assert!(aborted.is_err());
    }
    assert_eq!(Db::hold(&env.db).count("SELECT COUNT(*) FROM ledger WHERE subject = 'FND-000001'", []).unwrap(), 0);

    // Retry the exact same prepared import: the settlement cache must NOT have retained the rolled-back digest.
    let retry = import_into(&env, &root, repo, true);
    assert!(retry.ledger_posted >= 1, "retry after rollback must still post settlement entries");
    assert_semantics(&env);
}

/// An unchanged re-import after unrelated ledger traffic writes nothing: the settlement cache key ignores
/// unrelated ledger events, and the tier refresh recomputes no unchanged person.
#[test]
fn unchanged_resync_after_unrelated_ledger_events_writes_nothing() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    let env = Env::new();
    add_person(&env, FINDER, "finder");
    let repo = Arc::new(content_v2(&root));
    let first = import_into(&env, &root, repo.clone(), true);
    assert!(first.ledger_posted >= 1);
    // Unrelated ledger events for a person that does not exist: neither settlement nor any tier can change.
    {
        let db = Db::hold(&env.db);
        db.tx(|| {
            db.run(
                "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500)
                 INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at)
                 SELECT 1_000_000 + x, 999_999, 10, 'question-posted', 'LEAD-UNRELATED-' || x, 'points-11', '2026-12-01T00:00:00Z' FROM c", [],
            )?;
            Ok(())
        }).unwrap();
    }
    let before = hash_of_all_tables(&Db::hold(&env.db));
    let second = import_into(&env, &root, repo, true);
    assert_eq!(result_tuple(second), (0, 0, 0, 0, 0), "unchanged sync must post nothing");
    assert_eq!(hash_of_all_tables(&Db::hold(&env.db)), before, "unchanged sync must write no rows");
}

/// A settled ledger row added outside the content import invalidates the cached settlement key and is reconciled;
/// a rollback never poisons the key or the per-person tier projection.
#[test]
fn settlement_and_tier_caches_reconcile_and_roll_back_cleanly() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    let env = Env::new();
    add_person(&env, FINDER, "finder");
    let repo = Arc::new(content_v2(&root));
    let first = import_into(&env, &root, repo.clone(), true);
    assert!(first.ledger_posted >= 1);
    // Seed the settlement cache with a completed import.
    assert_eq!(result_tuple(import_into(&env, &root, repo.clone(), true)), (0, 0, 0, 0, 0));
    let settled_before = Db::hold(&env.db).count("SELECT COUNT(*) FROM ledger WHERE subject = 'FND-000001'", []).unwrap();

    // A manual settled entry (wrong amount) makes the cached key stale on the next import; reconciliation adjusts it.
    {
        let db = Db::hold(&env.db);
        db.tx(|| {
            db.run(
                "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at)
                 VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM ledger), ?, 1, 'finding-accepted', 'FND-000001', 'points-11', '2026-12-05T00:00:00Z')",
                [FINDER],
            )?;
            Ok(())
        }).unwrap();
    }
    let reconciled = import_into(&env, &root, repo.clone(), true);
    assert!(reconciled.ledger_posted >= 1, "a new settled ledger row must invalidate the settlement cache");
    assert!(Db::hold(&env.db).count("SELECT COUNT(*) FROM ledger WHERE subject = 'FND-000001'", []).unwrap() > settled_before);

    // Tier projection: add an accepted ledger row, then run a refresh inside a rolled-back transaction and reuse the
    // exact same seq for a different row. The rolled-back row must not leak through the ledger watermark cache.
    let person_row = |env: &Env| Db::hold(&env.db).get::<(String, String)>("SELECT tier, tier_inputs FROM people WHERE id = ?", [FINDER]).unwrap().unwrap();
    let before_rollback = {
        {
            let ctx = env.app.ctx(Db::hold(&env.db));
            ctx.db.tx(|| {
                ctx.db.run(
                    "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at)
                     VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM ledger), ?, 70, 'answer-accepted', 'MIS-ROLLBACK', 'points-11', '2026-12-05T00:00:00Z')",
                    [FINDER],
                )?;
                shrincs_api::people::refresh_all_tiers(&ctx, "rollback-test")?;
                shrincs_api::util::fail::<()>(shrincs_api::util::Category::InvalidInput, "boom")
            }).unwrap_err();
        }
        person_row(&env)
    };
    let after = {
        {
            let ctx = env.app.ctx(Db::hold(&env.db));
            ctx.db.run(
                "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at)
                 VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM ledger), ?, 30, 'answer-accepted', 'MIS-AFTER', 'points-11', '2026-12-05T00:00:00Z')",
                [FINDER],
            ).unwrap();
            shrincs_api::people::refresh_all_tiers(&ctx, "after-rollback").unwrap();
        }
        person_row(&env)
    };
    let stored: Value = serde_json::from_str(&after.1).unwrap();
    let prior: Value = serde_json::from_str(&before_rollback.1).unwrap();
    assert_eq!(stored["centipoints"].as_f64().unwrap() - prior["centipoints"].as_f64().unwrap(), 30.0, "only the committed 30cp row counts, not the rolled-back 70cp row");
}

fn env_usize(k: &str, d: usize) -> usize {
    std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d)
}

/// Synthetic production-scale unchanged re-import benchmark (`--ignored --nocapture`).
#[test]
#[ignore = "production-scale profiler"]
fn profile_unchanged_import_at_scale() {
    let tasks_n = env_usize("P_TASKS", 65_000);
    let findings_n = env_usize("P_FINDINGS", 4_000);
    let nodes_n = env_usize("P_NODES", 30_000);
    let graveyard_n = env_usize("P_GRAVEYARD", 22_000);
    let ledger_n: i64 = env_usize("P_LEDGER", 247_000) as i64;
    let audit_n: i64 = env_usize("P_AUDIT", 1_500_000) as i64;
    let people_n: i64 = env_usize("P_PEOPLE", 200) as i64;
    let designations_n: i64 = env_usize("P_DESIGNATIONS", 20_000) as i64;
    let tmp = Temp::new();
    let root = tmp.join("content");
    let base = content_v2(&root);
    let policy = Arc::new(loader::load_policy(&root).unwrap());
    let template_task = base.tasks[0].clone();
    let template_finding = base.findings[0].clone();
    let mut repo = base;
    for i in 0..tasks_n {
        let id = format!("TASK-{:06}", 100_000 + i);
        let mut data = template_task.data.clone();
        data["id"] = json!(id);
        data["title"] = json!(format!("Stress task {i}"));
        data["scope"] = json!("Stress scope for a task with enough text to compile fields.");
        data["targets"] = json!(["SPC-state"]);
        data["pins"] = json!([{ "pin": "PIN-R0-bip", "path": "SHRINCS.md" }]);
        repo.tasks.push(Arc::new(RecordFile { path: format!("tasks/{id}.md"), data, body: String::new() }));
    }
    for i in 0..findings_n {
        let n = 100_000 + i;
        let id = format!("FND-{n:06}");
        let mut fdata = template_finding.finding.data.clone();
        fdata["id"] = json!(id);
        fdata["title"] = json!(format!("Stress finding {i}"));
        if let Some(o) = fdata.as_object_mut() { o.remove("task"); o.remove("lease"); }
        let finding = Arc::new(RecordFile { path: format!("findings/{id}/finding.md"), data: fdata, body: "Body.".into() });
        let mut reviews = Vec::new();
        for (j, r) in template_finding.reviews.iter().enumerate() {
            let rid = format!("REV-{:06}", 200_000 + i * 2 + j);
            let mut rdata = r.data.clone();
            rdata["id"] = json!(rid);
            rdata["subject"] = json!(id);
            rdata["authors"] = json!([9100 + (i as i64 * 2 + j as i64) % 50]);
            reviews.push(Arc::new(RecordFile { path: format!("findings/{id}/reviews/{rid}.md"), data: rdata, body: r.body.clone() }));
        }
        repo.findings.push(shrincs_api::checker::model::FindingBundle { dir: format!("findings/{id}"), finding, reviews, decisions: vec![], withdrawal: None, evidence: vec![] });
    }
    for i in 0..nodes_n {
        let id = format!("SPC-{i:06}");
        let data = json!({ "id": id, "type": "spec", "title": format!("Node {i}"), "baseline": "R0", "created": "2026-12-01", "authors": [1] });
        repo.nodes.push(Arc::new(RecordFile { path: format!("graph/spec/{id}.md"), data, body: String::new() }));
    }
    for i in 0..graveyard_n {
        let id = format!("GRV-{:06}", 100_000 + i);
        let data = json!({ "id": id, "type": "graveyard", "kind": "null-result", "title": format!("Null {i}"), "baseline": "R0", "created": "2026-12-01", "authors": [1] });
        repo.graveyard.push(Arc::new(RecordFile { path: format!("graveyard/{id}.md"), data, body: String::new() }));
    }
    // Initialize a fresh app-facing env but replace content with synthetic repo.
    let env = Env::new();
    if env_usize("P_AUTO_REVIEW", 1) == 1 {
        let mut f = (**env.app.flags.read()).clone();
        f.auto_review = Some(json!({ "model": "fixture", "limits": {} }));
        *env.app.flags.write() = f.into();
    }
    // Add people and rows before the baseline import? people needed for accepted findings.
    {
        let db = Db::hold(&env.db);
        db.tx(|| {
            for i in 0..people_n {
                db.run("INSERT OR IGNORE INTO people (id, login, created_at, updated_at) VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')", params![10_000 + i, format!("p{i}")])?;
            }
            Ok(())
        }).unwrap();
    }
    let repo = Arc::new(repo);
    prepare_content_for_import(&repo, &policy);
    let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy.clone(), root.to_string_lossy().into()));
    let t = Instant::now();
    let first = ctx.db.tx(|| import_repo(&ctx, "baseline", "system:import", Some(repo.clone()), true)).unwrap();
    eprintln!("PROFILE baseline_ms={} {:?}", t.elapsed().as_millis(), result_tuple(first));
    drop(ctx);
    // Add bulk unrelated rows: ledger, audit, review history, designations.
    let db = Db::hold(&env.db);
    db.tx(|| {
        db.run(
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?)
             INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at)
             SELECT 1_000_000 + x, 10000 + (x % ?), 10, 'answer-accepted', 'MIS-' || x, 'points-11', '2026-12-01T00:00:00Z' FROM c",
            params![ledger_n, people_n],
        )?;
        db.run(
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?)
             INSERT INTO audit (seq, at, actor, op, object, reason, request_id, data, prev_hash, hash)
             SELECT 1_000_000 + x, '2026-12-01T00:00:00Z', 'u1', CASE WHEN x % 10 = 0 THEN 'auto-review.designate' ELSE 'lease.claim' END,
                    'OBJ-' || x, NULL, 'req-' || x, NULL, 'p', 'h' FROM c",
            params![audit_n],
        )?;
        db.run(
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?)
             INSERT OR IGNORE INTO review_history (reviewer, author, subject, at, matched, violation, source)
             SELECT 10000 + (x % ?), 10000 + ((x + 1) % ?), 'SUB-' || x, '2026-12-01T00:00:00.000Z', NULL, 0, 'repo' FROM c",
            params![50_000, people_n, people_n],
        )?;
        Ok(())
    }).unwrap();
    drop(db);
    for i in 0..designations_n {
        let obj = if i % 2 == 0 { format!("FND-{:06}", 100_000 + (i as usize % findings_n.max(1))) } else { format!("SPC-{:06}", (i as usize) % nodes_n.max(1)) };
        let db = Db::hold(&env.db);
        db.run(
            "INSERT OR REPLACE INTO designations (object, kind, job, content_hash, verdict, severity, confidence, citations, reasoning, model, cost_micros, effect, at, proof_related)
             VALUES (?, 'finding', 'ARJ-x', 'h', 'valid', 'medium', 0.8, '[]', ?, 'm', 1, 'decides', '2026-12-01T00:00:00Z', 0)",
            params![obj, "x".repeat(2000)],
        ).unwrap();
    }
    // Warm pass: unchanged content with the bulk rows present, so the settlement cache is populated.
    {
        let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy.clone(), root.to_string_lossy().into()));
        let t = Instant::now();
        let warm = ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(repo.clone()), true)).unwrap();
        eprintln!("PROFILE warm_ms={} {:?}", t.elapsed().as_millis(), result_tuple(warm));
    }
    // Measured pass: unchanged content, like content-sync with imported=0 on production.
    let ctx = env.app.ctx(Db::hold(&env.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy.clone(), root.to_string_lossy().into()));
    let t = Instant::now();
    let second = ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(repo.clone()), true)).unwrap();
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    eprintln!("PROFILE unchanged_ms={ms:.1} {:?}", result_tuple(second));
    drop(ctx);
}

#[test]
fn prepared_governance_import_matches_and_swapped_repo_drops_with_zero_cache_pins() {
    let dir = Temp::new();
    let root = dir.join("content");
    let repo_a = Arc::new(content_v2(&root));
    let policy_a = Arc::new(loader::load_policy(&root).unwrap());
    let gov_a = Arc::new(loader::load_governance(&root).unwrap());

    // 1. `import_repo_prepared` with preloaded governance matches `import_repo` table-for-table.
    let env_plain = Env::new();
    let env_prep = Env::new();
    for env in [&env_plain, &env_prep] {
        add_person(env, FINDER, "finder");
        add_person(env, REVIEWER_A, "rev-a");
        add_person(env, REVIEWER_B, "rev-b");
    }
    let res_plain = {
        let ctx = env_plain.app.ctx(Db::hold(&env_plain.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy_a.clone(), root.to_string_lossy().into()));
        ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(repo_a.clone()), true)).unwrap()
    };
    let res_prep = {
        let repo_p = Arc::new(loader::load_repo(&root).unwrap());
        prepare_content_for_import(&repo_p, &policy_a);
        let ctx = env_prep.app.ctx(Db::hold(&env_prep.db)).staged().replace_content(|c| (c.policy, c.repo_root) = (policy_a.clone(), root.to_string_lossy().into()));
        ctx.db.tx(|| shrincs_api::tasks::import_repo_prepared(&ctx, "content-sync", "system:content-sync", Some(repo_p), Some(gov_a.clone()), true)).unwrap()
    };
    assert_eq!(result_tuple(res_plain), result_tuple(res_prep));
    assert_eq!(hash_of_all_tables(&Db::hold(&env_plain.db)), hash_of_all_tables(&Db::hold(&env_prep.db)));

    // 2. Populate process caches referencing repo_v1, swap to repo_v2 via App::publish, and verify old Arc drops to 0.
    let env = Env::new();
    shrincs_api::links::watch(&env.app, &env.db, |_| {});
    let weak_v1 = {
        let v1 = Arc::new(loader::load_repo(&root).unwrap());
        let weak = Arc::downgrade(&v1);
        {
            let ctx = env.app.ctx(Db::hold(&env.db)).staged();
            env.app.publish(&ctx.db, || {
                let ctx = &ctx.replace_content(|c| (c.policy, c.governance, c.repo, c.repo_root) = (policy_a.clone(), gov_a.clone(), Some(v1.clone()), root.to_string_lossy().into()));
                let entry = shrincs_api::audit::append_audit(ctx, shrincs_api::audit::AuditInput {
                    at: ctx.now_iso(), actor: "system:test".into(), op: "content.sync", object: "v1".into(),
                    new_state: Some("imported".into()), request_id: "r1".into(), ..Default::default()
                })?;
                Ok(((), ctx.content(), entry.seq))
            }).unwrap();
        }
        // Warm process caches against v1.
        {
            let ctx = env.app.ctx(Db::hold(&env.db));
            let _ = shrincs_api::leases::prepare_lease_atlas(&ctx).unwrap();
            shrincs_api::replenish::prepare_digest_atlas(&ctx, None).unwrap();
            let _ = shrincs_api::links::kept(&ctx).unwrap();
            let _ = shrincs_api::issue_map::check_task_claimability(&ctx, "TASK-000001", &shrincs_api::issue_map::CallerFilterInput::default(), None).unwrap();
            let _ = shrincs_api::snapshot::last_signed_protocol_version(&ctx).unwrap();
        }
        drop(v1);
        weak
    };
    assert!(weak_v1.strong_count() >= 1, "v1 is active in App::content");

    // Publish v2 into App::content: weak_v1 must drop to 0 with no process cache retaining it!
    let v2 = Arc::new(loader::load_repo(&root).unwrap());
    {
        let ctx = env.app.ctx(Db::hold(&env.db)).staged();
        env.app.publish(&ctx.db, || {
            let ctx = &ctx.replace_content(|c| (c.policy, c.governance, c.repo, c.repo_root) = (policy_a.clone(), gov_a.clone(), Some(v2.clone()), root.to_string_lossy().into()));
            let entry = shrincs_api::audit::append_audit(ctx, shrincs_api::audit::AuditInput {
                at: ctx.now_iso(), actor: "system:test".into(), op: "content.sync", object: "v2".into(),
                new_state: Some("imported".into()), request_id: "r2".into(), ..Default::default()
            })?;
            Ok(((), ctx.content(), entry.seq))
        }).unwrap();
    }
    // The replaced content is dropped on a thread of its own, off the writer (`drop_later`): wait for it.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while weak_v1.strong_count() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(weak_v1.strong_count(), 0, "old RepoContent must not be pinned by any process cache after publish");
}

#[test]
fn shared_atlas_cache_is_single_flight_zero_pin_policy_aware_and_lazy_built_at() {
    use shrincs_api::{
        atlas_cache::drop_stale_atlas,
        checker::policy::Policy,
        latch::MakingHook,
        leases::{claim_task, lease_atlas_ready, prepare_lease_atlas},
        replenish::{digest_atlas_ready, prepare_digest_atlas},
        util::{MIN, iso},
    };
    use std::sync::{
        Barrier,
        atomic::{AtomicUsize, Ordering},
    };

    let dir = Temp::new();
    let root = dir.join("content");
    let v1 = Arc::new(content_v2(&root));
    let policy_v1 = Arc::new(loader::load_policy(&root).unwrap());
    let gov_v1 = Arc::new(loader::load_governance(&root).unwrap());

    // 1. Concurrent prepare_lease_atlas + prepare_digest_atlas share 1 build and return Arc::ptr_eq.
    let db_path = dir.join("shared-atlas.sqlite");
    let writer = shrincs_api::db::open_db(Some(&db_path)).unwrap();
    let reader_a = shrincs_api::db::open_reader(&db_path).unwrap();
    let reader_b = shrincs_api::db::open_reader(&db_path).unwrap();
    let mut env = Env::new();
    env.db = writer.clone();
    {
        let mut c = env.app.content.write();
        c.policy = policy_v1.clone();
        c.governance = gov_v1.clone();
        c.repo = Some(v1.clone());
        c.repo_root = root.to_string_lossy().into();
    }
    {
        let ctx = env.app.ctx(Db::hold(&writer));
        import_repo(&ctx, "init", "system:import", Some(v1.clone()), false).unwrap();
    }
    let builds = Arc::new(AtomicUsize::new(0));
    let b_hook = builds.clone();
    let hook = env.app.state.get(MakingHook::default);
    let _ = hook.0.set(Box::new(move |name| {
        if name == "knowledge-atlas" {
            b_hook.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
    }));

    let barrier = Arc::new(Barrier::new(2));
    let (app_a, app_b) = (env.app.clone(), env.app.clone());
    let (bar_a, bar_b) = (barrier.clone(), barrier.clone());
    let t_lease = std::thread::spawn(move || {
        let ctx = app_a.ctx(Db::hold_reader(&reader_a));
        bar_a.wait();
        prepare_lease_atlas(&ctx).unwrap().unwrap()
    });
    let t_digest = std::thread::spawn(move || {
        let ctx = app_b.ctx(Db::hold_reader(&reader_b));
        bar_b.wait();
        prepare_digest_atlas(&ctx, None).unwrap();
        prepare_lease_atlas(&ctx).unwrap().unwrap()
    });
    let atlas_a = t_lease.join().unwrap();
    let atlas_b = t_digest.join().unwrap();
    assert!(Arc::ptr_eq(&atlas_a, &atlas_b), "lease and digest must share one KnowledgeAtlas");
    assert_eq!(builds.load(Ordering::SeqCst), 1, "concurrent callers must build atlas once");

    // 2. Lazy built_at preserved when digest/prepare built before lease: advancing clock before first claim stamps lease time.
    let lease_time = common::NOW + 10 * MIN;
    env.clock.store(lease_time, Ordering::SeqCst);
    add_person(&env, 88_001, "atlas-claimer");
    {
        let ctx = env.app.ctx(Db::hold(&writer));
        ctx.db.run(
            "UPDATE people SET tier = 'T2', capability = '{\"tools\":[\"python\",\"rust\"],\"tracks\":[\"cryptography\",\"engineering\",\"general\"]}' WHERE id = 88001",
            [],
        ).unwrap();
        let body = json!({ "task": "TASK-000001", "agent": { "tool": "cc", "model": "m1", "autonomy": "supervised", "operator_reviewed": true, "protocol_version": "0.1.0" } });
        let pkt = claim_task(&ctx, 88_001, body.as_object().unwrap(), "atlas-claim-1").unwrap();
        assert_eq!(
            pkt["knowledge_context"]["snapshot"]["built_at"].as_str(),
            Some(iso(lease_time).as_str()),
            "first lease read after prepare/digest must stamp built_at lazily at lease time",
        );
        assert_eq!(builds.load(Ordering::SeqCst), 1, "claim must reuse prepared atlas without rebuilding");
    }

    // 3. Same-timestamp verdict update invalidates via DesignationVersion checksum.
    {
        let ctx = env.app.ctx(Db::hold(&writer));
        let ts = "2026-12-10T12:00:00Z";
        ctx.db.run(
            "INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, citations, reasoning, model, cost_micros, effect, at, proof_related)
             VALUES ('FND-000001', 'finding', 'ARJ-1', 'h', 'accept', 'medium', 0.9, '[]', 'r', 'm', 1, 'decides', ?, 0)",
            [ts],
        ).unwrap();
        assert!(!lease_atlas_ready(&ctx).unwrap());
        let a1 = prepare_lease_atlas(&ctx).unwrap().unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 2);
        // Mutate verdict with IDENTICAL timestamp and length (`accept` -> `refute`, both 6 chars!).
        ctx.db.run("UPDATE designations SET verdict = 'refute' WHERE object = 'FND-000001'", []).unwrap();
        assert!(!lease_atlas_ready(&ctx).unwrap(), "same-timestamp same-length verdict edit must invalidate via checksum");
        let a2 = prepare_lease_atlas(&ctx).unwrap().unwrap();
        assert!(!Arc::ptr_eq(&a1, &a2));
        assert_eq!(builds.load(Ordering::SeqCst), 3);
    }

    // 4. Policy-only swap (mutating strata) invalidates shared atlas.
    {
        let mut pol_v2 = policy_v1.0.clone();
        pol_v2["strata"]["version"] = json!("strata-swapped-test");
        env.app.content.write().policy = Arc::new(Policy(pol_v2));
        let ctx = env.app.ctx(Db::hold(&writer));
        assert!(!lease_atlas_ready(&ctx).unwrap(), "strata policy swap must invalidate atlas");
        assert!(!digest_atlas_ready(&ctx).unwrap() || !ctx.policy.on(&["strata", "synthesis", "auto_dispatch_digests"]));
        let _ = prepare_lease_atlas(&ctx).unwrap().unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 4);
    }

    // 5. Content publish + drop_stale_atlas releases old RepoContent with zero strong pins.
    let weak_v1 = Arc::downgrade(&v1);
    drop(atlas_a);
    drop(atlas_b);
    drop(v1);
    let v2 = Arc::new(loader::load_repo(&root).unwrap());
    {
        let ctx = env.app.ctx(Db::hold(&writer)).staged();
        env.app.publish(&ctx.db, || {
            let ctx = &ctx.replace_content(|c| (c.policy, c.governance, c.repo, c.repo_root) = (policy_v1.clone(), gov_v1.clone(), Some(v2.clone()), root.to_string_lossy().into()));
            let entry = shrincs_api::audit::append_audit(ctx, shrincs_api::audit::AuditInput {
                at: ctx.now_iso(), actor: "system:test".into(), op: "content.sync", object: "v2-atlas".into(),
                new_state: Some("imported".into()), request_id: "r-atlas".into(), ..Default::default()
            })?;
            Ok(((), ctx.content(), entry.seq))
        }).unwrap();
    }
    drop_stale_atlas(&env.app);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while weak_v1.strong_count() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(weak_v1.strong_count(), 0, "shared atlas cache must hold zero strong RepoContent pins after publish + drop_stale_atlas");
}
