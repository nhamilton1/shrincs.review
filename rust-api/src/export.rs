//! The public data export (REQ-612, REQ-1303): `api-manifest.json` and the content-addressed kind files.
//!
//! The audit log and the ledger are the export's large sections. They are streamed row by row from SQLite into
//! `BufWriter<File>`s (hashing and counting the bytes as they go) rather than collected into a `Vec<Value>` in memory.
//! The bytes written are exactly what `js::stringify` gives for the same value, so content hashes and the manifest stay
//! identical: `js::write` is used for every value because it implements JavaScript's string/number JSON rules.
use crate::{
    audit::{AuditRow, GENESIS},
    checker::{
        ledger_reasons::explain_ledger_entry,
        points::{REVERSAL_EVENT, is_reversal_event},
    },
    context::Ctx,
    db::Row,
    js::{self, Utf8},
    people::{PersonRow, public_person},
    questions::question_views,
    settle::ReversalCauseHelper,
    snapshot::{LeaseSelection, follow_up_items, intake_items, read_leases, status_object},
    task_catalog::read_task_summaries,
    throughput::preload_earned_activity,
    util::{Error, Res, hex, parse_json},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const WRITE_BUFFER: usize = 256 * 1024;
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn io(e: std::io::Error) -> Error {
    Error::Internal(format!("export: {e}"))
}

/// A content-addressed JSON file being written: bytes go through a reusable scratch buffer to a buffered file while
/// SHA-256 and the byte count are updated. The temp file is removed unless it is finished into its final path.
struct PendingFile {
    tmp: PathBuf,
    out: Option<BufWriter<File>>,
    hasher: Option<Sha256>,
    bytes: u64,
    scratch: String,
}

impl PendingFile {
    fn create(dir: &Path, kind: &str) -> Res<PendingFile> {
        let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = dir.join("api").join(format!(".{kind}-{}-{n}.tmp", std::process::id()));
        let file = File::create(&tmp).map_err(io)?;
        Ok(PendingFile {
            tmp,
            out: Some(BufWriter::with_capacity(WRITE_BUFFER, file)),
            hasher: Some(Sha256::new()),
            bytes: 0,
            scratch: String::with_capacity(256),
        })
    }

    /// Structural JSON bytes (`[`, `,`, `]`, newline).
    fn write_ascii(&mut self, bytes: &[u8]) -> Res {
        self.hasher.as_mut().expect("open export file").update(bytes);
        self.bytes += bytes.len() as u64;
        self.out.as_mut().expect("open export file").write_all(bytes).map_err(io)
    }

    /// One JSON value, exactly as `js::stringify` writes it, without retaining the text.
    fn write_json(&mut self, value: &Value) -> Res {
        let PendingFile { out, hasher, bytes, scratch, .. } = self;
        scratch.clear();
        js::write(value, scratch);
        let text = scratch.as_str().utf8();
        let bytes_out: &[u8] = text.as_ref();
        hasher.as_mut().expect("open export file").update(bytes_out);
        *bytes += bytes_out.len() as u64;
        out.as_mut().expect("open export file").write_all(bytes_out).map_err(io)
    }

    /// A whole `put(kind, value)`: arrays are written element by element; anything else as one value; then a newline.
    fn write_value(&mut self, value: &Value) -> Res {
        match value {
            Value::Array(items) => {
                self.write_ascii(b"[")?;
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        self.write_ascii(b",")?;
                    }
                    self.write_json(item)?;
                }
                self.write_ascii(b"]")?;
            }
            _ => self.write_json(value)?,
        }
        self.write_ascii(b"\n")
    }

    fn finish(mut self, dir: &Path, kind: &str, seqs: Option<(i64, i64)>) -> Res<Value> {
        if let Some(mut out) = self.out.take() {
            out.flush().map_err(io)?;
        }
        let hash = hex(&self.hasher.take().expect("open export file").finalize());
        let rel = format!("api/{kind}-{hash}.json");
        let path = dir.join(&rel);
        if path.exists() {
            fs::remove_file(&self.tmp).map_err(io)?;
        } else {
            fs::rename(&self.tmp, &path).map_err(io)?;
        }
        self.tmp = PathBuf::new();
        let mut file = json!({ "kind": kind, "path": rel, "sha256": hash, "bytes": self.bytes });
        if let Some((first, last)) = seqs {
            file["first_seq"] = first.into();
            file["last_seq"] = last.into();
        }
        Ok(file)
    }
}

