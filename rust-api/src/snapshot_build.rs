//! The snapshot as bytes, for the service that answers requests with it. `snapshot::build_snapshot` says what it holds; this writes
//! the same text much faster:
//!
//! - The large sections are written from their rows, without a tree of JSON values.
//! - Several threads read, each over a connection of its own. All of them see one state of the database (`Beside::begin`).
//! - The text is cut into blocks of rows. Each is compressed alone, and a block whose bytes are those of the last build is not
//!   compressed again. The compressed blocks together are one gzip member.
//! - The ledger only grows, so its finished blocks are kept and only new entries are read (`Ledger`). Everything else is read anew for
//!   each build: no change can be missed.
use crate::{
    attestations::all_execution_attestations, audit::audit_tail, autoreview::all_designations,
    checker::{ledger_reasons::explain_ledger_entry, points::REVERSAL_EVENT}, context::{App, Ctx, Seed, Together}, db::{Db, Shared}, guardrail::guardrail_stats,
    implementers::snapshot_section, js::{self, Ms}, lease_totals, mirror_feedback::mirror_snapshot_data, people::{PersonRow, public_person}, questions::question_views, research::read_research_board,
    checker::model::RepoContent, settle::ReversalCauseHelper,
    snapshot::{
        follow_up_items, intake_items, review_recorded_at, status_object, trim_agent_for_site, trim_attestation_for_site,
        trim_audit_for_site, trim_designation_for_site, trim_mirrors_for_site, trim_person_for_site,
    },
    task_catalog::write_task_summaries, tasks::{closed_escalations, require_final_auto_review}, throughput::preload_earned_activity,
    util::{DAY, Error, Res, hex, iso, parse_json, parse_json_or},
};
use flate2::{Compress, Compression, Crc, Decompress, FlushCompress, FlushDecompress, Status};
use parking_lot::{Condvar, Mutex};
use sha2::{Digest, Sha256};
use serde_json::{Value, json};
use std::{collections::{HashMap, VecDeque}, fmt::Write, sync::{Arc, OnceLock, Weak}, time::{Duration, Instant}};

// ---- blocks ------------------------------------------------------------------------------------------------------------------------------

/// A block ends at a row whose ID says so, so that a new or missing row changes the blocks around it only.
const BLOCK_MIN: usize = 192 << 10;
const BLOCK_MAX: usize = 512 << 10;

/// Rows of one section with the commas between them.
pub struct Block {
    raw: Box<[u8]>,
    zipped: OnceLock<Zipped>,
}
/// Deflate data that ends at a byte and refers to nothing before it.
struct Zipped {
    data: Box<[u8]>,
    crc: Crc,
}

/// Compresses `raw` into a byte-aligned raw DEFLATE stream terminated by a sync-flush marker
/// (`00 00 ff ff`). Uses two phases because `miniz_oxide` (flate2's default backend) can return
/// `Status::Ok` with spare output capacity after only draining pending output from a previously
/// filled buffer, before actually flushing the lookahead and sync-flush marker.
fn compress_sync_block(raw: &[u8]) -> Vec<u8> {
    let mut z = Compress::new(Compression::new(4), false);
    let mut data = Vec::with_capacity(raw.len() / 6 + 1024);
    loop {
        if data.len() == data.capacity() {
            data.reserve(data.capacity().max(4096));
        }
        let at = z.total_in() as usize;
        let before = data.len();
        let status = z
            .compress_vec(&raw[at..], &mut data, FlushCompress::None)
            .expect("raw deflate compress");
        if z.total_in() as usize == raw.len()
            && data.len() < data.capacity()
            && (data.len() == before || matches!(status, Status::BufError | Status::StreamEnd))
        {
            break;
        }
    }
    // 256 KiB exceeds miniz_oxide's internal output buffer (~85 KiB) plus remaining lookahead, so
    // the sync flush completes in one call without filling the buffer mid-flush.
    loop {
        if data.capacity() - data.len() < (256 << 10) {
            data.reserve(256 << 10);
        }
        let status = z
            .compress_vec(&[], &mut data, FlushCompress::Sync)
            .expect("raw deflate sync flush");
        if data.len() < data.capacity() && matches!(status, Status::Ok | Status::BufError) {
            if data.ends_with(&[0x00, 0x00, 0xff, 0xff]) {
                break;
            }
            continue;
        }
        // If output still filled during Sync, drain pending bytes with None before re-checking so
        // we do not emit a duplicate sync marker mid-drain.
        loop {
            if data.len() == data.capacity() {
                data.reserve(data.capacity().max(64 << 10));
            }
            let before = data.len();
            let drain = z
                .compress_vec(&[], &mut data, FlushCompress::None)
                .expect("raw deflate sync drain");
            if data.len() < data.capacity()
                && (data.len() == before || matches!(drain, Status::BufError | Status::StreamEnd))
            {
                break;
            }
        }
        if data.ends_with(&[0x00, 0x00, 0xff, 0xff]) {
            break;
        }
    }
    data
}

/// Verifies that `deflated` is a self-contained, byte-aligned raw DEFLATE stream: appending the
/// final empty stored block `[1, 0, 0, 0xff, 0xff]` must consume every byte, hit `StreamEnd`, and
/// decode to `expected_len` bytes with CRC32 `expected_crc`.
fn verify_sync_block(deflated: &[u8], expected_len: usize, expected_crc: u32) -> bool {
    let mut d = Decompress::new(false);
    let mut crc = Crc::new();
    let mut out = [0u8; 16 << 10];
    let tail = [1u8, 0, 0, 0xff, 0xff];
    for (i, chunk) in [deflated, &tail[..]].into_iter().enumerate() {
        let mut pos = 0;
        let flush = if i == 0 { FlushDecompress::None } else { FlushDecompress::Finish };
        loop {
            let before_in = d.total_in();
            let before_out = d.total_out();
            let status = match d.decompress(&chunk[pos..], &mut out, flush) {
                Ok(s) => s,
                Err(_) => return false,
            };
            let consumed = (d.total_in() - before_in) as usize;
            let produced = (d.total_out() - before_out) as usize;
            pos += consumed;
            if produced > 0 {
                crc.update(&out[..produced]);
            }
            match status {
                Status::StreamEnd => {
                    return i == 1
                        && pos == chunk.len()
                        && d.total_out() as usize == expected_len
                        && crc.sum() == expected_crc;
                }
                Status::Ok => {
                    if pos == chunk.len() && produced == 0 {
                        break;
                    }
                    if consumed == 0 && produced == 0 {
                        return false;
                    }
                }
                Status::BufError => {
                    if pos == chunk.len() && i == 0 {
                        break;
                    }
                    return false;
                }
            }
        }
    }
    false
}

