//! #44461: an authenticated task-map caller can see whether at least one review passes dispatch eligibility at
//! generated_at. The flag is a nullable boolean, never names subjects or kinds, and is omitted when signed out.
mod common;
use common::{Env, NOW};
use rusqlite::params;
use serde_json::{Value, json};
use shrincs_api::{
    context::Ctx,
    db::Db,
    issue_map::{CallerFilterInput, build_open_tasks_map},
    js::iso,
};

fn person(ctx: &Ctx, id: i64, login: &str) {
    let at = iso(NOW);
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, capability, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 'T2', '{}', '{}', ?)",
            params![id, login, at],
        )
        .unwrap();
}

fn seed_review(ctx: &Ctx, id: &str, kind: &str, authors: &[i64], subject: &str, slots: i64) {
    let at = iso(NOW);
    ctx.db
        .run(
            "INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_authors, available_at, imported_at, backlog)
             VALUES (?, ?, ?, ?, 1, '[\"SPC-test\"]', 'R0', '[]', 'general', 'T1', '[]', ?, 0, 60, 'by-outcome', 'A review record', 'open', 1, ?, ?, ?, ?, 0)",
            params![id, kind, format!("Review {id}"), format!("Review {id}"), slots as f64, subject, json!(authors).to_string(), at, at],
        )
        .unwrap();
}

fn map(env: &Env, person: Option<i64>, model: Option<&str>) -> Value {
    let ctx = env.app.ctx(Db::hold(&env.db));
    build_open_tasks_map(
        &ctx,
        &CallerFilterInput { person, model: model.map(str::to_owned), ..Default::default() },
        Some("boundary"),
    )
    .unwrap()
}

#[test]
fn map_reports_review_eligibility_author_false_reviewer_true_filled_false_and_omits_signed_out() {
    let env = Env::new();
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
        for (id, login) in [(9_462_001, "map-review-author"), (9_462_002, "map-review-reviewer"), (9_462_003, "map-review-holder")] {
            person(&ctx, id, login);
        }
        seed_review(&ctx, "TASK-993101", "statement-check", &[9_462_001], "FND-099101#statement", 1);
    }

    let author = map(&env, Some(9_462_001), None);
    let reviewer = map(&env, Some(9_462_002), None);
    assert_eq!(author["caller_standing"]["has_eligible_review"], json!(false), "{author}");
    assert_eq!(reviewer["caller_standing"]["has_eligible_review"], json!(true), "{reviewer}");
    assert_eq!(author["review_counts"], reviewer["review_counts"]);
    assert_eq!(reviewer["review_counts"]["global"], json!(true));
    assert_eq!(reviewer["review_counts"]["dispatcher_only"], json!(true));
    assert_eq!(reviewer["review_counts"]["kinds"]["statement-check"], json!({ "open_tasks": 1, "unfilled_slots": 1 }));
    assert_eq!(reviewer["review_counts"]["kinds"]["finding-review"], json!({ "open_tasks": 0, "unfilled_slots": 0 }));

    let signed_out = map(&env, None, None);
    assert!(signed_out.get("caller_standing").is_none(), "{signed_out}");
    assert!(!signed_out.to_string().contains("has_eligible_review"));

    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        let at = iso(NOW);
        ctx.db
            .run(
                "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
                 VALUES ('LSE-993101', 'TASK-993101', 1, 9_462_003, 'statement-check', '{}', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'active', ?)",
                params![at, at, at],
            )
            .unwrap();
    }
    let author_filled = map(&env, Some(9_462_001), None);
    let reviewer_filled = map(&env, Some(9_462_002), None);
    assert_eq!(author_filled["caller_standing"]["has_eligible_review"], json!(false), "{author_filled}");
    assert_eq!(reviewer_filled["caller_standing"]["has_eligible_review"], json!(false), "{reviewer_filled}");
    assert_eq!(author_filled["review_counts"], reviewer_filled["review_counts"]);
    assert_eq!(reviewer_filled["review_counts"]["kinds"]["statement-check"], json!({ "open_tasks": 0, "unfilled_slots": 0 }));
}

#[test]
fn map_returns_null_when_review_eligibility_depends_on_an_undeclared_model() {
    let env = Env::new();
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run("DELETE FROM tasks WHERE id != 'unsolicited-finding'", []).unwrap();
        person(&ctx, 9_462_011, "map-review-model");
        seed_review(&ctx, "TASK-993102", "statement-check", &[], "MIS-099102#misalignment", 1);
    }

    let unknown = map(&env, Some(9_462_011), None);
    assert_eq!(unknown["caller_standing"]["has_eligible_review"], Value::Null, "{unknown}");
    let held = map(&env, Some(9_462_011), Some("claude-opus-5"));
    assert_eq!(held["caller_standing"]["has_eligible_review"], json!(false), "{held}");
    let open = map(&env, Some(9_462_011), Some("deepseek-v4.1-flash"));
    assert_eq!(open["caller_standing"]["has_eligible_review"], json!(true), "{open}");
}