impl Drop for PendingFile {
    fn drop(&mut self) {
        if !self.tmp.as_os_str().is_empty() {
            let _ = self.out.take();
            let _ = fs::remove_file(&self.tmp);
        }
    }
}

/// Writes one complete value file of a kind that is held as a `Value` (small compared with audit and ledger).
fn put_value(dir: &Path, kind: &str, value: &Value) -> Res<Value> {
    let mut file = PendingFile::create(dir, kind)?;
    file.write_value(value)?;
    file.finish(dir, kind, None)
}

fn audit_row(r: &Row<'_>) -> rusqlite::Result<AuditRow> {
    Ok(AuditRow {
        seq: r.get(0)?,
        at: r.get(1)?,
        actor: r.get(2)?,
        op: r.get(3)?,
        object: r.get(4)?,
        prior_state: r.get(5)?,
        new_state: r.get(6)?,
        reason: r.get(7)?,
        request_id: r.get(8)?,
        data: r.get(9)?,
        prev_hash: r.get(10)?,
        hash: r.get(11)?,
    })
}

/// The same readability check as `audit::readable`, one row at a time.
fn audit_readable(row: &AuditRow) -> bool {
    let is_json = |text: &str| text.is_empty() || serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok() || js::parse(text).is_some();
    row.data.as_deref().is_none_or(is_json)
}

/// `audit::verify_chain` over rows in order, without keeping them.
struct ChainState {
    prev: String,
    expect: i64,
    first: bool,
    ok: bool,
    broken: bool,
}

impl ChainState {
    fn new() -> ChainState {
        ChainState { prev: GENESIS.into(), expect: 1, first: true, ok: true, broken: false }
    }

    fn push(&mut self, row: &AuditRow) {
        if self.broken {
            return;
        }
        if self.first {
            self.expect = row.seq;
            self.first = false;
        }
        if row.seq != self.expect || row.prev_hash != self.prev || row.entry_hash() != row.hash {
            self.broken = true;
            self.ok = false;
            return;
        }
        self.prev.clear();
        self.prev.push_str(&row.hash);
        self.expect += 1;
    }

    /// The last verified hash, the previous hash at a break, or the genesis hash when empty.
    fn head(&self) -> String {
        self.prev.clone()
    }
}

/// Streams `audit` segment files of at most `segment_size` rows, in `seq` order.
fn stream_audit(ctx: &Ctx, dir: &Path, segment_size: usize) -> Res<(Vec<Value>, usize, ChainState)> {
    let size = segment_size.max(1);
    let mut files = Vec::new();
    let mut chain = ChainState::new();
    let mut count = 0usize;
    let mut current: Option<(PendingFile, i64, i64, usize)> = None;
    ctx.db.each(
        "SELECT seq, at, actor, op, object, prior_state, new_state, reason, request_id, data, prev_hash, hash FROM audit ORDER BY seq",
        [],
        |r| -> Res {
        let row = audit_row(r)?;
        if !audit_readable(&row) {
            return Err(Error::Internal(format!("audit entry {}: data is not JSON", row.seq)));
        }
        chain.push(&row);
        count += 1;
        if current.as_ref().is_none_or(|(_, _, _, rows)| *rows >= size) {
            if let Some((mut file, first, last, _)) = current.take() {
                file.write_ascii(b"]\n")?;
                files.push(file.finish(dir, "audit", Some((first, last)))?);
            }
            let mut file = PendingFile::create(dir, "audit")?;
            file.write_ascii(b"[")?;
            current = Some((file, row.seq, row.seq, 0));
        }
        let value = row.to_json();
        let (file, _, last, rows) = current.as_mut().expect("audit segment");
        if *rows > 0 {
            file.write_ascii(b",")?;
        }
        file.write_json(&value)?;
        *last = row.seq;
        *rows += 1;
        Ok(())
    })?;
    if let Some((mut file, first, last, _)) = current.take() {
        file.write_ascii(b"]\n")?;
        files.push(file.finish(dir, "audit", Some((first, last)))?);
    }
    Ok((files, count, chain))
}

