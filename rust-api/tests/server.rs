//! The whole server over HTTP, with fake GitHub and Lambda on 127.0.0.1: startup, shutdown, and what the traces cannot show,
//! because they hold one request at a time.
mod common;
use common::{Answer, Fake, Temp, content_tree, ok, status, tarball, wait};
use reqwest::{Method, Response};
use serde_json::{Value, json};
use shrincs_api::{
    api_config::{Env, load_api_config}, checker::loader, db::{Db, open_db}, http_client::Stop, latch::MakingHook, snapshot_service::{SnapshotService, Stage}, server::{Parts, Server, serve}, util::hmac_hex,
};
use std::{
    collections::HashSet, net::SocketAddr, path::Path, sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering}}, time::{Duration, Instant},
};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpStream, task::JoinHandle};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccccccccccc";

// ---- the outside ----------------------------------------------------------------------------------------------------------------------

/// GitHub and Lambda in one. Each device code signs in a person of its own, old enough for a first lease.
#[derive(Default)]
struct World {
    starts: AtomicUsize,
    exchanges: AtomicUsize,
    /// The head of main and what its content has besides the fixture.
    main: Mutex<Option<(String, Vec<u8>)>>,
    /// Polls and issue requests hang.
    silent: AtomicBool,
    /// GraphQL viewer endpoint returns 503.
    fail_graphql: AtomicBool,
}
impl World {
    fn publish(&self, sha: &str, task: &str) {
        *self.main.lock().unwrap() = Some((sha.into(), tarball(Some(task), sha)));
    }
}
async fn outside(w: Arc<World>) -> Fake {
    Fake::new(move |r| {
        let repo = r.path.strip_prefix("/repos/shrincsnet/shrincs.review/");
        let main = w.main.lock().unwrap().clone();
        match (r.path.as_str(), repo) {
            ("/login/device/code", _) => ok(json!({ "device_code": format!("dc-{}", w.starts.fetch_add(1, Ordering::SeqCst) + 1), "user_code": "ABCD-1234", "verification_uri": "https://github.com/login/device", "interval": 5, "expires_in": 900 })),
            ("/login/oauth/access_token", _) if w.silent.load(Ordering::SeqCst) => Answer::Hang,
            ("/login/oauth/access_token", _) => {
                w.exchanges.fetch_add(1, Ordering::SeqCst);
                ok(json!({ "access_token": format!("gh-{}", r.json()["device_code"].as_str().unwrap()) }))
            }
            ("/graphql", _) if w.fail_graphql.load(Ordering::SeqCst) => status(503),
            ("/graphql", _) => {
                let n: i64 = r.header("authorization").unwrap().rsplit('-').next().unwrap().parse().unwrap();
                let day = |d: &str| json!({ "contributionDays": [{ "date": d, "contributionCount": 4 }] });
                ok(json!({ "data": { "u": { "databaseId": 1000 + n, "login": format!("user-{n}"), "createdAt": "2015-01-01T00:00:00Z", "contributionsCollection": { "contributionCalendar": { "weeks": [day("2026-06-01"), day("2026-08-01"), day("2026-10-01")] } } } } }))
            }
            (p, _) if p.starts_with("/2015-03-31/functions/broker/") => {
                let action = r.json()["action"].as_str().unwrap_or("token").to_owned();
                match action.as_str() {
                    "capabilities" => ok(json!({ "issues_write": true })),
                    "search-open-issues" => if w.silent.load(Ordering::SeqCst) { Answer::Hang } else { ok(json!({ "issues": [] })) },
                    "create-issue" => if w.silent.load(Ordering::SeqCst) { Answer::Hang } else { ok(json!({ "number": 1, "html_url": "https://github.com/shrincsnet/shrincs.review/issues/1" })) },
                    "comment-issue" => if w.silent.load(Ordering::SeqCst) { Answer::Hang } else { ok(json!({ "html_url": "https://github.com/shrincsnet/shrincs.review/issues/1#issuecomment-1" })) },
                    _ => ok(json!({ "token": "ghs", "expires_at": "2099-01-01T00:00:00Z", "permissions": { "issues": "write" } })),
                }
            }
            (p, _) if p.starts_with("/2015-03-31/functions/reviewer/") => status(202),
            (_, Some("commits/main")) => ok(json!({ "sha": main.map_or(A.to_owned(), |m| m.0), "commit": { "committer": { "date": "2026-12-14T00:00:00Z" } } })),
            (_, Some(p)) if p.starts_with("commits/") => ok(json!({ "sha": &p[8..] })),
            (_, Some(p)) if p.starts_with("compare/") => ok(json!({ "status": "diverged" })),
            (_, Some(p)) if p.starts_with("tarball/") => main.map_or(status(404), |(_, t)| Answer::Http(200, vec![], t)),
            (_, Some(p)) if p.starts_with("issues") => if w.silent.load(Ordering::SeqCst) { Answer::Hang } else { ok(json!([])) },
            _ => status(404),
        }
    }).await
}

// ---- the server -----------------------------------------------------------------------------------------------------------------------

struct Api {
    tmp: Temp,
    world: Arc<World>,
    outside: Fake,
    addr: SocketAddr,
    server: std::sync::Weak<Server>,
    signal: Stop,
    end: Option<JoinHandle<Result<bool, String>>>,
    lines: Arc<Mutex<Vec<String>>>,
    http: reqwest::Client,
}

fn environment(tmp: &Temp) -> Env {
    [("CONTENT_ROOT", tmp.join("rel/content").to_str().unwrap()), ("DB_PATH", tmp.join("api.sqlite").to_str().unwrap()), ("API_PORT", "0"), ("INTERNAL_HMAC_KEY", "hmac"), ("ADDRESS_HASH_KEY", "addr"),
        ("BOT_REQUEST_KEY", "bot")].iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}
/// Every client on.
fn wired(env: &mut Env, base: &str, state: &Path) {
    for (k, v) in [("GITHUB_WEB_BASE", base), ("GITHUB_API_BASE", base), ("LAMBDA_BASE", base), ("GITHUB_CLIENT_ID", "id"), ("GITHUB_CLIENT_SECRET", "secret"), ("AWS_REGION", "us-east-1"),
        ("AWS_ACCESS_KEY_ID", "AKIDTEST"), ("AWS_SECRET_ACCESS_KEY", "dummy"), ("BROKER_REPORTER_FUNCTION_NAME", "broker"), ("AUTO_REVIEW_FUNCTION_NAME", "reviewer"),
        ("CONTENT_SYNC_MIN_GAP_SECONDS", "0"), ("CONTENT_STATE_DIR", state.to_str().unwrap())] {
        env.insert(k.into(), v.into());
    }
}

struct Start {
    tmp: Temp,
    world: Arc<World>,
    parts: Parts,
    env: Env,
}
impl Start {
    /// `tasks`: how many more tasks to claim.
    fn new(tasks: usize) -> Start {
        let tmp = Temp::new();
        let root = tmp.join("rel/content");
        content_tree(&root, None);
        let text = std::fs::read_to_string(root.join("tasks/TASK-000002.md")).unwrap();
        for n in 0..tasks {
            // Nothing in common, or a claim of one would be refused as a duplicate of another.
            let word = |k: usize| shrincs_api::util::sha256(format!("{n} {k}"))[..12].to_owned();
            let own = text.replace("TASK-000002", &format!("TASK-0005{n:02}")).replace("Curate concept nodes for one-time signatures", &format!("{} {} {}", word(1), word(2), word(3)))
                .replace("Fixture graph curation.", &word(4)).replace("Add up to 10 concept nodes.", &format!("{} {}", word(5), word(6)));
            std::fs::write(root.join(format!("tasks/TASK-0005{n:02}.md")), own).unwrap();
        }
        std::fs::write(tmp.join("rel/release.json"), json!({ "git_commit": A, "git_commit_date": "2026-12-01T00:00:00Z" }).to_string()).unwrap();
        let env = environment(&tmp);
        Start { tmp, world: Arc::default(), parts: Parts::default(), env }
    }
    fn set(mut self, k: &str, v: &str) -> Start {
        self.env.insert(k.into(), v.into());
        self
    }
    async fn go(self) -> Api {
        self.ready(|_| {}).await
    }
    /// `before` sees the server when it begins to listen.
    async fn ready(mut self, before: impl Fn(&Arc<Server>) + Send + Sync + 'static) -> Api {
        let outside = outside(self.world.clone()).await;
        if !self.env.contains_key("CLIENTS") {
            let mine = self.env.clone();
            wired(&mut self.env, &outside.base, &self.tmp.join("state"));
            self.env.extend(mine);
        }
        let lines = Arc::new(Mutex::new(vec![]));
        let (signal, l) = (Stop::default(), lines.clone());
        let (tell, mut told) = tokio::sync::mpsc::unbounded_channel();
        let parts = Parts {
            log: Arc::new(move |s| l.lock().unwrap().push(s.to_owned())), listening: Arc::new(move |addr, s| { before(s); let _ = tell.send((addr, Arc::downgrade(s))); }), ..self.parts
        };
        let settings = load_api_config(&self.env, &|_| {}).unwrap();
        let s = signal.clone();
        let end = tokio::spawn(serve(settings, parts, async move { s.wait().await; "SIGTERM" }));
        let Some((addr, server)) = told.recv().await else { panic!("the server did not start: {:?}", end.await.unwrap()) };
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        Api { tmp: self.tmp, world: self.world, outside, addr, server, signal, end: Some(end), lines, http }
    }
}

impl Api {
    fn request(&self, method: Method, path: &str, token: Option<&str>, body: Option<Value>) -> reqwest::RequestBuilder {
        static KEYS: AtomicUsize = AtomicUsize::new(0);
        // An address of its own for each request, against the limits per address.
        let n = KEYS.fetch_add(1, Ordering::SeqCst);
        let mut r = self.http.request(method.clone(), format!("http://{}{path}", self.addr)).header("x-forwarded-for", format!("10.{}.{}.{}", n >> 16 & 255, n >> 8 & 255, n & 255));
        if method != Method::GET { r = r.header("idempotency-key", format!("key-{n:08}")) }
        if let Some(t) = token { r = r.header("authorization", format!("Bearer {t}")) }
        if let Some(b) = body { r = r.header("content-type", "application/json").body(b.to_string()) }
        r
    }
    async fn get(&self, path: &str) -> Response {
        self.request(Method::GET, path, None, None).send().await.unwrap()
    }
    async fn post(&self, path: &str, token: Option<&str>, body: Value) -> (u16, Value) {
        answer(self.request(Method::POST, path, token, Some(body)).send().await.unwrap()).await
    }
    async fn device(&self) -> String {
        self.post("/api/v1/auth/device/start", None, json!({})).await.1["poll_token"].as_str().expect("a poll token").to_owned()
    }
    async fn sign_in(&self) -> String {
        let poll = self.device().await;
        let (status, body) = self.post("/api/v1/auth/device/poll", None, json!({ "poll_token": poll })).await;
        assert_eq!(status, 200, "{body}");
        body["access_token"].as_str().unwrap().to_owned()
    }
    async fn event(&self, body: Value) -> (u16, Value) {
        static DELIVERIES: AtomicUsize = AtomicUsize::new(0);
        self.deliver(&format!("d-{}", DELIVERIES.fetch_add(1, Ordering::SeqCst)), body).await
    }
    async fn deliver(&self, delivery: &str, body: Value) -> (u16, Value) {
        let (path, raw) = ("/internal/events", body.to_string());
        let ts = shrincs_api::aws::system_now() / 1000;
        let payload = format!("{ts}.{delivery}.{raw}");
        let r = self.request(Method::POST, path, None, Some(body)).header("x-shrincs-timestamp", ts).header("x-shrincs-delivery", delivery)
            .header("x-shrincs-signature-256", format!("sha256={}", hmac_hex("hmac", &payload))).header("x-shrincs-signature-v2-256", format!("sha256={}", hmac_hex("hmac", format!("POST\n{path}\n{payload}"))));
        answer(r.send().await.unwrap()).await
    }
    /// A signed GET.
    async fn signed(&self, path: &str) -> (u16, Value) {
        let (ts, delivery) = (shrincs_api::aws::system_now() / 1000, "a-read");
        let payload = format!("{ts}.{delivery}.");
        let r = self.request(Method::GET, path, None, None).header("x-shrincs-timestamp", ts).header("x-shrincs-delivery", delivery)
            .header("x-shrincs-signature-256", format!("sha256={}", hmac_hex("hmac", &payload))).header("x-shrincs-signature-v2-256", format!("sha256={}", hmac_hex("hmac", format!("GET\n{path}\n{payload}"))));
        answer(r.send().await.unwrap()).await
    }
    fn rows(&self, sql: &str) -> Vec<Value> {
        let s = self.server.upgrade().unwrap();
        s.app.ctx(Db::hold(&s.writer)).db.all::<Value>(sql, []).unwrap()
    }
    fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().clone()
    }
    fn alerts(&self) -> Vec<String> {
        self.lines().into_iter().filter(|l| l.starts_with("ALERT")).collect()
    }
    /// SIGTERM, and how long the rest took.
    async fn stop(&mut self) -> Duration {
        let t = Instant::now();
        self.signal.stop();
        assert!(self.end.take().unwrap().await.unwrap().unwrap(), "{:?}", self.lines());
        t.elapsed()
    }
}
async fn answer(r: Response) -> (u16, Value) {
    let status = r.status().as_u16();
    (status, shrincs_api::js::parse(&r.text().await.unwrap()).unwrap_or_default())
}
fn agent(task: &str) -> Value {
    json!({ "task": task, "agent": { "tool": "test-agent", "model": "acme/model-1", "autonomy": "supervised", "operator_reviewed": true, "protocol_version": "0.1.0" } })
}
/// Work that takes about `ms` on the thread of a blocking call, without sleeping in SQLite.
fn slow_import(s: &Arc<Server>, ms: u64) {
    let c = s.writer.lock();
    c.create_scalar_function("nap", 0, rusqlite::functions::FunctionFlags::SQLITE_UTF8, move |_| { std::thread::sleep(Duration::from_millis(ms)); Ok(1) }).unwrap();
    c.execute_batch("CREATE TEMP TRIGGER slow BEFORE INSERT ON main.audit WHEN NEW.op = 'content.sync' AND NEW.new_state = 'imported' BEGIN SELECT nap(); END").unwrap();
}

