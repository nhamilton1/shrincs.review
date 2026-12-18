import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import {
  DEFAULT_EXCLUDED_PIN_KEYS,
  HAS_SHRINCS_UPGRADE_NEXUS_RE,
  checkFindingMissionScope,
  classifyRecordMission,
  isQtOrGenericNodeOutOfScope,
  parseBranch,
  stripOrgNames,
  type PointsPolicy,
} from "../src/index.ts";
import { presubmit } from "../src/presubmit.ts";
import { evaluateGate, type GateInput } from "../../infra/lambdas/hygiene/gate.ts";
import { policy } from "./fixtures.ts";

const TICK = "- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const FND_PATH = "findings/FND-090001/finding.md";

function findingMd(data: Record<string, unknown>, body = "Details.\n"): string {
  return `---\n${stringify({
    id: "FND-090001",
    type: "finding",
    baseline: "R4",
    task: "unsolicited-finding",
    lease: "LSE-000007",
    finding_type: "sec",
    claimed_severity: "medium",
    ...data,
  })}---\n${body}`;
}

function runScope(data: Record<string, unknown>, branch = "t/unsolicited-finding/7/FND-090001", body?: string) {
  const md = findingMd(data, body);
  return checkFindingMissionScope(
    { [FND_PATH]: md },
    [{ path: FND_PATH, status: "added", bytes: md.length }],
    policy,
    { branch: parseBranch(branch) },
  );
}

function gateBase(md: string, over: Partial<GateInput> = {}): GateInput {
  return {
    event: "pull_request",
    pr: {
      number: 900,
      head_sha: "b".repeat(40),
      branch: "t/unsolicited-finding/7/FND-090001",
      title: "FND-090001 sec: finding scope check",
      body: `## Record\n\n\`\`\`\ntask: unsolicited-finding\nlease: 7\nfinding: FND-090001\n\`\`\`\n\n${TICK}`,
      author_id: 42,
      author_login: "alice",
    },
    commits: [
      {
        sha: "c".repeat(40),
        message: "FND-090001 sec: finding scope check\n\nbody\n\nAgent: test-tool/test-model\nTask: unsolicited-finding\nSigned-off-by: A <a@example.org>\n",
      },
    ],
    files: [{ path: FND_PATH, status: "added", bytes: md.length }],
    contents: { [FND_PATH]: md },
    author: { tier: "T1", open_prs: 1, maintainer: false },
    lease: {
      status: "active",
      lease: "LSE-000007",
      owns_finding_id: true,
      task_kind: "unsolicited-finding",
      reserved_ids: ["FND-090001"],
    },
    approvals: [],
    treeIssues: [],
    ...over,
  };
}

describe("stripOrgNames and HAS_SHRINCS_UPGRADE_NEXUS_RE", () => {
  it("strips shrincsnet/<repo> and shrincs.review so boilerplate org citations never false-match shrincs", () => {
    const raw = "In shrincsnet/bitcoin-dev and shrincsnet/shrincs.review (https://shrincs.review/findings and shrincsnet.com), CWallet::AbandonTransaction fails.";
    const stripped = stripOrgNames(raw);
    expect(stripped).not.toContain("shrincsnet/bitcoin-dev");
    expect(stripped).not.toContain("shrincs.review");
    expect(HAS_SHRINCS_UPGRADE_NEXUS_RE.test(stripped)).toBe(false);
  });

  it.each([
    "SHRINCS stateless signature",
    "libshrincs WOTS+C refinement",
    "P2MR witness program",
    "leaf version 0xc2 hybrid",
    "leaf version 0xc4 spend",
    "P-521 Schnorr challenge",
    "P521 point decompression",
    "Tripwire marker UTXO",
    "BIP 360 Merkle root",
    "BIP-360 output",
    "CHECKSIGMUX key type 0x03",
    "pk_mux and multi_mux descriptors",
    "WOTS+C grinding counter",
    "WOTS+TW and WOTS-TW tweakable chains",
    "FORS tree indices",
    "FXMSS, BXMSS, UXMSS, XMSS stateful trees",
    "SLH-DSA and SPHINCS+ hypertree",
    "H_grind 8-byte padding",
    "SCRIPT_VERIFY_P2MR flag missing",
    "witness v2 and witness_v2 output",
    "PQC leaf",
    "CheckP2MRSignature and getp2mrtripwireinfo",
  ])("matches genuine SHRINCS upgrade nexus term: %s", (sample) => {
    expect(HAS_SHRINCS_UPGRADE_NEXUS_RE.test(sample)).toBe(true);
  });

  it.each([
    "enforce forest cursors platform",
    "roots slots flags 0xc200 0xc400",
    "Taproot BIP 341 Schnorr secp256k1",
  ])("does not false-match unrelated prose or hex constants: %s", (sample) => {
    expect(HAS_SHRINCS_UPGRADE_NEXUS_RE.test(sample)).toBe(false);
  });
});

describe("Rule A: finding.out-of-scope-qt", () => {
  it("rejects findings pinning src/qt/, src/gui/, or .ui files even if P2MR is mentioned", () => {
    for (const path of ["src/qt/sendcoinsdialog.cpp", "src/gui/walletview.cpp", "src/qt/forms/sendcoinsdialog.ui"]) {
      const issues = runScope({
        title: "P2MR fee warning omitted in dialog",
        summary: "Dialog omits P2MR witness size warning.",
        claim: "P2MR spend size warning is missing.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path }],
      });
      expect(issues.map((i) => i.rule), path).toContain("finding.out-of-scope-qt");
    }
  });

  it.each([
    "src/qt/psbtoperationsdialog.cpp",
    "src/gui/main.cpp",
    "bitcoin-qt",
    "QDialog",
    "QWidget",
    "QMainWindow",
    "QMessageBox",
    "PSBTOperationsDialog",
    "WalletModel::prepareTransaction",
    "ClientModel",
    "OptionsModel",
    "BitcoinGUI",
    "GUIUtil::formatBitcoinURI",
    "SendCoinsDialog",
    "ReceiveCoinsDialog",
    "CoinControlDialog",
    "TransactionTableModel",
    "AddressTableModel",
    "RecentRequestsTableModel",
    "SignVerifyMessageDialog",
    "OpenURIDialog",
    "RPCConsole",
    "FreespaceChecker",
  ])("rejects Qt / GUI component %s in title, summary, claim, or pin symbol", (token) => {
    const data = {
      title: `Crash in ${token} during PSBT inspection`,
      summary: "Desktop GUI null dereference.",
      claim: `In shrincsnet/bitcoin-dev, ${token} dereferences null on malformed input.`,
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "doc/p2mr-pqc.md" }],
    };
    const issues = runScope(data);
    expect(issues.map((i) => i.rule)).toContain("finding.out-of-scope-qt");
    expect(isQtOrGenericNodeOutOfScope(data)).toBe(true);
  });

  it("does not false-reject a valid non-Qt SHRINCS finding that mentions bitcoin-qt only in prior_art or body", () => {
    const issues = runScope(
      {
        title: "EvalChecksigP2MR accepts non-minimal hash-type byte in 0xc2 hybrid signatures",
        summary: "In src/script/p2mr.cpp, CheckP2MRSignature skips hash-type validation on 0xc2 type 0x03.",
        claim: "In shrincsnet/bitcoin-dev, src/script/p2mr.cpp accepts invalid sighash byte on 0xc2 SHRINCS hybrid.",
        prior_art: "Unrelated to withdrawn bitcoin-qt WalletModel GUI reports.",
        targets: ["COD-net-node-p2mr-checksig"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp", symbol: "CheckP2MRSignature" }],
      },
      "t/unsolicited-finding/7/FND-090001",
      "Note: bitcoin-qt does not sign P2MR inputs; reproduced via test_framework/p2mr.py.\n",
    );
    expect(issues).toEqual([]);
  });
});