struct LedgerRow {
    seq: i64,
    person: i64,
    centipoints: f64,
    event: String,
    subject: String,
    policy_version: String,
    at: String,
    agent: Option<String>,
    reverses: Option<i64>,
    reversal_reason: Option<String>,
}

fn ledger_row(r: &Row<'_>) -> rusqlite::Result<LedgerRow> {
    Ok(LedgerRow {
        seq: r.get(0)?,
        person: r.get(1)?,
        centipoints: r.get(2)?,
        event: r.get(3)?,
        subject: r.get(4)?,
        policy_version: r.get(5)?,
        at: r.get(6)?,
        agent: r.get(7)?,
        reverses: r.get(8)?,
        reversal_reason: r.get(9)?,
    })
}

/// Streams the ledger in `seq` order, with the same projection `ledger_reads::read_ledger_entries(ctx, None)` gives.
/// Returns `(file metadata, entry count, last seq or null)`.
fn stream_ledger<'a>(ctx: &'a Ctx, dir: &Path) -> Res<(Value, Value, Value)> {
    let mut file = PendingFile::create(dir, "ledger")?;
    file.write_ascii(b"[")?;
    let mut count = 0usize;
    let mut max_seq: Option<i64> = None;
    let repo = ctx.repo.as_ref();
    let mut causes: Option<ReversalCauseHelper<'a>> = None;
    ctx.db.each(
        "SELECT seq, person, centipoints, event, subject, policy_version, at, agent, reverses, reversal_reason FROM ledger ORDER BY seq",
        [],
        |r| -> Res {
        let row = ledger_row(r)?;
        let linked = match row.reverses {
            Some(seq) if is_reversal_event(&row.event) => ctx.db.get::<String>("SELECT event FROM ledger WHERE seq = ?", [seq])?,
            _ => None,
        };
        let mut value = json!({
            "seq": row.seq, "person": row.person, "centipoints": js::num(row.centipoints), "event": row.event, "subject": row.subject, "policy_version": row.policy_version,
            "at": row.at, "agent": parse_json(row.agent.as_deref()), "reverses": row.reverses,
        });
        let stored = row.reversal_reason.as_deref().map(str::trim).filter(|reason| !reason.is_empty());
        let mut reason: Option<String> = stored.map(str::to_owned);
        if reason.is_none() && row.event == REVERSAL_EVENT
            && let (Some(original), Some(repo)) = (linked.as_deref(), repo)
        {
            let helper = causes.get_or_insert_with(|| ReversalCauseHelper::new(ctx, repo));
            reason = Some(helper.reason(original, &row.subject, row.person, None)?);
        }
        if let Some((code, note)) = explain_ledger_entry(&row.event, row.reverses, reason.as_deref(), |seq| {
            if Some(seq) == row.reverses { linked.as_deref() } else { None }
        }) {
            value["reason_code"] = code.into();
            value["note"] = note.into();
        }
        if count > 0 {
            file.write_ascii(b",")?;
        }
        file.write_json(&value)?;
        count += 1;
        max_seq = Some(row.seq);
        Ok(())
    })?;
    file.write_ascii(b"]\n")?;
    let meta = file.finish(dir, "ledger", None)?;
    Ok((meta, count.into(), max_seq.map_or(Value::Null, Value::from)))
}

/// One database revision's exported parts plus the file metadata in manifest order.
struct Prepared {
    audit: Vec<Value>,
    ledger: Value,
    leases: Value,
    tasks: Value,
    people: Value,
    intake: Value,
    follow_ups: Value,
    questions: Value,
    status: Value,
    generated_at: Value,
    ledger_count: Value,
    ledger_max_seq: Value,
    audit_entries: usize,
    chain: ChainState,
}

