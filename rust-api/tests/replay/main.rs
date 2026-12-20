//! Sends every recorded request to the handlers, makes every recorded call, and compares the answers and the database, byte for
//! byte. The recording comes from the tests of the TypeScript API, which this server replaced; README.md says how to change it.
//!
//! A step is an HTTP request, or a direct call of an API function: calls/ maps those to Rust functions. One app and one in-memory
//! database per trace, traces in parallel. A step that fails is counted once: the recorded database is loaded after it, so the next
//! step starts from the right state.
mod archive;
mod calls;

use archive::{Archive, Header, Trace};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use shrincs_api::{
    app::{Lane, lane}, checker::{model::{GovernanceRoster, RepoContent}, policy::Policy}, context::{ApiConfig, ApiSecrets, App, CallError, Content, Flags, Host, Loader, Memory, Outbound},
    db::{Db, Shared, open_db, open_image}, http_boundary::{RawRequest, Reply}, js, links, snapshot_service::SnapshotService, util::{ApiError, Category, Error, Object, Res},
};
use parking_lot::Mutex;
use rusqlite::types::ValueRef;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow, collections::{BTreeMap, BTreeSet, HashMap}, io::Read, panic::{AssertUnwindSafe, catch_unwind}, path::PathBuf, process::ExitCode,
    sync::{Arc, LazyLock, OnceLock, atomic::{AtomicUsize, Ordering}}, time::Instant,
};

const USAGE: &str = "usage: cargo test --release --test replay -- [options] [TEXT]
choose steps:
  TEXT, -t TEXT      only traces whose test name contains TEXT
  -r, --route TEXT   only steps whose route contains TEXT, such as 'leases/claim', 'GET /api/v1/me' or 'call:settle.' (repeat for
                     several)
      --trace ID     only this trace, or one step of it: ID or ID/3
show:
  -n, --show N       failing steps to print (default 10)
  -f, --full         do not shorten values; with --trace, also print what each step sent and expects
  -s, --summary      only the totals
      --failing      in the table, only routes with a failing step
change the recording (tests/replay/recording.jsonl.zst), with every difference printed; `git checkout` takes it back:
      --update       write what the chosen steps answer now, where it differs, and what follows from it in the rest of their traces
      --remove       leave out the chosen traces, for a route that is gone
      --migrate      after a migration that adds or drops columns: write the rows with the new ones. Answers stay
compare:
      --diff FILE    what has changed since FILE, another version of the recording
exit code: 0 when every chosen step passes";

#[derive(Clone, Copy, Default, PartialEq)]
enum Job {
    #[default]
    Check,
    Update,
    Remove,
    Migrate,
}

#[derive(Default)]
struct Options {
    routes: Vec<String>,
    test: Option<String>,
    trace: Option<String>,
    step: Option<usize>,
    show: usize,
    full: bool,
    summary: bool,
    failing: bool,
    job: Job,
    diff: Option<PathBuf>,
}

impl Options {
    /// Whether steps of this route or function are wanted.
    fn wants(&self, name: &str) -> bool {
        self.routes.is_empty() || self.routes.iter().any(|r| name.contains(r.as_str()))
    }
}

// ---- the trace format ------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct Step<'a> {
    #[serde(borrow)]
    test: Cow<'a, str>,
    #[serde(borrow)]
    step: Cow<'a, str>,
    at: i64,
    #[serde(borrow)]
    pre: Pre<'a>,
    calls: Vec<Value>,
    randoms: Vec<f64>,
    drawn: usize,
    req: Option<Request>,
    res: Option<Response>,
    call: Option<DirectCall>,
    out: Option<Object>,
    /// Content the step itself replaced.
    #[serde(default)]
    loaded: Loaded,
    #[serde(borrow)]
    post: HashMap<String, &'a RawValue>,
}

/// A field that is there, also as `null`.
fn given<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// State to set before the step. Absent = unchanged.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pre<'a> {
    #[serde(borrow, default)]
    db: HashMap<String, &'a RawValue>,
    policy: Option<Value>,
    governance: Option<Value>,
    /// `null`: the test took the content away.
    #[serde(default, deserialize_with = "given")]
    repo: Option<Value>,
    config: Option<ApiConfig>,
    secrets: Option<ApiSecrets>,
    repo_root: Option<String>,
    flags: Option<Flags>,
    /// Every table, index and trigger, when a test changed one.
    schema: Option<Vec<SchemaObject>>,
}

/// `fn(ctx, ...args)`: `function` is "file.name".
#[derive(Deserialize)]
struct DirectCall {
    #[serde(rename = "fn")]
    function: String,
    args: Vec<Value>,
}
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Loaded {
    policy: Option<Value>,
    governance: Option<Value>,
    repo: Option<Value>,
}

#[derive(Deserialize)]
struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Option<Body>,
}
#[derive(Deserialize)]
struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Body,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Body {
    Text(String),
    Base64(String),
}
impl Body {
    fn bytes(&self) -> Vec<u8> {
        match self {
            Body::Text(s) => js::Utf8::into_utf8(s.clone()),
            Body::Base64(s) => base64::Engine::decode(&base64::engine::general_purpose::STANDARD, s).expect("base64 body"),
        }
    }
}