// ---- startup ----------------------------------------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn starts_serves_and_stops() {
    let s = Start::new(0);
    s.world.publish(B, "TASK-000900");
    let mut api = s.go().await;
    let health = api.get("/healthz").await;
    assert_eq!((health.status().as_u16(), health.headers()["cache-control"].to_str().unwrap()), (200, "no-store"));
    assert_eq!(answer(health).await.1, json!({ "ok": true }));
    assert_eq!(api.get("/api/v1/status").await.status(), 200);
    // The boot poll found a newer main, and its import ended: after the rows come the atlas it waits for and its steps.
    wait(|| !api.rows("SELECT 1 FROM tasks WHERE id = 'TASK-000900'").is_empty()).await;
    wait(|| api.lines().iter().any(|l| l.contains("\"content-sync.imported\""))).await;
    {
        let s = api.server.upgrade().unwrap();
        let f = s.app.flags.read().clone();
        assert!(f.issue_filer && f.issue_filer_searches_labels && f.content_sync && f.pull_reader);
        assert_eq!(f.auto_review.as_ref().unwrap()["functionName"], "reviewer");
    }
    assert_eq!(api.post("/api/v1/auth/device/start", None, json!({})).await.0, 200);
    api.stop().await;
    assert!(api.server.upgrade().is_none());
    assert_eq!(api.alerts(), [""; 0]);
    let lines = api.lines();
    assert!(lines.iter().any(|l| l == &format!("task api listening on 127.0.0.1:{}", api.addr.port())) && lines.last().unwrap() == "task api shutting down (SIGTERM)", "{lines:?}");
    // Closed and checkpointed.
    assert!(!api.tmp.join("api.sqlite-wal").exists());
    assert!(TcpStream::connect(api.addr).await.is_err());
}

/// Nothing configured: no client, and nothing is asked of anybody.
#[tokio::test(flavor = "multi_thread")]
async fn without_addresses_there_are_no_clients() {
    let mut api = Start::new(0).set("CLIENTS", "none").go().await;
    let (status, body) = api.post("/api/v1/auth/device/start", None, json!({})).await;
    assert_eq!((status, body["reason"].as_str()), (501, Some("no client is configured")));
    assert_eq!(api.lines()[0], "{\"msg\":\"clients\",\"github_web\":null,\"github_api\":null,\"lambda\":null}");
    api.stop().await;
    assert!(api.outside.requests().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_signal_during_the_startup_ends_it_before_it_listens() {
    let s = Start::new(0);
    let (loading, go) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let (l, g) = (loading.clone(), go.clone());
    let parts = Parts {
        load: Arc::new(move |root, now| { l.store(true, Ordering::SeqCst); while !g.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(2)) } loader::load_repo_after(root, now) }),
        listening: Arc::new(|_, _| panic!("listens")), log: Arc::new(|_| {}), ..Parts::default()
    };
    let signal = Stop::default();
    let sent = signal.clone();
    let end = tokio::spawn(serve(load_api_config(&s.env, &|_| {}).unwrap(), parts, async move { sent.wait().await; "SIGTERM" }));
    wait(|| loading.load(Ordering::SeqCst)).await;
    signal.stop();
    tokio::time::sleep(Duration::from_millis(50)).await;
    go.store(true, Ordering::SeqCst);
    assert_eq!(end.await.unwrap(), Ok(true));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_startup_says_why_and_listens_nowhere() {
    let s = Start::new(0);
    std::fs::write(s.tmp.join("rel/content/tasks/TASK-000902.md"), "---\nid: [unclosed\n---\n").unwrap();
    let parts = Parts { listening: Arc::new(|_, _| panic!("listens")), log: Arc::new(|_| {}), ..Parts::default() };
    let e = serve(load_api_config(&s.env, &|_| {}).unwrap(), parts.clone(), std::future::pending()).await.unwrap_err();
    assert!(e.contains("tasks/TASK-000902.md"), "{e}");
    let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let s = Start::new(0).set("API_PORT", &taken.local_addr().unwrap().port().to_string());
    let e = serve(load_api_config(&s.env, &|_| {}).unwrap(), parts, std::future::pending()).await.unwrap_err();
    assert!(e.starts_with("cannot listen on 127.0.0.1:"), "{e}");
}

/// Content with findings that are paid for.
fn settled() -> Start {
    let s = Start::new(0);
    let root = s.tmp.join("rel/content");
    assert!(std::process::Command::new("cp").arg("-r").arg(common::checkout().join("tests/fixtures/content/.")).arg(&root).status().unwrap().success());
    s
}

/// The release is older than the content this database has seen: the startup import must not settle against it.
#[tokio::test(flavor = "multi_thread")]
async fn startup_settles_only_content_that_is_not_superseded() {
    for (latest, prior, settles) in [(None, None, true), (Some(A), None, true), (Some(B), Some(A), false), (Some(B), Some(C), true)] {
        let s = settled().set("CLIENTS", "none");
        {
            let db = open_db(Some(&s.tmp.join("api.sqlite"))).unwrap();
            if let Some(sha) = latest {
                db.lock().execute("INSERT INTO audit (seq, at, actor, op, object, prior_state, new_state, request_id, data, prev_hash, hash) VALUES (1, 'x', 'x', 'content.sync', ?1, ?2, 'imported', 'x', '{}', 'x', 'x')", (sha, prior)).unwrap();
            }
        }
        let mut api = s.go().await;
        let posted = !api.rows("SELECT 1 FROM ledger LIMIT 1").is_empty();
        assert_eq!(posted, settles, "{latest:?} {prior:?}");
        api.stop().await;
    }
    // With content sync the first sync settles, not the startup.
    let mut api = settled().set("AUTO_REVIEW", "0").go().await;
    assert!(api.rows("SELECT 1 FROM ledger LIMIT 1").is_empty());
    api.stop().await;
}

/// A restart after 90 minutes: the first request sweeps, and the lease must still be there (#28884).
#[tokio::test(flavor = "multi_thread")]
async fn the_outage_grace_comes_before_the_first_request() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let (status, body) = api.post("/api/v1/leases/claim", Some(&token), agent("TASK-000500")).await;
    assert_eq!(status, 200, "{body}");
    api.stop().await;
    {
        let db = open_db(Some(&api.tmp.join("api.sqlite"))).unwrap();
        let ago = |minutes: i64| shrincs_api::js::iso(shrincs_api::aws::system_now() - minutes * 60_000);
        db.lock().execute("UPDATE leases SET expires_at = ?1, last_heartbeat_at = ?2", (ago(5), ago(95))).unwrap();
        db.lock().execute("INSERT OR REPLACE INTO meta VALUES ('worker_sweep_at', ?1)", [ago(90)]).unwrap();
    }
    let (tmp, world) = (std::mem::replace(&mut api.tmp, Temp::new()), api.world.clone());
    let env = environment(&tmp);
    let mut api = Start { tmp, world, parts: Parts::default(), env }.ready(|s| {
        let at = Db::hold(&s.writer).get::<String>("SELECT expires_at FROM leases", []).unwrap().unwrap();
        assert!(at > shrincs_api::js::iso(shrincs_api::aws::system_now()));
    }).await;
    api.post("/api/v1/leases/claim", Some(&token), agent("TASK-000002")).await;
    assert_eq!(api.rows("SELECT state FROM leases WHERE task = 'TASK-000500'"), [json!({ "state": "active" })]);
    api.stop().await;
}

// ---- overlap ------------------------------------------------------------------------------------------------------------------------------

/// While an import holds the writer for a second, reads answer at once, with the old rows and the old content together.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reads_go_on_during_an_import_and_never_see_half_of_it() {
    let s = Start::new(0);
    let mut api = s.ready(|s| slow_import(s, 700)).await;
    let server = api.server.upgrade().unwrap();
    let (done, mixed, seen) = (Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(vec![])), Arc::new(Mutex::new(HashSet::new())));
    let readers: Vec<_> = (0..3).map(|_| {
        let (s, done, mixed, seen, path) = (server.clone(), done.clone(), mixed.clone(), seen.clone(), api.tmp.join("api.sqlite"));
        std::thread::spawn(move || {
            let reader = shrincs_api::db::open_reader(&path).unwrap();
            while !done.load(Ordering::SeqCst) {
                let ctx = s.app.ctx(Db::hold_reader(&reader));
                let content = ctx.repo.as_ref().unwrap().tasks.iter().any(|t| t.id() == "TASK-000900");
                std::thread::sleep(Duration::from_micros(200)); // The state must not change under the request.
                let rows = ctx.db.exists("SELECT 1 FROM tasks WHERE id = 'TASK-000900' AND base_state = 'open'", []).unwrap();
                let root = ctx.repo_root.contains(B);
                if content != rows || content != root { mixed.lock().unwrap().push((content, rows, root)) }
                seen.lock().unwrap().insert(content);
            }
        })
    }).collect();
    let (mut during, mut slowest) = (0, Duration::ZERO);
    for (sha, task) in [(B, "TASK-000900"), (C, "TASK-000901"), (B, "TASK-000900")] {
        api.world.publish(sha, task);
        let (status, body) = api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": sha })).await;
        assert_eq!((status, &body["result"]["sync"]["scheduled"]), (200, &json!(true)), "{body}");
        let synced = || server.app.content.read().repo_root.contains(sha);
        while !synced() {
            let t = Instant::now();
            assert_eq!(api.get("/api/v1/status").await.status(), 200);
            assert_eq!(api.get("/healthz").await.status(), 200);
            (during, slowest) = (during + 1, slowest.max(t.elapsed()));
        }
    }
    done.store(true, Ordering::SeqCst);
    readers.into_iter().for_each(|r| r.join().unwrap());
    assert_eq!(*mixed.lock().unwrap(), []);
    assert_eq!(seen.lock().unwrap().len(), 2);
    assert!(during > 100 && slowest < Duration::from_millis(400), "{during} reads, the slowest {slowest:?}");
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM audit WHERE op = 'content.sync' AND new_state = 'imported'"), [json!({ "n": 3 })]);
    drop(server);
    api.stop().await;
}

/// An import records its phases in the memory watch, and waits for the knowledge atlas it puts in hand after publishing before its
/// steps begin: built beside them, the two together added GB to its peak.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_import_builds_the_atlas_before_its_steps() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    // An atlas that takes long, as in production: a prepare that ran beside the steps would still run when they begin.
    let _ = server.app.state.get(MakingHook::default).0.set(Box::new(|name| if name == "knowledge-atlas" { std::thread::sleep(Duration::from_millis(300)) }));
    api.world.publish(B, "TASK-000900");
    api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": B })).await;
    let jobs = || {
        let live = shrincs_api::memory_watch::status(&server.app).unwrap();
        live["recent"].as_array().unwrap().iter().map(|j| (j["job"].as_str().unwrap().to_owned(), js_ms(&j["at"]), j["ms"].as_i64().unwrap())).collect::<Vec<_>>()
    };
    wait(|| jobs().iter().any(|j| j.0 == "content-sync:steps")).await;
    let jobs = jobs();
    let find = |name: &str| jobs.iter().find(|j| j.0 == name).unwrap_or_else(|| panic!("{name}: {jobs:?}")).clone();
    let (verify, publish, steps) = (find("content-sync:verify"), find("content-sync:publish"), find("content-sync:steps"));
    assert!(verify.1 + verify.2 <= publish.1 && publish.1 + publish.2 <= steps.1, "{jobs:?}");
    let between = jobs.iter().filter(|j| j.0 == "prepare" && j.1 >= publish.1 + publish.2 && j.1 + j.2 <= steps.1).count();
    assert!(between >= 1, "a prepare between publishing and the steps: {jobs:?}");
    drop(server);
    api.stop().await;
}

fn js_ms(v: &Value) -> i64 {
    shrincs_api::js::parse_date(v.as_str().unwrap()).unwrap()
}

/// COMMIT itself can wait for the disk. Reads that begin then get the side that their snapshot is on, and wait for nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reads_do_not_wait_for_the_commit_of_an_import() {
    let mut api = Start::new(0).ready(|s| s.writer.lock().commit_hook(Some(|| { std::thread::sleep(Duration::from_millis(500)); false })).unwrap()).await;
    let server = api.server.upgrade().unwrap();
    api.world.publish(B, "TASK-000900");
    api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": B })).await;
    let (mut slowest, mut reads) = (Duration::ZERO, 0);
    while !server.app.content.read().repo_root.contains(B) {
        let t = Instant::now();
        assert_eq!(api.get("/api/v1/status").await.status(), 200);
        (slowest, reads) = (slowest.max(t.elapsed()), reads + 1);
    }
    assert!(reads > 50 && slowest < Duration::from_millis(400), "{reads} reads, the slowest {slowest:?}");
    server.writer.lock().commit_hook(None::<fn() -> bool>).unwrap();
    drop(server);
    api.stop().await;
}

/// Claims, heartbeats and notes of many people while content is replaced again and again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claims_during_imports() {
    const PEOPLE: usize = 24;
    let api = Arc::new(Start::new(PEOPLE).ready(|s| slow_import(s, 60)).await);
    // Content that keeps the tasks under claim.
    let tars: Vec<(String, Vec<u8>)> = [B, C].iter().map(|sha| {
        let t = Temp::new();
        std::fs::create_dir_all(t.join("s")).unwrap();
        common::copy(&api.tmp.join("rel/content"), &t.join(&format!("s/{}", &sha[..7])));
        std::fs::write(t.join(&format!("s/{}/tasks/TASK-000950.md", &sha[..7])), std::fs::read_to_string(api.tmp.join("rel/content/tasks/TASK-000001.md")).unwrap().replace("TASK-000001", "TASK-000950").replace("Area review", &sha[..7])).unwrap();
        ((*sha).to_owned(), common::tar_of(&t.join(&format!("s/{}", &sha[..7])), &format!("o-r-{}", &sha[..7])))
    }).collect();
    let mut tokens = vec![];
    for _ in 0..PEOPLE { tokens.push(api.sign_in().await) }
    let done = Arc::new(AtomicBool::new(false));
    let syncs = tokio::spawn({
        let (api, done) = (api.clone(), done.clone());
        async move {
            let mut n = 0;
            while !done.load(Ordering::SeqCst) || n < 4 {
                let (sha, tar) = &tars[n % 2];
                *api.world.main.lock().unwrap() = Some((sha.clone(), tar.clone()));
                assert_eq!(api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": sha })).await.0, 200);
                let s = api.server.upgrade().unwrap();
                wait(|| s.app.content.read().repo_root.contains(sha.as_str())).await;
                n += 1;
            }
            n
        }
    });
    let work: Vec<_> = tokens.into_iter().enumerate().map(|(n, token)| {
        let api = api.clone();
        tokio::spawn(async move {
            let (status, body) = api.post("/api/v1/leases/claim", Some(&token), agent(&format!("TASK-0005{n:02}"))).await;
            assert_eq!(status, 200, "{body}");
            let lease = body["lease"]["id"].as_str().unwrap().to_owned();
            for i in 0..5 {
                let (status, body) = api.post(&format!("/api/v1/leases/{lease}/notes"), Some(&token), json!({ "type": "progress", "text": format!("Step {i}: read the signing code of section {i}.") })).await;
                assert_eq!(status, 200, "{body}");
            }
            let started = Instant::now();
            let (status, body) = api.post(&format!("/api/v1/leases/{lease}/heartbeat"), Some(&token), json!({ "seq": 1 })).await;
            assert_eq!(status, 200, "{body}");
            (lease, started.elapsed())
        })
    }).collect();
    let mut leases = HashSet::new();
    let mut beats = Vec::with_capacity(PEOPLE);
    for w in work {
        let (lease, elapsed) = w.await.unwrap();
        assert!(leases.insert(lease));
        beats.push(elapsed);
    }
    beats.sort_unstable();
    eprintln!("{} heartbeats during imports: median {:?}, max {:?}", beats.len(), beats[PEOPLE / 2], beats[PEOPLE - 1]);
    done.store(true, Ordering::SeqCst);
    let n = syncs.await.unwrap();
    assert_eq!(leases.len(), PEOPLE);
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM leases WHERE state = 'active'"), [json!({ "n": PEOPLE })]);
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM leases WHERE hb_seq = 1"), [json!({ "n": PEOPLE })]);
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM audit WHERE op = 'content.sync' AND new_state = 'imported'"), [json!({ "n": n })]);
    // The audit log is one chain, whoever wrote in between.
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM audit a JOIN audit b ON b.seq = a.seq + 1 WHERE b.prev_hash != a.hash"), [json!({ "n": 0 })]);
    assert_eq!(api.alerts(), [""; 0]);
    let mut api = Arc::into_inner(api).unwrap();
    api.stop().await;
}

