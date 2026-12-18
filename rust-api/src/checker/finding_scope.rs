//! Mission-scope gate for incoming finding PRs (`presubmit`, `shrincs-gate`, and MCP `validate_draft`).
//! Mirrors checker/src/finding-scope.ts (`checkFindingRecordScope`).
use super::{
    issues::{Issue, err},
    locus::{MissionInput, classify_record_mission},
    policy::{DEFAULT_EXCLUDED_PIN_KEYS, Policy},
    pr::BranchInfo,
};
use crate::{
    js::{self, Folded},
    util::Res,
};
use indexmap::IndexSet;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

// `.` of JavaScript, which ends a line at `\r`, U+2028 and U+2029 too, is written out.
static PIN_ID_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^PIN-(?:R[0-9]+|EXT)-").unwrap());
static NET_NODE_REF_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:IMP-net-node|PIN-[A-Za-z0-9_-]+-net-node|COD-net-node-[^\n\r\x{2028}\x{2029}]+)$").unwrap());
static NET_NODE_PIN_ID_RE: LazyLock<Folded> = LazyLock::new(|| Folded::new(r"^PIN-[A-Za-z0-9_-]+-net-node$"));
static GRAVEYARD_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^graveyard/GRV-[^/]+\.md$").unwrap());
static LINE_PIN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]+(?:-[0-9]+)?$").unwrap());
static STRIP_ORG_NAMES_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)shrincsnet/[A-Za-z0-9_.-]+|shrincs\.review").unwrap());

/// Strip `shrincsnet/<repo>` and `shrincs.review` references so repository boilerplate such as
/// `"In shrincsnet/bitcoin-dev..."` or `"Searched shrincs.review..."` never false-matches `"shrincs"`.
pub fn strip_org_names(s: &str) -> String {
    STRIP_ORG_NAMES_RE.replace_all(s, "").into_owned()
}

/// Terms and identifiers establishing a concrete nexus to the Bitcoin SHRINCS upgrade.
fn has_shrincs_upgrade_nexus_re() -> Arc<js::Regex> {
    static RE: LazyLock<Arc<js::Regex>> = LazyLock::new(|| {
        js::regex(
            r"(?:libshrincs|shrincs(?!net)|p2mr|tripwire|checksigmux|secp521r1|p521|decaf448|schnorr448|curve448|ed448|goldilocks|golditree|signetblocktime)|(?:^|[^A-Za-z0-9])(?:0xc2|0xc4|p-?521|rfc[-_ ]?9496|sp[-_ ]?800[-_ ]?186|fips[-_ ]?186[-_ ]?5|bip[-_ ]?360|pk_mux|multi_mux|pk_mr|wots(?:\+c|\+tw|[-_]tw)?|fors|f?xmss|bxmss|uxmss|slh[-_ ]?dsa|sphincs\+?|h_grind|script_verify_p2mr|witness[-_ ]v2|pqc)(?:$|[^A-Za-z0-9])",
            "i",
        )
        .expect("valid HAS_SHRINCS_UPGRADE_NEXUS_RE")
    });
    RE.clone()
}

/// Pinned `shrincsnet/bitcoin-dev` paths dedicated purely to the SHRINCS / P2MR / P-521 upgrade.
static PINNED_SHRINCS_UPGRADE_PATH_RE: LazyLock<Folded> = LazyLock::new(|| {
    Folded::new(
        r"^(?:src/crypto/(?:shrincs|p21|p521)[^/]*|src/script/p2mr[^/]*|doc/p2mr-pqc\.md|contrib/p2mr/[^\n\r\x{2028}\x{2029}]+|src/test/(?:data/)?[^/]*(?:shrincs|p2mr|p521)[^/]*|test/functional/(?:[^\n\r\x{2028}\x{2029}]*/)?[^/]*(?:shrincs|p2mr|p521)[^/]*)$",
    )
});

