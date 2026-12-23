//! Tests for background `sweep_with_reader`, `refill_window_with_reader`, `replenish_with_reader`,
//! stale-plan revalidation, nested-tx fallback, and `issuable_questions_by_stratum` backlog inclusion.
mod common;

use common::{Env, Temp, hash_of_all_tables};
use serde_json::{Value, json};
use shrincs_api::{
    checker::loader,
    context::{ApiConfig, ApiSecrets, App, Content, DiskLoader, Flags},
    db::{Db, Shared, open_db, open_reader, params},
    leases::{sweep, sweep_with_reader},
    replenish::{issuable_questions_by_stratum, replenish_digests_with_reader, replenish_with_reader},
    tasks::import_repo,
    util::{Error, HOUR, MIN, iso},
    window::{refill_window_with_reader, task_window},
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicI64, Ordering},
};

fn file_backed_env(dir: &Temp, name: &str) -> (Arc<App>, Shared, Shared, Arc<AtomicI64>) {
    let path = dir.join(name);
    let writer = open_db(Some(&path)).unwrap();
    let reader = open_reader(&path).unwrap();
    let root = common::fixture();
    let content = Content {
        policy: loader::load_policy(common::checkout()).unwrap().into(),
        governance: loader::load_governance(&root).unwrap().into(),
        repo: Some(loader::load_repo(&root).unwrap().into()),
        repo_root: root.to_string_lossy().into(),
    };
    let clock = Arc::new(AtomicI64::new(common::NOW));
    let app = Arc::new(App::new(
        Box::new(common::Clock(clock.clone())),
        Box::new(common::Nobody),
        Box::new(DiskLoader),
        ApiConfig::default(),
        ApiSecrets {
            internal_hmac_key: "h".into(),
            address_hash_key: "a".into(),
            bot_request_key: "b".into(),
            ..Default::default()
        },
        Flags::default(),
        content,
    ));
    let ctx = app.ctx(Db::hold(&writer));
    import_repo(&ctx, "test-init", "system:import", None, false).unwrap();
    drop(ctx);
    (app, writer, reader, clock)
}

fn seed_sweep_scenario(db: &Db, now: i64) {
    let issued = iso(now - 10 * HOUR);
    let expired = iso(now - HOUR);
    let active_due = iso(now + 2 * HOUR);
    let hard_future = iso(now + 10 * HOUR);
    // Person + expired lease + stuck lease (no progress notes past release threshold) + healthy lease.
    db.run(
        "INSERT INTO people (id, login, tier, created_at, updated_at) VALUES (7001, 'p7001', 'T2', ?1, ?1)",
        [&issued],
    )
    .unwrap();
    db.run(
        "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES
         ('LSE-EXP-1',   'TASK-000001', 1, 7001, 'area-review',   '{}', ?1, ?1, ?2, ?4, 'active', ?1),
         ('LSE-STUCK-1', 'TASK-000002', 1, 7001, 'lead-research', '{}', ?1, ?3, ?3, ?4, 'active', ?1)",
        params![&issued, &expired, &active_due, &hard_future],
    )
    .unwrap();
    // Backlog lead-research tasks to trigger window promotion.
    for i in 1..=5 {
        db.run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
             VALUES (?1, 'lead-research', ?2, 'Scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'Lead', 'open', 0, ?3, ?3, 1)",
            params![format!("TASK-BK-{i:04}"), format!("Backlog question {i}"), &issued],
        )
        .unwrap();
    }
}

#[test]
fn inline_sweep_and_reader_planned_sweep_produce_identical_results() {
    let dir = Temp::new();
    let (app_a, writer_a, _reader_a, _) = file_backed_env(&dir, "inline.sqlite");
    let (app_b, writer_b, reader_b, _) = file_backed_env(&dir, "reader.sqlite");
    let now = common::NOW;
    seed_sweep_scenario(&Db::hold(&writer_a), now);
    seed_sweep_scenario(&Db::hold(&writer_b), now);

    let ctx_a = app_a.ctx(Db::hold(&writer_a));
    let swept_a = sweep(&ctx_a, now, Some("equiv-sweep")).unwrap();
    drop(ctx_a);

    let ctx_b = app_b.ctx(Db::hold(&writer_b));
    let make_reader = || Db::hold_reader(&reader_b);
    let swept_b = sweep_with_reader(&ctx_b, now, Some("equiv-sweep"), Some(&make_reader)).unwrap();
    assert!(ctx_b.db.released_duration() > std::time::Duration::ZERO || !swept_b.released.is_empty());
    drop(ctx_b);

    assert_eq!(swept_a.expired, swept_b.expired);
    assert_eq!(swept_a.released, swept_b.released);
    assert_eq!(
        hash_of_all_tables(&Db::hold(&writer_a)),
        hash_of_all_tables(&Db::hold(&writer_b)),
        "inline sweep and reader-planned sweep must produce byte-identical database tables and audit rows",
    );
}

