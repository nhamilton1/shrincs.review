//! The application and one request's view of it.
//!
//! - `App` lives as long as the process: configuration, the content in force, outbound dependencies and everything
//!   TypeScript keeps in module variables or closures.
//! - `Ctx` lives as long as one request (or one background job): the content as it was when the request began, and the
//!   database connection it holds. Handlers take `&Ctx` where TypeScript takes `ctx`.
use crate::{
    app::SnapshotCache, checker::{loader, minisign::MinisignKey, model::{GovernanceRoster, RepoContent}, policy::Policy}, db::Db, http_boundary::WAITS, js, latch::Latch, ratelimit::{RateLimiter, WorkBudgets}, snapshot_service::SnapshotService,
    util::{ApiError, Category, Error, Ms, Res, base64url, hex},
};
use parking_lot::{Condvar, Mutex, RwLock};
use serde::Deserialize;
use serde_json::Value;
use std::{any::{Any, TypeId}, cell::RefCell, collections::HashMap, rc::Rc, sync::{Arc, OnceLock, Weak}, thread::ThreadId, time::Instant};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiConfig {
    pub site_origin: String,
    pub api_base: String,
    pub protocol_version: String,
    pub content_repo: String,
    /// File name of the eligibility exception issue form in .github/ISSUE_TEMPLATE/ (ADR 0019).
    pub exception_template: String,
    /// Isolated-runner jobs per identity per UTC day (ADR 4006).
    pub job_quota_per_day: i64,
    /// Maintainer browser sign-in freshness for admin mutations (01 §6.1).
    pub maintainer_fresh_minutes: i64,
    /// Lifetime of an orchestrator per-run credential.
    pub orchestrator_run_minutes: i64,
    pub minisign_pubkey: Option<String>,
    /// Protocol signing keys from protocol/signing-keys.json (ADR 0028); minisign_pubkey is added if missing.
    pub minisign_keys: Vec<MinisignKey>,
    /// Serve POST /api/v1/admin/control and GET /api/v1/admin/controls over HTTP (ADR 0030).
    pub admin_http_controls: bool,
    /// Runner fleet attestation mode: `"quarantine"` (default) records & displays attestations without auto-clearing
    /// `prover-verified` or `unverified_execution` provisional gates; `"live"` enables automatic closed-loop clearance.
    pub runner_fleet_mode: String,
}