/// Steps that cannot give the recorded answer, and why. They still count as failing.
const UNPLAYABLE: &[(&str, &str)] = &[
    ("xBuwgPkIaLXDjPtt/0", "the test aborts the request; the trace does not record that (499 without headers)"),
    ("p0Nv7-CKnIrCd8lr/1", "the test shuts the app down before the request; that is not recorded"),
    ("jVRbuN5eZkb8mtSG/2", "three requests overlap during one GitHub call; the trace holds one request and not the call"),
    ("CeSe3u0mn2hinaB5/2", "as jVRbuN5eZkb8mtSG/2, with a shutdown during the call"),
    ("o-kbcN8bGGoIIOyl/0", "the test starts a poll outside the recorder and repeats it meanwhile"),
    ("9b79GGehD8A0Sxk7/0", "the test starts a poll outside the recorder and repeats it meanwhile"),
    ("GNoRGL3FoqUV4tmv/0", "reads signed releases from a temporary directory that is gone"),
    ("IBtpTOhmZYQ3xYxN/0", "as GNoRGL3FoqUV4tmv/0"),
    ("WmOZhFhmqnsI39YW/0", "as GNoRGL3FoqUV4tmv/0"),
    ("WmOZhFhmqnsI39YW/1", "as GNoRGL3FoqUV4tmv/0"),
    ("WmOZhFhmqnsI39YW/2", "as GNoRGL3FoqUV4tmv/0"),
    ("WmOZhFhmqnsI39YW/3", "as GNoRGL3FoqUV4tmv/0"),
    ("WOiRePxR5pEw7bAe/36", "reads protocol/protocol.txt from a temporary copy of the fixture that is gone"),
    ("WOiRePxR5pEw7bAe/37", "as WOiRePxR5pEw7bAe/36"),
    ("WOiRePxR5pEw7bAe/38", "as WOiRePxR5pEw7bAe/36"),
    ("WOiRePxR5pEw7bAe/44", "the work packet hashes a finding file in the same directory"),
    ("6pR8EvjbTp8z0fx6/2", "reads evidence files from a temporary directory that is gone"),
    ("6pR8EvjbTp8z0fx6/3", "as 6pR8EvjbTp8z0fx6/2"),
    ("fSR-WSeZ9ywcU9uM/0", "a search without a seed takes the real time, which the trace does not hold"),
    ("fSR-WSeZ9ywcU9uM/1", "as fSR-WSeZ9ywcU9uM/0"),
    ("AerQkYXRmTxJ4BDw/10", "the test replaces db.prepare to make one query return nothing, so that the insert meets a taken slot"),
    ("G0YOs9bEXs0p9M68/0", "the test runs on the real clock, which moved by 1 ms between the recorder's reading and the function's"),
    ("1Aa_S-YUGL42aY7e/0", "three sign-ins overlap; the trace holds the draws of all and the answer of one"),
    ("shLNCLG5AxtMFYeA/1", "three requests overlap; the trace counts the draws of all"),
    ("tserF1gwDkpNYzNH/1", "as shLNCLG5AxtMFYeA/1"),
    ("lb8ZXSP6-CRQyz2F/14", "as shLNCLG5AxtMFYeA/1"),
    ("AvfJYKbGZbLsheJU/4", "reads a template from a temporary directory that is gone"),
    ("VaS2pPjBRc4ZPyss/7", "as AvfJYKbGZbLsheJU/4"),
    // Auto-review dispatch. tests/dispatch.rs checks the rule behind each of the next six.
    ("1c9MjhofXw9wh7GR/2", "two dispatch passes overlap; the trace holds the result of one and the outbound calls of both"),
    ("EJDuK3TzmJZN588T/0", "the test starts the shutdown during the first invoke; that is not recorded"),
    ("eBk3Goh6b6F0t6LB/2", "the test applies the job's result while the invoke runs; only its log line is recorded"),
    ("hh53rQYrGRI0tQV2/2", "as eBk3Goh6b6F0t6LB/2"),
    ("PK1Ywtism7u4zypF/2", "reading $metadata of the test's error throws; JSON cannot hold that, and the recorded error has no such field"),
    ("zY9ORQL2tDK8Q_PV/2", "reading $metadata.httpStatusCode of the test's error throws; the recorded error has an empty $metadata"),
    ("3jpF9F-ReKYkajYW/2", "two more requests overlap this one: the trace counts the draws of their request IDs, and holds neither of them"),
    ("BxnbZ6_c_YKt8AtU/2", "as 3jpF9F-ReKYkajYW/2"),
    ("M3Aol8F1acKyfRPl/3", "two requests overlap this one; the trace holds one answer and the outbound calls of all"),
    ("PlxDlnzyeCPFRHe1/0", "the test puts a stand-in for the read worker, which answers {} after 1,200 ms and says how much of that was work; neither is recorded"),
    ("PlxDlnzyeCPFRHe1/1", "as PlxDlnzyeCPFRHe1/0"),
    ("PlxDlnzyeCPFRHe1/2", "as PlxDlnzyeCPFRHe1/0"),
    ("PlxDlnzyeCPFRHe1/3", "as PlxDlnzyeCPFRHe1/0"),
    ("WX6fbDQMeYOca_VM/0", "a read worker answers and draws its boundary itself, unseen by the recorder; the same call on the main thread, next in the trace, passes"),
    ("WX6fbDQMeYOca_VM/2", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/4", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/6", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/8", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/10", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/12", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/14", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/16", "as WX6fbDQMeYOca_VM/0"),
    ("WX6fbDQMeYOca_VM/19", "as WX6fbDQMeYOca_VM/0"),
];

// ---- the host of one step --------------------------------------------------------------------------------------------

/// What the current step may ask for, and what it did ask for.
#[derive(Default)]
struct Script {
    at: i64,
    step: String,
    draws: usize,
    randoms: Vec<f64>,
    random_used: usize,
    calls: Vec<Value>,
    call_used: usize,
    /// The first call that does not match the trace.
    mismatch: Option<String>,
    /// A call that differs from the trace in a way nobody can answer for: another function, or a dependency that answers
    /// from its arguments.
    unanswered: Option<String>,
    /// Calls answered as recorded although their arguments differ: the index in the step's calls, and the arguments made.
    answered: Vec<(usize, Vec<Value>)>,
    memory: Memory,
    /// An answer was recorded as an Effect that had not run: its value is nowhere.
    unrecorded: bool,
}
#[derive(Clone, Default)]
struct Player(Arc<Mutex<Script>>);

impl Script {
    fn start_over(&mut self) {
        (self.draws, self.random_used) = (1, 0);
    }
    /// Draw `i` of a step, block `b`, is SHA-256("<step>:<i>:<b>"), cut to length.
    fn draw(&mut self, n: usize) -> Vec<u8> {
        let i = self.draws;
        self.draws += 1;
        (0..n.div_ceil(32).max(1)).flat_map(|b| Sha256::digest(format!("{}:{i}:{b}", self.step))).take(n).collect()
    }
}

impl Host for Player {
    fn now(&self) -> i64 {
        self.0.lock().at
    }
    fn random(&self) -> f64 {
        let mut s = self.0.lock();
        s.random_used += 1;
        s.randoms.get(s.random_used - 1).copied().unwrap_or(0.0)
    }
    fn random_bytes(&self, n: usize) -> Vec<u8> {
        // A snapshot built beside the requests draws in its own thread, as the TypeScript worker does: the trace has none of it.
        if std::thread::current().name() == Some("snapshot") { vec![7; n] } else { self.0.lock().draw(n) }
    }
    fn memory(&self) -> Memory {
        self.0.lock().memory
    }
}

/// What `process.memoryUsage()` gave: only the recorded live status shows it, rounded to 0.1 MB.
fn recorded_memory(step: &Step) -> Option<Memory> {
    let (Some(Body::Text(text)), true) = (step.res.as_ref().map(|r| &r.body), step.req.as_ref()?.path.starts_with("/api/v1/status/live")) else { return None };
    let m = js::parse(text)?.pointer("/service/memory")?.clone();
    let bytes = |k: &str| js::number_of(m.get(k)) * 1024.0 * 1024.0;
    Some(Memory { rss: bytes("rss_mb"), heap_used: bytes("heap_used_mb"), heap_total: bytes("heap_total_mb") })
}

impl Outbound for Player {
    fn call(&self, dep: &str, function: &str, args: &[Value]) -> Result<Value, CallError> {
        let mut s = self.0.lock();
        let made = format!("{dep}.{function}({})", args.iter().map(js::stringify).collect::<Vec<_>>().join(", "));
        let Some(want) = s.calls.get(s.call_used).cloned() else {
            let text = format!("call {}: not in the trace: {made}", s.call_used);
            s.mismatch.get_or_insert(text.clone());
            s.unanswered.get_or_insert(text);
            return Err(CallError::Other(serde_json::json!({ "message": "not in the trace" })));
        };
        s.call_used += 1;
        // An issue filer may offer an operation as a Promise (`create`) and as an Effect (`createEffect`).
        let named = want["fn"].as_str().is_some_and(|f| f == function || dep == "issueFiler" && f.strip_suffix("Effect") == Some(function));
        let same = want["dep"] == dep && named && want["args"].as_array().is_some_and(|a| a.iter().map(js::stringify).eq(args.iter().map(js::stringify)));
        if !same {
            let text = format!("call {}: {made}\n      trace: {}.{}({})", s.call_used - 1, want["dep"].as_str().unwrap_or(""), want["fn"].as_str().unwrap_or(""), js::stringify(&want["args"]));
            let at = s.call_used - 1;
            // Only `autoReview.invoke(lambda_name, job_payload)` with the exact same Lambda function name (`args[0]`)
            // and job identity (`kind`, `object`) may be answered with the recorded stub result during `--update`.
            // Normal check mode still records the detailed mismatch (`text`) and fails.
            let same_autoreview_job = dep == "autoReview"
                && function == "invoke"
                && want["dep"] == "autoReview"
                && want["fn"] == "invoke"
                && want["args"].as_array().is_some_and(|w| {
                    w.len() >= 2
                        && args.len() >= 2
                        && w[0] == args[0]
                        && w[1].get("kind").is_some()
                        && w[1].get("kind") == args[1].get("kind")
                        && w[1].get("object").is_some()
                        && w[1].get("object") == args[1].get("object")
                });
            if same_autoreview_job {
                s.mismatch.get_or_insert(text);
                s.answered.push((at, args.to_vec()));
            } else {
                s.mismatch.get_or_insert(text.clone());
                s.unanswered.get_or_insert(text);
                return Err(CallError::Other(serde_json::json!({ "message": "differs from the trace" })));
            }
        }
        if let Some(e) = want.get("err") {
            return Err(recorded_error(e));
        }
        // The call was made, and the step ended without an answer.
        if want.get("ok").is_none() {
            return Err(CallError::Pending);
        }
        // The tests' stand-in for GitHub makes a device code from 6 random bytes of the step's stream, so the
        // replay must make that draw too. Another client gives a code of its own.
        if function == "startDeviceFlow" {
            let i = s.draws;
            let code = format!("dc_{}", shrincs_api::util::hex(&s.draw(6)));
            if want["ok"]["device_code"] != code.as_str() {
                s.draws = i;
            }
        }
        // A dependency that returns an Effect is recorded as its Exit.
        let ok = &want["ok"];
        match (ok["_id"].as_str(), ok["_tag"].as_str()) {
            (Some("Exit"), Some("Success")) => Ok(ok["value"].clone()),
            (Some("Effect"), _) => {
                s.unrecorded = true;
                Err(CallError::Other(serde_json::json!({ "message": "recorded before it ran" })))
            }
            (Some("Exit"), _) => Err(CallError::Other(ok["cause"]["reasons"][0]["error"].clone())),
            _ if dep == "issueFiler" && function == "searchOpenBugs" => Ok(without_created(ok, &s.calls[s.call_used..])),
            _ => Ok(ok.clone()),
        }
    }
}

/// The open issues as they were at the search. The tests' issue filer answers with its own list,
/// and the recorder wrote that list down at the end of the step, after `create` had added to it. So the issue that a later
/// `create` of the same step made is in the trace, and was not in the answer.
fn without_created(open: &Value, later: &[Value]) -> Value {
    let made = |i: &Value| later.iter().any(|c| {
        c["fn"] == "create" && c["ok"].is_object() && i["number"] == c["ok"]["number"] && i["url"] == c["ok"]["url"] && i["title"] == c["args"][0]
    });
    open.as_array().map_or_else(|| open.clone(), |list| list.iter().filter(|i| !made(i)).cloned().collect())
}

/// Serves what the recorded step loaded. Content that came out the same as before is not in the trace: that is `current`.
#[derive(Clone, Default)]
struct Served(Arc<Mutex<Option<Content>>>);
impl Served {
    fn content(&self) -> Content {
        self.0.lock().clone().expect("content of the step")
    }
}
impl Loader for Served {
    fn repo(&self, _: &str) -> Res<Arc<RepoContent>> {
        self.content().repo.ok_or(Error::Internal("the trace has no content".into()))
    }
    fn governance(&self, _: &str) -> Res<Arc<GovernanceRoster>> {
        Ok(self.content().governance)
    }
    fn policy(&self, _: &str) -> Res<Arc<Policy>> {
        Ok(self.content().policy)
    }
}

pub fn read_repo(v: Value) -> Option<Arc<RepoContent>> {
    Option::<RepoContent>::deserialize(v).expect("repo").map(|r| Arc::new(RepoContent { root: local_root(&r.root), ..r }))
}

/// Parts of the content that are not what the step should have left in force.
fn content_difference(ours: &Content, want: &Content) -> Option<String> {
    let text = |v: serde_json::Result<Value>| js::stringify(&v.unwrap());
    let part = |name: &str, same: bool, a: &dyn Fn() -> String, b: &dyn Fn() -> String| {
        if same { return None }
        let (a, b) = (a(), b());
        (a != b).then(|| text_difference(&format!("content: {name} "), &a, &b, false))
    };
    let same_repo = match (&ours.repo, &want.repo) { (Some(a), Some(b)) => Arc::ptr_eq(a, b), (a, b) => a.is_none() && b.is_none() };
    part("policy", Arc::ptr_eq(&ours.policy, &want.policy), &|| js::stringify(&ours.policy.0), &|| js::stringify(&want.policy.0))
        .or_else(|| part("governance", Arc::ptr_eq(&ours.governance, &want.governance), &|| text(serde_json::to_value(&ours.governance)), &|| text(serde_json::to_value(&want.governance))))
        .or_else(|| part("repo", same_repo, &|| text(serde_json::to_value(&ours.repo)), &|| text(serde_json::to_value(&want.repo))))
}

fn recorded_error(e: &Value) -> CallError {
    let text = |k: &str| e.get(k).and_then(Value::as_str).map(str::to_owned);
    match text("category").and_then(|c| Category::parse(&c)) {
        Some(category) => CallError::Api(ApiError {
            reason: text("reason"), retry_after: e["retryAfter"].as_f64(), status: e["httpStatus"].as_u64().map_or(category.status(), |s| s as u16), ..ApiError::bare(category)
        }),
        None => CallError::Other(e.clone()),
    }
}

// ---- the database ----------------------------------------------------------------------------------------------------

/// The migrated schema, made once and copied into each trace's database.
static MIGRATED: LazyLock<Vec<SchemaObject>> = LazyLock::new(|| schema(&open_db(None).expect("migrations").lock()));
/// `Header` as this server's migrations make it.
fn current_header() -> Header {
    Header { columns: COLUMNS.iter().filter(|(t, _)| !t.starts_with("sqlite_")).map(|(t, c)| (t.clone(), c.clone())).collect(), schema: MIGRATED.clone() }
}

/// The header of the recording.
static HEADER: OnceLock<Header> = OnceLock::new();

/// The columns of a table that are in the recording and in the database, with their place in a recorded row. None: all, in order.
fn shared_columns(table: &str) -> Option<&'static [(usize, String)]> {
    static SHARED: LazyLock<HashMap<String, Vec<(usize, String)>>> = LazyLock::new(|| {
        let old = &HEADER.get().unwrap().columns;
        old.iter().filter_map(|(t, old)| Some((t, old, COLUMNS.get(t)?))).filter(|(_, old, now)| old != now)
            .map(|(t, old, now)| (t.clone(), old.iter().cloned().enumerate().filter(|c| now.contains(&c.1)).collect())).collect()
    });
    SHARED.get(table).map(Vec::as_slice)
}

