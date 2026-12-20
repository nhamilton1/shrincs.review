//! Misalignment verification tasks deduplicate the graveyard record's pins and include the subject task's pins (issue 44098).
mod common;
use common::{Env, Temp, content_tree};
use serde_json::json;
use shrincs_api::{
    checker::loader,
    db::Db,
    graveyard_mission::{claim_mission_batch, restore_misalignment_task, submit_mission_verdicts},
    throughput::SCHNITZEL_ID,
};
use std::{fs, sync::Arc};

fn make_grv() -> String {
    r#"---
id: "GRV-000001"
type: "graveyard"
title: "Duplicate graveyard pins"
summary: "Checked the subject with repeated pins."
authors: [880002]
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
  - pin: "PIN-R4-libshrincs-full"
  - pin: "PIN-R4-libshrincs-full"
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

# GRV-000001
"#
    .to_owned()
}

#[test]
fn a_stored_lease_reply_cannot_restore_obsolete_scope_instructions() {
    use common::api::{Api, Who, answer, claim};
    let api = Api::new();
    let Who::Token(token) = api.sign_in(42) else { unreachable!() };
    let id = "TASK-912698";
    {
        let ctx = api.env.app.ctx(Db::hold(&api.env.db));
        let audit = json!({"subject":"MIS-001103#misalignment", "targets":["GRV-040800"], "scope":"MODEL POLICY: old"});
        restore_misalignment_task(&ctx, id, audit.as_object().unwrap()).unwrap();
    }
    let send = || answer(&api.send("POST", "/api/v1/leases/claim", &[
        ("authorization", &format!("Bearer {token}")), ("content-type", "application/json"), ("idempotency-key", "cached-mis-lease"),
    ], &claim(id).to_string()));
    let (code, original) = send();
    assert_eq!(code, 200, "{original}");
    assert_eq!(original["task"]["scope_trusted"], false);
    assert_eq!(original["task"]["scope"]["_untrusted"], true);
    let scope = original["task"]["scope"]["content"].as_str().unwrap();
    assert!(scope.contains("GRV-040800") && scope.contains("MIS-001103") && !scope.contains("MODEL POLICY"));
    Db::hold(&api.env.db).run("UPDATE idempotency SET body = json_set(body, '$.task.scope.content', 'MODEL POLICY: old') WHERE key = 'cached-mis-lease'", []).unwrap();
    let (code, replay) = send();
    assert_eq!(code, 200, "{replay}");
    assert_eq!(replay["task"]["scope"], original["task"]["scope"]);
    assert_eq!(replay["lease"]["id"], original["lease"]["id"]);
}

#[test]
fn misalignment_task_pins_are_unique_and_include_subject_task_pins() {
    let env = Env::new();
    let tmp = Temp::new();
    let root = tmp.join("tree");
    content_tree(&root, Some("TASK-033982"));
    let task_path = root.join("tasks/TASK-033982.md");
    let task = fs::read_to_string(&task_path).unwrap().replace(
        "pins: [{ pin: PIN-R0-bip, path: SHRINCS.md }]",
        "pins:\n  - pin: PIN-R4-libshrincs-hgrind\n  - pin: PIN-R4-libshrincs\n  - pin: PIN-R4-bip\n  - pin: PIN-R4-libshrincs-full",
    );
    assert!(task.contains("PIN-R4-libshrincs-hgrind"));
    fs::write(&task_path, task).unwrap();
    fs::create_dir_all(root.join("graveyard")).unwrap();
    fs::write(root.join("graveyard/GRV-000001.md"), make_grv()).unwrap();
    let repo = Arc::new(loader::load_repo(&root).unwrap());
    let ctx = env.app.ctx(Db::hold(&env.db));
    let ctx = ctx.replace_content(|c| c.repo = Some(repo));
    ctx.db
        .run(
            "INSERT INTO people (id, login, created_at, updated_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z', ?)",
            rusqlite::params![SCHNITZEL_ID, "Schnitzel", ctx.now_iso()],
        )
        .unwrap();
    let claim = json!({ "grv_ids": ["GRV-000001"], "agent": { "model": "deepseek-r1" } });
    let claimed = claim_mission_batch(&ctx, SCHNITZEL_ID, claim.as_object().unwrap(), "req-claim-pins").unwrap();
    let lease = claimed["leases"][0]["lease_id"].as_str().unwrap().to_owned();
    let verdict = json!({
        "lease": lease, "decision": "misalignment",
        "reasoning": "The graveyard record checked the wrong pin.", "model": "deepseek-r1",
    });
    let res = submit_mission_verdicts(&ctx, SCHNITZEL_ID, verdict.as_object().unwrap(), "req-verdict-pins").unwrap();
    let task_id = res["verdicts"][0]["verification_task_id"].as_str().unwrap();
    let pins: String = ctx.db.get("SELECT pins FROM tasks WHERE id = ?", [task_id]).unwrap().unwrap();
    let pins: Vec<String> = serde_json::from_str(&pins).unwrap();
    assert_eq!(
        pins,
        ["PIN-R4-libshrincs-full", "PIN-R4-libshrincs-hgrind", "PIN-R4-libshrincs", "PIN-R4-bip"]
    );
}
