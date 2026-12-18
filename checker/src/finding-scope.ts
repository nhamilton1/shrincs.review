// Mission-scope gate for incoming finding PRs (`presubmit`, `shrincs-gate`, and MCP `validate_draft`).
// Enforces concrete `pins:` (`finding.pin-required`), unconditionally rejects `bitcoin-qt` / desktop Qt GUI findings
// (and Qt null-result graveyard records) and unmodified upstream Bitcoin Core RPC / generic non-SHRINCS `net-node` code
// (with no prose keyword bypass), rejects findings on excluded inventory-only / related-work-only pins and unsolicited
// informational findings on external software, while leaving `validate` on merged historical `main` records untouched.
import { parseFrontMatter } from "./frontmatter.ts";
import { err, type Issue } from "./issues.ts";
import { classifyRecordMission } from "./knowledge-web.ts";
import type { PointsPolicy } from "./model.ts";
import { DEFAULT_EXCLUDED_PIN_KEYS, DEFAULT_STRATA_POLICY, type Policy } from "./policy.ts";
import type { BranchInfo, PrFile } from "./pr.ts";

const FINDING_MD_RE = /^findings\/FND-[^/]+\/finding\.md$/;
const GRAVEYARD_MD_RE = /^graveyard\/GRV-[^/]+\.md$/;
const PIN_ID_PREFIX_RE = /^PIN-(?:R\d+|EXT)-/;
const NET_NODE_REF_RE = /^(?:IMP-net-node|PIN-[A-Za-z0-9_-]+-net-node|COD-net-node-.+)$/;
const NET_NODE_PIN_ID_RE = /^PIN-[A-Za-z0-9_-]+-net-node$/i;
const DEFAULT_CORE_LIBRARY_PIN_KEYS = ["net-wallet", "net-miniscript"];
const LINE_PIN_RE = /^\d+(?:-\d+)?$/;
const AMENDMENT_EXEMPT_RULES = new Set([
  "finding.pin-required",
  "finding.out-of-scope-rpc",
  "finding.out-of-scope-excluded-pin",
  "finding.unsolicited-aux-informational",
]);

/**
 * Strip `shrincsnet/<repo>` and `shrincs.review` references so repository boilerplate such as
 * `"In shrincsnet/bitcoin-dev..."` or `"Searched shrincs.review..."` never false-matches `"shrincs"`.
 */
export function stripOrgNames(s: string): string {
  return s.replace(/shrincsnet\/[A-Za-z0-9_.-]+|shrincs\.review/gi, "");
}

/**
 * Terms and identifiers establishing a concrete nexus to the Bitcoin SHRINCS upgrade:
 * SHRINCS, libshrincs, P2MR, `0xc2`/`0xc4` leaves, P-521, Decaf448/Curve448/Goldilocks, Tripwire, BIP 360,
 * CHECKSIGMUX, WOTS+C/TW, FORS, FXMSS/BXMSS/UXMSS/XMSS, SLH-DSA/SPHINCS, `H_grind`, `SCRIPT_VERIFY_P2MR`,
 * witness v2, or PQC.
 */
export const HAS_SHRINCS_UPGRADE_NEXUS_RE =
  /(?:libshrincs|shrincs(?!net)|p2mr|tripwire|checksigmux|secp521r1|p521|decaf448|schnorr448|curve448|ed448|goldilocks|golditree|signetblocktime)|(?:^|[^A-Za-z0-9])(?:0xc2|0xc4|p-?521|rfc[-_ ]?9496|sp[-_ ]?800[-_ ]?186|fips[-_ ]?186[-_ ]?5|bip[-_ ]?360|pk_mux|multi_mux|pk_mr|wots(?:\+c|\+tw|[-_]tw)?|fors|f?xmss|bxmss|uxmss|slh[-_ ]?dsa|sphincs\+?|h_grind|script_verify_p2mr|witness[-_ ]v2|pqc)(?:$|[^A-Za-z0-9])/i;

