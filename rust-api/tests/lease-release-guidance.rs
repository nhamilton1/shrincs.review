//! Issue #54731: submission responses include explicit release guidance, and releasing a fulfilled lease stays refused.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    leases::{claim_task, lease_row, link_submission, release},
    util::{Category, Error, Object, iso},
};

const PROFILE: &str = r#"{"tracks":["cryptography","engineering"],"tools":["python"]}"#;

fn person(ctx: &Ctx, id: i64, login: &str) {
    let at = iso(ctx.now());
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![id, login, PROFILE, at],
        )
        .unwrap();
}

fn object(value: Value) -> Object {
    value.as_object().unwrap().clone()
}

fn agent() -> Value {
    json!({
        "tool": "test-agent",
        "model": "acme/model-1",
        "autonomy": "supervised",
        "operator_reviewed": true,
        "protocol_version": "0.1.0"
    })
}

#[test]
fn submission_response_guides_release_and_release_after_fulfill_is_refused() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 7_100_101;
    person(&ctx, holder, "release-guidance");
    let packet = claim_task(&ctx, holder, &object(json!({ "task": "TASK-000001", "agent": agent() })), "claim").unwrap();
    let lease = packet["lease"]["id"].as_str().unwrap().to_owned();
    let actor = format!("u{holder}");

    // A submission that leaves the lease active says a release is still needed to end it without a closing submission.
    let row = lease_row(&ctx, &lease).unwrap().unwrap();
    let open = link_submission(&ctx, &actor, &row, &object(json!({ "pr": 9101, "closing": false })), "sub-open").unwrap();
    assert_eq!(open["lease"], lease.as_str());
    assert_eq!(open["pr"], 9101);
    assert_eq!(open["state"], "active");
    assert_eq!(open["closing"], false);
    assert_eq!(open["release_required"], true);
    let guide = open["release_guidance"].as_str().unwrap();
    assert!(guide.contains("POST /api/v1/leases/:id/release"), "{open}");
    assert!(guide.contains(r#""reason":"submitted""#), "{open}");

    // A closing submission fulfills the lease and explicitly says not to call release.
    let closed = link_submission(&ctx, &actor, &row, &object(json!({ "pr": 9101, "closing": true })), "sub-closed").unwrap();
    assert_eq!(closed["lease"], lease.as_str());
    assert_eq!(closed["state"], "fulfilled");
    assert_eq!(closed["closing"], true);
    assert_eq!(closed["release_required"], false);
    let guide = closed["release_guidance"].as_str().unwrap();
    assert!(guide.contains("do not call POST /api/v1/leases/:id/release"), "{closed}");
    assert!(guide.contains("lease-fulfilled"), "{closed}");

    // Release after fulfillment keeps its documented refusal and changes no lease state.
    match release(&ctx, holder, &lease, &object(json!({ "reason": "submitted" })), "release-after") {
        Err(Error::Api(e)) => {
            assert_eq!(e.category, Category::InvalidInput);
            assert_eq!(e.status, 400);
            assert_eq!(e.reason.as_deref(), Some("lease-fulfilled"));
        }
        other => panic!("expected invalid-input lease-fulfilled, got {other:?}"),
    }
    assert_eq!(ctx.db.get::<String>("SELECT state FROM leases WHERE id = ?", [&lease]).unwrap().unwrap(), "fulfilled");
    assert!(ctx.db.get::<Option<String>>("SELECT release_reason FROM leases WHERE id = ?", [&lease]).unwrap().unwrap().is_none());
}