/// Shared Bitcoin Core files modified for the SHRINCS / P2MR upgrade in `PIN-R4-net-node` (excluding `src/rpc/`).
static PINNED_SHRINCS_MODIFIED_CORE_PATH_RE: LazyLock<Folded> = LazyLock::new(|| {
    Folded::new(
        r"^(?:src/script/(?:interpreter|script_error|sigcache|solver|sign|descriptor)\.(?:cpp|h)|src/addresstype\.cpp|src/policy/policy\.(?:cpp|h)|src/validation\.(?:cpp|h)|src/consensus/params\.h|src/deploymentinfo\.cpp|src/kernel/chainparams\.(?:cpp|h)|src/chainparams\.cpp|src/node/miner\.cpp|src/test/transaction_tests\.cpp|src/test/fuzz/script_interpreter\.cpp|test/functional/test_framework/script\.py)$",
    )
});

/// The 3 SHRINCS-touched RPC files in `PIN-R4-net-node`, permitted ONLY when explicitly line-pinned (`lines` present).
static ALLOWED_NET_NODE_RPC_PATH_RE: LazyLock<Folded> = LazyLock::new(|| Folded::new(r"^src/rpc/(?:blockchain|rawtransaction|mempool)\.cpp$"));

static ANY_RPC_PIN_PATH_RE: LazyLock<Folded> = LazyLock::new(|| Folded::new(r"^src/rpc/"));

fn rpc_text_ref_re() -> Arc<js::Regex> {
    static RE: LazyLock<Arc<js::Regex>> = LazyLock::new(|| {
        js::regex(r#"(?:^|[\s"'`([/_:-])(src/rpc/[A-Za-z0-9_./-]*)"#, "i").expect("valid RPC_TEXT_REF_RE")
    });
    RE.clone()
}

static QT_GUI_PIN_PATH_RE: LazyLock<Folded> = LazyLock::new(|| Folded::new(r"^(?:src/qt/|src/gui/)|\.ui$"));

fn qt_gui_text_re() -> Arc<js::Regex> {
    static RE: LazyLock<Arc<js::Regex>> = LazyLock::new(|| {
        js::regex(
            r#"(?:^|[\s"'`([/_:-])(?:src/qt/|src/gui/|[A-Za-z0-9_./-]+\.ui(?:$|[\s"'`)\].?!,:;/_*&-]))|(?:^|[\s"'`([/_:-])(?:bitcoin-qt|QDialog|QWidget|QMainWindow|QMessageBox|PSBTOperationsDialog|WalletModel|ClientModel|OptionsModel|BitcoinGUI|GUIUtil|SendCoinsDialog|ReceiveCoinsDialog|CoinControlDialog|TransactionTableModel|AddressTableModel|RecentRequestsTableModel|SignVerifyMessageDialog|OpenURIDialog|RPCConsole|FreespaceChecker)(?:$|[\s"'`)\].?!,:;/_*&-])"#,
            "i",
        )
        .expect("valid QT_GUI_TEXT_RE")
    });
    RE.clone()
}

struct PinEntry<'a> {
    pin: Option<&'a str>,
    path: Option<&'a str>,
    lines: Option<&'a str>,
    symbol: Option<&'a str>,
}

struct LinkEntry<'a> {
    link_type: Option<&'a str>,
    target: Option<&'a str>,
}

fn normalize_pin_path(p: Option<&str>) -> &str {
    let s = js::trim(p.unwrap_or(""));
    s.strip_prefix("./").or_else(|| s.strip_prefix('/')).unwrap_or(s)
}

fn has_line_pin(p: &PinEntry<'_>) -> bool {
    p.lines.is_some_and(|l| LINE_PIN_RE.is_match(js::trim(l)))
}