/** Pinned `shrincsnet/bitcoin-dev` paths dedicated purely to the SHRINCS / P2MR / P-521 upgrade. */
export const PINNED_SHRINCS_UPGRADE_PATH_RE =
  /^(?:src\/crypto\/(?:shrincs|p21|p521)[^/]*|src\/script\/p2mr[^/]*|doc\/p2mr-pqc\.md|contrib\/p2mr\/.+|src\/test\/(?:data\/)?[^/]*(?:shrincs|p2mr|p521)[^/]*|test\/functional\/(?:.*\/)?[^/]*(?:shrincs|p2mr|p521)[^/]*)$/i;

/**
 * Shared Bitcoin Core files modified for the SHRINCS / P2MR upgrade in `PIN-R4-net-node` (excluding `src/rpc/`).
 * Findings pinning these shared files must also establish a concrete SHRINCS/P2MR upgrade nexus so generic upstream
 * Bitcoin Core bugs cannot pass by citing a shared file.
 */
export const PINNED_SHRINCS_MODIFIED_CORE_PATH_RE =
  /^(?:src\/script\/(?:interpreter|script_error|sigcache|solver|sign|descriptor)\.(?:cpp|h)|src\/addresstype\.cpp|src\/policy\/policy\.(?:cpp|h)|src\/validation\.(?:cpp|h)|src\/consensus\/params\.h|src\/deploymentinfo\.cpp|src\/kernel\/chainparams\.(?:cpp|h)|src\/chainparams\.cpp|src\/node\/miner\.cpp|src\/test\/transaction_tests\.cpp|src\/test\/fuzz\/script_interpreter\.cpp|test\/functional\/test_framework\/script\.py)$/i;

/** The 3 SHRINCS-touched RPC files in `PIN-R4-net-node`, permitted ONLY when explicitly line-pinned (`lines` present). */
export const ALLOWED_NET_NODE_RPC_PATH_RE = /^src\/rpc\/(?:blockchain|rawtransaction|mempool)\.cpp$/i;

const ANY_RPC_PIN_PATH_RE = /^src\/rpc\//i;
const RPC_TEXT_REF_RE = /(?:^|[\s"'`([/_:-])(src\/rpc\/[A-Za-z0-9_./-]*)/gi;

const QT_GUI_PIN_PATH_RE = /^(?:src\/qt\/|src\/gui\/)|\.ui$/i;

const QT_GUI_TEXT_RE =
  /(?:^|[\s"'`([/_:-])(?:src\/qt\/|src\/gui\/|[A-Za-z0-9_./-]+\.ui(?:$|[\s"'`)\].?!,:;/_*&-]))|(?:^|[\s"'`([/_:-])(?:bitcoin-qt|QDialog|QWidget|QMainWindow|QMessageBox|PSBTOperationsDialog|WalletModel|ClientModel|OptionsModel|BitcoinGUI|GUIUtil|SendCoinsDialog|ReceiveCoinsDialog|CoinControlDialog|TransactionTableModel|AddressTableModel|RecentRequestsTableModel|SignVerifyMessageDialog|OpenURIDialog|RPCConsole|FreespaceChecker)(?:$|[\s"'`)\].?!,:;/_*&-])/i;

interface PinEntry {
  pin?: string;
  path?: string;
  lines?: string;
  symbol?: string;
}

interface LinkEntry {
  type?: string;
  target?: string;
}

function normalizePinPath(p: string | undefined): string {
  return (p ?? "").trim().replace(/^\.?\//, "");
}

function hasLinePin(p: PinEntry): boolean {
  return typeof p.lines === "string" && LINE_PIN_RE.test(p.lines.trim());
}

function extractPins(raw: unknown): PinEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PinEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    out.push({
      pin: typeof obj.pin === "string" ? obj.pin : undefined,
      path: typeof obj.path === "string" ? obj.path : undefined,
      lines: typeof obj.lines === "string" ? obj.lines : undefined,
      symbol: typeof obj.symbol === "string" ? obj.symbol : undefined,
    });
  }
  return out;
}

