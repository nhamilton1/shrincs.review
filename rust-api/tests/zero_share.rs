//! Regression for #56664: an accepted finding repriced to zero after rounding keeps its acceptance for
//! classification, so the take-back is `reconcile-adjust`, the balance is exact and `reversal_last_30d` stays false.
//! Losing the acceptance is still a `reversal` and sets the flag.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    checker::{
        derive::derive_finding,
        model::{FindingBundle, RecordFile, RepoContent},
    },
    context::Ctx,
    db::Db,
    people::project_inputs,
    settle::{desired_ledger, settle_ledger},
    tasks::derive_ctx,
};
use std::sync::Arc;

const AUTHOR: i64 = 8010;
const PRIMARY: i64 = 8011;
const CO_FINDER: i64 = 8012;
const TARGET: &str = "IMP-net-node";
const FIFTH: &str = "FND-900004";

fn finding(i: usize, level: &str, authors: Value, shares: Option<Value>) -> FindingBundle {
    let id = format!("FND-90000{i}");
    let dir = format!("findings/{id}");
    let mut data = json!({
        "id": id,
        "type": "finding",
        "created": "2026-12-01",
        "authors": authors,
        "claimed_severity": "low",
        "title": "Desktop Qt label",
        "targets": [TARGET],
        "links": [],
        "pins": [{"pin": "PIN-R4-net-node", "path": "src/qt/bitcoin.cpp", "blob": "a".repeat(40)}]
    });
    if let Some(shares) = shares {
        data["co_finder_shares"] = shares;
    }
    let finding = Arc::new(RecordFile { path: format!("{dir}/finding.md"), body: String::new(), data });
    let decision = Arc::new(RecordFile {
        path: format!("{dir}/decisions/DEC-90000{i}.md"),
        body: String::new(),
        data: json!({
            "id": format!("DEC-90000{i}"),
            "subject": id,
            "kind": "contested-adjudication",
            "outcome": "accepted",
            "verified_severity": level,
            "authors": [99],
            "created": "2026-12-05"
        }),
    });
    FindingBundle { dir, finding, decisions: vec![decision], reviews: vec![], withdrawal: None, evidence: vec![] }
}

fn five_findings(level: &str) -> Arc<RepoContent> {
    let findings = (0..5).map(|i| finding(i, level, json!([AUTHOR]), None)).collect();
    Arc::new(RepoContent { findings, ..Default::default() })
}

fn shared_finding(level: Option<&str>) -> Arc<RepoContent> {
    let shares = json!({"8011": 0.9, "8012": 0.1});
    let mut bundle = finding(4, level.unwrap_or("low"), json!([PRIMARY, CO_FINDER]), Some(shares));
    if level.is_none() {
        bundle.decisions.clear();
    }
    Arc::new(RepoContent { findings: vec![bundle], ..Default::default() })
}

fn subject_rows(ctx: &Ctx, person: i64, subject: &str) -> Vec<(String, i64)> {
    ctx.db.all("SELECT event,centipoints FROM ledger WHERE person=? AND subject=? ORDER BY seq", rusqlite::params![person, subject]).unwrap()
}

fn balance(ctx: &Ctx, person: i64) -> i64 {
    ctx.db.get::<i64>("SELECT COALESCE(SUM(centipoints),0) FROM ledger WHERE person=?", rusqlite::params![person]).unwrap().unwrap()
}

fn reversed_recently(ctx: &Ctx, person: i64) -> bool {
    project_inputs(ctx, person, ctx.now()).unwrap().reversal_last_30d
}

#[test]
fn accepted_zero_share_is_reconcile_adjust_not_reversal() {
    let env = Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));

    let low = five_findings("low");
    ctx.repo = Some(low.clone());
    settle_ledger(&ctx, &low, "initial-low").unwrap();
    assert_eq!(derive_finding(&low.findings[4], &derive_ctx(&ctx, Some(&low)).unwrap()).unwrap().state, "accepted");
    assert_eq!(subject_rows(&ctx, AUTHOR, FIFTH), vec![("finding-accepted".to_string(), 4)]);
    assert_eq!(balance(&ctx, AUTHOR), 50);
    assert!(!reversed_recently(&ctx, AUTHOR));

    // The fifth same-target acceptance is still accepted, but its rounded award is now zero.
    let info = five_findings("informational");
    ctx.repo = Some(info.clone());
    assert_eq!(derive_finding(&info.findings[4], &derive_ctx(&ctx, Some(&info)).unwrap()).unwrap().state, "accepted");
    assert!(
        desired_ledger(&ctx, &info).unwrap().iter().all(|d| !(d.person == AUTHOR && d.subject == FIFTH)),
        "a zero-priced accepted finding posts no payment draft"
    );
    settle_ledger(&ctx, &info, "reprice-informational").unwrap();

    assert_eq!(subject_rows(&ctx, AUTHOR, FIFTH), vec![("finding-accepted".to_string(), 4), ("reconcile-adjust".to_string(), -4)]);
    assert_eq!(balance(&ctx, AUTHOR), 6);
    assert_eq!(project_inputs(&ctx, AUTHOR, ctx.now()).unwrap().centipoints, 6.0);
    assert!(!reversed_recently(&ctx, AUTHOR));

    // A second settlement over the repriced state changes nothing and keeps the flag clear.
    assert_eq!(settle_ledger(&ctx, &info, "repeat-informational").unwrap(), 0);
    assert_eq!(subject_rows(&ctx, AUTHOR, FIFTH), vec![("finding-accepted".to_string(), 4), ("reconcile-adjust".to_string(), -4)]);
    assert_eq!(balance(&ctx, AUTHOR), 6);
    assert!(!reversed_recently(&ctx, AUTHOR));
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM ledger WHERE centipoints = 0", []).unwrap(), 0);
}

