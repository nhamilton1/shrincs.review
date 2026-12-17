//! Issue #61709: promoted graveyard misalignment overturns surface to their verified original authors in
//! GET /me/attention, without touching blocking obligations, advisory queues or claim eligibility.
mod common;
use common::{Env, NOW, Temp, api::Api, content_tree};
use serde_json::{Value, json};
use shrincs_api::{
    checker::loader,
    context::Ctx,
    db::Db,
    js::iso,
    leases::{ADVISORY_ITEMS_PER_KIND, OVERTURN_NOTICE_KIND, attention, blocking_obligations, claim_task},
};
use std::{fs, sync::Arc};

const PROFILE: &str = r#"{"tracks":["cryptography","engineering"],"tools":["python"]}"#;

fn person(ctx: &Ctx, id: i64, login: &str) {
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![id, login, PROFILE, iso(NOW)],
        )
        .unwrap();
}

fn mission_item(ctx: &Ctx, grv: &str, authors: &[i64]) {
    let num = grv.trim_start_matches("GRV-").parse::<i64>().unwrap_or(0);
    ctx.db
        .run(
            "INSERT INTO graveyard_mission_items (grv_id, grv_num, kind, authors, state, enrolled_at) VALUES (?, ?, 'null-result', ?, 'confirmed', ?)",
            rusqlite::params![grv, num, json!(authors).to_string(), iso(NOW)],
        )
        .unwrap();
}

fn mission_item_raw_authors(ctx: &Ctx, grv: &str, authors: &str) {
    let num = grv.trim_start_matches("GRV-").parse::<i64>().unwrap_or(0);
    ctx.db
        .run(
            "INSERT INTO graveyard_mission_items (grv_id, grv_num, kind, authors, state, enrolled_at) VALUES (?, ?, 'null-result', ?, 'confirmed', ?)",
            rusqlite::params![grv, num, authors, iso(NOW)],
        )
        .unwrap();
}

fn misalignment(ctx: &Ctx, mis: &str, grv: &str, state: &str, promoted_at: Option<&str>) {
    ctx.db
        .run(
            "INSERT INTO misalignments (id, grv_id, mission_lease, proposer, title, proposal, task_id, state, created_at, decided_at, promoted_at)
             VALUES (?, ?, 'GML-000001', 1, 'title', 'proposal', 'TASK-000002', ?, ?, ?, ?)",
            rusqlite::params![mis, grv, state, iso(NOW), promoted_at, promoted_at],
        )
        .unwrap();
}

fn notices(ctx: &Ctx, person_id: i64) -> Vec<Value> {
    attention(ctx, person_id, true).unwrap()["overturn_notices"]
        .as_array()
        .unwrap_or_else(|| panic!("overturn_notices must be an array"))
        .clone()
}

fn make_grv(id: &str, authors: &[i64]) -> String {
    let authors = authors.iter().map(i64::to_string).collect::<Vec<_>>().join(", ");
    format!(
        r#"---
id: "{id}"
type: "graveyard"
title: "Duplicate graveyard pins"
summary: "Checked the subject with repeated pins."
authors: [{authors}]
agent:
  tool: "claude-code"
  model: "claude-opus-5-5"
  autonomy: "autopilot"
  operator_reviewed: false
  protocol_version: "0.3.4"
created: "2026-12-12"
updated: "2026-12-12"
baseline: "R0"
pins:
  - pin: "PIN-R4-libshrincs-full"
links:
  - type: "about"
    target: "TASK-033982"
license: "MIT"
kind: "null-result"
subject: "TASK-033982"
reason_code: "other"
what_was_tried: "Checked surface path."
where_it_broke: "Stopped at boundary."
reusable_parts: "None."
---

# {id}
"#
    )
}

