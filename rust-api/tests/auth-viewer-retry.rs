//! Device sign-in retries one transient viewer read after approval and never repeats the exchange (#51181, #52313).
//! The fake GitHub runs in process: no HTTP requests and no real credentials.
mod common;
use common::{Clock, NOW, checkout, fixture};
use serde_json::{Value, json};
use shrincs_api::{
    audit::all_audit,
    auth,
    checker::loader,
    context::{ApiConfig, ApiSecrets, App, CallError, Content, Ctx, DiskLoader, Flags, Outbound},
    db::{Db, Shared, open_db},
    github::transient_viewer_failure,
    util::{ApiError, Category, DAY, Error, iso},
};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, atomic::AtomicI64},
};

const GITHUB_TOKEN: &str = "gho_test_token_not_real";
const DEVICE_CODE: &str = "device-code-test-only";
const PERSON: i64 = 106;
const LOGIN: &str = "retry-viewer";

#[derive(Clone, Debug, PartialEq)]
struct Call {
    function: String,
    args: Vec<Value>,
}

struct FakeGitHub {
    calls: Mutex<Vec<Call>>,
    viewer: Mutex<VecDeque<Result<Value, ApiError>>>,
    poll: Mutex<VecDeque<Result<Value, ApiError>>>,
}

impl FakeGitHub {
    fn new() -> Arc<FakeGitHub> {
        Arc::new(FakeGitHub {
            calls: Mutex::new(Vec::new()),
            viewer: Mutex::new(VecDeque::new()),
            poll: Mutex::new(VecDeque::new()),
        })
    }
    fn queue_viewer(&self, replies: impl IntoIterator<Item = Result<Value, ApiError>>) {
        self.viewer.lock().unwrap().extend(replies);
    }
    fn queue_poll(&self, replies: impl IntoIterator<Item = Result<Value, ApiError>>) {
        self.poll.lock().unwrap().extend(replies);
    }
    fn calls_to(&self, function: &str) -> Vec<Call> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.function.as_str() == function)
            .cloned()
            .collect()
    }
}

struct GitHubOutbound(Arc<FakeGitHub>);

impl Outbound for GitHubOutbound {
    fn call(&self, dep: &str, function: &str, args: &[Value]) -> Result<Value, CallError> {
        assert_eq!(dep, "github");
        self.0.calls.lock().unwrap().push(Call {
            function: function.to_owned(),
            args: args.to_vec(),
        });
        let reply = match function {
            "startDeviceFlow" => Ok(json!({
                "device_code": DEVICE_CODE,
                "user_code": "ABCD-1234",
                "verification_uri": "https://github.com/login/device",
                "interval": 5,
                "expires_in": 900,
            })),
            "pollDeviceFlow" => self.0.poll.lock().unwrap().pop_front().unwrap_or_else(|| {
                Err(ApiError::new(
                    Category::Unavailable,
                    "unexpected-github-poll",
                ))
            }),
            "fetchViewer" => self
                .0
                .viewer
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| {
                    Err(ApiError::new(
                        Category::Unavailable,
                        "unexpected-github-viewer",
                    ))
                }),
            _ => return Err(CallError::NotPorted("github test client")),
        };
        reply.map_err(CallError::Api)
    }
}

fn viewer(database_id: i64, login: &str) -> Value {
    json!({
        "databaseId": database_id,
        "login": login,
        "createdAt": "2015-01-01T00:00:00Z",
        "contributionsByMonth": { "2026-10": 4 }
    })
}

fn viewer_error(category: Category, reason: &str) -> Result<Value, ApiError> {
    Err(ApiError::new(category, reason))
}

fn unavailable(reason: &str) -> Result<Value, ApiError> {
    viewer_error(Category::Unavailable, reason)
}

fn approved() -> Result<Value, ApiError> {
    Ok(json!({ "status": "ok", "token": GITHUB_TOKEN }))
}

struct Env {
    app: Arc<App>,
    db: Shared,
}

impl Env {
    fn new(gh: Arc<FakeGitHub>) -> Env {
        let root = fixture();
        let repo = Arc::new(loader::load_repo(&root).unwrap());
        let content = Content {
            policy: loader::load_policy(checkout()).unwrap().into(),
            governance: loader::load_governance(&root).unwrap().into(),
            repo: Some(repo),
            repo_root: root.to_str().unwrap().into(),
        };
        let app = Arc::new(App::new(
            Box::new(Clock(Arc::new(AtomicI64::new(NOW)))),
            Box::new(GitHubOutbound(gh)),
            Box::new(DiskLoader),
            ApiConfig::default(),
            ApiSecrets::default(),
            Flags::default(),
            content,
        ));
        Env {
            app,
            db: open_db(None).unwrap(),
        }
    }
    fn ctx(&self) -> Ctx {
        self.app.ctx(Db::hold(&self.db))
    }
}