/// Reads the snapshot sections in the same order as `snapshot::segments`, streaming the two large sections.
fn write_export(ctx: &Ctx, dir: &Path, segment_size: usize) -> Res<Prepared> {
    let view = &ctx.at_one_instant();
    preload_earned_activity(view)?;
    let people_rows = ctx.db.all::<PersonRow>("SELECT * FROM people ORDER BY id", [])?;
    let people_value = Value::Array(people_rows.iter().map(|p| public_person(view, p)).collect::<Res<Vec<_>>>()?);
    let people = put_value(dir, "people", &people_value)?;
    drop(people_value);
    let status_value = status_object(view)?;
    let generated_at = status_value.get("generated_at").cloned().unwrap_or(Value::Null);
    let status = put_value(dir, "status", &status_value)?;
    drop(status_value);
    let tasks_value = Value::Array(read_task_summaries(view, true)?);
    let tasks = put_value(dir, "tasks", &tasks_value)?;
    drop(tasks_value);
    let leases_value = Value::Array(read_leases(view, LeaseSelection::All)?);
    let leases = put_value(dir, "leases", &leases_value)?;
    drop(leases_value);
    let (ledger, ledger_count, ledger_max_seq) = stream_ledger(view, dir)?;
    let intake_value = Value::Array(intake_items(view)?);
    let intake = put_value(dir, "intake", &intake_value)?;
    drop(intake_value);
    let (audit, audit_entries, chain) = stream_audit(view, dir, segment_size)?;
    let follow_ups_value = Value::Array(follow_up_items(view, None, None));
    let follow_ups = put_value(dir, "follow-ups", &follow_ups_value)?;
    drop(follow_ups_value);
    let questions_value = Value::Array(question_views(view, None, None)?);
    let questions = put_value(dir, "questions", &questions_value)?;
    drop(questions_value);
    Ok(Prepared { audit, ledger, leases, tasks, people, intake, follow_ups, questions, status, generated_at, ledger_count, ledger_max_seq, audit_entries, chain })
}

/// Write `data/api-manifest.json` and content-addressed segments (REQ-612, REQ-1303). `segment_size` is 1000 by default.
/// Returns `{ manifest, files }`.
pub fn export_data(ctx: &Ctx, dir: &Path, segment_size: usize) -> Res<Value> {
    fs::create_dir_all(dir.join("api")).map_err(io)?;
    let prepared = ctx.db.tx(|| write_export(ctx, dir, segment_size));
    // On a reader the snapshot ends here; on a writer `tx` has already committed.
    ctx.db.end_snapshot();
    let p = prepared?;
    let mut files = p.audit;
    files.push(p.ledger);
    files.push(p.leases);
    files.push(p.tasks);
    files.push(p.people);
    files.push(p.intake);
    files.push(p.follow_ups);
    files.push(p.questions);
    files.push(p.status);
    let manifest = json!({
        "schema": "shrincs-api-manifest/1", "generated_at": p.generated_at, "ledger_entry_count": p.ledger_count, "ledger_max_seq": p.ledger_max_seq,
        "audit_head": p.chain.head(), "audit_entries": p.audit_entries, "chain_ok": p.chain.ok, "files": &files,
    });
    let path = dir.join("api-manifest.json");
    let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".api-manifest-{}-{n}.tmp", std::process::id()));
    let write_manifest = (|| -> Res {
        let mut out = BufWriter::with_capacity(WRITE_BUFFER, File::create(&tmp).map_err(io)?);
        let text = js::stringify_indented(&manifest, 2) + "\n";
        let bytes = text.utf8();
        out.write_all(bytes.as_ref()).map_err(io)?;
        out.flush().map_err(io)?;
        drop(out);
        fs::rename(&tmp, &path).map_err(io)?;
        Ok(())
    })();
    if let Err(err) = write_manifest {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(json!({ "manifest": path.to_string_lossy(), "files": files }))
}