/// Sixty polls wait for GitHub, and the writer is free: the others write meanwhile.
#[tokio::test(flavor = "multi_thread")]
async fn a_call_to_the_outside_holds_up_nobody() {
    let api = Arc::new(Start::new(1).go().await);
    let token = api.sign_in().await;
    let mut polls = vec![];
    for _ in 0..60 { polls.push(api.device().await) }
    api.world.silent.store(true, Ordering::SeqCst);
    let asked = api.outside.requests().len();
    let waiting: Vec<_> = polls.into_iter().map(|p| { let api = api.clone(); tokio::spawn(async move { api.post("/api/v1/auth/device/poll", None, json!({ "poll_token": p })).await }) }).collect();
    wait(|| api.outside.requests().len() >= asked + 60).await;
    let t = Instant::now();
    assert_eq!(api.post("/api/v1/leases/claim", Some(&token), agent("TASK-000500")).await.0, 200);
    assert_eq!(api.get("/api/v1/status").await.status(), 200);
    assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    // GitHub never answers: 503 after ten seconds, and nobody is signed in.
    for w in waiting {
        assert_eq!(w.await.unwrap(), (503, json!({ "error": "unavailable", "reason": "github-device-poll-timeout" })));
    }
    assert!((9..13).contains(&t.elapsed().as_secs()));
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM device_flows WHERE done = 0"), [json!({ "n": 60 })]);
    Arc::into_inner(api).unwrap().stop().await;
}

/// The same key twice at once gives one lease, and both clients hear of it.
#[tokio::test(flavor = "multi_thread")]
async fn one_key_at_the_same_time() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let claim = || answer_of(api.request(Method::POST, "/api/v1/leases/claim", Some(&token), Some(agent("TASK-000500"))).header("idempotency-key", ""));
    async fn answer_of(r: reqwest::RequestBuilder) -> (u16, Value) {
        let mut r = r.build().unwrap();
        r.headers_mut().insert("idempotency-key", "the-same-key".parse().unwrap());
        answer(reqwest::Client::builder().no_proxy().build().unwrap().execute(r).await.unwrap()).await
    }
    let (a, b, c) = tokio::join!(claim(), claim(), claim());
    assert_eq!((a.0, &a.1), (200, &b.1));
    assert_eq!(a, c);
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM leases"), [json!({ "n": 1 })]);
    api.stop().await;
}

/// A disabled filer still answers with a manual receipt, explicit status and a duplicate-check URL.
#[tokio::test(flavor = "multi_thread")]
async fn a_disabled_filer_returns_an_explicit_manual_receipt() {
    let mut api = Start::new(0).set("ISSUE_FILER", "0").go().await;
    let token = api.sign_in().await;
    let bug = json!({ "title": "Merge queue stalls on a green record PR", "component": "merge-queue", "severity": "major", "steps": "1. open PR", "expected": "merged", "actual": "stuck" });
    let (status, body) = api.post("/api/v1/reports/bug", Some(&token), bug).await;
    assert_eq!(
        (status, body["status"].as_str(), &body["filed"], body["reason"].as_str(), &body["outcome_uncertain"], &body["retryable"]),
        (200, Some("manual"), &json!(false), Some("issue-filer-disabled"), &json!(false), &json!(false)), "{body}"
    );
    let check_url = body["check_url"].as_str().expect("check_url");
    assert!(check_url.starts_with("https://github.com/shrincsnet/shrincs.review/issues?q="), "{body}");
    assert!(body["operator_step"].as_str().unwrap().contains(check_url), "{body}");
    assert!(body["report"].as_str().unwrap().starts_with("BUG-"), "{body}");
    assert_eq!(api.rows("SELECT outcome FROM bug_reports"), [json!({ "outcome": "manual-local" })]);
    api.stop().await;
}

/// The issue filer has 8 seconds for everything, and the report is kept.
#[tokio::test(flavor = "multi_thread")]
async fn a_report_is_kept_when_github_does_not_answer() {
    let mut api = Start::new(0).go().await;
    let token = api.sign_in().await;
    api.world.silent.store(true, Ordering::SeqCst);
    let t = Instant::now();
    let bug = json!({ "title": "Merge queue stalls on a green record PR", "component": "merge-queue", "severity": "major", "steps": "1. open PR", "expected": "merged", "actual": "stuck" });
    let cut = async { api.outside.wait_cut(1).await; t.elapsed() };
    let ((status, body), cut) = tokio::join!(api.post("/api/v1/reports/bug", Some(&token), bug), cut);
    assert_eq!((status, &body["filed"], body["reason"].as_str()), (200, &json!(false), Some("issue-filer-unavailable")), "{body}");
    assert_eq!((body["status"].as_str(), &body["outcome_uncertain"], &body["retryable"]), (Some("manual"), &json!(false), &json!(true)), "{body}");
    let check_url = body["check_url"].as_str().expect("check_url");
    assert!(check_url.starts_with("https://github.com/shrincsnet/shrincs.review/issues?q="), "{body}");
    let step = body["operator_step"].as_str().unwrap();
    assert!(step.contains(check_url) && step.contains("fresh Idempotency-Key") && step.contains("replays this receipt"), "{body}");
    // The client gives up after 8 s. The answer comes after the report is written, which on a busy disk took another second.
    assert!((7_500..9_000).contains(&cut.as_millis()) && t.elapsed() < Duration::from_secs(12), "{cut:?}, {:?}", t.elapsed());
    assert_eq!(api.rows("SELECT outcome FROM bug_reports"), [json!({ "outcome": "manual-local" })]);
    api.stop().await;
}

/// A result frees a place in flight: the next job goes out at once, not at the next tick.
#[tokio::test(flavor = "multi_thread")]
async fn a_review_result_dispatches_the_next_job() {
    let mut api = Start::new(0).set("AUTO_REVIEW_MAX_IN_FLIGHT", "1").go().await;
    {
        let s = api.server.upgrade().unwrap();
        let (now, finding) = (shrincs_api::js::iso(shrincs_api::aws::system_now()), s.app.content.read().repo.as_ref().unwrap().findings[0].finding.id().to_owned());
        let db = s.writer.lock();
        db.execute("DELETE FROM auto_review_jobs", []).unwrap();
        for (n, state) in [(1, "dispatched"), (2, "queued")] {
            db.execute("INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES (?1, 'finding', ?2, ?3, ?4, ?5, ?5)", (format!("ARJ-{n}"), &finding, format!("h{n}"), state, &now)).unwrap();
        }
    }
    let (status, body) = api.event(json!({ "type": "auto-review.result", "job_id": "ARJ-1", "ok": false, "error": "model refused" })).await;
    assert_eq!((status, body["result"]["state"].as_str()), (200, Some("auto-review-failed")), "{body}");
    wait(|| api.rows("SELECT state FROM auto_review_jobs WHERE id = 'ARJ-2'") == [json!({ "state": "dispatched" })]).await;
    wait(|| !api.rows("SELECT 1 FROM audit WHERE op = 'auto-review.dispatch'").is_empty()).await;
    let sent = api.outside.requests().into_iter().find(|r| r.path.contains("/functions/reviewer/")).unwrap();
    assert_eq!((sent.json()["job_id"].as_str(), sent.header("x-amz-invocation-type")), (Some("ARJ-2"), Some("Event")));
    api.stop().await;
}

// ---- many at once -----------------------------------------------------------------------------------------------------------------------

async fn all<T: Send + 'static>(work: impl IntoIterator<Item = impl Future<Output = T> + Send + 'static>) -> Vec<T> {
    let work: Vec<_> = work.into_iter().map(|w| tokio::spawn(w)).collect();
    let mut out = vec![];
    for w in work { out.push(w.await.unwrap()) }
    out
}
async fn claim(api: &Api, token: &str, n: usize) -> String {
    let (status, body) = api.post("/api/v1/leases/claim", Some(token), agent(&format!("TASK-0005{n:02}"))).await;
    assert_eq!(status, 200, "{body}");
    body["lease"]["id"].as_str().unwrap().to_owned()
}

