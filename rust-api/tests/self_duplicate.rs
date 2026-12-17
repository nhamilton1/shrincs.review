//! Regression for #56718: a retry that matches the reporter's own just-filed open issue returns that
//! issue without reserving or posting a self +1; another reporter still gets their +1 comment. The
//! broker projection, missing or malformed markers and the audit rows are covered as well.
mod common;
use common::{Env, Fake, fixture, ok};
use futures_util::{FutureExt, future::BoxFuture};
use serde_json::{Value, json};
use shrincs_api::{
    bugreport::file_bug,
    context::{CallError, Flags, Outbound},
    db::Db,
    issuefiler::{Broker, BrokerIssueFiler, Invoker},
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

/// The broker keeps only the final attribution marker, as the real client does for a search result.
fn projected(issue: &Value) -> Value {
    let mut shown = issue.clone();
    let marker = issue.get("body").and_then(Value::as_str)
        .and_then(|body| body.lines().rev().map(str::trim).find(|line| !line.is_empty()))
        .filter(|line| line.starts_with("<!-- shrincs-report: v1 "));
    match marker {
        Some(marker) => shown["body"] = marker.into(),
        None => {
            if let Some(o) = shown.as_object_mut() {
                o.remove("body");
            }
        }
    }
    shown
}

struct Wire {
    issues: Vec<Value>,
    comments: Vec<Value>,
    creates: usize,
    lose_create: bool,
    next_number: u32,
}

impl Default for Wire {
    fn default() -> Self {
        Wire { issues: Vec::new(), comments: Vec::new(), creates: 0, lose_create: true, next_number: 1 }
    }
}

#[derive(Clone)]
struct Filer(Arc<Mutex<Wire>>);

impl Outbound for Filer {
    fn call(&self, dep: &str, function: &str, args: &[Value]) -> Result<Value, CallError> {
        if dep != "issueFiler" {
            return Err(CallError::NotPorted("self-duplicate test"));
        }
        let mut wire = self.0.lock().unwrap();
        match function {
            "hasIssuesWrite" => Ok(json!(true)),
            "searchOpenBugs" | "searchOpenIssues" => Ok(Value::Array(wire.issues.iter().map(projected).collect())),
            "create" => {
                let number = wire.next_number;
                wire.next_number += 1;
                wire.creates += 1;
                let url = format!("https://github.com/shrincsnet/shrincs.review/issues/{number}");
                let issue = json!({
                    "number": number,
                    "url": url.clone(),
                    "title": args[0].clone(),
                    "labels": args[2].clone(),
                    "body": args[1].clone(),
                });
                wire.issues.push(issue);
                if wire.lose_create {
                    wire.lose_create = false;
                    return Err(CallError::Pending);
                }
                Ok(json!({ "number": number, "url": url }))
            }
            "comment" => {
                let number = args[0].as_i64().unwrap_or(0);
                wire.comments.push(json!({ "issue": number, "body": args[1].clone() }));
                let ordinal = wire.comments.len();
                Ok(json!({ "url": format!("https://github.com/shrincsnet/shrincs.review/issues/{number}#issuecomment-{ordinal}") }))
            }
            _ => Err(CallError::NotPorted("self-duplicate test")),
        }
    }
}

impl Filer {
    fn snapshot(&self) -> (String, usize, Vec<Value>) {
        let wire = self.0.lock().unwrap();
        let url = wire.issues.first().and_then(|i| i["url"].as_str()).unwrap_or("").to_owned();
        (url, wire.creates, wire.comments.clone())
    }
}

fn report() -> Value {
    json!({
        "title": "Merge queue stalls on a green record PR",
        "component": "merge-queue",
        "severity": "major",
        "steps": "1. Open a green record PR and wait for the merge queue",
        "expected": "merged",
        "actual": "stuck"
    })
}

fn env_with(wire: Filer) -> Env {
    let env = Env::at(&fixture(), Box::new(wire), common::NOW);
    *env.app.flags.write() = Arc::new(Flags { issue_filer: true, ..Default::default() });
    env
}

#[test]
fn a_lost_response_retry_returns_the_own_issue_without_a_self_plus_one() {
    let filer = Filer(Arc::new(Mutex::new(Wire::default())));
    let env = env_with(filer.clone());
    let ctx = env.app.ctx(Db::hold(&env.db));
    let report = report();
    let body = report.as_object().unwrap();

    // The first create reaches GitHub, but its answer is lost before local settlement.
    let first = file_bug(&ctx, 501, body, "req-first").unwrap();
    assert_eq!(first["status"].as_str(), Some("manual"));
    assert_eq!(first["reason"].as_str(), Some("issue-filer-unavailable"));
    assert_eq!(first["outcome_uncertain"], json!(true));
    assert_eq!(first["retryable"], json!(false));
    let first_report = first["report"].as_str().unwrap().to_owned();

    let (url, creates, comments) = filer.snapshot();
    assert_eq!(creates, 1);
    assert!(comments.is_empty());
    assert!(url.starts_with("https://github.com/shrincsnet/shrincs.review/issues/"));

    // Retrying with a fresh local receipt finds the reporter's own issue: no reservation, no comment.
    let retry = file_bug(&ctx, 501, body, "req-retry").unwrap();
    assert_eq!(retry["status"].as_str(), Some("plus-one"));
    assert_eq!(retry["duplicate_of"].as_str(), Some(url.as_str()));
    assert_eq!(retry["comment_url"], Value::Null);
    assert!(retry["comment_skipped"].as_str().is_some_and(|s| s.contains("own issue")));
    assert_eq!(retry["issue_number"], json!(1));
    let retry_report = retry["report"].as_str().unwrap().to_owned();
    let (retry_url, retry_creates, retry_comments) = filer.snapshot();
    assert_eq!(retry_url, url);
    assert_eq!(retry_creates, 1);
    assert!(retry_comments.is_empty());

    // A distinct reporter matching the same open issue still gets their +1 comment.
    let other = file_bug(&ctx, 502, body, "req-other").unwrap();
    assert_eq!(other["status"].as_str(), Some("plus-one"));
    assert_eq!(other["duplicate_of"].as_str(), Some(url.as_str()));
    assert_eq!(other["comment_skipped"], Value::Null);
    let other_report = other["report"].as_str().unwrap().to_owned();
    let expected_comment = format!("{url}#issuecomment-1");
    assert_eq!(other["comment_url"].as_str(), Some(expected_comment.as_str()));
    let (_, final_creates, final_comments) = filer.snapshot();
    assert_eq!(final_creates, 1);
    assert_eq!(final_comments.len(), 1);
    assert_eq!(final_comments[0]["issue"], json!(1));
    assert!(final_comments[0]["body"].as_str().is_some_and(|b| b.starts_with("+1 from")));

    let rows = ctx.db.all::<Value>("SELECT reporter, outcome, issue_url FROM bug_reports ORDER BY rowid", []).unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0], json!({ "reporter": 501, "outcome": "manual", "issue_url": null }));
    assert_eq!(rows[1], json!({ "reporter": 501, "outcome": "plus-one", "issue_url": null }));
    assert_eq!(rows[2], json!({ "reporter": 502, "outcome": "plus-one", "issue_url": url.as_str() }));

    let audits = ctx.db.all::<Value>(
        "SELECT actor, op, object, request_id, new_state,
                json_extract(data, '$.kind') AS kind, json_extract(data, '$.component') AS component,
                json_extract(data, '$.severity') AS severity, json_extract(data, '$.issue') AS issue,
                json_extract(data, '$.duplicate_of') AS duplicate_of, json_extract(data, '$.comment_skipped') AS comment_skipped,
                json_extract(data, '$.outcome_uncertain') AS outcome_uncertain, json_extract(data, '$.retryable') AS retryable,
                json_extract(data, '$.redacted') AS redacted
         FROM audit WHERE op LIKE 'report.bug.%' ORDER BY seq",
        [],
    ).unwrap();
    assert_eq!(audits, [
        json!({
            "actor": "u501", "op": "report.bug.manual", "object": first_report, "request_id": "req-first", "new_state": "manual",
            "kind": "bug", "component": "merge-queue", "severity": "major", "issue": null, "duplicate_of": null, "comment_skipped": null,
            "outcome_uncertain": 1, "retryable": 0, "redacted": 0,
        }),
        json!({
            "actor": "u501", "op": "report.bug.plus-one", "object": retry_report, "request_id": "req-retry", "new_state": "plus-one",
            "kind": "bug", "component": "merge-queue", "severity": "major", "issue": null, "duplicate_of": url.as_str(), "comment_skipped": 1,
            "outcome_uncertain": null, "retryable": null, "redacted": 0,
        }),
        json!({
            "actor": "u502", "op": "report.bug.plus-one", "object": other_report, "request_id": "req-other", "new_state": "plus-one",
            "kind": "bug", "component": "merge-queue", "severity": "major", "issue": url.as_str(), "duplicate_of": null, "comment_skipped": null,
            "outcome_uncertain": null, "retryable": null, "redacted": 0,
        }),
    ]);
}