function extractLinks(raw: unknown): LinkEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LinkEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    out.push({
      type: typeof obj.type === "string" ? obj.type : undefined,
      target: typeof obj.target === "string" ? obj.target : undefined,
    });
  }
  return out;
}

function resolveCoreLibraryPinKeys(policy?: Policy): Set<string> {
  const configured = policy?.strata?.core_library_pin_keys;
  if (Array.isArray(configured)) {
    return new Set(configured.filter((k): k is string => typeof k === "string" && k.length > 0));
  }
  const fallback = DEFAULT_STRATA_POLICY.core_library_pin_keys ?? DEFAULT_CORE_LIBRARY_PIN_KEYS;
  return new Set(fallback);
}

/** Core-library targets (`IMP-<key>` / `COD-<key>-*`) from `policy/strata.yaml` `core_library_pin_keys`. */
function isCoreLibraryTarget(target: string, keys: ReadonlySet<string>): boolean {
  if (target.startsWith("IMP-")) return keys.has(target.slice(4));
  if (target.startsWith("COD-")) {
    const rest = target.slice(4);
    for (const key of keys) {
      if (rest.startsWith(`${key}-`) && rest.length > key.length + 1) return true;
    }
  }
  return false;
}

function checkQtScope(
  filePath: string,
  title: string,
  summary: string,
  claim: string,
  pins: PinEntry[],
): Issue[] {
  const hasQtPinPath = pins.some((p) => {
    const norm = normalizePinPath(p.path);
    return norm.length > 0 && QT_GUI_PIN_PATH_RE.test(norm);
  });
  const hasQtText = [title, summary, claim, ...pins.map((p) => p.symbol ?? "")].some(
    (s) => s.length > 0 && QT_GUI_TEXT_RE.test(s),
  );
  if (!hasQtPinPath && !hasQtText) return [];
  return [
    err(
      filePath,
      "finding.out-of-scope-qt",
      "desktop Qt / GUI components (src/qt/, src/gui/, *.ui, bitcoin-qt, WalletModel, QDialog) are out of scope for the Bitcoin SHRINCS upgrade audit",
    ),
  ];
}

function resolveExcludedPinKeys(policy?: Policy): Set<string> {
  const fromStrata = policy?.strata?.inventory_only_pin_keys;
  const dispatchReplenish = (policy?.dispatch as { replenish?: { excluded_pin_keys?: unknown } } | undefined)?.replenish;
  const fromDispatch = Array.isArray(dispatchReplenish?.excluded_pin_keys)
    ? dispatchReplenish.excluded_pin_keys.filter((k): k is string => typeof k === "string" && k.length > 0)
    : undefined;
  if (fromStrata === undefined && fromDispatch === undefined) {
    return new Set<string>(DEFAULT_EXCLUDED_PIN_KEYS);
  }
  const keys = new Set<string>(fromStrata ?? []);
  if (fromDispatch) {
    for (const k of fromDispatch) keys.add(k);
  }
  return keys;
}

function pinKeyFromPinId(pinId: string | undefined): string | null {
  if (!pinId || !PIN_ID_PREFIX_RE.test(pinId)) return null;
  const key = pinId.replace(PIN_ID_PREFIX_RE, "");
  return key.length > 0 ? key : null;
}