/// Recorded rows without the columns that are gone.
fn without_gone<'a>(table: &str, rows: &'a str) -> Cow<'a, str> {
    match shared_columns(table) {
        Some(c) if c.len() < HEADER.get().unwrap().columns[table].len() => {
            let rows: Vec<Vec<&RawValue>> = serde_json::from_str(rows).expect("rows");
            let rows: Vec<String> = rows.iter().map(|r| format!("[{}]", c.iter().map(|(i, _)| r[*i].get()).collect::<Vec<_>>().join(","))).collect();
            format!("[{}]", rows.join(",")).into()
        }
        _ => rows.into(),
    }
}

/// The names for a SELECT or INSERT of the compared columns.
fn column_list(table: &str) -> String {
    shared_columns(table).map_or_else(String::new, |c| c.iter().map(|(_, name)| format!("\"{name}\"")).collect::<Vec<_>>().join(", "))
}

static TEMPLATE: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let db = open_db(None).expect("migrations");
    let mut c = db.lock();
    c.serialize("main").expect("serialize").to_vec()
});

struct Tables {
    db: Shared,
    /// Rows of every table as the trace has them now, as JSON text.
    expected: HashMap<String, String>,
    /// AUTOINCREMENT counters before the step.
    sequences: Vec<(String, i64)>,
    touched: Arc<Mutex<BTreeSet<String>>>,
}

impl Tables {
    fn new() -> Tables {
        let db = open_image(&TEMPLATE).expect("database");
        let touched = Arc::new(Mutex::new(BTreeSet::new()));
        let mut expected = HashMap::new();
        {
            let c = db.lock();
            let names: Vec<String> = query(&c, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'", |r| r.get(0));
            for n in names {
                let rows = dump(&c, &n);
                expected.insert(n, rows);
            }
        }
        Tables { db, expected, sequences: vec![], touched }
    }

    /// Begins to note the tables that change, and lets the app note the rows, as on the server.
    fn watch(&self, app: &App) {
        let t = self.touched.clone();
        links::watch(app, &self.db, move |table| {
            let mut t = t.lock();
            if !t.contains(table) {
                t.insert(table.to_owned());
            }
        });
    }

    /// Gives the database the tables, indexes and triggers that the test had made.
    fn set_schema(&mut self, recorded: &[SchemaObject]) {
        let want = test_schema(recorded);
        let c = self.db.lock();
        for o in schema(&c).iter().filter(|o| !want.contains(o)) {
            // Dropping a table takes its indexes and triggers with it.
            c.execute_batch(&o.drop_sql()).unwrap();
            if o.kind == "table" {
                self.expected.remove(&o.name);
            }
        }
        let have = schema(&c);
        for o in want.iter().filter(|o| !have.contains(o)) {
            c.execute_batch(&o.create_sql()).unwrap();
            if o.kind == "table" {
                self.expected.insert(o.name.clone(), "[]".into());
            }
        }
    }

    /// Replaces the rows of a table.
    fn load(&mut self, table: &str, rows: &str) {
        let rows = &*without_gone(table, rows);
        self.write(table, rows);
        self.expected.insert(table.to_owned(), rows.to_owned());
    }

    fn write(&self, table: &str, rows: &str) {
        let c = self.db.lock();
        // `audit` and `ledger` have triggers against changes, and a test may have added one.
        let triggers: Vec<SchemaObject> = schema(&c).into_iter().filter(|o| o.kind == "trigger" && o.table == table).collect();
        c.execute_batch("BEGIN").unwrap();
        triggers.iter().for_each(|t| c.execute_batch(&t.drop_sql()).unwrap());
        c.execute(&format!("DELETE FROM \"{table}\""), []).unwrap();
        let rows: Vec<Vec<Value>> = serde_json::from_str(rows).expect("rows");
        // SQLite can hold an infinity, JSON cannot: the recorder wrote null. A null where none is allowed was one.
        let required = query(&c, &format!("SELECT \"notnull\" FROM pragma_table_info('{table}')"), |r| r.get::<_, bool>(0));
        let names = column_list(table);
        let required = match shared_columns(table) { None => required, Some(c) => c.iter().map(|(_, name)| required[COLUMNS[table].iter().position(|n| n == name).unwrap()]).collect() };
        let names = if names.is_empty() { names } else { format!("({names})") };
        let value = |(v, required): (&Value, &bool)| if v.is_null() && *required { rusqlite::types::Value::Real(f64::INFINITY) } else { sql_value(v) };
        if let Some(first) = rows.first() {
            let mut insert = c.prepare(&format!("INSERT INTO \"{table}\" {names} VALUES ({})", vec!["?"; first.len()].join(","))).unwrap_or_else(|e| panic!("{table}: {e}"));
            for row in &rows {
                insert.execute(rusqlite::params_from_iter(row.iter().zip(&required).map(value))).unwrap_or_else(|e| panic!("{table}: {e}"));
            }
        }
        triggers.iter().for_each(|t| c.execute_batch(&t.create_sql()).unwrap());
        c.execute_batch("COMMIT").unwrap();
    }

    /// Tables whose rows differ from the trace after a step: (table, ours, theirs). `post` becomes the expected state.
    fn check(&mut self, post: &HashMap<String, &RawValue>, all: bool) -> Vec<(String, String, String)> {
        for (t, rows) in post {
            self.expected.insert(t.clone(), without_gone(t, rows.get()).into_owned());
        }
        let touched = std::mem::take(&mut *self.touched.lock());
        let c = self.db.lock();
        // The hook does not see a DELETE without WHERE: look for tables that are empty and should not be.
        let emptied = |t: &String, rows: &String| rows != "[]" && is_empty(&c, t);
        let names: BTreeSet<String> = self.expected.iter().filter(|(t, rows)| all || touched.contains(*t) || post.contains_key(*t) || emptied(t, rows)).map(|e| e.0.clone()).collect();
        names.into_iter().filter_map(|t| {
            let (ours, theirs) = (dump(&c, &t), &self.expected[&t]);
            (ours != *theirs).then(|| (t, ours, theirs.clone()))
        }).collect()
    }

    /// The tables that a step changed, with their rows: what `post` would hold. Before `check`, which forgets what was there.
    fn changed(&self, post: &HashMap<String, &RawValue>) -> BTreeMap<String, String> {
        let touched = self.touched.lock().clone();
        let c = self.db.lock();
        let names: BTreeSet<&String> = touched.iter().chain(post.keys()).chain(self.expected.keys().filter(|t| COLUMNS.contains_key(*t) && is_empty(&c, t))).collect();
        names.into_iter().filter(|t| self.expected.contains_key(*t)).map(|t| (t.clone(), dump(&c, t))).filter(|(t, rows)| self.expected[t] != *rows).collect()
    }

    /// Rows with every column of the database, in place of the recorded ones.
    fn migrated(&self, table: &str) -> String {
        dump_columns(&self.db.lock(), table, "*")
    }

    fn before_step(&mut self) {
        self.touched.lock().clear();
        self.sequences = query(&self.db.lock(), "SELECT name, seq FROM sqlite_sequence", |r| Ok((r.get(0)?, r.get(1)?)));
    }

    /// Loads the recorded rows over ours. The counters go back first: a row that should not exist must not use up a number.
    /// Loading the rows then raises them to the highest number in use.
    fn restore(&mut self, tables: &[(String, String, String)]) {
        if !tables.is_empty() {
            let c = self.db.lock();
            c.execute("DELETE FROM sqlite_sequence", []).unwrap();
            for (name, seq) in &self.sequences {
                c.execute("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", rusqlite::params![name, seq]).unwrap();
            }
        }
        tables.iter().for_each(|(t, _, rows)| self.write(t, rows));
        self.touched.lock().clear();
    }
}

/// The schema of now with what the test had changed in the recorded one.
fn test_schema(recorded: &[SchemaObject]) -> Vec<SchemaObject> {
    fn find<'a>(list: &'a [SchemaObject], o: &SchemaObject) -> Option<&'a SchemaObject> {
        list.iter().find(|x| (x.temp, &x.name) == (o.temp, &o.name))
    }
    let usual = &HEADER.get().unwrap().schema;
    let now = MIGRATED.iter().filter_map(|o| match find(usual, o) {
        Some(u) if !recorded.contains(u) => find(recorded, o),
        _ => Some(o),
    });
    let added = recorded.iter().filter(|o| find(usual, o).is_none() && find(&MIGRATED, o).is_none());
    now.chain(added).cloned().collect()
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct SchemaObject {
    #[serde(rename = "type")]
    kind: String,
    name: String,
    table: String,
    sql: String,
    /// 1 for an object of the connection only.
    temp: i64,
}
impl SchemaObject {
    fn drop_sql(&self) -> String {
        format!("DROP {} IF EXISTS \"{}\"", self.kind, self.name)
    }
    fn create_sql(&self) -> String {
        if self.temp == 1 { self.sql.replacen("CREATE ", "CREATE TEMP ", 1) } else { self.sql.clone() }
    }
}
fn schema(c: &rusqlite::Connection) -> Vec<SchemaObject> {
    ["sqlite_master", "sqlite_temp_master"].iter().enumerate().flat_map(|(temp, m)| {
        query(c, &format!("SELECT type, name, tbl_name, sql FROM {m} WHERE sql IS NOT NULL ORDER BY name"), |r| {
            Ok(SchemaObject { kind: r.get(0)?, name: r.get(1)?, table: r.get(2)?, sql: r.get(3)?, temp: temp as i64 })
        })
    }).collect()
}

