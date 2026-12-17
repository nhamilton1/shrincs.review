//! A settlement re-post after a digest refresh keeps the original agent of the same (person, event, subject), even
//! when that agent is null (issue 47281).
mod common;
use common::{Clock, Nobody, NOW};
use serde_json::{Value, json};
use shrincs_api::{
    checker::{
        loader,
        model::{RecordFile, RepoContent},
    },
    context::{App, Content, Ctx, DiskLoader},
    db::{Db, open_db},
    js,
    ops::{LedgerInput, post_ledger},
    tasks::import_repo,
};
use std::{
    path::Path,
    sync::{Arc, atomic::AtomicI64},
};

const DIGEST: &str = "DIG-core-protocol-0002";
const AUTHOR: i64 = 7201;
const R1: i64 = 7202;
const R2: i64 = 7203;

fn load(root: &Path) -> Arc<RepoContent> {
    Arc::new(loader::load_repo(root).unwrap())
}

fn app_for(root: &Path, repo: Arc<RepoContent>) -> Arc<App> {
    let content = Content {
        policy: loader::load_policy(common::checkout()).unwrap().into(),
        governance: loader::load_governance(root).unwrap().into(),
        repo: Some(repo),
        repo_root: root.to_str().unwrap().into(),
    };
    Arc::new(App::new(
        Box::new(Clock(Arc::new(AtomicI64::new(NOW)))),
        Box::new(Nobody),
        Box::new(DiskLoader),
        Default::default(),
        Default::default(),
        Default::default(),
        content,
    ))
}

fn repo_with(root: &Path, node: Option<Arc<RecordFile>>, reviews: &[Arc<RecordFile>]) -> Arc<RepoContent> {
    let mut repo = loader::load_repo(root).unwrap();
    if let Some(node) = node {
        repo.nodes.push(node);
    }
    repo.reviews.extend(reviews.iter().cloned());
    Arc::new(repo)
}

fn review(id: &str, reviewer: i64) -> Arc<RecordFile> {
    let blob = "a".repeat(40);
    Arc::new(RecordFile {
        path: format!("reviews/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "type": "review",
            "title": format!("Object review of {DIGEST}"),
            "summary": "Fixture digest review.",
            "authors": [reviewer],
            "agent": { "tool": "claude-code", "model": "claude-opus-5-5", "autonomy": "autopilot", "operator_reviewed": false, "protocol_version": "0.3.9" },
            "created": "2026-12-15",
            "updated": "2026-12-15",
            "license": "MIT",
            "subject": DIGEST,
            "subject_blob_sha": blob,
            "review_round": 1,
            "lease": "LSE-000200",
            "verdict": "valid",
            "reproduction": "not-applicable",
            "reviewer_confidence": 0.9
        }),
    })
}

fn digest(agent: Value) -> Arc<RecordFile> {
    let merkle_root = "a".repeat(64);
    let sha256 = "b".repeat(64);
    Arc::new(RecordFile {
        path: format!("web/digests/{DIGEST}.md"),
        body: String::new(),
        data: json!({
            "id": DIGEST,
            "type": "web-digest",
            "title": "Digest: fixture refresh",
            "summary": "Fixture digest of null results.",
            "authors": [AUTHOR],
            "agent": agent,
            "created": "2026-12-15",
            "updated": "2026-12-15",
            "baseline": "R4",
            "license": "MIT",
            "stratum": "core-protocol",
            "targets": ["COD-bip-impl-fxmss-pubkey-from-sig"],
            "themes": ["fixture"],
            "inputs_merkle_root": merkle_root,
            "records": [{ "id": "GRV-000001", "sha256": sha256, "state": "accepted" }]
        }),
    })
}

type Row = (i64, i64, f64, String, String, Option<String>, Option<i64>);

fn model(agent: &Option<String>) -> Option<String> {
    let value = js::parse(agent.as_deref()?)?;
    value.get("model")?.as_str().map(str::to_owned)
}