impl Default for ApiConfig {
    fn default() -> ApiConfig {
        ApiConfig {
            site_origin: "https://shrincs.review".into(),
            api_base: "https://shrincs.review/api/v1".into(),
            protocol_version: "0.3.10".into(),
            content_repo: "shrincsnet/shrincs.review".into(),
            exception_template: "eligibility-exception.yml".into(),
            job_quota_per_day: 5,
            maintainer_fresh_minutes: 15,
            orchestrator_run_minutes: 60,
            minisign_pubkey: None,
            minisign_keys: vec![],
            admin_http_controls: false,
            runner_fleet_mode: "quarantine".into(),
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiSecrets {
    /// Core-tier shared HMAC key for /internal/* (03 §2.3 A).
    pub internal_hmac_key: String,
    /// Optional LLM-tier HMAC key for auto-reviewer and orchestrator.
    pub internal_hmac_key_llm: Option<String>,
    /// Optional Mirror-tier HMAC key for mirror-feedback-translator and mirror-sync.
    pub internal_hmac_key_mirror: Option<String>,
    /// Key for keyed hashes of source addresses (REQ-1318).
    pub address_hash_key: String,
    /// Key signing requests queued for the bot (accept-answer, REQ-1005).
    pub bot_request_key: String,
}

/// Which optional parts are wired, and the settings of automatic review.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Flags {
    /// `{ functionName, model, limits, maxInFlight }`, or None when automatic review is off.
    pub auto_review: Option<Value>,
    pub auto_review_gate: bool,
    /// Why `issue_filer` is off: "disabled" | "unconfigured".
    pub issue_filer_absence: Option<String>,
    pub issue_filer: bool,
    /// Whether the issue filer has the optional `searchOpenIssues`. The real one has; a trace does not say.
    pub issue_filer_searches_labels: bool,
    pub content_sync: bool,
    pub pull_reader: bool,
    /// ISO time of the start of the process.
    pub started_at: String,
}

/// What a content sync replaces as one unit.
#[derive(Clone)]
pub struct Content {
    pub policy: Arc<Policy>,
    pub governance: Arc<GovernanceRoster>,
    /// Last imported checkout of main (work packets embed subject files from it).
    pub repo: Option<Arc<RepoContent>>,
    pub repo_root: Arc<str>,
}

/// Frees replaced content on a thread of its own. The last reference to a checkout's records takes a second or more to free
/// (4 GB of them in production), and whoever puts new content in force holds the writer meanwhile.
fn drop_later(old: Content) {
    if let Err(e) = std::thread::Builder::new().name("content-drop".into()).spawn(move || drop(old)) {
        // The closure, and the content in it, is freed here.
        drop(e);
    }
}

/// A heavy background job's turn (`App::heavy_turn`), until dropped.
#[must_use = "the turn ends when it is dropped"]
pub struct HeavyTurn {
    // Dropped in this order: the job's end is recorded before the next job can start, and those waiting for the end are told after
    // the turn is free.
    _job: crate::memory_watch::HeavyJob,
    _permit: Option<tokio::sync::OwnedSemaphorePermit>,
    _ended: TurnEnded,
}

/// The heavy jobs' turn: one permit, and a latch that opens when the turn of whoever has it ends.
struct HeavyGate {
    permits: Arc<tokio::sync::Semaphore>,
    ended: Mutex<Arc<Latch>>,
}

/// Opens the gate's latch, and puts a new one in its place for the next turn.
struct TurnEnded(Arc<HeavyGate>);
impl Drop for TurnEnded {
    fn drop(&mut self) {
        let ended = std::mem::take(&mut *self.0.ended.lock());
        ended.open();
    }
}

/// The clock and the random sources. The replay answers all three from the trace.
pub trait Host: Send + Sync {
    fn now(&self) -> Ms;
    /// `Math.random()`: dispatch choice and jitter.
    fn random(&self) -> f64;
    /// `crypto.randomBytes(n)`.
    fn random_bytes(&self, n: usize) -> Vec<u8>;
    /// `process.memoryUsage()` for the live status.
    fn memory(&self) -> Memory {
        Memory::of_process()
    }
}

/// Bytes: resident memory, heap in use, and heap. Rust has no JavaScript heap: both heap values are the anonymous resident memory.
#[derive(Clone, Copy, Debug, Default)]
pub struct Memory {
    pub rss: f64,
    pub heap_used: f64,
    pub heap_total: f64,
}

impl Memory {
    fn of_process() -> Memory {
        let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let field = |name: &str| status.lines().find_map(|l| l.strip_prefix(name)?.trim().strip_suffix(" kB")?.parse::<f64>().ok()).unwrap_or(0.0) * 1024.0;
        Memory { rss: field("VmRSS:"), heap_used: field("RssAnon:"), heap_total: field("RssAnon:") }
    }
}

/// A failed outbound call.
pub enum CallError {
    /// The dependency threw an `ApiError`.
    Api(ApiError),
    /// Any other error, with its own fields: `{ name, message, code, $metadata, ... }`.
    /// Leave out `message` when a field of the error could not be read: the caller must not guess what it means.
    Other(Value),
    /// No answer came while the caller was willing to wait.
    Pending,
    /// The server has no client for this dependency yet.
    NotPorted(&'static str),
}

/// Everything outside the process: `dep` and `function` are the names in the TypeScript interfaces (`github`
/// `fetchViewer`). Arguments and result are JSON as in the recording of tests/replay; dates are ISO strings. Typed wrappers live beside the
/// code that uses them (github.rs).
pub trait Outbound: Send + Sync {
    fn call(&self, dep: &str, function: &str, args: &[Value]) -> Result<Value, CallError>;
    /// The same with a time after which the caller has no use for an answer: the client then gives `CallError::Pending`.
    fn call_until(&self, dep: &str, function: &str, args: &[Value], _deadline: Instant) -> Result<Value, CallError> {
        self.call(dep, function, args)
    }
}

/// Reads a content checkout. The server reads the disk (`DiskLoader`); the replay serves what the recorded step loaded.
pub trait Loader: Send + Sync {
    fn repo(&self, root: &str) -> Res<Arc<RepoContent>>;
    fn governance(&self, root: &str) -> Res<Arc<GovernanceRoster>>;
    fn policy(&self, root: &str) -> Res<Arc<Policy>>;
}

pub struct DiskLoader;
impl Loader for DiskLoader {
    fn repo(&self, root: &str) -> Res<Arc<RepoContent>> {
        loader::load_repo(root.as_ref()).map(Arc::new).map_err(Error::Internal)
    }
    fn governance(&self, root: &str) -> Res<Arc<GovernanceRoster>> {
        loader::load_governance(root.as_ref()).map(Arc::new).map_err(Error::Internal)
    }
    fn policy(&self, root: &str) -> Res<Arc<Policy>> {
        loader::load_policy(root.as_ref()).map(Arc::new).map_err(Error::Internal)
    }
}

enum SlotState {
    Empty,
    Building(ThreadId),
    Ready(Arc<dyn Any + Send + Sync>),
}

struct Slot {
    state: Mutex<SlotState>,
    ready: Condvar,
}

impl Default for Slot {
    fn default() -> Self {
        Self { state: Mutex::new(SlotState::Empty), ready: Condvar::new() }
    }
}

/// Values kept per type: the counterpart of the `WeakMap` caches. Wrap `T` in a type of your module, so that two modules
/// never share an entry.
#[derive(Default)]
pub struct Memo {
    slots: Mutex<HashMap<TypeId, Arc<Slot>>>,
}

impl Memo {
    fn slot_for(&self, id: TypeId) -> Arc<Slot> {
        self.slots.lock().entry(id).or_default().clone()
    }

    /// The value of type `T`, made once on first use (single-flight across threads). `make` runs without any lock,
    /// so it may use other entries. Same-thread same-type recursion returns an uncached value instead of deadlocking.
    pub fn get<T: Send + Sync + 'static>(&self, make: impl FnOnce() -> T) -> Arc<T> {
        self.try_get(|| Ok(make())).expect("infallible Memo::get builder")
    }

    /// Fallible single-flight version of [`Memo::get`]. Errors and panics are never cached, and wake waiting threads.
    pub fn try_get<T: Send + Sync + 'static>(&self, make: impl FnOnce() -> Res<T>) -> Res<Arc<T>> {
        struct BuildGuard<'a> {
            slot: &'a Slot,
            me: ThreadId,
            armed: bool,
        }
        impl Drop for BuildGuard<'_> {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                let mut guard = self.slot.state.lock();
                if matches!(&*guard, SlotState::Building(owner) if *owner == self.me) {
                    *guard = SlotState::Empty;
                    self.slot.ready.notify_all();
                }
            }
        }

        let slot = self.slot_for(TypeId::of::<T>());
        let me = std::thread::current().id();
        {
            let mut guard = slot.state.lock();
            loop {
                match &*guard {
                    SlotState::Ready(v) => {
                        let v = v.clone();
                        drop(guard);
                        return Ok(v.downcast().unwrap());
                    }
                    SlotState::Building(owner) if *owner == me => {
                        // Same-thread same-type recursion: compute uncached outside the lock to prevent deadlock.
                        drop(guard);
                        return Ok(Arc::new(make()?));
                    }
                    SlotState::Building(_) => {
                        slot.ready.wait(&mut guard);
                    }
                    SlotState::Empty => {
                        *guard = SlotState::Building(me);
                        break;
                    }
                }
            }
        }
        let mut build_guard = BuildGuard { slot: &slot, me, armed: true };
        let built: Arc<dyn Any + Send + Sync> = Arc::new(make()?);
        let winner = {
            let mut guard = slot.state.lock();
            build_guard.armed = false;
            match &*guard {
                SlotState::Ready(existing) => existing.clone(),
                _ => {
                    *guard = SlotState::Ready(built.clone());
                    slot.ready.notify_all();
                    built.clone()
                }
            }
        };
        drop(built);
        Ok(winner.downcast().unwrap())
    }

    /// The value if it was made or set before. Never blocks while another thread is building.
    pub fn peek<T: Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        let slot = self.slots.lock().get(&TypeId::of::<T>()).cloned()?;
        let guard = slot.state.lock();
        match &*guard {
            SlotState::Ready(v) => Some(v.clone().downcast().unwrap()),
            SlotState::Empty | SlotState::Building(_) => None,
        }
    }

    pub fn set<T: Send + Sync + 'static>(&self, v: T) {
        let slot = self.slot_for(TypeId::of::<T>());
        let next = SlotState::Ready(Arc::new(v));
        let old = {
            let mut guard = slot.state.lock();
            let prev = std::mem::replace(&mut *guard, next);
            slot.ready.notify_all();
            prev
        };
        drop(old);
    }
}

