//! Cache in front of the snapshot build: one build at a time, and no request waits for a rebuild while a recent enough body
//! exists.
//!
//! A thread builds over the readers. What the build finds missing in the audit log is written afterwards, over the writer.
use crate::{app::{if_none_match as if_none_match_header, share_large_body}, context::{App, Ctx}, db::{Db, Shared}, http_boundary::{Reply, log_failure}, js::{self, Ms}, latch::Latch, people::record_throughput_changes, snapshot_build::{self, Beside, Body, Built, Kept}, util::{Error, Res}};
use flate2::{Compression, write::GzEncoder};
use parking_lot::{Condvar, Mutex};
use std::{io::Write, sync::{Arc, OnceLock}, time::Duration};

/// A body is refreshed once it is this old.
const TTL: Ms = 180_000;
/// A body older than this is not served while a build can still replace it. The site build accepts up to 5 minutes.
const MAX_STALE: Ms = 225_000;
const RETRY: Ms = 5_000;
/// The edge/browser TTL never drops below this, also while a stale body is served during a rebuild.
const MIN_CACHE_SECONDS: i64 = 30;
/// Cap advertised edge/browser max-age to 60 s even when origin TTL is longer.
const MAX_CACHE_SECONDS: i64 = 60;
/// While a stale body is being replaced, clients may keep using it for this long without blocking.
const STALE_WHILE_REVALIDATE_SECONDS: i64 = 60;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum View {
    Full,
    Site,
}

pub struct BuiltSnapshot {
    body: Body,
    site: Body,
    built_at: Ms,
}

#[derive(Default)]
struct State {
    good: Option<Arc<BuiltSnapshot>>,
    /// Set while a build runs; opened at its end.
    building: Option<Arc<Latch>>,
    retry_at: Ms,
    /// The server closes the database: no build begins, and one that runs writes nothing.
    stopping: bool,
    /// A build has the writer, or waits for it.
    writing: bool,
}

type Open = Box<dyn Fn() -> Db + Send + Sync>;

/// How long the shutdown waits for a build that has the writer.
const LAST_WRITE: Duration = Duration::from_secs(5);

/// What a build is about to do. Tests hold it up there.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Stage {
    Read,
    Compress,
}

pub enum Look {
    Body(Arc<BuiltSnapshot>),
    /// The build that runs, and the body there is meanwhile: too old, but better than none.
    Building(Arc<Latch>, Option<Arc<BuiltSnapshot>>),
    /// There is nothing to serve and building it failed.
    Failed,
}

/// The read-only connections of the builds.
struct Connections {
    reader: Open,
    beside: Beside,
}

pub struct SnapshotService {
    state: Mutex<State>,
    written: Condvar,
    pub stage: OnceLock<Box<dyn Fn(Stage) + Send + Sync>>,
    /// None once the server closes the database.
    connections: Mutex<Option<Arc<Connections>>>,
    pub writer: Open,
    kept: Mutex<Kept>,
}

impl SnapshotService {
    /// `beside`: more read-only connections, for a build with several threads.
    pub fn new(reader: Open, writer: Open, beside: Vec<Shared>) -> SnapshotService {
        SnapshotService { state: Mutex::default(), written: Condvar::new(), stage: OnceLock::new(), connections: Mutex::new(Some(Arc::new(Connections { reader, beside: Beside(beside) }))), writer, kept: Mutex::default() }
    }

    /// The current body, or what to wait for. Never waits itself. `waited`: the caller has waited for a build.
    pub fn look(app: &Arc<App>, waited: bool) -> Look {
        let Some(service) = app.snapshots.get() else { return Look::Failed };
        let now = app.host.now();
        let mut s = service.state.lock();
        if let Some(good) = s.good.clone() {
            let age = now - good.built_at;
            if age < TTL || (now < s.retry_at && s.building.is_none()) {
                return Look::Body(good);
            }
            service.refresh(app, &mut s, now);
            if age < MAX_STALE || waited {
                return Look::Body(good);
            }
        } else if !waited || s.building.is_some() {
            service.refresh(app, &mut s, now);
        }
        match (&s.building, &s.good) {
            (Some(latch), good) => Look::Building(latch.clone(), good.clone()),
            (None, Some(good)) => Look::Body(good.clone()),
            (None, None) => Look::Failed,
        }
    }