/// Encodes `raw` as uncompressed stored DEFLATE blocks (always byte-aligned). Used as a safe
/// fallback if `verify_sync_block` ever rejects a compressed block.
fn store_deflate_blocks(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len() + (raw.len() / 0xffff + 1) * 5);
    for part in raw.chunks(0xffff) {
        let n = part.len() as u16;
        out.push(0);
        out.extend(n.to_le_bytes());
        out.extend((!n).to_le_bytes());
        out.extend(part);
    }
    out
}

impl Block {
    fn zip(&self) -> &Zipped {
        self.zipped.get_or_init(|| {
            let mut crc = Crc::new();
            crc.update(&self.raw);
            let mut data = compress_sync_block(&self.raw);
            if !verify_sync_block(&data, self.raw.len(), crc.sum()) {
                data = store_deflate_blocks(&self.raw);
            }
            Zipped { data: data.into(), crc }
        })
    }
}

/// The blocks of the last build, by section and first bytes.
#[derive(Default)]
struct Old(HashMap<(&'static str, Box<[u8]>), Arc<Block>>);
const FIRST: usize = 48;

/// Writes the rows of a section, or of a part of one.
pub struct Rows<'a> {
    section: &'static str,
    old: &'a Old,
    text: String,
    blocks: Vec<Arc<Block>>,
}

impl<'a> Rows<'a> {
    fn new(section: &'static str, old: &'a Old) -> Rows<'a> {
        Rows { section, old, text: String::new(), blocks: vec![] }
    }
    /// The place for the next row, which has this ID.
    pub fn row(&mut self, id: &str) -> &mut String {
        if self.text.len() >= BLOCK_MAX || (self.text.len() >= BLOCK_MIN && id.bytes().fold(0u32, |h, b| h.wrapping_mul(31).wrapping_add(b.into())).wrapping_mul(0x9e37_79b1) >> 29 == 0) {
            self.cut();
        }
        if self.text.is_empty() { self.text.reserve(BLOCK_MIN * 3 / 2) } else { self.text.push(',') }
        &mut self.text
    }
    fn cut(&mut self) {
        if self.text.is_empty() {
            return;
        }
        let raw = js::Utf8::into_utf8(std::mem::take(&mut self.text));
        let first: Box<[u8]> = raw[..raw.len().min(FIRST)].into();
        let block = match self.old.0.get(&(self.section, first)).filter(|b| *b.raw == *raw) {
            Some(same) => same.clone(),
            None => Arc::new(Block { raw: raw.into(), zipped: OnceLock::new() }),
        };
        self.blocks.push(block);
    }
    fn values(&mut self, rows: impl IntoIterator<Item = Value>, key: &str) {
        for v in rows {
            let id = v.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
            js::write(&v, self.row(&id));
        }
    }
    fn finish(mut self) -> Vec<Arc<Block>> {
        self.cut();
        self.blocks
    }
}

/// A built snapshot: its text in pieces, and compressed.
pub struct Body {
    pieces: Vec<Piece>,
    pub gzip: Arc<[u8]>,
    len: usize,
    /// Weak validator over the uncompressed JSON bytes, without parsing them.
    etag: String,
    /// The whole text, while somebody uses it. Few ask for it: whoever does not take gzip.
    whole: Mutex<Weak<[u8]>>,
}
enum Piece {
    Glue(Box<str>),
    Block(Arc<Block>),
}
impl Piece {
    fn raw(&self) -> &[u8] {
        match self { Piece::Glue(s) => s.as_bytes(), Piece::Block(b) => &b.raw }
    }
}

impl Body {
    #[cfg(test)]
    pub fn of(text: &str) -> Body {
        Body::new(vec![Piece::Glue(text.into())])
    }
    fn new(pieces: Vec<Piece>) -> Body {
        let len = pieces.iter().map(|p| p.raw().len()).sum();
        let size: usize = pieces.iter().map(|p| match p { Piece::Glue(s) => s.len() + 5, Piece::Block(b) => b.zip().data.len() }).sum();
        let mut out = Vec::with_capacity(size + 32);
        out.extend([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
        let mut crc = Crc::new();
        let mut digest = Sha256::new();
        for p in &pieces {
            digest.update(p.raw());
            match p {
                // Stored as it is.
                Piece::Glue(s) => for part in s.as_bytes().chunks(0xffff) {
                    let n = part.len() as u16;
                    out.push(0);
                    out.extend(n.to_le_bytes());
                    out.extend((!n).to_le_bytes());
                    out.extend(part);
                    crc.update(part);
                },
                Piece::Block(b) => { let z = b.zip(); out.extend(&z.data); crc.combine(&z.crc) }
            }
        }
        out.extend([1, 0, 0, 0xff, 0xff]); // The last block, empty.
        out.extend(crc.sum().to_le_bytes());
        out.extend((len as u32).to_le_bytes());
        let etag = format!("W/\"{}\"", hex(&digest.finalize()));
        Body { pieces, gzip: out.into(), len, etag, whole: Mutex::new(Weak::<[u8; 0]>::new()) }
    }

    pub fn etag(&self) -> &str {
        &self.etag
    }

    pub fn raw(&self) -> Arc<[u8]> {
        let mut whole = self.whole.lock();
        if let Some(raw) = whole.upgrade() {
            return raw;
        }
        let mut raw = Vec::with_capacity(self.len);
        self.pieces.iter().for_each(|p| raw.extend(p.raw()));
        let raw: Arc<[u8]> = raw.into();
        *whole = Arc::downgrade(&raw);
        raw
    }
}

// ---- the connections ---------------------------------------------------------------------------------------------------------------------

/// Connections beside that of the build, for its other threads.
pub struct Beside(pub Vec<Shared>);

impl Beside {
    /// Begins a read transaction on each, and on the connection of `begin`, all at one state of the database. None when somebody kept
    /// writing: then nothing is begun here.
    ///
    /// `PRAGMA data_version` of a connection changes when any other connection, also one of another process, has committed since it was
    /// read last. The first connection reads it before and after all the others have begun.
    fn begin<T>(&self, mut begin: impl FnMut() -> T) -> Option<T> {
        let start = "BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1";
        let (first, rest) = self.0.split_first()?;
        for _ in 0..10 {
            self.end();
            let first = first.lock();
            let version = || first.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0)).ok();
            let before = version()?;
            let out = begin();
            let begun = rest.iter().all(|c| c.lock().execute_batch(start).is_ok()) && first.execute_batch(start).is_ok();
            if begun && version() == Some(before) {
                return Some(out);
            }
        }
        self.end();
        None
    }
    fn end(&self) {
        for c in &self.0 {
            let c = c.lock();
            if !c.is_autocommit() {
                let _ = c.execute_batch("ROLLBACK");
            }
        }
    }
}

