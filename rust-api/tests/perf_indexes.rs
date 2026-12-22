//! Verification of migration v31 SQLite indexes, EXPLAIN QUERY PLAN plans, sargable outage_grace cleanup,
//! and lease_reservations cleanup.
mod common;

use common::Env;
use shrincs_api::{
    db::{Db, open_db, params},
    leases::sweep,
    migrations::MIGRATIONS,
    util::{DAY, HOUR, iso},
};

fn explain(db: &Db, sql: &str) -> Vec<String> {
    db.all::<(i64, i64, i64, String)>(&format!("EXPLAIN QUERY PLAN {sql}"), [])
        .unwrap_or_else(|e| panic!("EXPLAIN failed for `{sql}`: {e:?}"))
        .into_iter()
        .map(|(_, _, _, detail)| detail)
        .collect()
}

#[test]
fn v31_indexes_exist_and_query_plans_use_them() {
    assert_eq!(MIGRATIONS.len(), 31);
    let shared = open_db(None).unwrap();
    let db = Db::hold(&shared);
    assert_eq!(db.count("SELECT version FROM schema_version", []).unwrap(), 31);

    let expected_indexes = [
        "leases_issued_at",
        "submissions_at",
        "merges_merged_at",
        "auto_review_jobs_done_updated",
        "auto_review_jobs_dispatched_updated",
        "auto_review_jobs_queued_created",
        "intake_state_received_at",
        "reports_state_at",
        "designations_provisional",
        "designations_prover_unverified",
        "lease_reservations_ended",
        // Existing index preserved for rollback safety and live_status GROUP BY / queued MIN.
        "auto_review_jobs_state",
    ];
    for idx in expected_indexes {
        assert!(
            db.exists("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", [idx]).unwrap(),
            "missing expected index `{idx}`",
        );
    }

    let cases = [
        ("leases_issued_at", "SELECT issued_at FROM leases WHERE issued_at >= '2026-12-01T00:00:00Z'"),
        ("submissions_at", "SELECT at FROM submissions WHERE at >= '2026-12-01T00:00:00Z'"),
        ("merges_merged_at", "SELECT merged_at FROM merges WHERE merged_at >= '2026-12-01T00:00:00Z'"),
        (
            "auto_review_jobs_done_updated",
            "SELECT updated_at FROM auto_review_jobs INDEXED BY auto_review_jobs_done_updated WHERE state = 'done' AND updated_at >= '2026-12-01T00:00:00Z'",
        ),
        (
            "auto_review_jobs_dispatched_updated",
            "SELECT COUNT(*) FROM auto_review_jobs INDEXED BY auto_review_jobs_dispatched_updated WHERE state = 'dispatched' AND updated_at <= '2026-12-01T00:00:00Z'",
        ),
        (
            "auto_review_jobs_queued_created",
            "SELECT * FROM auto_review_jobs INDEXED BY auto_review_jobs_queued_created WHERE state = 'queued' ORDER BY created_at ASC, id ASC LIMIT 20",
        ),
        (
            "intake_state_received_at",
            "SELECT id FROM intake WHERE state = 'intake' ORDER BY received_at ASC, id ASC LIMIT 20",
        ),
        (
            "reports_state_at",
            "SELECT id FROM reports WHERE state = 'open' ORDER BY at ASC, id ASC LIMIT 20",
        ),
        (
            "designations_provisional",
            "SELECT object FROM designations WHERE effect = 'provisional' AND confirmed_by IS NULL ORDER BY at ASC, object ASC LIMIT 20",
        ),
        (
            "designations_prover_unverified",
            "SELECT object FROM designations WHERE proof_related = 1 AND prover_verified_by IS NULL ORDER BY at ASC, object ASC LIMIT 20",
        ),
        (
            "lease_reservations_ended",
            "DELETE FROM lease_reservations WHERE state != 'pending' AND COALESCE(ended_at, expires_at) < '2026-12-01T00:00:00Z'",
        ),
        (
            "sqlite_autoindex_meta_1",
            "DELETE FROM meta WHERE key >= 'outage_grace:' AND key < 'outage_grace;' AND value < '2026-12-01T00:00:00Z'",
        ),
    ];

    for (index_name, sql) in cases {
        let plan = explain(&db, sql);
        let joined = plan.join(" | ");
        assert!(
            joined.contains(index_name),
            "expected `{index_name}` in query plan for `{sql}`, got: {joined}",
        );
        // Reject full table scans (`SCAN <table>` without `USING`) and temporary sort B-trees.
        let has_table_scan = plan.iter().any(|d| d.starts_with("SCAN ") && !d.contains(" USING "));
        assert!(
            !has_table_scan && !joined.contains("TEMP B-TREE"),
            "unexpected table SCAN or TEMP B-TREE for `{sql}`: {joined}",
        );
    }
}

#[test]
fn sweep_outage_grace_range_and_lease_reservations_cleanup_boundaries() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let now = ctx.now();
    let old = iso(now - 2 * DAY);
    let fresh = iso(now - HOUR);
    let future = iso(now + HOUR);

    // Seed outage_grace boundaries: ':' is ASCII 58, ';' is ASCII 59.
    for (k, v) in [
        ("outage_grace:LSE-1", &old),
        ("outage_grace:LSE-2", &fresh),
        ("outage_grace;other", &old),
        ("worker_sweep_at", &old),
    ] {
        ctx.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [k, v.as_str()]).unwrap();
    }

    // Seed lease_reservations: old non-pending (deleted), fresh non-pending (retained),
    // old non-pending with NULL ended_at falling back to expires_at (deleted),
    // and future pending (retained).
    ctx.db
        .run(
            "INSERT INTO lease_reservations (id, task, holder, state, created_at, expires_at, ended_at) VALUES
             ('RES-OLD-CANCELLED', 'TASK-000001', 101, 'cancelled', ?1, ?1, ?1),
             ('RES-OLD-NULL-END',  'TASK-000002', 102, 'expired',   ?1, ?1, NULL),
             ('RES-FRESH-DONE',    'TASK-000003', 103, 'confirmed', ?2, ?2, ?2),
             ('RES-PENDING',       'TASK-000004', 104, 'pending',   ?2, ?3, NULL)",
            params![&old, &fresh, &future],
        )
        .unwrap();

    sweep(&ctx, now, Some("test-v31-cleanup")).unwrap();

    let remaining_meta: Vec<String> = ctx
        .db
        .all("SELECT key FROM meta WHERE key IN ('outage_grace:LSE-1','outage_grace:LSE-2','outage_grace;other','worker_sweep_at') ORDER BY key", [])
        .unwrap();
    assert_eq!(remaining_meta, vec!["outage_grace:LSE-2", "outage_grace;other", "worker_sweep_at"]);

    let remaining_res: Vec<String> = ctx
        .db
        .all("SELECT id FROM lease_reservations ORDER BY id", [])
        .unwrap();
    assert_eq!(remaining_res, vec!["RES-FRESH-DONE", "RES-PENDING"]);
}
