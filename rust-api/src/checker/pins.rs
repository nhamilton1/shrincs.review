//! Pin citation checks (02 §7.1, §7.4; REQ-1104). Mirrors checker/src/pins.ts.
//! Not ported: `checkPinCitations` and `checkBaselineCurrent`, which read the whole repository for the gate.
use super::issues::{Issue, err, flag};
use crate::{js, util::Object};
use indexmap::IndexMap;
use serde_json::Value;
use std::{borrow::Cow, collections::HashMap, sync::{Arc, LazyLock}};

#[derive(serde::Deserialize)]
struct SupplementaryCitation {
    key: String,
    repo: String,
    commit: String,
    path: String,
    blob: String,
}

static SUPPLEMENTARY_CITATIONS: LazyLock<Vec<SupplementaryCitation>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../checker/src/pin-citations.json")).expect("checker/src/pin-citations.json")
});

/// Verified blobs omitted from a pin's own maps (issues #40686, #54672, #54673, #39365), matched by exact pin
/// identity and path. May fill an omitted path or replace only a directory-level `unverified` entry; never replaces
/// an explicit listed path or changes whether a pin is treated as a whole-tree reference.
fn supplementary_blob(pin: &Value, path: &str) -> Option<&'static str> {
    let (key, repo, commit) = (
        pin.get("key").and_then(Value::as_str)?,
        pin.get("repo").and_then(Value::as_str)?,
        pin.get("commit").and_then(Value::as_str)?,
    );
    SUPPLEMENTARY_CITATIONS.iter()
        .find(|entry| entry.key == key && entry.repo == repo && entry.commit == commit && entry.path == path)
        .map(|entry| entry.blob.as_str())
}

/// Owns its data: the atlas keeps the pins of its content.
pub struct IndexedPin {
    pub data: Value,
    /// Verified path blobs from another baseline's pin of the exact same `(key, repo, commit)` (issue #28806).
    pub same_commit_paths: Arc<IndexMap<String, String>>,
}

impl IndexedPin {
    pub fn paths(&self) -> Option<&Object> {
        self.data.get("paths").and_then(Value::as_object)
    }
    pub fn str(&self, key: &str) -> Option<&str> {
        self.data.get(key)?.as_str()
    }
}

/// The front matter of pins, by ID.
pub fn build_pin_map<'a>(pins: impl IntoIterator<Item = &'a Value> + Clone) -> HashMap<String, IndexedPin> {
    let commit_key = |d: &'a Value| { let text = |k: &str| d.get(k).and_then(Value::as_str); Some((text("key")?, text("repo")?, text("commit")?)) };
    let mut by_commit: HashMap<_, IndexMap<String, String>> = HashMap::new();
    for d in pins.clone() {
        let Some(key) = commit_key(d) else { continue };
        let merged = by_commit.entry(key).or_default();
        for (p, blob) in d.get("paths").and_then(Value::as_object).into_iter().flatten().filter_map(|(p, b)| Some((p, b.as_str()?))) {
            if merged.get(p).is_none_or(|b| b == "unverified") {
                merged.insert(p.clone(), blob.to_owned());
            }
        }
    }
    let by_commit: HashMap<_, Arc<_>> = by_commit.into_iter().map(|(k, paths)| (k, Arc::new(paths))).collect();
    pins.into_iter().filter_map(|d| {
        let same_commit_paths = commit_key(d).and_then(|k| by_commit.get(&k)).cloned().unwrap_or_default();
        Some((d.get("id")?.as_str()?.to_owned(), IndexedPin { data: d.clone(), same_commit_paths }))
    }).collect()
}