#[test]
fn a_digest_repost_after_a_refresh_keeps_its_first_agent() {
    let root = common::checkout().join("tests/fixtures/content");
    let base = load(&root);
    let app = app_for(&root, base.clone());
    let db = open_db(None).unwrap();
    let ctx = app.ctx(Db::hold(&db));
    import_repo(&ctx, "startup", "system:import", Some(base), true).unwrap();

    let original = json!({
        "tool": "claude-code", "model": "claude-opus-5-5", "autonomy": "autopilot", "operator_reviewed": false, "protocol_version": "0.3.9"
    });
    let refresher = json!({
        "tool": "opencode", "model": "glm-5.4", "autonomy": "autopilot", "operator_reviewed": false, "protocol_version": "0.3.9"
    });
    let reviews = vec![review("REV-900201", R1), review("REV-900202", R2)];
    let rows = || ctx.db.all::<Row>("SELECT seq, person, centipoints, event, subject, agent, reverses FROM ledger WHERE subject = ? ORDER BY seq", [DIGEST]).unwrap();

    import_repo(&ctx, "r0", "system:import", Some(repo_with(&root, Some(digest(original.clone())), &reviews)), true).unwrap();
    let initial: Vec<Row> = rows().into_iter().filter(|r| r.1 == AUTHOR && r.3 == "web-digest-accepted").collect();
    assert_eq!(initial.len(), 1);
    let first = initial[0].clone();
    assert_eq!(model(&first.5), Some("claude-opus-5-5".to_owned()));

    // Taking the digest away copies the reversed row's agent (existing take-back semantics).
    import_repo(&ctx, "r1", "system:import", Some(repo_with(&root, None, &reviews)), true).unwrap();
    let take_back = rows().into_iter().find(|r| r.6 == Some(first.0)).unwrap();
    assert_eq!(take_back.5, first.5);
    let reason: Option<String> = ctx.db.get("SELECT reversal_reason FROM ledger WHERE seq = ?", [take_back.0]).unwrap().unwrap();
    assert_eq!(
        reason.as_deref(),
        Some(format!("Record {DIGEST} is no longer on main (was paying web-digest-accepted)").as_str())
    );

    // An earlier buggy settlement already re-posted the refreshed agent (as seq 169391 did).
    post_ledger(&ctx, &LedgerInput {
        person: AUTHOR,
        centipoints: first.2,
        event: "web-digest-accepted".into(),
        subject: DIGEST.into(),
        agent: refresher.clone(),
        reversal_reason: None,
    }, "system:settle", "historical-repost", None).unwrap();
    let refreshed = repo_with(&root, Some(digest(refresher.clone())), &reviews);
    let before_refresh_import = rows().last().unwrap().0;
    import_repo(&ctx, "r2", "system:import", Some(refreshed.clone()), true).unwrap();
    let digest_posts: Vec<Row> = rows().into_iter().filter(|r| r.0 > before_refresh_import && r.3 == "web-digest-accepted").collect();
    assert!(digest_posts.is_empty(), "already re-posted digest row: {digest_posts:?}");

    // Another reversal and re-post must use the first row's agent, not the latest incorrect re-post or the refreshed record.
    import_repo(&ctx, "r3", "system:import", Some(repo_with(&root, None, &reviews)), true).unwrap();
    let before_repost = rows().last().unwrap().0;
    import_repo(&ctx, "r4", "system:import", Some(refreshed), true).unwrap();
    let reposted: Vec<Row> = rows().into_iter().filter(|r| r.0 > before_repost && r.1 == AUTHOR && r.3 == "web-digest-accepted").collect();
    assert_eq!(reposted.len(), 1);
    assert_eq!(reposted[0].6, None);
    assert_eq!(model(&reposted[0].5), Some("claude-opus-5-5".to_owned()));
    assert_eq!(js::parse(reposted[0].5.as_deref().unwrap()).unwrap(), original);
}