/// Values that contexts on several threads make once, when all of them see the same state at the same instant: whoever needs one first
/// reads it, and the others wait. A context has it in its `memo`.
#[derive(Clone, Default)]
pub struct Together(Arc<Memo>);
struct Once<T>(Mutex<Option<Arc<T>>>);

/// How new content and its rows come into force together for readers, although COMMIT takes the time of a disk write and nobody
/// waits for it: the new content is announced before COMMIT, with a row that only its transaction writes. A reader that begins
/// meanwhile looks for that row.
#[derive(Default)]
struct Publication {
    /// Counts the changes of `App::content` made here.
    generation: u64,
    /// The content whose COMMIT is under way, and the `seq` of its `content.sync` audit entry.
    next: Option<(Content, i64)>,
}

pub struct App {
    pub host: Box<dyn Host>,
    pub outbound: Box<dyn Outbound>,
    pub loader: Box<dyn Loader>,
    pub config: RwLock<Arc<ApiConfig>>,
    pub secrets: RwLock<Arc<ApiSecrets>>,
    pub flags: RwLock<Arc<Flags>>,
    pub content: RwLock<Content>,
    publication: Mutex<Publication>,
    /// Buckets of signed-in people and sign-in, shared by HTTP and MCP.
    pub limiter: Mutex<RateLimiter>,
    /// Buckets of addresses.
    pub ip_limiter: Mutex<RateLimiter>,
    /// Anonymous MCP working-time allowances, bounded and keyed by caller address.
    pub mcp_work: Mutex<WorkBudgets>,
    pub cache: Mutex<SnapshotCache>,
    write_overload: Mutex<WriteOverloadState>,
    turns: OnceLock<Weak<crate::turns::Turns>>,
    /// How long each kind of work held the writer, and how long HTTP writes waited for it, over the last five minutes.
    writer_holds: Mutex<WriterHolds>,
    /// Memory around heavy jobs (`memory_watch`). Set by the server only.
    pub(crate) memory_watch: OnceLock<Arc<crate::memory_watch::MemoryWatch>>,
    /// Heavy jobs take turns (`heavy_turn`).
    heavy: Arc<HeavyGate>,
    /// Set when snapshots are built beside the requests (`readWorkers`), as in production.
    pub snapshots: OnceLock<SnapshotService>,
    /// State of one module, by type: `ctx.app.state.get(|| Mutex::new(Replays::default()))`.
    pub state: Memo,
}

const OVERLOAD_RING_SECS: usize = 300;

#[derive(Clone, Copy, Debug)]
pub(crate) struct WriteOverloadStats {
    pub since: Option<Ms>,
    pub until: Option<Ms>,
    pub refusals: u64,
    pub refusals_1m: u64,
    pub refusals_5m: u64,
    pub retry_after: f64,
    pub waiting: usize,
    pub saturated: bool,
}

struct WriteBurst {
    since: Ms,
    until: Ms,
    refusals: u64,
    retry_after: f64,
}

struct WriteOverloadState {
    active: Option<WriteBurst>,
    buckets: [u32; OVERLOAD_RING_SECS],
    last_sec: i64,
    initialized: bool,
}

impl Default for WriteOverloadState {
    fn default() -> Self {
        Self {
            active: None,
            buckets: [0; OVERLOAD_RING_SECS],
            last_sec: 0,
            initialized: false,
        }
    }
}

impl WriteOverloadState {
    fn advance(&mut self, sec: i64) {
        if !self.initialized {
            self.last_sec = sec;
            self.initialized = true;
            return;
        }
        if sec < self.last_sec {
            self.buckets = [0; OVERLOAD_RING_SECS];
            self.last_sec = sec;
            return;
        }
        let delta = sec - self.last_sec;
        if delta >= OVERLOAD_RING_SECS as i64 {
            self.buckets = [0; OVERLOAD_RING_SECS];
        } else if delta > 0 {
            for step in 1..=delta {
                let idx = (self.last_sec + step).rem_euclid(OVERLOAD_RING_SECS as i64) as usize;
                self.buckets[idx] = 0;
            }
        }
        self.last_sec = sec;
    }

    fn sum_window(&self, sec: i64, window_secs: usize) -> u64 {
        if !self.initialized || sec < self.last_sec {
            return 0;
        }
        let delta = sec - self.last_sec;
        if delta >= window_secs as i64 {
            return 0;
        }
        let valid = window_secs - delta as usize;
        let mut total = 0u64;
        for offset in 0..valid {
            let idx = (self.last_sec - offset as i64).rem_euclid(OVERLOAD_RING_SECS as i64) as usize;
            total += u64::from(self.buckets[idx]);
        }
        total
    }
}

const HOLD_RING_SECS: usize = 300;
/// Labels shown per window in `writer_hold_stats`, largest total first.
const WRITER_TOP: usize = 12;

/// Holds of one label: how many, how long in all, and the longest.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub(crate) struct HoldAgg {
    pub count: u64,
    pub total_ms: u64,
    pub max_ms: u64,
}

impl HoldAgg {
    fn add(&mut self, ms: u64) {
        self.count += 1;
        self.total_ms = self.total_ms.saturating_add(ms);
        self.max_ms = self.max_ms.max(ms);
    }

    fn merge(&mut self, o: &HoldAgg) {
        self.count += o.count;
        self.total_ms = self.total_ms.saturating_add(o.total_ms);
        self.max_ms = self.max_ms.max(o.max_ms);
    }

