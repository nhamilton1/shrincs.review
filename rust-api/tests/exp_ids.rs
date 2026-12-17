//! Explainer EXP ID reservation, numbering past historical two-digit modules, and 2/3-digit schema parity (issue #36060).
mod common;

use common::{Env, Nobody, Temp, content_tree};
use serde_json::{Value, json};
use shrincs_api::{
    checker::schema::validate_record,
    db::Db,
    leases::{RESERVABLE, reserve_ids},
    tasks::next_id,
    util::{Category, Error, Object, iso},
};
use std::fs;

fn explainer_file(id: &str) -> String {
    format!(
        r#"---
id: "{id}"
type: "explainer"
title: "Existing explainer module"
summary: "An existing explainer module."
authors: [1]
agent: {{ tool: "test-agent", model: "test/model", autonomy: "manual", operator_reviewed: true, protocol_version: "0.1.0" }}
created: "2026-12-15"
updated: "2026-12-15"
license: "MIT"
---
Existing body.
"#
    )
}

fn env_with_modules(ids: &[&str]) -> (Temp, Env) {
    let tmp = Temp::new();
    content_tree(&tmp.0, None);
    let dir = tmp.join("explainer/modules");
    fs::create_dir_all(&dir).unwrap();
    for id in ids {
        fs::write(dir.join(format!("{id}.md")), explainer_file(id)).unwrap();
    }
    let env = Env::with(&tmp.0, Box::new(Nobody));
    (tmp, env)
}

fn person(ctx: &shrincs_api::context::Ctx, id: i64, login: &str) {
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', '{}', ?)",
            rusqlite::params![id, login, iso(ctx.now())],
        )
        .unwrap();
}

fn object(value: Value) -> Object {
    value.as_object().unwrap().clone()
}

#[test]
fn exp_is_reservable_and_continues_past_two_digit_modules() {
    assert!(RESERVABLE.contains(&"EXP"));
    let (_tmp, env) = env_with_modules(&["EXP-01-first", "EXP-02-second"]);
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 9_100_001;
    person(&ctx, holder, "exp-author");

    let first = reserve_ids(&ctx, holder, &object(json!({ "prefix": "EXP" })), "exp-1").unwrap();
    assert_eq!(first["ids"], json!(["EXP-003"]));
    let second = reserve_ids(&ctx, holder, &object(json!({ "prefix": "EXP-" })), "exp-2").unwrap();
    assert_eq!(second["ids"], json!(["EXP-004"]));
    let rows = ctx.db.all::<String>("SELECT id FROM lease_ids WHERE person = ? ORDER BY id", [holder]).unwrap();
    assert_eq!(rows, ["EXP-003", "EXP-004"]);
}

#[test]
fn exp_reservation_skips_existing_three_digit_ids_and_lifts_the_99_ceiling() {
    let (_tmp, env) = env_with_modules(&["EXP-02-two-digit", "EXP-99-two-digit"]);
    let ctx = env.app.ctx(Db::hold(&env.db));
    let holder = 9_100_002;
    person(&ctx, holder, "exp-ceiling");
    let first = reserve_ids(&ctx, holder, &object(json!({ "prefix": "EXP", "count": 2 })), "exp-ceiling-1").unwrap();
    assert_eq!(first["ids"], json!(["EXP-100", "EXP-101"]));
    let (_tmp2, env2) = env_with_modules(&["EXP-003-existing"]);
    let ctx2 = env2.app.ctx(Db::hold(&env2.db));
    person(&ctx2, holder, "exp-collision");
    let next = reserve_ids(&ctx2, holder, &object(json!({ "prefix": "EXP" })), "exp-collision-1").unwrap();
    assert_eq!(next["ids"], json!(["EXP-004"]));
}

#[test]
fn exp_counter_refuses_ids_beyond_three_digits() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db.run("INSERT INTO counters (prefix, next) VALUES ('EXP', 1000)", []).unwrap();
    match next_id(&ctx, "EXP") {
        Err(Error::Api(e)) => {
            assert_eq!(e.category, Category::LimitReached);
            assert_eq!(e.reason.as_deref(), Some("exp-id-range-exhausted"));
        }
        other => panic!("expected limit-reached exp-id-range-exhausted, got {other:?}"),
    }
}

fn explainer_record(id: &str) -> Object {
    json!({
        "id": id,
        "type": "explainer",
        "title": "Explainer title",
        "summary": "A short summary.",
        "authors": [1],
        "agent": { "tool": "test-agent", "model": "test/model", "autonomy": "manual", "operator_reviewed": true, "protocol_version": "0.1.0" },
        "created": "2026-12-15",
        "updated": "2026-12-15",
        "license": "MIT",
    })
    .as_object()
    .unwrap()
    .clone()
}

#[test]
fn explainer_schema_accepts_two_and_three_digits_and_rejects_others() {
    for id in ["EXP-01-intro", "EXP-02-existing", "EXP-003-intro", "EXP-999-intro"] {
        let issues = validate_record("explainer", &format!("explainer/modules/{id}.md"), &explainer_record(id));
        assert!(issues.is_empty(), "{id}: {issues:?}");
    }
    for bad in ["EXP-intro", "EXP-1-intro", "EXP-0003-intro", "EXP-0003"] {
        let issues = validate_record("explainer", &format!("explainer/modules/{bad}.md"), &explainer_record(bad));
        let issue = issues.iter().find(|i| i.rule == "schema.format").unwrap_or_else(|| panic!("{bad}: no schema.format in {issues:?}"));
        assert!(issue.message.contains("EXP-<2 or 3 digits>-<slug>"), "{bad}: {}", issue.message);
    }
}