fn extract_pins(raw: Option<&Value>) -> Vec<PinEntry<'_>> {
    let Some(items) = raw.and_then(Value::as_array) else { return vec![] };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            Some(PinEntry {
                pin: obj.get("pin").and_then(Value::as_str),
                path: obj.get("path").and_then(Value::as_str),
                lines: obj.get("lines").and_then(Value::as_str),
                symbol: obj.get("symbol").and_then(Value::as_str),
            })
        })
        .collect()
}

fn extract_links(raw: Option<&Value>) -> Vec<LinkEntry<'_>> {
    let Some(items) = raw.and_then(Value::as_array) else { return vec![] };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            Some(LinkEntry {
                link_type: obj.get("type").and_then(Value::as_str),
                target: obj.get("target").and_then(Value::as_str),
            })
        })
        .collect()
}

fn check_qt_scope(file_path: &str, title: &str, summary: &str, claim: &str, pins: &[PinEntry<'_>]) -> Vec<Issue> {
    let has_qt_pin_path = pins.iter().any(|p| {
        let norm = normalize_pin_path(p.path);
        !norm.is_empty() && QT_GUI_PIN_PATH_RE.is_match(norm)
    });
    let qt_text_re = qt_gui_text_re();
    let has_qt_text = [title, summary, claim]
        .into_iter()
        .chain(pins.iter().map(|p| p.symbol.unwrap_or("")))
        .any(|s| !s.is_empty() && qt_text_re.is_match(s));
    if !(has_qt_pin_path || has_qt_text) {
        return vec![];
    }
    vec![err(
        file_path,
        "finding.out-of-scope-qt",
        "desktop Qt / GUI components (src/qt/, src/gui/, *.ui, bitcoin-qt, WalletModel, QDialog) are out of scope for the Bitcoin SHRINCS upgrade audit",
    )]
}

/// Core-library keys from `policy/strata.yaml` `core_library_pin_keys` (defaults to `DEFAULT_STRATA_POLICY`).
fn resolve_core_library_pin_keys(policy: Option<&Policy>) -> Vec<String> {
    let from_strata = policy
        .and_then(|p| p.at(&["strata", "core_library_pin_keys"]))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).filter(|k| !k.is_empty()).map(str::to_owned).collect::<Vec<_>>());
    from_strata.unwrap_or_else(|| ["net-wallet", "net-miniscript"].iter().map(|k| (*k).to_owned()).collect())
}

/// Core-library targets (`IMP-<key>` / `COD-<key>-*`) from the policy's `core_library_pin_keys`.
fn is_core_library_target(target: &str, keys: &[String]) -> bool {
    if let Some(key) = target.strip_prefix("IMP-") {
        return keys.iter().any(|k| k == key);
    }
    if let Some(rest) = target.strip_prefix("COD-") {
        return keys
            .iter()
            .any(|key| rest.strip_prefix(key.as_str()).is_some_and(|after| after.starts_with('-') && after.len() > 1));
    }
    false
}

fn resolve_excluded_pin_keys(policy: Option<&Policy>) -> IndexSet<String> {
    let from_strata = policy
        .and_then(|p| p.at(&["strata", "inventory_only_pin_keys"]))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    let from_dispatch = policy
        .and_then(|p| p.at(&["dispatch", "replenish", "excluded_pin_keys"]))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).filter(|k| !k.is_empty()).map(str::to_owned).collect::<Vec<_>>());
    if from_strata.is_none() && from_dispatch.is_none() {
        return DEFAULT_EXCLUDED_PIN_KEYS.iter().map(|&s| s.to_owned()).collect();
    }
    let mut keys: IndexSet<String> = from_strata.unwrap_or_default().into_iter().collect();
    if let Some(d) = from_dispatch {
        keys.extend(d);
    }
    keys
}

fn pin_key_from_pin_id(pin_id: Option<&str>) -> Option<&str> {
    let id = pin_id?;
    let m = PIN_ID_PREFIX_RE.find(id)?;
    let key = &id[m.end()..];
    (!key.is_empty()).then_some(key)
}