    /// The `n` labels with the most time, as a JSON list (an object would lose the order).
    fn top(all: &[(String, HoldAgg)], n: usize) -> Value {
        all.iter().take(n).map(|(label, a)| serde_json::json!({ "label": label, "count": a.count, "total_ms": a.total_ms, "max_ms": a.max_ms })).collect()
    }
}

/// Per-second buckets of holds by label, oldest first, for the last `HOLD_RING_SECS` seconds.
#[derive(Default)]
pub(crate) struct HoldRing {
    buckets: std::collections::VecDeque<(i64, HashMap<String, HoldAgg>)>,
}

impl HoldRing {
    pub(crate) fn add(&mut self, sec: i64, label: String, ms: u64) {
        // A clock that moved back (tests) starts over.
        if self.buckets.back().is_some_and(|(s, _)| *s > sec) {
            self.buckets.clear();
        }
        if self.buckets.back().is_none_or(|(s, _)| *s != sec) {
            self.buckets.push_back((sec, HashMap::new()));
        }
        if let Some((_, b)) = self.buckets.back_mut() {
            b.entry(label).or_default().add(ms);
        }
        self.prune(sec);
    }

    pub(crate) fn prune(&mut self, sec: i64) {
        while self.buckets.front().is_some_and(|(s, _)| *s <= sec - HOLD_RING_SECS as i64) {
            self.buckets.pop_front();
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.buckets.is_empty()
    }

    /// Totals by label over the last `secs` seconds up to `sec`, most total time first, then by label.
    pub(crate) fn window(&self, sec: i64, secs: usize) -> Vec<(String, HoldAgg)> {
        let mut by: HashMap<&str, HoldAgg> = HashMap::new();
        for (_, b) in self.buckets.iter().filter(|(s, _)| *s > sec - secs as i64 && *s <= sec) {
            for (label, a) in b {
                by.entry(label.as_str()).or_default().merge(a);
            }
        }
        let mut out: Vec<(String, HoldAgg)> = by.into_iter().map(|(l, a)| (l.to_owned(), a)).collect();
        out.sort_by(|a, b| b.1.total_ms.cmp(&a.1.total_ms).then_with(|| a.0.cmp(&b.0)));
        out
    }
}

#[derive(Default)]
struct WriterHolds {
    holds: HoldRing,
    waits: HoldRing,
}

impl App {
    pub fn new(host: Box<dyn Host>, outbound: Box<dyn Outbound>, loader: Box<dyn Loader>, config: ApiConfig, secrets: ApiSecrets, flags: Flags, content: Content) -> App {
        App {
            host, outbound, loader, config: RwLock::new(config.into()), secrets: RwLock::new(secrets.into()), flags: RwLock::new(flags.into()), content: RwLock::new(content), publication: Mutex::default(),
            limiter: Default::default(), ip_limiter: Default::default(), mcp_work: Default::default(), cache: Default::default(), snapshots: OnceLock::new(), state: Memo::default(),
            write_overload: Mutex::default(), turns: OnceLock::new(), writer_holds: Mutex::default(), memory_watch: OnceLock::new(),
            heavy: Arc::new(HeavyGate { permits: Arc::new(tokio::sync::Semaphore::new(1)), ended: Mutex::default() }),
        }
    }

    pub(crate) fn attach_turns(&self, turns: &Arc<crate::turns::Turns>) {
        let _ = self.turns.set(Arc::downgrade(turns));
    }

    /// Records `job` in the memory watch until the guard drops: when it ran, and how high the resident memory went meanwhile.
    pub fn heavy_job(&self, job: &'static str) -> crate::memory_watch::HeavyJob {
        crate::memory_watch::HeavyJob::start(self.memory_watch.get(), job)
    }

    /// Waits for the turn of a heavy background job: content sync, export and snapshot builds each add several GB of
    /// resident memory for a minute or two, and the memory cgroup kills the API (`MemoryMax=24G`) when some of them overlap.
    /// The job is recorded in the memory watch while it has the turn.
    pub async fn heavy_turn(&self, job: &'static str) -> HeavyTurn {
        // The semaphore is never closed, so the permit is always there.
        let permit = self.heavy.permits.clone().acquire_owned().await.ok();
        HeavyTurn { _job: self.heavy_job(job), _permit: permit, _ended: TurnEnded(self.heavy.clone()) }
    }

    /// The turn, if no other heavy job has it.
    pub fn try_heavy_turn(&self, job: &'static str) -> Option<HeavyTurn> {
        let permit = self.heavy.permits.clone().try_acquire_owned().ok()?;
        Some(HeavyTurn { _job: self.heavy_job(job), _permit: Some(permit), _ended: TurnEnded(self.heavy.clone()) })
    }

    /// The turn, or what to wait for when another heavy job has it: a latch that opens when its turn ends. For a request, which
    /// waits for that without its connection (`Ctx::wait_for`) and then asks again.
    pub fn try_heavy_turn_or_end(&self, job: &'static str) -> Result<HeavyTurn, Arc<Latch>> {
        // Taken before the try: a turn that ends in between opens this one.
        let ended = self.heavy.ended.lock().clone();
        self.try_heavy_turn(job).ok_or(ended)
    }