    /// Starts a build when there is none, for whoever asks next.
    pub fn begin(app: &Arc<App>) {
        Self::look(app, false);
    }
    /// For tests: as before the first build.
    pub fn forget(&self) {
        let old = self.state.lock().good.take();
        drop(old);
    }

    /// Before the writer closes. A build that only reads or compresses goes on and is thrown away; what it found missing in the audit
    /// log, the next build finds again.
    pub fn stop(&self) {
        {
            let mut s = self.state.lock();
            s.stopping = true;
            let _ = self.written.wait_while_for(&mut s, |s| s.writing, LAST_WRITE);
        }
        // The writer can only empty the write-ahead log when it is the last to close. A build that still runs closes them at its end.
        let old = self.connections.lock().take();
        drop(old);
    }

    pub fn is_building(&self) -> bool {
        self.state.lock().building.is_some()
    }

    fn at(&self, stage: Stage) {
        if let Some(f) = self.stage.get() {
            f(stage);
        }
    }

    /// Runs `write` unless the server closes the database.
    pub fn while_open(&self, write: impl FnOnce()) {
        struct Writing<'a>(&'a SnapshotService);
        impl Drop for Writing<'_> {
            fn drop(&mut self) {
                self.0.state.lock().writing = false;
                self.0.written.notify_all();
            }
        }
        {
            let mut s = self.state.lock();
            if s.stopping {
                return;
            }
            s.writing = true;
        }
        let _writing = Writing(self);
        write();
    }

    fn refresh(&self, app: &Arc<App>, s: &mut State, now: Ms) {
        if s.building.is_some() || s.stopping {
            return;
        }
        let latch = Arc::new(Latch::default());
        s.building = Some(latch.clone());
        let app = app.clone();
        // Nested JSON needs more stack than the default.
        let started = std::thread::Builder::new().name("snapshot".into()).stack_size(16 << 20).spawn(move || {
            let Some(service) = app.snapshots.get() else { return };
            // The stale body is served meanwhile. A server that stops builds nothing more.
            let turn = app.heavy_turn_blocking("snapshot", || service.state.lock().stopping);
            let out = turn.as_ref().map(|_| std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(&app, service, now))));
            // Before the latch opens: a request that finds the build failed can take the turn for its own (`http_public`).
            drop(turn);
            let old = {
                let mut s = service.state.lock();
                let old = match out {
                    None => None,
                    Some(Ok(Ok(body))) => s.good.replace(Arc::new(body)),
                    Some(failed) => {
                        s.retry_at = app.host.now() + RETRY;
                        eprintln!("ALERT api-worker-failed {{\"stage\":\"read-snapshot\"}} {}", failed.err().map_or("build failed", |_| "panic"));
                        None
                    }
                };
                s.building = None;
                latch.open();
                old
            };
            drop(old);
        });
        if started.is_err() {
            (s.building, s.retry_at) = (None, now + RETRY);
        }
    }
}

fn build(app: &Arc<App>, service: &SnapshotService, now: Ms) -> Res<BuiltSnapshot> {
    service.at(Stage::Read);
    let Some(connections) = service.connections.lock().clone() else { return Err(Error::Internal("the database is closed".into())) };
    let mut kept = service.kept.lock();
    let built = snapshot_build::build(app, &connections.reader, &connections.beside, &mut kept, now, &|| service.at(Stage::Compress));
    if built.is_err() {
        *kept = Kept::default();
    }
    drop((kept, connections));
    let Built { body, site, people, .. } = built?;
    if !people.is_empty() {
        // The next read that sees the change reports it again.
        service.while_open(|| if let Err(e) = record_throughput_changes(&app.ctx((service.writer)()), &people) {
            if let Error::Internal(text) = &e { log_failure("snapshot", text) }
        });
    }
    Ok(BuiltSnapshot { body, site, built_at: now })
}