// ---- the ledger --------------------------------------------------------------------------------------------------------------------------

/// The finished blocks of the ledger. Triggers refuse every change and deletion of an entry, and an entry is written from its own
/// columns and the event of the older entry that it reverses.
#[derive(Default)]
struct Ledger {
    blocks: Vec<Arc<Block>>,
    /// How many entries the blocks hold, the `seq` of the last one and its time.
    count: i64,
    last: i64,
    at: String,
    /// Whether the blocks hold a legacy reversal whose explanation is derived from the content, and the content used.
    legacy: bool,
    repo: Option<Weak<RepoContent>>,
}

impl Ledger {
    /// Whether what is kept is the begin of the ledger: nothing was put in between or taken away.
    fn fits(&self, ctx: &Ctx) -> Res<bool> {
        if self.legacy {
            let same_repo = match (&self.repo, &ctx.repo) {
                (Some(a), Some(b)) => a.upgrade().is_some_and(|a| Arc::ptr_eq(&a, b)),
                (None, None) => true,
                _ => false,
            };
            if !same_repo {
                return Ok(false);
            }
        }
        if self.count == 0 {
            return Ok(true);
        }
        // SQLite counts a whole table much faster than a part of one.
        let count = ctx.db.count("SELECT COUNT(*) FROM ledger", [])? - ctx.db.count("SELECT COUNT(*) FROM ledger WHERE seq > ?", [self.last])?;
        Ok(count == self.count && ctx.db.get::<String>("SELECT at FROM ledger WHERE seq = ?", [self.last])?.as_ref() == Some(&self.at))
    }
}

/// The entries of one job.
struct Entries {
    blocks: Vec<Arc<Block>>,
    /// How many of the blocks can be kept, and of these the entries, the last `seq` and its time.
    finished: usize,
    count: i64,
    last: i64,
    at: String,
    all: i64,
    max: Option<i64>,
    /// Whether any entry needs its reversal explanation derived from the current content.
    legacy: bool,
}

/// A JSON column whose text repeats: `stringify(parse(text))`, kept by text.
#[derive(Default)]
struct Json(HashMap<String, String>);
impl Json {
    fn get(&mut self, text: &str, parse: impl FnOnce(&str) -> Value) -> &str {
        if self.0.len() > 4096 {
            self.0.clear();
        }
        if !self.0.contains_key(text) {
            self.0.insert(text.to_owned(), js::stringify(&parse(text)));
        }
        &self.0[text]
    }
}

fn number(n: f64, out: &mut String) {
    js::write(&js::num(n), out);
}

fn write_ledger(ctx: &Ctx, old: &Old, after: i64, until: i64) -> Res<Entries> {
    let (mut out, mut agents) = (Rows::new("ledger", old), Json::default());
    let mut causes: Option<ReversalCauseHelper> = None;
    let mut e = Entries { blocks: vec![], finished: 0, count: 0, last: after, at: String::new(), all: 0, max: None, legacy: false };
    // An entry that names one that is not there yet would read differently once it is. None does; such a one is not kept.
    let mut open = false;
    let (mut seq, mut at) = (0, String::new());
    ctx.db.each("SELECT seq, person, centipoints, event, subject, policy_version, at, agent, reverses, reversal_reason FROM ledger WHERE seq > ? AND seq <= ? ORDER BY seq", [after, until], |r| {
        let before = out.blocks.len();
        let previous = (seq, std::mem::take(&mut at));
        seq = r.get(0)?;
        let person = r.get::<_, i64>(1)?;
        let w = out.row(r.text(6)?.get(17..).unwrap_or("")); // Any text of the entry will do as its ID.
        let _ = write!(w, "{{\"seq\":{seq},\"person\":{person},\"centipoints\":");
        number(r.get(2)?, w);
        let event = r.text(3)?;
        let subject = r.text(4)?;
        for (key, text) in [(",\"event\":", &event), (",\"subject\":", &subject), (",\"policy_version\":", &r.text(5)?), (",\"at\":", &r.text(6)?)] {
            w.push_str(key);
            js::quote(text, w);
        }
        w.push_str(",\"agent\":");
        match r.maybe_text(7)? { Some(text) => w.push_str(agents.get(&text, |t| parse_json(Some(t)))), None => w.push_str("null") }
        let reverses = r.get::<_, Option<i64>>(8)?;
        match reverses { Some(n) => { let _ = write!(w, ",\"reverses\":{n}"); } None => w.push_str(",\"reverses\":null") }
        let stored_reason = r.maybe_text(9)?;
        let stored_reason = stored_reason.as_deref().map(str::trim).filter(|reason| !reason.is_empty());
        let original = match reverses {
            Some(of) => ctx.db.get::<String>("SELECT event FROM ledger WHERE seq = ?", [of])?,
            None => None,
        };
        if let Some(of) = reverses {
            open |= original.is_none() && of > seq;
        }
        let mut reversal_reason = stored_reason.map(str::to_owned);
        if reversal_reason.is_none() && event == REVERSAL_EVENT {
            e.legacy = true;
            if let (Some(original), Some(repo)) = (original.as_deref(), ctx.repo.as_ref()) {
                let helper = causes.get_or_insert_with(|| ReversalCauseHelper::new(ctx, repo));
                reversal_reason = Some(helper.reason(original, &subject, person, None)?);
            }
        }
        let original_event = original.as_deref();
        if let Some((code, note)) = explain_ledger_entry(&event, reverses, reversal_reason.as_deref(), |_| original_event) {
            w.push_str(",\"reason_code\":");
            js::quote(code, w);
            w.push_str(",\"note\":");
            js::quote(&note, w);
        }
        w.push('}');
        at = r.get(6)?;
        if out.blocks.len() > before && !open {
            // The block ended before this entry.
            (e.finished, e.count, e.last, e.at) = (out.blocks.len(), e.all, previous.0, previous.1);
        }
        e.all += 1;
        e.max = Some(seq);
        Ok(())
    })?;
    e.blocks = out.finish();
    if !open && e.max.is_some_and(|m| m >= until) && until != i64::MAX {
        // A part that others follow is finished as a whole.
        (e.finished, e.count, e.last, e.at) = (e.blocks.len(), e.all, seq, at);
    }
    Ok(e)
}