#[test]
fn missing_or_malformed_markers_never_skip_the_plus_one() {
    let marker = |reporter: &str, kind: &str| format!("<!-- shrincs-report: v1 report=BUG-example reporter_id={reporter} login=user kind={kind} -->");
    let cases = [
        ("missing body", None),
        ("null body", Some(Value::Null)),
        ("non-final marker", Some(json!(format!("{}\ntrailing", marker("501", "bug"))))),
        ("marker quoted in text", Some(json!(format!("See this marker:\n> {}", marker("501", "bug"))))),
        ("malformed suffix", Some(json!(format!("{} trailing", marker("501", "bug"))))),
        ("malformed kind", Some(json!(marker("501", "other")))),
        ("missing kind", Some(json!(marker("501", "bug").replace(" kind=bug", "")))),
        ("zero reporter id", Some(json!(marker("0", "bug")))),
        ("other reporter id prefix", Some(json!(marker("5012", "bug")))),
    ];
    let issue_url = "https://github.com/shrincsnet/shrincs.review/issues/9";
    for (name, issue_body) in cases {
        let mut issue = json!({
            "number": 9,
            "url": issue_url,
            "title": "bug: merge-queue: Merge queue stalls on a green record PR",
            "labels": ["kind:platform", "bug", "reported-via-api", "component:merge-queue"],
        });
        if let Some(body) = issue_body {
            issue["body"] = body;
        }
        let filer = Filer(Arc::new(Mutex::new(Wire { issues: vec![issue], ..Default::default() })));
        let env = env_with(filer.clone());
        let ctx = env.app.ctx(Db::hold(&env.db));
        let report = report();
        let answer = file_bug(&ctx, 501, report.as_object().unwrap(), "req-case").unwrap();
        assert_eq!(answer["status"].as_str(), Some("plus-one"), "{name}: {answer}");
        assert_eq!(answer["duplicate_of"], json!(issue_url), "{name}: {answer}");
        assert_eq!(answer["comment_skipped"], Value::Null, "{name}: {answer}");
        assert!(answer["comment_url"].as_str().is_some_and(|c| c.starts_with(issue_url)), "{name}: {answer}");
        let (_, creates, comments) = filer.snapshot();
        assert_eq!((creates, comments.len()), (0, 1), "{name}");
        let row = ctx.db.get::<Value>("SELECT outcome, issue_url FROM bug_reports", []).unwrap().unwrap();
        assert_eq!(row, json!({ "outcome": "plus-one", "issue_url": issue_url }), "{name}");
    }
}

