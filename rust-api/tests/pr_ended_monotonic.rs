//! Regression test: stale `pr.closed` webhook redelivery must not regress a `merged` PR back to `closed`.
use serde_json::{Value, json};
use shrincs_api::{
    checker::loader,
    context::{ApiConfig, ApiSecrets, App, CallError, Content, DiskLoader, Flags, Host, Outbound},
    db::{Db, open_db},
    ops::handle_event,
};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering::SeqCst},
    },
};

struct Clock(Arc<AtomicI64>);
impl Host for Clock {
    fn now(&self) -> i64 {
        self.0.load(SeqCst)
    }
    fn random(&self) -> f64 {
        0.5
    }
    fn random_bytes(&self, n: usize) -> Vec<u8> {
        static N: AtomicUsize = AtomicUsize::new(1);
        vec![N.fetch_add(1, SeqCst) as u8; n]
    }
}

struct Nobody;
impl Outbound for Nobody {
    fn call(&self, dep: &str, func: &str, _: &[Value]) -> Result<Value, CallError> {
        Err(CallError::Other(json!({ "unexpected": format!("{dep}.{func}") })))
    }
}

#[test]
fn stale_pr_closed_does_not_regress_merged_pr() {
    let checkout = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    let root = checkout.join("tests/fixtures/content");
    let policy = loader::load_policy(&checkout).expect("load policy");
    let governance = loader::load_governance(&root).expect("load governance");
    let repo = Arc::new(loader::load_repo(&root).expect("load repo"));
    let content = Content {
        policy: Arc::new(policy),
        governance: Arc::new(governance),
        repo: Some(repo),
        repo_root: root.to_str().unwrap().into(),
    };
    let app = Arc::new(App::new(
        Box::new(Clock(Arc::new(AtomicI64::new(1_797_300_000_000)))),
        Box::new(Nobody),
        Box::new(DiskLoader),
        ApiConfig::default(),
        ApiSecrets::default(),
        Flags::default(),
        content,
    ));
    let db = open_db(None).expect("in-memory db");
    let ctx = app.ctx(Db::hold(&db));

    let open_ev = json!({ "type": "pr.opened", "pr": 42, "author": 1001, "author_login": "contrib", "checks": "passing" });
    handle_event(&ctx, open_ev.as_object().unwrap(), "req-open").expect("pr.opened");

    let merge_ev = json!({ "type": "pr.merged", "pr": 42 });
    let merged = handle_event(&ctx, merge_ev.as_object().unwrap(), "req-merge").expect("pr.merged");
    assert_eq!(merged["state"], "merged");

    let stale_close = json!({ "type": "pr.closed", "pr": 42 });
    let out = handle_event(&ctx, stale_close.as_object().unwrap(), "req-stale-close").expect("pr.closed");
    assert_eq!(out["recorded"], false);
    assert_eq!(out["state"], "merged");

    let state: Option<String> = ctx.db.get("SELECT state FROM prs WHERE pr = ?", [42i64]).expect("query prs");
    assert_eq!(state.as_deref(), Some("merged"));
}