fn start_device_poll(ctx: &Ctx) -> String {
    let started = auth::device_start(ctx, "start").unwrap();
    started["poll_token"].as_str().unwrap().to_owned()
}

fn flow_state(ctx: &Ctx) -> (i64, String) {
    ctx.db
        .get::<(i64, String)>("SELECT done, device_code FROM device_flows", [])
        .unwrap()
        .unwrap()
}

fn session_count(ctx: &Ctx) -> i64 {
    ctx.db.count("SELECT COUNT(*) FROM sessions", []).unwrap()
}

fn api_error(error: Error) -> ApiError {
    match error {
        Error::Api(e) => *e,
        other => panic!("expected an API error, got {other:?}"),
    }
}

#[test]
fn approved_device_sign_in_retries_a_transient_viewer_read_without_repeating_the_exchange() {
    let from = iso(NOW - 365 * DAY);
    let to = iso(NOW);
    for reason in [
        "github-graphql-timeout",
        "github-graphql-network",
        "github-graphql-unavailable",
        "github-graphql-429",
        "github-graphql-502",
    ] {
        let gh = FakeGitHub::new();
        gh.queue_poll([approved()]);
        gh.queue_viewer([unavailable(reason), Ok(viewer(PERSON, LOGIN))]);
        let env = Env::new(gh.clone());
        let ctx = env.ctx();
        let poll = start_device_poll(&ctx);
        let result =
            auth::device_poll(&ctx, &poll, "poll").unwrap_or_else(|e| panic!("{reason}: {e:?}"));
        assert_eq!(result["status"], json!("ok"), "{reason}");
        assert_eq!(
            result["person"],
            json!({ "id": PERSON, "login": LOGIN }),
            "{reason}"
        );

        let exchanges = gh.calls_to("pollDeviceFlow");
        assert_eq!(
            exchanges.len(),
            1,
            "the exchange must not repeat ({reason})"
        );
        assert_eq!(exchanges[0].args, vec![json!(DEVICE_CODE)], "{reason}");
        let reads = gh.calls_to("fetchViewer");
        assert_eq!(
            reads.len(),
            2,
            "one transient failure and one successful retry ({reason})"
        );
        assert_eq!(
            reads[0].args,
            vec![json!(GITHUB_TOKEN), json!(from), json!(to)],
            "{reason}"
        );
        assert_eq!(
            reads[1].args, reads[0].args,
            "the retry keeps the same token and window ({reason})"
        );

        assert_eq!(flow_state(&ctx), (1, String::new()), "{reason}");
        assert_eq!(session_count(&ctx), 1, "{reason}");
        let replay = auth::device_poll(&ctx, &poll, "poll-replay").unwrap();
        assert_eq!(replay, result, "{reason}");
        assert_eq!(
            gh.calls_to("pollDeviceFlow").len(),
            1,
            "replay must not exchange again ({reason})"
        );
        assert_eq!(
            gh.calls_to("fetchViewer").len(),
            2,
            "replay must not read the viewer again ({reason})"
        );

        let audit = serde_json::to_string(&all_audit(&ctx.db).unwrap()).unwrap();
        assert!(
            !audit.contains(GITHUB_TOKEN),
            "GitHub token leaked into audit ({reason})"
        );
        assert!(
            !audit.contains(DEVICE_CODE),
            "device code leaked into audit ({reason})"
        );
        assert!(
            !audit.contains(poll.as_str()),
            "poll token leaked into audit ({reason})"
        );
    }
}

#[test]
fn approved_device_sign_in_stops_after_one_transient_viewer_retry() {
    let gh = FakeGitHub::new();
    gh.queue_poll([approved()]);
    gh.queue_viewer([
        unavailable("github-graphql-timeout"),
        unavailable("github-graphql-503"),
    ]);
    let env = Env::new(gh.clone());
    let ctx = env.ctx();
    let poll = start_device_poll(&ctx);
    let error = api_error(auth::device_poll(&ctx, &poll, "poll").unwrap_err());
    assert_eq!(
        (error.category, error.reason.as_deref(), error.status),
        (Category::Unavailable, Some("github-graphql-503"), 503)
    );
    assert_eq!(gh.calls_to("pollDeviceFlow").len(), 1);
    assert_eq!(gh.calls_to("fetchViewer").len(), 2);
    assert_eq!(flow_state(&ctx), (0, DEVICE_CODE.to_owned()));
    assert_eq!(session_count(&ctx), 0);
}

