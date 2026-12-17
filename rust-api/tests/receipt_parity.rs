//! Regression for #56650: the snapshot builders publish the server-resolved recorded time of merged finding and object
//! reviews so the site derives the same finding state as the API when a designation falls between lease issue and
//! submission. The fixture then settles the refutation once, checks both the direct and streaming snapshot producers,
//! gzip bytes, ETag order and legacy empty/date-only values that must not become malformed entries.
mod common;
use common::{Env, NOW};
use rusqlite::params;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use shrincs_api::{
    checker::{
        derive::derive_finding,
        model::{FindingBundle, RecordFile, RepoContent},
    },
    context::Flags,
    db::Db,
    js::{self, Utf8},
    settle::settle_ledger,
    snapshot::build_snapshot,
    snapshot_build::{Beside, Kept, build},
    tasks::derive_ctx,
    util::hex,
};
use std::{
    io::Read,
    sync::{Arc, atomic::Ordering},
};

fn review(
    dir: &str,
    id: &str,
    subject: &str,
    reviewer: i64,
    lease: Option<&str>,
) -> Arc<RecordFile> {
    let mut data = json!({
        "id": id,
        "type": "review",
        "subject": subject,
        "authors": [reviewer],
        "created": "2026-12-15",
        "lease": lease,
        "review_round": 1,
        "verdict": "invalid",
        "severity_assessment": {"level": "low", "definition": "low"}
    });
    if lease.is_none() {
        data.as_object_mut().unwrap().remove("lease");
    }
    Arc::new(RecordFile {
        path: format!("{dir}/reviews/{id}.md"),
        body: String::new(),
        data,
    })
}

fn object_review(id: &str, subject: &str, reviewer: i64, lease: &str) -> Arc<RecordFile> {
    Arc::new(RecordFile {
        path: format!("reviews/{id}.md"),
        body: String::new(),
        data: json!({
            "id": id,
            "type": "review",
            "title": "Object review fixture",
            "summary": "Object review fixture.",
            "authors": [reviewer],
            "created": "2026-12-15",
            "updated": "2026-12-15",
            "license": "MIT",
            "subject": subject,
            "subject_blob_sha": "a".repeat(40),
            "review_round": 1,
            "lease": lease,
            "verdict": "valid",
            "reproduction": "not-applicable",
            "reviewer_confidence": 0.9
        }),
    })
}

fn receipt_fixture() -> Arc<RepoContent> {
    let id = "FND-000912";
    let dir = format!("findings/{id}");
    let finding = Arc::new(RecordFile {
        path: format!("{dir}/finding.md"),
        body: String::new(),
        data: json!({
            "id": id, "type": "finding", "title": "Example", "authors": [1], "created": "2026-12-15",
            "claimed_severity": "low", "targets": ["SPC-fxmss"]
        }),
    });
    let reviews = [
        ("REV-000912", 2, Some("LSE-000912")),
        ("REV-000913", 3, Some("LSE-000913")),
        ("REV-000914", 4, Some("LSE-000914")),
        ("REV-000915", 5, Some("LSE-000915")),
        ("REV-000916", 6, None),
        ("REV-000918", 7, Some("LSE-000918")),
    ]
    .into_iter()
    .map(|(rev, person, lease)| review(&dir, rev, id, person, lease))
    .collect();
    Arc::new(RepoContent {
        findings: vec![FindingBundle {
            dir,
            finding,
            reviews,
            decisions: vec![],
            withdrawal: None,
            evidence: vec![],
        }],
        reviews: vec![object_review("REV-000917", "GRV-000001", 8, "LSE-000917")],
        ..Default::default()
    })
}

