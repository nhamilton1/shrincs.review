//! Follow-up task synthesis resolves pins from registered follow-up targets separately from inherited parent context (issue 56840).
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    checker::{
        frontmatter::parse_front_matter,
        loader,
        model::{RecordFile, RepoContent},
    },
    db::Db,
    tasks::import_repo,
};
use std::{path::Path, sync::Arc};

fn target_node(id: &str, pins: &[&str]) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("graph/code/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "type": "code-location",
            "title": format!("Target {id}"),
            "summary": "Test target.",
            "authors": [9000003],
            "baseline": "R0",
            "pins": pins.iter().map(|pin| json!({ "pin": pin, "path": "SHRINCS.md" })).collect::<Vec<_>>(),
        }),
    })
}

fn set_follow_ups(repo: &mut RepoContent, follow_ups: Value) {
    let old = repo.findings.iter().find(|b| b.finding.id() == "FND-000001").unwrap().finding.clone();
    let mut data = old.data.clone();
    data.as_object_mut().unwrap().insert("follow_ups".into(), follow_ups);
    let finding = Arc::new(RecordFile { path: old.path.clone(), data, body: old.body.clone() });
    repo.findings.iter_mut().find(|b| b.finding.id() == "FND-000001").unwrap().finding = finding;
}

fn import_in_place(env: &Env, request_id: &str, change: impl FnOnce(&mut RepoContent)) {
    let mut repo = loader::load_repo(Path::new(&env.root())).unwrap();
    change(&mut repo);
    let ctx = env.app.ctx(Db::hold(&env.db));
    import_repo(&ctx, request_id, "system:import", Some(Arc::new(repo)), true).unwrap();
}

fn follow_up_task(env: &Env, subject: &str) -> (String, Vec<String>) {
    let ctx = env.app.ctx(Db::hold(&env.db));
    let (id, pins): (String, String) = ctx
        .db
        .get("SELECT id, pins FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject = ? AND subject_round = 1", [subject])
        .unwrap()
        .unwrap();
    (id, serde_json::from_str(&pins).unwrap())
}

fn follow_up_pins(env: &Env, subject: &str) -> Vec<String> {
    follow_up_task(env, subject).1
}

fn rebaseline_audits(env: &Env, task: &str) -> Vec<Value> {
    let ctx = env.app.ctx(Db::hold(&env.db));
    ctx.db
        .all::<String>("SELECT data FROM audit WHERE object = ? AND op = 'task.rebaseline' ORDER BY seq", [task])
        .unwrap()
        .into_iter()
        .map(|data| serde_json::from_str(&data).unwrap())
        .collect()
}

#[test]
fn followup_targets_include_registered_target_pins_before_inherited_parent_pins() {
    let env = Env::new();
    import_in_place(&env, "followup-targets-disjoint", |repo| {
        repo.nodes.push(target_node("COD-ext-target-a", &["PIN-R0-target-a"]));
        repo.nodes.push(target_node("IMP-ext-target-b", &["PIN-R0-target-b"]));
        set_follow_ups(
            repo,
            json!([{
                "title": "Check the target assembly",
                "question": "Does the target assembly use the cited s2n-bignum pin?",
                "why": "The follow-up names repositories the parent task did not pin.",
                "targets": ["COD-ext-target-a", "IMP-ext-target-b"],
                "suggested_kind": "lead-research"
            }]),
        );
    });
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-target-a", "PIN-R0-target-b", "PIN-R0-bip"]);
}

#[test]
fn followup_targets_missing_mappings_keep_inherited_parent_pins() {
    let env = Env::new();
    import_in_place(&env, "followup-targets-missing", |repo| {
        repo.nodes.push(target_node("COD-empty-target", &[]));
        set_follow_ups(
            repo,
            json!([{
                "title": "Check unregistered targets",
                "question": "Should unregistered follow-up targets leave inherited parent pins intact?",
                "why": "A target record may not be mapped in the checkout yet.",
                "targets": ["COD-empty-target", "IMP-not-registered"],
                "suggested_kind": "lead-research"
            }]),
        );
    });
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-bip"]);
}

