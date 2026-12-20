//! Streaming export regression tests: byte-for-byte parity with the previous in-memory writer, manifest schema, empty
//! sections, escaping, multiple audit shards, ledger/audit ordering, and idempotent re-runs.
mod common;
use common::{Temp, checkout, fixture};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use shrincs_api::{
    audit::{AuditInput, GENESIS, all_audit, append_audit, verify_chain},
    checker::loader,
    context::{ApiConfig, ApiSecrets, App, CallError, Content, DiskLoader, Flags, Host, Outbound},
    db::{Db, Shared, open_db, open_reader, params},
    js::{self, Utf8},
    ops::ledger_entries,
    people::{PersonRow, public_person},
    questions::question_views,
    snapshot::{LeaseSelection, export_data, follow_up_items, intake_items, read_leases, status_object},
    task_catalog::read_task_summaries,
    tasks::import_repo,
    throughput::preload_earned_activity,
    util::Res,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
};

/// A deterministic clock and random source: export and the reference writer must draw the same envelope boundaries.
struct FixedHost {
    now: Arc<AtomicI64>,
    draws: Arc<AtomicU64>,
}

impl Host for FixedHost {
    fn now(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn random(&self) -> f64 {
        0.0
    }
    fn random_bytes(&self, n: usize) -> Vec<u8> {
        let k = self.draws.fetch_add(1, Ordering::SeqCst) as u8;
        (0..n).map(|i| k.wrapping_mul(37).wrapping_add(i as u8).wrapping_add(1)).collect()
    }
}

struct Nobody;
impl Outbound for Nobody {
    fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> {
        Err(CallError::NotPorted("export test"))
    }
}

struct Harness {
    app: Arc<App>,
    draws: Arc<AtomicU64>,
    now: Arc<AtomicI64>,
    writer: Shared,
    path: PathBuf,
    _tmp: Temp,
}

impl Harness {
    fn new(import: bool) -> Harness {
        let tmp = Temp::new();
        let path = tmp.join("api.sqlite");
        let root = fixture();
        let repo = Arc::new(loader::load_repo(&root).unwrap());
        let content = Content {
            policy: loader::load_policy(checkout()).unwrap().into(),
            governance: loader::load_governance(&root).unwrap().into(),
            repo: Some(repo.clone()),
            repo_root: root.to_str().unwrap().into(),
        };
        let now = Arc::new(AtomicI64::new(common::NOW));
        let draws = Arc::new(AtomicU64::new(0));
        let host = FixedHost { now: now.clone(), draws: draws.clone() };
        let app = Arc::new(App::new(
            Box::new(host),
            Box::new(Nobody),
            Box::new(DiskLoader),
            ApiConfig { admin_http_controls: true, ..ApiConfig::default() },
            ApiSecrets { internal_hmac_key: "hmac".into(), address_hash_key: "addr".into(), bot_request_key: "bot".into(), ..ApiSecrets::default() },
            Flags::default(),
            content,
        ));
        let writer = open_db(Some(&path)).unwrap();
        if import {
            import_repo(&app.ctx(Db::hold(&writer)), "startup", "system:import", Some(repo), true).unwrap();
        }
        Harness { app, draws, now, writer, path, _tmp: tmp }
    }

    fn reader_ctx(&self) -> shrincs_api::context::Ctx {
        let reader = open_reader(&self.path).unwrap();
        self.app.ctx(Db::hold_reader(&reader)).deferring_throughput_audit(self.now.load(Ordering::SeqCst))
    }

    fn reset_draws(&self) {
        self.draws.store(0, Ordering::SeqCst);
    }

    /// Runs the streaming export on a fresh reader and proves it released its read snapshot before returning.
    fn run_export(&self, dir: &Path, segment_size: usize) -> Value {
        let ctx = self.reader_ctx();
        self.reset_draws();
        let out = export_data(&ctx, dir, segment_size).unwrap();
        let writer = Db::hold(&self.writer);
        writer.batch("PRAGMA busy_timeout = 0").unwrap();
        assert_eq!(
            writer.get::<(i64, i64, i64)>("PRAGMA wal_checkpoint(TRUNCATE)", []).unwrap(),
            Some((0, 0, 0)),
            "the export must end its read snapshot before returning"
        );
        drop(ctx);
        out
    }

