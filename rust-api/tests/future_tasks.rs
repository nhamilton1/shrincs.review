//! Issue #56904: claimable catalog excludes tasks whose `available_at` is still in the future.
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    js,
    leases::{claim_task, reserve_task},
    task_catalog::{TaskCatalogQuery, read_task_catalog_page},
    util::{Category, Error, Object},
};
use std::sync::atomic::Ordering;

const TASK_AVAILABLE: &str = "TASK-951101";
const TASK_FUTURE: &str = "TASK-951102";

fn seed_tasks(ctx: &Ctx, unlock: i64) {
    let now = js::iso(NOW);
    let future = js::iso(unlock);
    for (id, available_at) in [(TASK_AVAILABLE, now.as_str()), (TASK_FUTURE, future.as_str())] {
        ctx.db
            .run(
                "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
                 VALUES (?, 'lead-research', ?, ?, 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'One finding or graveyard record', 'open', 0, ?, ?, 0)",
                rusqlite::params![id, format!("Future availability task {id}"), format!("Verify available_at filtering for {id}"), available_at, &now],
            )
            .unwrap();
    }
}

fn person(ctx: &Ctx, id: i64, login: &str) {
    let at = js::iso(ctx.now());
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![id, login, r#"{"tracks":["general"],"tools":[]}"#, at],
        )
        .unwrap();
}

fn claim_body(task: &str) -> Object {
    json!({
        "task": task,
        "agent": {
            "tool": "test-agent",
            "model": "acme/model-1",
            "autonomy": "supervised",
            "operator_reviewed": true,
            "protocol_version": "0.1.0"
        }
    })
    .as_object()
    .unwrap()
    .clone()
}

fn claimable_query(offset: usize, limit: Option<usize>) -> TaskCatalogQuery {
    TaskCatalogQuery {
        kind: Some("lead-research".into()),
        state: Some("open".into()),
        claimable: true,
        min_priority: None,
        campaign: None,
        compact: false,
        offset,
        limit,
    }
}

fn ids(tasks: &[Object]) -> Vec<&str> {
    tasks.iter().map(|t| t.get("id").and_then(Value::as_str).unwrap()).collect()
}

#[test]
fn claimable_catalog_hides_future_tasks_until_unlock_before_pagination() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let unlock = NOW + 1_000;
    seed_tasks(&ctx, unlock);
    let person_id = 9_510_001;
    person(&ctx, person_id, "future-task-claimer");

    // One millisecond before available_at, the future task is filtered out before pagination.
    env.clock.store(unlock - 1, Ordering::SeqCst);
    let (total, page) = read_task_catalog_page(&ctx, &claimable_query(0, Some(1))).unwrap();
    assert_eq!(total, 1);
    assert_eq!(ids(&page), vec![TASK_AVAILABLE]);
    let (total, page) = read_task_catalog_page(&ctx, &claimable_query(1, Some(1))).unwrap();
    assert_eq!(total, 1);
    assert!(page.is_empty(), "future task leaked onto page 2 after pagination");

    // Unfiltered catalog reads still show the future task.
    let unfiltered = TaskCatalogQuery { kind: Some("lead-research".into()), ..TaskCatalogQuery::default() };
    let (total, page) = read_task_catalog_page(&ctx, &unfiltered).unwrap();
    assert_eq!(total, 2);
    assert_eq!(ids(&page), vec![TASK_AVAILABLE, TASK_FUTURE]);
    let open_unfiltered = TaskCatalogQuery { kind: Some("lead-research".into()), state: Some("open".into()), ..TaskCatalogQuery::default() };
    let (total, page) = read_task_catalog_page(&ctx, &open_unfiltered).unwrap();
    assert_eq!(total, 2);
    assert_eq!(ids(&page), vec![TASK_AVAILABLE, TASK_FUTURE]);

    for err in [
        claim_task(&ctx, person_id, &claim_body(TASK_FUTURE), "claim-early").unwrap_err(),
        reserve_task(&ctx, person_id, &claim_body(TASK_FUTURE)).unwrap_err(),
    ] {
        let Error::Api(e) = err else { panic!("expected task-not-open before unlock, got {err:?}") };
        assert_eq!(e.category, Category::TaskNotOpen);
        assert_eq!(e.reason.as_deref(), Some("not-yet-available"));
    }
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM lease_reservations", []).unwrap(), 0);
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM leases", []).unwrap(), 0);

    // Exactly at available_at the task is listed and can be claimed.
    env.clock.store(unlock, Ordering::SeqCst);
    let (total, page) = read_task_catalog_page(&ctx, &claimable_query(0, Some(1))).unwrap();
    assert_eq!(total, 2);
    assert_eq!(ids(&page), vec![TASK_AVAILABLE]);
    let (total, page) = read_task_catalog_page(&ctx, &claimable_query(1, Some(1))).unwrap();
    assert_eq!(total, 2);
    assert_eq!(ids(&page), vec![TASK_FUTURE]);
    let packet = claim_task(&ctx, person_id, &claim_body(TASK_FUTURE), "claim-unlock").unwrap();
    assert_eq!(packet["task"]["id"], TASK_FUTURE);
    assert_eq!(packet["lease"]["task"], TASK_FUTURE);
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM leases", []).unwrap(), 1);
}