    /// For a thread outside the runtime: asks again every 250 ms until it has the turn, or until `give_up`.
    pub fn heavy_turn_blocking(&self, job: &'static str, mut give_up: impl FnMut() -> bool) -> Option<HeavyTurn> {
        loop {
            if let Some(turn) = self.try_heavy_turn(job) {
                return Some(turn);
            }
            if give_up() {
                return None;
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
    }

    /// One hold of the writer by `job` (a background job, a content-sync step, or `http:<METHOD> <route>`), in milliseconds.
    pub(crate) fn note_writer_hold(&self, job: impl Into<String>, ms: u64) {
        let sec = self.host.now().div_euclid(1_000);
        self.writer_holds.lock().holds.add(sec, job.into(), ms);
    }

    /// How long an HTTP write of `class` waited for the writer before it held it (or gave up), in milliseconds.
    pub(crate) fn note_writer_wait(&self, class: &'static str, ms: u64) {
        let sec = self.host.now().div_euclid(1_000);
        self.writer_holds.lock().waits.add(sec, class.to_owned(), ms);
    }

    /// The writer's holds and waits over the last minute and five minutes. None when nothing was recorded in five minutes (always so
    /// outside the server: replay and the in-process tests answer requests without it).
    pub(crate) fn writer_hold_stats(&self) -> Option<Value> {
        let sec = self.host.now().div_euclid(1_000);
        let mut w = self.writer_holds.lock();
        w.holds.prune(sec);
        w.waits.prune(sec);
        if w.holds.is_empty() && w.waits.is_empty() {
            return None;
        }
        let (h1, h5, w1, w5) = (w.holds.window(sec, 60), w.holds.window(sec, HOLD_RING_SECS), w.waits.window(sec, 60), w.waits.window(sec, HOLD_RING_SECS));
        drop(w);
        let busy = |t: &[(String, HoldAgg)], secs: u64| {
            let ms: u64 = t.iter().map(|(_, a)| a.total_ms).sum();
            js::num(js::round(ms as f64 / (secs as f64 * 10.0) * 10.0) / 10.0)
        };
        let busy_1m = busy(&h1, 60);
        let busy_5m = busy(&h5, HOLD_RING_SECS as u64);
        Some(serde_json::json!({
            "busy_pct_1m": busy_1m,
            "busy_pct_5m": busy_5m,
            "holds_1m": HoldAgg::top(&h1, WRITER_TOP),
            "holds_5m": HoldAgg::top(&h5, WRITER_TOP),
            "waits_1m": HoldAgg::top(&w1, WRITER_TOP),
            "waits_5m": HoldAgg::top(&w5, WRITER_TOP),
        }))
    }

    pub(crate) fn record_write_refusal(&self, saturated: bool, waiting: usize) -> (u64, f64) {
        let now = self.host.now();
        let sec = now.div_euclid(1_000);
        let mut overload = self.write_overload.lock();
        overload.advance(sec);
        let idx = sec.rem_euclid(OVERLOAD_RING_SECS as i64) as usize;
        overload.buckets[idx] = overload.buckets[idx].saturating_add(1);
        let until = now + 2 * crate::app::CACHE_MS;
        let refusals = match overload.active.as_mut() {
            Some(active) if (active.since..active.until).contains(&now) => {
                active.until = until;
                active.refusals = active.refusals.saturating_add(1);
                active.refusals
            }
            _ => {
                overload.active = Some(WriteBurst { since: now, until, refusals: 1, retry_after: 5.0 });
                1
            }
        };
        let retry_after = crate::turns::adaptive_retry_after(saturated || waiting > 0, waiting, refusals);
        if let Some(active) = overload.active.as_mut() {
            active.retry_after = retry_after;
        }
        (refusals, retry_after)
    }

    /// Keep one cache key per burst until two public cache periods after its last refusal.
    /// A new burst must not revive an old status generated just before recovery.
    pub(crate) fn write_overload_since(&self) -> Option<Ms> {
        let overload = self.write_overload.lock();
        let active = overload.active.as_ref()?;
        (active.since..active.until).contains(&self.host.now()).then_some(active.since)
    }

    /// Snapshot active write-overload burst, rolling 1m/5m refusal counts, and live write-queue pressure.
    pub(crate) fn write_overload_stats(&self) -> WriteOverloadStats {
        // Strict lock-ordering invariant: read live Turns::pressure() BEFORE locking self.write_overload.
        let pressure = self.turns.get().and_then(Weak::upgrade).map(|t| t.pressure()).unwrap_or_default();
        let now = self.host.now();
        let sec = now.div_euclid(1_000);
        let overload = self.write_overload.lock();
        let refusals_1m = overload.sum_window(sec, 60);
        let refusals_5m = overload.sum_window(sec, OVERLOAD_RING_SECS);
        match overload.active.as_ref().filter(|active| (active.since..active.until).contains(&now)) {
            Some(active) => WriteOverloadStats {
                since: Some(active.since),
                until: Some(active.until),
                refusals: active.refusals,
                refusals_1m,
                refusals_5m,
                retry_after: active.retry_after,
                waiting: pressure.waiting,
                saturated: pressure.saturated,
            },
            None => WriteOverloadStats {
                since: None,
                until: None,
                refusals: 0,
                refusals_1m,
                refusals_5m,
                retry_after: 0.0,
                waiting: pressure.waiting,
                saturated: pressure.saturated,
            },
        }
    }

    pub fn ctx(self: &Arc<App>, db: Db) -> Ctx {
        let (c, reader_links_gen) = if db.is_reader() { self.begin_read(&db) } else { (self.content.read().clone(), None) };
        Ctx {
            db: Rc::new(db), config: self.config.read().clone(), secrets: self.secrets.read().clone(), flags: self.flags.read().clone(),
            policy: c.policy, governance: c.governance, repo: c.repo, repo_root: c.repo_root, app: self.clone(),
            waits_for: None, waited_out: false, memo: Rc::default(), fixed_now: None, staged: None, deferred: None, reader_links_gen,
        }
    }
}

/// What a context has besides its connection, for another thread that sees the same state.
#[derive(Clone)]
pub struct Seed {
    config: Arc<ApiConfig>,
    secrets: Arc<ApiSecrets>,
    flags: Arc<Flags>,
    content: Content,
    reader_links_gen: Option<u64>,
}
impl App {
    /// A context over `db`, whose snapshot has begun and is that of the context of `seed`.
    pub fn ctx_beside(self: &Arc<App>, seed: &Seed, db: Db) -> Ctx {
        let (s, c) = (seed.clone(), seed.content.clone());
        Ctx {
            db: Rc::new(db), config: s.config, secrets: s.secrets, flags: s.flags, policy: c.policy, governance: c.governance, repo: c.repo, repo_root: c.repo_root, app: self.clone(),
            waits_for: None, waited_out: false, memo: Rc::default(), fixed_now: None, staged: None, deferred: None, reader_links_gen: s.reader_links_gen,
        }
    }
}

impl App {
    /// Starts the snapshot of a reader and gives the content that belongs to its rows.
    fn begin_read(&self, db: &Db) -> (Content, Option<u64>) {
        loop {
            let before = self.publication.lock().generation;
            let links_before = crate::links::snapshot_gen(self);
            db.begin_snapshot();
            let links_after = crate::links::snapshot_gen(self);
            let (now, content, next) = { let p = self.publication.lock(); (p.generation, self.content.read().clone(), p.next.clone()) };
            if now != before {
                db.end_snapshot(); // The content changed around the begin of the snapshot: which side it is on, nobody can tell.
                continue;
            }
            let links_gen = if links_before == links_after { links_before } else { None };
            let resolved = match next {
                Some((next, seq)) if db.exists("SELECT 1 FROM audit WHERE seq = ?", [seq]).unwrap_or(false) => next,
                _ => content,
            };
            return (resolved, links_gen);
        }
    }

    /// Commits a transaction that replaces the content. `work` gives the new content and the `seq` of an audit entry of its own.
    /// The caller holds the writer until this returns.
    pub fn publish<T>(&self, db: &Db, work: impl FnOnce() -> Res<(T, Content, i64)>) -> Res<T> {
        /// Also when `work` or the COMMIT panics: else readers would take the content for the one in force once another entry has its `seq`.
        struct Announced<'a>(&'a Mutex<Publication>);
        impl Drop for Announced<'_> {
            fn drop(&mut self) {
                let _old = self.0.lock().next.take();
            }
        }
        let announced = Announced(&self.publication);
        let mut new = None;
        let out = db.tx(|| {
            let (out, content, seq) = work()?;
            let _old = self.publication.lock().next.replace((content.clone(), seq));
            new = Some(content);
            Ok(out)
        });
        let (mut old_content, mut old_next) = (None, None);
        if let (Ok(_), Some(new)) = (&out, new) {
            let mut p = self.publication.lock();
            old_next = p.next.take();
            p.generation += 1;
            old_content = Some(std::mem::replace(&mut *self.content.write(), new));
        }
        drop(announced);
        drop(old_next);
        if let Some(old) = old_content {
            drop_later(old);
        }
        out
    }