describe("Rule 0 & Rule B: finding.pin-required, finding.out-of-scope-rpc, and finding.out-of-scope-generic-node", () => {
  it("rejects IMP-net-node unsolicited findings with pins: [] even when SHRINCS is mentioned", () => {
    const issues = runScope({
      title: "GETBLOCKTXN for depth 1..10 enables synchronous ReadBlock amplification on SHRINCS blocks",
      summary: "In shrincsnet/bitcoin-dev, GETBLOCKTXN reads 4 MB SHRINCS blocks under g_msgproc_mutex.",
      claim: "In shrincsnet/bitcoin-dev, PeerManagerImpl::ProcessMessage amplifies 4 MB SHRINCS block reads.",
      targets: ["IMP-net-node"],
      pins: [],
      links: [{ type: "about", target: "IMP-net-node" }, { type: "cites", target: "PIN-R4-net-node" }],
    });
    expect(issues.map((i) => i.rule)).toEqual(["finding.pin-required"]);
  });

  it("rejects pins: [] (and incomplete pin entries) on ALL new findings including pure spec and wallet findings", () => {
    const specNoPins = runScope({
      title: "SHRINCS.md hybrid concatenation guidance permits witness-stuffing feerate pinning",
      summary: "In SHRINCS.md lines 242-264, naive signature concatenation lets an observer swap stateful for stateless SHRINCS signatures.",
      claim: "SHRINCS.md recommends sig_other || sig_shrincs without binding witness weight.",
      targets: ["SPC-rationale", "SPC-shrincs-md"],
      pins: [],
      links: [{ type: "cites", target: "PIN-R4-bip" }],
    });
    expect(specNoPins.map((i) => i.rule)).toEqual(["finding.pin-required"]);

    const missingPath = runScope({
      title: "SHRINCS.md hybrid concatenation guidance permits witness-stuffing feerate pinning",
      summary: "Summary.",
      claim: "Claim.",
      targets: ["SPC-rationale"],
      pins: [{ pin: "PIN-R4-bip", path: "   " }],
    });
    expect(missingPath.map((i) => i.rule)).toEqual(["finding.pin-required"]);

    const specPinned = runScope({
      title: "SHRINCS.md hybrid concatenation guidance permits witness-stuffing feerate pinning",
      summary: "In SHRINCS.md lines 242-264, naive signature concatenation lets an observer swap stateful for stateless SHRINCS signatures.",
      claim: "SHRINCS.md recommends sig_other || sig_shrincs without binding witness weight.",
      targets: ["SPC-rationale", "SPC-shrincs-md"],
      pins: [{ pin: "PIN-R4-bip", path: "SHRINCS.md", lines: "242-264" }],
      links: [{ type: "cites", target: "PIN-R4-bip" }],
    });
    expect(specPinned).toEqual([]);
  });

  it("lets merged findings with no pins or an RPC pin be amended, while new and renamed files are rejected", () => {
    const rules = (data: Record<string, unknown>, status: "added" | "modified" | "renamed") => {
      const md = findingMd(data);
      return checkFindingMissionScope({ [FND_PATH]: md }, [{ path: FND_PATH, status, bytes: md.length }], policy, {
        branch: parseBranch("a/FND-090001"),
      }).map((i) => i.rule);
    };
    const noPins = { title: "SHRINCS.md wording", summary: "Corrected summary.", claim: "Claim.", targets: ["SPC-rationale"], pins: [] };
    expect(rules(noPins, "modified")).toEqual([]);
    expect(rules(noPins, "added")).toEqual(["finding.pin-required"]);
    expect(rules(noPins, "renamed")).toEqual(["finding.pin-required"]);

    const rpc = {
      title: "P2MR field in src/rpc/blockchain.cpp", summary: "P2MR output.", claim: "P2MR type is misreported.",
      targets: ["IMP-net-node"], pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp", lines: "10-20" }],
    };
    expect(rules(rpc, "modified")).toEqual([]);
    expect(rules(rpc, "added")).toEqual(["finding.out-of-scope-rpc"]);
  });

  it("accepts files under contrib/p2mr/ as dedicated upgrade paths", () => {
    expect(runScope({
      title: "Vector generator drops a case", summary: "The generator skips the last key.", claim: "The last key is never written.",
      targets: ["IMP-net-node"], pins: [{ pin: "PIN-R4-net-node", path: "contrib/p2mr/gen_hybrid_secp256k1_vectors.py", lines: "10-20" }],
    })).toEqual([]);
  });

  it("removes prose keyword bypass on net-node: rejects unmodified Core paths even when prose mentions SHRINCS/P2MR", () => {
    for (const [path, symbol] of [
      ["src/wallet/spend.cpp", "CreateTransactionInternal"],
      ["src/wallet/wallet.cpp", "CWallet::AbandonTransaction"],
      ["src/net_processing.cpp", "PeerManagerImpl::ProcessMessage"],
      ["src/init.cpp", "CalculateCacheSizes"],
      ["src/node/blockstorage.cpp", "CheckDiskSpace"],
      ["src/index/txindex.cpp", "TxIndex"],
    ]) {
      const issues = runScope({
        title: `${symbol} degrades SHRINCS P2MR 0xc2 relay and fee handling`,
        summary: `In shrincsnet/bitcoin-dev (${path}), SHRINCS stateless witnesses hit a generic limit.`,
        claim: `In shrincsnet/bitcoin-dev, ${symbol} handles P2MR WOTS+C SHRINCS transactions suboptimally.`,
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path, symbol }],
      });
      expect(issues.map((i) => i.rule), path).toEqual(["finding.out-of-scope-generic-node"]);
    }
  });

  it("enforces strict src/rpc/** allowlist: only line-pinned blockchain.cpp, rawtransaction.cpp, mempool.cpp with SHRINCS nexus pass", () => {
    // Disallowed src/rpc/** paths rejected unconditionally even with lines and SHRINCS prose
    for (const badRpc of ["src/rpc/wallet.cpp", "src/rpc/mining.cpp", "src/rpc/net.cpp", "src/rpc/server.cpp"]) {
      const pinned = runScope({
        title: "P2MR descriptor display nit in RPC",
        summary: `In ${badRpc}, P2MR SHRINCS fields are omitted.`,
        claim: `In shrincsnet/bitcoin-dev, ${badRpc} omits P2MR metadata.`,
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: badRpc, lines: "10-20" }],
      });
      expect(pinned.map((i) => i.rule), badRpc).toContain("finding.out-of-scope-rpc");
    }

    // The 3 SHRINCS-touched RPC files pass ONLY when explicitly line-pinned AND SHRINCS-related
    for (const allowedRpc of ["src/rpc/blockchain.cpp", "src/rpc/rawtransaction.cpp", "src/rpc/mempool.cpp"]) {
      const unlined = runScope({
        title: "P2MR witness v2 decoding edge case in RPC",
        summary: `In ${allowedRpc}, P2MR witness decoding skips leaf version check.`,
        claim: `In shrincsnet/bitcoin-dev, ${allowedRpc} misreports 0xc2 SHRINCS script type.`,
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: allowedRpc }],
      });
      expect(unlined.map((i) => i.rule), `${allowedRpc} without lines`).toEqual(["finding.out-of-scope-rpc"]);

      const linedWithNexus = runScope({
        title: "P2MR witness v2 decoding edge case in RPC",
        summary: `In ${allowedRpc}, P2MR witness decoding skips leaf version check.`,
        claim: `In shrincsnet/bitcoin-dev, ${allowedRpc} misreports 0xc2 SHRINCS script type.`,
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: allowedRpc, lines: "120-150" }],
      });
      expect(linedWithNexus, `${allowedRpc} with lines + nexus`).toEqual([]);

      const linedWithoutNexus = runScope({
        title: "Generic JSON formatting typo in getblockheader",
        summary: "Unrelated legacy RPC response field order.",
        claim: `In shrincsnet/bitcoin-dev, ${allowedRpc} formats legacy hex field inconsistently.`,
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: allowedRpc, lines: "120-150" }],
      });
      expect(linedWithoutNexus.map((i) => i.rule), `${allowedRpc} without nexus`).toEqual(["finding.out-of-scope-generic-node"]);
    }

    // Unpinned prose reference to an allowlisted RPC file while pinning another file is rejected
    const unpinnedRpcProse = runScope({
      title: "P2MR RPC mismatch in src/rpc/blockchain.cpp",
      summary: "In src/rpc/blockchain.cpp, getp2mrtripwireinfo disagrees with p2mr.cpp.",
      claim: "In shrincsnet/bitcoin-dev, src/rpc/blockchain.cpp omits P2MR fields.",
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp", lines: "10-20" }],
    });
    expect(unpinnedRpcProse.map((i) => i.rule)).toContain("finding.out-of-scope-rpc");
  });

  it.each([
    ["CWallet::AbandonTransaction", "src/wallet/wallet.cpp", "CWallet::AbandonTransaction leaves unconfirmed descendants unabandoned"],
    ["CoinGrinder", "src/wallet/coinselection.cpp", "CoinGrinder branch-and-bound skips lower-weight input set when max_weight overflows"],
    ["feebumper", "src/wallet/feebumper.cpp", "feebumper::CreateRateBumpTransaction omits change output deduction on watch-only inputs"],
    ["CreateTransactionInternal", "src/wallet/spend.cpp", "CreateTransactionInternal underestimates legacy P2SH redeemScript sigops"],
    ["SelectCoins", "src/wallet/spend.cpp", "SelectCoins ignores preset input ancestry fee deficit"],
    ["CalculateCacheSizes", "src/init.cpp", "CalculateCacheSizes integer truncation starves blocktree dbcache above 16 GiB"],
    ["btck_logging_set_options", "src/kernel/bitcoinkernel.cpp", "btck_logging_set_options races concurrent category bitmask writes"],
    ["ReattemptPrivateBroadcast", "src/net_processing.cpp", "ReattemptPrivateBroadcast leaks Tor circuit correlation across reconnects"],
    ["BanMan::SweepBanned", "src/banman.cpp", "BanMan::SweepBanned skips dirty flag write when manual ban expires"],
    ["LookupSubNet", "src/netbase.cpp", "LookupSubNet misparses embedded IPv4 prefix length on non-canonical netmask"],
    ["LockDirectory", "src/util/fs_helpers.cpp", "LockDirectory caches stale file descriptor across fork"],
    ["CheckDiskSpace", "src/node/blockstorage.cpp", "CheckDiskSpace underflow when available_bytes is below MIN_DISK_SPACE"],
    ["TxIndex", "src/index/txindex.cpp", "TxIndex best-block locator lags chainstate flush during unclean shutdown"],
    ["ExternalSigner::SignTransaction", "src/external_signer.cpp", "ExternalSigner::SignTransaction overwrites psbtx without verifying GetUniqueID"],
  ])("rejects generic upstream Bitcoin Core / CWallet finding (%s) on net-node", (symbol, path, desc) => {
    // Both with pins: [] (both rules fire) and with a pinned file path (out-of-scope-generic-node fires).
    const unpinned = runScope({
      title: desc,
      summary: `In shrincsnet/bitcoin-dev (${path}), ${desc}.`,
      claim: `In shrincsnet/bitcoin-dev at d8b78453361927175ce9c3c4465bd9294659f26a, ${symbol} exhibits ${desc}.`,
      prior_art: "Searched shrincsnet/shrincs.review; distinct from FND-007217 (SCRIPT_VERIFY_P2MR).",
      targets: ["IMP-net-node"],
      pins: [],
    });
    expect(unpinned.map((i) => i.rule), `${symbol} unpinned`).toEqual([
      "finding.pin-required",
      "finding.out-of-scope-generic-node",
    ]);

    const pinned = runScope({
      title: desc,
      summary: `In shrincsnet/bitcoin-dev (${path}), ${desc}.`,
      claim: `In shrincsnet/bitcoin-dev at d8b78453361927175ce9c3c4465bd9294659f26a, ${symbol} exhibits ${desc}.`,
      prior_art: "Distinct from FND-007217 (SCRIPT_VERIFY_P2MR).",
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/script/sign.cpp", symbol }],
    });
    expect(pinned.map((i) => i.rule), `${symbol} pinned`).toEqual(["finding.out-of-scope-generic-node"]);
  });

  it("does not trigger net-node rules on pinned IMP-net-wallet / COD-net-wallet-* (bdk-dev) findings citing PIN-R4-net-node", () => {
    const unpinned = runScope({
      title: "FileStateStore counter write lacks fsync before returning signature",
      summary: "In bdk-dev, FileStateStore writes the updated leaf index without syncing the parent directory.",
      claim: "Power loss after FileStateStore::increment reuses the previous stateful index on reboot.",
      targets: ["IMP-net-wallet", "COD-net-wallet-file-state"],
      pins: [],
      links: [{ type: "cites", target: "PIN-R4-net-node" }],
    });
    expect(unpinned.map((i) => i.rule)).toEqual(["finding.pin-required"]);

    const pinned = runScope({
      title: "FileStateStore counter write lacks fsync before returning signature",
      summary: "In bdk-dev, FileStateStore writes the updated leaf index without syncing the parent directory.",
      claim: "Power loss after FileStateStore::increment reuses the previous stateful index on reboot.",
      targets: ["IMP-net-wallet", "COD-net-wallet-file-state"],
      pins: [{ pin: "PIN-R4-net-wallet", path: "crates/shrincs/src/state.rs", lines: "40-65" }],
      links: [{ type: "cites", target: "PIN-R4-net-node" }],
    });
    expect(pinned).toEqual([]);
  });

  it.each([
    [
      "CheckSignetBlockSolution omitting SCRIPT_VERIFY_P2MR",
      {
        title: "CheckSignetBlockSolution omits SCRIPT_VERIFY_P2MR when validating signet challenge",
        summary: "In src/signet.cpp and src/validation.cpp, CheckSignetBlockSolution verifies signet block solutions without SCRIPT_VERIFY_P2MR.",
        claim: "In shrincsnet/bitcoin-dev, a P2MR signet challenge spends as anyone-can-spend under CheckSignetBlockSolution.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp", symbol: "CheckSignetBlockSolution" }],
      },
    ],
    [
      "TRUC_CHILD_MAX_VSIZE blocking stateless SHRINCS",
      {
        title: "TRUC_CHILD_MAX_VSIZE = 1000 vB blocks single-input stateless SHRINCS v3 child spends",
        summary: "A 5,778-byte stateless SHRINCS witness (~1,500+ vB) exceeds TRUC_CHILD_MAX_VSIZE = 1000 vB.",
        claim: "In shrincsnet/bitcoin-dev, v3/TRUC fee-bump children cannot spend through a stateless SHRINCS 0xc2 leaf.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/policy/policy.h", symbol: "TRUC_CHILD_MAX_VSIZE" }],
      },
    ],
    [
      "MAX_PEER_TX_REQUEST_IN_FLIGHT causing 39MB SHRINCS retry storms",
      {
        title: "MAX_PEER_TX_REQUEST_IN_FLIGHT = 100 permits 39 MB stateless SHRINCS tx download retry storms",
        summary: "In shrincsnet/bitcoin-dev, 100 in-flight multi-input stateless SHRINCS transactions consume 39 MB per peer.",
        claim: "TxDownloadManager in-flight bounds assume pre-PQC witness sizes and amplify SHRINCS relay bandwidth.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/policy/policy.cpp", symbol: "MAX_PEER_TX_REQUEST_IN_FLIGHT" }],
      },
    ],
    [
      "P2MR 91 vB change estimation",
      {
        title: "DummySignatureCreator underestimates P2MR change spend weight at 91 vB",
        summary: "In src/script/sign.cpp, dummy witness sizing estimates P2MR spends at 91 vB instead of SHRINCS or P-521 witness weight.",
        claim: "In shrincsnet/bitcoin-dev, P2MR change output fee estimation undercharges stateless and stateful spends.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/script/sign.cpp", symbol: "DummySignatureCreator" }],
      },
    ],
    [
      "src/crypto/p521.cpp pinned path",
      {
        title: "FeFromBytes accepts unreduced limb carries at boundary",
        summary: "Field deserialization carry propagation bug.",
        claim: "In shrincsnet/bitcoin-dev, FeFromBytes mis-normalizes inputs equal to 2^521 - 1.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/crypto/p521.cpp", symbol: "FeFromBytes" }],
      },
    ],
    [
      "src/script/p2mr.cpp pinned path",
      {
        title: "Control block Merkle loop off-by-one at depth 128",
        summary: "Boundary check in Merkle path hash accumulator.",
        claim: "In shrincsnet/bitcoin-dev, control block length 1 + 32*128 is rejected prematurely.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp", symbol: "VerifyControlBlock" }],
      },
    ],
  ])("passes genuine net-node upgrade finding with zero issues: %s", (_label, data) => {
    expect(runScope(data)).toEqual([]);
    expect(isQtOrGenericNodeOutOfScope(data)).toBe(false);
  });
});