struct TokenSource;
impl Invoker for TokenSource {
    fn invoke(&self, function: &str, payload: Value) -> BoxFuture<'static, Result<Value, String>> {
        assert_eq!((function, payload), ("broker-reporter", json!({ "action": "token" })));
        async { Ok::<Value, String>(json!({ "token": "tok", "expires_at": "2099-01-01T00:00:00Z", "permissions": { "issues": "write" } })) }.boxed()
    }
}

#[tokio::test]
async fn the_broker_projection_forwards_only_a_well_formed_final_marker() {
    let marker = "<!-- shrincs-report: v1 report=BUG-example reporter_id=501 login=user kind=bug -->";
    let issues = json!([
        { "number": 1, "html_url": "u1", "title": "Bug", "labels": ["bug"], "body": format!("Details\n\n{marker}\n") },
        { "number": 2, "html_url": "u2", "title": "Bug", "labels": ["bug"], "body": format!("\n  {marker}  \n\n") },
        { "number": 3, "html_url": "u3", "title": "Bug", "labels": ["bug"] },
        { "number": 4, "html_url": "u4", "title": "Bug", "labels": ["bug"], "body": Value::Null },
        { "number": 5, "html_url": "u5", "title": "Bug", "labels": ["bug"], "body": format!("{marker}\ntrailing") },
        { "number": 6, "html_url": "u6", "title": "Bug", "labels": ["bug"], "body": format!("{marker} trailing") },
        { "number": 7, "html_url": "u7", "title": "Bug", "labels": ["bug"], "body": "<!-- shrincs-report: v1 report=BUG-example reporter_id=501 login=user -->" },
        { "number": 8, "html_url": "u8", "title": "Bug", "labels": ["bug"], "body": marker, "pull_request": {} },
    ]);
    let f = Fake::new(move |_| ok(issues.clone())).await;
    let client = BrokerIssueFiler {
        http: f.http(),
        api: f.at(),
        repo: "shrincsnet/shrincs.review".into(),
        broker: Arc::new(Broker::new(Arc::new(TokenSource), "broker-reporter", Duration::from_secs(10))),
        timeout: Duration::from_secs(10),
    };
    let got = match client.call("searchOpenBugs", &[], None).await {
        Ok(v) => v,
        Err(_) => panic!("the broker projection call failed"),
    };
    let rows = got.as_array().unwrap();
    assert_eq!(rows.len(), 7);
    assert_eq!(rows[0]["body"], json!(marker));
    assert_eq!(rows[1]["body"], json!(marker));
    for row in &rows[2..] {
        assert!(row.get("body").is_none(), "{row}");
    }
    assert_eq!(rows.iter().map(|r| r["number"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 3, 4, 5, 6, 7]);
}