#[test]
fn stale_plan_revalidation_protects_concurrently_mutated_rows() {
    let dir = Temp::new();

    // 1. Stuck lease gets a progress note after reader scan -> NOT released in writer tx.
    {
        let (app, writer, reader, _) = file_backed_env(&dir, "stale-stuck.sqlite");
        let now = common::NOW;
        seed_sweep_scenario(&Db::hold(&writer), now);
        let injected = AtomicBool::new(false);
        let writer_for_hook = writer.clone();
        let make_reader = || {
            let r = Db::hold_reader(&reader);
            // Force a snapshot read first, then sneak a progress note in on a separate connection after reader sees old state.
            let _ = r.count("SELECT COUNT(*) FROM leases", []);
            if !injected.swap(true, Ordering::SeqCst) {
                let path = dir.join("stale-stuck.sqlite");
                let conn = rusqlite::Connection::open(path).unwrap();
                conn.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
                conn.execute(
                    "INSERT INTO notes (lease, task, author, type, content, flags, at)
                     VALUES ('LSE-STUCK-1', 'TASK-000002', 7001, 'progress', 'Made real progress on counter analysis', '[]', ?)",
                    [iso(now - MIN)],
                )
                .unwrap();
                let _ = &writer_for_hook;
            }
            r
        };
        let ctx = app.ctx(Db::hold(&writer));
        let swept = sweep_with_reader(&ctx, now, Some("stale-stuck"), Some(&make_reader)).unwrap();
        assert!(
            !swept.released.contains(&"LSE-STUCK-1".to_owned()),
            "stuck lease with fresh progress note must not be released: {swept:?}",
        );
        assert_eq!(
            ctx.db.get::<String>("SELECT state FROM leases WHERE id = 'LSE-STUCK-1'", []).unwrap().as_deref(),
            Some("active"),
        );
    }

    // 2. Promoted task closed before writer apply -> audit `tasks` matches actual promoted rows only.
    {
        let (app, writer, reader, _) = file_backed_env(&dir, "stale-promote.sqlite");
        let now = common::NOW;
        let issued = iso(now - HOUR);
        {
            let db = Db::hold(&writer);
            for i in 1..=3 {
                db.run(
                    "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
                     VALUES (?1, 'lead-research', ?2, 'Scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'Lead', 'open', 0, ?3, ?3, 1)",
                    params![format!("TASK-PR-{i:04}"), format!("Promote candidate {i}"), &issued],
                )
                .unwrap();
            }
        }
        // Prime LastCheck.1 so `left_before == false` and reader path runs.
        {
            let ctx = app.ctx(Db::hold(&writer));
            refill_window_with_reader(&ctx, "prime", true, None).unwrap();
            // Reset all back to backlog=1 so next force call plans promotions on reader.
            ctx.db.run("UPDATE tasks SET backlog = 1 WHERE id LIKE 'TASK-PR-%'", []).unwrap();
        }
        let injected = AtomicBool::new(false);
        let make_reader = || {
            let r = Db::hold_reader(&reader);
            let _ = r.count("SELECT COUNT(*) FROM tasks", []);
            if !injected.swap(true, Ordering::SeqCst) {
                let conn = rusqlite::Connection::open(dir.join("stale-promote.sqlite")).unwrap();
                conn.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
                conn.execute("UPDATE tasks SET base_state = 'done' WHERE id = 'TASK-PR-0001'", []).unwrap();
            }
            r
        };
        let ctx = app.ctx(Db::hold(&writer));
        let res = refill_window_with_reader(&ctx, "stale-promote", true, Some(&make_reader)).unwrap();
        assert!(!res.promoted.contains(&"TASK-PR-0001".to_owned()), "closed task must not appear in promoted: {res:?}");
        assert!(res.promoted.contains(&"TASK-PR-0002".to_owned()));
        let audit_data: String = ctx
            .db
            .get("SELECT data FROM audit WHERE op = 'window.promote' AND request_id = 'stale-promote' ORDER BY seq DESC LIMIT 1", [])
            .unwrap()
            .unwrap();
        let v: Value = serde_json::from_str(&audit_data).unwrap();
        let audited: Vec<String> = v["tasks"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_owned()).collect();
        assert_eq!(audited, res.promoted);
    }

    // 3. Trimmed task gets an active lease before writer apply -> NOT demoted to backlog.
    {
        let (app, writer, reader, _) = file_backed_env(&dir, "stale-trim.sqlite");
        // Lower active_window.size to 1 so TRIM_ABOVE_SIZES (2) triggers trim on 4 tasks.
        {
            let mut c = app.content.write();
            let mut pol = c.policy.0.clone();
            pol["dispatch"]["active_window"]["enabled"] = json!(true);
            pol["dispatch"]["active_window"]["size"] = json!(1);
            pol["dispatch"]["active_window"]["refill_below"] = json!(1);
            pol["dispatch"]["active_window"]["kinds"] = json!(["lead-research"]);
            c.policy = Arc::new(shrincs_api::checker::policy::Policy(pol));
        }
        let now = common::NOW;
        let issued = iso(now - HOUR);
        {
            let ctx = app.ctx(Db::hold(&writer));
            // Prime LastCheck.1 first while only 1 task exists.
            refill_window_with_reader(&ctx, "prime-trim", true, None).unwrap();
            for i in 1..=5 {
                ctx.db.run(
                    "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
                     VALUES (?1, 'lead-research', ?2, 'Scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, ?3, 'by-outcome', 'Lead', 'open', 0, ?4, ?4, 0)",
                    params![format!("TASK-TR-{i:04}"), format!("Trim candidate {i}"), 60 - i, &issued],
                )
                .unwrap();
            }
        }
        let injected = AtomicBool::new(false);
        let make_reader = || {
            let r = Db::hold_reader(&reader);
            let _ = r.count("SELECT COUNT(*) FROM tasks", []);
            if !injected.swap(true, Ordering::SeqCst) {
                let conn = rusqlite::Connection::open(dir.join("stale-trim.sqlite")).unwrap();
                conn.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
                // Lowest priority task TASK-TR-0005 would be demoted, but gets an active lease concurrently!
                conn.execute(
                    "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
                     VALUES ('LSE-TRIM-SAVE', 'TASK-TR-0005', 1, 7001, 'lead-research', '{}', ?1, ?1, ?2, ?2, 'active', ?1)",
                    params![&issued, iso(now + 2 * HOUR)],
                )
                .unwrap();
            }
            r
        };
        let ctx = app.ctx(Db::hold(&writer));
        let res = refill_window_with_reader(&ctx, "stale-trim", true, Some(&make_reader)).unwrap();
        assert!(res.demoted > 0, "trim must still demote unheld tasks");
        let backlog: i64 = ctx.db.count("SELECT backlog FROM tasks WHERE id = 'TASK-TR-0005'", []).unwrap();
        assert_eq!(backlog, 0, "concurrently leased task must be protected from demotion");
    }

    // 4. Digest close gets an active lease before writer apply -> NOT closed.
    {
        let (app, writer, reader, _) = file_backed_env(&dir, "stale-digest.sqlite");
        // Disable auto_dispatch_digests so open digest task is planned for DIGEST_OFF close.
        {
            let mut c = app.content.write();
            let mut pol = c.policy.0.clone();
            pol["strata"]["synthesis"]["auto_dispatch_digests"] = json!(false);
            c.policy = Arc::new(shrincs_api::checker::policy::Policy(pol));
        }
        let now = common::NOW;
        let issued = iso(now - HOUR);
        {
            let db = Db::hold(&writer);
            db.run(
                "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, available_at, imported_at, backlog)
                 VALUES ('TASK-DIG-1', 'graph-curation', 'Digest shard', 'Scope', 1, '[]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 52, 'by-outcome', 'web/digests/DIG-1.md', 'open', 1, 'DIG-1#digest', ?1, ?1, 0)",
                [&issued],
            )
            .unwrap();
        }
        let injected = AtomicBool::new(false);
        let make_reader = || {
            let r = Db::hold_reader(&reader);
            let _ = r.count("SELECT COUNT(*) FROM tasks", []);
            if !injected.swap(true, Ordering::SeqCst) {
                let conn = rusqlite::Connection::open(dir.join("stale-digest.sqlite")).unwrap();
                conn.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
                conn.execute(
                    "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
                     VALUES ('LSE-DIG-1', 'TASK-DIG-1', 1, 7001, 'graph-curation', '{}', ?1, ?1, ?2, ?2, 'active', ?1)",
                    params![&issued, iso(now + 2 * HOUR)],
                )
                .unwrap();
            }
            r
        };
        let ctx = app.ctx(Db::hold(&writer));
        let res = replenish_digests_with_reader(&ctx, "stale-digest", Some(&make_reader)).unwrap();
        assert!(res.closed.is_empty(), "held digest task must not be closed: {res:?}");
        assert_eq!(
            ctx.db.get::<String>("SELECT base_state FROM tasks WHERE id = 'TASK-DIG-1'", []).unwrap().as_deref(),
            Some("open"),
        );
    }
}

#[test]
fn refill_window_with_reader_inside_tx_falls_back_inline_and_respects_rollback() {
    let dir = Temp::new();
    let (app, writer, reader, _) = file_backed_env(&dir, "nested-tx.sqlite");
    let now = common::NOW;
    let issued = iso(now - HOUR);
    {
        let db = Db::hold(&writer);
        db.run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
             VALUES ('TASK-ROLL-1', 'lead-research', 'Backlog rollback test', 'Scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'Lead', 'open', 0, ?1, ?1, 1)",
            [&issued],
        )
        .unwrap();
    }
    let make_reader = || Db::hold_reader(&reader);
    let ctx = app.ctx(Db::hold(&writer));
    // Run inside an outer transaction that rolls back: must NOT panic on released(), must roll back promotion and LastCheck!
    let rolled: Result<(), Error> = ctx.db.tx(|| {
        let r = refill_window_with_reader(&ctx, "tx-rollback", false, Some(&make_reader))?;
        assert!(r.ran && r.promoted.contains(&"TASK-ROLL-1".to_owned()));
        Err(Error::Internal("abort".into()))
    });
    assert!(rolled.is_err());
    assert_eq!(ctx.db.count("SELECT backlog FROM tasks WHERE id = 'TASK-ROLL-1'", []).unwrap(), 1);

    // Because LastCheck was rolled back via after_commit, a non-forced call at the exact same timestamp MUST run again!
    let committed = refill_window_with_reader(&ctx, "tx-commit", false, Some(&make_reader)).unwrap();
    assert!(committed.ran, "LastCheck must not have been poisoned by rolled-back tx");
    assert!(committed.promoted.contains(&"TASK-ROLL-1".to_owned()));
    assert_eq!(ctx.db.count("SELECT backlog FROM tasks WHERE id = 'TASK-ROLL-1'", []).unwrap(), 0);
}

#[test]
fn issuable_questions_by_stratum_counts_backlog_tasks() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    assert!(task_window(&ctx).enabled, "test expects active_window enabled");
    let before = issuable_questions_by_stratum(&ctx).unwrap();
    let before_cp = before.get("core-protocol").copied().unwrap_or(0);
    let at = iso(common::NOW);
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
             VALUES ('TASK-STRAT-BK-1', 'lead-research', 'Backlog core protocol question', 'Scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'Lead', 'open', 0, ?1, ?1, 1)",
            [&at],
        )
        .unwrap();
    let after = issuable_questions_by_stratum(&ctx).unwrap();
    let after_cp = after.get("core-protocol").copied().unwrap_or(0);
    assert_eq!(after_cp, before_cp + 1, "backlog tasks MUST be included in issuable_questions_by_stratum (kIYAjgeH5c_tHe7n/7)");
}

/// A sweep that began before an import put new content in force does not refill the window or the question pool on the writer with
/// the old content: that held the writer for 31.6 s (2026-12-23). The next sweep does it, planned on a reader.
#[test]
fn a_sweep_older_than_the_content_leaves_the_refills_to_the_next() {
    let dir = Temp::new();
    let (app, writer, reader, _) = file_backed_env(&dir, "swapped.sqlite");
    let now = common::NOW;
    seed_sweep_scenario(&Db::hold(&writer), now);
    let make_reader = || Db::hold_reader(&reader);
    {
        // As in `stale_plan_revalidation_protects_concurrently_mutated_rows`: the window's kinds are known, so it plans on a reader.
        let ctx = app.ctx(Db::hold(&writer));
        refill_window_with_reader(&ctx, "prime", true, None).unwrap();
        ctx.db.run("UPDATE tasks SET backlog = 1 WHERE id LIKE 'TASK-BK-%'", []).unwrap();
    }
    let old = app.ctx(Db::hold(&writer));
    // The import: the same policy, put in force anew.
    drop(old.replace_content(|c| c.policy = Arc::new((*c.policy).clone())));
    let before = hash_of_all_tables(&old.db);
    let window = refill_window_with_reader(&old, "old-window", true, Some(&make_reader)).unwrap();
    let pool = replenish_with_reader(&old, "old-replenish", true, Some(&make_reader)).unwrap();
    assert!(!window.ran && !pool.ran, "{window:?} {pool:?}");
    assert_eq!(hash_of_all_tables(&old.db), before, "nothing written with the old content");
    drop(old);
    let ctx = app.ctx(Db::hold(&writer));
    let window = refill_window_with_reader(&ctx, "new-window", true, Some(&make_reader)).unwrap();
    assert!(window.ran && !window.promoted.is_empty(), "{window:?}");
    assert!(replenish_with_reader(&ctx, "new-replenish", true, Some(&make_reader)).unwrap().ran);
}