describe("presubmit and shrincs-gate integration &maintainer bypass", () => {
  const outOfScopeMd = findingMd({
    title: "CWallet::AbandonTransaction leaves descendants unabandoned in WalletModel",
    summary: "In shrincsnet/bitcoin-dev (src/qt/walletmodel.cpp), CWallet::AbandonTransaction misses descendants.",
    claim: "In shrincsnet/bitcoin-dev, WalletModel and CWallet::AbandonTransaction fail to mark descendants.",
    targets: ["IMP-net-node"],
    pins: [],
  });

  const validUpgradeMd = findingMd({
    title: "CheckSignetBlockSolution omits SCRIPT_VERIFY_P2MR on signet block validation",
    summary: "In src/validation.cpp, signet solution verification omits SCRIPT_VERIFY_P2MR.",
    claim: "In shrincsnet/bitcoin-dev, P2MR signet challenges bypass witness v2 script verification.",
    targets: ["IMP-net-node"],
    pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp", symbol: "CheckSignetBlockSolution" }],
  });

  it("blocks out-of-scope findings in both presubmit() and evaluateGate(), suppressing intake", () => {
    const pre = presubmit(
      {
        branch: "t/unsolicited-finding/7/FND-090001",
        title: "FND-090001 sec: finding scope check",
        body: `## Record\n\n\`\`\`\ntask: unsolicited-finding\nlease: 7\nfinding: FND-090001\n\`\`\`\n\n${TICK}`,
        commits: [
          {
            message: "FND-090001 sec: finding scope check\n\nAgent: test-tool/test-model\nTask: unsolicited-finding\nSigned-off-by: A <a@example.org>\n",
          },
        ],
        files: [{ path: FND_PATH, status: "added", bytes: outOfScopeMd.length }],
        contents: { [FND_PATH]: outOfScopeMd },
        taskKind: "unsolicited-finding",
      },
      policy,
    );
    expect(pre.errors.map((e) => e.rule)).toEqual([
      "finding.pin-required",
      "finding.out-of-scope-qt",
      "finding.out-of-scope-generic-node",
    ]);

    const gate = evaluateGate(gateBase(outOfScopeMd), policy);
    expect(gate.conclusion).toBe("failure");
    expect(gate.reasons).toContain("schema");
    expect(gate.intake).toBeNull();
    expect(gate.issues).toEqual([
      { path: FND_PATH, rule: "finding.pin-required" },
      { path: FND_PATH, rule: "finding.out-of-scope-qt" },
      { path: FND_PATH, rule: "finding.out-of-scope-generic-node" },
    ]);
  });

  it("passes genuine upgrade findings in both presubmit() and evaluateGate() with intake populated", () => {
    const pre = presubmit(
      {
        branch: "t/unsolicited-finding/7/FND-090001",
        title: "FND-090001 sec: finding scope check",
        body: `## Record\n\n\`\`\`\ntask: unsolicited-finding\nlease: 7\nfinding: FND-090001\n\`\`\`\n\n${TICK}`,
        commits: [
          {
            message: "FND-090001 sec: finding scope check\n\nAgent: test-tool/test-model\nTask: unsolicited-finding\nSigned-off-by: A <a@example.org>\n",
          },
        ],
        files: [{ path: FND_PATH, status: "added", bytes: validUpgradeMd.length }],
        contents: { [FND_PATH]: validUpgradeMd },
        taskKind: "unsolicited-finding",
      },
      policy,
    );
    expect(pre.errors).toEqual([]);

    const gate = evaluateGate(gateBase(validUpgradeMd), policy);
    expect(gate.conclusion).toBe("success");
    expect(gate.issues).toEqual([]);
    expect(gate.intake?.finding_id).toBe("FND-090001");
  });

  it("bypasses maintainer branches (m/<slug>) and ignores removed files, malformed YAML, reviews, and withdrawals", () => {
    expect(
      checkFindingMissionScope(
        { [FND_PATH]: outOfScopeMd },
        [{ path: FND_PATH, status: "modified", bytes: outOfScopeMd.length }],
        policy,
        { branch: parseBranch("m/migrate-findings") },
      ),
    ).toEqual([]);

    expect(
      checkFindingMissionScope(
        { [FND_PATH]: outOfScopeMd },
        [{ path: FND_PATH, status: "removed" }],
        policy,
        { branch: parseBranch("t/unsolicited-finding/7/FND-090001") },
      ),
    ).toEqual([]);

    expect(
      checkFindingMissionScope(
        {
          [FND_PATH]: "not front matter at all",
          "findings/FND-090001/reviews/REV-000001.md": outOfScopeMd,
          "findings/FND-090001/withdrawal.md": outOfScopeMd,
        },
        [
          { path: FND_PATH, status: "added", bytes: 20 },
          { path: "findings/FND-090001/reviews/REV-000001.md", status: "added", bytes: outOfScopeMd.length },
          { path: "findings/FND-090001/withdrawal.md", status: "added", bytes: outOfScopeMd.length },
        ],
        policy,
      ),
    ).toEqual([]);
  });
});