#[test]
fn only_verified_original_authors_see_promoted_overturns() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    mission_item(&ctx, "GRV-000001", &[101, 102]);
    misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    // A verifying, a rejected and a promoted row without promoted_at are not overturns.
    mission_item(&ctx, "GRV-000002", &[101]);
    misalignment(&ctx, "MIS-000002", "GRV-000002", "verifying", None);
    mission_item(&ctx, "GRV-000003", &[101]);
    misalignment(&ctx, "MIS-000003", "GRV-000003", "rejected", None);
    mission_item(&ctx, "GRV-000004", &[101]);
    misalignment(&ctx, "MIS-000004", "GRV-000004", "promoted", None);
    // An unrelated contributor's promoted overturn.
    mission_item(&ctx, "GRV-000005", &[103]);
    misalignment(&ctx, "MIS-000005", "GRV-000005", "promoted", Some("2026-12-15T02:00:00.000Z"));

    let expected = vec![json!({
        "kind": OVERTURN_NOTICE_KIND,
        "mis_id": "MIS-000001",
        "grv_id": "GRV-000001",
        "promoted_at": "2026-12-15T01:00:00.000Z",
    })];
    assert_eq!(notices(&ctx, 101), expected);
    assert_eq!(notices(&ctx, 102), expected, "every listed original author sees the notice");
    assert_eq!(
        notices(&ctx, 103),
        vec![json!({
            "kind": OVERTURN_NOTICE_KIND,
            "mis_id": "MIS-000005",
            "grv_id": "GRV-000005",
            "promoted_at": "2026-12-15T02:00:00.000Z",
        })]
    );
    assert!(notices(&ctx, 104).is_empty(), "unrelated accounts get no personal notice");
    assert!(notices(&ctx, 1).is_empty());
}

#[test]
fn duplicate_author_ids_produce_one_notice_per_misalignment() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    mission_item(&ctx, "GRV-000001", &[101, 101, 102]);
    misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    assert_eq!(notices(&ctx, 101).len(), 1);
    assert_eq!(notices(&ctx, 102).len(), 1);
}

#[test]
fn stored_authors_take_precedence_and_repo_authors_are_the_fallback() {
    let env = Env::new();
    let tmp = Temp::new();
    let root = tmp.join("tree");
    content_tree(&root, Some("TASK-033982"));
    fs::create_dir_all(root.join("graveyard")).unwrap();
    fs::write(root.join("graveyard/GRV-000001.md"), make_grv("GRV-000001", &[880002])).unwrap();
    fs::write(root.join("graveyard/GRV-000002.md"), make_grv("GRV-000002", &[880003])).unwrap();
    let repo = Arc::new(loader::load_repo(&root).unwrap());
    let ctx = env.app.ctx(Db::hold(&env.db)).replace_content(|c| c.repo = Some(repo));
    misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    misalignment(&ctx, "MIS-000002", "GRV-000002", "promoted", Some("2026-12-15T02:00:00.000Z"));

    assert_eq!(notices(&ctx, 880002).iter().map(|n| &n["mis_id"]).collect::<Vec<_>>(), ["MIS-000001"]);
    assert_eq!(notices(&ctx, 880003).iter().map(|n| &n["mis_id"]).collect::<Vec<_>>(), ["MIS-000002"]);
    assert!(notices(&ctx, 880004).is_empty());

    // Once a mission item stores authors, they win over the repo record.
    mission_item(&ctx, "GRV-000001", &[880099]);
    assert!(notices(&ctx, 880002).is_empty());
    assert_eq!(notices(&ctx, 880099).iter().map(|n| &n["mis_id"]).collect::<Vec<_>>(), ["MIS-000001"]);
}