// ---- leases ------------------------------------------------------------------------------------------------------------------------------

/// Texts by lease, in the order of `sql`, which begins with that of the leases.
fn by_lease(ctx: &Ctx, sql: &str, from: &str, to: &str) -> Res<Vec<(String, String)>> {
    ctx.db.all(sql, [from, to])
}
fn strings_of(lease: &str, rows: &[(String, String)], next: &mut usize, out: &mut String) {
    while rows.get(*next).is_some_and(|r| *r.0 < *lease) { *next += 1 }
    out.push('[');
    let first = *next;
    while let Some(r) = rows.get(*next).filter(|r| r.0 == lease) {
        if *next > first { out.push(',') }
        js::quote(&r.1, out);
        *next += 1;
    }
    out.push(']');
}

/// What `read_leases` gives for `RecentSince`, of the leases with an ID from `from` until before `to`.
/// Also writes the compact site projection into `site`.
fn write_leases(ctx: &Ctx, out: &mut Rows, site: &mut Rows, since: &str, from: &str, to: &str) -> Res {
    let mut logins: HashMap<i64, String> = HashMap::new();
    ctx.db.each("SELECT id, login FROM people", [], |r| {
        let mut login = String::new();
        js::quote(&r.text(1)?, &mut login);
        logins.insert(r.get(0)?, login);
        Ok(())
    })?;
    let reserved = by_lease(ctx, "SELECT lease, id FROM lease_ids WHERE lease >= ? AND lease < ? ORDER BY lease, id", from, to)?;
    // Two can have the same time: then in the order of the primary key, as the query of `read_leases` gives them.
    let submissions = by_lease(ctx, "SELECT lease, pr_url FROM submissions WHERE lease >= ? AND lease < ? ORDER BY lease, at, pr", from, to)?;
    let mut notes: HashMap<String, String> = HashMap::new();
    let mut note_counts: HashMap<String, usize> = HashMap::new();
    ctx.db.each("SELECT lease, type, at, content FROM notes WHERE lease IN (SELECT id FROM leases WHERE state = 'active' AND id >= ? AND id < ?) ORDER BY lease, seq", [from, to], |r| {
        let lease: String = r.get(0)?;
        *note_counts.entry(lease.clone()).or_default() += 1;
        let w = notes.entry(lease).or_default();
        for (key, i) in [(if w.is_empty() { "{\"type\":" } else { ",{\"type\":" }, 1), (",\"at\":", 2), (",\"content\":", 3)] {
            w.push_str(key);
            js::quote(&r.text(i)?, w);
        }
        w.push('}');
        Ok(())
    })?;
    let (mut agents, mut site_agents, mut next_id, mut next_submission) = (Json::default(), Json::default(), 0, 0);
    ctx.db.each(
        "SELECT id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, extensions_used, points_locked, state, release_reason, public_reason
        FROM leases INDEXED BY sqlite_autoindex_leases_1 WHERE id >= ? AND id < ? AND (state = 'active' OR ended_at >= ?) ORDER BY id", [from, to, since], |r| {
        let id = r.text(0)?;
        let task = r.text(1)?;
        let holder = r.get::<_, i64>(3)?;
        let login = logins.get(&holder).map_or("\"\"", String::as_str);
        let kind = r.text(4)?;
        let agent_raw = r.text(5)?;
        let issued_at = r.text(6)?;
        let last_heartbeat_at = r.text(7)?;
        let expires_at = r.text(8)?;
        let hard_deadline = r.text(9)?;
        let extensions_used = r.get::<_, i64>(10)?;
        let state = r.text(12)?;
        let release_reason = r.maybe_text(13)?;

        let w = out.row(&id);
        let put = |key: &str, val: &str, dst: &mut String| { dst.push_str(key); js::quote(val, dst); };
        put("{\"id\":", &id, w);
        put(",\"task\":", &task, w);
        let _ = write!(w, ",\"slot\":{},\"holder\":{holder},\"holder_login\":{login}", r.get::<_, i64>(2)?);
        put(",\"kind\":", &kind, w);
        w.push_str(",\"agent_declared\":");
        w.push_str(agents.get(&agent_raw, |t| parse_json_or(t, json!({}))));
        for (key, val) in [(",\"issued_at\":", &issued_at), (",\"last_heartbeat_at\":", &last_heartbeat_at), (",\"expires_at\":", &expires_at), (",\"hard_deadline\":", &hard_deadline)] {
            put(key, val, w);
        }
        let _ = write!(w, ",\"extensions_used\":{extensions_used},\"points_locked\":");
        match r.get::<_, Option<f64>>(11)? { Some(n) => number(n, w), None => w.push_str("null") }
        put(",\"state\":", &state, w);
        w.push_str(",\"release_reason\":");
        match &release_reason { Some(t) => js::quote(t, w), None => w.push_str("null") }
        w.push_str(",\"reserved_ids\":");
        strings_of(&id, &reserved, &mut next_id, w);
        w.push_str(",\"submissions\":");
        let sub_start = w.len();
        strings_of(&id, &submissions, &mut next_submission, w);
        let sub_end = w.len();
        w.push_str(",\"notes\":[");
        if let Some(n) = notes.get(&*id) { w.push_str(n) }
        w.push(']');
        if let Some(reason) = r.maybe_text(14)?.filter(|t| !t.is_empty()) {
            w.push_str(",\"public_reason\":");
            js::quote(&reason, w);
        }
        w.push('}');

        let sw = site.row(&id);
        put("{\"id\":", &id, sw);
        put(",\"task\":", &task, sw);
        let _ = write!(sw, ",\"holder\":{holder},\"holder_login\":{login}");
        put(",\"kind\":", &kind, sw);
        if &*state == "active" {
            sw.push_str(",\"agent_declared\":");
            sw.push_str(site_agents.get(&agent_raw, |t| trim_agent_for_site(parse_json_or(t, json!({})))));
            put(",\"issued_at\":", &issued_at, sw);
            put(",\"last_heartbeat_at\":", &last_heartbeat_at, sw);
            put(",\"expires_at\":", &expires_at, sw);
            let _ = write!(sw, ",\"extensions_used\":{extensions_used}");
            put(",\"state\":", &state, sw);
            sw.push_str(",\"release_reason\":");
            match &release_reason { Some(t) => js::quote(t, sw), None => sw.push_str("null") }
            sw.push_str(",\"submissions\":");
            sw.push_str(&w[sub_start..sub_end]);
            sw.push_str(",\"notes\":[");
            let count = note_counts.get(&*id).copied().unwrap_or(0);
            for i in 0..count {
                if i > 0 { sw.push(',') }
                sw.push_str("{\"type\":\"\",\"at\":\"\",\"content\":\"\"}");
            }
            sw.push(']');
        } else {
            put(",\"issued_at\":", &issued_at, sw);
            put(",\"state\":", &state, sw);
            sw.push_str(",\"release_reason\":");
            match &release_reason { Some(t) => js::quote(t, sw), None => sw.push_str("null") }
        }
        sw.push('}');
        Ok(())
    })
}

