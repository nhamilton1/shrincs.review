//! How long a content import holds the writer, on the records of a whole checkout. Ignored by default: it takes a minute.
//!
//!     cargo test --release --frozen --test import_writer_hold -- --ignored --nocapture
//!
//! `IMPORT_OLD_ROOT`: a checkout of an earlier commit (`git archive <sha> | tar -x -C <dir>`). It is imported first, so
//! the pass after it imports changed content, as a sync does. `IMPORT_PASSES`: how often this checkout is imported (4).
//! `IMPORT_UNPREPARED=1`: without `prepare_content_for_import`. Each pass prints its times and one hash over every table:
//! the hashes of two builds, and of a prepared and an unprepared run, must be equal.
mod common;
use shrincs_api::{checker::loader, db::Db, tasks::{import_repo, prepare_content_for_import}};
use std::{path::Path, sync::Arc, time::Instant};

#[test]
#[ignore = "imports a whole checkout several times"]
fn import_writer_hold() {
    let env = common::Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let passes: usize = std::env::var("IMPORT_PASSES").ok().and_then(|n| n.parse().ok()).unwrap_or(4);
    let old = std::env::var("IMPORT_OLD_ROOT").ok();
    let roots = old.iter().map(|o| Path::new(o.as_str())).chain(std::iter::repeat_n(common::checkout(), passes));
    let mut before: Option<Arc<_>> = None;
    for root in roots {
        let load = Instant::now();
        let repo = Arc::new(loader::load_repo_after(root, before.as_deref()).unwrap());
        let policy = Arc::new(loader::load_policy(root).unwrap());
        let loaded = load.elapsed();
        // As content sync does while it verifies, before it takes the writer.
        let prepare = Instant::now();
        if std::env::var_os("IMPORT_UNPREPARED").is_none() {
            prepare_content_for_import(&repo, &policy);
        }
        let prepared = prepare.elapsed();
        let staged = ctx.replace_content(|c| (c.policy, c.repo_root) = (policy, root.to_string_lossy().into()));
        let held = Instant::now();
        let result = staged.db.tx(|| import_repo(&staged, "content-sync", "system:content-sync", Some(repo.clone()), true)).unwrap();
        let held = held.elapsed();
        eprintln!(
            "load {} ms  prepare {} ms  import {} ms  ledger_posted {}  {}  {}",
            loaded.as_millis(), prepared.as_millis(), held.as_millis(), result.ledger_posted, common::hash_of_all_tables(&ctx.db), root.display(),
        );
        before = Some(repo);
    }
}