    /// The same for an import without an audit entry of its own. Readers that begin during the COMMIT wait for its end.
    fn publish_unmarked(&self, db: &Db, work: impl FnOnce() -> Content) -> Res {
        let mut held = None;
        db.tx(|| {
            let content = work();
            held = Some((self.publication.lock(), content));
            Ok(())
        })?;
        let old_content = if let Some((mut p, content)) = held {
            p.generation += 1;
            let old = std::mem::replace(&mut *self.content.write(), content);
            drop(p);
            Some(old)
        } else {
            None
        };
        if let Some(old) = old_content {
            drop_later(old);
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Ctx {
    pub db: Rc<Db>,
    pub config: Arc<ApiConfig>,
    pub secrets: Arc<ApiSecrets>,
    pub flags: Arc<Flags>,
    pub policy: Arc<Policy>,
    pub governance: Arc<GovernanceRoster>,
    pub repo: Option<Arc<RepoContent>>,
    pub repo_root: Arc<str>,
    pub app: Arc<App>,
    /// Where a request of the server says what it waits for: the server waits, with the thread and the reader free, and asks again.
    /// Without it a handler waits itself.
    pub waits_for: Option<Rc<RefCell<Option<Arc<Latch>>>>>,
    /// It has waited as long as a request may.
    pub waited_out: bool,
    /// Values kept for this request only: the counterpart of `WeakMap<Ctx, T>`.
    pub memo: Rc<Memo>,
    fixed_now: Option<Ms>,
    /// Content that an import replaces and nobody else sees yet (`staged`).
    staged: Option<Rc<RefCell<Content>>>,
    /// `deferThroughputAudit`: on a read-only connection, people whose throughput audit entry is missing.
    deferred: Option<Rc<RefCell<Vec<i64>>>>,
    /// `links` published generation observed cleanly around `begin_snapshot()` on a reader.
    pub(crate) reader_links_gen: Option<u64>,
}

impl Ctx {
    /// The value of `make`, from another thread when this context is one of several (`Together`).
    pub fn once_for_all<T: Send + Sync + 'static>(&self, make: impl FnOnce() -> Res<T>) -> Res<Arc<T>> {
        let Some(all) = self.memo.peek::<Together>() else { return make().map(Arc::new) };
        let once = all.0.get(|| Once::<T>(Mutex::default()));
        let mut kept = once.0.lock();
        if let Some(v) = &*kept {
            return Ok(v.clone());
        }
        let v = Arc::new(make()?);
        *kept = Some(v.clone());
        Ok(v)
    }
    pub fn is_together(&self) -> bool {
        self.memo.peek::<Together>().is_some()
    }
    /// Something that several contexts fill together, when this is one of them.
    pub fn parts<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        self.memo.peek::<Together>().map_or_else(Arc::default, |all| all.0.get(T::default))
    }
    pub fn seed(&self) -> Seed {
        Seed { config: self.config.clone(), secrets: self.secrets.clone(), flags: self.flags.clone(), content: self.content(), reader_links_gen: self.reader_links_gen }
    }
    /// The connection, for another context. None while a clone of this one lives.
    pub fn into_db(self) -> Option<Db> {
        let Ctx { db, .. } = self;
        Rc::into_inner(db)
    }
    /// `snapshotContext(ctx)`: one instant for status, lease cutoffs and time-dependent public profiles.
    pub fn at_one_instant(&self) -> Ctx {
        Ctx { fixed_now: Some(self.now()), memo: Rc::default(), ..self.clone() }
    }
    /// For a build on a read-only connection, at one instant: missing throughput audit entries are collected, not written.
    pub fn deferring_throughput_audit(&self, now: Ms) -> Ctx {
        Ctx { fixed_now: Some(now), memo: Rc::default(), deferred: Some(Rc::default()), ..self.clone() }
    }
    /// True when the entry of `person` is left to another connection.
    pub fn defer_throughput_audit(&self, person: i64) -> bool {
        if let Some(d) = &self.deferred && !d.borrow().contains(&person) {
            d.borrow_mut().push(person);
        }
        self.deferred.is_some()
    }
    pub fn deferred_throughput(&self) -> Vec<i64> {
        self.deferred.as_ref().map(|d| d.borrow().clone()).unwrap_or_default()
    }
    /// `ctx.now().getTime()`.
    pub fn now(&self) -> Ms {
        self.fixed_now.unwrap_or_else(|| self.app.host.now())
    }
    /// `iso(ctx.now())`.
    pub fn now_iso(&self) -> String {
        js::iso(self.now())
    }
    /// `ctx.random()`.
    pub fn random(&self) -> f64 {
        self.app.host.random()
    }
    /// `randomToken(n)`. The recorded steps count the draws and depend on their order (tests/replay).
    pub fn random_token(&self, bytes: usize) -> String {
        base64url(&self.app.host.random_bytes(bytes))
    }
    /// `randomBytes(n).toString("hex")`: 16 bytes make an envelope boundary (`newBoundary`).
    pub fn random_hex(&self, bytes: usize) -> String {
        hex(&self.app.host.random_bytes(bytes))
    }
    pub fn random_uuid(&self) -> String {
        let mut b = self.app.host.random_bytes(16);
        b[6] = b[6] & 0x0f | 0x40;
        b[8] = b[8] & 0x3f | 0x80;
        let h = hex(&b);
        format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
    }
    /// `ctx.governance = ...; ctx.repo = ...` (and `ctx.policy`): puts new content in force for every later request, and returns
    /// this request's context with it. The old `ctx` keeps the old content, so shadow it: `let ctx = &ctx.replace_content(...)`.
    /// A caller further up that goes on after an import takes a fresh one with `ctx.current()`.
    pub fn replace_content(&self, change: impl FnOnce(&mut Content)) -> Ctx {
        match &self.staged {
            Some(s) => change(&mut s.borrow_mut()),
            None => change(&mut self.app.content.write()),
        }
        self.current()
    }
    /// This context with the content that is in force now.
    pub fn current(&self) -> Ctx {
        let c = match &self.staged { Some(s) => s.borrow().clone(), None => self.app.content.read().clone() };
        Ctx { policy: c.policy, governance: c.governance, repo: c.repo, repo_root: c.repo_root, ..self.clone() }
    }
    /// A context whose `replace_content` only it and its clones see. TypeScript has one thread: nobody sees new content before
    /// the import of it ends. Here reads go on meanwhile, so an import works on staged content and puts it in force at its end.
    pub fn staged(&self) -> Ctx {
        let content = self.app.content.read().clone();
        Ctx { staged: Some(Rc::new(RefCell::new(content))), ..self.clone() }
    }
    pub fn is_staged(&self) -> bool {
        self.staged.is_some()
    }
    /// The staged content, or the content in force.
    pub fn content(&self) -> Content {
        match &self.staged { Some(s) => s.borrow().clone(), None => self.app.content.read().clone() }
    }
    /// Runs an import on staged content and puts the result in force, also after a failure: TypeScript leaves what the import
    /// had assigned by then.
    pub fn replacing<T>(&self, import: impl FnOnce(&Ctx) -> Res<T>) -> Res<T> {
        let (ctx, mut out) = (self.staged(), None);
        // One transaction, so that no reader sees its rows with the old content. It commits after an error too: what failed was rolled
        // back by the transaction inside it.
        self.app.publish_unmarked(&self.db, || { out = Some(import(&ctx)); ctx.content() })?;
        out.expect("it ran")
    }
    /// Waits for `latch`, without the connection. An error ends this attempt: `waits_for` says that it is none.
    pub fn wait_for(&self, latch: Arc<Latch>) -> Res {
        if let Some(slot) = &self.waits_for {
            *slot.borrow_mut() = Some(latch);
            return Err(Error::Internal(WAITS.into()));
        }
        // A transaction cannot give the writer back. Whoever makes the answer does not need it.
        if self.db.in_transaction() {
            return Ok(latch.block());
        }
        self.db.released(|| { latch.block(); Ok(()) })
    }
    /// Tells a dependency something without waiting: `ctx.autoReview.log(line)`. Allowed inside a transaction.
    pub fn tell(&self, dep: &str, function: &str, args: &[Value]) {
        let _ = self.app.outbound.call(dep, function, args);
    }
    /// An outbound call, made without holding the database. An `ApiError` from the dependency passes through; any other
    /// failure is `unavailable: internal-error`, as `authError` makes it. Use `try_call` to look at the failure itself.
    pub fn call(&self, dep: &str, function: &str, args: &[Value]) -> Res<Value> {
        self.try_call(dep, function, args)?.map_err(|e| match e {
            CallError::Api(e) => e.into(),
            CallError::Other(_) | CallError::Pending => ApiError::new(Category::Unavailable, "internal-error").into(),
            CallError::NotPorted(what) => Error::NotPorted(what),
        })
    }
    /// The outer error is ours (a call inside a transaction, or a replay that does not match its trace).
    pub fn try_call(&self, dep: &str, function: &str, args: &[Value]) -> Res<Result<Value, CallError>> {
        self.db.released(|| Ok(self.app.outbound.call(dep, function, args)))
    }
    /// `try_call` for a caller that waits no longer than `deadline`.
    pub fn try_call_until(&self, dep: &str, function: &str, args: &[Value], deadline: Instant) -> Res<Result<Value, CallError>> {
        self.db.released(|| Ok(self.app.outbound.call_until(dep, function, args, deadline)))
    }
    /// A decoded outbound answer. One that does not fit its type is an internal error.
    pub fn decode<T: serde::de::DeserializeOwned>(v: Value) -> Res<T> {
        serde_json::from_value(v).map_err(|e| Error::Internal(format!("outbound answer: {e}")))
    }
}

#[cfg(test)]
mod hold_ring_tests {
    use super::{HOLD_RING_SECS, HoldAgg, HoldRing};