// ---- the build ---------------------------------------------------------------------------------------------------------------------------

/// One piece of work, in the order of `build_snapshot`.
#[derive(Clone, PartialEq, Debug)]
enum Job {
    /// These three make what some of the others need (lease_totals.rs).
    Links,
    /// Leases with a rowid from the first until before the second.
    Count(i64, i64),
    Counted,
    Status,
    Tasks,
    Leases(String, String),
    Audit,
    /// Entries after the first number up to the second.
    Ledger(i64, i64),
    /// With an ID from the first until before the second.
    People(i64, i64),
    Intake,
    Runs,
    FollowUps,
    Escalations,
    Implementer,
    Designations,
    Attestations,
    Questions,
    Research,
    Guardrails,
    Mirrors,
    ReviewRecordedAt,
}

/// What a job gives.
enum Made {
    Rows { full: Vec<Arc<Block>>, site: Option<Vec<Arc<Block>>> },
    Ledger(Entries),
}

impl Job {
    fn name(&self) -> &'static str {
        match self {
            Job::Links => "(links)", Job::Count(..) => "(count)", Job::Counted => "(counted)", Job::Status => "status", Job::Tasks => "tasks", Job::Leases(..) => "leases", Job::Audit => "audit", Job::Ledger(..) => "ledger", Job::People(..) => "people", Job::Intake => "intake",
            Job::Runs => "orchestrator_runs", Job::FollowUps => "follow_ups", Job::Escalations => "escalations_closed", Job::Implementer => "implementer", Job::Designations => "designations", Job::Attestations => "execution_attestations",
            Job::Questions => "questions", Job::Research => "research", Job::Guardrails => "guardrails", Job::Mirrors => "mirrors", Job::ReviewRecordedAt => "review_recorded_at",
        }
    }
    /// Cache key in `Old` for sections whose compact `/api/v1/snapshot/site` blocks differ from the full snapshot.
    fn site_cache_name(&self) -> Option<&'static str> {
        match self {
            Job::Tasks => Some("site:tasks"),
            Job::Leases(..) => Some("site:leases"),
            Job::Audit => Some("site:audit"),
            Job::People(..) => Some("site:people"),
            Job::Designations => Some("site:designations"),
            Job::Attestations => Some("site:execution_attestations"),
            Job::Mirrors => Some("site:mirrors"),
            _ => None,
        }
    }
    /// The longest begin first, so that none of them is left over at the end. The leases are in parts that fill the gaps.
    fn weight(&self) -> u32 {
        match self {
            Job::Links => 12, Job::Count(..) | Job::Counted => 11, Job::FollowUps => 10, Job::Questions | Job::Designations => 9, Job::Research | Job::Guardrails => 8, Job::People(..) => 7, Job::Tasks => 6, Job::Ledger(..) => 5, Job::Leases(..) => 4, _ => 0,
        }
    }
    /// Jobs that have to be done first. `FollowUps` derives from new content what the research board needs too.
    fn needs(&self, other: &Job) -> bool {
        matches!((self, other), (Job::Count(..), Job::Links) | (Job::Counted, Job::Count(..)) | (Job::Research, Job::FollowUps)
            | (Job::Tasks | Job::Research | Job::People(..) | Job::Guardrails, Job::Counted))
    }
    fn run(&self, ctx: &Ctx, old: &Old) -> Res<Made> {
        let mut out = Rows::new(self.name(), old);
        let mut site_out = self.site_cache_name().map(|name| Rows::new(name, old));
        match self {
            Job::Links => lease_totals::read_links(ctx)?,
            Job::Count(from, to) => lease_totals::scan(ctx, *from, *to)?,
            Job::Counted => lease_totals::finish(ctx)?,
            Job::Ledger(after, until) => return write_ledger(ctx, old, *after, *until).map(Made::Ledger),
            Job::Tasks => write_task_summaries(ctx, &mut out, site_out.as_mut())?,
            Job::Leases(from, to) => write_leases(ctx, &mut out, site_out.as_mut().expect("site:leases"), &iso(ctx.now() - 7 * DAY), from, to)?,
            Job::Status => js::write(&status_object(ctx)?, out.row("")),
            Job::Audit => {
                let sw = site_out.as_mut().expect("site:audit");
                for row in audit_tail(&ctx.db, AUDIT_TAIL)? {
                    let v = row.to_json();
                    let id = v.get("at").and_then(Value::as_str).unwrap_or("").to_owned();
                    js::write(&v, out.row(&id));
                    js::write(&trim_audit_for_site(v), sw.row(&id));
                }
            }
            Job::People(from, to) => {
                preload_earned_activity(ctx)?;
                let sw = site_out.as_mut().expect("site:people");
                for p in ctx.db.all::<PersonRow>("SELECT * FROM people WHERE id >= ? AND id < ? ORDER BY id", [*from, *to])? {
                    let v = public_person(ctx, &p)?;
                    js::write(&v, out.row(&p.login));
                    js::write(&trim_person_for_site(v), sw.row(&p.login));
                }
            }
            Job::Intake => out.values(intake_items(ctx)?, "id"),
            Job::Runs => for r in ctx.db.all::<String>("SELECT data FROM orchestrator_runs ORDER BY at", [])? {
                js::write(&js::parse(&r).ok_or_else(|| Error::Internal("orchestrator_runs: data is not JSON".into()))?, out.row(""));
            },
            Job::FollowUps => out.values(follow_up_items(ctx, None, None), "id"),
            Job::Escalations => out.values(closed_escalations(ctx)?.into_iter().map(|(finding, round)| json!({ "finding": finding, "round": round })), "finding"),
            Job::Implementer => js::write(&snapshot_section(ctx)?, out.row("")),
            Job::Designations => {
                let sw = site_out.as_mut().expect("site:designations");
                for v in all_designations(ctx)? {
                    let id = v.get("object").and_then(Value::as_str).unwrap_or("").to_owned();
                    js::write(&v, out.row(&id));
                    js::write(&trim_designation_for_site(v), sw.row(&id));
                }
            }
            Job::Attestations => {
                let sw = site_out.as_mut().expect("site:execution_attestations");
                for v in all_execution_attestations(ctx)? {
                    let id = v.get("object").and_then(Value::as_str).unwrap_or("").to_owned();
                    js::write(&v, out.row(&id));
                    js::write(&trim_attestation_for_site(v), sw.row(&id));
                }
            }
            Job::Questions => out.values(question_views(ctx, None, None)?, "id"),
            Job::Research => js::write(&read_research_board(ctx, None)?, out.row("")),
            Job::Guardrails => js::write(&guardrail_stats(ctx)?, out.row("")),
            Job::Mirrors => {
                let v = mirror_snapshot_data(ctx)?;
                js::write(&v, out.row(""));
                js::write(&trim_mirrors_for_site(v), site_out.as_mut().expect("site:mirrors").row(""));
            }
            Job::ReviewRecordedAt => js::write(&review_recorded_at(ctx)?.into(), out.row("")),
        }
        Ok(Made::Rows { full: out.finish(), site: site_out.map(Rows::finish) })
    }
}