/// Every write once, also when it is sent twice, in one audit chain, and no read between a write and its audit entry. A debug build
/// compares the kept answers with the tables at each use too (links.rs).
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn many_writes_at_once() {
    const PEOPLE: usize = 16;
    const NOTES: usize = 6;
    let api = Arc::new(Start::new(PEOPLE).go().await);
    let mut tokens = vec![];
    for _ in 0..PEOPLE { tokens.push(api.sign_in().await) }
    let done = Arc::new(AtomicBool::new(false));
    let reader = std::thread::spawn({
        let (done, db) = (done.clone(), shrincs_api::db::open_reader(&api.tmp.join("api.sqlite")).unwrap());
        move || {
            let mut n = 0;
            while !done.load(Ordering::SeqCst) {
                let c = db.lock().query_row(
                    "SELECT (SELECT COUNT(*) FROM leases) - (SELECT COUNT(*) FROM audit WHERE op = 'lease.issue'), (SELECT COUNT(*) FROM notes) - (SELECT COUNT(*) FROM audit WHERE op = 'lease.note'),
                      (SELECT COUNT(*) FROM prs) - (SELECT COUNT(*) FROM deliveries WHERE id LIKE 'opened-%'), (SELECT COUNT(*) FROM idempotency WHERE status = 503)", [], |r| Ok([r.get::<_, i64>(0)?, r.get(1)?, r.get(2)?, r.get(3)?]),
                ).unwrap();
                assert_eq!(c, [0; 4], "half of a write");
                n += 1;
            }
            n
        }
    });
    let people = tokens.into_iter().enumerate().map(|(n, token)| {
        let api = api.clone();
        async move {
            let lease = claim(&api, &token, n).await;
            let mut sent: Vec<std::pin::Pin<Box<dyn Future<Output = (&'static str, u16, Value)> + Send>>> = vec![];
            for i in 0..NOTES {
                // Each twice, with the same key.
                for _ in 0..2 {
                    let r = api.http.post(format!("http://{}/api/v1/leases/{lease}/notes", api.addr)).bearer_auth(&token).header("idempotency-key", format!("note-{n}-{i}"))
                        .body(json!({ "type": "progress", "text": format!("Step {i}: read section {i} of part {n}.") }).to_string());
                    sent.push(Box::pin(async move { let (s, b) = answer(r.send().await.unwrap()).await; ("note", s, b) }));
                }
            }
            for _ in 0..2 {
                let (a, l) = (api.clone(), lease.clone());
                let body = json!({ "type": "pr.opened", "pr": 900 + n, "author": a.rows(&format!("SELECT holder FROM leases WHERE id = '{l}'"))[0]["holder"], "lease": l });
                sent.push(Box::pin(async move { let (s, b) = a.deliver(&format!("opened-{n}"), body).await; ("event", s, b) }));
                let (a, t) = (api.clone(), token.clone());
                sent.push(Box::pin(async move { let (s, b) = answer(a.request(Method::GET, "/api/v1/me", Some(&t), None).send().await.unwrap()).await; ("me", s, b) }));
                let (a, t, l) = (api.clone(), token.clone(), lease.clone());
                sent.push(Box::pin(async move { let (s, b) = a.post(&format!("/api/v1/leases/{l}/heartbeat"), Some(&t), json!({ "seq": 1 })).await; ("heartbeat", s, b) }));
            }
            let mut events = vec![];
            for (what, status, body) in all(sent).await {
                if what == "event" { events.push(status) } else { assert_eq!(status, 200, "{what}: {body}") }
            }
            events.sort();
            assert_eq!(events, [200, 409], "the same delivery twice");
            assert_eq!(api.event(json!({ "type": "pr.merged", "pr": 900 + n })).await.0, 200);
            let (status, body) = api.post(&format!("/api/v1/leases/{lease}/release"), Some(&token), json!({ "reason": "submitted" })).await;
            assert_eq!(status, 200, "{body}");
            // Asks for the answered tasks, which the merge has just changed.
            let (status, body) = api.post("/api/v1/leases/next", Some(&token), json!({ "agent": agent("")["agent"] })).await;
            assert!(status == 200 || body["error"] == "no-work", "{status} {body}");
        }
    });
    all(people).await;
    done.store(true, Ordering::SeqCst);
    assert!(reader.join().unwrap() > 0);
    for (sql, n) in [
        ("SELECT COUNT(*) AS n FROM notes", PEOPLE * NOTES), ("SELECT COUNT(DISTINCT content) AS n FROM notes", PEOPLE * NOTES), ("SELECT COUNT(*) AS n FROM prs WHERE state = 'merged'", PEOPLE),
        ("SELECT COUNT(*) AS n FROM leases WHERE release_reason = 'submitted' AND hb_seq = 1", PEOPLE), ("SELECT COUNT(*) AS n FROM audit WHERE op = 'lease.release'", PEOPLE),
    ] {
        assert_eq!(api.rows(sql), [json!({ "n": n })], "{sql}");
    }
    let (_, chain) = answer(api.get("/api/v1/audit/verify").await).await;
    assert_eq!(chain["ok"], true, "{chain}");
    assert_eq!(api.alerts(), [""; 0]);
    Arc::into_inner(api).unwrap().stop().await;
}

/// Reads that turn out to write start over on the writer: what they write is there once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reads_that_have_to_write() {
    let api = Arc::new(Start::new(2).go().await);
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let person = api.rows("SELECT holder FROM leases")[0]["holder"].as_i64().unwrap();
    let server = api.server.upgrade().unwrap();
    server.writer.lock().execute(
        "INSERT INTO controls (scope, value, reason, by, at) VALUES (?1, '{\"profile\":\"earned-proven\",\"expires\":\"2026-01-01T00:00:00.000Z\",\"reason\":\"r\",\"by\":\"u1\"}', 'r', 'u1', '2025-12-30T00:00:00.000Z')", [format!("throughput:{person}")],
    ).unwrap();
    let me = |_| { let (api, token) = (api.clone(), token.clone()); async move { answer(api.request(Method::GET, "/api/v1/me", Some(&token), None).send().await.unwrap()).await } };
    let answers = all((0..20).map(me)).await;
    assert!(answers.iter().all(|a| a.0 == 200 && *a == answers[0]), "{answers:?}");
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM audit WHERE op = 'throughput.expire'"), [json!({ "n": 1 })]);
    // Nothing is left to write: /me and verify do not wait for the writer any more.
    let busy = Db::hold(&server.writer);
    let path = format!("/internal/leases/verify?lease={lease}&holder={person}");
    let t = Instant::now();
    assert_eq!(me(0).await.0, 200);
    assert_eq!(api.signed(&path).await.1["reason"], "ok");
    assert!(t.elapsed() < Duration::from_millis(1500), "{:?}", t.elapsed());
    drop(busy);
    // A lease that is over ends once, whoever sees it first.
    server.writer.lock().execute("UPDATE leases SET expires_at = '2026-01-01T00:00:00.000Z'", []).unwrap();
    let verify = |_| { let (api, path) = (api.clone(), path.clone()); async move { api.signed(&path).await } };
    let beat = |_| { let (api, token, path) = (api.clone(), token.clone(), format!("/api/v1/leases/{lease}/heartbeat")); async move { api.post(&path, Some(&token), json!({})).await } };
    let (seen, beats) = tokio::join!(all((0..20).map(verify)), all((0..5).map(beat)));
    assert!(seen.iter().all(|a| a.0 == 200 && a.1["state"] == "expired"), "{seen:?}");
    assert!(beats.iter().all(|a| a.0 == 200 && a.1["state"] == "expired"), "{beats:?}");
    assert_eq!(api.rows("SELECT COUNT(*) AS n FROM audit WHERE op = 'lease.expire'"), [json!({ "n": 1 })]);
    let (_, chain) = answer(api.get("/api/v1/audit/verify").await).await;
    assert_eq!(chain["ok"], true, "{chain}");
    drop(server);
    Arc::into_inner(api).unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_sqlite_writer_before_reservation_is_retryable() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let server = api.server.upgrade().unwrap();
    server.writer.lock().busy_timeout(Duration::from_millis(50)).unwrap();
    let other = rusqlite::Connection::open(api.tmp.join("api.sqlite")).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    let next = || api.http.post(format!("http://{}/api/v1/leases/next", api.addr)).bearer_auth(&token)
        .header("idempotency-key", "retry-busy-next").header("content-type", "application/json").body(json!({"agent": agent("")["agent"]}).to_string());
    let (status, body) = answer(next().send().await.unwrap()).await;
    assert_eq!((status, body["reason"].as_str()), (503, Some("writes-overloaded")), "{body}");
    assert_eq!(body["retry_after"], 5);
    // Submissions reserve the key separately before an outbound call, unlike next-task.
    let (status, body) = api.post("/api/v1/leases/LSE-000001/submissions", Some(&token), json!({"pr": 1})).await;
    assert_eq!((status, body["reason"].as_str()), (503, Some("writes-overloaded")), "{body}");
    let (_, state) = answer(api.get("/api/v1/status").await).await;
    assert_eq!(state["components"][1]["state"], "degraded");
    assert!(api.rows("SELECT key FROM idempotency WHERE key = 'retry-busy-next'").is_empty());
    other.execute_batch("ROLLBACK").unwrap();
    let (status, body) = answer(next().send().await.unwrap()).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(api.rows("SELECT id FROM leases").len(), 1);
    drop(server);
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn write_refusal_reaches_both_status_pages_even_when_cached() {
    use shrincs_api::turns::Class;
    let mut api = Start::new(1).set("MAX_CONNECTIONS", "64").go().await;
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let server = api.server.upgrade().unwrap();
    let pages = [("/api/v1/status", "/components"), ("/api/v1/status/live", "/service/components")];
    for (path, pointer) in pages {
        assert_eq!(answer(api.get(path).await).await.1.pointer(pointer).unwrap()[0]["state"], "ok");
    }
    for (class, paths) in [
        (Class::Assign, vec!["leases/next".to_owned(), "leases/claim".to_owned()]),
        (Class::Quick, vec![format!("leases/{lease}/heartbeat"), format!("leases/{lease}/notes"), format!("leases/{lease}/release"), "ids/reserve".into()]),
        (Class::Other, vec![format!("leases/{lease}/submissions"), "reports/prior-work".into(), "reports/bug".into(), "auth/device/start".into()]),
    ] {
        let _slots: Vec<_> = std::iter::from_fn(|| server.turns.admit(class)).collect();
        for path in paths {
            let auth = (!path.starts_with("auth/")).then_some(token.as_str());
            let r = api.request(Method::POST, &format!("/api/v1/{path}"), auth, Some(json!({}))).send().await.unwrap();
            let after = r.headers().get("retry-after").and_then(|h| h.to_str().ok()).unwrap_or("");
            assert!(matches!(after, "15" | "20"), "{path}: expected adaptive retry-after 15..=20, got {after:?} ({})", r.status());
            let (code, body) = answer(r).await;
            assert_eq!((code, body["reason"].as_str()), (503, Some("writes-overloaded")), "{path}: {body}");
        }
    }
    for (path, pointer) in pages {
        let (_, body) = answer(api.get(path).await).await;
        assert_eq!(body.pointer(if path.ends_with("/live") { "/service/mode" } else { "/mode" }).unwrap(), "normal");
        for component in &body.pointer(pointer).unwrap().as_array().unwrap()[..2] {
            assert_eq!(component["state"], "degraded", "{path}: {component}");
        }
    }
    drop(server);
    api.stop().await;
}

/// The live status says what held the writer and how long writes waited for it, by route and by job.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_status_shows_who_held_the_writer() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let (status, body) = api.post(&format!("/api/v1/leases/{lease}/heartbeat"), Some(&token), json!({ "seq": 1 })).await;
    assert_eq!(status, 200, "{body}");
    let (_, live) = answer(api.get("/api/v1/status/live").await).await;
    let writer = live.pointer("/service/writer").unwrap_or_else(|| panic!("no service.writer: {live}"));
    let labels = |k: &str| writer[k].as_array().unwrap().iter().map(|h| h["label"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let holds = labels("holds_5m");
    // The claim's due sweep ran before its transaction, on its own (`leases::sweep_ahead_of_request`).
    for want in ["http:POST /api/v1/leases/claim", "http:POST /api/v1/leases/:id/heartbeat", "outage-grace", "http-sweep"] {
        assert!(holds.iter().any(|l| l == want), "{want} missing from {holds:?}");
    }
    assert!(labels("waits_5m").iter().any(|l| l == "assign"), "{writer}");
    for h in writer["holds_5m"].as_array().unwrap() {
        assert!(h["count"].as_u64().unwrap() >= 1 && h["max_ms"].as_u64().unwrap() <= h["total_ms"].as_u64().unwrap(), "{h}");
    }
    assert!(writer["busy_pct_5m"].as_f64().unwrap() >= 0.0);
    // The memory watch: the startup's import is the first heavy job, and nothing heavy is left running.
    let memory = live.pointer("/service/memory_detail").unwrap_or_else(|| panic!("no service.memory_detail: {live}"));
    let jobs = memory["recent"].as_array().unwrap().iter().map(|j| j["job"].as_str().unwrap()).collect::<Vec<_>>();
    assert!(jobs.contains(&"startup-import"), "{memory}");
    for k in ["rss_mb", "peak_rss_mb", "anon_mb", "file_mb"] {
        assert!(memory[k].is_u64(), "{k}: {memory}");
    }
    api.stop().await;
}

/// Above the bound a write is refused at once and has done nothing. Reads and the others go on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_queue_for_the_writer() {
    let api = Arc::new(Start::new(1).set("MAX_CONNECTIONS", "64").go().await);
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let server = api.server.upgrade().unwrap();
    let busy = Db::hold(&server.writer);
    let t = Instant::now();
    let note = |n: usize| {
        let r = api.request(Method::POST, &format!("/api/v1/leases/{lease}/notes"), Some(&token), Some(json!({ "type": "progress", "text": format!("Part {n} is read.") })));
        async move { let r = r.send().await.unwrap(); (r.status().as_u16(), r.headers().get("retry-after").map(|h| h.to_str().unwrap().to_owned()), t.elapsed()) }
    };
    let notes: Vec<_> = (0..40).map(|n| tokio::spawn(note(n))).collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let asked = Instant::now();
    assert_eq!(api.get("/api/v1/status").await.status(), 200);
    assert!(asked.elapsed() < Duration::from_millis(500), "{:?}", asked.elapsed());
    drop(busy);
    let freed = t.elapsed();
    let mut written = 0;
    for n in notes {
        match n.await.unwrap() {
            (200, None, _) => written += 1,
            (503, Some(after), at) => assert!(matches!(after.as_str(), "15" | "20") && at < freed, "{after} {at:?}"),
            other => panic!("{other:?}"),
        }
    }
    // 24 of 64 connections, with the one that has its turn.
    assert_eq!(written, 24);
    assert_eq!(api.rows("SELECT (SELECT COUNT(*) FROM notes) AS n, (SELECT COUNT(*) FROM idempotency WHERE key LIKE 'key-%') AS k"), [json!({ "n": 24, "k": 25 })]);
    drop(server);
    Arc::into_inner(api).unwrap().stop().await;
}

/// Lets a build go on, also when the test fails: the runtime would wait for it.
struct Release(Arc<AtomicBool>);
impl Drop for Release {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// As if the server had not built a snapshot when it began to listen.
async fn without_a_snapshot(server: &Server) {
    let snapshots = server.app.snapshots.get().unwrap();
    wait(|| !snapshots.is_building()).await;
    snapshots.forget();
}

/// The server builds the first snapshot itself: nobody waits for it, and nobody makes another.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_first_snapshot_is_built_at_the_start() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let snapshots = server.app.snapshots.get().unwrap();
    wait(|| !snapshots.is_building()).await;
    let _ = snapshots.stage.set(Box::new(|stage| panic!("another build: {stage:?}")));
    assert_eq!(api.get("/api/v1/snapshot").await.status(), 200);
    assert!(!snapshots.is_building());
    assert_eq!(api.alerts(), [""; 0]);
    drop(server);
    api.stop().await;
}

/// Cached snapshots answer conditional GET with 304; plain and gzip share the validator, with and without read workers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_answers_conditional_get_with_304() {
    for workers in [None, Some("0")] {
        let start = Start::new(0);
        let mut api = match workers { Some(v) => start.set("READ_WORKERS", v).go().await, None => start.go().await };
        let first = api.get("/api/v1/snapshot").await;
        assert_eq!(first.status().as_u16(), 200, "{workers:?}");
        let etag = first.headers()["etag"].to_str().unwrap().to_owned();
        assert!(etag.starts_with("W/\"") && etag.len() == 68 && etag.ends_with('"'), "{workers:?} {etag}");
        let cache_control = first.headers()["cache-control"].to_str().unwrap();
        assert!(cache_control.starts_with("public, max-age="), "{cache_control}");
        if workers.is_none() {
            let max_age: i64 = cache_control.strip_prefix("public, max-age=").unwrap().parse().unwrap();
            assert!((30..=60).contains(&max_age), "{cache_control}");
        }
        let body = first.bytes().await.unwrap();
        if workers.is_none() {
            let zipped = api.request(Method::GET, "/api/v1/snapshot", None, None).header("accept-encoding", "gzip").send().await.unwrap();
            assert_eq!(zipped.headers()["etag"].to_str().unwrap(), etag);
            assert_eq!(zipped.headers()["content-encoding"].to_str().unwrap(), "gzip");
        }
        let listed = format!("\"other\", {etag}");
        for header in [etag.as_str(), listed.as_str(), "*"] {
            let cached = api.request(Method::GET, "/api/v1/snapshot", None, None).header("if-none-match", header).send().await.unwrap();
            assert_eq!(cached.status().as_u16(), 304, "{workers:?} {header}");
            assert_eq!(cached.headers()["etag"].to_str().unwrap(), etag);
            assert!(cached.headers().get("content-encoding").is_none());
            assert!(cached.bytes().await.unwrap().is_empty());
        }
        if workers.is_none() {
            let zipped = api.request(Method::GET, "/api/v1/snapshot", None, None).header("accept-encoding", "gzip").header("if-none-match", &etag).send().await.unwrap();
            assert_eq!(zipped.status().as_u16(), 304);
            assert!(zipped.headers().get("content-encoding").is_none());
            assert!(zipped.bytes().await.unwrap().is_empty());
        }
        let mismatch = api.request(Method::GET, "/api/v1/snapshot", None, None).header("if-none-match", "\"other\"").send().await.unwrap();
        assert_eq!(mismatch.status().as_u16(), 200);
        assert_eq!(mismatch.headers()["etag"].to_str().unwrap(), etag);
        assert_eq!(mismatch.bytes().await.unwrap(), body);

        // Compact `/api/v1/snapshot/site` serves from the same SnapshotService with its own ETag and no `follow_ups`.
        let site_first = api.get("/api/v1/snapshot/site").await;
        assert_eq!(site_first.status().as_u16(), 200, "{workers:?}");
        let site_etag = site_first.headers()["etag"].to_str().unwrap().to_owned();
        assert!(site_etag.starts_with("W/\"") && site_etag.len() == 68 && site_etag.ends_with('"'), "{workers:?} {site_etag}");
        assert_ne!(site_etag, etag, "{workers:?}");
        let site_body = site_first.bytes().await.unwrap();
        let site_json: serde_json::Value = serde_json::from_slice(&site_body).unwrap();
        assert_eq!(site_json["schema"], "shrincs-api-snapshot/1");
        assert!(site_json.get("follow_ups").is_none());
        let site_cached = api.request(Method::GET, "/api/v1/snapshot/site", None, None).header("if-none-match", &site_etag).send().await.unwrap();
        assert_eq!(site_cached.status().as_u16(), 304, "{workers:?}");
        if workers.is_none() {
            let site_zipped = api.request(Method::GET, "/api/v1/snapshot/site", None, None).header("accept-encoding", "gzip").send().await.unwrap();
            assert_eq!(site_zipped.headers()["etag"].to_str().unwrap(), site_etag);
            assert_eq!(site_zipped.headers()["content-encoding"].to_str().unwrap(), "gzip");
        }
        api.stop().await;
    }
}