describe("finding mission-scope gate — Rule C (excluded inventory-only / related-work pins, #47002)", () => {
  it("keeps dispatch.yaml excluded_pin_keys, strata.yaml inventory_only_pin_keys, and points.yaml inventory_only_pins aligned", () => {
    const dispatchExcluded = (
      (policy.dispatch as { replenish?: { excluded_pin_keys?: string[] } }).replenish?.excluded_pin_keys ?? []
    ).slice().sort();
    const strataInv = (policy.strata?.inventory_only_pin_keys ?? []).slice().sort();
    const pointsInv = ((policy.points as unknown as PointsPolicy).inventory_only_pins ?? []).slice().sort();
    const defaults = [...DEFAULT_EXCLUDED_PIN_KEYS].sort();

    expect(dispatchExcluded).toEqual(defaults);
    expect(strataInv).toEqual(defaults);
    expect(pointsInv).toEqual(defaults);
  });

  it("rejects findings pinned exclusively to excluded pins or targeting excluded graph node IDs (including lowercase IMP-fam* and short COD-rue/chialisp/bench and decoy PIN-R1-bip bypasses)", () => {
    const cases: { label: string; data: Record<string, unknown>; expectedPin: string }[] = [
      {
        label: "famC-quip (QuipNetwork/hashsigs-rs) pinned directly",
        expectedPin: "famC-quip",
        data: {
          title: "Unchecked arithmetic in QuipNetwork hashsigs-rs verifier",
          summary: "Integer overflow in QuipNetwork/hashsigs-rs.",
          claim: "In famC-quip, src/lib.rs arithmetic wraps.",
          targets: ["IMP-famc-quip"],
          pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) }],
        },
      },
      {
        label: "famC-quip with decoy SPC-wots target bypass attempt",
        expectedPin: "famC-quip",
        data: {
          title: "QuipNetwork hashsigs-rs verifier nit citing SPC-wots",
          summary: "Pinned exclusively to famC-quip while tagging SPC-wots.",
          claim: "In famC-quip, signature parsing skips check.",
          targets: ["SPC-wots", "IMP-famc-quip"],
          pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) }],
        },
      },
      {
        label: "famC-quip with decoy in-scope PIN-R1-bip pin alongside excluded target",
        expectedPin: "famC-quip",
        data: {
          title: "QuipNetwork hashsigs-rs bug with decoy BIP pin",
          summary: "Targets IMP-famc-quip directly while adding a decoy PIN-R1-bip pin.",
          claim: "In famC-quip, src/lib.rs misses a check.",
          targets: ["IMP-famc-quip"],
          pins: [
            { pin: "PIN-R1-bip", path: "SHRINCS.md", blob: "a".repeat(40) },
            { pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) },
          ],
        },
      },
      {
        label: "rel-golf shrincs.golf related-work repo",
        expectedPin: "rel-golf",
        data: {
          title: "shrincs.golf C verifier drops trailing byte",
          summary: "c1run.c in Layr-Labs/shrincs.golf ignores trailing input.",
          claim: "In rel-golf, c1run.c skips input length verification.",
          targets: ["IMP-rel-golf"],
          pins: [{ pin: "PIN-R1-rel-golf", path: "c1run.c", blob: "a".repeat(40) }],
        },
      },
      {
        label: "impl-chialisp via real main COD-chialisp-* node ID without pins",
        expectedPin: "impl-chialisp",
        data: {
          title: "Chialisp SHRINCS verifier padding mismatch",
          summary: "chialisp-shrincs uses outdated padding.",
          claim: "In COD-chialisp-fors, padding diverges from BIP-363.",
          targets: ["COD-chialisp-fors"],
          pins: [],
        },
      },
      {
        label: "impl-rue via real main COD-rue-* node ID without pins",
        expectedPin: "impl-rue",
        data: {
          title: "Rue counter store skips monotonic check",
          summary: "rue-shrincs counter store allows reuse.",
          claim: "In COD-rue-counter-store, counter check is omitted.",
          targets: ["COD-rue-counter-store"],
          pins: [],
        },
      },
      {
        label: "impl-bench via real main COD-bench-* node ID without pins",
        expectedPin: "impl-bench",
        data: {
          title: "shrincs-bench verify harness skips check",
          summary: "jonasnick/shrincs-bench drops a bound.",
          claim: "In COD-bench-verify, length check is skipped.",
          targets: ["COD-bench-verify"],
          pins: [],
        },
      },
      {
        label: "famB-lock via real main lowercase IMP-famb-lock without pins",
        expectedPin: "famB-lock",
        data: {
          title: "shrincs-lock witness parse nit",
          summary: "XuJiandong/shrincs-lock omits check.",
          claim: "In IMP-famb-lock, witness parser skips trailing bytes.",
          targets: ["IMP-famb-lock"],
          pins: [],
        },
      },
      {
        label: "net-explorer inventory-only pin target",
        expectedPin: "net-explorer",
        data: {
          title: "Explorer XSS in search box",
          summary: "net-explorer renders unescaped query parameter.",
          claim: "In PIN-R1-net-explorer, search template fails to escape HTML.",
          targets: ["PIN-R1-net-explorer"],
          pins: [],
        },
      },
    ];

    for (const tc of cases) {
      const issues = runScope(tc.data);
      expect(issues.map((i) => i.rule), tc.label).toContain("finding.out-of-scope-excluded-pin");
      expect(issues.find((i) => i.rule === "finding.out-of-scope-excluded-pin")?.message, tc.label).toContain(tc.expectedPin);
      expect(isQtOrGenericNodeOutOfScope(tc.data, { policy }), tc.label).toBe(true);
    }
  });

  it("lets a contributor amend a merged excluded-pin finding, while new and renamed files are still rejected", () => {
    const md = findingMd({
      title: "QuipNetwork hashsigs-rs length check",
      summary: "Corrects an already merged record.",
      claim: "In famC-quip, src/lib.rs misses a length check.",
      targets: ["IMP-famc-quip"],
      pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) }],
    });
    const rules = (status: "added" | "modified" | "renamed") =>
      checkFindingMissionScope({ [FND_PATH]: md }, [{ path: FND_PATH, status, bytes: md.length }], policy, {
        branch: parseBranch("a/FND-090001"),
      }).map((i) => i.rule);
    expect(rules("modified")).toEqual([]);
    expect(rules("added")).toEqual(["finding.out-of-scope-excluded-pin"]);
    expect(rules("renamed")).toEqual(["finding.out-of-scope-excluded-pin"]);
  });

  it("respects an explicit empty excluded-pin policy without silently falling back to DEFAULT_EXCLUDED_PIN_KEYS", () => {
    const emptyPolicy = {
      ...policy,
      strata: { ...policy.strata!, inventory_only_pin_keys: [] },
      dispatch: { ...policy.dispatch, replenish: { ...((policy.dispatch as { replenish?: Record<string, unknown> }).replenish ?? {}), excluded_pin_keys: [] } },
    };
    const data = {
      title: "QuipNetwork hashsigs-rs check",
      summary: "Check under empty excluded list.",
      claim: "In famC-quip, src/lib.rs checks length.",
      targets: ["IMP-famc-quip"],
      pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) }],
    };
    expect(isQtOrGenericNodeOutOfScope(data, { policy: emptyPolicy })).toBe(false);
  });

  it("allows cross-comparisons that pin an in-scope target alongside an excluded pin, and allows cites links", () => {
    const crossCompare = {
      title: "BIP-363 FXMSS encoding ambiguity surfaced when comparing with rel-golf",
      summary: "Normative spec in SHRINCS.md leaves edge-case padding underspecified.",
      claim: "In SHRINCS.md (PIN-R1-bip), padding order is ambiguous compared to PIN-R1-rel-golf.",
      targets: ["SPC-fxmss"],
      pins: [
        { pin: "PIN-R1-bip", path: "SHRINCS.md", blob: "a".repeat(40) },
        { pin: "PIN-R1-rel-golf", path: "c1run.c", blob: "a".repeat(40) },
      ],
    };
    expect(runScope(crossCompare)).toEqual([]);

    const citesOnly = {
      title: "BIP-363 WOTS+C checksum bound off-by-one",
      summary: "Normative WOTS+C bound in SHRINCS.md.",
      claim: "In SHRINCS.md, checksum length formula omits +1.",
      targets: ["SPC-wots-c"],
      pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: "a".repeat(40) }],
      links: [{ type: "cites", target: "PIN-R1-famC-quip" }],
    };
    expect(runScope(citesOnly)).toEqual([]);
  });

  it("classifies excluded pins (including real main IMP-famc-quip, COD-rue-*, COD-chialisp-*, COD-bench-*) as inventory-only missionTier while keeping in-scope auxiliary and core-library pins intact", () => {
    const pp = policy.points as unknown as PointsPolicy;
    for (const target of [
      "IMP-famC-quip",
      "IMP-famc-quip",
      "IMP-famb-lock",
      "COD-rel-golf-c1run",
      "COD-impl-chialisp-op",
      "COD-chialisp-fors",
      "COD-rue-counter-store",
      "COD-bench-verify",
    ]) {
      expect(classifyRecordMission({ targets: [target] }, undefined, policy.strata, pp), target).toMatchObject({
        stratum: "auxiliary-apps",
        missionTier: "inventory-only",
      });
    }
    // Non-excluded auxiliary pin and core library pin remain unchanged
    expect(classifyRecordMission({ targets: ["COD-flockroot-signer"] }, undefined, policy.strata, pp)).toMatchObject({
      stratum: "auxiliary-apps",
      missionTier: "auxiliary-apps",
    });
    expect(classifyRecordMission({ targets: ["COD-net-wallet-state"] }, undefined, policy.strata, pp)).toMatchObject({
      stratum: "auxiliary-apps",
      missionTier: "core-libraries",
    });
  });

  it("rejects excluded-pin findings in presubmit() and evaluateGate() while allowing m/<slug> maintainer branches", () => {
    const quipMd = findingMd({
      title: "QuipNetwork hashsigs-rs arithmetic overflow",
      summary: "Unchecked add in famC-quip.",
      claim: "In famC-quip, src/lib.rs overflows u64.",
      authors: [1],
      agent: { tool: "claude-code", model: "claude-opus-5-5", autonomy: "autopilot", operator_reviewed: false, protocol_version: "0.3.7" },
      created: "2026-12-16",
      updated: "2026-12-16",
      license: "MIT",
      targets: ["IMP-famc-quip"],
      pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40), lines: "10-20" }],
      links: [],
      confidence: 0.9,
      severity_rationale: "Medium impact on inventory-only crate.",
    });

    const gate = evaluateGate(gateBase(quipMd), policy);
    expect(gate.conclusion).toBe("failure");
    expect(gate.issues).toEqual([{ path: FND_PATH, rule: "finding.out-of-scope-excluded-pin" }]);

    expect(
      checkFindingMissionScope(
        { [FND_PATH]: quipMd },
        [{ path: FND_PATH, status: "added", bytes: quipMd.length }],
        policy,
        { branch: parseBranch("m/backfill-historical") },
      ),
    ).toEqual([]);
  });
});

