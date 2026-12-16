//! Bounded question reads filter, order and paginate in SQL before projecting only the kept page.
//! Mirrors api/test/questions-read.test.ts. All IDs and people here are synthetic.
mod common;
use common::Env;
use serde_json::Value;
use shrincs_api::{
    db::Db,
    questions::{question_view_by_id, question_views, question_views_page},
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