fn setup_dedup(repo: &mut RepoContent) {
    repo.nodes.push(target_node("COD-dup-a", &["PIN-R0-a", "PIN-R0-bip", "PIN-R0-a"]));
    repo.nodes.push(target_node("COD-dup-b", &["PIN-R0-bip", "PIN-R0-b", "PIN-R0-a"]));
    set_follow_ups(
        repo,
        json!([{
            "title": "Check repeated target pins",
            "question": "Do repeated target and parent pins keep their first-seen order?",
            "why": "Targets can repeat pins across records and the parent context.",
            "targets": ["COD-dup-a", "COD-dup-b", "COD-dup-a"],
            "suggested_kind": "lead-research"
        }]),
    );
}

#[test]
fn followup_targets_resolve_each_task_from_one_shared_index_in_target_order() {
    let env = Env::new();
    import_in_place(&env, "followup-targets-batched", |repo| {
        repo.nodes.push(target_node("COD-batch-a", &["PIN-R0-a1", "PIN-R0-shared", "PIN-R0-a1"]));
        repo.nodes.push(target_node("IMP-batch-b", &["PIN-R0-b1", "PIN-R0-shared"]));
        set_follow_ups(
            repo,
            json!([
                {
                    "title": "Check the first target order",
                    "question": "Does the first follow-up keep its own target order before inherited context?",
                    "why": "Two follow-ups share one import and one target index.",
                    "targets": ["COD-batch-a", "IMP-batch-b"],
                    "suggested_kind": "lead-research"
                },
                {
                    "title": "Check the reversed target order",
                    "question": "Does the second follow-up keep its reversed target order and own deduplication?",
                    "why": "The shared index must not leak the first task's target order or dedupe into the second.",
                    "targets": ["IMP-batch-b", "COD-batch-a", "IMP-not-registered", "IMP-batch-b"],
                    "suggested_kind": "lead-research"
                }
            ]),
        );
    });
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-a1", "PIN-R0-shared", "PIN-R0-b1", "PIN-R0-bip"]);
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-2"), ["PIN-R0-b1", "PIN-R0-shared", "PIN-R0-a1", "PIN-R0-bip"]);
}

fn checkout_node(path: &str) -> Arc<RecordFile> {
    let text = std::fs::read_to_string(common::checkout().join(path)).unwrap();
    let (data, body) = parse_front_matter(&text, path).unwrap();
    Arc::new(RecordFile { path: path.into(), data, body })
}

#[test]
fn followup_targets_resolve_the_issue_56840_s2n_bignum_pin() {
    let env = Env::new();
    import_in_place(&env, "followup-targets-s2n", |repo| {
        repo.nodes.push(checkout_node("graph/implementations/IMP-ext-s2n-bignum-p521.md"));
        repo.nodes.push(checkout_node("graph/code/COD-ext-s2n-bignum-p521-asm.md"));
        set_follow_ups(
            repo,
            json!([{
                "title": "Compare the s2n-bignum P-521 target with the parent implementation",
                "question": "Do both s2n-bignum targets cite the P-521 pin under review?",
                "why": "Both target records cite PIN-EXT-ext-s2n-bignum-p521 in the issue.",
                "targets": ["IMP-ext-s2n-bignum-p521", "COD-ext-s2n-bignum-p521-asm"],
                "suggested_kind": "lead-research"
            }]),
        );
    });
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-EXT-ext-s2n-bignum-p521", "PIN-R0-bip"]);
}

fn setup_single_target(repo: &mut RepoContent, pin: &str) {
    repo.nodes.push(target_node("COD-update-target", &[pin]));
    set_follow_ups(
        repo,
        json!([{
            "title": "Check an updating target pin",
            "question": "Does an existing open follow-up task follow its target pin and record the change?",
            "why": "Reimports must update open task pins and audit the rebaseline without duplicating tasks.",
            "targets": ["COD-update-target"],
            "suggested_kind": "lead-research"
        }]),
    );
}