#[test]
fn snapshot_publishes_resolved_review_receipt_times_and_matches_streaming_builder() {
    let env = Env::new();
    env.clock.store(NOW + 14 * 3_600_000, Ordering::Relaxed);
    *env.app.flags.write() = Arc::new(Flags {
        auto_review_gate: true,
        ..Default::default()
    });
    let repo = receipt_fixture();
    let id = "FND-000912";

    let snap = {
        let mut ctx = env.app.ctx(Db::hold(&env.db));
        ctx.db
            .run(
                "INSERT INTO designations(object,kind,job,content_hash,verdict,severity,confidence,duplicate_of,citations,reasoning,model,cost_micros,effect,confirmed_by,confirmed_at,at)
                 VALUES (?,'finding','job-1','hash-1','valid','low',0.91,NULL,'[]','test','test-model',100,'decides',NULL,NULL,'2026-12-15T12:00:00Z')",
                [id],
            )
            .unwrap();
        for person in 2..=4 {
            let lease = format!("LSE-00091{person}");
            let rev = format!("REV-00091{person}");
            ctx.db
                .run(
                    "INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
                     VALUES (?1,'TASK-000001',?2,?3,'finding-review','{}','2026-12-15T10:00:00Z','2026-12-15T10:00:00Z','2026-12-15T15:00:00Z','2026-12-15T15:00:00Z','fulfilled','2026-12-15T15:00:00Z','2026-12-15T10:00:00Z')",
                    params![lease, person, person],
                )
                .unwrap();
            ctx.db
                .run("INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES (?1,?2,'REV',?3,'2026-12-15T10:00:00Z')", params![rev, lease, person])
                .unwrap();
            ctx.db
                .run(
                    "INSERT INTO submissions(lease,pr,pr_url,claim_hash,receipt_time,closing,finding_id,at)
                     VALUES (?1,?2,'https://github.com/shrincsnet/shrincs.review/pull/1','h','2026-12-15T14:00:00Z',1,NULL,'2026-12-15T14:00:00Z')",
                    params![lease, person],
                )
                .unwrap();
        }
        // A merged review whose lease ended without a submission falls back to the lease end.
        ctx.db
            .run(
                "INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
                 VALUES ('LSE-000915','TASK-000001',5,5,'finding-review','{}','2026-12-15T10:00:00Z','2026-12-15T10:00:00Z','2026-12-15T15:00:00Z','2026-12-15T15:00:00Z','fulfilled','2026-12-15T13:00:00Z','2026-12-15T10:00:00Z')",
                [],
            )
            .unwrap();
        ctx.db
            .run("INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000915','LSE-000915','REV',5,'2026-12-15T10:00:00Z')", [])
            .unwrap();
        // A merged review with no lease reservation uses the recorded reviewer/subject history time.
        ctx.db
            .run(
                "INSERT INTO review_history(reviewer,author,subject,at,matched,violation,source) VALUES (6,1,?1,'2026-12-15T14:30:00Z',NULL,0,'test')",
                [id],
            )
            .unwrap();
        // A merged object review with its own lease reservation and submission.
        ctx.db
            .run(
                "INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
                 VALUES ('LSE-000917','TASK-000001',8,8,'object-review','{}','2026-12-15T10:00:00Z','2026-12-15T10:00:00Z','2026-12-15T15:00:00Z','2026-12-15T15:00:00Z','fulfilled','2026-12-15T15:00:00Z','2026-12-15T10:00:00Z')",
                [],
            )
            .unwrap();
        ctx.db
            .run("INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000917','LSE-000917','REV',8,'2026-12-15T10:00:00Z')", [])
            .unwrap();
        ctx.db
            .run(
                "INSERT INTO submissions(lease,pr,pr_url,claim_hash,receipt_time,closing,finding_id,at)
                 VALUES ('LSE-000917',1,'https://github.com/shrincsnet/shrincs.review/pull/1','h','2026-12-15T14:45:00Z',1,NULL,'2026-12-15T14:45:00Z')",
                [],
            )
            .unwrap();
        // A legacy lease with an empty end and a date-only history row leave the review unresolved: neither empty nor
        // date-only strings are published as full timestamps.
        ctx.db
            .run(
                "INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
                 VALUES ('LSE-000918','TASK-000001',7,7,'finding-review','{}','2026-12-15T10:00:00Z','2026-12-15T10:00:00Z','2026-12-15T15:00:00Z','2026-12-15T15:00:00Z','fulfilled','','2026-12-15T10:00:00Z')",
                [],
            )
            .unwrap();
        ctx.db
            .run("INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000918','LSE-000918','REV',7,'2026-12-15T10:00:00Z')", [])
            .unwrap();
        ctx.db
            .run(
                "INSERT INTO review_history(reviewer,author,subject,at,matched,violation,source) VALUES (7,1,?1,'2026-12-15',NULL,0,'test')",
                [id],
            )
            .unwrap();
        // A reserved review that is not merged into content is not published.
        ctx.db
            .run(
                "INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
                 VALUES ('LSE-000919','TASK-000001',9,9,'finding-review','{}','2026-12-15T10:00:00Z','2026-12-15T10:00:00Z','2026-12-15T15:00:00Z','2026-12-15T15:00:00Z','fulfilled','2026-12-15T15:00:00Z','2026-12-15T10:00:00Z')",
                [],
            )
            .unwrap();
        ctx.db
            .run("INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000919','LSE-000919','REV',9,'2026-12-15T10:00:00Z')", [])
            .unwrap();
        ctx.db
            .run(
                "INSERT INTO submissions(lease,pr,pr_url,claim_hash,receipt_time,closing,finding_id,at)
                 VALUES ('LSE-000919',9,'https://github.com/shrincsnet/shrincs.review/pull/1','h','2026-12-15T16:00:00Z',1,NULL,'2026-12-15T16:00:00Z')",
                [],
            )
            .unwrap();

        ctx.repo = Some(repo.clone());
        let dctx = derive_ctx(&ctx, Some(&repo)).unwrap();
        assert_eq!(
            dctx.review_recorded_at.as_ref().unwrap()("REV-000912", 2, id)
                .unwrap()
                .as_deref(),
            Some("2026-12-15T14:00:00Z")
        );
        assert_eq!(
            dctx.review_recorded_at.as_ref().unwrap()("REV-000916", 6, id)
                .unwrap()
                .as_deref(),
            Some("2026-12-15T14:30:00Z")
        );
        assert_eq!(
            dctx.review_recorded_at.as_ref().unwrap()("REV-000917", 8, "GRV-000001")
                .unwrap()
                .as_deref(),
            Some("2026-12-15T14:45:00Z")
        );
        assert_eq!(
            dctx.review_recorded_at.as_ref().unwrap()("REV-000918", 7, id)
                .unwrap(),
            None
        );
        assert_eq!(
            derive_finding(&repo.findings[0], &dctx).unwrap().state,
            "refuted"
        );

        // Settle the real ledger, then check the posted submitter debit is the one the snapshot publishes.
        assert!(settle_ledger(&ctx, &repo, "receipt-parity").unwrap() > 0);
        assert_eq!(settle_ledger(&ctx, &repo, "receipt-parity-repeat").unwrap(), 0);
        let posted = ctx
            .db
            .all::<(String, f64, Option<i64>)>(
                "SELECT event, centipoints, reverses FROM ledger WHERE subject = ? AND person = 1 ORDER BY seq",
                params![id],
            )
            .unwrap();
        assert_eq!(posted.len(), 1, "exactly one submitter ledger row");
        assert_eq!(posted[0].0.as_str(), "finding-refuted");
        assert_eq!(posted[0].1, -600.0);
        assert_eq!(posted[0].2, None, "no duplicate correction or reversal");

        let snap = build_snapshot(&ctx, 500, false).unwrap();
        let times = snap["review_recorded_at"].as_object().unwrap();
        assert_eq!(times.len(), 6, "expected six merged review receipt times");
        for person in 2..=4 {
            assert_eq!(
                times.get(format!("REV-00091{person}").as_str()),
                Some(&json!("2026-12-15T14:00:00Z"))
            );
        }
        assert_eq!(
            times.get("REV-000915"),
            Some(&json!("2026-12-15T13:00:00Z"))
        );
        assert_eq!(
            times.get("REV-000916"),
            Some(&json!("2026-12-15T14:30:00Z"))
        );
        assert_eq!(
            times.get("REV-000917"),
            Some(&json!("2026-12-15T14:45:00Z"))
        );
        assert!(!times.contains_key("REV-000918"));
        assert!(!times.contains_key("REV-000919"));
        assert_eq!(snap["require_final_auto_review"], json!(true));
        let ledger: &Vec<Value> = snap["ledger"].as_array().unwrap();
        assert_eq!(
            ledger.iter().filter(|row| row["subject"] == id && row["person"] == 1).count(),
            1,
            "one settled submitter ledger row, no correction"
        );
        let ledger_row = ledger
            .iter()
            .find(|row| row["subject"] == id && row["person"] == 1)
            .expect("settled submitter row is in the snapshot");
        assert_eq!(ledger_row["event"], json!("finding-refuted"));
        assert_eq!(ledger_row["centipoints"], json!(-600));
        assert_eq!(ledger_row["reverses"], Value::Null);
        snap
    };

    env.app.content.write().repo = Some(repo);
    let now = env.clock.load(Ordering::SeqCst);
    let built = build(
        &env.app,
        &|| Db::hold(&env.db),
        &Beside(vec![]),
        &mut Kept::default(),
        now,
        &|| {},
    )
    .unwrap();
    let mut text = vec![];
    flate2::read::GzDecoder::new(&*built.body.gzip)
        .read_to_end(&mut text)
        .unwrap();
    assert_eq!(&*built.body.raw(), &text[..], "raw and gzip bytes agree");
    let expected_etag = format!("W/\"{}\"", hex(&Sha256::digest(&text)));
    assert_eq!(built.body.etag(), expected_etag);
    let direct = js::stringify(&snap).into_utf8();
    assert_eq!(text, direct, "streaming and direct snapshots agree byte for byte");
    // Set the same directory for site/test/receipt-parity.test.ts to exercise the actual wire format.
    if let Some(dir) = std::env::var_os("RECEIPT_PARITY_DIR") {
        let dir = std::path::PathBuf::from(dir);
        std::fs::write(dir.join("snapshot.json"), &text).unwrap();
        std::fs::write(dir.join("finding.json"), serde_json::to_vec(&receipt_fixture().findings[0]).unwrap()).unwrap();
    }
    let streamed: Value = serde_json::from_slice(&text).unwrap();
    assert_eq!(streamed["review_recorded_at"], snap["review_recorded_at"]);
    assert_eq!(streamed["require_final_auto_review"], json!(true));
    assert_eq!(
        streamed["ledger"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["subject"] == id && row["person"] == 1)
            .unwrap()["centipoints"],
        json!(-600)
    );
}