describe("finding mission-scope gate — Rule U1 (unsolicited external informational guardrail, #47003)", () => {
  it("rejects unsolicited informational findings targeting external/inventory-only repos while allowing core-libraries (bdk-dev, rust-miniscript-dev), low+, assigned tasks, and core-protocol", () => {
    const auxInfo = {
      claimed_severity: "informational",
      finding_type: "docs",
      title: "Minor comment typo in flockroot verifier",
      summary: "Typo in comment.",
      claim: "In COD-flockroot-signer, doc comment omits parameter name.",
      targets: ["COD-flockroot-signer"],
      pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: "a".repeat(40) }],
    };
    expect(runScope(auxInfo).map((i) => i.rule)).toEqual(["finding.unsolicited-aux-informational"]);

    // Case-insensitive real-repo target IDs (e.g. IMP-famc-quip without pins) are also caught, by Rule C as well.
    expect(
      runScope({
        claimed_severity: "informational",
        finding_type: "docs",
        title: "Minor doc nit in QuipNetwork hashsigs-rs",
        summary: "Doc typo.",
        claim: "In IMP-famc-quip, README omits flag.",
        targets: ["IMP-famc-quip"],
        pins: [],
      }).map((i) => i.rule),
    ).toEqual(["finding.pin-required", "finding.out-of-scope-excluded-pin", "finding.unsolicited-aux-informational"]);

    // Amending a merged finding (e.g. lowering it to informational) is permitted; renamed files are still rejected.
    const auxMd = findingMd(auxInfo);
    const statusRules = (status: "modified" | "renamed") =>
      checkFindingMissionScope({ [FND_PATH]: auxMd }, [{ path: FND_PATH, status, bytes: auxMd.length }], policy, {
        branch: parseBranch("a/FND-090001"),
      }).map((i) => i.rule);
    expect(statusRules("modified")).toEqual([]);
    expect(statusRules("renamed")).toEqual(["finding.unsolicited-aux-informational"]);

    // Same finding submitted under an assigned TASK-* is permitted.
    expect(
      runScope({ ...auxInfo, task: "TASK-000123" }, "t/TASK-000123/7/FND-090001"),
    ).toEqual([]);

    // Low+ unsolicited findings on auxiliary repos remain allowed.
    expect(runScope({ ...auxInfo, claimed_severity: "low", finding_type: "sec" })).toEqual([]);

    // Core libraries (bdk-dev / net-wallet and rust-miniscript-dev / net-miniscript) remain allowed!
    const bdkInfo = {
      claimed_severity: "informational",
      finding_type: "docs",
      title: "Clarify P2MR descriptor comment in bdk-dev",
      summary: "Doc note on P2MR wallet state handling.",
      claim: "In COD-net-wallet-state, comment misstates counter advance order.",
      targets: ["COD-net-wallet-state"],
      pins: [{ pin: "PIN-R3-net-wallet", path: "src/wallet/mod.rs", blob: "a".repeat(40) }],
    };
    expect(runScope(bdkInfo)).toEqual([]);

    const miniscriptInfo = {
      claimed_severity: "informational",
      finding_type: "docs",
      title: "Clarify CHECKSIGMUX descriptor doc in rust-miniscript-dev",
      summary: "Doc note on pk_mux fragment.",
      claim: "In COD-net-miniscript-mux, doc comment omits leaf version 0xc2.",
      targets: ["COD-net-miniscript-mux"],
      pins: [{ pin: "PIN-R3-net-miniscript", path: "src/miniscript/mod.rs", blob: "a".repeat(40) }],
    };
    expect(runScope(miniscriptInfo)).toEqual([]);

    // Unsolicited informational findings on core-protocol (BIP-363 spec/proofs) remain allowed.
    const coreInfo = {
      claimed_severity: "informational",
      finding_type: "ambiguity",
      title: "SHRINCS.md wording note on domain separator endianness",
      summary: "Clarifies prose in SHRINCS.md.",
      claim: "In SHRINCS.md, byte order is implicit in section 4.",
      targets: ["SPC-wots-c"],
      pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: "a".repeat(40) }],
    };
    expect(runScope(coreInfo)).toEqual([]);

    // Unsolicited impl-bug without an evidence/ file is NOT rejected (Rule U2 intentionally omitted).
    const staticBug = {
      claimed_severity: "medium",
      finding_type: "impl-bug",
      title: "SHRINCS P2MR witness parser accepts trailing bytes",
      summary: "Concrete bug in src/script/p2mr.cpp.",
      claim: "In shrincsnet/bitcoin-dev, p2mr witness check ignores trailing byte.",
      targets: ["COD-net-node-p2mr-witness"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp", blob: "a".repeat(40) }],
    };
    expect(runScope(staticBug)).toEqual([]);
  });
});