#[test]
fn permanent_viewer_failures_are_not_retried() {
    for (category, reason) in [
        (Category::Unavailable, "github-graphql-401"),
        (Category::Unavailable, "github-graphql-403"),
        (Category::Unavailable, "github-graphql-errors"),
        (Category::Unavailable, "github-graphql-empty"),
        (Category::Unavailable, "github-graphql-invalid-json"),
        (Category::InvalidInput, "login-not-found"),
    ] {
        let gh = FakeGitHub::new();
        gh.queue_poll([approved()]);
        gh.queue_viewer([viewer_error(category, reason)]);
        let env = Env::new(gh.clone());
        let ctx = env.ctx();
        let poll = start_device_poll(&ctx);
        let error = api_error(auth::device_poll(&ctx, &poll, "poll").unwrap_err());
        assert_eq!(
            (error.category, error.reason.as_deref(), error.status),
            (category, Some(reason), category.status()),
            "{reason}"
        );
        assert_eq!(gh.calls_to("pollDeviceFlow").len(), 1, "{reason}");
        assert_eq!(
            gh.calls_to("fetchViewer").len(),
            1,
            "permanent viewer failure must not retry ({reason})"
        );
        assert_eq!(flow_state(&ctx), (0, DEVICE_CODE.to_owned()), "{reason}");
        assert_eq!(session_count(&ctx), 0, "{reason}");
    }
}

#[test]
fn transient_exchange_failure_is_not_retried() {
    let gh = FakeGitHub::new();
    gh.queue_poll([unavailable("github-device-poll-timeout")]);
    let env = Env::new(gh.clone());
    let ctx = env.ctx();
    let poll = start_device_poll(&ctx);
    let error = api_error(auth::device_poll(&ctx, &poll, "poll").unwrap_err());
    assert_eq!(
        (error.category, error.reason.as_deref(), error.status),
        (
            Category::Unavailable,
            Some("github-device-poll-timeout"),
            503
        )
    );
    assert_eq!(gh.calls_to("pollDeviceFlow").len(), 1);
    assert!(gh.calls_to("fetchViewer").is_empty());
    assert_eq!(flow_state(&ctx), (0, DEVICE_CODE.to_owned()));
    assert_eq!(session_count(&ctx), 0);
}

#[test]
fn browser_sign_in_does_not_retry_a_transient_viewer_failure() {
    let gh = FakeGitHub::new();
    gh.queue_viewer([
        unavailable("github-graphql-timeout"),
        Ok(viewer(PERSON, LOGIN)),
    ]);
    let env = Env::new(gh.clone());
    let ctx = env.ctx();
    let error =
        api_error(auth::sign_in(&ctx, GITHUB_TOKEN, "browser", "callback", None).unwrap_err());
    assert_eq!(
        (error.category, error.reason.as_deref(), error.status),
        (Category::Unavailable, Some("github-graphql-timeout"), 503)
    );
    assert_eq!(gh.calls_to("fetchViewer").len(), 1);
    assert!(gh.calls_to("pollDeviceFlow").is_empty());
    assert_eq!(session_count(&ctx), 0);
}

#[test]
fn only_retryable_graphql_failures_are_transient() {
    for reason in [
        "github-graphql-timeout",
        "github-graphql-network",
        "github-graphql-unavailable",
        "github-graphql-429",
        "github-graphql-500",
        "github-graphql-502",
        "github-graphql-503",
    ] {
        assert!(
            transient_viewer_failure(&ApiError::new(Category::Unavailable, reason)),
            "{reason}"
        );
    }
    for (category, reason) in [
        (Category::Unavailable, "github-graphql-400"),
        (Category::Unavailable, "github-graphql-401"),
        (Category::Unavailable, "github-graphql-403"),
        (Category::Unavailable, "github-graphql-404"),
        (Category::Unavailable, "github-graphql-errors"),
        (Category::Unavailable, "github-graphql-empty"),
        (Category::Unavailable, "github-graphql-invalid-json"),
        (Category::InvalidInput, "login-not-found"),
        (Category::Unavailable, "github-device-poll-timeout"),
        (Category::Unavailable, "github-oauth-exchange-503"),
        (Category::Unavailable, "unexpected-github-viewer"),
    ] {
        assert!(
            !transient_viewer_failure(&ApiError::new(category, reason)),
            "{category:?} {reason}"
        );
    }
}