fn sql_value(v: &Value) -> rusqlite::types::Value {
    use rusqlite::types::Value as Sql;
    match v {
        Value::Null => Sql::Null,
        Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap()), Sql::Integer),
        Value::String(s) => Sql::Text(js::to_utf8(s).into_owned()),
        Value::Object(o) => Sql::Blob(base64::Engine::decode(&base64::engine::general_purpose::STANDARD, o["base64"].as_str().unwrap()).unwrap()),
        _ => panic!("row value {v}"),
    }
}

fn query<T>(c: &rusqlite::Connection, sql: &str, f: impl FnMut(&rusqlite::Row) -> rusqlite::Result<T>) -> Vec<T> {
    c.prepare(sql).unwrap().query_map([], f).unwrap().collect::<Result<_, _>>().unwrap()
}

fn is_empty(c: &rusqlite::Connection, table: &str) -> bool {
    !c.prepare_cached(&format!("SELECT 1 FROM \"{table}\" LIMIT 1")).unwrap().exists([]).unwrap()
}

/// Every row as it is recorded: JSON arrays of values in column order, in the order of a plain SELECT.
fn dump(c: &rusqlite::Connection, table: &str) -> String {
    let columns = column_list(table);
    dump_columns(c, table, if columns.is_empty() { "*" } else { &columns })
}
fn dump_columns(c: &rusqlite::Connection, table: &str, columns: &str) -> String {
    let mut s = c.prepare_cached(&format!("SELECT {columns} FROM \"{table}\"")).unwrap();
    let n = s.column_count();
    let mut rows = s.query([]).unwrap();
    let mut out = String::from("[");
    while let Some(r) = rows.next().unwrap() {
        out.push_str(if out.len() > 1 { ",[" } else { "[" });
        for i in 0..n {
            if i > 0 {
                out.push(',');
            }
            match r.get_ref_unwrap(i) {
                ValueRef::Null => out.push_str("null"),
                ValueRef::Integer(n) => out.push_str(&n.to_string()),
                ValueRef::Real(f) if !f.is_finite() => out.push_str("null"),
                ValueRef::Real(f) => out.push_str(&js::number_text(f)),
                ValueRef::Text(t) => js::quote(&js::from_utf8(t), &mut out),
                ValueRef::Blob(b) => out.push_str(&format!("{{\"base64\":\"{}\"}}", base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b))),
            }
        }
        out.push(']');
    }
    out.push(']');
    out
}

// ---- differences -----------------------------------------------------------------------------------------------------

fn short(s: &str, full: bool) -> String {
    if full || s.chars().count() <= 160 { s.to_owned() } else { format!("{}... ({} chars)", s.chars().take(160).collect::<String>(), s.chars().count()) }
}

/// The text around the first character that differs.
fn around(a: &str, b: &str, full: bool) -> (String, String) {
    let same = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
    if full || same < 80 {
        return (short(a, full), short(b, full));
    }
    let cut = |s: &str| format!("...{}", short(&s.chars().skip(same - 40).collect::<String>(), false));
    (cut(a), cut(b))
}

/// The first place where two JSON values differ: (path, ours, theirs). Key order counts.
fn json_difference(a: &Value, b: &Value, path: String) -> Option<(String, String, String)> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for (k, v) in y {
                match x.get(k) {
                    Some(w) => if let Some(d) = json_difference(w, v, format!("{path}.{k}")) { return Some(d) },
                    None => return Some((format!("{path}.{k}"), "(missing)".into(), js::stringify(v))),
                }
            }
            if let Some((k, v)) = x.iter().find(|(k, _)| !y.contains_key(*k)) {
                return Some((format!("{path}.{k}"), js::stringify(v), "(missing)".into()));
            }
            let keys = |o: &serde_json::Map<String, Value>| o.keys().cloned().collect::<Vec<_>>().join(", ");
            (!x.keys().eq(y.keys())).then(|| (format!("{path} key order"), keys(x), keys(y)))
        }
        (Value::Array(x), Value::Array(y)) => {
            let d = x.iter().zip(y).enumerate().find_map(|(i, (v, w))| json_difference(v, w, format!("{path}[{i}]")));
            d.or_else(|| (x.len() != y.len()).then(|| (format!("{path} length"), x.len().to_string(), y.len().to_string())))
        }
        _ => (a != b).then(|| (path, js::stringify(a), js::stringify(b))),
    }
}

fn text_difference(what: &str, ours: &str, theirs: &str, full: bool) -> String {
    let parsed = (js::parse(ours), js::parse(theirs));
    let (path, a, b) = match parsed {
        (Some(a), Some(b)) if a.is_object() || a.is_array() => json_difference(&a, &b, String::new()).unwrap_or(("".into(), ours.into(), theirs.into())),
        _ => (String::new(), ours.to_owned(), theirs.to_owned()),
    };
    let (a, b) = around(&a, &b, full);
    format!("{what}{path}\n      rust:  {a}\n      trace: {b}")
}

static COLUMNS: LazyLock<HashMap<String, Vec<String>>> = LazyLock::new(|| {
    let db = open_db(None).expect("migrations");
    let c = db.lock();
    let tables: Vec<String> = query(&c, "SELECT name FROM sqlite_master WHERE type = 'table'", |r| r.get(0));
    tables.into_iter().map(|t| { let cols = query(&c, &format!("SELECT name FROM pragma_table_info('{t}')"), |r| r.get(0)); (t, cols) }).collect()
});

/// The name of the compared column `i`.
fn column_name(table: &str, i: usize) -> &str {
    match shared_columns(table) { Some(c) => &c[i].1, None => COLUMNS.get(table).map_or("?", |c| &c[i]) }
}

fn table_difference(table: &str, ours: &str, theirs: &str, full: bool) -> String {
    let rows = |s: &str| serde_json::from_str::<Vec<Vec<Value>>>(&js::unescape_halves(s)).unwrap();
    let (a, b) = (rows(ours), rows(theirs));
    let first = a.iter().zip(&b).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
    let what = format!("table {table}, row {first} (rust {} rows, trace {})", a.len(), b.len());
    match (a.get(first), b.get(first)) {
        (Some(x), Some(y)) => {
            let i = x.iter().zip(y).position(|(v, w)| v != w).unwrap_or(0);
            let text = |v: &Value| v.as_str().map_or_else(|| js::stringify(v), str::to_owned);
            text_difference(&format!("{what}, column {} ", column_name(table, i)), &text(&x[i]), &text(&y[i]), full)
        }
        (x, y) => {
            let text = |r: Option<&Vec<Value>>| r.map_or("(no row)".into(), |r| short(&js::stringify(&r.clone().into()), full));
            format!("{what}\n      rust:  {}\n      trace: {}", text(x), text(y))
        }
    }
}