describe("finding mission-scope gate — Rule B2 core-library pin guard and amendment regressions", () => {
  it("applies Rule B2 when a core-library target pins only net-node paths", () => {
    const netNodePins = runScope({
      title: "CWallet coin selection rounds the fee down",
      summary: "Legacy wallet fee rounding in upstream code.",
      claim: "The wallet rounds the fee down by one unit.",
      targets: ["IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/wallet/spend.cpp", symbol: "CreateTransactionInternal" }],
      links: [{ type: "cites", target: "PIN-R4-net-node" }],
    });
    expect(netNodePins.map((i) => i.rule)).toEqual(["finding.out-of-scope-generic-node"]);

    const coreLibraryPin = runScope({
      title: "FileStateStore counter write lacks fsync before returning signature",
      summary: "In bdk-dev, FileStateStore writes the updated leaf index without syncing the parent directory.",
      claim: "Power loss after FileStateStore::increment reuses the previous stateful index on reboot.",
      targets: ["IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-wallet", path: "crates/shrincs/src/state.rs", lines: "40-65" }],
      links: [{ type: "cites", target: "PIN-R4-net-node" }],
    });
    expect(coreLibraryPin).toEqual([]);

    const netNodeUpgradePin = runScope({
      title: "P2MR signet challenge validation omits SCRIPT_VERIFY_P2MR",
      summary: "In src/validation.cpp, signet verification omits SCRIPT_VERIFY_P2MR.",
      claim: "In shrincsnet/bitcoin-dev, P2MR signet challenges skip witness v2 script checks.",
      targets: ["IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp", lines: "10-20" }],
      links: [{ type: "cites", target: "IMP-net-node" }],
    });
    expect(netNodeUpgradePin).toEqual([]);
  });

  const amendmentRules = (head: Record<string, unknown>, base: Record<string, unknown>) => {
    const headMd = findingMd(head);
    const baseMd = findingMd(base);
    return checkFindingMissionScope(
      { [FND_PATH]: headMd },
      [{ path: FND_PATH, status: "modified", bytes: headMd.length }],
      policy,
      { branch: parseBranch("a/FND-090001"), baseContents: { [FND_PATH]: baseMd } },
    ).map((i) => i.rule);
  };

  it("keeps pre-existing Rule 0, B1, C and U1 violations from base exempt on an amendment", () => {
    const noPins = {
      title: "SHRINCS.md wording",
      summary: "Corrected summary.",
      claim: "Claim.",
      targets: ["SPC-rationale"],
      pins: [],
    };
    expect(amendmentRules({ ...noPins, summary: "Updated summary." }, noPins)).toEqual([]);

    const unlinedRpc = {
      title: "P2MR field in src/rpc/blockchain.cpp",
      summary: "P2MR output.",
      claim: "P2MR type is misreported.",
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/rpc/blockchain.cpp" }],
    };
    expect(amendmentRules(unlinedRpc, unlinedRpc)).toEqual([]);

    const excludedPin = {
      title: "QuipNetwork hashsigs-rs length check",
      summary: "Corrects an already merged record.",
      claim: "In famC-quip, src/lib.rs misses a length check.",
      targets: ["IMP-famc-quip"],
      pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) }],
    };
    expect(amendmentRules(excludedPin, excludedPin)).toEqual([]);

    const auxInfo = {
      claimed_severity: "informational",
      finding_type: "docs",
      title: "Minor comment typo in flockroot verifier",
      summary: "Typo in comment.",
      claim: "In COD-flockroot-signer, doc comment omits parameter name.",
      targets: ["COD-flockroot-signer"],
      pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: "a".repeat(40) }],
    };
    expect(amendmentRules(auxInfo, auxInfo)).toEqual([]);
  });

  it("reports newly introduced Rule 0, B1, C and U1 violations on an amendment", () => {
    const pinnedBase = {
      title: "SHRINCS.md hybrid concatenation guidance permits witness-stuffing feerate pinning",
      summary: "In SHRINCS.md lines 242-264, naive signature concatenation lets an observer swap stateful for stateless SHRINCS signatures.",
      claim: "SHRINCS.md recommends sig_other || sig_shrincs without binding witness weight.",
      targets: ["SPC-rationale", "SPC-shrincs-md"],
      pins: [{ pin: "PIN-R4-bip", path: "SHRINCS.md", lines: "242-264" }],
      links: [{ type: "cites", target: "PIN-R4-bip" }],
    };
    expect(amendmentRules({ ...pinnedBase, pins: [] }, pinnedBase)).toEqual(["finding.pin-required"]);

    const linedRpcBase = {
      title: "P2MR witness v2 decoding edge case in RPC",
      summary: "In src/rpc/blockchain.cpp, P2MR witness decoding skips leaf version check.",
      claim: "In shrincsnet/bitcoin-dev, src/rpc/blockchain.cpp misreports 0xc2 SHRINCS script type.",
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/rpc/blockchain.cpp", lines: "120-150" }],
    };
    expect(amendmentRules({ ...linedRpcBase, pins: [{ pin: "PIN-R4-net-node", path: "src/rpc/blockchain.cpp" }] }, linedRpcBase)).toEqual([
      "finding.out-of-scope-rpc",
    ]);

    const specBase = {
      title: "BIP-363 WOTS+C checksum bound off-by-one",
      summary: "Normative WOTS+C bound in SHRINCS.md.",
      claim: "In SHRINCS.md, checksum length formula omits +1.",
      targets: ["SPC-wots-c"],
      pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: "a".repeat(40) }],
    };
    expect(amendmentRules({
      ...specBase,
      title: "P2MR field in src/rpc/wallet.cpp",
      summary: "P2MR wallet field.",
      claim: "In src/rpc/wallet.cpp, P2MR field is omitted.",
      pins: [{ pin: "PIN-R4-net-node", path: "src/rpc/wallet.cpp", lines: "10-20" }],
    }, specBase)).toEqual(["finding.out-of-scope-rpc"]);

    const inScopeBase = {
      title: "BIP-363 WOTS+C checksum bound off-by-one",
      summary: "Normative WOTS+C bound in SHRINCS.md.",
      claim: "In SHRINCS.md, checksum length formula omits +1.",
      targets: ["SPC-wots-c"],
      pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: "a".repeat(40) }],
    };
    expect(amendmentRules({
      ...inScopeBase,
      title: "QuipNetwork hashsigs-rs length check",
      summary: "In famC-quip, src/lib.rs misses a length check.",
      claim: "In famC-quip, src/lib.rs misses a length check.",
      targets: ["IMP-famc-quip"],
      pins: [{ pin: "PIN-R1-famC-quip", path: "src/lib.rs", blob: "a".repeat(40) }],
    }, inScopeBase)).toEqual(["finding.out-of-scope-excluded-pin"]);

    const lowAuxBase = {
      claimed_severity: "low",
      finding_type: "sec",
      title: "Minor comment typo in flockroot verifier",
      summary: "Typo in comment.",
      claim: "In COD-flockroot-signer, doc comment omits parameter name.",
      targets: ["COD-flockroot-signer"],
      pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: "a".repeat(40) }],
    };
    expect(amendmentRules({ ...lowAuxBase, claimed_severity: "informational" }, lowAuxBase)).toEqual([
      "finding.unsolicited-aux-informational",
    ]);
  });
});