const AUDIT_TAIL: i64 = 500;

/// What one build keeps for the next.
#[derive(Default)]
pub struct Kept {
    ledger: Ledger,
    old: Old,
}

/// How long the jobs took, the longest of the same name.
pub type Times = Vec<(&'static str, Duration)>;

pub struct Built {
    pub body: Body,
    pub site: Body,
    /// People whose throughput audit entry is missing.
    pub people: Vec<i64>,
    pub times: Times,
}

/// Work that the threads share.
struct Work<'a> {
    jobs: &'a [Job],
    state: Mutex<Progress>,
    changed: Condvar,
}
#[derive(Default)]
struct Progress {
    /// Indices of jobs nobody has, the next one last.
    todo: Vec<usize>,
    reading: usize,
    made: Vec<Option<Made>>,
    zip: VecDeque<Arc<Block>>,
    failed: Option<Error>,
    people: Vec<i64>,
    times: Times,
}

impl Work<'_> {
    /// Reads until no job is left or one has failed.
    fn read(&self, ctx: &Ctx, old: &Old) {
        loop {
            let i = {
                let mut s = self.state.lock();
                if s.failed.is_some() || s.todo.is_empty() {
                    break;
                }
                let ready = |i: &usize| self.jobs.iter().zip(&s.made).all(|(j, made)| made.is_some() || !self.jobs[*i].needs(j));
                match s.todo.iter().rposition(ready) {
                    Some(at) => s.todo.remove(at),
                    None => {
                        match s.zip.pop_front() {
                            Some(block) => parking_lot::MutexGuard::unlocked(&mut s, || { block.zip(); }),
                            None => self.changed.wait(&mut s),
                        }
                        continue;
                    }
                }
            };
            let t = Instant::now();
            let out = self.jobs[i].run(ctx, old);
            let mut s = self.state.lock();
            s.times.push((self.jobs[i].name(), t.elapsed()));
            match out {
                Ok(made) => {
                    match &made {
                        Made::Rows { full, site } => {
                            s.zip.extend(full.iter().filter(|b| b.zipped.get().is_none()).cloned());
                            if let Some(site) = site {
                                s.zip.extend(site.iter().filter(|b| b.zipped.get().is_none()).cloned());
                            }
                        }
                        Made::Ledger(e) => {
                            s.zip.extend(e.blocks.iter().filter(|b| b.zipped.get().is_none()).cloned());
                        }
                    }
                    s.made[i] = Some(made);
                }
                Err(e) => s.failed = Some(e),
            }
            drop(s);
            self.changed.notify_all();
        }
        let mut s = self.state.lock();
        for p in ctx.deferred_throughput() {
            if !s.people.contains(&p) { s.people.push(p) }
        }
    }
    /// Compresses until all have read and nothing is left.
    fn zip(&self) {
        let mut s = self.state.lock();
        loop {
            if s.failed.is_some() {
                return;
            }
            match s.zip.pop_front() {
                Some(block) => parking_lot::MutexGuard::unlocked(&mut s, || { block.zip(); }),
                None if s.reading == 0 => return,
                None => self.changed.wait(&mut s),
            }
        }
    }
    /// Whoever calls this has no job and no connection any more. True for the last one.
    fn done_reading(&self) -> bool {
        let mut s = self.state.lock();
        s.reading -= 1;
        self.changed.notify_all();
        s.reading == 0
    }
}

/// A thread that panics must not leave the others waiting.
struct Reading<'a>(&'a Work<'a>, bool);
impl Drop for Reading<'_> {
    fn drop(&mut self) {
        if !self.1 {
            let mut s = self.0.state.lock();
            s.failed.get_or_insert_with(|| Error::Internal("snapshot: a thread panicked".into()));
            s.reading -= 1;
            self.0.changed.notify_all();
        }
    }
}