    #[test]
    fn windows_sum_by_label_and_old_seconds_fall_out() {
        let mut r = HoldRing::default();
        r.add(1_000, "content-sync:rows".into(), 9_000);
        r.add(1_000, "http:POST /api/v1/leases/next".into(), 40);
        r.add(1_100, "http:POST /api/v1/leases/next".into(), 60);
        r.add(1_250, "content-sync:rows".into(), 1_000);
        let five = r.window(1_250, HOLD_RING_SECS);
        assert_eq!(five[0], ("content-sync:rows".into(), HoldAgg { count: 2, total_ms: 10_000, max_ms: 9_000 }));
        assert_eq!(five[1], ("http:POST /api/v1/leases/next".into(), HoldAgg { count: 2, total_ms: 100, max_ms: 60 }));
        let one = r.window(1_250, 60);
        assert_eq!(one, vec![("content-sync:rows".into(), HoldAgg { count: 1, total_ms: 1_000, max_ms: 1_000 })]);
        // Five minutes after second 1000, it is gone; 1100 and 1250 stay.
        r.prune(1_300);
        let later = r.window(1_300, HOLD_RING_SECS);
        assert_eq!(later.iter().map(|(_, a)| a.total_ms).sum::<u64>(), 1_060);
        r.prune(1_600);
        assert!(r.is_empty());
    }

