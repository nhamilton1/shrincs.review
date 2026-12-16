//! Bounded question reads filter, order and paginate in SQL before projecting only the kept page.
//! Mirrors api/test/questions-read.test.ts. All IDs and people here are synthetic.
mod common;
use common::Env;
use serde_json::Value;
use shrincs_api::{
    db::Db,
    implementers::EntryRow,
    questions::{question_view, question_view_by_id, question_views, question_views_page},
};

fn insert_question(db: &Db, id: &str, at: &str, link: Option<&str>) {
    db.run(
        "INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, at) VALUES (?, 'question', 'general', 7300001, 1, ?, ?, ?)",
        rusqlite::params![id, format!("Title {id}\n\nDoes {id} work?"), link, at],
    )
    .unwrap();
}

fn ids(page: &[Value]) -> Vec<&str> {
    page.iter().map(|q| q["id"].as_str().unwrap()).collect()
}

fn insert_question_full(
    db: &Db, id: &str, author: i64, task: Option<&str>, link: Option<&str>, why: Option<&str>, at: &str,
) {
    db.run(
        "INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, why, at)
         VALUES (?, 'question', 'general', ?, 1, ?, ?, ?, ?, ?)",
        rusqlite::params![id, author, format!("Title {id}\n\nQuestion {id}?"), link, task, why, at],
    )
    .unwrap();
}

fn insert_task(db: &Db, id: &str, base_state: &str, slots: i64, priority: i64) {
    db.run(
        "INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, available_at, imported_at)
         VALUES (?, 'lead-research', 'q', 's', 'general', 'T1', ?, ?, 'by-outcome', ?, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        rusqlite::params![id, slots, priority, base_state],
    )
    .unwrap();
}

fn insert_lease(db: &Db, id: &str, task: &str, holder: i64, state: &str) {
    db.run(
        "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
         VALUES (?, ?, 1, ?, 'lead-research', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, '2026-01-01T00:00:00Z')",
        rusqlite::params![id, task, holder, state],
    )
    .unwrap();
}

#[test]
fn question_page_filters_target_and_paginates_in_sql() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    insert_question(&ctx.db, "ASK-000001", "2026-12-01T00:00:03Z", Some("SPC-a,SPC-target"));
    insert_question(&ctx.db, "ASK-000002", "2026-12-01T00:00:01Z", Some("SPC-target-other"));
    insert_question(&ctx.db, "ASK-000003", "2026-12-01T00:00:02Z", Some("SPC-b,SPC-target"));
    insert_question(&ctx.db, "ASK-000004", "2026-12-01T00:00:02Z", Some("SPC-c,SPC-target"));
    insert_question(&ctx.db, "ASK-000005", "2026-12-01T00:00:04Z", None);
    insert_question(&ctx.db, "ASK-000006", "2026-12-01T00:00:05Z", Some("SPC-target"));
    insert_question(&ctx.db, "ASK-000007", "2026-12-01T00:00:06Z", Some("SPC-target"));
    insert_question(&ctx.db, "ASK-000008", "2026-12-01T00:00:07Z", Some("SPC-target"));
    for (question, decision) in [("ASK-000006", "pending"), ("ASK-000007", "rejected"), ("ASK-000008", "approved")] {
        ctx.db
            .run(
                "INSERT INTO question_reviews (question, decision, queued_at) VALUES (?, ?, '2026-12-01T00:00:00Z')",
                rusqlite::params![question, decision],
            )
            .unwrap();
    }

    // Oldest first by at then id; queued and rejected questions are absent.
    let all = question_views(&ctx, None, None).unwrap();
    assert_eq!(ids(&all), ["ASK-000002", "ASK-000003", "ASK-000004", "ASK-000001", "ASK-000005", "ASK-000008"]);
    // An empty target is absent, matching TypeScript's direct-call contract.
    assert_eq!(ids(&question_views_page(&ctx, None, Some(""), None, 0, None).unwrap()), ids(&all));
    // Exact comma-delimited target matches before paging; ASK-000002 is only a substring.
    let matching = question_views(&ctx, None, Some("SPC-target")).unwrap();
    assert_eq!(ids(&matching), ["ASK-000003", "ASK-000004", "ASK-000001", "ASK-000008"]);
    // A page reads only its window, in that same order; offset without a limit keeps the tail.
    let second = question_views_page(&ctx, None, Some("SPC-target"), None, 1, Some(2)).unwrap();
    assert_eq!(ids(&second), ["ASK-000004", "ASK-000001"]);
    let tail = question_views_page(&ctx, None, Some("SPC-target"), None, 1, None).unwrap();
    assert_eq!(ids(&tail), ["ASK-000004", "ASK-000001", "ASK-000008"]);
    let last = question_views_page(&ctx, None, Some("SPC-target"), None, 3, Some(2)).unwrap();
    assert_eq!(ids(&last), ["ASK-000008"]);
    assert!(question_views_page(&ctx, None, Some("SPC-target"), None, 10, Some(2)).unwrap().is_empty());
    // id and target combine before paging, and a target is one token, never a substring or comma list.
    let one = question_views_page(&ctx, None, Some("SPC-target"), Some("ASK-000003"), 0, Some(1)).unwrap();
    assert_eq!(ids(&one), ["ASK-000003"]);
    assert!(question_views_page(&ctx, None, Some("SPC-target"), Some("ASK-000002"), 0, Some(1)).unwrap().is_empty());
    assert!(question_views_page(&ctx, None, Some("SPC-target"), Some("ASK-000003"), 1, Some(1)).unwrap().is_empty());
    assert!(question_views_page(&ctx, None, Some("SPC-a,SPC-target"), None, 0, None).unwrap().is_empty());
    // Per-id reads keep the same public visibility.
    assert!(question_view_by_id(&ctx, "ASK-000003", None).unwrap().is_some());
    assert!(question_view_by_id(&ctx, "ASK-000006", None).unwrap().is_none());
    assert!(question_view_by_id(&ctx, "ASK-000007", None).unwrap().is_none());
    assert!(question_view_by_id(&ctx, "ASK-000008", None).unwrap().is_some());
}