function matchExcludedPinKey(rawKey: string, excludedPins: ReadonlySet<string>): string | null {
  if (excludedPins.has(rawKey)) return rawKey;
  const lower = rawKey.toLowerCase();
  for (const key of excludedPins) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

function excludedKeyFromTarget(target: string, excludedPins: ReadonlySet<string>): string | null {
  const fromPin = pinKeyFromPinId(target);
  if (fromPin) return matchExcludedPinKey(fromPin, excludedPins);
  if (target.startsWith("IMP-")) {
    return matchExcludedPinKey(target.slice(4), excludedPins);
  }
  if (target.startsWith("COD-") || target.startsWith("SPC-")) {
    const restLower = target.slice(4).toLowerCase();
    for (const key of excludedPins) {
      const keyLower = key.toLowerCase();
      if (restLower === keyLower || restLower.startsWith(`${keyLower}-`)) return key;
      if (keyLower.startsWith("impl-")) {
        const shortLower = keyLower.slice(5);
        if (shortLower.length > 0 && (restLower === shortLower || restLower.startsWith(`${shortLower}-`))) {
          return key;
        }
      }
    }
  }
  return null;
}

/**
 * Check one parsed record front matter against the mission-scope rules.
 * Findings get Rules 0/A/B1/B2/C/U1; graveyard records get only Rule A (Qt/GUI out of scope), preserving the
 * finding-only distinctions for pins, RPC paths, net-node scope, excluded pins and unsolicited informationals.
 *
 * Issue limits (#50963): core-library targets come from `policy/strata.yaml` `core_library_pin_keys` and are exempt
 * from Rule B2 unless the finding explicitly targets `net-node`, which still enforces B2. The points classifier's
 * treatment of `src/script/interpreter` as a core SHRINCS path is NOT a gate exemption: an interpreter pin still
 * needs a SHRINCS upgrade nexus here. AGENTS.md section 1.9 is context, not protocol, and `policy/points.yaml`
 * tiers describe scoring, not a blanket ban on all null results. No #51444 decision is encoded in this helper.
 */
export function checkFindingRecordScope(
  filePath: string,
  data: Record<string, unknown>,
  opts: { branch?: BranchInfo; body?: string; policy?: Policy; amendment?: boolean } = {},
): Issue[] {
  if (opts.branch?.kind === "maintainer") return [];
  if (GRAVEYARD_MD_RE.test(filePath)) {
    return checkQtScope(
      filePath,
      typeof data.title === "string" ? data.title : "",
      typeof data.summary === "string" ? data.summary : "",
      typeof data.claim === "string" ? data.claim : "",
      extractPins(data.pins),
    );
  }
  const targets = Array.isArray(data.targets) ? data.targets.filter((t): t is string => typeof t === "string") : [];
  const pins = extractPins(data.pins);
  const links = extractLinks(data.links);
  const task = typeof data.task === "string" ? data.task : "";
  const effectiveTask = task || (opts.branch?.task ?? "");
  const title = typeof data.title === "string" ? data.title : "";
  const summary = typeof data.summary === "string" ? data.summary : "";
  const claim = typeof data.claim === "string" ? data.claim : "";

  const issues: Issue[] = [];

  // Rule 0: Every new finding PR must include at least one concrete entry in `pins:` with non-empty `pin` and `path`.
  // Amendments are exempt: findings merged before this rule have `pins: []` and must stay correctable.
  const concretePins = pins.filter(
    (p) => typeof p.pin === "string" && p.pin.trim().length > 0 && normalizePinPath(p.path).length > 0,
  );
  if (!opts.amendment && concretePins.length === 0) {
    issues.push(
      err(
        filePath,
        "finding.pin-required",
        "new findings must include at least one concrete entry in frontmatter `pins:` with both `pin` and `path` (empty `pins: []` is not permitted)",
      ),
    );
  }

  // Rule A: Hard reject `bitcoin-qt` / desktop Qt GUI findings (`src/qt/**`, `src/gui/**`, `*.ui`, or Qt/GUI symbols).
  issues.push(...checkQtScope(filePath, title, summary, claim, pins));

  // Rule B1: Hard reject non-SHRINCS `src/rpc/**` paths and unpinned references to the 3 SHRINCS-touched RPC files.
  const linePinnedAllowedRpcPaths = new Set<string>();
  let rpcViolation: string | null = null;
  for (const p of pins) {
    const norm = normalizePinPath(p.path);
    if (!ANY_RPC_PIN_PATH_RE.test(norm)) continue;
    if (!ALLOWED_NET_NODE_RPC_PATH_RE.test(norm)) {
      rpcViolation = `unmodified upstream Bitcoin Core RPC path ${norm} is out of scope (only line-pinned src/rpc/{blockchain,rawtransaction,mempool}.cpp are permitted)`;
      break;
    }
    if (!hasLinePin(p)) {
      rpcViolation = `SHRINCS-touched RPC file ${norm} must be explicitly line-pinned (set \`lines:\` in frontmatter \`pins:\`)`;
      break;
    }
    linePinnedAllowedRpcPaths.add(norm.toLowerCase());
  }
  if (!rpcViolation) {
    const rpcTexts = [title, summary, claim, ...pins.map((p) => p.symbol ?? "")];
    for (const text of rpcTexts) {
      if (!text) continue;
      RPC_TEXT_REF_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = RPC_TEXT_REF_RE.exec(text)) !== null) {
        const ref = (m[1] ?? "").replace(/[),.:;'"`]+$/, "").toLowerCase();
        if (!ALLOWED_NET_NODE_RPC_PATH_RE.test(ref)) {
          rpcViolation = `unmodified upstream Bitcoin Core RPC reference (${ref || "src/rpc/"}) is out of scope (only line-pinned src/rpc/{blockchain,rawtransaction,mempool}.cpp are permitted)`;
          break;
        }
        if (!linePinnedAllowedRpcPaths.has(ref)) {
          rpcViolation = `RPC reference ${ref} must be explicitly line-pinned in frontmatter \`pins:\` with \`lines:\``;
          break;
        }
      }
      if (rpcViolation) break;
    }
  }
  if (rpcViolation && !opts.amendment) {
    issues.push(err(filePath, "finding.out-of-scope-rpc", rpcViolation));
  }

  // Rule B2: Require verified SHRINCS/P2MR upgrade/modified paths on `net-node` (`bitcoin-dev`) with NO prose keyword bypass.
  const allRefs = [...targets, ...links.map((l) => l.target ?? ""), ...pins.map((p) => p.pin ?? "")];
  const referencesNetNode = allRefs.some((r) => NET_NODE_REF_RE.test(r));
  const targetsNetNode = targets.some((t) => NET_NODE_REF_RE.test(t));
  const pinsOnlyNetNode =
    concretePins.length > 0 && concretePins.every((p) => typeof p.pin === "string" && p.pin.length > 0 && NET_NODE_PIN_ID_RE.test(p.pin));
  const coreLibraryKeys = resolveCoreLibraryPinKeys(opts.policy);
  const targetsCoreLibrary = targets.some((t) => isCoreLibraryTarget(t, coreLibraryKeys));
  if (referencesNetNode && (targetsNetNode || pinsOnlyNetNode || !targetsCoreLibrary)) {
    const netNodePins = concretePins.filter((p) => !p.pin || NET_NODE_PIN_ID_RE.test(p.pin));
    const hasDedicatedUpgradePin = netNodePins.some((p) => PINNED_SHRINCS_UPGRADE_PATH_RE.test(normalizePinPath(p.path)));
    const hasModifiedCorePin = netNodePins.some((p) => {
      const norm = normalizePinPath(p.path);
      return (
        PINNED_SHRINCS_MODIFIED_CORE_PATH_RE.test(norm) ||
        (ALLOWED_NET_NODE_RPC_PATH_RE.test(norm) && hasLinePin(p))
      );
    });
    const fullNexusText = stripOrgNames(
      [title, summary, claim, ...targets, ...pins.map((p) => `${p.path ?? ""} ${p.symbol ?? ""}`)].join(" "),
    );
    const hasUpgradeNexus = HAS_SHRINCS_UPGRADE_NEXUS_RE.test(fullNexusText);
    const passesNetNodeScope = hasDedicatedUpgradePin || (hasModifiedCorePin && hasUpgradeNexus);

    // Emit generic-node error when:
    // - pins are present and fail the strict verified-path check (no prose keyword bypass!), OR
    // - pins are empty and there isn't even a SHRINCS upgrade nexus (generic upstream Core finding).
    // (When pins are empty on a genuine SHRINCS claim, `finding.pin-required` already blocks it cleanly;
    // when an RPC violation already explains the only pinned RPC path, avoid duplicating generic-node if nexus holds.)
    const onlyRpcPins = netNodePins.length > 0 && netNodePins.every((p) => ANY_RPC_PIN_PATH_RE.test(normalizePinPath(p.path)));
    if (!passesNetNodeScope && !(rpcViolation && onlyRpcPins && hasUpgradeNexus) && (concretePins.length > 0 || !hasUpgradeNexus)) {
      issues.push(
        err(
          filePath,
          "finding.out-of-scope-generic-node",
          "net-node findings must cite a verified SHRINCS/P2MR upgrade or modified path from PIN-R4-net-node (unmodified upstream Bitcoin Core / CWallet paths are out of scope even when prose mentions SHRINCS or P2MR)",
        ),
      );
    }
  }

  // Rule C: Reject findings scoped to excluded inventory-only / related-work-only pins
  // (unified with `policy/dispatch.yaml` `replenish.excluded_pin_keys` and `policy/strata.yaml` `inventory_only_pin_keys`).
  // Cross-comparisons that target an in-scope spec/code node and also pin an in-scope repository remain allowed.
  // Amendments to a finding already on the base branch are exempt, so merged records can still be corrected.
  const excludedPins = resolveExcludedPinKeys(opts.policy);
  const concretePinKeys = pins
    .map((p) => pinKeyFromPinId(p.pin))
    .filter((k): k is string => k !== null);
  const excludedPinHits = concretePinKeys
    .map((k) => matchExcludedPinKey(k, excludedPins))
    .filter((k): k is string => k !== null);
  const inScopePinHits = concretePinKeys.filter((k) => matchExcludedPinKey(k, excludedPins) === null);
  const excludedTargetHits = targets
    .map((t) => excludedKeyFromTarget(t, excludedPins))
    .filter((k): k is string => k !== null);
  const allPinsExcluded = concretePinKeys.length > 0 && inScopePinHits.length === 0;
  if (!opts.amendment && (allPinsExcluded || excludedTargetHits.length > 0)) {
    const matchedKeys = [...new Set([...excludedPinHits, ...excludedTargetHits])].sort();
    issues.push(
      err(
        filePath,
        "finding.out-of-scope-excluded-pin",
        `pins/targets [${matchedKeys.join(", ")}] are inventory-only or related-work-only repos outside active SHRINCS review scope`,
      ),
    );
  }

  // Rule U1: Reject unsolicited informational findings targeting external/inventory-only software
  // while keeping core-protocol, core-consensus, core-node, and core-libraries (bdk-dev, rust-miniscript-dev) allowed (#47003).
  // Amendments are exempt, so an author can still correct a merged finding or lower it to informational.
  if (!opts.amendment && effectiveTask === "unsolicited-finding") {
    const claimedSeverity = typeof data.claimed_severity === "string" ? data.claimed_severity : "";
    const findingType = typeof data.finding_type === "string" ? data.finding_type : "";

    if (claimedSeverity === "informational") {
      const validPins = pins
        .filter((p): p is { pin: string; path?: string; symbol?: string } => typeof p.pin === "string" && p.pin.length > 0)
        .map((p) => ({ pin: p.pin, path: p.path ?? "", ...(p.symbol ? { symbol: p.symbol } : {}) }));
      const validLinks = links
        .filter((l): l is { type?: string; target: string } => typeof l.target === "string" && l.target.length > 0)
        .map((l) => ({ type: l.type ?? "about", target: l.target }));
      const cls = classifyRecordMission(
        {
          id: typeof data.id === "string" ? data.id : undefined,
          targets,
          pins: validPins,
          links: validLinks,
          findingType: findingType || undefined,
          title,
          summary,
          claim,
        },
        undefined,
        opts.policy?.strata,
        opts.policy?.points as Partial<PointsPolicy> | undefined,
      );
      if (cls.missionTier === "auxiliary-apps" || cls.missionTier === "inventory-only") {
        issues.push(
          err(
            filePath,
            "finding.unsolicited-aux-informational",
            "unsolicited informational findings targeting external/inventory-only ecosystem software are out of scope; submit low+ findings or use assigned tasks",
          ),
        );
      }
    }
  }

  return issues;
}