fn show(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

/// What a step gave back.
enum Given {
    Reply(Reply),
    Out(Res<Value>),
}

/// The first difference between two replies, the body before the headers.
fn status_difference(ours: &Reply, want: &Response, full: bool) -> Option<String> {
    (ours.status != want.status).then(|| {
        format!("status: rust {}, trace {}\n      rust:  {}\n      trace: {}", ours.status, want.status, short(&show(&ours.body), full), short(&show(&want.body.bytes()), full))
    })
}
/// The text of a body. Two compressors make different bytes of it.
fn unzipped(headers: &[(String, String)], body: &[u8]) -> Vec<u8> {
    let mut out = vec![];
    let zipped = headers.iter().any(|h| h.0 == "content-encoding" && h.1 == "gzip");
    if zipped && flate2::read::GzDecoder::new(body).read_to_end(&mut out).is_ok() { out } else { body.to_vec() }
}
fn body_difference(ours: &Reply, want: &Response, full: bool) -> Option<String> {
    let theirs = want.body.bytes();
    let (ours, theirs) = (unzipped(&ours.headers, &ours.body), unzipped(&want.headers, &theirs));
    (ours != theirs).then(|| text_difference("body ", &show(&ours), &show(&theirs), full))
}
fn header_difference(ours: &Reply, want: &Response, full: bool) -> Option<String> {
    // Web `Headers` list names in order, with every Set-Cookie on its own at the end of its name's group.
    let sorted = |h: &[(String, String)]| { let mut h = h.to_vec(); h.sort_by(|a, b| a.0.cmp(&b.0)); h };
    let (ours, want) = (sorted(&ours.headers), sorted(&want.headers));
    (ours != want).then(|| {
        let only = |a: &[(String, String)], b: &[(String, String)]| a.iter().filter(|h| !b.contains(h)).map(|(k, v)| format!("{k}: {v}")).collect::<Vec<_>>().join(" | ");
        format!("headers\n      rust:  {}\n      trace: {}", short(&only(&ours, &want), full), short(&only(&want, &ours), full))
    })
}

/// The first difference between the result of a direct call and its recorded `ok` or `err`.
fn result_difference(ours: &Res<Value>, want: &Object, full: bool) -> Option<String> {
    match (ours, want.get("ok"), want.get("err")) {
        (_, None, None) => Some("the trace has neither `ok` nor `err`".into()),
        (Ok(a), Some(b), _) => {
            let (a, b) = (js::stringify(a), js::stringify(&json_numbers(b)));
            (a != b).then(|| text_difference("result ", &a, &b, full))
        }
        (Err(e), _, Some(b)) => {
            let a = error_value(e);
            // SQLite and others add fields of their own; only an ApiError has to match in every field.
            if b.get("category").is_none() {
                return (a["message"] != b["message"]).then(|| format!("error\n      rust:  {}\n      trace: {}", a["message"], b["message"]));
            }
            json_difference(&a, b, String::new()).filter(|d| !d.0.ends_with(" key order")).map(|(path, a, b)| format!("error {path}\n      rust:  {a}\n      trace: {b}"))
        }
        (Ok(a), _, Some(b)) => Some(format!("result: rust returned, trace threw\n      rust:  {}\n      trace: {}", short(&js::stringify(a), full), short(&js::stringify(b), full))),
        (Err(e), b, _) => {
            Some(format!("result: rust failed, trace returned\n      rust:  {}\n      trace: {}", js::stringify(&error_value(e)), short(&b.map_or_else(String::new, js::stringify), full)))
        }
    }
}

/// The result with every `{"$": "number"}` (an infinity or NaN) as null, which is what both versions send. A Rust `Value` has no infinity.
fn json_numbers(v: &Value) -> Value {
    match v {
        Value::Object(o) if o.get("$").is_some_and(|m| m == "number") => Value::Null,
        Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), json_numbers(v))).collect::<Object>().into(),
        Value::Array(a) => a.iter().map(json_numbers).collect(),
        _ => v.clone(),
    }
}

/// An error as the recorder writes it: the fields of `ApiError`, or the message of anything else.
fn error_value(e: &Error) -> Value {
    let mut out = Object::new();
    out.insert("name".into(), "Error".into());
    match e {
        Error::Api(e) => {
            out.insert("message".into(), e.message().into());
            out.insert("category".into(), e.category.text().into());
            if let Some(r) = &e.reason { out.insert("reason".into(), r.as_str().into()); }
            if let Some(s) = e.retry_after { out.insert("retryAfter".into(), js::num(s)); }
            out.insert("httpStatus".into(), e.status.into());
            if !e.alternatives.is_empty() { out.insert("alternatives".into(), e.alternatives.clone().into()); }
        }
        Error::Internal(text) => drop(out.insert("message".into(), text.strip_prefix("sqlite: ").unwrap_or(text).into())),
        Error::NotPorted(what) => drop(out.insert("message".into(), format!("not ported: {what}").into())),
    }
    out.into()
}

/// The first difference between what a step did and what it should have done.
fn difference(given: &Given, step: &Step, script: &Script, content: Option<String>, tables: &[(String, String, String)], full: bool) -> Option<String> {
    let first = match given { Given::Reply(r) => status_difference(r, step.res.as_ref()?, full), Given::Out(_) => None };
    if first.is_some() || script.mismatch.is_some() {
        return first.or(script.mismatch.clone());
    }
    let d = match given { Given::Reply(r) => body_difference(r, step.res.as_ref()?, full), Given::Out(r) => result_difference(r, step.out.as_ref()?, full) };
    if d.is_some() {
        return d;
    }
    if script.call_used != script.calls.len() {
        return Some(format!("calls: rust made {}, trace {}: next is {}", script.call_used, script.calls.len(), short(&js::stringify(&script.calls[script.call_used]), full)));
    }
    if let Given::Reply(r) = given && let Some(d) = header_difference(r, step.res.as_ref()?, full) {
        return Some(d);
    }
    if script.draws != step.drawn {
        return Some(format!("random draws: rust {}, trace {}", script.draws, step.drawn));
    }
    if script.random_used != step.randoms.len() {
        return Some(format!("ctx.random() calls: rust {}, trace {}", script.random_used, step.randoms.len()));
    }
    if content.is_some() {
        return content;
    }
    let (t, ours, theirs) = tables.first()?;
    let others: Vec<&str> = tables[1..].iter().map(|t| t.0.as_str()).collect();
    Some(table_difference(t, ours, theirs, full) + &if others.is_empty() { String::new() } else { format!("\n      also different: {}", others.join(", ")) })
}

// ---- one trace file --------------------------------------------------------------------------------------------------