#[test]
fn question_page_projects_task_states_and_logins_like_single_reads() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let author = 7300001;
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, updated_at) VALUES (?, 'alice', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [author],
        )
        .unwrap();
    insert_task(&ctx.db, "TASK-970001", "retired", 1, 3);
    insert_task(&ctx.db, "TASK-970002", "open", 1, 7);
    insert_lease(&ctx.db, "LSE-QREAD-1", "TASK-970002", author, "active");
    insert_task(&ctx.db, "TASK-970003", "open", 1, 4);
    insert_lease(&ctx.db, "LSE-QREAD-2", "TASK-970003", author, "fulfilled");
    insert_task(&ctx.db, "TASK-970004", "open", 1, 5);
    insert_lease(&ctx.db, "LSE-QREAD-3", "TASK-970004", author, "fulfilled");
    ctx.db
        .run(
            "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (9001, ?, 'merged', 'LSE-QREAD-3', '2026-01-01T00:00:00Z')",
            [author],
        )
        .unwrap();
    ctx.db
        .run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
             VALUES ('LSE-QREAD-3', 9001, 'https://example.test/pr/9001', 'hash', '2026-01-01T00:00:00Z', 1, NULL, '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    insert_task(&ctx.db, "TASK-970005", "open", 0, 2);
    insert_task(&ctx.db, "TASK-970006", "open", 1, 11);

    for (i, task) in [
        Some("TASK-970001"), Some("TASK-970002"), Some("TASK-970003"),
        Some("TASK-970004"), Some("TASK-970005"), Some("TASK-970006"),
    ].into_iter().enumerate() {
        let id = format!("ASK-{:06}", i + 1);
        let at = format!("2026-12-01T00:00:{:02}Z", i);
        insert_question_full(&ctx.db, &id, author, task, None, None, &at);
    }
    insert_question_full(
        &ctx.db, "ASK-009999", 9999999, Some("TASK-999999"), Some("SPC-a,SPC-b"), Some("Because"), "2026-12-16T00:00:00Z",
    );

    let boundary = "b".repeat(32);
    let page = question_views_page(&ctx, Some(&boundary), None, None, 0, None).unwrap();
    let rows = ctx.db
        .all::<EntryRow>("SELECT * FROM implementer_entries WHERE kind = 'question' ORDER BY at, id", [])
        .unwrap();
    let single: Vec<Value> = rows.iter().map(|r| question_view(&ctx, r, Some(&boundary)).unwrap()).collect();
    assert_eq!(page, single);

    let by_id = |id: &str| page.iter().find(|q| q["id"].as_str() == Some(id)).unwrap();
    assert_eq!(by_id("ASK-000001")["state"].as_str(), Some("closed"));
    assert_eq!(by_id("ASK-000001")["task_state"].as_str(), Some("retired"));
    assert_eq!(by_id("ASK-000002")["task_state"].as_str(), Some("full"));
    assert_eq!(by_id("ASK-000002")["priority"].as_f64(), Some(7.0));
    assert_eq!(by_id("ASK-000003")["task_state"].as_str(), Some("awaiting-outcome"));
    assert_eq!(by_id("ASK-000004")["state"].as_str(), Some("closed"));
    assert_eq!(by_id("ASK-000004")["task_state"].as_str(), Some("done"));
    assert_eq!(by_id("ASK-000005")["task_state"].as_str(), Some("open"));
    assert_eq!(by_id("ASK-000006")["task_state"].as_str(), Some("open"));
    assert_eq!(by_id("ASK-000006")["priority"].as_f64(), Some(11.0));
    let orphan = by_id("ASK-009999");
    assert_eq!(orphan["asker_login"], Value::Null);
    assert_eq!(orphan["task_state"], Value::Null);
    assert_eq!(orphan["state"].as_str(), Some("open"));
    assert_eq!(orphan["priority"], Value::Null);
    assert_eq!(orphan["targets"], serde_json::json!(["SPC-a", "SPC-b"]));
    assert!(orphan["why"]["content"].as_str().unwrap().contains("Because"));
}

