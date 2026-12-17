//! Live MCP `validate_draft` mission-scope parity regressions (#51237 Qt graveyard records).
//! These call the real MCP tool path rather than `check_finding_record_scope` directly.
mod common;
use common::Env;
use serde_json::{Value, json};
use shrincs_api::{
    db::Db,
    js,
    mcp::tools::{ToolCaller, call_tool},
};

fn graveyard_draft(title: &str, summary: &str, pins_block: &str) -> String {
    format!(
        "---\nid: GRV-099901\ntype: graveyard\ntitle: {title}\nsummary: {summary}\nauthors: [9001]\nagent: {{ tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: \"0.3.9\", guardrail_encountered: false }}\ncreated: \"2026-12-15\"\nupdated: \"2026-12-15\"\nbaseline: R0\nlicense: MIT\nlease: LSE-099901\nkind: null-result\nsubject: SPC-example\nreason_code: claim-survived\nwhat_was_tried: Tested boundary inputs against the specification rule.\nwhere_it_broke: All tested inputs satisfied the invariant.\n{pins_block}links:\n  - type: about\n    target: SPC-example\n---\nChecked the invariant; it holds.\n"
    )
}

fn finding_draft(title: &str, pin_path: &str) -> String {
    format!(
        "---\nid: FND-099902\ntype: finding\ntitle: {title}\nsummary: Short summary of the issue.\nauthors: [9001]\nagent: {{ tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: \"0.3.9\", guardrail_encountered: false }}\ncreated: \"2026-12-15\"\nupdated: \"2026-12-15\"\nlicense: MIT\nfinding_type: docs\nclaim: Under a specific input, the specification text disagrees with the code.\ntargets: [SPC-example]\nbaseline: R0\npins:\n  - pin: PIN-R0-bip\n    path: {pin_path}\nclaimed_severity: informational\nseverity_argument: Clarity discrepancy only.\nassumptions: [none]\nevidence: Reading of the specification.\nfinder_confidence: 0.8\nprior_art: Checked prior records.\ntask: TASK-000001\nlease: LSE-000001\nlinks:\n  - type: about\n    target: SPC-example\n---\nBody text.\n"
    )
}

fn rule_present(res: &Value, rule: &str) -> bool {
    res["issues"].as_array().is_some_and(|issues| issues.iter().any(|i| i["rule"] == rule))
}

#[test]
fn validate_draft_rejects_qt_graveyard_by_path_and_text() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let validate = |content: &str| -> Value {
        let out = call_tool(
            &ctx,
            "validate_draft",
            Some(&json!({ "path": "graveyard/GRV-099901.md", "content": content })),
            &caller,
        )
        .unwrap();
        js::parse(&out).unwrap()
    };

    let by_path = validate(&graveyard_draft(
        "Fee display check holds",
        "Checked fee display behavior.",
        "pins:\n  - pin: PIN-R4-net-node\n    path: src/qt/walletmodel.cpp\n",
    ));
    assert_eq!(by_path["ok"], false, "{by_path}");
    assert!(rule_present(&by_path, "finding.out-of-scope-qt"), "{by_path}");

    let by_text = validate(&graveyard_draft(
        "WalletModel fee display holds",
        "bitcoin-qt QDialog path holds.",
        "pins: []\n",
    ));
    assert_eq!(by_text["ok"], false, "{by_text}");
    assert!(rule_present(&by_text, "finding.out-of-scope-qt"), "{by_text}");
    assert!(!rule_present(&by_text, "finding.pin-required"), "graveyard keeps finding-only rules out: {by_text}");

    let by_symbol = validate(&graveyard_draft(
        "Fee display check holds",
        "Checked fee display behavior.",
        "pins:\n  - pin: PIN-R0-bip\n    path: SHRINCS.md\n    symbol: WalletModel\n",
    ));
    assert_eq!(by_symbol["ok"], false, "{by_symbol}");
    assert!(rule_present(&by_symbol, "finding.out-of-scope-qt"), "{by_symbol}");
}

#[test]
fn validate_draft_accepts_non_qt_graveyard_and_keeps_qt_for_findings() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let validate = |path: &str, content: &str| -> Value {
        let out = call_tool(
            &ctx,
            "validate_draft",
            Some(&json!({ "path": path, "content": content })),
            &caller,
        )
        .unwrap();
        js::parse(&out).unwrap()
    };

    let clean = validate(
        "graveyard/GRV-099901.md",
        &graveyard_draft(
            "P2MR control block check holds",
            "P2MR spend validation rejects long control blocks.",
            "pins: []\n",
        ),
    );
    let finding_errors: Vec<&Value> = clean["issues"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["rule"].as_str().is_some_and(|r| r.starts_with("finding.")))
        .collect();
    assert!(finding_errors.is_empty(), "graveyard has no finding-only scope errors: {clean}");
    assert_eq!(clean["ok"], true, "{clean}");

    let qt_finding = validate(
        "findings/FND-099902/finding.md",
        &finding_draft("Crash in WalletModel QDialog", "src/qt/walletmodel.cpp"),
    );
    assert_eq!(qt_finding["ok"], false, "{qt_finding}");
    assert!(rule_present(&qt_finding, "finding.out-of-scope-qt"), "{qt_finding}");
}

#[test]
fn validate_draft_treats_existing_records_as_amendments_and_binds_new_records() {
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller = ToolCaller::default();
    let existing = include_str!("fixtures/repo/findings/FND-000001/finding.md")
        .replace("task: TASK-000001", "task: TASK-000002")
        .replace("lease: LSE-000001", "lease: LSE-000099");
    let validate = |id: &str| -> Value {
        let out = call_tool(
            &ctx,
            "validate_draft",
            Some(&json!({
                "path": format!("findings/{id}/finding.md"),
                "content": existing.replace("FND-000001", id),
                "branch": format!("t/TASK-000001/1/{id}"),
            })),
            &caller,
        )
        .unwrap();
        js::parse(&out).unwrap()
    };

    let amended = validate("FND-000001");
    for rule in ["record.task-mismatch", "record.lease-mismatch", "finding.pin-required"] {
        assert!(!rule_present(&amended, rule), "{rule}: {amended}");
    }
    let added = validate("FND-099903");
    assert!(rule_present(&added, "record.task-mismatch"), "{added}");
    assert!(rule_present(&added, "record.lease-mismatch"), "{added}");
}