/// Whoever waits for a snapshot holds no reader: the other reads go on while it is built.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn waiting_for_a_snapshot_takes_no_reader() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    without_a_snapshot(&server).await;
    let (go, held) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let (g, h, _release) = (go.clone(), held.clone(), Release(go.clone()));
    let _ = server.app.snapshots.get().unwrap().stage.set(Box::new(move |stage| if stage == Stage::Read {
        h.store(true, Ordering::SeqCst);
        while !g.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(5)) }
    }));
    // Far more than there are readers.
    let asked: Vec<_> = (0..200).map(|_| tokio::spawn(api.request(Method::GET, "/api/v1/snapshot", None, None).send())).collect();
    wait(|| held.load(Ordering::SeqCst)).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let t = Instant::now();
    let live = tokio::time::timeout(Duration::from_secs(5), api.get("/api/v1/status/live")).await;
    assert!(live.is_ok_and(|r| r.status() == 200) && t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    assert!(asked.iter().all(|a| !a.is_finished()));
    go.store(true, Ordering::SeqCst);
    for a in asked { assert_eq!(a.await.unwrap().unwrap().status(), 200) }
    drop(server);
    api.stop().await;
}

/// With 512 connections and the writer held: all classes of writes together leave 128 to the reads, and who leaves makes room.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writes_leave_a_quarter_of_the_connections() {
    let mut api = Start::new(0).set("MAX_CONNECTIONS", "512").go().await;
    let token = api.sign_in().await;
    let server = api.server.upgrade().unwrap();
    let busy = Db::hold(&server.writer);
    async fn send(api: &Api, token: &str, path: &str, n: usize) -> Vec<TcpStream> {
        let mut open = vec![];
        for _ in 0..n { open.push(raw(api, &format!("POST {path} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer {token}\r\nconnection: close\r\ncontent-length: 2\r\n\r\n{{}}")).await) }
        tokio::time::sleep(Duration::from_millis(500)).await;
        // Those that got no answer.
        let (mut waiting, mut b) = (vec![], [0; 12]);
        for s in open {
            match tokio::time::timeout(Duration::from_millis(2), s.peek(&mut b)).await { Err(_) => waiting.push(s), Ok(n) => assert_eq!(&b[..n.unwrap()], b"HTTP/1.1 503") }
        }
        waiting
    }
    let mut other = send(&api, &token, "/api/v1/questions", 256).await;
    let (quick, assign) = (send(&api, &token, "/api/v1/leases/LSE-1/notes", 250).await, send(&api, &token, "/api/v1/leases/next", 100).await);
    assert_eq!((other.len(), quick.len(), assign.len()), (128, 192, 64));
    let t = Instant::now();
    let reads: Vec<_> = (0..100).map(|_| tokio::spawn(api.request(Method::GET, "/api/v1/status", None, None).send())).collect();
    for r in reads { assert_eq!(tokio::time::timeout(Duration::from_secs(5), r).await.expect("a connection for reads").unwrap().unwrap().status(), 200) }
    assert!(t.elapsed() < Duration::from_secs(2), "{:?}", t.elapsed());
    // 40 of them leave. The one that has its turn has begun and stays.
    other.drain(88..);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let more = send(&api, &token, "/api/v1/questions", 60).await;
    assert!((39..=40).contains(&more.len()), "{}", more.len());
    drop((other, quick, assign, more));
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(busy);
    drop(server);
    api.stop().await;
}

/// A probe above its rate is refused without the database.
#[allow(clippy::await_holding_lock)] // The point: a probe is answered while somebody holds it.
#[tokio::test(flavor = "multi_thread")]
async fn a_limited_probe_waits_for_nothing() {
    let mut api = Start::new(0).go().await;
    let probe = || api.http.get(format!("http://{}/healthz", api.addr)).header("x-forwarded-for", "10.9.9.9").send();
    for _ in 0..20 { assert_eq!(probe().await.unwrap().status(), 200) }
    let server = api.server.upgrade().unwrap();
    let held = server.health.lock();
    let r = tokio::time::timeout(Duration::from_secs(2), probe()).await.expect("an answer").unwrap();
    assert_eq!((r.status().as_u16(), r.headers()["retry-after"].to_str().unwrap()), (429, "5"));
    drop(held);
    drop(server);
    api.stop().await;
}

/// Nobody who could spell any address escapes the limit of `/healthz`: the last address counts, as for every route.
#[tokio::test(flavor = "multi_thread")]
async fn probes_with_two_addresses() {
    let mut api = Start::new(0).go().await;
    for mine in [|_: usize| String::new(), |n: usize| format!("10.1.0.{n}")] {
        let mut answers = vec![];
        for n in 0..25 {
            let r = api.http.get(format!("http://{}/healthz", api.addr)).header("x-forwarded-for", mine(n)).header("x-forwarded-for", if mine(0).is_empty() { "10.2.0.1" } else { "10.2.0.2" });
            answers.push(r.send().await.unwrap().status().as_u16());
        }
        assert_eq!((answers.iter().filter(|s| **s == 200).count(), answers[24]), (20, 429), "{answers:?}");
    }
    api.stop().await;
}

/// What the headers alone refuse is refused before the body comes.
#[tokio::test(flavor = "multi_thread")]
async fn refusals_before_the_body() {
    let mut api = Start::new(0).go().await;
    let token = api.sign_in().await;
    let first_line = |mut s: TcpStream| async move {
        let mut b = vec![];
        while !b.ends_with(b"}") { assert!(tokio::time::timeout(Duration::from_secs(3), s.read_buf(&mut b)).await.expect("an answer without the body").unwrap() > 0) }
        String::from_utf8_lossy(&b).into_owned()
    };
    let now = shrincs_api::aws::system_now() / 1000;
    for (path, more, status, reason) in [
        ("/internal/events", String::new(), "401", "missing-signature-headers"),
        ("/internal/events", format!("x-shrincs-timestamp: {now}\r\nx-shrincs-delivery: a_b\r\nx-shrincs-signature-256: x\r\nx-shrincs-signature-v2-256: x\r\n"), "401", "malformed-signature-headers"),
        ("/api/v1/leases/LSE-000001/heartbeat", String::new(), "401", "unauthenticated"), ("/api/v1/leases/LSE-000001/heartbeat", "authorization: Bearer shr_at_wrong\r\n".into(), "401", "unauthenticated"),
        ("/api/v1/missions/graveyard/claim", "cookie: __Host-shrincs_session=wrong\r\n".into(), "401", "unauthenticated"), ("/api/v1/nothing", String::new(), "404", "not-found: route"),
        ("/internal/approvals/involvement", String::new(), "401", "missing-signature-headers"), ("/api/v1/missions/graveyard/claim", format!("authorization: Bearer {token}\r\n"), "403", "schnitzel-only"),
    ] {
        let text = first_line(raw(&api, &format!("POST {path} HTTP/1.1\r\nhost: x\r\n{more}content-length: 5000\r\n\r\n{{")).await).await;
        assert!(text.starts_with(&format!("HTTP/1.1 {status}")) && text.contains(reason), "{path}: {text}");
    }
    // A body known to be too large is refused first, as in TypeScript.
    let text = first_line(raw(&api, "POST /internal/events HTTP/1.1\r\nhost: x\r\ncontent-length: 600000\r\n\r\n{").await).await;
    assert!(text.starts_with("HTTP/1.1 413"), "{text}");
    // The limit of /internal, also for a route that does not exist.
    for path in ["/internal/events", "/internal/nothing"] {
        let mut last = String::new();
        for _ in 0..900 {
            last = first_line(raw(&api, &format!("POST {path} HTTP/1.1\r\nhost: x\r\nx-forwarded-for: 10.3.0.{}\r\ncontent-length: 5000\r\n\r\n", path.len())).await).await;
            if last.starts_with("HTTP/1.1 429") { break }
        }
        assert!(last.starts_with("HTTP/1.1 429") && last.contains("internal-per-address"), "{path}: {last}");
    }
    api.stop().await;
}

/// A flood without a session or a key, from as many addresses, while an import holds the writer: it is refused at once and takes no
/// place from real heartbeats and events, which are answered when the writer is free.
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn a_flood_takes_no_turn_at_the_writer() {
    let api = Arc::new(Start::new(1).go().await);
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let server = api.server.upgrade().unwrap();
    let busy = Db::hold(&server.writer);
    let beat = format!("/api/v1/leases/{lease}/heartbeat");
    let t = Instant::now();
    let flood = (0..700).map(|n| {
        let (api, beat) = (api.clone(), beat.clone());
        async move {
            let (path, token) = match n % 4 { 0 => ("/internal/events", None), 1 => (&*beat, Some("shr_at_wrong")), 2 => (&*beat, None), _ => ("/internal/events", None) };
            let mut r = api.request(Method::POST, path, token, Some(json!({ "type": "pr.merged", "pr": 1 })));
            if n % 4 == 3 {
                // All the headers, and a signature with another key.
                let now = shrincs_api::aws::system_now() / 1000;
                r = r.header("x-shrincs-timestamp", now).header("x-shrincs-delivery", format!("f-{n}")).header("x-shrincs-signature-256", "sha256=00").header("x-shrincs-signature-v2-256", "sha256=00");
            }
            tokio::time::timeout(Duration::from_secs(8), r.send()).await.expect("a refusal while the writer is busy").unwrap().status().as_u16()
        }
    });
    assert!(all(flood).await.iter().all(|s| *s == 401));
    let refused = t.elapsed();
    let real: Vec<_> = (0..100).map(|n| {
        let (api, token, beat) = (api.clone(), token.clone(), beat.clone());
        tokio::spawn(async move { if n % 2 == 0 { api.post(&beat, Some(&token), json!({ "seq": 1 })).await.0 } else { api.deliver(&format!("real-{n}"), json!({ "type": "pr.checks", "pr": n, "conclusion": "success" })).await.0 } })
    }).collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(real.iter().all(|r| !r.is_finished()));
    drop(busy);
    // 30 heartbeats a minute are the limit of one person.
    let mut seen = vec![];
    for r in real { seen.push(r.await.unwrap()) }
    assert!(seen.iter().all(|s| matches!(s, 200 | 429)) && seen.iter().skip(1).step_by(2).all(|s| *s == 200), "{seen:?}");
    assert!(refused < Duration::from_secs(5), "{refused:?}");
    drop(server);
    Arc::into_inner(api).unwrap().stop().await;
}

/// Public reads that are stuck on every reader hold up no heartbeat and no signed event.
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn commands_need_no_reader() {
    let api = Arc::new(Start::new(1).go().await);
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let server = api.server.upgrade().unwrap();
    let busy: Vec<_> = server.readers.iter().map(Db::hold).collect();
    // More than there are readers, each with an answer of its own to make.
    let reads: Vec<_> = (0..busy.len() * 2).map(|n| { let api = api.clone(); tokio::spawn(async move { api.get(&format!("/api/v1/tasks?x={n}")).await.status().as_u16() }) }).collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(reads.iter().all(|r| !r.is_finished()));
    let beat = format!("/api/v1/leases/{lease}/heartbeat");
    let within = Duration::from_secs(1);
    assert_eq!(tokio::time::timeout(within, api.post(&beat, Some(&token), json!({ "seq": 1 }))).await.expect("a heartbeat").0, 200);
    assert_eq!(tokio::time::timeout(within, api.deliver("no-reader", json!({ "type": "pr.checks", "pr": 1, "conclusion": "success" }))).await.expect("an event").0, 200);
    assert_eq!(tokio::time::timeout(within, api.post(&beat, Some("shr_at_wrong"), json!({}))).await.expect("a refusal").0, 401);
    drop(busy);
    for r in reads { assert_eq!(r.await.unwrap(), 200) }
    drop(server);
    Arc::into_inner(api).unwrap().stop().await;
}

/// What the limits and the cache answer needs neither a reader nor the writer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn limits_and_the_cache_need_no_database() {
    let mut api = Start::new(0).go().await;
    let first = api.get("/api/v1/tasks").await;
    assert_eq!(first.status(), 200);
    let first = first.bytes().await.unwrap();
    let server = api.server.upgrade().unwrap();
    let busy: Vec<_> = server.readers.iter().map(Db::hold).collect();
    let writer = Db::hold(&server.writer);
    let get = async |path: &str, from: &str| {
        let r = api.http.get(format!("http://{}{path}", api.addr)).header("x-forwarded-for", from).send();
        let r = tokio::time::timeout(Duration::from_secs(2), r).await.unwrap_or_else(|_| panic!("{path} waits")).unwrap();
        (r.status().as_u16(), r.bytes().await.unwrap())
    };
    let mut refused = false;
    for _ in 0..40 {
        let (status, body) = get("/api/v1/tasks", "10.4.0.1").await;
        refused |= status == 429;
        assert!(if refused { status == 429 } else { status == 200 && body == first }, "{status}");
    }
    assert!(refused);
    assert_eq!(get("/api/v1/status", "10.4.0.1").await.0, 429); // Not in the cache.
    // A sign-in above its limit: the first ones wait for the writer, the refused ones do not.
    let start = || api.http.post(format!("http://{}/api/v1/auth/device/start", api.addr)).header("x-forwarded-for", "10.4.0.2").header("content-type", "application/json").body("{}").send();
    let waiting: Vec<_> = (0..30).map(|_| tokio::spawn(start())).collect();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(waiting.iter().all(|w| !w.is_finished()));
    assert_eq!(tokio::time::timeout(Duration::from_secs(2), start()).await.expect("a refusal").unwrap().status(), 429);
    drop((busy, writer));
    for w in waiting { assert_eq!(w.await.unwrap().unwrap().status(), 200) }
    drop(server);
    api.stop().await;
}