fn match_excluded_pin_key<'a>(raw_key: &str, excluded: &'a IndexSet<String>) -> Option<&'a str> {
    if let Some(found) = excluded.get(raw_key) {
        return Some(found.as_str());
    }
    let lower = raw_key.to_lowercase();
    excluded.iter().find(|k| k.to_lowercase() == lower).map(String::as_str)
}

fn excluded_key_from_target<'a>(target: &str, excluded: &'a IndexSet<String>) -> Option<&'a str> {
    if let Some(from_pin) = pin_key_from_pin_id(Some(target)) {
        return match_excluded_pin_key(from_pin, excluded);
    }
    if let Some(rest) = target.strip_prefix("IMP-") {
        return match_excluded_pin_key(rest, excluded);
    }
    if let Some(rest) = target.strip_prefix("COD-").or_else(|| target.strip_prefix("SPC-")) {
        let rest_lower = rest.to_lowercase();
        for key in excluded {
            let key_lower = key.to_lowercase();
            if rest_lower == key_lower || rest_lower.starts_with(&format!("{key_lower}-")) {
                return Some(key.as_str());
            }
            if let Some(short_lower) = key_lower.strip_prefix("impl-")
                && !short_lower.is_empty()
                && (rest_lower == short_lower || rest_lower.starts_with(&format!("{short_lower}-")))
            {
                return Some(key.as_str());
            }
        }
    }
    None
}

#[derive(Default)]
pub struct FindingScopeOpts<'a> {
    pub branch: Option<&'a BranchInfo>,
    pub body: Option<&'a str>,
    pub policy: Option<&'a Policy>,
    pub amendment: bool,
}

fn is_amendment_exempt_rule(rule: &str) -> bool {
    matches!(
        rule,
        "finding.pin-required"
            | "finding.out-of-scope-rpc"
            | "finding.out-of-scope-excluded-pin"
            | "finding.unsolicited-aux-informational"
    )
}

/// Check an amended finding against both its base and head records.
/// Rule 0/B1/C/U1 violations already present in the base record remain exempt; newly introduced violations are reported.
pub fn check_finding_record_scope_with_base(
    file_path: &str,
    data: &Value,
    base_data: &Value,
    opts: FindingScopeOpts<'_>,
) -> Res<Vec<Issue>> {
    if !opts.amendment {
        return check_finding_record_scope(file_path, data, opts);
    }
    let base_opts = FindingScopeOpts { branch: opts.branch, body: opts.body, policy: opts.policy, amendment: false };
    let base_issues = check_finding_record_scope(file_path, base_data, base_opts)?;
    let head_opts = FindingScopeOpts { branch: opts.branch, body: opts.body, policy: opts.policy, amendment: false };
    let head_issues = check_finding_record_scope(file_path, data, head_opts)?;
    Ok(head_issues
        .into_iter()
        .filter(|i| {
            !(is_amendment_exempt_rule(&i.rule)
                && base_issues.iter().any(|b| b.rule == i.rule && b.message == i.message))
        })
        .collect())
}

