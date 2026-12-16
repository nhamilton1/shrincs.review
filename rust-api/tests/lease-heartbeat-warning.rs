//! Issue #45846: heartbeat warns before the policy no-progress auto-release, without changing signal or writing extra state.
//! Mirrors api/test/lease-heartbeat-warning.test.ts.
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    checker::policy::Policy,
    context::Ctx,
    db::Db,
    js::{self, MIN, iso},
    leases::{claim_task, heartbeat, post_note},
    util::Object,
};
use std::sync::{Arc, atomic::Ordering};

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

fn claim(env: &Env, person_id: i64, login: &str) -> (Ctx, String, String) {
    let ctx = env.app.ctx(Db::hold(&env.db));
    person(&ctx, person_id, login);
    let packet = claim_task(&ctx, person_id, &object(json!({ "task": "TASK-000002", "agent": agent() })), "claim").unwrap();
    let lease = packet["lease"]["id"].as_str().unwrap().to_owned();
    let issued = packet["lease"]["issued_at"].as_str().unwrap().to_owned();
    (ctx, lease, issued)
}

fn beat(ctx: &Ctx, person_id: i64, lease: &str) -> Value {
    heartbeat(ctx, person_id, lease, &object(json!({})), "hb").unwrap()
}

fn counts(ctx: &Ctx) -> (i64, i64, i64) {
    let notes = ctx.db.count("SELECT COUNT(*) FROM notes", []).unwrap();
    let audit = ctx.db.count("SELECT COUNT(*) FROM audit", []).unwrap();
    let meta = ctx.db.count("SELECT COUNT(*) FROM meta", []).unwrap();
    (notes, audit, meta)
}

#[test]
fn warns_at_the_policy_attention_threshold_with_the_actual_release_deadline() {
    let env = Env::new();
    let (ctx, lease, issued) = claim(&env, 810, "warn-default");
    let issued_ms = js::parse_date(&issued).unwrap();
    let mut at = NOW;
    for m in (10..=80).step_by(10) {
        at += 10 * MIN;
        env.clock.store(at, Ordering::SeqCst);
        let hb = beat(&ctx, 810, &lease);
        assert_eq!(hb["state"], "active", "at minute {m}: {hb}");
        assert_eq!(hb["signal"], "continue", "at minute {m}: {hb}");
        assert!(hb.get("lease_warning").is_none(), "at minute {m}: {hb}");
    }
    at += 10 * MIN; // 90 min: 60 no-progress + 30 attention
    env.clock.store(at, Ordering::SeqCst);
    let hb = beat(&ctx, 810, &lease);
    assert_eq!(hb["signal"], "continue");
    assert_eq!(hb["state"], "active");
    assert_eq!(
        hb["lease_warning"],
        json!({
            "kind": "progress-note-due",
            "why": "no-progress",
            "since": iso(issued_ms + 60 * MIN),
            "release_at": iso(issued_ms + 150 * MIN),
            "detail": "no note or submission progress; post a progress note, submit or release before ".to_owned() + &iso(issued_ms + 150 * MIN) + " (then released as no-progress)",
        })
    );
}

#[test]
fn uses_the_loaded_policy_thresholds_rather_than_fixed_values() {
    let env = Env::new();
    {
        let mut content = env.app.content.write();
        let mut policy = (*content.policy).clone();
        policy.0["leases"]["stuck"]["no_progress_minutes"] = json!(10);
        policy.0["leases"]["stuck"]["attention_after_minutes"] = json!(10);
        policy.0["leases"]["stuck"]["release_after_minutes"] = json!(30);
        content.policy = Arc::new(Policy(policy.0));
    }
    let (ctx, lease, issued) = claim(&env, 811, "warn-policy");
    let issued_ms = js::parse_date(&issued).unwrap();
    env.clock.store(NOW + 10 * MIN, Ordering::SeqCst); // stuck at 10, but attention is 10 minutes later
    let early = beat(&ctx, 811, &lease);
    assert!(early.get("lease_warning").is_none(), "{early}");
    env.clock.store(NOW + 20 * MIN, Ordering::SeqCst); // attention at 20, release at 10 + 30 = 40
    let hb = beat(&ctx, 811, &lease);
    assert_eq!(hb["lease_warning"]["kind"], "progress-note-due");
    assert_eq!(hb["lease_warning"]["why"], "no-progress");
    assert_eq!(hb["lease_warning"]["since"], iso(issued_ms + 10 * MIN));
    assert_eq!(hb["lease_warning"]["release_at"], iso(issued_ms + 40 * MIN));
    // A progress note moves the baseline, so the next heartbeat is outside the attention window again.
    post_note(&ctx, 811, &lease, &object(json!({ "type": "progress", "content": "Checked the first section." })), "note").unwrap();
    env.clock.store(NOW + 30 * MIN, Ordering::SeqCst);
    assert!(beat(&ctx, 811, &lease).get("lease_warning").is_none());
}

#[test]
fn warns_for_a_stuck_blocked_note_and_adds_no_extra_writes() {
    let env = Env::new();
    let (ctx, lease, _) = claim(&env, 812, "warn-blocked");
    let note_at = iso(NOW);
    post_note(&ctx, 812, &lease, &object(json!({ "type": "obstacle", "content": "Blocked: waiting for the operator to approve the build." })), "note").unwrap();
    env.clock.store(NOW + 30 * MIN, Ordering::SeqCst); // blocked note + 30 attention minutes
    // Keep the regular checkpoint audit out of this check so any extra audit row would come from the warning path.
    ctx.db.run("UPDATE leases SET last_checkpoint_at = ? WHERE id = ?", rusqlite::params![iso(NOW + 30 * MIN), lease]).unwrap();
    let before = counts(&ctx);
    let hb = beat(&ctx, 812, &lease);
    assert_eq!(hb["signal"], "continue");
    assert_eq!(hb["lease_warning"]["kind"], "progress-note-due");
    assert_eq!(hb["lease_warning"]["why"], "blocked");
    assert_eq!(hb["lease_warning"]["since"], note_at);
    assert_eq!(hb["lease_warning"]["release_at"], iso(NOW + 90 * MIN));
    assert!(hb["lease_warning"]["detail"].as_str().unwrap().contains("blocked or waiting"), "{hb}");
    assert_eq!(counts(&ctx), before);
    assert_eq!(ctx.db.get::<String>("SELECT state FROM leases WHERE id = ?", [&lease]).unwrap().unwrap(), "active");
}