enum Outcome {
    Pass,
    Fail(String),
    Unplayable(&'static str),
    /// Its answer was written into the recording. The differences, and whether the step was chosen.
    Updated(Vec<String>, bool),
}

struct Done {
    route: String,
    step: String,
    test: String,
    request: String,
    outcome: Outcome,
}

/// Where the files of the recording are.
static ROOT: OnceLock<PathBuf> = OnceLock::new();
/// Where a content directory of the recording is here. All that a step reads is below such a directory, so this is what keeps it from
/// reading anything of this machine: the checkout (/repo) and the temporary directories of the tests (/tmp/NAME) are both in `ROOT`,
/// also when the recording has no files of one. Nothing else is let through.
fn local_root(recorded: &str) -> String {
    let below = |top: &str| recorded.strip_prefix(top).filter(|rest| rest.is_empty() || rest.starts_with('/'));
    let root = ROOT.get().unwrap().display();
    match (below("/repo"), below("/tmp")) {
        _ if recorded.split('/').any(|part| part == "..") => panic!("the content directory {recorded} is outside the recording"),
        (Some(rest), _) => format!("{root}{rest}"),
        (_, Some(rest)) => format!("{root}/tmp{rest}"),
        _ => panic!("the content directory {recorded} is outside the recording"),
    }
}
/// Said of a failing step whose content directory is not in the recording.
fn without_files(root: &str) -> String {
    if std::path::Path::new(root).exists() { return String::new() }
    format!("\n  the files of its content directory are not in the recording: /{}", root.strip_prefix(&*ROOT.get().unwrap().to_string_lossy()).unwrap_or(root).trim_start_matches('/'))
}

/// The route a step belongs to, as named in the table.
fn route_name(app: &App, method: &str, path: &str) -> String {
    app.route(method, path.split('?').next().unwrap()).map_or_else(|| "(no route: 404)".into(), |m| format!("{} {}", m.route.method, m.route.path))
}

/// The name a step is counted under: its route, or `call:file.name`.
fn step_name(app: &App, req: Option<&Request>, call: Option<&DirectCall>) -> String {
    match (req, call) { (Some(r), _) => route_name(app, &r.method, &r.path), (_, Some(c)) => format!("call:{}", c.function), _ => panic!("a step without request or call") }
}

/// Answers a request on the lane of its route. A reader cannot write, as on the server.
fn request(app: &Arc<App>, tables: &Tables, player: &Player, req: &Request) -> Reply {
    let (path, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
    let raw = RawRequest {
        method: req.method.clone(), path: path.to_owned(), query: query.to_owned(), headers: req.headers.clone(), body: req.body.as_ref().map(Body::bytes).unwrap_or_default(),
    };
    let matched = app.route(&raw.method, path);
    let query_only = |on: bool| tables.db.lock().execute_batch(if on { "PRAGMA query_only = ON" } else { "PRAGMA query_only = OFF" }).unwrap();
    // What comes before a turn at the writer must not write, whatever the lane.
    query_only(true);
    let call = match app.enter(matched, raw, Db::hold(&tables.db)) { Ok((call, _)) => call, Err(reply) => return reply };
    match lane(app, &call) {
        Lane::Read => app.answer(call, Db::hold(&tables.db)),
        Lane::Try => app.try_read(call, Db::hold_reader(&tables.db)).unwrap_or_else(|call| {
            // On the server nobody counts the draws of the first attempt. The request ID comes before it.
            player.0.lock().start_over();
            query_only(false);
            app.answer(call, Db::hold(&tables.db))
        }),
        _ => { query_only(false); app.answer(call, Db::hold(&tables.db)) }
    }
}

/// The step with the answers of now. Err: why it cannot be written.
fn rewritten(line: &str, given: &Given, script: &Script, changed: &BTreeMap<String, String>, content: bool) -> Result<String, String> {
    if let Some(m) = &script.unanswered {
        return Err(format!("its calls to the outside differ, and what they would have answered is unknown. {m}"));
    }
    if content {
        return Err("it leaves other content in force, which this tool does not write".into());
    }
    let mut v = js::parse(line).unwrap();
    match given {
        Given::Reply(r) => {
            let mut headers = r.headers.clone();
            headers.sort_by(|a, b| a.0.cmp(&b.0));
            let body = match std::str::from_utf8(&r.body) {
                Ok(_) => json!({ "text": js::from_utf8(&r.body) }),
                Err(_) => json!({ "base64": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &r.body) }),
            };
            v["res"] = json!({ "status": r.status, "headers": headers, "body": body });
        }
        Given::Out(Ok(out)) => v["out"] = json!({ "ok": out }),
        Given::Out(Err(e)) => v["out"] = json!({ "err": error_value(e) }),
    }
    v["drawn"] = script.draws.into();
    v["calls"].as_array_mut().unwrap().truncate(script.call_used);
    for (i, args) in &script.answered {
        v["calls"][i]["args"] = json!(args);
    }
    let randoms = v["randoms"].as_array_mut().unwrap();
    // `Player::random` gives 0 when the recording has no more.
    randoms.resize(script.random_used, 0.into());
    v["post"] = changed.iter().map(|(t, rows)| (t.clone(), js::parse(rows).unwrap())).collect::<Object>().into();
    Ok(js::stringify(&v))
}

/// Every difference of a step, for review.
fn all_differences(given: &Given, step: &Step, script: &Script, tables: &[(String, String, String)]) -> Vec<String> {
    let mut out = vec![];
    match (given, &step.res, &step.out) {
        (Given::Reply(r), Some(want), _) => {
            if r.status != want.status {
                out.push(format!("status: {} -> {}", want.status, r.status));
            }
            let (ours, theirs) = (show(&unzipped(&r.headers, &r.body)), show(&unzipped(&want.headers, &want.body.bytes())));
            match (js::parse(&theirs), js::parse(&ours)) {
                (Some(a), Some(b)) => json_differences(&a, &b, "body ".into(), &mut out),
                _ if ours != theirs => out.push(format!("body: {} -> {}", short(&theirs, false), short(&ours, false))),
                _ => {}
            }
            let only = |a: &[(String, String)], b: &[(String, String)]| a.iter().filter(|h| !b.contains(h)).map(|(k, v)| format!("{k}: {v}")).collect::<Vec<_>>().join(" | ");
            let (gone, new) = (only(&want.headers, &r.headers), only(&r.headers, &want.headers));
            if !gone.is_empty() || !new.is_empty() {
                out.push(format!("headers: {gone} -> {new}"));
            }
        }
        (Given::Out(r), _, Some(want)) => {
            let now = match r { Ok(v) => json!({ "ok": v }), Err(e) => json!({ "err": error_value(e) }) };
            json_differences(&json_numbers(&want.clone().into()), &now, "result ".into(), &mut out);
        }
        _ => {}
    }
    if script.draws != step.drawn {
        out.push(format!("random draws: {} -> {}", step.drawn, script.draws));
    }
    if script.call_used < step.calls.len() {
        out.push(format!("calls to the outside: {} -> {}", step.calls.len(), script.call_used));
    }
    for (i, args) in &script.answered {
        json_differences(&step.calls[*i]["args"], &Value::Array(args.clone()), format!("call {i} arguments"), &mut out);
    }
    for (table, ours, theirs) in tables {
        row_differences(table, theirs, ours, &mut out);
    }
    out
}

/// What differs between two versions of a table. The hashes of the audit log follow from its other columns and are not shown.
fn row_differences(table: &str, old: &str, new: &str, out: &mut Vec<String>) {
    let rows = |s: &str| serde_json::from_str::<Vec<Vec<Value>>>(&js::unescape_halves(s)).unwrap();
    let (a, b) = (rows(old), rows(new));
    for i in 0..a.len().max(b.len()) {
        match (a.get(i), b.get(i)) {
            (Some(x), Some(y)) => for (c, (v, w)) in x.iter().zip(y).enumerate().filter(|(_, (v, w))| v != w) {
                let name = column_name(table, c);
                if table != "audit" || !name.ends_with("hash") {
                    json_differences(v, w, format!("{table} row {i}, {name} "), out);
                }
            },
            (Some(x), None) => out.push(format!("{table} row {i}: gone: {}", short(&js::stringify(&x.clone().into()), false))),
            (None, Some(y)) => out.push(format!("{table} row {i}: new: {}", short(&js::stringify(&y.clone().into()), false))),
            (None, None) => {}
        }
    }
}

fn json_differences(a: &Value, b: &Value, path: String, out: &mut Vec<String>) {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            let before = out.len();
            for (k, v) in x {
                match y.get(k) { Some(w) => json_differences(v, w, format!("{path}.{k}"), out), None => out.push(format!("{path}.{k}: gone: {}", short(&js::stringify(v), false))) }
            }
            out.extend(y.iter().filter(|(k, _)| !x.contains_key(*k)).map(|(k, v)| format!("{path}.{k}: new: {}", short(&js::stringify(v), false))));
            if out.len() == before && !x.keys().eq(y.keys()) {
                out.push(format!("{path}: the keys are in another order"));
            }
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => x.iter().zip(y).enumerate().for_each(|(i, (v, w))| json_differences(v, w, format!("{path}[{i}]"), out)),
        _ if a != b => out.push(format!("{path}: {} -> {}", short(&js::stringify(a), false), short(&js::stringify(b), false))),
        _ => {}
    }
}