/** Whether a parsed finding front matter violates the Qt/GUI, `net-node`, excluded-pin, or unsolicited mission-scope rules. */
export function isQtOrGenericNodeOutOfScope(
  data: Record<string, unknown>,
  opts: { branch?: BranchInfo; policy?: Policy } = {},
): boolean {
  return checkFindingRecordScope("<finding>", data, opts).length > 0;
}

/**
 * PR-level mission-scope check for added or modified `findings/FND-<id>/finding.md` files and the Qt/GUI rule on
 * `graveyard/GRV-<id>.md` records.
 * Rules 0 (pins required), B1 (RPC paths), C (excluded pins) and U1 (unsolicited informational) apply to new files.
 * A `modified` finding with base text available is checked against both base and head so only violations already
 * present in base remain exempt; newly introduced violations are reported.
 * Maintainer PRs (`m/<slug>`) are exempt; malformed front matter is left to schema validation.
 */
export function checkFindingMissionScope(
  contents: Record<string, string>,
  files: PrFile[],
  policy: Policy,
  opts: { branch?: BranchInfo; baseContents?: Record<string, string> } = {},
): Issue[] {
  if (opts.branch?.kind === "maintainer") return [];
  const out: Issue[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const isFinding = FINDING_MD_RE.test(f.path);
    const isGraveyard = GRAVEYARD_MD_RE.test(f.path);
    if (f.status === "removed" || (!isFinding && !isGraveyard) || seen.has(f.path)) continue;
    seen.add(f.path);
    const text = contents[f.path];
    if (text === undefined) continue;
    let parsed: { data: Record<string, unknown>; body: string };
    try {
      parsed = parseFrontMatter(text, f.path);
    } catch {
      continue;
    }
    const baseText = f.status === "modified" ? opts.baseContents?.[f.path] : undefined;
    if (baseText !== undefined) {
      let baseData: Record<string, unknown> | undefined;
      let baseBody: string | undefined;
      try {
        const baseParsed = parseFrontMatter(baseText, f.path);
        baseData = baseParsed.data;
        baseBody = baseParsed.body;
      } catch {
        baseData = undefined;
      }
      const baseViolations = new Set<string>();
      if (baseData !== undefined) {
        const baseIssues = checkFindingRecordScope(f.path, baseData, {
          branch: opts.branch, body: baseBody, policy,
        });
        for (const issue of baseIssues) baseViolations.add(`${issue.rule}\u0000${issue.message}`);
      }
      const headIssues = checkFindingRecordScope(f.path, parsed.data, {
        branch: opts.branch, body: parsed.body, policy,
      });
      for (const issue of headIssues) {
        if (AMENDMENT_EXEMPT_RULES.has(issue.rule) && baseViolations.has(`${issue.rule}\u0000${issue.message}`)) continue;
        out.push(issue);
      }
    } else {
      out.push(...checkFindingRecordScope(f.path, parsed.data, {
        branch: opts.branch, body: parsed.body, policy, amendment: f.status === "modified",
      }));
    }
  }
  return out;
}
