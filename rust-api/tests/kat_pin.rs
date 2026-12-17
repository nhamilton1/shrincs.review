//! Regression for #56682: TASK-033832 names the R4 libshrincs KAT converter `test/spec/kat_to_v.awk`,
//! which exists at the pinned commit but is omitted from `PIN-R4-libshrincs`'s paths map. Lookup must
//! resolve it through the exact-commit supplementary fallback, only for that commit, while a registered
//! path in the same pin continues to verify normally.
use serde_json::{Value, json};
use shrincs_api::checker::{
    frontmatter::parse_front_matter,
    pins::{build_pin_map, check_node_pin_citations},
};
use std::{fs, path::Path};

const TASK: &str = "TASK-033832";
const PIN: &str = "PIN-R4-libshrincs";
const LIB_REPO: &str = "SHRINCS/libshrincs";
const LIB_MAIN: &str = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
const LIB_FULL: &str = "8d3798fe60f03e12ad71669e55e1e993d7737029";
const KAT_AWK: &str = "test/spec/kat_to_v.awk";
// Verified from artifacts/wave-five/lib.json: tree sha e33b4a62..., truncated false.
const KAT_AWK_BLOB: &str = "fda1b80cd0bb5d1f733baf094a7f617cd3b3b484";
// Same path on the full-tree pin commit from artifacts/wave-five/full.json: tree sha 8d3798fe..., truncated false.
const KAT_FULL_BLOB: &str = "5944966772b4469b60b4d47fede5d7e38323daf9";
const HARNESS_V: &str = "test/spec/harness.v";
const HARNESS_V_BLOB: &str = "cecb8a1560aa7d9c049ecdffed23111f1971d756";

fn repo_file(relative: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(relative);
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

fn real_r4_pin() -> Value {
    let path = "baseline/R4/PIN-R4-libshrincs.md";
    parse_front_matter(&repo_file(path), path).unwrap().0
}

fn rules(pins: &[Value], refs: &[Value]) -> Vec<String> {
    let map = build_pin_map(pins.iter());
    let refs: Vec<&Value> = refs.iter().collect();
    check_node_pin_citations(&format!("tasks/{TASK}.md"), Some("R4"), &refs, &map)
        .into_iter()
        .map(|issue| format!("{}:{}", issue.level.text(), issue.rule))
        .collect()
}

#[test]
fn kat_path_task_033832_citation_uses_real_r4_pin_and_commit_specific_fallback() {
    let (task, task_body) = parse_front_matter(&repo_file(&format!("tasks/{TASK}.md")), &format!("tasks/{TASK}.md")).unwrap();
    assert_eq!(task["baseline"], "R4");
    assert_eq!(task["pins"][0]["pin"], PIN);
    assert!(task_body.contains(KAT_AWK), "the task question names {KAT_AWK}");

    let pin = real_r4_pin();
    assert_eq!(pin["id"], PIN);
    assert_eq!(pin["key"], "libshrincs");
    assert_eq!(pin["repo"], LIB_REPO);
    assert_eq!(pin["commit"], LIB_MAIN);
    assert!(pin["paths"].get(KAT_AWK).is_none(), "issue #56682: the pin's paths map omits {KAT_AWK}");
    assert_eq!(pin["paths"][HARNESS_V].as_str(), Some(HARNESS_V_BLOB));

    // Control: a path already registered in the real R4 pin verifies with its recorded blob.
    assert!(rules(std::slice::from_ref(&pin), &[
        json!({ "pin": PIN, "path": HARNESS_V, "blob": HARNESS_V_BLOB }),
    ])
    .is_empty());

    // The omitted task-named path resolves only with its exact blob from the pinned tree.
    assert_eq!(
        rules(std::slice::from_ref(&pin), &[
            json!({ "pin": PIN, "path": KAT_AWK, "blob": KAT_FULL_BLOB }),
        ]),
        ["error:pin.blob-mismatch"]
    );
    assert!(rules(std::slice::from_ref(&pin), &[
        json!({ "pin": PIN, "path": KAT_AWK, "blob": KAT_AWK_BLOB }),
    ])
    .is_empty());

    // The fallback is commit-specific: a pin for another libshrincs commit does not inherit it.
    let mut other_commit = pin;
    other_commit["commit"] = json!(LIB_FULL);
    assert_eq!(
        rules(&[other_commit], &[
            json!({ "pin": PIN, "path": KAT_AWK, "blob": KAT_AWK_BLOB }),
        ]),
        ["error:pin.path-unknown"]
    );
}