#[test]
fn malformed_lease_time_does_not_mask_valid_history() {
    let env = Env::new();
    let mut ctx = env.app.ctx(Db::hold(&env.db));
    let repo = receipt_fixture();
    ctx.repo = Some(repo.clone());
    ctx.db.run(
        "INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
         VALUES ('LSE-000912','TASK-000001',2,2,'finding-review','{}','2026-12-15T10:00:00Z','2026-12-15T10:00:00Z','2026-12-15T15:00:00Z','2026-12-15T15:00:00Z','fulfilled','badTime','2026-12-15T10:00:00Z')", [],
    ).unwrap();
    ctx.db.run("INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000912','LSE-000912','REV',2,'2026-12-15T10:00:00Z')", []).unwrap();
    let at = "2026-12-15T14:00:00Z";
    ctx.db.run("INSERT INTO review_history(reviewer,author,subject,at,matched,violation,source) VALUES (2,1,'FND-000912',?,NULL,0,'test')", [at]).unwrap();
    let dctx = derive_ctx(&ctx, Some(&repo)).unwrap();
    assert_eq!(dctx.review_recorded_at.unwrap()("REV-000912", 2, "FND-000912").unwrap().as_deref(), Some(at));
    assert_eq!(shrincs_api::snapshot::review_recorded_at(&ctx).unwrap()["REV-000912"], at);
}

