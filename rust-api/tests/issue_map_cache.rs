//! Tests for `issue_map` tightened stamp, bounded incremental append overlay, delete/rowid-reuse invalidation,
//! and in-place `implementer_entries` edit invalidation.
mod common;

use common::Env;
use serde_json::Value;
use shrincs_api::{
    db::{Db, params},
    issue_map::{CallerFilterInput, SearchOpenTasksOptions, search_open_tasks},
    latch::MakingHook,
    util::iso,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

fn search_ids(env: &Env, q: Option<&str>) -> Vec<Value> {
    let ctx = env.app.ctx(Db::hold(&env.db));
    let out = search_open_tasks(
        &ctx,
        &SearchOpenTasksOptions {
            q: q.map(str::to_owned),
            available_only: Some(false),
            caller: CallerFilterInput::default(),
            ..Default::default()
        },
    )
    .unwrap();
    out["tasks"].as_array().cloned().unwrap_or_default()
}

#[test]
fn issue_map_incremental_append_delete_rowid_reuse_and_entry_edit() {
    let env = Env::new();
    let rebuilds = Arc::new(AtomicUsize::new(0));
    let builds_hook = rebuilds.clone();
    let hook = env.app.state.get(MakingHook::default);
    let _ = hook.0.set(Box::new(move |name| {
        if name == "open tasks" {
            builds_hook.fetch_add(1, Ordering::SeqCst);
        }
    }));

    // 1. Cold build: exactly 1 full build.
    let initial = search_ids(&env, None);
    assert!(!initial.is_empty());
    assert_eq!(rebuilds.load(Ordering::SeqCst), 1);

    // 2. Append synthetic #question + implementer_entries -> visible immediately with ZERO full rebuilds.
    let at = iso(common::NOW);
    {
        let db = Db::hold(&env.db);
        db.run(
            "INSERT INTO implementer_entries (id, kind, author, version, subject, body, why, link, at)
             VALUES ('ASK-990001', 'question', 42, 1, 'SPC-state', 'UniqueIncrementalQuestionToken\n\nDetailed question body for incremental overlay.', 'Important invariant check', 'SPC-state', ?)",
            [&at],
        )
        .unwrap();
        db.run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, available_at, imported_at, backlog)
             VALUES ('TASK-990001', 'lead-research', 'Placeholder title', 'Placeholder scope', 0, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 92, 'by-outcome', 'One lead', 'open', 1, 'ASK-990001#question', ?, ?, 0)",
            params![&at, &at],
        )
        .unwrap();
    }
    let found = search_ids(&env, Some("UniqueIncrementalQuestionToken"));
    assert_eq!(found.len(), 1, "appended question must be immediately searchable");
    assert_eq!(found[0]["id"], "TASK-990001");
    assert_eq!(rebuilds.load(Ordering::SeqCst), 1, "append must use incremental overlay without full rebuild");

    // Exact-ID O(1) lookup also finds the appended task.
    let exact = search_ids(&env, Some("TASK-990001"));
    assert_eq!(exact.len(), 1);
    assert_eq!(exact[0]["id"], "TASK-990001");
    assert_eq!(rebuilds.load(Ordering::SeqCst), 1);

    // 3. In-place implementer_entries body update (same length!) -> new text visible immediately.
    // First force a full rebuild so ASK-990001 sits inside IndexCore (`base_entries`), then edit in place.
    {
        let db = Db::hold(&env.db);
        // Delete TASK-000002 to trigger a full rebuild folding ASK-990001 into IndexCore.
        db.run("DELETE FROM tasks WHERE id = 'TASK-000002'", []).unwrap();
    }
    let after_del = search_ids(&env, Some("TASK-000002"));
    assert!(after_del.is_empty(), "deleted task must disappear immediately");
    assert_eq!(rebuilds.load(Ordering::SeqCst), 2, "delete of core task triggers full rebuild");

    // Now edit ASK-990001 body in place with the EXACT SAME string length!
    {
        let db = Db::hold(&env.db);
        let old_body = "UniqueIncrementalQuestionToken\n\nDetailed question body for incremental overlay.";
        let new_body = "EditedSameLengthQuestionTokenX\n\nDetailed question body for incremental overlay.";
        assert_eq!(old_body.len(), new_body.len());
        db.run("UPDATE implementer_entries SET body = ? WHERE id = 'ASK-990001'", [new_body]).unwrap();
    }
    let edited = search_ids(&env, Some("EditedSameLengthQuestionTokenX"));
    assert_eq!(edited.len(), 1, "in-place same-length body edit must invalidate and become visible immediately");
    assert_eq!(edited[0]["id"], "TASK-990001");
    assert_eq!(rebuilds.load(Ordering::SeqCst), 3);

    // 4. Rowid reuse test: delete an existing core task and insert a new task with the exact same rowid and ID length.
    {
        let db = Db::hold(&env.db);
        let rowid: i64 = db.get("SELECT rowid FROM tasks WHERE id = 'TASK-000001'", []).unwrap().unwrap();
        db.run("DELETE FROM tasks WHERE id = 'TASK-000001'", []).unwrap();
        db.run(
            "INSERT INTO tasks (rowid, id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
             VALUES (?1, 'TASK-000009', 'area-review', 'RowidReusedReplacementTitle', 'Replacement scope', 1, '[\"SPC-state\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'Report', 'open', 0, ?2, ?2, 0)",
            params![rowid, &at],
        )
        .unwrap();
    }
    assert!(search_ids(&env, Some("TASK-000001")).is_empty(), "old rowid task must be gone");
    let reused = search_ids(&env, Some("RowidReusedReplacementTitle"));
    assert_eq!(reused.len(), 1, "rowid-reused replacement task must be visible immediately");
    assert_eq!(reused[0]["id"], "TASK-000009");
    assert_eq!(rebuilds.load(Ordering::SeqCst), 4);
}
