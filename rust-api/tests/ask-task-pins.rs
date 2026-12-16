//! ASK tasks copy the pin IDs cited by their question's actual targets (issue 47944).
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    checker::{loader, model::RecordFile},
    db::Db,
    implementers::{AskInput, AskKind, restore_ask_task, store_ask},
};
use std::{path::Path, sync::Arc};

#[test]
fn ask_task_copies_pins_from_its_actual_targets() {
    let env = Env::new();
    let mut repo = loader::load_repo(Path::new(&env.root())).unwrap();
    repo.nodes.push(Arc::new(RecordFile {
        path: "graph/code/COD-net-node-p521-params.md".into(),
        body: String::new(),
        data: json!({
            "id": "COD-net-node-p521-params",
            "type": "code-location",
            "title": "P-521 parameters",
            "summary": "Curve constants.",
            "authors": [9000003],
            "baseline": "R0",
            "pins": [
                { "pin": "PIN-R0-net-node", "path": "src/crypto/p521.cpp" },
                { "pin": "PIN-R0-net-node", "path": "src/script/p2mr.cpp" },
                { "pin": "PIN-R0-bip", "path": "SHRINCS.md" }
            ]
        }),
    }));
    let baseline = repo.baseline_current.clone();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let ctx = ctx.replace_content(|c| c.repo = Some(Arc::new(repo)));
    let entry = ctx
        .db
        .tx(|| {
            store_ask(
                &ctx,
                AskKind::Question,
                777,
                AskInput {
                    title: "P-521 parameter parsing".into(),
                    question: "Does the P-521 parameter parser reject a scalar at or above the group order?".into(),
                    why: None,
                    targets: vec![
                        "COD-net-node-p521-params".into(),
                        "PIN-R0-bip".into(),
                        "COD-net-node-p521-params".into(),
                        "SPC-not-in-repo".into(),
                    ],
                    subject: "general".into(),
                },
                true,
                "req-ask-pins",
            )
        })
        .unwrap();
    let task = entry.round_task.unwrap();
    let pins: String = ctx.db.get("SELECT pins FROM tasks WHERE id = ?", [&task]).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Vec<String>>(&pins).unwrap(), vec!["PIN-R0-net-node", "PIN-R0-bip"]);
    let audit: String = ctx.db
        .get("SELECT data FROM audit WHERE object = ? AND op = 'task.synthesize' ORDER BY seq DESC LIMIT 1", [&task])
        .unwrap()
        .unwrap();
    let audit: Value = serde_json::from_str(&audit).unwrap();
    assert_eq!(audit["pins"], json!(["PIN-R0-net-node", "PIN-R0-bip"]));
    assert_eq!(audit["baseline"], json!(baseline));
}

fn target_node(pins: Value) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: "graph/code/COD-restore-target.md".into(),
        body: String::new(),
        data: json!({
            "id": "COD-restore-target",
            "type": "code-location",
            "title": "Restore target",
            "summary": "Test target.",
            "authors": [9000003],
            "baseline": "R0",
            "pins": pins
        }),
    })
}

#[test]
fn rebuild_restores_recorded_ask_pins_and_baseline() {
    let env = Env::new();
    let root = env.root();
    let mut original = loader::load_repo(Path::new(&root)).unwrap();
    original.nodes.push(target_node(json!([
        { "pin": "PIN-R0-z", "path": "SHRINCS.md" },
        { "pin": "PIN-R0-a", "path": "SHRINCS.md" }
    ])));
    original.baseline_current = "R7".into();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let ctx = ctx.replace_content(|c| c.repo = Some(Arc::new(original)));
    let entry = ctx
        .db
        .tx(|| {
            store_ask(
                &ctx,
                AskKind::Question,
                777,
                AskInput {
                    title: "Restore pins".into(),
                    question: "Does rebuild restore the recorded pins and baseline?".into(),
                    why: None,
                    targets: vec!["COD-restore-target".into()],
                    subject: "general".into(),
                },
                true,
                "req-restore-pins",
            )
        })
        .unwrap();
    let task = entry.round_task.unwrap();
    let recorded: String = ctx.db
        .get("SELECT data FROM audit WHERE object = ? AND op = 'task.synthesize' ORDER BY seq DESC LIMIT 1", [&task])
        .unwrap()
        .unwrap();
    let recorded: Value = serde_json::from_str(&recorded).unwrap();
    assert_eq!(recorded["pins"], json!(["PIN-R0-z", "PIN-R0-a"]));
    assert_eq!(recorded["baseline"], json!("R7"));

    let restore = |repo: Option<Arc<RecordFile>>, data: &Value| {
        let mut fresh = loader::load_repo(Path::new(&root)).unwrap();
        if let Some(node) = repo {
            fresh.nodes.push(node);
        }
        let ctx = ctx.replace_content(|c| c.repo = Some(Arc::new(fresh)));
        ctx.db.run("DELETE FROM tasks WHERE id = ?", [&task]).unwrap();
        restore_ask_task(&ctx, &task, data.as_object().unwrap()).unwrap();
        let pins: String = ctx.db.get("SELECT pins FROM tasks WHERE id = ?", [&task]).unwrap().unwrap();
        let baseline: String = ctx.db.get("SELECT baseline FROM tasks WHERE id = ?", [&task]).unwrap().unwrap();
        (serde_json::from_str::<Vec<String>>(&pins).unwrap(), baseline)
    };
    let changed = || Some(target_node(json!([{ "pin": "PIN-R0-changed", "path": "SHRINCS.md" }])));
    let recorded_pins = vec!["PIN-R0-z".to_owned(), "PIN-R0-a".to_owned()];
    // Changed target pins and baseline in the fresh checkout are ignored in favour of the recorded values.
    assert_eq!(restore(changed(), &recorded), (recorded_pins.clone(), "R7".to_owned()));
    // A missing target still restores the recorded pins.
    assert_eq!(restore(None, &recorded), (recorded_pins, "R7".to_owned()));
    // An explicitly recorded empty list stays empty even when the checkout target cites pins.
    let mut empty = recorded.as_object().unwrap().clone();
    empty.insert("pins".into(), json!([]));
    assert_eq!(restore(changed(), &Value::Object(empty)), (Vec::new(), "R7".to_owned()));
    // Old entries without pins or baseline fall back to the replay checkout.
    let mut old = recorded.as_object().unwrap().clone();
    old.remove("pins");
    old.remove("baseline");
    assert_eq!(restore(changed(), &Value::Object(old)), (vec!["PIN-R0-changed".to_owned()], "R0".to_owned()));
}
