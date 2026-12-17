//! Regression for the cross-stratum breadth bonus after a qualifying proof is withdrawn or its recheck is reversed:
//! proof evidence comes from the current repo and designations, and only unreversed recheck credits come from the ledger.
mod common;
use serde_json::{Value, json};
use shrincs_api::{
    autoreview::clear_designation,
    checker::model::{RecordFile, RepoContent},
    db::Db,
    ops::{LedgerInput, post_ledger, reverse_ledger},
    settle::settle_ledger,
};
use std::sync::Arc;

const PROOF: &str = "PRF-000001";
const VECTOR: &str = "TVS-000001";
const AUTHOR: i64 = 501;

fn rec(path: &str, data: Value) -> Arc<RecordFile> {
    Arc::new(RecordFile { path: path.into(), data, body: String::new() })
}

fn fixture_repo() -> Arc<RepoContent> {
    let mut repo = RepoContent::default();
    for (key, host) in [("bip", "SHRINCS/shrincs-bip"), ("net-node", "shrincsnet/bitcoin-dev")] {
        repo.pins.push(rec(key, json!({"id": format!("PIN-R0-{key}"), "type": "baseline-pin", "repo": host, "key": key, "baseline": "R0"})));
    }
    repo.nodes.push(rec(
        "graph/spec/SPC-proto.md",
        json!({"id": "SPC-proto", "type": "spec-section", "authors": [1], "created": "2026-12-01", "pins": [{"pin": "PIN-R0-bip"}], "links": [{"type": "part-of", "target": "PIN-R0-bip"}]}),
    ));
    for (i, id, path, kind, pin, link, target) in [
        (0, PROOF, "proofs/registry", "proof", "PIN-R0-bip", "proved-by", "SPC-proto"),
        (2, VECTOR, "crosstest/vectors", "test-vector-set", "PIN-R0-net-node", "about", "PIN-R0-net-node"),
    ] {
        repo.nodes.push(rec(
            &format!("{path}/{id}.md"),
            json!({"id": id, "type": kind, "authors": [AUTHOR], "created": "2026-12-01", "pins": [{"pin": pin}], "links": [{"type": link, "target": target}]}),
        ));
        for p in [601 + i, 602 + i] {
            repo.reviews.push(rec(
                &format!("reviews/REV-000{p}.md"),
                json!({"id": format!("REV-000{p}"), "type": "review", "authors": [p], "created": "2026-12-01", "subject": id, "review_round": 1, "verdict": "valid", "severity_assessment": {"level": "medium", "definition": "medium"}}),
            ));
        }
    }
    Arc::new(repo)
}

fn verify_designation(ctx: &shrincs_api::context::Ctx, object: &str) {
    ctx.db.run(
        "INSERT INTO designations
          (object,kind,job,content_hash,verdict,confidence,citations,reasoning,model,cost_micros,effect,at,proof_related,prover_verified_by,prover_verified_at,prover_evidence)
          VALUES (?,'object','ARJ-test','h','valid',0.9,'[]','fixture','m',0,'decides','2026-12-04T12:00:00Z',1,'operator:test','2026-12-04T12:00:00Z','ok')",
        [object],
    )
    .unwrap();
}

#[test]
fn proof_breadth_bonus_clears_and_reinstates_with_proof_evidence() {
    let env = common::Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));
    let repo = fixture_repo();
    ctx.repo = Some(repo.clone());
    let totals = |ctx: &shrincs_api::context::Ctx| {
        [VECTOR, PROOF, "BREADTH-2-STRATA"].map(|id| {
            ctx.db.get::<i64>("SELECT COALESCE(SUM(centipoints),0) FROM ledger WHERE person=? AND subject=?", rusqlite::params![AUTHOR, id]).unwrap().unwrap()
        })
    };

    // The vector alone pays no breadth bonus.
    settle_ledger(&ctx, &repo, "base").unwrap();
    let before = totals(&ctx);
    assert!(before[0] > 0 && before[1..] == [0, 0], "base totals: {before:?}");

    // Verifying the proof adds its award and the 300 cp second-stratum bonus.
    verify_designation(&ctx, PROOF);
    settle_ledger(&ctx, &repo, "verify").unwrap();
    let verified = totals(&ctx);
    assert!(verified[0] == before[0] && verified[1] > 0 && verified[2] == 300, "verified totals: {verified:?}");

    // Withdrawing the only qualifying proof clears both the proof award and the bonus in the clearing settlement.
    let cleared = clear_designation(&ctx, PROOF, "operator:test", "fixture", "clear").unwrap();
    assert!(cleared["ledger_posted"].as_i64().is_some_and(|n| n > 0));
    assert_eq!(totals(&ctx), before);
    let reasons: Vec<(String, Option<String>)> = ctx
        .db
        .all("SELECT o.event, r.reversal_reason FROM ledger r JOIN ledger o ON o.seq = r.reverses WHERE r.event = 'reversal' ORDER BY r.seq", [])
        .unwrap();
    let proof_reason = reasons.iter().find(|(event, _)| event == "proof-accepted").and_then(|(_, r)| r.clone()).unwrap();
    assert!(proof_reason.contains("Proof PRF-000001") && proof_reason.contains("no longer accepted"), "{proof_reason}");
    let breadth_reason = reasons.iter().find(|(event, _)| event == "breadth-bonus").and_then(|(_, r)| r.clone()).unwrap();
    assert_eq!(breadth_reason, "Breadth milestone BREADTH-2-STRATA is no longer reached by the accepted outputs on main");
    assert_eq!(settle_ledger(&ctx, &repo, "repeat-after-clear").unwrap(), 0);
    assert_eq!(totals(&ctx), before);

    // Restoring the designation reinstates both awards, and withdrawing again clears them once more.
    verify_designation(&ctx, PROOF);
    settle_ledger(&ctx, &repo, "reverify").unwrap();
    assert_eq!(totals(&ctx), verified);
    assert_eq!(settle_ledger(&ctx, &repo, "repeat-after-reverify").unwrap(), 0);
    assert_eq!(totals(&ctx), verified);
    clear_designation(&ctx, PROOF, "operator:test", "fixture", "clear-again").unwrap();
    assert_eq!(totals(&ctx), before);
    assert_eq!(settle_ledger(&ctx, &repo, "repeat-after-second-clear").unwrap(), 0);

    // A separate accepted recheck qualifies only while its ledger credit is unreversed.
    let award = LedgerInput { person: AUTHOR, centipoints: 400.0, event: "proof-recheck-accepted".into(), subject: PROOF.into(), agent: Value::Null, reversal_reason: None };
    let seq = post_ledger(&ctx, &award, "system:test", "recheck", None).unwrap();
    settle_ledger(&ctx, &repo, "recheck-settle").unwrap();
    assert_eq!(totals(&ctx), [before[0], 400, 300]);
    reverse_ledger(&ctx, seq, "system:test", "cancel").unwrap();
    settle_ledger(&ctx, &repo, "recheck-reversed").unwrap();
    assert_eq!(totals(&ctx), before);
    assert_eq!(settle_ledger(&ctx, &repo, "repeat-after-reversal").unwrap(), 0);

    // Re-posting the recheck requires it to qualify again, never a stale reversed row.
    post_ledger(&ctx, &award, "system:test", "repost", None).unwrap();
    settle_ledger(&ctx, &repo, "recheck-restored").unwrap();
    assert_eq!(totals(&ctx), [before[0], 400, 300]);
    assert_eq!(settle_ledger(&ctx, &repo, "repeat-after-restore").unwrap(), 0);
    assert_eq!(totals(&ctx), [before[0], 400, 300]);
}