/// Repeats of a command wait for it without places at the writer, and all get its answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn repeats_hold_no_place_at_the_writer() {
    let api = Arc::new(Start::new(1).go().await);
    let token = api.sign_in().await;
    let lease = claim(&api, &token, 0).await;
    let server = api.server.upgrade().unwrap();
    let path = format!("/api/v1/leases/{lease}/notes");
    let send = |text: &str| {
        let r = api.http.post(format!("http://{}{path}", api.addr)).header("x-forwarded-for", "10.5.0.1").bearer_auth(&token).header("idempotency-key", "the-same-key").header("content-type", "application/json");
        let r = r.body(json!({ "type": "progress", "content": text }).to_string()).send();
        tokio::spawn(async move { answer(r.await.unwrap()).await })
    };
    let busy = Db::hold(&server.writer);
    let mut sent = vec![];
    for _ in 0..9 { sent.push(send("Read the restore path.")) }
    tokio::time::sleep(Duration::from_millis(500)).await;
    // One has the turn and waits for the connection. Nobody is behind it.
    assert!(sent.iter().all(|s| !s.is_finished()));
    assert_eq!(server.turns.waiting(), 0);
    let (status, body) = tokio::time::timeout(Duration::from_secs(2), send("Read the restore path.")).await.expect("a refusal").unwrap();
    assert_eq!((status, body["reason"].as_str()), (503, Some("writes-overloaded")));
    let other = send("Another note under the same key.");
    drop(busy);
    let mut bodies = HashSet::new();
    for s in sent {
        let (status, body) = s.await.unwrap();
        assert_eq!(status, 200, "{body}");
        bodies.insert(body.to_string());
    }
    assert_eq!((bodies.len(), other.await.unwrap().0, api.rows("SELECT 1 FROM notes").len()), (1, 409, 1));
    // The key is stored now: a late repeat gets the same.
    assert_eq!(send("Read the restore path.").await.unwrap().1.to_string(), *bodies.iter().next().unwrap());
    drop(server);
    Arc::into_inner(api).unwrap().stop().await;
}

/// While one request makes what all of them need, the others hold no reader: the rest of the API answers.
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn requests_that_wait_for_an_index_take_no_reader() {
    let maps: fn(usize) -> (Method, String, Option<Value>) = |n| (Method::GET, match n % 3 { 0 => format!("/api/v1/tasks/map?limit={}", n + 1), 1 => format!("/api/v1/tasks/search?q=word{n}"), _ => format!("/api/v1/tasks/TASK-000001/claimability?model=m{n}") }, None);
    let check: fn(usize) -> (Method, String, Option<Value>) = |n| (Method::POST, "/api/v1/mcp".into(), Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "duplicate_check", "arguments": { "title": format!("Does the signer keep its counter {n}?") } } })));
    for (what, request) in [("open tasks", maps), ("answered tasks", maps), ("answered questions", maps), ("corpus", check), ("duplicates", check)] {
        let api = Arc::new(Start::new(0).go().await);
        let server = api.server.upgrade().unwrap();
        let (go, made) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicUsize::new(0)));
        let (g, m, _release) = (go.clone(), made.clone(), Release(go.clone()));
        let hook = server.app.state.get(MakingHook::default);
        let _ = hook.0.set(Box::new(move |name| if name == what {
            m.fetch_add(1, Ordering::SeqCst);
            while !g.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(5)) }
        }));
        let waiting: Vec<_> = (0..server.readers.len() * 3).map(|n| {
            let (api, (method, path, body)) = (api.clone(), request(n));
            tokio::spawn(async move {
                let r = api.request(method, &path, None, body).header("accept", "application/json, text/event-stream").header("mcp-protocol-version", "2025-06-18").send().await.unwrap();
                (r.status().as_u16(), r.text().await.unwrap())
            })
        }).collect();
        let t = Instant::now();
        while made.load(Ordering::SeqCst) == 0 { assert!(t.elapsed() < Duration::from_secs(10), "{what}: nobody made it: {:?}", waiting.into_iter().next().unwrap().await); tokio::time::sleep(Duration::from_millis(5)).await }
        tokio::time::sleep(Duration::from_millis(500)).await;
        for path in ["/api/v1/status/live", "/api/v1/implementer"] {
            let r = tokio::time::timeout(Duration::from_secs(2), api.get(path)).await.unwrap_or_else(|_| panic!("{what}: {path} waits"));
            assert_eq!(r.status(), 200);
        }
        assert_eq!(made.load(Ordering::SeqCst), 1, "{what}");
        go.store(true, Ordering::SeqCst);
        for w in waiting {
            let (status, text) = w.await.unwrap();
            assert!(status == 200 && !text.contains("internal error") && !text.contains("\"isError\":true"), "{what}: {status} {text}");
        }
        drop((server, hook));
        Arc::into_inner(api).unwrap().stop().await;
    }
}

/// MCP calls that write nothing go on while the writer is busy, signed in or not. One that writes waits for its turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn mcp_without_the_writer() {
    let api = Arc::new(Start::new(0).go().await);
    let token = api.sign_in().await;
    let server = api.server.upgrade().unwrap();
    let call = |token: Option<&str>, body: String| {
        let r = api.request(Method::POST, "/api/v1/mcp", token, None).header("accept", "application/json, text/event-stream").header("content-type", "application/json").header("mcp-protocol-version", "2025-06-18").body(body);
        async move { let r = r.send().await.unwrap(); (r.status().as_u16(), r.text().await.unwrap()) }
    };
    let tool = |name: &str, args: Value| json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } }).to_string();
    let busy = Db::hold(&server.writer);
    let mut work = vec![];
    for n in 0..20 {
        for body in [
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string(), json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } } }).to_string(),
            tool("status", json!({})), tool("search", json!({ "query": "signer state" })), "{broken".into(), tool("report_bug", json!({ "title": "x" })),
        ] {
            let write = body.contains("report_bug");
            work.push(call(None, body.clone()));
            // A signed-in caller has one MCP burst a minute whatever the address (#59570): 15 calls here and the 2 writes below stay inside it.
            if !write && n % 8 == 0 { work.push(call(Some(&token), body)) }
        }
    }
    for (n, w) in work.into_iter().map(tokio::spawn).collect::<Vec<_>>().into_iter().enumerate() {
        let (status, body) = tokio::time::timeout(Duration::from_secs(8), w).await.unwrap_or_else(|_| panic!("call {n} waits for the writer")).unwrap();
        assert!(matches!(status, 200 | 400) && !body.contains("internal error"), "{status} {body}");
    }
    // A name that only the last of two keys gives, as JavaScript reads it, is no way around.
    let twice = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"status","name":"ask_question","arguments":{}}}"#;
    for body in [tool("ask_question", json!({ "title": "Does the signer keep its counter?", "question": "Does the signer keep its counter after a restore of the wallet from a backup?" })), twice.into()] {
        assert!(shrincs_api::mcp::tools::is_write_call(body.as_bytes()));
        assert!(tokio::time::timeout(Duration::from_millis(300), call(Some(&token), body)).await.is_err(), "it has to wait");
    }
    drop(busy);
    drop(server);
    Arc::into_inner(api).unwrap().stop().await;
}

/// Heavy background jobs take turns: a snapshot build does not start beside another heavy job, and its turn is recorded.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn heavy_jobs_take_turns() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let app = server.app.clone();
    without_a_snapshot(&server).await;
    let read = Arc::new(AtomicBool::new(false));
    let seen = read.clone();
    let _ = app.snapshots.get().unwrap().stage.set(Box::new(move |stage| if stage == Stage::Read { seen.store(true, Ordering::SeqCst) }));
    // Startup jobs (a snapshot build, the first content-sync poll and the prepare it waits for) may have the turn still.
    let held = app.heavy_turn("held").await;
    assert!(app.try_heavy_turn("other").is_none() && app.heavy_turn_blocking("other", || true).is_none());
    let waiter = tokio::spawn({
        let app = app.clone();
        async move { drop(app.heavy_turn("waiter").await) }
    });
    SnapshotService::begin(&app);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!waiter.is_finished() && app.snapshots.get().unwrap().is_building() && !read.load(Ordering::SeqCst));
    drop(held);
    waiter.await.unwrap();
    wait(|| !app.snapshots.get().unwrap().is_building()).await;
    assert!(read.load(Ordering::SeqCst));
    let live = answer(api.get("/api/v1/status/live").await).await.1;
    let jobs: Vec<&str> = live["service"]["memory_detail"]["recent"].as_array().unwrap().iter().filter_map(|j| j["job"].as_str()).collect();
    for job in ["held", "waiter", "snapshot"] {
        assert!(jobs.contains(&job), "{job}: {jobs:?}");
    }
    drop((app, server));
    api.stop().await;
}

/// The MCP corpus takes its turn among the heavy jobs, and requests never wait for it. With none at all while another job has the
/// turn, one is made beside it for every request. With one, that serves while the turn is taken, and the designations show once the
/// turn is free.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_mcp_corpus_takes_its_turn() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let app = server.app.clone();
    let corpus = {
        let (app, writer) = (app.clone(), server.writer.clone());
        move || shrincs_api::mcp::corpus::corpus(&app.ctx(Db::hold(&writer))).unwrap()
    };
    let jobs = |name: &str| {
        let live = shrincs_api::memory_watch::status(&app).unwrap();
        live["recent"].as_array().unwrap().iter().filter(|j| j["job"] == name).count()
    };
    // Startup jobs (a snapshot build, the first content-sync poll) may have the turn still.
    let held = app.heavy_turn("held").await;
    let asked: Vec<_> = (0..6).map(|_| tokio::task::spawn_blocking(corpus.clone())).collect();
    let mut made = vec![];
    for a in asked {
        made.push(a.await.unwrap());
    }
    assert!(made.iter().all(|c| Arc::ptr_eq(c, &made[0])), "one corpus for all");
    assert_eq!(jobs("mcp-corpus-beside"), 1, "made once, beside the job that has the turn");
    drop(held);
    let first = made.swap_remove(0);
    // A designation changes the version: while another job has the turn the corpus is served as it is, then made anew.
    server.writer.lock().execute(
        "INSERT INTO designations (object, kind, job, content_hash, verdict, confidence, citations, reasoning, model, cost_micros, effect, at)
         VALUES ('FND-999999', 'finding', 'j', 'h', 'accepted', 0.9, '[]', 'r', 'm', 0, 'none', '2026-12-23T00:00:00.000Z')", [],
    ).unwrap();
    let held = app.heavy_turn("held").await;
    let kept = tokio::task::spawn_blocking(corpus.clone()).await.unwrap();
    assert!(Arc::ptr_eq(&first, &kept), "served as it is while the turn is taken");
    drop(held);
    let next = tokio::task::spawn_blocking(corpus.clone()).await.unwrap();
    assert!(!Arc::ptr_eq(&first, &next), "made anew once the turn is free");
    assert_eq!((jobs("mcp-corpus"), jobs("mcp-corpus-beside")), (1, 1));
    drop((app, server, first, made, kept, next));
    api.stop().await;
}

/// A request that waited too long for the corpus another is making comes again later instead of making one of its own: each such
/// request made a full corpus beside the first, seven at once after an import (2026-12-26), and the API went past its memory limit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_that_waited_out_the_mcp_corpus_does_not_make_another() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let app = server.app.clone();
    let jobs = |name: &str| {
        let live = shrincs_api::memory_watch::status(&app).unwrap();
        live["recent"].as_array().unwrap().iter().chain(live["running"].as_array().unwrap()).filter(|j| j["job"] == name).count()
    };
    let _ = app.heavy_turn("startup").await;
    // The first build is held until the late request has its answer. Only the first: a second build fails the test, not hangs it.
    let (making, release) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicBool::new(false)));
    let (m, r) = (making.clone(), release.clone());
    let _ = app.state.get(MakingHook::default).0.set(Box::new(move |name| if name == "corpus" && m.fetch_add(1, Ordering::SeqCst) == 0 {
        while !r.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(5)) }
    }));
    let first = {
        let (app, reader) = (app.clone(), server.readers[0].clone());
        tokio::task::spawn_blocking(move || shrincs_api::mcp::corpus::corpus(&app.ctx(Db::hold_reader(&reader))).unwrap())
    };
    wait(|| making.load(Ordering::SeqCst) == 1).await;
    let late = {
        let (app, reader) = (app.clone(), server.readers[1].clone());
        tokio::task::spawn_blocking(move || {
            let mut ctx = app.ctx(Db::hold_reader(&reader));
            ctx.waited_out = true;
            shrincs_api::mcp::corpus::corpus(&ctx).map(drop).map_err(|e| format!("{e:?}"))
        })
    };
    let late = late.await.unwrap();
    release.store(true, Ordering::SeqCst);
    assert!(late.as_ref().is_err_and(|e| e.contains("still-building")), "{late:?}");
    let first = first.await.unwrap();
    assert_eq!((making.load(Ordering::SeqCst), jobs("mcp-corpus") + jobs("mcp-corpus-beside")), (1, 1), "one corpus made");
    drop((app, server, first));
    api.stop().await;
}

/// An import keeps the MCP corpus of the content before for the requests meanwhile, and makes the new one at its end, with its turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_import_makes_the_mcp_corpus_anew_at_its_end() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let app = server.app.clone();
    let corpus = {
        let (app, writer) = (app.clone(), server.writer.clone());
        move || shrincs_api::mcp::corpus::corpus(&app.ctx(Db::hold(&writer))).unwrap()
    };
    let jobs = |name: &str| {
        let live = shrincs_api::memory_watch::status(&app).unwrap();
        live["recent"].as_array().unwrap().iter().filter(|j| j["job"] == name).count()
    };
    let _ = app.heavy_turn("startup").await;
    let before = tokio::task::spawn_blocking(corpus.clone()).await.unwrap();
    assert_eq!(jobs("mcp-corpus"), 1);
    // The old corpus is gone before the new one is made: made beside it, the new one was the import's peak.
    let old = Arc::downgrade(&before);
    drop(before);
    let seen = Arc::new(Mutex::new(vec![]));
    let (o, s) = (Arc::new(Mutex::new(old.clone())), seen.clone());
    let _ = app.state.get(MakingHook::default).0.set(Box::new(move |name| if name == "corpus" { s.lock().unwrap().push(o.lock().unwrap().strong_count()) }));
    api.world.publish(B, "TASK-000900");
    api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": B })).await;
    wait(|| jobs("mcp-corpus") == 2).await;
    assert!(app.content.read().repo_root.contains(B));
    assert_eq!(*seen.lock().unwrap(), [0], "one corpus made, after the old one was dropped");
    let after = tokio::task::spawn_blocking(corpus.clone()).await.unwrap();
    assert!(old.upgrade().is_none());
    assert_eq!((jobs("mcp-corpus"), jobs("mcp-corpus-beside")), (2, 0), "the request found the import's corpus");
    drop((app, server, after));
    api.stop().await;
}