/// Cache-Control for the snapshot at `now`. A fresh body advertises its remaining TTL (60 s at build time, never
/// below 30 s). A body older than `TTL` is served stale while a rebuild runs, so it gets the 30 s floor plus
/// `stale-while-revalidate` for browser caches; CloudFront pins its edge TTL with its cache policy.
fn cache_control(s: &BuiltSnapshot, now: Ms) -> String {
    let age = now - s.built_at;
    let max_age = (TTL - age).div_euclid(1000).clamp(MIN_CACHE_SECONDS, MAX_CACHE_SECONDS);
    if age >= TTL {
        format!("public, max-age={max_age}, stale-while-revalidate={STALE_WHILE_REVALIDATE_SECONDS}")
    } else {
        format!("public, max-age={max_age}")
    }
}

/// `snapshotResponse`
pub fn reply(s: &BuiltSnapshot, view: View, accept_encoding: Option<&str>, if_none_match: Option<&str>, now: Ms) -> Reply {
    let gzip = accepts_gzip(accept_encoding.unwrap_or(""));
    let control = cache_control(s, now);
    let body = match view { View::Full => &s.body, View::Site => &s.site };
    let etag = body.etag();
    if if_none_match_header(if_none_match, etag) {
        return Reply::new(304, "application/json", "")
            .header("cache-control", control.as_str()).header("vary", "Accept-Encoding").header("etag", etag);
    }
    let r = Reply { body: if gzip { body.gzip.clone() } else { body.raw() }, ..Reply::new(200, "application/json", "") }
        .header("cache-control", control.as_str()).header("vary", "Accept-Encoding").header("etag", etag);
    share_large_body(if gzip { r.header("content-encoding", "gzip") } else { r })
}

/// As `gzipSync(raw, { level: 4 })`.
pub fn gzip(raw: &[u8]) -> Res<Arc<[u8]>> {
    let mut gz = GzEncoder::new(Vec::with_capacity(raw.len() / 6), Compression::new(4));
    gz.write_all(raw).and_then(|()| gz.finish()).map(Arc::from).map_err(|e| Error::Internal(format!("gzip: {e}")))
}

/// Whether an Accept-Encoding header allows gzip.
pub fn accepts_gzip(header: &str) -> bool {
    let mut any = false;
    for part in header.split(',') {
        let part = part.to_lowercase();
        let mut words = part.split(';').map(js::trim);
        let coding = words.next().unwrap_or("");
        let q = words.find_map(|p| p.strip_prefix("q=").filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit() || b == b'.')));
        let ok = q.is_none_or(|q| js::to_number(q) > 0.0);
        match coding { "gzip" => return ok, "*" => any = ok, _ => {} }
    }
    any
}

