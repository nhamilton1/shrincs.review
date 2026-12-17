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

/// Verified blobs omitted from a pin's own maps (issues #54672, #54673), matched by exact pin identity and path.
/// Never replaces a listed path or changes whether a pin is treated as a whole-tree reference.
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
            let listed = if has_paths {
                pin.paths().and_then(|paths| {
                    // Directory entries (`dir/`, value `unverified`) cover every path below them.
                    paths.get(file).or_else(|| paths.iter().find(|(dir, _)| dir.ends_with('/') && file.starts_with(dir.as_str())).map(|(_, v)| v))
                })
            } else {
                None
            };
            let recorded = listed.map(|v| js::text_of(Some(v)))
                .or_else(|| if has_paths { pin.same_commit_paths.get(file).map(|b| b.into()) } else { None });
            let recorded = recorded.or_else(|| supplementary_blob(&pin.data, file).map(Cow::Borrowed));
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
    fn supplementary_flake_paths_require_exact_pin_identity() {
        const FULL_KEY: &str = "libshrincs-full";
        const FULL_REPO: &str = "SHRINCS/libshrincs";
        const FULL_COMMIT: &str = "8d3798fe60f03e12ad71669e55e1e993d7737029";
        const FLAKE_NIX: &str = "de2d8e3762af3155a0559ca99213f4ae6ec93c40";
        const FLAKE_LOCK: &str = "53db5909b812eeb4ad69141d8436322a35535032";
        let full = |paths: Value| pin("PIN-R4-libshrincs-full", FULL_KEY, FULL_REPO, FULL_COMMIT, paths);
        assert!(check(&[full(json!({ "proof/internal/ssprove/": "unverified" }))], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.nix", "blob": FLAKE_NIX }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock", "blob": FLAKE_LOCK }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock" }),
        ]).is_empty());
        assert_eq!(check(&[full(json!({ "proof/internal/ssprove/": "unverified" }))], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.nix", "blob": FLAKE_LOCK }),
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock", "blob": FLAKE_NIX }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch", "error:pin.blob-mismatch"]);
        let other_commit = "f".repeat(40);
        for (key, repo, commit) in [
            (FULL_KEY, FULL_REPO, other_commit.as_str()),
            ("libshrincs", FULL_REPO, FULL_COMMIT),
            (FULL_KEY, "other/libshrincs", FULL_COMMIT),
        ] {
            let wrong = pin("PIN-R4-libshrincs-full", key, repo, commit, json!({ "README.md": "a".repeat(40) }));
            assert_eq!(check(&[wrong], &[
                json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.nix", "blob": FLAKE_NIX }),
                json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock", "blob": FLAKE_LOCK }),
            ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown", "error:pin.path-unknown"]);
        }
        let other = "a".repeat(40);
        let listed = pin("PIN-R4-libshrincs-full", FULL_KEY, FULL_REPO, FULL_COMMIT, json!({ "flake.lock": other.as_str() }));
        assert!(check(std::slice::from_ref(&listed), &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock", "blob": other.as_str() }),
        ]).is_empty());
        assert_eq!(check(&[listed], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock", "blob": FLAKE_LOCK }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.blob-mismatch"]);
        let unverified = pin("PIN-R4-libshrincs-full", FULL_KEY, FULL_REPO, FULL_COMMIT, json!({ "flake.lock": "unverified" }));
        assert_eq!(check(&[unverified], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.lock", "blob": FLAKE_LOCK }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
        assert_eq!(check(&[pin("PIN-R4-libshrincs-full", FULL_KEY, FULL_REPO, FULL_COMMIT, json!({}))], &[
            json!({ "pin": "PIN-R4-libshrincs-full", "path": "flake.other", "blob": FLAKE_LOCK }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["error:pin.path-unknown"]);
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
    fn original_verified_blobs_and_directory_entries_are_not_overridden() {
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
        let directory = net_pin(json!({ "src/": "unverified" }));
        assert_eq!(check(&[directory], &[
            json!({ "pin": "PIN-R4-net-node", "path": "src/rpc/util.cpp", "blob": UTIL_CPP }),
        ]).iter().map(String::as_str).collect::<Vec<_>>(), ["flag:pin.blob-unverified"]);
    }
}