#[test]
fn followup_targets_update_open_task_and_audit_but_keep_done_task_pins() {
    let env = Env::new();
    import_in_place(&env, "followup-targets-update-1", |repo| setup_single_target(repo, "PIN-R0-first"));
    let (task, pins) = follow_up_task(&env, "LEAD-auto-FND-000001-1");
    assert_eq!(pins, ["PIN-R0-first", "PIN-R0-bip"]);
    assert!(rebaseline_audits(&env, &task).is_empty());

    // Identical reimports leave the pins and audit log alone.
    import_in_place(&env, "followup-targets-update-2", |repo| setup_single_target(repo, "PIN-R0-first"));
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-first", "PIN-R0-bip"]);
    assert!(rebaseline_audits(&env, &task).is_empty());

    // An open task follows changed target pins and records the prior pins in its audit entry.
    import_in_place(&env, "followup-targets-update-3", |repo| setup_single_target(repo, "PIN-R0-second"));
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-second", "PIN-R0-bip"]);
    let audits = rebaseline_audits(&env, &task);
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0]["pins"], json!(["PIN-R0-second", "PIN-R0-bip"]));
    assert_eq!(audits[0]["prior"]["pins"], json!(["PIN-R0-first", "PIN-R0-bip"]));

    import_in_place(&env, "followup-targets-update-4", |repo| setup_single_target(repo, "PIN-R0-second"));
    assert_eq!(rebaseline_audits(&env, &task).len(), 1);

    // A done task keeps the pins it was reviewed at and is not rebaselined.
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db.run("UPDATE tasks SET base_state = 'done' WHERE id = ?", [&task]).unwrap();
    }
    import_in_place(&env, "followup-targets-update-5", |repo| setup_single_target(repo, "PIN-R0-third"));
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-second", "PIN-R0-bip"]);
    assert_eq!(rebaseline_audits(&env, &task).len(), 1);
    let ctx = env.app.ctx(Db::hold(&env.db));
    assert_eq!(
        ctx.db.count("SELECT COUNT(*) AS n FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject = 'LEAD-auto-FND-000001-1'", []).unwrap(),
        1
    );
}

#[test]
fn followup_targets_deduplicate_pins_stably_across_targets_and_parent_context() {
    let env = Env::new();
    import_in_place(&env, "followup-targets-dedup-1", setup_dedup);
    let expected = ["PIN-R0-a", "PIN-R0-bip", "PIN-R0-b"];
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), expected);
    import_in_place(&env, "followup-targets-dedup-2", setup_dedup);
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), expected);
    let ctx = env.app.ctx(Db::hold(&env.db));
    let count: i64 = ctx
        .db
        .count("SELECT COUNT(*) AS n FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject = 'LEAD-auto-FND-000001-1'", [])
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn followup_synthesis_handles_more_than_sqlite_variable_limit_of_parents_and_leases() {
    let env = Env::new();
    // Both lease_ids and parent_ids exceed SQLite's default SQLITE_MAX_VARIABLE_NUMBER (32,766).
    let over_limit = 33_000usize;
    import_in_place(&env, "followup-over-sqlite-max-vars", |repo| {
        repo.graveyard.reserve(over_limit * 2);
        for i in 1..=over_limit {
            let grv_id = format!("GRV-{i:06}");
            repo.graveyard.push(Arc::new(RecordFile {
                path: format!("graveyard/{grv_id}.md"),
                body: String::new(),
                data: json!({
                    "id": grv_id,
                    "title": "Null check",
                    "summary": "Holds.",
                    "authors": [9000003],
                    "baseline": "R0",
                    "lease": format!("L-{i:06}"),
                    "targets": ["SPC-state"],
                    "follow_ups": [{
                        "title": format!("Lease follow-up {i}"),
                        "question": format!("Does lease invariant {i} hold?"),
                        "targets": ["SPC-state"],
                        "suggested_kind": "lead-research"
                    }]
                }),
            }));
        }
        for i in (over_limit + 1)..=(over_limit * 2) {
            let grv_id = format!("GRV-{i:06}");
            repo.graveyard.push(Arc::new(RecordFile {
                path: format!("graveyard/{grv_id}.md"),
                body: String::new(),
                data: json!({
                    "id": grv_id,
                    "title": "Null check",
                    "summary": "Holds.",
                    "authors": [9000003],
                    "baseline": "R0",
                    "task": format!("TASK-{i:06}"),
                    "targets": ["SPC-state"],
                    "follow_ups": [{
                        "title": format!("Task follow-up {i}"),
                        "question": format!("Does task invariant {i} hold?"),
                        "targets": ["SPC-state"],
                        "suggested_kind": "lead-research"
                    }]
                }),
            }));
        }
        // Also verify a real parent task's pins still inherit through the json_each lookup.
        set_follow_ups(
            repo,
            json!([{
                "title": "Verify parent pin inheritance past variable limit",
                "question": "Does parent lineage still resolve when >32,766 parent IDs are queried?",
                "targets": ["SPC-state"],
                "suggested_kind": "lead-research"
            }]),
        );
    });
    assert_eq!(follow_up_pins(&env, "LEAD-auto-FND-000001-1"), ["PIN-R0-bip"]);
}
