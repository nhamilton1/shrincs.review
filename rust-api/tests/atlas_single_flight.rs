//! Requests that find the knowledge atlas stale at the same time share one build of it. Each build is a GB or more of memory on
//! production content, and every lease packet asks for the atlas, so after a content sync builds side by side ran the server out
//! of memory (2026-12-22).
mod common;
use common::*;
use shrincs_api::{
    checker::loader, context::{ApiConfig, ApiSecrets, App, Content, DiskLoader, Flags}, db::{Db, open_db, open_reader}, leases::prepare_lease_atlas,
    tasks::import_repo,
};
use std::sync::{Arc, Barrier, atomic::AtomicI64};

const READERS: usize = 8;

#[test]
fn requests_that_find_the_atlas_stale_together_share_one_build() {
    let t = Temp::new();
    let root = fixture();
    let repo = Arc::new(loader::load_repo(&root).unwrap());
    let content = Content { policy: loader::load_policy(checkout()).unwrap().into(), governance: loader::load_governance(&root).unwrap().into(), repo: Some(repo.clone()), repo_root: root.to_str().unwrap().into() };
    let app = Arc::new(App::new(Box::new(Clock(Arc::new(AtomicI64::new(NOW)))), Box::new(Nobody), Box::new(DiskLoader), ApiConfig::default(),
        ApiSecrets { internal_hmac_key: "hmac".into(), address_hash_key: "addr".into(), bot_request_key: "bot".into(), ..ApiSecrets::default() }, Flags::default(), content));
    // A database on disk, so that each request has a reader of its own, as on the server.
    let path = t.join("api.db");
    let writer = open_db(Some(&path)).unwrap();
    import_repo(&app.ctx(Db::hold(&writer)), "startup", "system:import", Some(repo.clone()), true).unwrap();
    let readers: Vec<_> = (0..READERS).map(|_| open_reader(&path).unwrap()).collect();
    let first = prepare_lease_atlas(&app.ctx(Db::hold_reader(&readers[0]))).unwrap().unwrap();

    for round in 0..5 {
        // New content in force: the atlas kept is stale, and every request that asks for it now finds that out at once.
        app.content.write().repo = Some(Arc::new(loader::load_repo_after(&root, Some(&repo)).unwrap()));
        let go = Arc::new(Barrier::new(READERS));
        let built: Vec<_> = std::thread::scope(|s| {
            let handles: Vec<_> = readers.iter().map(|r| {
                let (app, go) = (app.clone(), go.clone());
                s.spawn(move || {
                    let ctx = app.ctx(Db::hold_reader(r));
                    go.wait();
                    prepare_lease_atlas(&ctx).unwrap().unwrap()
                })
            }).collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert!(!Arc::ptr_eq(&built[0], &first), "round {round}: the atlas of the content before was handed out");
        let builds = built.iter().enumerate().filter(|(i, a)| !built[..*i].iter().any(|b| Arc::ptr_eq(a, b))).count();
        assert_eq!(builds, 1, "round {round}: {READERS} requests made {builds} atlases side by side");
    }
}