/// Check one parsed record front matter against the mission-scope rules.
/// Findings get Rules 0/A/B1/B2/C/U1; graveyard records get only Rule A (Qt/GUI out of scope), preserving the
/// finding-only distinctions for pins, RPC paths, net-node scope, excluded pins and unsolicited informationals.
///
/// Issue limits (#50963): core-library targets come from `policy/strata.yaml` `core_library_pin_keys` and are exempt
/// from Rule B2 unless the finding explicitly targets `net-node`, which still enforces B2. The points classifier's
/// treatment of `src/script/interpreter` as a core SHRINCS path is NOT a gate exemption: an interpreter pin still
/// needs a SHRINCS upgrade nexus here. AGENTS.md section 1.9 is context, not protocol, and `policy/points.yaml`
/// tiers describe scoring, not a blanket ban on all null results. No #51444 decision is encoded in this helper.
pub fn check_finding_record_scope(file_path: &str, data: &Value, opts: FindingScopeOpts<'_>) -> Res<Vec<Issue>> {
    if opts.branch.is_some_and(|b| b.kind == "maintainer") {
        return Ok(vec![]);
    }
    let str_field = |k: &str| data.get(k).and_then(Value::as_str).unwrap_or("");
    let pins = extract_pins(data.get("pins"));
    if GRAVEYARD_MD_RE.is_match(file_path) {
        return Ok(check_qt_scope(
            file_path,
            str_field("title"),
            str_field("summary"),
            str_field("claim"),
            &pins,
        ));
    }
    let targets: Vec<&str> = data.get("targets").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let links = extract_links(data.get("links"));
    let task = str_field("task");
    let effective_task = if !task.is_empty() { task } else { opts.branch.and_then(|b| b.task.as_deref()).unwrap_or("") };
    let title = str_field("title");
    let summary = str_field("summary");
    let claim = str_field("claim");

    let mut issues: Vec<Issue> = vec![];

    // Rule 0: Every new finding PR must include at least one concrete entry in `pins:` with non-empty `pin` and `path`.
    // Amendments are exempt: findings merged before this rule have `pins: []` and must stay correctable.
    let concrete_pins: Vec<&PinEntry<'_>> = pins
        .iter()
        .filter(|p| p.pin.is_some_and(|s| !js::trim(s).is_empty()) && !normalize_pin_path(p.path).is_empty())
        .collect();
    if !opts.amendment && concrete_pins.is_empty() {
        issues.push(err(
            file_path,
            "finding.pin-required",
            "new findings must include at least one concrete entry in frontmatter `pins:` with both `pin` and `path` (empty `pins: []` is not permitted)",
        ));
    }

    // Rule A: Hard reject `bitcoin-qt` / desktop Qt GUI findings (`src/qt/**`, `src/gui/**`, `*.ui`, or Qt/GUI symbols).
    issues.extend(check_qt_scope(file_path, title, summary, claim, &pins));

    // Rule B1: Hard reject non-SHRINCS `src/rpc/**` paths and unpinned references to the 3 SHRINCS-touched RPC files.
    let mut line_pinned_allowed_rpc_paths: HashSet<String> = HashSet::new();
    let mut rpc_violation: Option<String> = None;
    for p in &pins {
        let norm = normalize_pin_path(p.path);
        if !ANY_RPC_PIN_PATH_RE.is_match(norm) {
            continue;
        }
        if !ALLOWED_NET_NODE_RPC_PATH_RE.is_match(norm) {
            rpc_violation = Some(format!(
                "unmodified upstream Bitcoin Core RPC path {norm} is out of scope (only line-pinned src/rpc/{{blockchain,rawtransaction,mempool}}.cpp are permitted)"
            ));
            break;
        }
        if !has_line_pin(p) {
            rpc_violation = Some(format!(
                "SHRINCS-touched RPC file {norm} must be explicitly line-pinned (set `lines:` in frontmatter `pins:`)"
            ));
            break;
        }
        line_pinned_allowed_rpc_paths.insert(norm.to_lowercase());
    }
    if rpc_violation.is_none() {
        let rpc_re = rpc_text_ref_re();
        let rpc_texts = [title, summary, claim].into_iter().chain(pins.iter().map(|p| p.symbol.unwrap_or("")));
        'outer: for text in rpc_texts {
            if text.is_empty() {
                continue;
            }
            for m in rpc_re.find_all(text) {
                let raw = m.group(1).map_or("", |r| &text[r]);
                let ref_path = raw.trim_end_matches([')', ',', '.', ':', ';', '\'', '"', '`']).to_lowercase();
                if !ALLOWED_NET_NODE_RPC_PATH_RE.is_match(&ref_path) {
                    let shown = if ref_path.is_empty() { "src/rpc/" } else { ref_path.as_str() };
                    rpc_violation = Some(format!(
                        "unmodified upstream Bitcoin Core RPC reference ({shown}) is out of scope (only line-pinned src/rpc/{{blockchain,rawtransaction,mempool}}.cpp are permitted)"
                    ));
                    break 'outer;
                }
                if !line_pinned_allowed_rpc_paths.contains(&ref_path) {
                    rpc_violation = Some(format!(
                        "RPC reference {ref_path} must be explicitly line-pinned in frontmatter `pins:` with `lines:`"
                    ));
                    break 'outer;
                }
            }
        }
    }
    if let Some(ref msg) = rpc_violation && !opts.amendment {
        issues.push(err(file_path, "finding.out-of-scope-rpc", msg.clone()));
    }

    // Rule B2: Require verified SHRINCS/P2MR upgrade/modified paths on `net-node` (`bitcoin-dev`) with NO prose keyword bypass.
    let references_net_node = targets
        .iter()
        .copied()
        .chain(links.iter().map(|l| l.target.unwrap_or("")))
        .chain(pins.iter().map(|p| p.pin.unwrap_or("")))
        .any(|r| NET_NODE_REF_RE.is_match(r));
    let targets_net_node = targets.iter().any(|t| NET_NODE_REF_RE.is_match(t));
    let pins_only_net_node =
        !concrete_pins.is_empty() && concrete_pins.iter().all(|p| p.pin.is_some_and(|id| !id.is_empty() && NET_NODE_PIN_ID_RE.is_match(id)));
    let core_library_keys = resolve_core_library_pin_keys(opts.policy);
    let targets_core_library = targets.iter().any(|t| is_core_library_target(t, &core_library_keys));
    if references_net_node && (targets_net_node || pins_only_net_node || !targets_core_library) {
        let net_node_pins: Vec<&PinEntry<'_>> = concrete_pins.iter().copied().filter(|p| p.pin.is_none_or(|id| NET_NODE_PIN_ID_RE.is_match(id))).collect();
        let has_dedicated_upgrade_pin = net_node_pins.iter().any(|p| PINNED_SHRINCS_UPGRADE_PATH_RE.is_match(normalize_pin_path(p.path)));
        let has_modified_core_pin = net_node_pins.iter().any(|p| {
            let norm = normalize_pin_path(p.path);
            PINNED_SHRINCS_MODIFIED_CORE_PATH_RE.is_match(norm) || (ALLOWED_NET_NODE_RPC_PATH_RE.is_match(norm) && has_line_pin(p))
        });
        let mut parts: Vec<String> = vec![title.to_owned(), summary.to_owned(), claim.to_owned()];
        parts.extend(targets.iter().map(|t| (*t).to_owned()));
        parts.extend(pins.iter().map(|p| format!("{} {}", p.path.unwrap_or(""), p.symbol.unwrap_or(""))));
        let full_nexus_text = strip_org_names(&parts.join(" "));
        let has_upgrade_nexus = has_shrincs_upgrade_nexus_re().is_match(&full_nexus_text);
        let passes_net_node_scope = has_dedicated_upgrade_pin || (has_modified_core_pin && has_upgrade_nexus);

        let only_rpc_pins = !net_node_pins.is_empty() && net_node_pins.iter().all(|p| ANY_RPC_PIN_PATH_RE.is_match(normalize_pin_path(p.path)));
        // Another rule says it already: the violation of the RPC rule, or the missing pins.
        let rpc_says_it = rpc_violation.is_some() && only_rpc_pins && has_upgrade_nexus;
        let pins_say_it = concrete_pins.is_empty() && has_upgrade_nexus;
        if !passes_net_node_scope && !rpc_says_it && !pins_say_it {
            issues.push(err(
                file_path,
                "finding.out-of-scope-generic-node",
                "net-node findings must cite a verified SHRINCS/P2MR upgrade or modified path from PIN-R4-net-node (unmodified upstream Bitcoin Core / CWallet paths are out of scope even when prose mentions SHRINCS or P2MR)",
            ));
        }
    }

    // Rule C: Reject findings scoped to excluded inventory-only / related-work-only pins.
    // Amendments to a finding already on the base branch are exempt, so merged records can still be corrected.
    let excluded_pins = resolve_excluded_pin_keys(opts.policy);
    let concrete_pin_keys: Vec<&str> = pins.iter().filter_map(|p| pin_key_from_pin_id(p.pin)).collect();
    let excluded_pin_hits: Vec<&str> = concrete_pin_keys.iter().filter_map(|k| match_excluded_pin_key(k, &excluded_pins)).collect();
    let in_scope_pin_hits = concrete_pin_keys.iter().filter(|k| match_excluded_pin_key(k, &excluded_pins).is_none()).count();
    let excluded_target_hits: Vec<&str> = targets.iter().filter_map(|t| excluded_key_from_target(t, &excluded_pins)).collect();
    let all_pins_excluded = !concrete_pin_keys.is_empty() && in_scope_pin_hits == 0;
    if !opts.amendment && (all_pins_excluded || !excluded_target_hits.is_empty()) {
        let mut matched_keys: Vec<&str> = excluded_pin_hits.into_iter().chain(excluded_target_hits).collect();
        matched_keys.sort_by(|a, b| js::cmp(a, b));
        matched_keys.dedup();
        issues.push(err(
            file_path,
            "finding.out-of-scope-excluded-pin",
            format!("pins/targets [{}] are inventory-only or related-work-only repos outside active SHRINCS review scope", matched_keys.join(", ")),
        ));
    }

    // Rule U1: Reject unsolicited informational findings targeting external/inventory-only software.
    // Amendments are exempt, so an author can still correct a merged finding or lower it to informational.
    if !opts.amendment && effective_task == "unsolicited-finding" {
        let claimed_severity = str_field("claimed_severity");
        let finding_type = str_field("finding_type");
        if claimed_severity == "informational" {
            let valid_pins: Vec<Value> = pins
                .iter()
                .filter_map(|p| {
                    let pin = p.pin.filter(|s| !s.is_empty())?;
                    let mut obj = json!({ "pin": pin, "path": p.path.unwrap_or("") });
                    if let Some(sym) = p.symbol.filter(|s| !s.is_empty()) {
                        obj["symbol"] = sym.into();
                    }
                    Some(obj)
                })
                .collect();
            let valid_links: Vec<Value> = links
                .iter()
                .filter_map(|l| {
                    let target = l.target.filter(|s| !s.is_empty())?;
                    Some(json!({ "type": l.link_type.unwrap_or("about"), "target": target }))
                })
                .collect();
            let default_policy = Policy::default();
            let policy = opts.policy.unwrap_or(&default_policy);
            let cls = classify_record_mission(
                &MissionInput {
                    id: data.get("id").and_then(Value::as_str).map(str::to_owned),
                    targets: targets.iter().map(|t| (*t).to_owned()).collect(),
                    pins: valid_pins,
                    links: valid_links,
                    finding_type: (!finding_type.is_empty()).then(|| finding_type.to_owned()),
                    subject: None,
                    title: Some(title.to_owned()),
                    summary: Some(summary.to_owned()),
                    claim: Some(claim.to_owned()),
                    explicit_stratum: None,
                },
                None,
                policy,
                policy.at(&["points"]),
            )?;
            if matches!(cls.mission_tier, "auxiliary-apps" | "inventory-only") {
                issues.push(err(
                    file_path,
                    "finding.unsolicited-aux-informational",
                    "unsolicited informational findings targeting external/inventory-only ecosystem software are out of scope; submit low+ findings or use assigned tasks",
                ));
            }
        }
    }

    Ok(issues)
}