/// A context over the writer, to build without the service after it failed.
pub fn writer_ctx(ctx: &Ctx) -> Option<Ctx> {
    Some(ctx.app.ctx((ctx.app.snapshots.get()?.writer)()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{app::Stopped, checker::loader, context::{CallError, Content, DiskLoader, Host, Outbound}, db::{open_db, open_reader}, http_boundary::RawRequest};
    use serde_json::Value;
    use std::sync::atomic::{AtomicI64, Ordering::SeqCst};

    /// A build that does not end in time: the last good body if there is one, else 503 with the time to ask again.
    #[test]
    fn waited_out() {
        static NOW: AtomicI64 = AtomicI64::new(1_797_300_000_000);
        struct Nothing;
        impl Host for Nothing {
            fn now(&self) -> i64 { NOW.load(SeqCst) }
            fn random(&self) -> f64 { 0.0 }
            fn random_bytes(&self, n: usize) -> Vec<u8> { vec![0; n] }
        }
        impl Outbound for Nothing {
            fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> { unreachable!() }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let content = Content { policy: loader::load_policy(root).unwrap().into(), governance: loader::load_governance(root).unwrap().into(), repo: None, repo_root: "".into() };
        let app = Arc::new(App::new(Box::new(Nothing), Box::new(Nothing), Box::new(DiskLoader), Default::default(), Default::default(), Default::default(), content));
        let file = std::env::temp_dir().join(format!("shrincs-waited-{}", std::process::id()));
        let _writer = open_db(Some(&file)).unwrap();
        let (own, reader) = (open_reader(&file).unwrap(), open_reader(&file).unwrap());
        let service = SnapshotService::new(Box::new(move || Db::hold_reader(&own)), Box::new(|| unreachable!()), vec![]);
        assert!(app.snapshots.set(service).is_ok());
        let service = app.snapshots.get().unwrap();
        let running = Arc::new(Latch::default());
        service.state.lock().building = Some(running.clone());
        let ask = |n: u8| {
            let raw = RawRequest { method: "GET".into(), path: "/api/v1/snapshot".into(), query: String::new(), headers: vec![("x-forwarded-for".into(), format!("10.0.0.{n}"))], body: vec![] };
            let Ok(call) = app.begin(app.route("GET", "/api/v1/snapshot"), raw) else { panic!("a route") };
            app.read(call, false, Db::hold_reader(&reader))
        };
        let Err(Stopped::Wait(again, latch)) = ask(1) else { panic!("it has to wait") };
        assert!(Arc::ptr_eq(&latch, &running) && !reader.is_locked());
        let Ok(r) = app.read(again, true, Db::hold_reader(&reader)) else { panic!("an answer") };
        assert_eq!((r.status, r.headers.iter().find(|h| h.0 == "retry-after").map(|h| h.1.as_str())), (503, Some("5")));
        service.state.lock().good = Some(Arc::new(BuiltSnapshot { body: Body::of("old"), site: Body::of("old-site"), built_at: NOW.load(SeqCst) - MAX_STALE }));
        let Err(Stopped::Wait(again, _)) = ask(2) else { panic!("too old to be served at once") };
        let Ok(r) = app.read(again, true, Db::hold_reader(&reader)) else { panic!("an answer") };
        assert_eq!((r.status, &*r.body), (200, &b"old"[..]));
        for end in ["", "-wal", "-shm"] { let _ = std::fs::remove_file(format!("{}{end}", file.display())); }
    }

    #[test]
    fn cache_control_keeps_fresh_ttl_and_bounds_stale_serving() {
        let at = 1_797_300_000_000;
        let fresh = BuiltSnapshot { body: Body::of("old"), site: Body::of("old-site"), built_at: at };
        let cc = |now| reply(&fresh, View::Full, Some("gzip"), None, now).headers.iter().find(|h| h.0 == "cache-control").map(|h| h.1.clone()).unwrap();
        assert_eq!(cc(at), "public, max-age=60");
        assert_eq!(cc(at + 120_000), "public, max-age=60");
        assert_eq!(cc(at + 150_000), "public, max-age=30");
        assert_eq!(cc(at + 179_999), "public, max-age=30");
        assert_eq!(cc(at + 180_000), "public, max-age=30, stale-while-revalidate=60");
        let etag = fresh.body.etag().to_owned();
        let not_modified = reply(&fresh, View::Full, Some("gzip"), Some(&etag), at + 190_000);
        assert_eq!(not_modified.status, 304);
        assert!(not_modified.headers.iter().any(|h| h.0 == "cache-control" && h.1 == "public, max-age=30, stale-while-revalidate=60"));
        let site_reply = reply(&fresh, View::Site, None, None, at);
        assert_eq!((site_reply.status, &*site_reply.body), (200, &b"old-site"[..]));
        assert_ne!(fresh.site.etag(), fresh.body.etag());
        assert_eq!(reply(&fresh, View::Site, None, Some(fresh.site.etag()), at).status, 304);
    }

    #[test]
    fn encodings() {
        for (h, want) in [("", false), ("br, gzip", true), ("GZIP;q=0", false), ("gzip;q=0.1", true), ("*", true), ("*;q=0, gzip", true), ("*, gzip;q=0.0", false), ("gzip; x=1; q=0", false), ("gzip;q=.", false), ("br", false)] {
            assert_eq!(accepts_gzip(h), want, "{h}");
        }
    }
}