/// Builds the snapshot of `now`. `open`: the connection of the build; it must give a fresh one each time. `compress` is called once when
/// everything is read and no connection is in use any more.
pub fn build(app: &Arc<App>, open: &dyn Fn() -> Db, beside: &Beside, kept: &mut Kept, now: Ms, compress: &(dyn Fn() + Sync)) -> Res<Built> {
    let own = |db: Db| app.ctx(db).deferring_throughput_audit(now);
    let together = beside.begin(|| own(open()));
    let (ctx, helpers) = match together { Some(ctx) => (ctx, &beside.0[..]), None => (own(open()), &[][..]) };
    /// Ends the transactions of the others, also after an error here.
    struct End<'a>(&'a Beside);
    impl Drop for End<'_> {
        fn drop(&mut self) {
            self.0.end();
        }
    }
    let end = End(beside);
    // The server's readers begin with one state for all reads. The replay gives an ordinary connection.
    let alone = !ctx.db.is_reader();
    if alone {
        ctx.db.batch("BEGIN")?;
    }
    let shared = Together::default();
    ctx.memo.set(shared.clone());
    if !kept.ledger.fits(&ctx)? {
        kept.ledger = Ledger::default();
    }
    let threads = helpers.len() + 1;
    let jobs = jobs(&ctx, &kept.ledger, threads)?;
    let mut todo: Vec<usize> = (0..jobs.len()).rev().collect();
    if threads > 1 {
        todo.sort_by_key(|i| jobs[*i].weight());
    }
    let final_review = require_final_auto_review(&ctx);
    let work = Work { jobs: &jobs, changed: Condvar::new(), state: Mutex::new(Progress { todo, reading: threads, made: jobs.iter().map(|_| None).collect(), ..Default::default() }) };
    let (seed, old, content_repo) = (ctx.seed(), &kept.old, ctx.repo.clone());
    let finish = |ctx: Ctx, mut reading: Reading| {
        drop(ctx);
        reading.1 = true;
        if work.done_reading() && work.state.lock().failed.is_none() {
            compress();
        }
        work.zip();
    };
    let spawned = std::thread::scope(|s| -> Res {
        for (n, c) in helpers.iter().enumerate() {
            let (work, seed, shared, finish) = (&work, &seed, &shared, &finish);
            let started = std::thread::Builder::new().name(format!("snapshot-{n}")).stack_size(16 << 20).spawn_scoped(s, move || {
                let reading = Reading(work, false);
                let ctx = helper(app, seed, c, shared, now);
                work.read(&ctx, old);
                finish(ctx, reading);
            });
            if started.is_err() {
                drop(Reading(work, false));
            }
        }
        let reading = Reading(&work, false);
        work.read(&ctx, old);
        if alone {
            ctx.db.batch("COMMIT")?;
        }
        finish(ctx, reading);
        Ok(())
    });
    drop(end);
    spawned?;
    let s = work.state.into_inner();
    if let Some(e) = s.failed {
        return Err(e);
    }
    let made = s.made.into_iter().map(|m| m.ok_or_else(|| Error::Internal("snapshot: a job is missing".into()))).collect::<Res<Vec<_>>>()?;
    let (body, site) = assemble(&jobs, made, kept, now, final_review);
    if kept.ledger.legacy {
        kept.ledger.repo = content_repo.as_ref().map(Arc::downgrade);
    }
    Ok(Built { body, site, people: s.people, times: s.times })
}

fn helper(app: &Arc<App>, seed: &Seed, c: &Shared, shared: &Together, now: Ms) -> Ctx {
    let ctx = app.ctx_beside(seed, Db::hold_reader(c)).deferring_throughput_audit(now);
    ctx.memo.set(shared.clone());
    ctx
}

fn jobs(ctx: &Ctx, ledger: &Ledger, threads: usize) -> Res<Vec<Job>> {
    let (first, end) = lease_totals::bounds(ctx)?;
    let mut jobs = vec![Job::Links];
    jobs.extend((0..threads as i64).map(|i| { let at = |i| first + (end - first) * i / threads as i64; Job::Count(at(i), at(i + 1)) }));
    jobs.extend([Job::Counted, Job::Status, Job::Tasks]);
    // Leases in parts of about the same number.
    let (parts, n) = (if threads > 1 { threads.min(3) as i64 } else { 1 }, ctx.db.count("SELECT COUNT(*) FROM leases", [])?);
    let mut from = String::new();
    for i in 1..parts {
        let Some(to) = ctx.db.get::<String>("SELECT id FROM leases ORDER BY id LIMIT 1 OFFSET ?", [n * i / parts])? else { continue };
        jobs.push(Job::Leases(std::mem::replace(&mut from, to.clone()), to));
    }
    // After every ID, which is ASCII.
    jobs.push(Job::Leases(from, "\u{10ffff}".into()));
    jobs.push(Job::Audit);
    let last = ctx.db.count("SELECT MAX(seq) FROM ledger", [])?;
    let (mut after, parts) = (ledger.last, if last - ledger.last > 20_000 { threads as i64 * 2 } else { 1 });
    for i in 1..parts {
        let until = ledger.last + (last - ledger.last) * i / parts;
        jobs.push(Job::Ledger(after, until));
        after = until;
    }
    jobs.push(Job::Ledger(after, i64::MAX));
    let (mut from, n) = (i64::MIN, ctx.db.count("SELECT COUNT(*) FROM people", [])?);
    for i in 1..if n > 200 { threads as i64 } else { 1 } {
        let Some(to) = ctx.db.get::<i64>("SELECT id FROM people ORDER BY id LIMIT 1 OFFSET ?", [n * i / threads as i64])? else { continue };
        jobs.push(Job::People(std::mem::replace(&mut from, to), to));
    }
    jobs.push(Job::People(from, i64::MAX));
    jobs.extend([
        Job::Intake, Job::Runs, Job::FollowUps, Job::Escalations, Job::Implementer, Job::Designations, Job::Attestations, Job::Questions, Job::Research, Job::Guardrails, Job::Mirrors, Job::ReviewRecordedAt,
    ]);
    Ok(jobs)
}