/// Check one node's `pins[]` citations (the entries that are objects) against the pre-indexed baseline pin map.
pub fn check_node_pin_citations(path: &str, baseline: Option<&str>, refs: &[&Value], pins: &HashMap<String, IndexedPin>) -> Vec<Issue> {
    static PIN_ID: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new("^PIN-(R[0-9]+|EXT)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$").unwrap());
    static GITHUB_FILE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^https://github\.com/[^/]+/[^/]+/(?:blob|tree)/").unwrap());
    let mut issues = vec![];
    for (i, r) in refs.iter().enumerate() {
        // Schema reports a pin ID that is no text.
        let Some(id) = r.get("pin").and_then(Value::as_str) else { continue };
        let at = format!("pins[{i}] ({id})");
        let Some(pin) = pins.get(id) else {
            issues.push(err(path, "pin.unknown", format!("{at}: no such pin file in baseline/")));
            continue;
        };
        if let Some(of) = PIN_ID.captures(id).map(|m| m.get(1).unwrap().as_str()) && of != "EXT" && let Some(b) = baseline.filter(|b| !b.is_empty() && *b != of) {
            issues.push(err(path, "pin.baseline-mismatch", format!("{at}: pin belongs to {of}, but the node's baseline is {b} (02 §7.4)")));
        }
        let (file, blob) = (r.get("path").and_then(Value::as_str), r.get("blob"));
        let written = js::text_of(blob);
        if let Some(file) = file {
            let has_paths = pin.paths().is_some_and(|p| !p.is_empty()) || !pin.same_commit_paths.is_empty();
            let exact = if has_paths { pin.paths().and_then(|paths| paths.get(file)) } else { None };
            // Directory entries (`dir/`, value `unverified`) cover every path below them.
            let directory = if has_paths && exact.is_none() {
                pin.paths().and_then(|paths| paths.iter().find(|(dir, _)| dir.ends_with('/') && file.starts_with(dir.as_str())).map(|(_, v)| v))
            } else {
                None
            };
            let mut recorded = exact.or(directory).map(|v| js::text_of(Some(v)))
                .or_else(|| if has_paths { pin.same_commit_paths.get(file).map(|b| b.into()) } else { None });
            if recorded.is_none() || (directory.is_some() && recorded.as_deref() == Some("unverified")) {
                if let Some(verified) = supplementary_blob(&pin.data, file) {
                    recorded = Some(Cow::Borrowed(verified));
                }
            }
            match recorded.as_deref() {
                None if has_paths => issues.push(err(path, "pin.path-unknown", format!("{at}: path {file} is not listed in {id}"))),
                None if blob.is_some() => {
                    issues.push(err(path, "pin.path-unknown", format!("{at}: {id} lists no paths, so blob {written} cannot be verified")));
                }
                None => {}
                Some("unverified") if blob.is_some() => {
                    issues.push(flag(path, "pin.blob-unverified", format!("{at}: {id} records no verified blob for {file}, so blob {written} cannot be checked")));
                }
                Some("unverified") => {}
                Some(recorded) => if blob.is_some_and(|b| b.as_str() != Some(recorded)) {
                    issues.push(err(path, "pin.blob-mismatch", format!("{at}: blob {written} does not match {recorded} recorded in {id} (02 §7.4)")));
                }
            }
        }
        if let Some(link) = r.get("permalink").and_then(Value::as_str).filter(|l| GITHUB_FILE.is_match(l))
            && let Some(commit) = pin.data.get("commit").and_then(Value::as_str).filter(|c| !link.contains(&format!("/{c}/")))
        {
            issues.push(err(path, "pin.permalink-commit", format!("{at}: permalink must be pinned to commit {commit}")));
        }
    }
    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NET_KEY: &str = "net-node";
    const NET_REPO: &str = "shrincsnet/bitcoin-dev";
    const NET_COMMIT: &str = "d8b78453361927175ce9c3c4465bd9294659f26a";
    const UTIL_CPP: &str = "5ebd5dcd0372bc3068fd47ce5bacea12c48806e3";
    const UTIL_H: &str = "949a2759101c7ad4691bdc708e1a248a128c9c50";
    const FLOCK_KEY: &str = "impl-flockroot";
    const FLOCK_REPO: &str = "starius/flockroot";
    const FLOCK_COMMIT: &str = "246f2559e7447f2471f5b0cddfb625232b7ce00d";
    const SHRINCS_RS: &str = "08661ffe45bae8db197291797ce9e998eda3f622";
    const TRACE_RS: &str = "6631d3c8470292f8afeb9ffa1a84b03da745ee39";
    const LIB_REPO: &str = "SHRINCS/libshrincs";
    const LIB_MAIN: &str = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
    const LIB_FULL: &str = "8d3798fe60f03e12ad71669e55e1e993d7737029";
    const DECL_AWK: &str = "f892433550476735600e45881ef055e6a5f79fbe";
    const AUDIT_TEST: &str = "acf0e5d576322d940ee55380b26d70c51b82a820";

    fn pin(id: &str, key: &str, repo: &str, commit: &str, paths: Value) -> Value {
        json!({ "id": id, "key": key, "repo": repo, "commit": commit, "paths": paths })
    }

    fn net_pin(paths: Value) -> Value {
        pin("PIN-R4-net-node", NET_KEY, NET_REPO, NET_COMMIT, paths)
    }

    fn flock_pin() -> Value {
        pin("PIN-R4-impl-flockroot", FLOCK_KEY, FLOCK_REPO, FLOCK_COMMIT, json!({}))
    }

    fn check(pins: &[Value], refs: &[Value]) -> Vec<String> {
        let map = build_pin_map(pins.iter());
        let refs: Vec<&Value> = refs.iter().collect();
        check_node_pin_citations("graveyard/GRV-999999.md", Some("R4"), &refs, &map)
            .into_iter()
            .map(|i| format!("{}:{}", i.level.text(), i.rule))
            .collect()
    }

    #[test]
    fn supplementary_paths_require_exact_key_repo_commit_and_path() {
        let net = net_pin(json!({ "src/existing.cpp": "a".repeat(40) }));
        let flock = flock_pin();
        assert!(check(&[net], &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": UTIL_CPP }),
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.h", "blob": UTIL_H }),
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.h" }),
        ]).is_empty());
        assert!(check(&[flock], &[
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/shrincs.rs", "blob": SHRINCS_RS }),
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/trace.rs", "blob": TRACE_RS }),
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/shrincs.rs" }),
        ]).is_empty());
    }

    #[test]
    fn supplementary_paths_reject_wrong_blobs() {
        assert_eq!(check(&[net_pin(json!({}))], &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": TRACE_RS }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch"]);
        assert_eq!(check(&[flock_pin()], &[
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/trace.rs", "blob": SHRINCS_RS }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch"]);
    }

    #[test]
    fn supplementary_paths_do_not_match_another_commit_key_or_repo() {
        let other_commit = "f".repeat(40);
        for (key, repo, commit) in [
            (NET_KEY, NET_REPO, other_commit.as_str()),
            ("other-key", NET_REPO, NET_COMMIT),
            (NET_KEY, "other/bitcoin-dev", NET_COMMIT),
        ] {
            let net = pin("PIN-R4-net-node", key, repo, commit, json!({ "src/existing.cpp": "a".repeat(40) }));
            assert_eq!(check(&[net], &[
                json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": UTIL_CPP }),
            ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown"]);
            let flock = pin("PIN-R4-impl-flockroot", key, repo, commit, json!({}));
            assert_eq!(check(&[flock], &[
                json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/shrincs.rs", "blob": SHRINCS_RS }),
            ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown"]);
        }
    }

    #[test]
    fn whole_tree_no_blob_citations_and_unknown_paths_are_unchanged() {
        assert!(check(&[flock_pin()], &[
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "." }),
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/other.rs" }),
        ]).is_empty());
        assert_eq!(check(&[flock_pin()], &[
            json!({ "pin": "PIN-R4-impl-flockroot", "path": ".", "blob": SHRINCS_RS }),
            json!({ "pin": "PIN-R4-impl-flockroot", "path": "src/other.rs", "blob": SHRINCS_RS }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown", "error:pin.path-unknown"]);
        let net = net_pin(json!({ "src/existing.cpp": "a".repeat(40) }));
        assert_eq!(check(&[net], &[
            json!({ "pin": "PIN-R4-net-node", "path": "." }),
            json!({ "pin": "PIN-R4-net-node", "path": "src/other.rs", "blob": UTIL_CPP }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown", "error:pin.path-unknown"]);
    }

    #[test]
    fn original_verified_blobs_and_explicit_unverified_entries_are_not_overridden() {
        let other = "a".repeat(40);
        let listed = net_pin(json!({ "src/rpc/util.cpp": other.as_str() }));
        assert!(check(std::slice::from_ref(&listed), &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": other.as_str() }),
        ]).is_empty());
        assert_eq!(check(&[listed], &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": UTIL_CPP }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch"]);
        let unverified = net_pin(json!({ "src/rpc/util.cpp": "unverified" }));
        assert_eq!(check(&[unverified], &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": UTIL_CPP }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
    }

    #[test]
    fn directory_unverified_resolves_only_exact_supplementary_paths() {
        let directory = net_pin(json!({ "src/": "unverified" }));
        assert!(check(std::slice::from_ref(&directory), &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": UTIL_CPP }),
        ]).is_empty());
        assert_eq!(check(&[directory], &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/other.cpp", "blob": UTIL_CPP }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
    }

    #[test]
    fn libshrincs_audit_paths_verify_with_exact_pin_identity() {
        let lib = pin("PIN-R4-libshrincs", "libshrincs", LIB_REPO, LIB_MAIN, json!({
            "proof/audit/check.sh": "a".repeat(40),
        }));
        assert!(check(&[lib], &[
            json!({ "pin": "PIN-R4-libshrincs", "path": "proof/audit/declarations.awk", "blob": DECL_AWK }),
            json!({ "pin": "PIN-R4-libshrincs", "path": "proof/audit/test.sh", "blob": AUDIT_TEST }),
        ]).is_empty());
        let lib = pin("PIN-R4-libshrincs", "libshrincs", LIB_REPO, LIB_MAIN, json!({}));
        assert_eq!(check(&[lib], &[
            json!({ "pin": "PIN-R4-libshrincs", "path": "proof/audit/declarations.awk", "blob": AUDIT_TEST }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch"]);
        let other_commit = "f".repeat(40);
        let other_commit = pin("PIN-R4-libshrincs", "libshrincs", LIB_REPO, other_commit.as_str(), json!({
            "proof/audit/check.sh": "a".repeat(40),
        }));
        assert_eq!(check(&[other_commit], &[
            json!({ "pin": "PIN-R4-libshrincs", "path": "proof/audit/declarations.awk", "blob": DECL_AWK }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown"]);
    }

    #[test]
    fn full_ssprove_directory_verifies_only_exact_pinned_paths() {
        let full = pin("PIN-R4-libshrincs-full", "libshrincs-full", LIB_REPO, LIB_FULL, json!({
            "proof/internal/ssprove/": "unverified",
        }));
        assert!(check(std::slice::from_ref(&full), &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/fxmss/leaf/chain_pre/reduction.v", "blob": "d68159d4d29f167be49c69c03c14ff32367b1670" }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/fxmss/theorem.v", "blob": "081ee5e110f0844bff59a243c5ce9a1c3ad1a829" }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/wots/scheme.v", "blob": "8472f55f3ae6000db4dd458df0e92fd1d029b7fe" }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/rom/dspr_instances.v", "blob": "edc900f4788c916b7ccb91176e89982961d983be" }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/lib/chain/core.v", "blob": "0b877d256c7e4940836b4dd9baf338debcd760d3" }),
        ]).is_empty());
        assert_eq!(check(std::slice::from_ref(&full), &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/not-listed.v", "blob": "f".repeat(40) }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
        assert_eq!(check(&[full], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/fxmss/theorem.v", "blob": "f".repeat(40) }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch"]);
        let explicit = pin("PIN-R4-libshrincs-full", "libshrincs-full", LIB_REPO, LIB_FULL, json!({
            "proof/internal/ssprove/fxmss/theorem.v": "unverified",
        }));
        assert_eq!(check(&[explicit], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/fxmss/theorem.v", "blob": "081ee5e110f0844bff59a243c5ce9a1c3ad1a829" }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
        let other_commit = "f".repeat(40);
        let other_commit = pin("PIN-R4-libshrincs-full", "libshrincs-full", LIB_REPO, other_commit.as_str(), json!({
            "proof/internal/ssprove/": "unverified",
        }));
        assert_eq!(check(&[other_commit], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "proof/internal/ssprove/fxmss/theorem.v", "blob": "081ee5e110f0844bff59a243c5ce9a1c3ad1a829" }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
    }
}
