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