    /// The old writer's contract, rebuilt from the public in-memory readers: every kind's exact bytes, hash, byte count,
    /// file order and indented manifest.
    fn reference(&self, segment_size: usize) -> (Vec<u8>, BTreeMap<String, Vec<u8>>) {
        let ctx = self.reader_ctx();
        self.reset_draws();
        let view = &ctx.at_one_instant();
        preload_earned_activity(view).unwrap();
        let people_rows = ctx.db.all::<PersonRow>("SELECT * FROM people ORDER BY id", []).unwrap();
        let people: Vec<Value> = people_rows.iter().map(|p| public_person(view, p).unwrap()).collect();
        let status = status_object(view).unwrap();
        let tasks = read_task_summaries(view, true).unwrap();
        let leases = read_leases(view, LeaseSelection::All).unwrap();
        let ledger = ledger_entries(view).unwrap();
        let intake = intake_items(view).unwrap();
        let audit = all_audit(&ctx.db).unwrap();
        let follow_ups = follow_up_items(view, None, None);
        let questions = question_views(view, None, None).unwrap();
        ctx.db.end_snapshot();
        drop(ctx);

        let ledger_count = Value::from(ledger.len());
        let ledger_max_seq = ledger.last().map_or(Value::Null, |e| e["seq"].clone());
        let mut files: Vec<Value> = vec![];
        let mut expected: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut put = |kind: &str, value: &Value, seqs: Option<(i64, i64)>| {
            let text = js::stringify(value) + "\n";
            let h = shrincs_api::util::sha256(&text);
            let rel = format!("api/{kind}-{h}.json");
            let bytes = text.utf8().into_owned();
            assert_eq!(bytes.len(), js::byte_len(&text));
            let mut file = json!({ "kind": kind, "path": rel, "sha256": h, "bytes": js::byte_len(&text) });
            if let Some((first, last)) = seqs {
                file["first_seq"] = first.into();
                file["last_seq"] = last.into();
            }
            files.push(file);
            assert!(expected.insert(rel, bytes).is_none());
        };
        for seg in audit.chunks(segment_size.max(1)) {
            put("audit", &Value::Array(seg.iter().map(|r| r.to_json()).collect()), Some((seg[0].seq, seg[seg.len() - 1].seq)));
        }
        put("ledger", &Value::Array(ledger), None);
        put("leases", &Value::Array(leases), None);
        put("tasks", &Value::Array(tasks), None);
        put("people", &Value::Array(people), None);
        put("intake", &Value::Array(intake), None);
        put("follow-ups", &Value::Array(follow_ups), None);
        put("questions", &Value::Array(questions), None);
        put("status", &status, None);
        let chain = verify_chain(&audit);
        let manifest = json!({
            "schema": "shrincs-api-manifest/1", "generated_at": status["generated_at"],
            "ledger_entry_count": ledger_count, "ledger_max_seq": ledger_max_seq,
            "audit_head": chain.head, "audit_entries": audit.len(), "chain_ok": chain.ok, "files": files,
        });
        let manifest_bytes = (js::stringify_indented(&manifest, 2) + "\n").utf8().into_owned();
        (manifest_bytes, expected)
    }
}

/// Reads all files of an export directory, asserting no temp files remain.
fn actual_files(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    for entry in fs::read_dir(dir.join("api")).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().into_string().unwrap();
        assert!(!name.starts_with('.') && !name.ends_with(".tmp"), "leftover temp file {name}");
        files.insert(format!("api/{name}"), fs::read(entry.path()).unwrap());
    }
    files
}

fn assert_matches_reference(dir: &Path, out: &Value, manifest_bytes: &[u8], expected: &BTreeMap<String, Vec<u8>>) {
    let actual_manifest = fs::read(dir.join("api-manifest.json")).unwrap();
    assert_eq!(actual_manifest, manifest_bytes, "api-manifest.json differs");
    let actual = actual_files(dir);
    assert_eq!(actual.keys().collect::<Vec<_>>(), expected.keys().collect::<Vec<_>>(), "file set differs");
    for (path, bytes) in expected {
        assert_eq!(&actual[path], bytes, "{path} bytes differ");
        let digest = format!("{:x}", Sha256::digest(bytes));
        assert!(path.ends_with(&format!("-{digest}.json")), "{path} is not named by its hash");
    }
    let manifest: Value = serde_json::from_slice(&actual_manifest).unwrap();
    assert_eq!(&out["files"], &manifest["files"], "returned files differ from the manifest");
    assert_eq!(out["manifest"].as_str(), Some(dir.join("api-manifest.json").to_string_lossy().as_ref()));
    for file in manifest["files"].as_array().unwrap() {
        let path = file["path"].as_str().unwrap();
        assert_eq!(file["bytes"].as_u64().unwrap() as usize, expected[path].len(), "{path} byte count");
        assert_eq!(file["sha256"].as_str().unwrap(), format!("{:x}", Sha256::digest(&expected[path])), "{path} sha256");
    }
    assert_eq!(manifest["schema"], json!("shrincs-api-manifest/1"));
}