/// The corpus an import makes waits for the one before, and its content, to be freed: a request that started before the import holds
/// them, and a build beside them took the API past its memory limit (2026-12-26).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_mcp_corpus_after_an_import_waits_for_the_one_before_to_be_freed() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let app = server.app.clone();
    let corpus = {
        let (app, writer) = (app.clone(), server.writer.clone());
        move || shrincs_api::mcp::corpus::corpus(&app.ctx(Db::hold(&writer))).unwrap()
    };
    let jobs = |name: &str| {
        let live = shrincs_api::memory_watch::status(&app).unwrap();
        live["recent"].as_array().unwrap().iter().filter(|j| j["job"] == name).count()
    };
    let _ = app.heavy_turn("startup").await;
    // A request that started before the import, and still has the corpus of the content before.
    let before = tokio::task::spawn_blocking(corpus.clone()).await.unwrap();
    assert_eq!(jobs("mcp-corpus"), 1);
    let old = Arc::downgrade(&before);
    api.world.publish(B, "TASK-000900");
    api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": B })).await;
    wait(|| app.content.read().repo_root.contains(B)).await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(jobs("mcp-corpus"), 1, "no corpus made while the one before is held");
    drop(before);
    wait(|| jobs("mcp-corpus") == 2).await;
    assert!(old.upgrade().is_none());
    let after = tokio::task::spawn_blocking(corpus.clone()).await.unwrap();
    assert_eq!((jobs("mcp-corpus"), jobs("mcp-corpus-beside")), (2, 0), "the request found the import's corpus");
    drop((app, server, after));
    api.stop().await;
}

/// When the service cannot build a snapshot, the request builds it, without the writer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_fallback_snapshot_takes_no_writer() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    without_a_snapshot(&server).await;
    let _ = server.app.snapshots.get().unwrap().stage.set(Box::new(|stage| if stage == Stage::Read { panic!("no build today") }));
    let busy = Db::hold(&server.writer);
    let r = tokio::time::timeout(Duration::from_secs(8), api.get("/api/v1/snapshot")).await.expect("a snapshot while the writer is busy");
    assert_eq!(r.status(), 200);
    assert!(answer(r).await.1["tasks"].as_array().is_some_and(|t| !t.is_empty()));
    drop(busy);
    drop(server);
    api.stop().await;
}

// ---- clients that go away, and limits ---------------------------------------------------------------------------------------------------

async fn raw(api: &Api, text: &str) -> TcpStream {
    let mut s = TcpStream::connect(api.addr).await.unwrap();
    s.write_all(text.as_bytes()).await.unwrap();
    s
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_that_goes_away() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let claim = |key: &str, task: &str| {
        let body = agent(task).to_string();
        format!("POST /api/v1/leases/claim HTTP/1.1\r\nhost: x\r\nauthorization: Bearer {token}\r\nidempotency-key: {key}\r\ncontent-length: {}\r\n\r\n{body}", body.len())
    };
    // Its handler runs: it ends, and a retry with the same key gets its answer.
    let server = api.server.upgrade().unwrap();
    let busy = Db::hold(&server.writer);
    let gone = raw(&api, &claim("key-of-the-gone", "TASK-000500")).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(gone);
    tokio::time::sleep(Duration::from_millis(50)).await;
    drop(busy);
    wait(|| !api.rows("SELECT 1 FROM leases").is_empty()).await;
    let mut s = raw(&api, &claim("key-of-the-gone", "TASK-000500")).await;
    let mut b = vec![0; 4096];
    let n = s.read(&mut b).await.unwrap();
    let text = String::from_utf8_lossy(&b[..n]).to_lowercase();
    assert!(text.starts_with("http/1.1 200") && text.contains("idempotent-replayed: true"), "{text}");
    // In the middle of its body: nothing happens.
    drop(raw(&api, "POST /api/v1/leases/claim HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{").await);
    tokio::time::sleep(Duration::from_millis(50)).await;
    drop(server);
    assert!(api.stop().await < Duration::from_secs(2));
}

/// More writes than threads wait for the writer. Reads and the health check do not notice, and those whose client leaves before
/// their turn never run.
#[tokio::test(flavor = "multi_thread")]
async fn waiting_writes_take_no_thread_from_reads() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let flows = || api.rows("SELECT COUNT(*) AS n FROM device_flows")[0]["n"].as_i64().unwrap();
    let before = flows();
    let busy = Db::hold(&server.writer);
    let mut open = vec![];
    for _ in 0..300 { open.push(raw(&api, "POST /api/v1/auth/device/start HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n").await) }
    tokio::time::sleep(Duration::from_millis(300)).await;
    for path in ["/api/v1/status", "/healthz"] {
        let t = Instant::now();
        assert_eq!(api.get(path).await.status(), 200);
        assert!(t.elapsed() < Duration::from_millis(500), "{path}: {:?}", t.elapsed());
    }
    drop(open);
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(busy);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let ran = flows() - before;
    assert!(ran <= 128, "{ran} ran"); // Only those that had a thread.
    drop(server);
    api.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_of_a_connection() {
    let mut s = Start::new(0).set("MAX_CONNECTIONS", "3");
    s.parts.idle = Duration::from_millis(600);
    let mut api = s.go().await;
    async fn all(mut s: TcpStream) -> String {
        let mut b = vec![];
        let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut b)).await.expect("the server closes");
        String::from_utf8_lossy(&b).into_owned()
    }
    // Nothing sent, half a header, half a body, and a connection that stays open after its answer.
    let t = Instant::now();
    let (a, b) = (raw(&api, "").await, raw(&api, "GET /healthz HT").await);
    let c = raw(&api, "POST /api/v1/auth/device/poll HTTP/1.1\r\nhost: x\r\ncontent-length: 9\r\n\r\n{").await;
    let fourth = raw(&api, "GET /healthz HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n").await;
    let (a, b, c, fourth) = tokio::join!(all(a), all(b), all(c), all(fourth));
    assert!((500..2500).contains(&t.elapsed().as_millis()), "{:?}", t.elapsed());
    assert!(!a.contains("200") && !b.contains("200") && !c.contains("200"), "{a} {b} {c}");
    assert!(fourth.starts_with("HTTP/1.1 200"), "{fourth}"); // It had to wait for a place.
    let kept = all(raw(&api, "GET /healthz HTTP/1.1\r\nhost: x\r\n\r\n").await).await;
    assert!(kept.starts_with("HTTP/1.1 200"));
    for (request, answer) in [
        ("POST /api/v1/auth/refresh HTTP/1.1\r\nhost: x\r\ncontent-length: 65537\r\n\r\n".to_owned(), "413"), ("POST /internal/events HTTP/1.1\r\nhost: x\r\ncontent-length: 524289\r\n\r\n".to_owned(), "413"),
        // Read by its chunks, and the connection closes: what follows cannot be taken for a request.
        ("POST /x HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\ntransfer-encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n".to_owned(), "404"), ("GET /healthz HTTP/1.1\r\n\r\n".to_owned(), "400"),
        (format!("GET /healthz HTTP/1.1\r\nhost: x\r\nx: {}\r\n\r\n", "a".repeat(20_000)), "431"),
        (format!("POST /api/v1/auth/refresh HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n11170\r\n{}\r\n0\r\n\r\n", " ".repeat(70_000)), "413"),
    ] {
        let got = all(raw(&api, &request).await).await;
        assert!(got.starts_with(&format!("HTTP/1.1 {answer}")), "{} -> {got}", &request[..40]);
    }
    api.stop().await;
}

// ---- shutdown -----------------------------------------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn a_shutdown_cuts_what_has_not_written_and_finishes_what_has_begun() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let poll = api.device().await;
    api.world.silent.store(true, Ordering::SeqCst);
    let (http, base) = (api.http.clone(), format!("http://{}", api.addr));
    let asked = api.outside.requests().len();
    // One waits for GitHub, one for the rest of its body, one for the writer, and one connection does nothing.
    let github = tokio::spawn(http.post(format!("{base}/api/v1/auth/device/poll")).body(json!({ "poll_token": poll }).to_string()).send());
    wait(|| api.outside.requests().len() > asked).await;
    let mut body = raw(&api, "POST /api/v1/auth/device/poll HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{").await;
    let idle = raw(&api, "").await;
    let server = api.server.upgrade().unwrap();
    let busy = Db::hold(&server.writer);
    let claim = tokio::spawn(http.post(format!("{base}/api/v1/leases/claim")).header("authorization", format!("Bearer {token}")).header("idempotency-key", "at-the-end").body(agent("TASK-000500").to_string()).send());
    tokio::time::sleep(Duration::from_millis(200)).await;
    let t = Instant::now();
    api.signal.stop();
    let mut text = vec![];
    body.read_to_end(&mut text).await.unwrap();
    let text = String::from_utf8_lossy(&text);
    assert!(text.starts_with("HTTP/1.1 503") && text.ends_with("{\"error\":\"unavailable\",\"reason\":\"shutting-down\"}"), "{text}");
    assert!(t.elapsed() < Duration::from_secs(1));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!api.end.as_ref().unwrap().is_finished()); // The claim holds it up.
    drop((busy, server));
    assert_eq!(answer(github.await.unwrap().unwrap()).await, (503, json!({ "error": "unavailable", "reason": "request-aborted" })));
    let (status, lease) = answer(claim.await.unwrap().unwrap()).await;
    assert_eq!(status, 200, "{lease}");
    assert!(api.end.take().unwrap().await.unwrap().unwrap());
    assert!(t.elapsed() < Duration::from_secs(3));
    drop(idle);
    assert_eq!(api.alerts(), [""; 0]);
    let db = open_db(Some(&api.tmp.join("api.sqlite"))).unwrap();
    let state = Db::hold(&db).all::<(String, i64)>("SELECT l.state, (SELECT COUNT(*) FROM device_flows WHERE done = 0) FROM leases l", []).unwrap();
    assert_eq!(state, [("active".to_owned(), 1)]);
}

/// An import in the middle of its transaction ends, whole, before the database closes.
/// A shutdown during the upload of an MCP call is answered in the form of MCP.
#[tokio::test(flavor = "multi_thread")]
async fn a_shutdown_during_an_mcp_upload() {
    let mut api = Start::new(0).go().await;
    let mut open = raw(&api, "POST /api/v1/mcp HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-length: 100\r\n\r\n{").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    api.stop().await;
    let mut text = String::new();
    open.read_to_string(&mut text).await.unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let body: Value = serde_json::from_str(body).unwrap();
    assert!(head.starts_with("HTTP/1.1 503"), "{text}");
    assert_eq!((&body["jsonrpc"], &body["id"], &body["error"]["code"], &body["error"]["message"]), (&json!("2.0"), &Value::Null, &json!(-32000), &json!("unavailable: shutting-down")), "{text}");
}