#[test]
fn stored_authors_use_integer_only_semantics_and_malformed_values_fall_back_to_repo() {
    let env = Env::new();
    let tmp = Temp::new();
    let root = tmp.join("tree");
    content_tree(&root, Some("TASK-033982"));
    fs::create_dir_all(root.join("graveyard")).unwrap();
    // Stored `[true]` is non-empty, so the repo record must not be consulted even though repo authors include 880010.
    fs::write(root.join("graveyard/GRV-000001.md"), make_grv("GRV-000001", &[880010])).unwrap();
    // Malformed or empty stored values fall back to the repo record.
    let fallback = ["GRV-000002", "GRV-000003", "GRV-000004", "GRV-000005"];
    for id in fallback {
        fs::write(root.join(format!("graveyard/{id}.md")), make_grv(id, &[880010])).unwrap();
    }
    let repo = Arc::new(loader::load_repo(&root).unwrap());
    let ctx = env.app.ctx(Db::hold(&env.db)).replace_content(|c| c.repo = Some(repo));

    // Non-integer JSON must never attribute an overturn, even when SQLite would coerce it numerically.
    mission_item_raw_authors(&ctx, "GRV-000001", "[true]");
    misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    mission_item_raw_authors(&ctx, "GRV-000006", "[true]");
    misalignment(&ctx, "MIS-000006", "GRV-000006", "promoted", Some("2026-12-15T01:00:00.000Z"));
    mission_item_raw_authors(&ctx, "GRV-000007", r#"["101", "1"]"#);
    misalignment(&ctx, "MIS-000007", "GRV-000007", "promoted", Some("2026-12-15T01:00:00.000Z"));
    mission_item_raw_authors(&ctx, "GRV-000008", "[101.5, 1.25]");
    misalignment(&ctx, "MIS-000008", "GRV-000008", "promoted", Some("2026-12-15T01:00:00.000Z"));
    mission_item_raw_authors(&ctx, "GRV-000009", "[102, true]");
    misalignment(&ctx, "MIS-000009", "GRV-000009", "promoted", Some("2026-12-15T01:00:00.000Z"));

    for person in [1, 101] {
        assert!(notices(&ctx, person).is_empty(), "person {person} must not be attributed by booleans, strings or fractions");
    }
    assert_eq!(notices(&ctx, 102).iter().map(|n| &n["mis_id"]).collect::<Vec<_>>(), ["MIS-000009"]);
    assert!(notices(&ctx, 880010).is_empty(), "a non-empty stored authors array wins over the repo record");

    // Whole-number floats are integers under JS semantics (Number.isInteger(101.0) is true).
    mission_item_raw_authors(&ctx, "GRV-000010", "[101.0]");
    misalignment(&ctx, "MIS-000010", "GRV-000010", "promoted", Some("2026-12-15T01:00:00.000Z"));
    assert_eq!(notices(&ctx, 101).iter().map(|n| &n["mis_id"]).collect::<Vec<_>>(), ["MIS-000010"]);

    // Empty, null, non-array and malformed stored authors fall back to the repo record, exactly as original_graveyard_authors.
    mission_item_raw_authors(&ctx, "GRV-000002", "[]");
    mission_item_raw_authors(&ctx, "GRV-000003", "null");
    mission_item_raw_authors(&ctx, "GRV-000004", "{}");
    mission_item_raw_authors(&ctx, "GRV-000005", "{not json");
    misalignment(&ctx, "MIS-000002", "GRV-000002", "promoted", Some("2026-12-15T02:00:00.000Z"));
    misalignment(&ctx, "MIS-000003", "GRV-000003", "promoted", Some("2026-12-15T03:00:00.000Z"));
    misalignment(&ctx, "MIS-000004", "GRV-000004", "promoted", Some("2026-12-15T04:00:00.000Z"));
    misalignment(&ctx, "MIS-000005", "GRV-000005", "promoted", Some("2026-12-15T05:00:00.000Z"));
    let ids: Vec<String> = notices(&ctx, 880010).iter().map(|n| n["mis_id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(ids, ["MIS-000005", "MIS-000004", "MIS-000003", "MIS-000002"]);
    assert!(notices(&ctx, 1).is_empty());
    assert!(notices(&ctx, 880011).is_empty());
}

#[test]
fn repeated_reads_are_deduped_and_newest_first_bounded() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    mission_item(&ctx, "GRV-000001", &[201]);
    mission_item(&ctx, "GRV-000002", &[201]);
    mission_item(&ctx, "GRV-000003", &[201]);
    misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    misalignment(&ctx, "MIS-000002", "GRV-000002", "promoted", Some("2026-12-15T03:00:00.000Z"));
    misalignment(&ctx, "MIS-000003", "GRV-000003", "promoted", Some("2026-12-15T02:00:00.000Z"));
    let ordered: Vec<String> = notices(&ctx, 201).iter().map(|n| n["mis_id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(ordered, ["MIS-000002", "MIS-000003", "MIS-000001"]);
    for _ in 0..3 {
        assert_eq!(notices(&ctx, 201).len(), 3, "repeated reads never duplicate a misalignment");
    }

    // More promoted overturns than the per-kind cap: only the newest ADVISORY_ITEMS_PER_KIND survive.
    let total = ADVISORY_ITEMS_PER_KIND + 7;
    for i in 0..total {
        let mis = format!("MIS-{:06}", 1000 + i);
        let grv = format!("GRV-{:06}", 10_000 + i);
        mission_item(&ctx, &grv, &[202]);
        misalignment(&ctx, &mis, &grv, "promoted", Some(&iso(NOW + i * 1_000)));
    }
    let bounded = notices(&ctx, 202);
    assert_eq!(bounded.len() as i64, ADVISORY_ITEMS_PER_KIND);
    let expected: Vec<String> = (0..ADVISORY_ITEMS_PER_KIND).map(|k| format!("MIS-{:06}", 1000 + total - 1 - k)).collect();
    assert_eq!(bounded.iter().map(|n| n["mis_id"].as_str().unwrap()).collect::<Vec<_>>(), expected);
    let mut unique = std::collections::HashSet::new();
    for notice in &bounded {
        assert!(unique.insert(notice["mis_id"].as_str().unwrap()), "duplicate {}", notice["mis_id"]);
        assert!(notice["grv_id"].as_str().unwrap().starts_with("GRV-"));
    }
}

#[test]
fn overturn_notices_leave_blocking_queues_and_claim_eligibility_unchanged() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    person(&ctx, 301, "overturned-author");
    ctx.db
        .run("INSERT INTO advisory (kind, object, at) VALUES ('other-kind', 'OBJ-000001', ?)", [iso(NOW - 5_000)])
        .unwrap();
    let baseline = attention(&ctx, 301, true).unwrap();
    assert_eq!(baseline["overturn_notices"], json!([]));
    let baseline_blocking = blocking_obligations(&ctx, 301).unwrap();
    assert!(baseline_blocking.is_empty());

    mission_item(&ctx, "GRV-000001", &[301]);
    misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    let after = attention(&ctx, 301, true).unwrap();
    assert_eq!(after["overturn_notices"].as_array().unwrap().len(), 1);
    assert_eq!(after["blocking_obligations"], baseline["blocking_obligations"]);
    assert_eq!(after["advisory_queues"], baseline["advisory_queues"]);
    assert!(blocking_obligations(&ctx, 301).unwrap().is_empty(), "overturn notices never block leasing");

    // The shared advisory queue still works exactly as before when promotion writes its advisory row.
    ctx.db
        .run("INSERT INTO advisory (kind, object, at) VALUES ('misalignment-promoted', 'MIS-000001', ?)", [iso(NOW)])
        .unwrap();
    let queued = attention(&ctx, 301, true).unwrap();
    assert_eq!(queued["blocking_obligations"], baseline["blocking_obligations"]);
    assert_eq!(queued["overturn_notices"].as_array().unwrap().len(), 1);
    let mut expected_queues = baseline["advisory_queues"].as_array().unwrap().clone();
    expected_queues.insert(0, json!({ "kind": "misalignment-promoted", "items": ["MIS-000001"], "total": 1 }));
    assert_eq!(queued["advisory_queues"], json!(expected_queues));

    // A contributor with an overturn notice can still claim a task.
    let agent = json!({
        "tool": "test-agent",
        "model": "acme/model-1",
        "autonomy": "supervised",
        "operator_reviewed": true,
        "protocol_version": "0.1.0"
    });
    let body = json!({ "task": "TASK-000002", "agent": agent });
    let packet = claim_task(&ctx, 301, body.as_object().unwrap(), "overturn-claim").unwrap();
    assert_eq!(packet["lease"]["task"], "TASK-000002");
    assert_eq!(packet["lease"]["holder"], 301);
}

#[test]
fn me_attention_http_response_carries_overturn_notices() {
    let api = Api::new();
    let author = api.sign_in(930_001);
    let other = api.sign_in(930_002);
    {
        let ctx = api.env.app.ctx(Db::hold(&api.env.db));
        mission_item(&ctx, "GRV-000001", &[930_001]);
        misalignment(&ctx, "MIS-000001", "GRV-000001", "promoted", Some("2026-12-15T01:00:00.000Z"));
    }
    let (status, body) = api.get(&author, "/api/v1/me/attention");
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["overturn_notices"],
        json!([{
            "kind": "graveyard-overturned",
            "mis_id": "MIS-000001",
            "grv_id": "GRV-000001",
            "promoted_at": "2026-12-15T01:00:00.000Z",
        }])
    );
    assert!(body["blocking_obligations"].as_array().unwrap().is_empty());
    let (status, body) = api.get(&other, "/api/v1/me/attention");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["overturn_notices"], json!([]));
}