#[test]
fn empty_database_exports_the_same_empty_files_and_manifest() {
    let h = Harness::new(false);
    let tmp = Temp::new();
    let dir = tmp.join("out");
    let out = h.run_export(&dir, 3);
    let (manifest_bytes, expected) = h.reference(3);
    assert_matches_reference(&dir, &out, &manifest_bytes, &expected);

    let manifest: Value = serde_json::from_slice(&fs::read(dir.join("api-manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["audit_entries"], json!(0));
    assert_eq!(manifest["audit_head"], json!(GENESIS));
    assert_eq!(manifest["chain_ok"], json!(true));
    assert_eq!(manifest["ledger_entry_count"], json!(0));
    assert_eq!(manifest["ledger_max_seq"], Value::Null);
    let kinds: Vec<&str> = manifest["files"].as_array().unwrap().iter().map(|f| f["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["ledger", "leases", "tasks", "people", "intake", "follow-ups", "questions", "status"]);
    let ledger = manifest["files"].as_array().unwrap().iter().find(|f| f["kind"] == "ledger").unwrap();
    assert_eq!(expected[ledger["path"].as_str().unwrap()], b"[]\n");
    // Every empty table section is still `[]\n`, and status is a JSON object.
    for kind in ["leases", "tasks", "people", "intake", "follow-ups", "questions"] {
        let file = manifest["files"].as_array().unwrap().iter().find(|f| f["kind"] == kind).unwrap();
        assert_eq!(expected[file["path"].as_str().unwrap()], b"[]\n", "{kind}");
    }
    let status = manifest["files"].as_array().unwrap().iter().find(|f| f["kind"] == "status").unwrap();
    assert!(serde_json::from_slice::<Value>(&expected[status["path"].as_str().unwrap()]).unwrap().is_object());
}

#[test]
fn streamed_export_matches_the_in_memory_writer_with_shards_escaping_and_order() {
    let h = Harness::new(true);
    let ctx = h.app.ctx(Db::hold(&h.writer));
    let escaped = "quote\" backslash\\ newline\n tab\t ctrl\u{1} unicode é 🦀 </script>";
    // A person with escaping; a task title with escaping.
    ctx.db.run("INSERT INTO people (id, login, created_at, tier, updated_at) VALUES (1001, ?, '', 'T0', '')", params![escaped]).unwrap();
    ctx.db.run("UPDATE tasks SET title = ? WHERE id = 'TASK-000001'", params![escaped]).unwrap();
    // Ledger rows inserted out of sequence order: the export must emit them ordered by seq, with explanations and escaping.
    let ledger_rows = [
        (5_i64, 1001_i64, 12.5_f64, "reversal", "S-escaped", "p1", "2026-12-15T00:00:05.000Z", Some("{\"model\":\"m\"}"), Some(2_i64), None::<&str>),
        (2, 1001, 125.0, "finding-accepted", escaped, "p1", "2026-12-15T00:00:02.000Z", None, None, None),
        (7, 1001, -50.0, "reconcile-adjust", escaped, "p1", "2026-12-15T00:00:07.000Z", Some("null"), Some(2), Some("stored reason")),
        (3, 1001, -10.0, "reversal", escaped, "p1", "2026-12-15T00:00:03.000Z", None, Some(99), Some("  Reason with \"quotes\"\nand lines.  ")),
        (4, 1001, 1.0, "reversal", escaped, "p1", "2026-12-15T00:00:04.000Z", None, None, None),
    ];
    for (seq, person, cp, event, subject, pv, at, agent, reverses, reason) in ledger_rows {
        ctx.db.run(
            "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses, reversal_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![seq, person, cp, event, subject, pv, at, agent, reverses, reason],
        ).unwrap();
    }
    // A released lease with an escaping public reason and a note that needs an envelope (deterministic boundary).
    ctx.db.run(
        "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at, public_reason) VALUES ('LSE-900001', 'TASK-000001', 1, 1001, 'lead-research', '{}', '2026-12-15T00:00:00.000Z', '', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z', 'released', ?, '2026-12-15T00:01:00.000Z', '', ?)",
        params![escaped, escaped],
    ).unwrap();
    ctx.db.run(
        "INSERT INTO notes (lease, task, author, type, content, at) VALUES ('LSE-900001', 'TASK-000001', 1001, 'progress', ?, '2026-12-15T00:00:30.000Z')",
        params![escaped],
    ).unwrap();
    // Intake row: positive projection with escaping.
    ctx.db.run(
        "INSERT INTO intake (id, pr, pr_url, title, claim, body, finding_type, claimed_severity, author, author_login, received_at, state) VALUES ('FND-900001', 1, 'https://github.com/x/y/pull/1', ?, ?, ?, 'soundness', 'high', 1001, ?, '2026-12-15T00:00:00.000Z', 'intake')",
        params![escaped, escaped, escaped, escaped],
    ).unwrap();
    // Seven audit entries with escaping in several fields and a structured data payload; together with the import's
    // entries this makes several shards at segment_size = 3.
    ctx.db.tx(|| -> Res<()> {
        for i in 0..7 {
            append_audit(&ctx, AuditInput {
                at: format!("2026-12-15T00:00:{:02}.000Z", 10 + i),
                actor: format!("u1001 {escaped}"),
                op: "test.event",
                object: format!("OBJ-{i}"),
                prior_state: (i % 2 == 0).then(|| escaped.to_owned()),
                new_state: Some(format!("state-{i}")),
                reason: (i == 3).then_some(escaped.to_owned()),
                request_id: format!("req-{i} \"quoted\""),
                data: json!({ "text": escaped, "n": i, "nested": { "list": [true, null, 1.5, "x"] } }),
            })?;
        }
        Ok(())
    }).unwrap();
    drop(ctx);

    let tmp = Temp::new();
    let dir = tmp.join("out");
    let out = h.run_export(&dir, 3);
    let (manifest_bytes, expected) = h.reference(3);
    assert_matches_reference(&dir, &out, &manifest_bytes, &expected);

    let manifest: Value = serde_json::from_slice(&fs::read(dir.join("api-manifest.json")).unwrap()).unwrap();
    let files = manifest["files"].as_array().unwrap();
    let audit_files: Vec<&Value> = files.iter().filter(|f| f["kind"] == "audit").collect();
    assert!(audit_files.len() >= 3, "expected several audit shards, got {}", audit_files.len());
    let total_audit = manifest["audit_entries"].as_u64().unwrap() as usize;
    let mut next_seq = 1_i64;
    for file in &audit_files {
        let bytes = &expected[file["path"].as_str().unwrap()];
        let rows: Vec<Value> = serde_json::from_slice(bytes).unwrap();
        assert!((1..=3).contains(&rows.len()));
        let seqs: Vec<i64> = rows.iter().map(|r| r["seq"].as_i64().unwrap()).collect();
        assert_eq!(file["first_seq"], json!(seqs[0]));
        assert_eq!(file["last_seq"], json!(seqs[seqs.len() - 1]));
        assert_eq!(seqs, (next_seq..next_seq + seqs.len() as i64).collect::<Vec<_>>());
        next_seq += seqs.len() as i64;
    }
    assert_eq!(next_seq - 1, total_audit as i64);
    assert_eq!(manifest["chain_ok"], json!(true));
    assert_eq!(manifest["audit_head"].as_str().unwrap().len(), 64);

    let ledger_file = files.iter().find(|f| f["kind"] == "ledger").unwrap();
    let ledger: Vec<Value> = serde_json::from_slice(&expected[ledger_file["path"].as_str().unwrap()]).unwrap();
    assert_eq!(ledger.iter().map(|e| e["seq"].as_i64().unwrap()).collect::<Vec<_>>(), [2, 3, 4, 5, 7]);
    assert_eq!(manifest["ledger_entry_count"], json!(5));
    assert_eq!(manifest["ledger_max_seq"], json!(7));
    assert_eq!(ledger[0]["centipoints"], json!(125));
    assert_eq!(ledger[1]["reason_code"], json!("superseded"));
    assert!(ledger[1]["note"].as_str().unwrap().contains("Reason with \"quotes\""));
    assert!(ledger[1]["note"].as_str().unwrap().contains("reverses seq 99 (not in this ledger view)"));
    assert_eq!(ledger[2]["reason_code"], json!("other"));
    assert!(ledger[2]["note"].as_str().unwrap().contains("reverses no linked entry"));
    assert_eq!(ledger[3]["reason_code"], json!("superseded"));
    assert!(ledger[3]["note"].as_str().unwrap().contains("finding-accepted no longer pays S-escaped"));
    assert!(ledger[3]["note"].as_str().unwrap().contains("reverses seq 2 (finding-accepted)"));
    assert_eq!(ledger[4]["reason_code"], json!("repricing"));
    assert_eq!(ledger[4]["reverses"], json!(2));

    let kinds: Vec<&str> = files.iter().map(|f| f["kind"].as_str().unwrap()).collect();
    let mut expected_kinds = vec!["audit"; audit_files.len()];
    expected_kinds.extend(["ledger", "leases", "tasks", "people", "intake", "follow-ups", "questions", "status"]);
    assert_eq!(kinds, expected_kinds);

    // Re-running against the same directory skips rewriting existing content-addressed files and keeps the same output.
    let before = actual_files(&dir);
    let again = h.run_export(&dir, 3);
    let (manifest_bytes_again, expected_again) = h.reference(3);
    assert_eq!(manifest_bytes_again, manifest_bytes);
    assert_eq!(expected_again, expected);
    assert_matches_reference(&dir, &again, &manifest_bytes_again, &expected_again);
    assert_eq!(actual_files(&dir), before);
    assert_eq!(again["files"], out["files"]);
    let leftovers: BTreeSet<String> = fs::read_dir(dir.join("api")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n.starts_with('.')).collect();
    assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");
}