/// The lines of a trace as they are to be written, and what was done.
fn run_trace(lines: &[&str], o: &Options) -> (Vec<Done>, Vec<String>) {
    let player = Player::default();
    let served = Served::default();
    let mut tables = Tables::new();
    let mut app: Option<Arc<App>> = None;
    // The recorder lost `pre` when it dropped the call it belonged to.
    let mut stateless = false;
    let mut reloaded = false;
    // A step before this one has a new answer, so that this one begins with another state.
    let mut follows = false;
    let (mut out, mut written) = (vec![], vec![]);
    let holds = |text: &str| lines.iter().any(|l| l.contains(text));
    let read_worker = holds(r#"["vary","Accept-Encoding"]"#) && holds(r#""path":"/api/v1/snapshot"#) && !holds(r#""public, max-age=15""#);
    for (i, line) in lines.iter().enumerate() {
        if o.step.is_some_and(|s| i > s) && o.job == Job::Check {
            break;
        }
        // The strings of a step are JavaScript's, as everywhere here.
        let text = js::unescape_halves(&js::from_utf8(line.as_bytes())).into_owned();
        let step: Step = serde_json::from_str(&text).unwrap_or_else(|e| panic!("step {i}: {e}"));
        let pre = step.pre;
        stateless |= i == 0 && pre.config.is_none();
        if let Some(objects) = &pre.schema {
            tables.set_schema(objects);
        }
        for (t, rows) in &pre.db {
            tables.load(t, rows.get());
        }
        let pre_rows: BTreeMap<String, String> = if o.job == Job::Migrate { pre.db.keys().map(|t| (t.clone(), tables.migrated(t))).collect() } else { BTreeMap::new() };
        tables.before_step();
        // Rows loaded by the tool: a table is emptied without a word to the hook.
        if let Some(app) = &app && (reloaded || pre.schema.is_some() || !pre.db.is_empty()) {
            links::forget(app);
        }
        let app = match &app {
            Some(a) => a,
            None => {
                let content = Content { policy: Arc::default(), governance: Arc::default(), repo: None, repo_root: "".into() };
                let a = app.insert(Arc::new(App::new(
                    Box::new(player.clone()), Box::new(player.clone()), Box::new(served.clone()), ApiConfig::default(), ApiSecrets::default(), Flags::default(), content,
                )));
                tables.watch(a);
                a
            }
        };
        // The recording does not say that an app builds its snapshot beside the requests, but such a snapshot has headers of its own.
        if app.snapshots.get().is_none() && read_worker {
            let open = |query_only: &'static str| { let db = tables.db.clone(); Box::new(move || { let db = Db::hold(&db); db.batch(&format!("PRAGMA query_only = {query_only}")).unwrap(); db }) };
            let _ = app.snapshots.set(SnapshotService::new(open("ON"), open("OFF"), vec![]));
        }
        {
            let mut c = app.content.write();
            if let Some(v) = pre.policy { c.policy = Arc::new(Policy(v)) }
            if let Some(v) = pre.governance { c.governance = Arc::new(GovernanceRoster::deserialize(v).expect("governance")) }
            if let Some(v) = pre.repo { c.repo = read_repo(v) }
            if let Some(v) = pre.repo_root { c.repo_root = local_root(&v).into() }
        }
        if let Some(v) = pre.config { *app.config.write() = v.into() }
        if let Some(v) = pre.secrets { *app.secrets.write() = v.into() }
        if let Some(v) = pre.flags { *app.flags.write() = v.into() }
        let mut step = Step { pre: Pre { db: HashMap::new(), policy: None, governance: None, repo: None, config: None, secrets: None, repo_root: None, flags: None, schema: None }, ..step };
        *player.0.lock() = Script { at: step.at, step: step.step.to_string(), randoms: step.randoms.clone(), calls: step.calls.clone(), memory: recorded_memory(&step).unwrap_or_default(), ..Default::default() };

        // The content that must be in force after the step, and that a load during the step gives.
        let mut want = app.content.read().clone();
        let loaded = std::mem::take(&mut step.loaded);
        if let Some(v) = loaded.policy { want.policy = Arc::new(Policy(v)) }
        if let Some(v) = loaded.governance { want.governance = Arc::new(GovernanceRoster::deserialize(v).expect("governance")) }
        if let Some(v) = loaded.repo { want.repo = read_repo(v) }
        *served.0.lock() = Some(want.clone());

        let given = catch_unwind(AssertUnwindSafe(|| match (&step.req, &step.call) {
            (Some(r), _) => Given::Reply(request(app, &tables, &player, r)),
            (_, Some(c)) => Given::Out(calls::run(&app.ctx(Db::hold(&tables.db)), &c.function, &c.args)),
            _ => panic!("a step without request or call"),
        }));
        tables.db.lock().execute_batch("PRAGMA query_only = OFF").unwrap();
        let content = content_difference(&app.content.read(), &want);
        *app.content.write() = want;
        let all_changes = if o.job == Job::Update { tables.changed(&step.post) } else { BTreeMap::new() };
        let changed = tables.check(&step.post, i + 1 == lines.len());
        let route = step_name(app, step.req.as_ref(), step.call.as_ref());
        let selected = o.step.is_none_or(|s| s == i) && o.wants(&route);
        let mut kept = true;
        let mut new_line = None;
        if selected || follows {
            let unrecorded = player.0.lock().unrecorded.then_some("an outbound answer was recorded as an Effect that had not run, without its value");
            let unrecorded = unrecorded.or(stateless.then_some("the recording lacks the state the test began with"));
            let unplayable = UNPLAYABLE.iter().find(|u| u.0 == step.step).map(|u| u.1).or(unrecorded);
            let what = match (&step.req, &step.call) {
                (Some(r), _) => format!("{} {}", r.method, r.path),
                (_, Some(c)) => format!("{}({})", c.function, c.args.iter().map(js::stringify).collect::<Vec<_>>().join(", ")),
                _ => String::new(),
            };
            let outcome = match &given {
                Err(p) => Outcome::Fail(format!("panic: {}", p.downcast_ref::<String>().map(String::as_str).or(p.downcast_ref::<&str>().copied()).unwrap_or("?"))),
                Ok(g) => match difference(g, &step, &player.0.lock(), content.clone(), &changed, o.full) {
                    None => Outcome::Pass,
                    Some(d) => unplayable.map_or_else(|| Outcome::Fail(d + &without_files(&app.content.read().repo_root)), Outcome::Unplayable),
                },
            };
            let outcome = match (outcome, &given) {
                (Outcome::Fail(first), Ok(g)) if o.job == Job::Update => {
                    let script = player.0.lock();
                    match rewritten(line, g, &script, &all_changes, content.is_some()) {
                        Ok(l) => {
                            new_line = Some(l);
                            kept = false;
                            let mut all = all_differences(g, &step, &script, &changed);
                            // What only follows from another step is one line, unless asked for.
                            if follows && !selected && !o.full { all = if all.is_empty() { vec!["only hashes of the audit log".into()] } else { vec![format!("{} differences, first {}", all.len(), all[0])] } }
                            follows = true;
                            Outcome::Updated(all, selected)
                        }
                        Err(why) => Outcome::Fail(format!("cannot be updated: {why}\n  {first}")),
                    }
                }
                (other, _) => other,
            };
            if o.full && o.trace.is_some() {
                let calls: Vec<String> = step.calls.iter().map(js::stringify).collect();
                println!("{} at {}\n  {what}", step.step, js::iso(step.at));
                if let (Some(q), Some(r)) = (&step.req, &step.res) {
                    let body = q.body.as_ref().map(|b| show(&b.bytes())).unwrap_or_default();
                    println!("  headers {:?}\n  body    {body}\n  expects {} {}", q.headers, r.status, show(&r.body.bytes()));
                }
                if let Some(v) = &step.out {
                    println!("  expects {}", js::stringify(&v.clone().into()));
                }
                println!("  calls   {}\n  changes {:?}\n", calls.join("\n          "), step.post.keys().collect::<BTreeSet<_>>());
            }
            out.push(Done { route, step: step.step.to_string(), test: step.test.to_string(), request: what, outcome });
        }
        if kept {
            tables.restore(&changed);
            reloaded = !changed.is_empty();
        } else {
            for (t, ours, _) in &changed {
                tables.expected.insert(t.clone(), ours.clone());
            }
            tables.touched.lock().clear();
            reloaded = false;
        }
        match o.job {
            Job::Update => written.push(new_line.unwrap_or_else(|| (*line).to_owned())),
            Job::Migrate => {
                let mut v = js::parse(&text).unwrap();
                let schema = v["pre"].get("schema").cloned();
                if let Some(s) = schema {
                    let s: Vec<SchemaObject> = serde_json::from_value(s).unwrap();
                    v["pre"]["schema"] = json!(test_schema(&s));
                }
                for (t, rows) in pre_rows {
                    v["pre"]["db"][&t] = js::parse(&rows).unwrap();
                }
                let post: Vec<String> = v["post"].as_object().unwrap().keys().cloned().collect();
                for t in post {
                    v["post"][&t] = js::parse(&tables.migrated(&t)).unwrap();
                }
                written.push(js::stringify(&v));
            }
            _ => {}
        }
    }
    (out, written)
}

// ---- choosing traces -------------------------------------------------------------------------------------------------

/// Whether a trace has a step that is wanted.
fn has_route(lines: &[&str], o: &Options) -> bool {
    #[derive(Deserialize)]
    struct Head {
        req: Option<HeadRequest>,
        call: Option<HeadCall>,
    }
    #[derive(Deserialize)]
    struct HeadCall {
        #[serde(rename = "fn")]
        function: String,
    }
    #[derive(Deserialize)]
    struct HeadRequest {
        method: String,
        path: String,
    }
    static APP: LazyLock<App> = LazyLock::new(|| {
        let content = Content { policy: Arc::default(), governance: Arc::default(), repo: None, repo_root: "".into() };
        let config = ApiConfig { admin_http_controls: true, ..Default::default() };
        App::new(Box::new(Player::default()), Box::new(Player::default()), Box::new(Served::default()), config, ApiSecrets::default(), Flags::default(), content)
    });
    o.routes.is_empty() || lines.iter().any(|l| {
        let h: Head = serde_json::from_str(&js::unescape_halves(l)).unwrap();
        match (&h.req, &h.call) {
            (Some(r), _) => o.wants(&route_name(&APP, &r.method, &r.path)),
            (_, Some(c)) => o.wants(&format!("call:{}", c.function)),
            _ => false,
        }
    })
}

fn options() -> Result<Options, String> {
    let mut o = Options { show: 10, ..Default::default() };
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut value = || args.next().ok_or(format!("{a}: needs a value"));
        match a.as_str() {
            "-r" | "--route" => o.routes.push(value()?),
            "-t" | "--test" => o.test = Some(value()?),
            "--trace" => {
                let v = value()?;
                let (id, step) = v.split_once('/').map_or((v.as_str(), None), |(i, s)| (i, Some(s)));
                o.step = step.map(|s| s.parse().map_err(|_| format!("--trace: {s} is not a step number"))).transpose()?;
                o.trace = Some(id.to_owned());
            }
            "-n" | "--show" => o.show = value()?.parse().map_err(|_| "--show: needs a number")?,
            "-f" | "--full" => o.full = true,
            "-s" | "--summary" => o.summary = true,
            "--failing" => o.failing = true,
            "--update" => o.job = Job::Update,
            "--remove" => o.job = Job::Remove,
            "--migrate" => o.job = Job::Migrate,
            "--diff" => o.diff = Some(value()?.into()),
            "-h" | "--help" => return Err(USAGE.into()),
            // `cargo test NAME` and `cargo test -- --nocapture` reach every test program.
            "--nocapture" | "--quiet" | "-q" | "--include-ignored" => {}
            _ if a.starts_with("--test-threads") => if a == "--test-threads" { value()?; },
            _ if !a.starts_with('-') => o.test = Some(a),
            _ => return Err(format!("unknown option {a}\n{USAGE}")),
        }
    }
    let chosen = !o.routes.is_empty() || o.test.is_some() || o.trace.is_some();
    if matches!(o.job, Job::Update | Job::Remove) && !chosen {
        return Err("choose the steps first, with TEXT, -r or --trace".into());
    }
    if o.job == Job::Migrate && chosen {
        return Err("--migrate writes every trace".into());
    }
    if o.job == Job::Remove && (o.step.is_some() || !o.routes.is_empty()) {
        return Err("--remove takes whole traces: choose them with TEXT or --trace ID".into());
    }
    Ok(o)
}