/// The server closes while a snapshot is compressed that has an audit entry to write afterwards: it writes nothing and does not panic.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shutdown_during_a_snapshot() {
    static PANICS: AtomicUsize = AtomicUsize::new(0);
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |p| { if std::thread::current().name() == Some("snapshot") { PANICS.fetch_add(1, Ordering::SeqCst); } before(p) }));
    let mut api = Start::new(0).go().await;
    api.sign_in().await;
    let server = api.server.upgrade().unwrap();
    without_a_snapshot(&server).await;
    server.writer.lock().execute(
        "INSERT INTO controls (scope, value, reason, by, at) SELECT 'throughput:' || MAX(id), '{\"profile\":\"earned-proven\",\"expires\":\"2026-01-01T00:00:00.000Z\",\"reason\":\"r\",\"by\":\"u1\"}', 'r', 'u1', '2025-12-30T00:00:00.000Z' FROM people", [],
    ).unwrap();
    let (go, held, app) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)), server.app.clone());
    let (g, h, _release) = (go.clone(), held.clone(), Release(go.clone()));
    let _ = app.snapshots.get().unwrap().stage.set(Box::new(move |stage| if stage == Stage::Compress {
        h.store(true, Ordering::SeqCst);
        while !g.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(5)) }
    }));
    drop(server);
    let asked = tokio::spawn(api.request(Method::GET, "/api/v1/snapshot", None, None).send());
    wait(|| held.load(Ordering::SeqCst)).await;
    api.stop().await;
    assert_eq!(asked.await.unwrap().unwrap().status(), 503);
    assert_eq!(api.alerts(), [""; 0]);
    go.store(true, Ordering::SeqCst);
    // The build ends by letting go of the app: this test holds one, the server forgot one.
    wait(|| !app.snapshots.get().unwrap().is_building()).await;
    assert_eq!(PANICS.load(Ordering::SeqCst), 0);
    let db = open_db(Some(&api.tmp.join("api.sqlite"))).unwrap();
    assert_eq!(Db::hold(&db).count("SELECT COUNT(*) FROM audit WHERE op = 'throughput.expire'", []).unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shutdown_waits_for_an_import_under_way() {
    let s = Start::new(0);
    let mut api = s.ready(|s| slow_import(s, 1500)).await;
    api.world.publish(B, "TASK-000900");
    api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": B })).await;
    wait(|| api.server.upgrade().unwrap().writer.is_locked()).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    api.stop().await;
    assert_eq!(api.alerts(), [""; 0]);
    let db = open_db(Some(&api.tmp.join("api.sqlite"))).unwrap();
    assert_eq!(Db::hold(&db).count("SELECT COUNT(*) FROM tasks WHERE id = 'TASK-000900'", []).unwrap(), 1);
    assert_eq!(std::fs::read_link(api.tmp.join("state/current")).unwrap(), Path::new(B));
}

/// A handler that does not end in time: the process may go, and the database stays open for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_stuck_handler_is_left_behind() {
    let mut api = Start::new(0).go().await;
    let server = api.server.upgrade().unwrap();
    let busy = Db::hold(&server.writer);
    let _stuck = raw(&api, "POST /api/v1/auth/device/start HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let t = Instant::now();
    api.signal.stop();
    assert_eq!(api.end.take().unwrap().await.unwrap(), Ok(false));
    assert!((8..15).contains(&t.elapsed().as_secs()), "{:?}", t.elapsed());
    assert_eq!(api.alerts()[0], "ALERT api-shutdown-failed: http drain timed out");
    drop(busy);
}

/// The binary itself: the signal handlers, a kept connection, a body that never comes, and the exit code.
#[tokio::test(flavor = "multi_thread")]
async fn the_binary_exits_on_sigterm() {
    let s = Start::new(0);
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_shrincs-api")).env_clear().envs(&s.env).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut out = tokio::io::BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    while !line.starts_with("task api listening on 127.0.0.1:") {
        line.clear();
        assert!(tokio::io::AsyncBufReadExt::read_line(&mut out, &mut line).await.unwrap() > 0);
    }
    let port: u16 = line.trim().rsplit(':').next().unwrap().parse().unwrap();
    let mut kept = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    for _ in 0..2 {
        kept.write_all(b"GET /healthz HTTP/1.1\r\nhost: x\r\n\r\n").await.unwrap();
        let mut b = [0; 500];
        let n = kept.read(&mut b).await.unwrap();
        assert!(b[..n].starts_with(b"HTTP/1.1 200") && b[..n].ends_with(b"{\"ok\":true}\n"));
    }
    kept.write_all(b"POST /api/v1/auth/device/poll HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{").await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (t, pid) = (Instant::now(), child.id().unwrap().to_string());
    for _ in 0..2 {
        assert!(std::process::Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    }
    assert_eq!(child.wait().await.unwrap().code(), Some(0));
    assert!(t.elapsed() < Duration::from_secs(8));
    let mut rest = String::new();
    out.read_to_string(&mut rest).await.unwrap();
    assert!(rest.contains("task api shutting down (SIGTERM)") && !rest.contains("ALERT"), "{rest}");
    // A configuration that would reach the world does not start.
    let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_shrincs-api")).env_clear().envs(&s.env).env("GITHUB_API_BASE", "https://api.github.com").output().await.unwrap();
    assert_eq!((out.status.code(), String::from_utf8_lossy(&out.stderr).trim()), (Some(1), "task api failed to start: GITHUB_API_BASE is not on 127.0.0.1: set ALLOW_REAL_CLIENTS=1 to allow that"));
}

/// The state of a database file and of the content directory at this moment, as the end of the process leaves them.
fn as_if_killed(from: &Temp) -> Temp {
    let to = Temp::new();
    for f in std::fs::read_dir(&from.0).unwrap().flatten().map(|f| f.file_name()) {
        assert!(std::process::Command::new("cp").arg("-a").arg(from.0.join(&f)).arg(&to.0).status().unwrap().success());
    }
    to
}

/// An import's task rows and its content are one transaction. Until its COMMIT everybody reads the rows and the content of before,
/// every write waits for it, also that of an operator's command in another process, and a process that ends leaves nothing of it.
/// Synthesis and settlement follow it, each in a transaction of its own (#132717), so a payment shows up shortly after the import.
#[tokio::test(flavor = "multi_thread")]
async fn an_import_is_one_transaction() {
    const OLD: &str = "Curate concept nodes for one-time signatures";
    let (inside, go) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let s = settled();
    std::fs::write(s.tmp.join("rel/content/tasks/TASK-000002.md"), std::fs::read_to_string(common::fixture().join("tasks/TASK-000002.md")).unwrap()).unwrap();
    let (i, g) = (inside.clone(), go.clone());
    // All rows of the import are written when its entry in the audit log is: there it stops.
    let api = Arc::new(s.ready(move |s| {
        let (i, g) = (i.clone(), g.clone());
        let c = s.writer.lock();
        c.create_scalar_function("hold", 0, rusqlite::functions::FunctionFlags::SQLITE_UTF8, move |_| {
            i.store(true, Ordering::SeqCst);
            while !g.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(5)) }
            Ok(1)
        }).unwrap();
        c.execute_batch("CREATE TEMP TRIGGER held BEFORE INSERT ON main.audit WHEN NEW.op = 'content.sync' AND NEW.new_state = 'imported' BEGIN SELECT hold(); END").unwrap();
    }).await);
    let token = api.sign_in().await;
    let (status, body) = api.post("/api/v1/leases/claim", Some(&token), agent("TASK-000002")).await;
    assert_eq!(status, 200, "{body}");
    let lease = body["lease"]["id"].as_str().unwrap().to_owned();
    let posted = "SELECT COUNT(*) AS n FROM ledger";
    assert_eq!(api.rows(posted), [json!({ "n": 0 })]);

    // New content: the task under that lease has another title, there is one more, and the first sync pays for the findings.
    let t = Temp::new();
    let tree = t.join("tree");
    common::copy(&api.tmp.join("rel/content"), &tree);
    let text = std::fs::read_to_string(tree.join("tasks/TASK-000002.md")).unwrap();
    assert!(text.contains(OLD));
    std::fs::write(tree.join("tasks/TASK-000002.md"), text.replace(OLD, "Another title")).unwrap();
    std::fs::write(tree.join("tasks/TASK-000950.md"), text.replace("TASK-000002", "TASK-000950").replace(OLD, "One more")).unwrap();
    let tar = common::tar_of(&tree, &format!("o-r-{}", &B[..7]));
    *api.world.main.lock().unwrap() = Some((B.into(), tar.clone()));
    assert_eq!(api.event(json!({ "type": "push", "ref": "refs/heads/main", "after": B })).await.0, 200);
    wait(|| inside.load(Ordering::SeqCst)).await;

    // Readers: the rows and the content of before.
    let (_, seen) = answer(api.get("/api/v1/tasks/TASK-000002").await).await;
    assert_eq!(seen["title"], OLD);
    assert_eq!(api.get("/api/v1/tasks/TASK-000950").await.status(), 404);
    assert!(!api.server.upgrade().unwrap().app.content.read().repo_root.contains(B));
    // Writers: a note on the lease of the task that the import has changed, and a pause from another process.
    let note = tokio::spawn({
        let (api, token, lease) = (api.clone(), token.clone(), lease.clone());
        async move { api.post(&format!("/api/v1/leases/{lease}/notes"), Some(&token), json!({ "type": "progress", "text": "Written while an import holds the writer." })).await }
    });
    let file = api.tmp.join("api.sqlite");
    let pause = tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(file).unwrap();
        c.busy_timeout(Duration::from_secs(90)).unwrap();
        c.execute_batch("BEGIN IMMEDIATE; INSERT INTO advisory (kind, object, at) VALUES ('pause', 'x', (SELECT COUNT(*) FROM audit WHERE op = 'content.sync')); COMMIT").unwrap();
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!note.is_finished() && !pause.is_finished());
    // The process ends here.
    let killed = as_if_killed(&api.tmp);

    go.store(true, Ordering::SeqCst);
    let (status, body) = note.await.unwrap();
    assert_eq!(status, 200, "{body}");
    pause.await.unwrap();
    assert_eq!(api.rows("SELECT title FROM tasks WHERE id IN ('TASK-000002', 'TASK-000950') ORDER BY id"), [json!({ "title": "Another title" }), json!({ "title": "One more" })]);
    // Both came after the whole import, and lost nothing: the pause counted its entry.
    assert_eq!(api.rows("SELECT (SELECT COUNT(*) FROM notes) AS notes, (SELECT at FROM advisory WHERE kind = 'pause') AS imports"), [json!({ "notes": 1, "imports": "1" })]);
    assert_eq!(api.rows("SELECT state FROM leases"), [json!({ "state": "active" })]);
    // The settlement follows the import in a writer hold of its own.
    wait(|| api.rows(posted)[0]["n"].as_i64().unwrap() > 0).await;
    let paid = api.rows(posted);
    assert_eq!(api.alerts(), [""; 0]);
    Arc::into_inner(api).unwrap().stop().await;

    // What the killed process left: nothing of the import. The next one starts with it and does the import again.
    {
        let db = open_db(Some(&killed.join("api.sqlite"))).unwrap();
        let db = Db::hold(&db);
        assert_eq!(db.all::<String>("PRAGMA integrity_check", []).unwrap(), ["ok"]);
        assert_eq!(db.all::<String>("SELECT title FROM tasks WHERE id IN ('TASK-000002', 'TASK-000950')", []).unwrap(), [OLD]);
        assert_eq!((db.count(posted, []).unwrap(), db.count("SELECT COUNT(*) FROM audit WHERE op = 'content.sync'", []).unwrap()), (0, 0));
        assert!(!killed.join("state/current").exists());
    }
    let mut s = Start::new(0);
    (s.env, s.tmp) = (environment(&killed), killed);
    *s.world.main.lock().unwrap() = Some((B.into(), tar));
    let mut api = s.go().await;
    wait(|| !api.rows("SELECT 1 FROM audit WHERE op = 'content.sync' AND new_state = 'imported'").is_empty()).await;
    assert_eq!(api.rows("SELECT title FROM tasks WHERE id = 'TASK-000950'"), [json!({ "title": "One more" })]);
    wait(|| api.rows(posted) == paid).await;
    assert_eq!((api.rows(posted), api.rows("SELECT state FROM leases")), (paid, vec![json!({ "state": "active" })]));
    api.stop().await;
}

/// Issue #59497: default socket IDLE timeout (55 s) stays strictly below CloudFront's 60 s origin_read_timeout
/// while leaving ample headroom above the single 20 s pre-execution wait budget (`turns::PATIENCE`), and
/// `POST /api/v1/leases/next` delivers complete JSON bodies without mid-body truncation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn default_idle_leaves_headroom_for_assign_responses_without_truncation() {
    let parts = Parts::default();
    assert_eq!(parts.idle, Duration::from_secs(55));
    assert!(parts.idle > shrincs_api::turns::PATIENCE * 2);
    assert!(parts.idle < Duration::from_secs(60));

    let mut api = Start::new(0).go().await;
    let token = api.sign_in().await;
    let resp = api
        .http
        .post(format!("http://{}/api/v1/leases/next", api.addr))
        .bearer_auth(&token)
        .header("idempotency-key", "assign-complete-body-59497")
        .header("content-type", "application/json")
        .body(json!({ "agent": { "tool": "cc", "model": "acme/m1", "autonomy": "supervised", "operator_reviewed": true, "protocol_version": "0.3.10" } }).to_string())
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let declared_len = resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<usize>().ok());
    let bytes = resp.bytes().await.unwrap();
    if let Some(len) = declared_len {
        assert_eq!(bytes.len(), len, "response body truncated relative to content-length");
    }
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status, 200, "{body}");
    assert!(body["lease"]["id"].is_string() && body["task"]["id"].is_string(), "{body}");
    api.stop().await;
}

/// Durable sealed device-poll recovery across HTTP server restarts:
/// 1) transient viewer 503 persists sealed `exchange_enc` and completes after restart without re-exchanging `device_code`;
/// 2) completed sign-in persists sealed `replay_enc` and returns identical 200 payload after restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn device_poll_recovers_across_restart_after_viewer_503_and_after_completion() {
    let s1 = Start::new(0);
    s1.world.fail_graphql.store(true, Ordering::SeqCst);
    let mut api1 = s1.go().await;
    let poll_token = api1.device().await;
    let (code1, body1) = api1.post("/api/v1/auth/device/poll", None, json!({ "poll_token": poll_token })).await;
    assert_eq!(code1, 503, "{body1}");
    assert_eq!(api1.world.exchanges.load(Ordering::SeqCst), 1);
    let after_503 = as_if_killed(&api1.tmp);
    api1.stop().await;

    // Restart server #2 against the same SQLite DB with GraphQL healthy: completes without calling /login/oauth/access_token.
    let mut s2 = Start::new(0);
    (s2.env, s2.tmp) = (environment(&after_503), after_503);
    let mut api2 = s2.go().await;
    let (code2, body2) = api2.post("/api/v1/auth/device/poll", None, json!({ "poll_token": poll_token })).await;
    assert_eq!(code2, 200, "{body2}");
    assert_eq!(body2["status"], json!("ok"));
    assert_eq!(api2.world.exchanges.load(Ordering::SeqCst), 0, "must reuse sealed exchange_enc across restart");
    let after_ok = as_if_killed(&api2.tmp);
    api2.stop().await;

    // Restart server #3 against the same SQLite DB: replaying the completed poll returns the identical 200 payload.
    let mut s3 = Start::new(0);
    (s3.env, s3.tmp) = (environment(&after_ok), after_ok);
    let mut api3 = s3.go().await;
    let (code3, body3) = api3.post("/api/v1/auth/device/poll", None, json!({ "poll_token": poll_token })).await;
    assert_eq!(code3, 200, "{body3}");
    assert_eq!(body3, body2);
    assert_eq!(api3.world.exchanges.load(Ordering::SeqCst), 0);
    api3.stop().await;
}

/// Reader-planned sweep releases the writer mutex during off-lock reader planning so concurrent HTTP writes
/// proceed without waiting, and `Db::released_duration()` excludes off-lock reader time from writer-hold duration.
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn reader_planned_sweep_does_not_block_http_writes_and_excludes_released_duration() {
    let mut api = Start::new(1).go().await;
    let token = api.sign_in().await;
    let server = api.server.upgrade().unwrap();

    let in_reader = Arc::new(AtomicBool::new(false));
    let release_reader = Arc::new(AtomicBool::new(false));
    let (ir, rr, _guard) = (in_reader.clone(), release_reader.clone(), Release(release_reader.clone()));
    let srv_sweep = server.clone();
    let sweep_task = tokio::task::spawn_blocking(move || {
        let db = Db::hold(&srv_sweep.writer);
        let ctx = srv_sweep.app.ctx(db);
        let started = Instant::now();
        let make_reader = || {
            ir.store(true, Ordering::SeqCst);
            while !rr.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5));
            }
            Db::hold_reader(&srv_sweep.readers[0])
        };
        shrincs_api::leases::sweep_with_reader(&ctx, ctx.now(), Some("srv-nonblocking-sweep"), Some(&make_reader)).unwrap();
        let released = ctx.db.released_duration();
        let total = started.elapsed();
        drop(ctx);
        (total, released)
    });

    // Wait until sweep is inside `Db::released()` on its reader planning callback.
    wait(|| in_reader.load(Ordering::SeqCst)).await;
    // Sleep 250ms while sweep is off-lock, and execute a real HTTP write concurrently!
    tokio::time::sleep(Duration::from_millis(250)).await;
    let write_started = Instant::now();
    let (status, body) = api.post("/api/v1/leases/claim", Some(&token), agent("TASK-000500")).await;
    assert_eq!(status, 200, "HTTP write must complete while sweep is in reader planning: {body}");
    assert!(write_started.elapsed() < Duration::from_secs(2), "HTTP write must not wait on reader-planning sweep");

    // Let the sweep finish and verify `released_duration()` excluded the ~250ms off-lock wait.
    release_reader.store(true, Ordering::SeqCst);
    let (total, released) = sweep_task.await.unwrap();
    let writer_held = total.saturating_sub(released);
    assert!(
        released >= Duration::from_millis(200),
        "released_duration should record off-lock reader time: total={total:?} released={released:?}",
    );
    assert!(
        writer_held < released,
        "actual writer_held ({writer_held:?}) should be strictly smaller than released reader time ({released:?})",
    );

    drop(server);
    api.stop().await;
}
