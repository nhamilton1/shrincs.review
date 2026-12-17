//! Issue #65240: GET /api/v1/leases/:id reads back a lease's terminal state, release_reason and ended_at after release.
mod common;
use common::api::{Api, Who, claim, profile};
use serde_json::{Value, json};
use shrincs_api::{
    db::Db,
    js,
    leases::{lease_row, link_submission, settle_lease},
    util::Object,
};
use std::sync::atomic::Ordering;

fn object(value: Value) -> Object {
    value.as_object().unwrap().clone()
}

fn holder(api: &Api, person: i64) -> Who {
    let who = api.sign_in(person);
    assert_eq!(api.ask(&who, "PUT", "/api/v1/me/profile", profile()).0, 200);
    who
}

fn claimed(api: &Api, person: i64, task: &str) -> (Who, String) {
    let who = holder(api, person);
    let (status, body) = api.ask(&who, "POST", "/api/v1/leases/claim", claim(task));
    assert_eq!(status, 200, "{body}");
    let id = body["lease"]["id"].as_str().unwrap().to_owned();
    (who, id)
}

fn detail(api: &Api, id: &str) -> Value {
    let (status, body) = api.get(&Who::Nobody, &format!("/api/v1/leases/{id}"));
    assert_eq!(status, 200, "{body}");
    body
}

#[test]
fn active_lease_detail_has_null_ended_at() {
    let api = Api::new();
    let (_, id) = claimed(&api, 9_700_001, "TASK-000001");
    let lease = detail(&api, &id);
    assert_eq!(lease["id"], id.as_str());
    assert_eq!(lease["state"], "active");
    assert_eq!(lease["release_reason"], Value::Null);
    assert_eq!(lease["ended_at"], Value::Null);
    assert!(lease.get("notes").is_none(), "detail carries list-only notes: {lease}");
}

#[test]
fn released_lease_detail_reads_back_state_reason_and_ended_at_immediately() {
    let api = Api::new();
    let (who, id) = claimed(&api, 9_700_002, "TASK-000001");
    let (status, receipt) = api.ask(&who, "POST", &format!("/api/v1/leases/{id}/release"), json!({ "reason": "other" }));
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["lease"]["state"], "released");
    assert_eq!(receipt["lease"]["release_reason"], "other");

    // The read-back is public, immediate, and still there after the lease leaves the active list.
    let lease = detail(&api, &id);
    assert_eq!(lease["state"], "released");
    assert_eq!(lease["release_reason"], "other");
    let ended_at = lease["ended_at"].as_str().expect("terminal lease detail has ended_at");
    assert_eq!(ended_at, js::iso(common::NOW));
    let listed = api.get(&Who::Nobody, "/api/v1/leases").1;
    assert!(!listed["leases"].as_array().unwrap().iter().any(|l| l["id"] == id.as_str()), "{listed}");

    // Replaying the same release leaves the read-back unchanged and does not move ended_at.
    api.pass(60_000);
    let (status, replay) = api.ask(&who, "POST", &format!("/api/v1/leases/{id}/release"), json!({ "reason": "other" }));
    assert_eq!(status, 200, "{replay}");
    assert_eq!(replay["replayed"], true);
    let again = detail(&api, &id);
    assert_eq!(again["state"], "released");
    assert_eq!(again["release_reason"], "other");
    assert_eq!(again["ended_at"], ended_at);
}

#[test]
fn expired_lease_detail_reads_back_state_and_ended_at() {
    let api = Api::new();
    let (_, id) = claimed(&api, 9_700_003, "TASK-000001");
    let ctx = api.env.app.ctx(Db::hold(&api.env.db));
    let row = lease_row(&ctx, &id).unwrap().unwrap();
    let at = row.expires_at.min(row.hard_deadline.clone());
    let now = js::parse_date(&row.hard_deadline).unwrap() + 1;
    settle_lease(&ctx, &id, now, None).unwrap();
    drop(ctx);

    let lease = detail(&api, &id);
    assert_eq!(lease["state"], "expired");
    assert_eq!(lease["release_reason"], Value::Null);
    assert_eq!(lease["ended_at"], at.as_str());
    assert_eq!(api.env.clock.load(Ordering::SeqCst), common::NOW);
}

#[test]
fn fulfilled_lease_detail_reads_back_state_and_ended_at() {
    let api = Api::new();
    let (_, id) = claimed(&api, 9_700_004, "TASK-000001");
    // A closing submission fulfils the lease with ended_at.
    let person = 9_700_004;
    let ctx = api.env.app.ctx(Db::hold(&api.env.db));
    let row = lease_row(&ctx, &id).unwrap().unwrap();
    let actor = format!("u{person}");
    let closed = link_submission(&ctx, &actor, &row, &object(json!({ "pr": 9101, "closing": true })), "fulfill").unwrap();
    assert_eq!(closed["state"], "fulfilled");
    drop(ctx);

    let lease = detail(&api, &id);
    assert_eq!(lease["state"], "fulfilled");
    assert_eq!(lease["release_reason"], Value::Null);
    assert_eq!(lease["ended_at"], js::iso(common::NOW));
}
