//! A content import writes the same rows whether or not the content was prepared before the writer was taken
//! (`prepare_content_for_import`), and also when it was prepared under another policy than the one it is imported under.
mod common;
use common::{Env, Temp, checkout, content_tree, hash_of_all_tables};
use serde_json::{Value, json};
use shrincs_api::{checker::{loader, policy::Policy}, db::Db, graveyard_mission::enroll_graveyard_mission, tasks::{import_repo, prepare_content_for_import}};
use std::{path::{Path, PathBuf}, sync::Arc};

/// The fixture with one more task and some graveyard records and concept nodes of this checkout.
fn content(tmp: &Temp) -> PathBuf {
    let root = tmp.join("content");
    content_tree(&root, Some("TASK-000910"));
    for dir in ["graveyard", "graph/concepts"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
        let mut files: Vec<_> = std::fs::read_dir(checkout().join(dir)).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "md")).collect();
        files.sort();
        for file in files.iter().take(40) {
            std::fs::copy(file, root.join(dir).join(file.file_name().unwrap())).unwrap();
        }
    }
    root
}

/// Imports the content into a new database. `prepared_under`: the policy to prepare it with, if any.
fn rows_after_import(root: &Path, prepared_under: Option<&Policy>) -> (Env, String) {
    let env = Env::new();
    let (repo, policy) = (Arc::new(loader::load_repo(root).unwrap()), Arc::new(loader::load_policy(root).unwrap()));
    if let Some(p) = prepared_under {
        prepare_content_for_import(&repo, p);
    }
    let ctx = env.app.ctx(Db::hold(&env.db)).replace_content(|c| (c.policy, c.repo_root) = (policy, root.to_string_lossy().into()));
    ctx.db.tx(|| import_repo(&ctx, "content-sync", "system:content-sync", Some(repo), true)).unwrap();
    let hash = hash_of_all_tables(&ctx.db);
    drop(ctx);
    (env, hash)
}

#[test]
fn a_prepared_import_writes_the_same_rows() {
    let tmp = Temp::new();
    let root = content(&tmp);
    let policy = loader::load_policy(&root).unwrap();
    let (env, unprepared) = rows_after_import(&root, None);
    assert!(env.rows("SELECT COUNT(*) AS n FROM graveyard_mission_items")[0]["n"].as_i64().unwrap() > 0, "the content has graveyard records");
    assert_eq!(rows_after_import(&root, Some(&policy)).1, unprepared);
    // Prepared under lists that give other mission tiers: the import must not use it.
    let mut other = Policy(policy.0.clone());
    other.0["points"]["core_library_pins"] = json!(["net-explorer", "net-node"]);
    other.0["points"]["inventory_only_pins"] = json!(["net-wallet"]);
    assert_eq!(rows_after_import(&root, Some(&other)).1, unprepared);
}

/// The statements of tasks.rs that read the tasks of one subject during an import, as they are there. The index on open
/// tasks (migration v26) must not be chosen: SQLite then reads every open task once for each decided finding or subject,
/// which was four fifths of the time an import held the writer.
#[test]
fn the_tasks_of_a_subject_are_found_by_subject() {
    let db = shrincs_api::db::open_db(None).unwrap();
    let db = Db::hold(&db);
    let plan = |sql: &str, params: &[&str]| {
        let rows = db.all::<(i64, i64, i64, String)>(&format!("EXPLAIN QUERY PLAN {sql}"), shrincs_api::db::params_from_iter(params.iter().copied())).unwrap();
        rows.into_iter().map(|r| r.3).collect::<Vec<_>>().join(" | ")
    };
    let decided = plan("SELECT id FROM tasks WHERE synthetic = 1 AND subject IN (?,?) AND subject IS NOT NULL AND +base_state = 'open' ORDER BY id", &["F", "F#escalation"]);
    assert!(decided.contains("INDEX tasks_subject_only") && !decided.contains("tasks_base_state_id"), "{decided}");
    let of_subject = plan("SELECT id FROM tasks WHERE synthetic = 1 AND kind IN ('object-review', 'statement-check') AND subject = ? AND +base_state = ?", &["S", "open"]);
    assert!(of_subject.contains("INDEX tasks_subject") && !of_subject.contains("tasks_base_state_id"), "{of_subject}");
    // What the plain form of the first statement does.
    let plain = plan("SELECT id FROM tasks WHERE synthetic = 1 AND subject IN (?,?) AND base_state = 'open'", &["F", "F#escalation"]);
    assert!(plain.contains("tasks_base_state_id"), "{plain}");
}

shrincs_api::row! {
    #[derive(PartialEq)]
    struct NamedColumns { second: i64, first: String }
}

/// A `row!` struct finds its columns by name once per statement, wherever they are in the result.
#[test]
fn a_row_struct_reads_its_columns_by_name() {
    let db = shrincs_api::db::open_db(None).unwrap();
    let db = Db::hold(&db);
    let want = NamedColumns { second: 2, first: "x".into() };
    assert_eq!(db.all::<NamedColumns>("SELECT 'x' AS first, 0 AS other, 2 AS second UNION ALL SELECT 'x', 0, 2", []).unwrap(), [want.clone(), want.clone()]);
    assert_eq!(db.get::<NamedColumns>("SELECT 2 AS second, 'x' AS first", []).unwrap(), Some(want));
    // A column that is not there is an error at the first row, and none without a row.
    assert!(db.all::<NamedColumns>("SELECT 2 AS second", []).is_err());
    assert!(db.get::<NamedColumns>("SELECT 2 AS second", []).is_err());
    assert_eq!(db.all::<NamedColumns>("SELECT 2 AS second WHERE 0", []).unwrap(), []);
}

#[test]
fn enrolling_again_writes_only_what_changed() {
    let tmp = Temp::new();
    let root = content(&tmp);
    let (env, _) = rows_after_import(&root, None);
    let ctx = env.app.ctx(Db::hold(&env.db));
    let items = || ctx.db.all::<Value>("SELECT * FROM graveyard_mission_items ORDER BY grv_id", []).unwrap();
    let writes = || ctx.db.count("SELECT total_changes()", []).unwrap();
    let before = items();
    let first = before[0]["grv_id"].as_str().unwrap().to_owned();
    // Nothing changed: every record counts, and no row is written.
    let written = writes();
    assert_eq!(enroll_graveyard_mission(&ctx, ctx.repo.as_deref()).unwrap(), before.len() as i64);
    assert_eq!((writes(), items()), (written, before.clone()));
    // A changed item is written back, and only that one.
    ctx.db.run("UPDATE graveyard_mission_items SET kind = 'other', subject = 'elsewhere' WHERE grv_id = ?", [&first]).unwrap();
    let written = writes();
    assert_eq!(enroll_graveyard_mission(&ctx, ctx.repo.as_deref()).unwrap(), before.len() as i64);
    assert_eq!((writes(), items()), (written + 1, before));
}
