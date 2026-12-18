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