    #[test]
    fn a_clock_that_moves_back_starts_over() {
        let mut r = HoldRing::default();
        r.add(2_000, "a".into(), 5);
        r.add(1_000, "b".into(), 7);
        assert_eq!(r.window(1_000, HOLD_RING_SECS), vec![("b".into(), HoldAgg { count: 1, total_ms: 7, max_ms: 7 })]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Barrier,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    use std::time::Duration;

    #[test]
    fn memo_get_is_single_flight_across_20_threads() {
        let memo = Arc::new(Memo::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(20));
        let handles: Vec<_> = (0..20)
            .map(|_| {
                let (memo, calls, barrier) = (memo.clone(), calls.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    memo.get(|| {
                        calls.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(30));
                        42usize
                    })
                })
            })
            .collect();
        let results: Vec<Arc<usize>> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        for r in &results {
            assert_eq!(**r, 42);
            assert!(Arc::ptr_eq(r, &results[0]));
        }
    }

    #[test]
    fn memo_nested_different_types_and_cross_memo_no_deadlock() {
        struct A(usize);
        struct B(usize);
        let m1 = Arc::new(Memo::default());
        let m2 = Arc::new(Memo::default());
        let a = m1.get(|| {
            let b = m1.get(|| B(7));
            let c = m2.get(|| 10usize);
            A(b.0 + *c)
        });
        assert_eq!(a.0, 17);
    }

    #[test]
    fn memo_same_thread_same_type_recursion_does_not_deadlock() {
        struct Rec(usize);
        let memo = Memo::default();
        let v = memo.get(|| {
            let inner = memo.get(|| Rec(1));
            Rec(inner.0 + 1)
        });
        assert_eq!(v.0, 2);
        assert_eq!(memo.peek::<Rec>().unwrap().0, 2);
    }

    #[test]
    fn memo_panic_and_try_get_error_wake_waiters_and_do_not_cache() {
        struct Fallible(usize);
        let memo = Arc::new(Memo::default());
        let started = Arc::new(Barrier::new(2));

        // 1. Panic in get() wakes waiter and leaves slot empty so retry succeeds.
        let (m1, s1) = (memo.clone(), started.clone());
        let t1 = std::thread::spawn(move || {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                m1.get::<Fallible>(|| {
                    s1.wait();
                    std::thread::sleep(Duration::from_millis(20));
                    panic!("boom");
                });
            }));
        });
        started.wait();
        let recovered = memo.get(|| Fallible(99));
        t1.join().unwrap();
        assert_eq!(recovered.0, 99);
        assert_eq!(memo.peek::<Fallible>().unwrap().0, 99);

        // 2. Err in try_get() wakes waiter and does not cache the error.
        struct TryVal(usize);
        let memo2 = Arc::new(Memo::default());
        let started2 = Arc::new(Barrier::new(2));
        let (m2, s2) = (memo2.clone(), started2.clone());
        let t2 = std::thread::spawn(move || {
            m2.try_get::<TryVal>(|| {
                s2.wait();
                std::thread::sleep(Duration::from_millis(20));
                Err(Error::Internal("nope".into()))
            })
        });
        started2.wait();
        let ok = memo2.try_get(|| Ok(TryVal(7))).unwrap();
        assert!(t2.join().unwrap().is_err());
        assert_eq!(ok.0, 7);
        assert_eq!(memo2.peek::<TryVal>().unwrap().0, 7);
    }

    #[test]
    fn memo_concurrent_set_wins_peek_non_blocking_and_drops_outside_lock() {
        struct DropChecksLock {
            val: usize,
            memo: Arc<Memo>,
            checked: Arc<AtomicBool>,
        }
        impl Drop for DropChecksLock {
            fn drop(&mut self) {
                // Re-entering peek() from Drop would deadlock if Memo::set dropped the old value under slot.state lock.
                let _ = self.memo.peek::<DropChecksLock>();
                self.checked.store(true, Ordering::SeqCst);
            }
        }

        let memo = Arc::new(Memo::default());
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let checked_drop = Arc::new(AtomicBool::new(false));

        let (m1, e1, r1, c1) = (memo.clone(), entered.clone(), release.clone(), checked_drop.clone());
        let builder = std::thread::spawn(move || {
            m1.get(|| {
                e1.wait();
                r1.wait();
                DropChecksLock { val: 1, memo: m1.clone(), checked: c1 }
            })
        });
        entered.wait();
        // peek() must return None immediately while builder is running (non-blocking).
        assert!(memo.peek::<DropChecksLock>().is_none());
        // Concurrent set() wins and wakes any waiters.
        memo.set(DropChecksLock { val: 2, memo: memo.clone(), checked: checked_drop.clone() });
        assert_eq!(memo.peek::<DropChecksLock>().unwrap().val, 2);
        release.wait();
        let returned = builder.join().unwrap();
        assert_eq!(returned.val, 2);
        // Replacing an existing Ready value drops the old value strictly outside the slot lock.
        checked_drop.store(false, Ordering::SeqCst);
        memo.set(DropChecksLock { val: 3, memo: memo.clone(), checked: checked_drop.clone() });
        drop(returned);
        assert!(checked_drop.load(Ordering::SeqCst));
        assert_eq!(memo.peek::<DropChecksLock>().unwrap().val, 3);
    }
}
