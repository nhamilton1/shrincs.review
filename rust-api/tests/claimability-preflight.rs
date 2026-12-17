//! Claimability preflight reports missing track/tools for anonymous and signed-in callers (#46232).
mod common;
use common::{Env, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    db::Db,
    issue_map::{CallerFilterInput, check_task_claimability},
    js,
    leases::claim_task,
    util::{Category, Error},
};

fn reasons(value: &Value) -> Vec<&str> {
    value["reasons"].as_array().unwrap().iter().map(|r| r.as_str().unwrap()).collect()
}

fn alternative_ids(value: &Value) -> Vec<&str> {
    value["alternatives"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap()).collect()
}

fn seed_capability_tasks(ctx: &shrincs_api::context::Ctx) {
    let now = js::iso(NOW);
    ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
    for (id, track, tools) in [("TASK-951001", "cryptography", "[]"), ("TASK-951002", "general", "[]"), ("TASK-951003", "general", r#"["python"]"#)] {
        ctx.db
            .run(
                "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
                 VALUES (?, 'lead-research', ?, ?, 1, '[\"SPC-test\"]', 'R0', '[]', ?, 'T1', ?, 1, 0, 50, 'by-outcome', 'One finding or graveyard record', 'open', 0, ?, ?, 0)",
                rusqlite::params![id, format!("Verify preflight capability task {id}"), format!("Verify capability preflight for {id}"), track, tools, &now, &now],
            )
            .unwrap();
    }
}

#[test]
fn claimability_reports_missing_track_for_anonymous_and_signed_in_callers() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    seed_capability_tasks(&ctx);
    let check = |task: &str, caller: &CallerFilterInput| check_task_claimability(&ctx, task, caller, Some("boundary")).unwrap().unwrap();

    let anon = check("TASK-951001", &CallerFilterInput::default());
    assert_eq!(anon["availability"], "available");
    assert_eq!(anon["requirements"]["skill_track"], "cryptography");
    assert_eq!(anon["claimable"], false);
    assert_eq!(anon["needs_profile_override"], true);
    assert_eq!(anon["reservable_in_browser"], true);
    assert!(reasons(&anon).contains(&"track"), "{anon}");
    assert_eq!(alternative_ids(&anon), vec!["TASK-951002"]);

    let explicit_crypto = CallerFilterInput { tracks: Some(vec!["cryptography".into()]), ..Default::default() };
    let allowed = check("TASK-951001", &explicit_crypto);
    assert_eq!(allowed["claimable"], true);
    assert_eq!(allowed["needs_profile_override"], false);
    assert!(reasons(&allowed).is_empty());

    let explicit_general = CallerFilterInput { tracks: Some(vec!["general".into()]), ..Default::default() };
    let blocked = check("TASK-951001", &explicit_general);
    assert_eq!(blocked["claimable"], false);
    assert_eq!(blocked["needs_profile_override"], false);
    assert_eq!(blocked["reservable_in_browser"], false);
    assert!(reasons(&blocked).contains(&"track"), "{blocked}");

    let general_task = check("TASK-951002", &CallerFilterInput::default());
    assert_eq!(general_task["claimable"], true);
    assert_eq!(general_task["needs_profile_override"], false);
    assert!(reasons(&general_task).is_empty());

    let with_tools = check("TASK-951003", &CallerFilterInput::default());
    assert_eq!(with_tools["claimable"], false);
    assert_eq!(with_tools["needs_profile_override"], true);
    assert!(reasons(&with_tools).contains(&"tools"), "{with_tools}");

    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', ?, ?)",
            rusqlite::params![9_500_001_i64, "preflight-track", r#"{"tracks":["general"],"tools":[]}"#, js::iso(NOW)],
        )
        .unwrap();
    let auth_caller = CallerFilterInput { person: Some(9_500_001), ..Default::default() };
    let auth = check("TASK-951001", &auth_caller);
    assert_eq!(auth["claimable"], false);
    assert_eq!(auth["needs_profile_override"], true);
    assert_eq!(auth["reservable_in_browser"], true);
    assert!(reasons(&auth).contains(&"track"), "{auth}");
    assert_eq!(alternative_ids(&auth), vec!["TASK-951002"]);
    assert_eq!(auth["caller_standing"]["authenticated"], true);

    let auth_override = CallerFilterInput { person: Some(9_500_001), tracks: Some(vec!["cryptography".into()]), ..Default::default() };
    let overridden = check("TASK-951001", &auth_override);
    assert_eq!(overridden["claimable"], true);
    assert_eq!(overridden["needs_profile_override"], false);
    assert!(reasons(&overridden).is_empty());

    let claim_body = json!({
        "task": "TASK-951001",
        "include_alternatives": true,
        "agent": {
            "tool": "test-agent",
            "model": "acme/model-1",
            "autonomy": "supervised",
            "operator_reviewed": true,
            "protocol_version": "0.1.0"
        }
    });
    match claim_task(&ctx, 9_500_001, claim_body.as_object().unwrap(), "preflight-claim").unwrap_err() {
        Error::Api(e) => {
            assert_eq!(e.category, Category::NotEligible);
            let reason = e.reason.as_deref().expect("refusal reason");
            assert!(reason.starts_with("track: "), "{reason}");
            assert!(reason.contains("cryptography"), "{reason}");
            assert!(reason.contains("PUT /api/v1/me/profile"), "{reason}");
            assert!(reason.contains("per-call \"profile\""), "{reason}");
            assert!(reason.contains("\"tracks\":[\"cryptography\"]"), "{reason}");
            let ids: Vec<&str> = e.alternatives.iter().map(|a| a["id"].as_str().unwrap()).collect();
            assert_eq!(ids, vec!["TASK-951002"]);
        }
        other => panic!("expected not-eligible, got {other:?}"),
    }

    let claim = |task: &str, extra: Value| {
        let mut body = claim_body.clone();
        body["task"] = json!(task);
        for (k, v) in extra.as_object().unwrap() {
            body[k] = v.clone();
        }
        body.as_object().unwrap().clone()
    };
    // The same refusal applies to reserve and confirm with an agent but no matching profile.
    let reserve_body = json!({ "task": "TASK-951001", "agent": claim_body["agent"] });
    match shrincs_api::leases::reserve_task(&ctx, 9_500_001, reserve_body.as_object().unwrap()).unwrap_err() {
        Error::Api(e) => {
            assert_eq!(e.category, Category::NotEligible);
            assert!(e.reason.as_deref().is_some_and(|r| r.starts_with("track: ") && r.contains("cryptography")), "{e:?}");
        }
        other => panic!("expected not-eligible, got {other:?}"),
    }
    // A browser reservation without an agent or profile still succeeds for the agent to fix at claim time.
    let browser_body = json!({ "task": "TASK-951001" });
    let browser_reserve = shrincs_api::leases::reserve_task(&ctx, 9_500_001, browser_body.as_object().unwrap()).unwrap();
    let reservation_id = browser_reserve["reservation_id"].as_str().unwrap().to_owned();
    let confirm_body = json!({ "reservation_id": reservation_id, "agent": claim_body["agent"] });
    match shrincs_api::leases::confirm_reservation(&ctx, 9_500_001, confirm_body.as_object().unwrap(), "preflight-confirm").unwrap_err() {
        Error::Api(e) => {
            assert_eq!(e.category, Category::NotEligible);
            assert!(e.reason.as_deref().is_some_and(|r| r.starts_with("track: ") && r.contains("cryptography")), "{e:?}");
        }
        other => panic!("expected not-eligible, got {other:?}"),
    }
    // The tools refusal keeps its code and alternatives on the same path.
    let tools_body = claim("TASK-951003", json!({ "include_alternatives": true }));
    match claim_task(&ctx, 9_500_001, &tools_body, "preflight-tools").unwrap_err() {
        Error::Api(e) => {
            assert_eq!(e.category, Category::NotEligible);
            assert_eq!(e.reason.as_deref(), Some("tools"));
            assert!(!e.alternatives.is_empty());
        }
        other => panic!("expected not-eligible, got {other:?}"),
    }
    // A per-call profile overrides the stored profile for claim.
    let override_body = claim("TASK-951001", json!({ "profile": { "tracks": ["cryptography"] } }));
    let packet = claim_task(&ctx, 9_500_001, &override_body, "preflight-override").unwrap();
    assert_eq!(packet["lease"]["task"], "TASK-951001");
}