#[test]
fn shared_zero_share_adjust_is_distinct_from_lost_acceptance() {
    let env = Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));

    let low = shared_finding(Some("low"));
    ctx.repo = Some(low.clone());
    settle_ledger(&ctx, &low, "shared-low").unwrap();
    assert_eq!(subject_rows(&ctx, CO_FINDER, FIFTH), vec![("finding-accepted".to_string(), 2)]);
    assert_eq!(balance(&ctx, PRIMARY), 13);
    assert_eq!(balance(&ctx, CO_FINDER), 2);
    assert!(!reversed_recently(&ctx, PRIMARY));
    assert!(!reversed_recently(&ctx, CO_FINDER));

    // Repricing the accepted finding to informational gives the 10% co-finder a zero share after rounding.
    let info = shared_finding(Some("informational"));
    ctx.repo = Some(info.clone());
    assert_eq!(derive_finding(&info.findings[0], &derive_ctx(&ctx, Some(&info)).unwrap()).unwrap().state, "accepted");
    settle_ledger(&ctx, &info, "shared-informational").unwrap();
    assert_eq!(subject_rows(&ctx, CO_FINDER, FIFTH), vec![("finding-accepted".to_string(), 2), ("reconcile-adjust".to_string(), -2)]);
    assert_eq!(balance(&ctx, CO_FINDER), 0);
    assert_eq!(project_inputs(&ctx, CO_FINDER, ctx.now()).unwrap().centipoints, 0.0);
    assert!(!reversed_recently(&ctx, CO_FINDER));
    let primary_info_rows = subject_rows(&ctx, PRIMARY, FIFTH);
    assert!(primary_info_rows.iter().any(|(event, amount)| event == "reconcile-adjust" && *amount == -13));
    assert!(primary_info_rows.iter().all(|(event, _)| event != "reversal"));
    assert_eq!(balance(&ctx, PRIMARY), 2);
    assert!(!reversed_recently(&ctx, PRIMARY));
    assert_eq!(settle_ledger(&ctx, &info, "shared-repeat-informational").unwrap(), 0);

    // Removing the acceptance is a true withdrawal: the remaining positive credit is reversed and sets the flag.
    let removed = shared_finding(None);
    ctx.repo = Some(removed.clone());
    assert_ne!(derive_finding(&removed.findings[0], &derive_ctx(&ctx, Some(&removed)).unwrap()).unwrap().state, "accepted");
    settle_ledger(&ctx, &removed, "shared-removed").unwrap();
    let primary_removed_rows = subject_rows(&ctx, PRIMARY, FIFTH);
    assert!(primary_removed_rows.iter().any(|(event, amount)| event == "reversal" && *amount == -2));
    assert_eq!(balance(&ctx, PRIMARY), 0);
    assert_eq!(balance(&ctx, CO_FINDER), 0);
    assert!(reversed_recently(&ctx, PRIMARY));
    assert!(!reversed_recently(&ctx, CO_FINDER));
    assert_eq!(subject_rows(&ctx, CO_FINDER, FIFTH), vec![("finding-accepted".to_string(), 2), ("reconcile-adjust".to_string(), -2)]);
    assert_eq!(settle_ledger(&ctx, &removed, "shared-repeat-removed").unwrap(), 0);
    assert_eq!(balance(&ctx, PRIMARY), 0);
    assert_eq!(balance(&ctx, CO_FINDER), 0);
    assert!(reversed_recently(&ctx, PRIMARY));
    assert!(!reversed_recently(&ctx, CO_FINDER));
    assert_eq!(ctx.db.count("SELECT COUNT(*) FROM ledger WHERE centipoints = 0", []).unwrap(), 0);
}