/// `--diff`: what each step answers in the recording and answered in another one.
fn print_difference(old: &Archive, new: &Archive) {
    let find = |a: &'_ Archive, id: &str| a.traces.iter().position(|t| t.id == id);
    for t in old.traces.iter().filter(|t| find(new, &t.id).is_none()) {
        println!("REMOVED {}  {}", t.id, t.test);
    }
    for t in &new.traces {
        let Some(was) = find(old, &t.id).map(|i| old.lines(&old.traces[i])) else {
            println!("NEW {}  {}", t.id, t.test);
            continue;
        };
        for (a, b) in was.iter().zip(new.lines(t)).filter(|(a, b)| *a != b) {
            let [mut a, mut b] = [a, b].map(|l| {
                let mut v = js::parse(&js::from_utf8(l.as_bytes())).unwrap();
                // A JSON body as JSON.
                if let Some(body) = v.pointer("/res/body/text").and_then(Value::as_str).and_then(js::parse) {
                    v["res"]["body"]["text"] = body;
                }
                v
            });
            let tables = [&mut a, &mut b].map(|v| v.as_object_mut().unwrap().shift_remove("post").unwrap());
            let mut out = vec![];
            json_differences(&a, &b, String::new(), &mut out);
            let rows = |v: &Value, t: &str| v.get(t).map_or_else(|| "[]".into(), js::stringify);
            let names: BTreeSet<&String> = tables.iter().flat_map(|t| t.as_object().unwrap().keys()).collect();
            names.into_iter().for_each(|t| row_differences(t, &rows(&tables[0], t), &rows(&tables[1], t), &mut out));
            let what = b["req"]["path"].as_str().or(b["call"]["fn"].as_str()).unwrap_or("?");
            println!("CHANGED {}  {what}\n  {}\n  {}", b["step"].as_str().unwrap(), t.test, if out.is_empty() { "only hashes of the audit log".into() } else { out.join("\n  ") });
        }
    }
}

fn main() -> ExitCode {
    let stop = |e: String| { eprintln!("{e}"); ExitCode::from(2) };
    let o = match options() { Ok(o) => o, Err(e) => return stop(e) };
    let started = Instant::now();
    calls::check_names();
    // Deeply nested JSON and contributor text need more than the default 2 MB.
    rayon::ThreadPoolBuilder::new().stack_size(32 << 20).build_global().unwrap();
    let archive = match Archive::read(&archive::path()) { Ok(a) => a, Err(e) => return stop(e) };
    HEADER.set(archive.header.clone()).ok().unwrap();
    if let Some(old) = &o.diff {
        match Archive::read(old) { Ok(old) => print_difference(&old, &archive), Err(e) => return stop(e) }
        return ExitCode::SUCCESS;
    }
    let current = current_header();
    let same_columns = current.columns.iter().all(|(t, c)| archive.header.columns.get(t).is_none_or(|old| old == c));
    if o.job == Job::Update && !same_columns {
        return stop("the tables have other columns than the recording: run `--migrate` first, alone, and commit that".into());
    }
    let chosen = |t: &Trace| o.trace.as_ref().is_none_or(|id| t.id == *id) && o.test.as_ref().is_none_or(|text| t.test.contains(text.as_str()));
    // `cargo test NAME` for a test elsewhere.
    let plain = o.job == Job::Check && o.trace.is_none() && o.routes.is_empty();
    let files = std::env::temp_dir().join(format!("shrincs-replay-{}", std::process::id()));
    archive.unpack(&files);
    ROOT.set(files.clone()).unwrap();
    std::panic::set_hook(Box::new(|_| {}));
    let mut order: Vec<usize> = (0..archive.traces.len()).filter(|i| chosen(&archive.traces[*i])).collect();
    order.retain(|i| has_route(&archive.lines(&archive.traces[*i]), &o));
    if order.is_empty() {
        let _ = std::fs::remove_dir_all(&files);
        eprintln!("no trace matches");
        return if plain { ExitCode::SUCCESS } else { ExitCode::from(2) };
    }
    // Largest first, so that no thread is left alone with a long one at the end.
    order.sort_by_cached_key(|i| std::cmp::Reverse(archive.lines(&archive.traces[*i]).iter().map(|l| l.len()).sum::<usize>()));
    let broken = AtomicUsize::new(0);
    let ran: Vec<(usize, Vec<Done>, Vec<String>)> = if o.job == Job::Remove { vec![] } else {
        order.par_iter().with_max_len(1).map(|i| {
            let t = &archive.traces[*i];
            match catch_unwind(AssertUnwindSafe(|| run_trace(&archive.lines(t), &o))) {
                Ok((done, lines)) => (*i, done, lines),
                Err(p) => {
                    broken.fetch_add(1, Ordering::Relaxed);
                    println!("REPLAY BROKE on {}: {}", t.id, p.downcast_ref::<String>().map(String::as_str).or(p.downcast_ref::<&str>().copied()).unwrap_or("?"));
                    (*i, vec![], vec![])
                }
            }
        }).collect()
    };
    let _ = std::fs::remove_dir_all(&files);
    let broken = broken.into_inner();

    if o.job != Job::Check && broken == 0 {
        let mut new: HashMap<usize, Vec<String>> = ran.iter().map(|(i, _, lines)| (*i, lines.clone())).collect();
        if o.job == Job::Remove {
            for i in &order {
                println!("REMOVED {}  {}", archive.traces[*i].id, archive.traces[*i].test);
                new.insert(*i, vec![]);
            }
        }
        let lines: Vec<Vec<String>> = archive.traces.iter().enumerate()
            .map(|(i, t)| new.remove(&i).unwrap_or_else(|| archive.lines(t).into_iter().map(str::to_owned).collect())).collect();
        archive.write(&archive::path(), if o.job == Job::Migrate { &current } else { &archive.header }, &lines);
        println!("wrote {}", archive::path().display());
        if o.job != Job::Update {
            return ExitCode::SUCCESS;
        }
    }

    let mut done: Vec<Done> = ran.into_iter().flat_map(|r| r.1).collect();
    done.sort_by(|a, b| { let key = |d: &Done| { let (id, n) = d.step.split_once('/').unwrap(); (id.to_owned(), n.parse::<usize>().unwrap()) }; key(a).cmp(&key(b)) });
    #[derive(Default)]
    struct Count {
        pass: usize,
        total: usize,
        unplayable: usize,
        updated: usize,
    }
    let (mut routes, mut shown, mut total) = (BTreeMap::<&str, Count>::new(), 0, Count::default());
    for d in &done {
        let row = routes.entry(&d.route).or_default();
        row.total += 1;
        total.total += 1;
        let text = match &d.outcome {
            Outcome::Pass => {
                row.pass += 1;
                total.pass += 1;
                continue;
            }
            Outcome::Updated(differences, selected) => {
                row.updated += 1;
                total.updated += 1;
                println!("{} {}  {}\n  {}\n  {}", if *selected { "UPDATED" } else { "FOLLOWS" }, d.step, short(&d.request, false), d.test, differences.join("\n  "));
                continue;
            }
            Outcome::Unplayable(why) => {
                row.unplayable += 1;
                total.unplayable += 1;
                if o.trace.is_none() {
                    continue;
                }
                format!("cannot be replayed: {why}")
            }
            Outcome::Fail(text) => text.clone(),
        };
        if shown < o.show && !o.summary {
            println!("FAIL {}  {}\n  {}\n  {text}", d.step, short(&d.request, o.full), short(&d.test, o.full));
        }
        shown += 1;
    }
    if !o.summary {
        if shown > o.show {
            println!("... {} more", shown - o.show);
        }
        println!("\n{:>6} / {:<6} route", "pass", "steps");
        for (route, c) in routes.iter().filter(|(_, c)| !o.failing || c.pass < c.total) {
            let note = [(c.unplayable, "cannot be replayed"), (c.updated, "updated"), (c.total - c.pass - c.unplayable - c.updated, "wrong")];
            let note: Vec<String> = note.iter().filter(|(n, _)| *n > 0).map(|(n, w)| format!("{n} {w}")).collect();
            println!("{:>6} / {:<6} {route}{}", c.pass, c.total, if note.is_empty() { String::new() } else { format!("   ({})", note.join(", ")) });
        }
    }
    if !same_columns {
        println!("\nThe tables have other columns than the recording. New ones are not compared until `--migrate` has written them.");
    }
    let wrong = total.total - total.pass - total.unplayable - total.updated;
    println!(
        "\n{} of {} steps pass; {wrong} wrong, {} updated, {} cannot be replayed. {} traces, {:.1} s",
        total.pass, total.total, total.updated, total.unplayable, order.len(), started.elapsed().as_secs_f64(),
    );
    if wrong == 0 && broken == 0 {
        return ExitCode::SUCCESS;
    }
    println!("README.md says what to do when an answer is meant to change.");
    ExitCode::FAILURE
}