#[test]
fn a_null_original_digest_agent_stays_null() {
    let root = common::checkout().join("tests/fixtures/content");
    let base = load(&root);
    let app = app_for(&root, base.clone());
    let db = open_db(None).unwrap();
    let ctx = app.ctx(Db::hold(&db));
    import_repo(&ctx, "startup", "system:import", Some(base), true).unwrap();

    let refresher = json!({
        "tool": "opencode", "model": "glm-5.4", "autonomy": "autopilot", "operator_reviewed": false, "protocol_version": "0.3.9"
    });
    let reviews = vec![review("REV-900211", R1), review("REV-900212", R2)];
    let rows = || ctx.db.all::<Row>("SELECT seq, person, centipoints, event, subject, agent, reverses FROM ledger WHERE subject = ? ORDER BY seq", [DIGEST]).unwrap();

    import_repo(&ctx, "r0", "system:import", Some(repo_with(&root, Some(digest(Value::Null)), &reviews)), true).unwrap();
    let initial = rows().into_iter().find(|r| r.1 == AUTHOR && r.3 == "web-digest-accepted").unwrap();
    assert_eq!(initial.5, None);

    import_repo(&ctx, "r1", "system:import", Some(repo_with(&root, None, &reviews)), true).unwrap();
    let before_repost = rows().last().unwrap().0;
    import_repo(&ctx, "r2", "system:import", Some(repo_with(&root, Some(digest(refresher)), &reviews)), true).unwrap();
    let reposted = rows().into_iter().find(|r| r.0 > before_repost && r.1 == AUTHOR && r.3 == "web-digest-accepted").unwrap();
    assert_eq!(reposted.6, None);
    assert_eq!(reposted.5, None);
}

#[test]
fn a_null_original_digest_take_back_stays_null_when_a_changed_refresh_reprices_it() {
    let root = common::checkout().join("tests/fixtures/content");
    let base = load(&root);
    let app = app_for(&root, base.clone());
    let db = open_db(None).unwrap();
    let ctx = app.ctx(Db::hold(&db));
    import_repo(&ctx, "startup", "system:import", Some(base), true).unwrap();

    let refresher = json!({
        "tool": "opencode", "model": "glm-5.4", "autonomy": "autopilot", "operator_reviewed": false, "protocol_version": "0.3.9"
    });
    let reviews = vec![review("REV-900221", R1), review("REV-900222", R2)];
    let rows = |c: &Ctx| c.db.all::<Row>("SELECT seq, person, centipoints, event, subject, agent, reverses FROM ledger WHERE subject = ? ORDER BY seq", [DIGEST]).unwrap();

    import_repo(&ctx, "r0", "system:import", Some(repo_with(&root, Some(digest(Value::Null)), &reviews)), true).unwrap();
    let initial = rows(&ctx).into_iter().find(|r| r.1 == AUTHOR && r.3 == "web-digest-accepted").unwrap();
    assert_eq!(initial.5, None);

    // A changed refresh keeps the digest on main with a refresher's agent and changes its amount, so settlement takes
    // back the null original credit while that refreshed record is present.
    let mut policy = (*ctx.policy).clone();
    let current = policy.at(&["points", "web_digest_accepted"]).and_then(Value::as_f64).unwrap();
    policy.0["points"]["web_digest_accepted"] = json!(current + 100.0);
    app.content.write().policy = Arc::new(policy);
    let before = rows(&ctx).last().unwrap().0;
    import_repo(&ctx, "r1", "system:import", Some(repo_with(&root, Some(digest(refresher)), &reviews)), true).unwrap();

    let take_back = rows(&ctx).into_iter().find(|r| r.0 > before && r.6 == Some(initial.0)).unwrap();
    assert_eq!(take_back.3, "reconcile-adjust");
    assert_eq!(take_back.5, None);
    let reposted = rows(&ctx).into_iter().find(|r| r.0 > take_back.0 && r.1 == AUTHOR && r.3 == "web-digest-accepted").unwrap();
    assert_eq!(reposted.6, None);
    assert_eq!(reposted.5, None);
}
