//! Deterministic TypeScript/Rust parity for #63505: exact wire JSON for `method_results`, exact issue order for
//! the three new non-blocking flags, and research-method routing. The Bun script computes the TypeScript side;
//! this test computes the Rust side from the same inputs and compares byte for byte.

use serde_json::{Value, json};
use shrincs_api::{
    checker::{
        derive::FindingOutcome, model::FindingBundle, research_evidence::finding_evidence,
        research_methods::research_method, schema::validate_record,
    },
    js,
};
use std::{path::Path, process::Command};

const EVIDENCE_JSON: &str = r#"{"group":"pending","basis":"none","counted_reviews":2,"conflicting_verdicts":false,"narrower_claims":[],"reproduction":"mixed","historical_reproductions":1,"excluded_reproductions":1,"methods":["source","runner","proof"],"method_results":{"source":{"supports":1,"contradicts":0,"inconclusive":0},"runner":{"supports":1,"contradicts":1,"inconclusive":1},"proof":{"supports":0,"contradicts":0,"inconclusive":1}}}"#;

fn checkout() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
}

fn typescript_output() -> Option<Value> {
    let bun = std::env::var("BUN").unwrap_or_else(|_| "bun".into());
    if !Command::new(&bun).arg("--version").output().is_ok_and(|o| o.status.success()) {
        if std::env::var_os("CI").is_some() {
            panic!("the deterministic rules parity check needs Bun");
        }
        eprintln!("SKIPPED: issue_63505_parity not compared with checker/, because there is no Bun");
        return None;
    }
    let script = checkout().join("rust-api/tests/rules/issue-63505.ts");
    let made = Command::new(&bun).arg(&script).output().unwrap();
    assert!(
        made.status.success(),
        "issue-63505.ts failed:\n{}",
        String::from_utf8_lossy(&made.stderr),
    );
    Some(serde_json::from_slice(&made.stdout).expect("JSON from issue-63505.ts"))
}

#[test]
fn method_results_wire_json_and_flag_ordering_match_typescript() {
    let Some(ts) = typescript_output() else { return };

    let evidence = ts["evidence"].as_array().unwrap();
    for (i, case) in evidence.iter().enumerate() {
        let bundle: FindingBundle = serde_json::from_value(case["bundle"].clone()).unwrap();
        let outcome: Option<FindingOutcome> = if case["outcome"].is_null() {
            None
        } else {
            Some(serde_json::from_value(case["outcome"].clone()).unwrap())
        };
        let expected = case["expected"].as_str().unwrap();
        let got = serde_json::to_string(&finding_evidence(&bundle, outcome.as_ref())).unwrap();
        assert_eq!(got, expected, "evidence[{i}] wire JSON differs between TypeScript and Rust");
        if i == 0 {
            assert_eq!(got, EVIDENCE_JSON, "method_results field order or counts changed");
        }
    }

    let issues = ts["issues"].as_array().unwrap();
    for (i, case) in issues.iter().enumerate() {
        let data = case["data"].clone();
        let found: Value = validate_record(
            case["kind"].as_str().unwrap(),
            case["path"].as_str().unwrap(),
            data.as_object().unwrap(),
        )
        .iter()
        .map(|x| json!({ "path": x.path, "rule": x.rule, "message": x.message, "level": x.level.text() }))
        .collect();
        let got = js::stringify(&found);
        assert_eq!(got, case["expected"].as_str().unwrap(), "issues[{i}] wire JSON or ordering differs between TypeScript and Rust");
        if i == 0 {
            let rules: Vec<&str> = found.as_array().unwrap().iter().map(|x| x["rule"].as_str().unwrap()).collect();
            assert_eq!(
                rules,
                [
                    "receipt.runner-without-reproduction",
                    "receipt.runner-without-reproduction",
                    "review.severity-definition-mismatch",
                    "receipt.verdict-polarity-conflict",
                ],
            );
        }
    }

    let methods = ts["methods"].as_array().unwrap();
    for case in methods {
        let kind = case["kind"].as_str().unwrap();
        let targets: Vec<String> = case["targets"].as_array().unwrap().iter().map(|t| t.as_str().unwrap().to_owned()).collect();
        let got = research_method(kind, &targets).unwrap_or(Value::Null);
        assert_eq!(
            js::stringify(&got),
            case["expected"].as_str().unwrap(),
            "research_method({kind}, {targets:?}) differs between TypeScript and Rust",
        );
    }
}
