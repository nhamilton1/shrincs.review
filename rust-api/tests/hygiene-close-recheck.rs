//! Hygiene's close recheck clears stale `failing-pr` obligations for every waiting PR through distinct, idempotent
//! delivery IDs (#52123). The Lambda test hygiene-recheck-failure.test.ts covers the adapter and handler; this pins
//! the Task API side: two `pr.checks` successes on one source close webhook arrive as separate deliveries, both clear
//! `failing_since`, and replaying the same deliveries is a duplicate-delivery refusal that changes nothing.
mod common;
use common::api::Api;
use serde_json::{Value, json};
use shrincs_api::db::Db;

#[test]
fn close_recheck_clears_each_waiting_pr_and_duplicate_deliveries_change_nothing() {
    let api = Api::new();
    let send = |delivery: &str, body: Value| api.signed_request("POST", "/internal/events", delivery, &body.to_string());

    for pr in [7, 9] {
        let (status, answer) = send(
            &format!("open-{pr}"),
            json!({ "type": "pr.opened", "pr": pr, "author": 42, "author_login": "alice", "checks": "failing" }),
        );
        assert_eq!(status, 200, "{answer}");
    }
    let rows = || {
        Db::hold(&api.env.db)
            .all::<Value>("SELECT pr, failing_since, updated_at FROM prs WHERE pr IN (7, 9) ORDER BY pr", [])
            .unwrap()
    };
    let failed = rows();
    assert_eq!(failed.len(), 2);
    assert!(failed.iter().all(|row| row["failing_since"].is_string()), "{failed:?}");
    api.pass(1_000);

    // The adapter derives one delivery ID per waiting PR's evaluated head; the API applies both.
    let head = "b".repeat(40);
    let deliveries = ["close-delivery-7-hyg-0123456789abcdef", "close-delivery-7-hyg-fedcba9876543210"];
    for (pr, delivery) in [7, 9].into_iter().zip(deliveries) {
        let (status, answer) = send(delivery, json!({ "type": "pr.checks", "pr": pr, "conclusion": "success", "head_sha": head.as_str() }));
        assert_eq!(status, 200, "{answer}");
    }
    let cleared = rows();
    assert!(cleared.iter().all(|row| row["failing_since"].is_null()), "{cleared:?}");
    assert!(
        cleared.iter().zip(&failed).all(|(after, before)| after["updated_at"] != before["updated_at"]),
        "{cleared:?}"
    );
    assert_eq!(api.count("SELECT COUNT(*) FROM deliveries WHERE id LIKE 'close-delivery-7-hyg-%'"), 2);

    // Redelivering the close webhook re-sends both IDs; the API refuses them and leaves the rows untouched.
    api.pass(1_000);
    for (pr, delivery) in [7, 9].into_iter().zip(deliveries) {
        let (status, answer) = send(delivery, json!({ "type": "pr.checks", "pr": pr, "conclusion": "success", "head_sha": head.as_str() }));
        assert_eq!(
            (status, answer["error"].as_str(), answer["reason"].as_str()),
            (409, Some("idempotency-conflict"), Some("duplicate-delivery")),
            "{answer}"
        );
    }
    assert_eq!(rows(), cleared);
    assert_eq!(api.count("SELECT COUNT(*) FROM deliveries WHERE id LIKE 'close-delivery-7-hyg-%'"), 2);
}