#[test]
fn question_page_preserves_legacy_text_slots_and_raw_priority() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let author = 7300001;
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, updated_at) VALUES (?, 'alice', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [author],
        )
        .unwrap();
    insert_task(&ctx.db, "TASK-970101", "open", 1, 4);
    ctx.db.run("UPDATE tasks SET slots = 'many', priority = 'high' WHERE id = 'TASK-970101'", []).unwrap();
    insert_task(&ctx.db, "TASK-970102", "open", 1, 9);
    ctx.db.run("UPDATE tasks SET priority = 'high' WHERE id = 'TASK-970102'", []).unwrap();
    insert_lease(&ctx.db, "LSE-QREAD-LEGACY", "TASK-970102", author, "active");
    insert_task(&ctx.db, "TASK-970103", "done", 1, 12);
    ctx.db.run("UPDATE tasks SET slots = 'many', priority = 'high' WHERE id = 'TASK-970103'", []).unwrap();
    insert_task(&ctx.db, "TASK-970104", "open", 1, 13);

    insert_question_full(&ctx.db, "ASK-009801", author, Some("TASK-970101"), None, None, "2026-12-01T00:00:01Z");
    insert_question_full(&ctx.db, "ASK-009802", author, Some("TASK-970102"), None, None, "2026-12-01T00:00:02Z");
    insert_question_full(&ctx.db, "ASK-009803", author, Some("TASK-970103"), None, None, "2026-12-01T00:00:03Z");
    insert_question_full(&ctx.db, "ASK-009804", 9999999, Some("TASK-970104"), None, None, "2026-12-01T00:00:04Z");
    insert_question_full(&ctx.db, "ASK-009805", author, Some("TASK-979999"), None, None, "2026-12-01T00:00:05Z");
    insert_question_full(&ctx.db, "ASK-009806", author, Some(""), None, None, "2026-12-01T00:00:06Z");

    let boundary = "c".repeat(32);
    let page = question_views_page(&ctx, Some(&boundary), None, None, 0, None).unwrap();
    let rows = ctx.db
        .all::<EntryRow>("SELECT * FROM implementer_entries WHERE kind = 'question' ORDER BY at, id", [])
        .unwrap();
    let single: Vec<Value> = rows.iter().map(|r| question_view(&ctx, r, Some(&boundary)).unwrap()).collect();
    assert_eq!(page, single);

    let by_id = |id: &str| page.iter().find(|q| q["id"].as_str() == Some(id)).unwrap();
    let legacy_slots = by_id("ASK-009801");
    assert_eq!(legacy_slots["asker_login"].as_str(), Some("alice"));
    assert_eq!(legacy_slots["task"].as_str(), Some("TASK-970101"));
    assert_eq!(legacy_slots["task_state"].as_str(), Some("open"));
    assert_eq!(legacy_slots["state"].as_str(), Some("open"));
    assert_eq!(legacy_slots["priority"].as_str(), Some("high"));

    let legacy_priority = by_id("ASK-009802");
    assert_eq!(legacy_priority["task_state"].as_str(), Some("full"));
    assert_eq!(legacy_priority["priority"].as_str(), Some("high"));

    let closed_with_text = by_id("ASK-009803");
    assert_eq!(closed_with_text["task_state"].as_str(), Some("done"));
    assert_eq!(closed_with_text["state"].as_str(), Some("closed"));
    assert_eq!(closed_with_text["priority"].as_str(), Some("high"));

    let missing_login = by_id("ASK-009804");
    assert_eq!(missing_login["asker_login"], Value::Null);
    assert_eq!(missing_login["task_state"].as_str(), Some("open"));
    assert_eq!(missing_login["priority"].as_i64(), Some(13));

    let missing_task = by_id("ASK-009805");
    assert_eq!(missing_task["asker_login"].as_str(), Some("alice"));
    assert_eq!(missing_task["task"].as_str(), Some("TASK-979999"));
    assert_eq!(missing_task["task_state"], Value::Null);
    assert_eq!(missing_task["state"].as_str(), Some("open"));
    assert_eq!(missing_task["priority"], Value::Null);

    let empty_task = by_id("ASK-009806");
    assert_eq!(empty_task["task"].as_str(), Some(""));
    assert_eq!(empty_task["task_state"], Value::Null);
    assert_eq!(empty_task["state"].as_str(), Some("open"));
    assert_eq!(empty_task["priority"], Value::Null);
}