fn assemble(jobs: &[Job], made: Vec<Made>, kept: &mut Kept, now: Ms, final_review: bool) -> (Body, Body) {
    let mut sections: Vec<(&'static str, Vec<Arc<Block>>)> = vec![];
    let mut site_sections: Vec<(&'static str, Option<&'static str>, Vec<Arc<Block>>)> = vec![];
    let (mut entries, mut max, mut whole) = (kept.ledger.count, (kept.ledger.count > 0).then_some(kept.ledger.last), true);
    for (job, made) in jobs.iter().zip(made) {
        if matches!(job, Job::Links | Job::Count(..) | Job::Counted) { continue }
        let name = job.name();
        if sections.last().is_none_or(|s| s.0 != name) {
            sections.push((name, if name == "ledger" { kept.ledger.blocks.clone() } else { vec![] }));
        }
        let include_in_site = !matches!(job, Job::FollowUps);
        let site_cache = job.site_cache_name();
        if include_in_site && site_sections.last().is_none_or(|s| s.0 != name) {
            site_sections.push((name, site_cache, if name == "ledger" { kept.ledger.blocks.clone() } else { vec![] }));
        }
        let (full_blocks, site_blocks) = match made {
            Made::Rows { full, site } => (full, site),
            Made::Ledger(e) => {
                (entries, max) = (entries + e.all, e.max.or(max));
                let l = &mut kept.ledger;
                l.legacy |= e.legacy;
                if whole && e.finished > 0 {
                    l.blocks.extend_from_slice(&e.blocks[..e.finished]);
                    (l.count, l.last, l.at) = (l.count + e.count, e.last, e.at);
                }
                // What follows an unfinished block is not kept either.
                whole &= e.finished == e.blocks.len();
                (e.blocks, None)
            }
        };
        if include_in_site {
            let blocks_for_site = site_blocks.unwrap_or_else(|| full_blocks.clone());
            site_sections.last_mut().expect("just added").2.extend(blocks_for_site);
        }
        sections.last_mut().expect("just added").1.extend(full_blocks);
    }
    let header = format!(
        "{{\"schema\":\"shrincs-api-snapshot/1\",\"generated_at\":\"{}\",\"ledger_entry_count\":{entries},\"ledger_max_seq\":{}",
        iso(now),
        max.map_or("null".to_owned(), |n| n.to_string()),
    );
    kept.old.0.clear();
    let full_body = build_body(header.clone(), sections.into_iter().map(|(n, b)| (n, Some(n), b)), &mut kept.old, kept.ledger.blocks.len(), final_review);
    let site_body = build_body(header, site_sections.into_iter(), &mut kept.old, kept.ledger.blocks.len(), final_review);
    (full_body, site_body)
}

fn build_body(
    mut glue: String,
    sections: impl Iterator<Item = (&'static str, Option<&'static str>, Vec<Arc<Block>>)>,
    old: &mut Old,
    kept_ledger_blocks: usize,
    final_review: bool,
) -> Body {
    let mut pieces = vec![];
    for (name, cache_key, blocks) in sections {
        let list = !matches!(name, "status" | "implementer" | "research" | "guardrails" | "mirrors" | "review_recorded_at");
        let _ = write!(glue, ",\"{name}\":{}", if list { "[" } else { "" });
        for (i, b) in blocks.into_iter().enumerate() {
            if i > 0 { glue.push(',') }
            if !glue.is_empty() { pieces.push(Piece::Glue(std::mem::take(&mut glue).into())) }
            if let Some(key) = cache_key
                && (name != "ledger" || i >= kept_ledger_blocks)
            {
                old.0.insert((key, b.raw[..b.raw.len().min(FIRST)].into()), b.clone());
            }
            pieces.push(Piece::Block(b));
        }
        if list { glue.push(']') }
        if name == "escalations_closed" { let _ = write!(glue, ",\"require_final_auto_review\":{final_review}"); }
    }
    glue.push('}');
    pieces.push(Piece::Glue(glue.into()));
    Body::new(pieces)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// Deterministic xorshift64 byte generator for reproducible compression-ratio sweeps.
    fn pseudo_json(seed: u64, len: usize, alphabet: &[u8]) -> Vec<u8> {
        let mut x = seed;
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            out.push(alphabet[(x as usize) % alphabet.len()]);
        }
        out
    }

    fn gunzip_all(gz: &[u8]) -> Vec<u8> {
        let mut dec = flate2::read::GzDecoder::new(gz);
        let mut out = Vec::new();
        dec.read_to_end(&mut out).expect("valid gzip stream");
        out
    }

    #[test]
    fn sync_block_completes_across_output_growth_boundaries() {
        // Sweep sizes and entropies (compressible, medium-entropy JSON-like, incompressible)
        // including blocks that overflow the initial `raw.len() / 6 + 1024` buffer right at EOF,
        // where miniz_oxide previously returned Status::Ok after only draining flush_remaining.
        let hex = b"0123456789abcdef";
        let ascii: Vec<u8> = (32u8..=126).collect();
        let full: Vec<u8> = (0u8..=255).collect();
        let cases: Vec<Vec<u8>> = vec![
            vec![],
            b"{}".to_vec(),
            pseudo_json(1, 360_733, &ascii),
            pseudo_json(2, 200_000, hex),
            pseudo_json(3, 350_000, &ascii),
            pseudo_json(4, 512 << 10, hex),
            pseudo_json(5, 256 << 10, &full),
            pseudo_json(6, 70_000, &full),
            vec![b'a'; 300_000],
        ];
        // Also sweep fine-grained lengths around the ~122 KiB / ~244 KiB growth thresholds.
        let mut sweep = cases;
        for extra in (0..4096).step_by(137) {
            sweep.push(pseudo_json(100 + extra as u64, 358_000 + extra, hex));
        }

        let mut pieces = vec![Piece::Glue("{\"blocks\":[".into())];
        for (i, raw) in sweep.into_iter().enumerate() {
            let mut crc = Crc::new();
            crc.update(&raw);
            let deflated = compress_sync_block(&raw);
            assert!(
                verify_sync_block(&deflated, raw.len(), crc.sum()),
                "compress_sync_block failed verification for case {i} (raw len {})",
                raw.len()
            );
            assert!(
                deflated.ends_with(&[0x00, 0x00, 0xff, 0xff]),
                "case {i} missing sync-flush marker"
            );
            if i > 0 {
                pieces.push(Piece::Glue(",".into()));
            }
            pieces.push(Piece::Block(Arc::new(Block { raw: raw.into_boxed_slice(), zipped: OnceLock::new() })));
        }
        pieces.push(Piece::Glue("]}".into()));

        let body = Body::new(pieces);
        assert_eq!(gunzip_all(&body.gzip), &*body.raw());
    }

    #[test]
    fn verify_sync_block_rejects_missing_sync_flush_and_stored_fallback_round_trips() {
        let raw = pseudo_json(42, 150_000, b"0123456789abcdef");
        let mut crc = Crc::new();
        crc.update(&raw);
        let deflated = compress_sync_block(&raw);
        assert!(verify_sync_block(&deflated, raw.len(), crc.sum()));
        // Dropping the sync-flush tail (as the old early-break bug did) must be rejected.
        assert!(!verify_sync_block(&deflated[..deflated.len() - 4], raw.len(), crc.sum()));
        assert!(!verify_sync_block(&deflated[..deflated.len() - 33], raw.len(), crc.sum()));
        // Multi-chunk stored fallback (> 65535 bytes) must also verify and round-trip.
        let stored = store_deflate_blocks(&raw);
        assert!(verify_sync_block(&stored, raw.len(), crc.sum()));
    }
}