#[test]
fn unresolved_receipt_times_leave_an_empty_object() {
    let env = Env::new();
    let repo = receipt_fixture();
    let snap = {
        let mut ctx = env.app.ctx(Db::hold(&env.db));
        ctx.repo = Some(repo.clone());
        let snap = build_snapshot(&ctx, 500, false).unwrap();
        assert_eq!(snap["review_recorded_at"], json!({}));
        snap
    };
    env.app.content.write().repo = Some(repo);
    let now = env.clock.load(Ordering::SeqCst);
    let built = build(
        &env.app,
        &|| Db::hold(&env.db),
        &Beside(vec![]),
        &mut Kept::default(),
        now,
        &|| {},
    )
    .unwrap();
    let mut text = vec![];
    flate2::read::GzDecoder::new(&*built.body.gzip)
        .read_to_end(&mut text)
        .unwrap();
    assert_eq!(&*built.body.raw(), &text[..], "raw and gzip bytes agree");
    assert_eq!(text, js::stringify(&snap).into_utf8(), "streaming and direct snapshots agree byte for byte");
    let streamed: Value = serde_json::from_slice(&text).unwrap();
    assert_eq!(
        streamed["review_recorded_at"],
        json!({}),
        "unresolved receipt times stay an empty object in both builders"
    );
}
