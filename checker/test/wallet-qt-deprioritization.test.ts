import { describe, expect, it } from "vitest";
import {
  BREADTH_BONUS_EVENT,
  DEFAULT_POINTS_POLICY,
  DEFAULT_STRATA_POLICY,
  MISSION_TIERS,
  STRATA,
  classifyPinKey,
  classifyRecordMission,
  classifySublayer,
   classifyTargetIdStratum,
  deriveFinding,
  findingPoints,
  hasShrincsUpgradeNexus,
  isDeprioritizedWalletQtOrGenericCore,
  isUpgradeHazardFinding,
  objectPoints,
  validatePointsPolicy,
  type PointsPolicy,
} from "../src/index.ts";
import { BLOB, bundle, ctx, emptyRepo, findingData, policy, reviewRec } from "./fixtures.ts";

const pp = policy.points as unknown as PointsPolicy;

function scoreAcceptedFinding(id: string, extra: Record<string, unknown>) {
  const f = findingData(id, {
    claimed_severity: "medium",
    finding_type: "impl-bug",
    links: [],
    ...extra,
  });
  const b = bundle(f, [reviewRec(id, 2, "valid", "medium"), reviewRec(id, 3, "valid", "medium")]);
  const outcome = deriveFinding(b, ctx());
  const drafts = findingPoints(b, outcome, pp, { ctx: ctx() });
  return {
    bundle: b,
    drafts,
    finderCp: drafts.find((d) => d.event === "finding-accepted")?.centipoints ?? 0,
    reviewCp: drafts.find((d) => d.event === "review-matched")?.centipoints ?? 0,
  };
}

describe("Bitcoin Core Qt/GUI, generic C++ wallet, unpinned Core deprioritization & libshrincs-* strata pins", () => {
  it("preserves the 4 STRATA invariant while adding deprioritized (0.05x) to MISSION_TIERS and policy/points.yaml", () => {
    expect(STRATA).toEqual(["core-protocol", "core-consensus", "core-node", "auxiliary-apps"]);
    expect(MISSION_TIERS).toContain("deprioritized");
    expect(pp.version).toBe("points-11");
    expect(pp.mission_multipliers?.deprioritized).toBe(0.05);
    expect(DEFAULT_POINTS_POLICY.mission_multipliers?.deprioritized).toBe(0.05);
    expect(validatePointsPolicy(policy)).toEqual([]);
  });

  it("classifies PIN-R4-libshrincs-full, PIN-R4-libshrincs-hgrind, and PIN-R4-libshrincs-tutorial as core-protocol (1.50x)", () => {
    for (const key of ["libshrincs", "libshrincs-full", "libshrincs-hgrind", "libshrincs-tutorial"]) {
      expect(policy.strata?.strata["core-protocol"].pin_keys).toContain(key);
      expect(DEFAULT_STRATA_POLICY.strata["core-protocol"].pin_keys).toContain(key);
      expect(classifyPinKey(key, "src/wots.c", policy.strata)).toBe("core-protocol");

      const pinId = `PIN-R4-${key}`;
      const cls = classifyRecordMission({ targets: [pinId] }, undefined, policy.strata, pp);
      expect(cls.stratum).toBe("core-protocol");
      expect(cls.missionTier).toBe("core-protocol");

      const scored = scoreAcceptedFinding(`FND-10${key.length}01`, {
        title: `Soundness gap in ${key} proof obligation`,
        claim: `In ${pinId}, theorem verification omits boundary check.`,
        targets: [pinId],
        pins: [{ pin: pinId, path: "theorems/wots.v", blob: BLOB }],
      });
      // 1600 * 1.50 = 2400 cp
      expect(scored.finderCp).toBe(2400);
    }
  });

  it("routes net-node Qt/GUI/interfaces/ipc/util/logging/common prefixes to core-node and classifies Qt sublayer as node-gui-qt", () => {
    for (const path of [
      "src/qt/psbtoperationsdialog.cpp",
      "src/gui/mainwindow.cpp",
      "src/interfaces/node.h",
      "src/ipc/process.cpp",
      "src/util/fs_helpers.cpp",
      "src/logging.cpp",
      "src/common/args.cpp",
    ]) {
      expect(classifyPinKey("net-node", path, policy.strata)).toBe("core-node");
    }
    expect(classifyTargetIdStratum("COD-net-node-qt-psbt", policy.strata)).toBe("core-node");
    expect(classifyTargetIdStratum("COD-net-node-gui-dialog", policy.strata)).toBe("core-node");
    expect(classifySublayer("core-node", { pins: [{ pin: "PIN-R4-net-node", path: "src/qt/walletmodel.cpp", blob: BLOB }] })).toBe("node-gui-qt");
    expect(classifySublayer("core-node", { targets: ["COD-net-node-qt-walletmodel"] })).toBe("node-gui-qt");
  });

  it("deprioritizes Qt / desktop GUI findings (0.05x = 80 cp on medium), suppresses upgrade_hazard_bonus, and blocks breadth_bonus", () => {
    const qtCases = [
      {
        id: "FND-200001",
        title: "QDialog::exec() nested event loop use-after-free on RPC shutdown",
        summary: "Modal QDialog::exec() re-enters shutdown events and dereferences destroyed dialog state.",
        claim: "In shrincsnet/bitcoin-dev, calling QDialog::exec() allows re-entrant destruction while the modal stack frame is active.",
        targets: ["IMP-net-node"],
        pins: [],
      },
      {
        id: "FND-200002",
        title: "PSBTOperationsDialog copies unsigned raw tx hex to clipboard on malformed PSBT",
        summary: "PSBTOperationsDialog fails to clear stale buffer when PSBT decoding fails.",
        claim: "In shrincsnet/bitcoin-dev, PSBTOperationsDialog::openWithClipboardData leaves stale transaction data visible.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/qt/psbtoperationsdialog.cpp", blob: BLOB }],
      },
      {
        id: "FND-200003",
        title: "WalletModel::bumpFee race condition with concurrent GUI coin control refresh",
        summary: "WalletModel::bumpFee mutates dialog model state without GUI thread synchronization.",
        claim: "In shrincsnet/bitcoin-dev, WalletModel::bumpFee races with CoinControlDialog refresh.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/qt/walletmodel.cpp", blob: BLOB }],
      },
      {
        id: "FND-200004",
        title: "FreespaceChecker::check unhandled filesystem exception aborts intro dialog",
        summary: "src/qt/freespacechecker.cpp throws fs::filesystem_error on permission-denied mount points.",
        claim: "In shrincsnet/bitcoin-dev (src/qt/freespacechecker.cpp:64), FreespaceChecker::check crashes Intro::checkIfNeeded.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/qt/freespacechecker.cpp", blob: BLOB }],
      },
      {
        id: "FND-200005",
        title: "NodeImpl::startShutdown nullptr dereference crashes bitcoin-qt on early init error",
        summary: "In src/node/interfaces.cpp, NodeImpl crashes bitcoin-qt when shutdown fires before init completes.",
        claim: "In shrincsnet/bitcoin-dev, NodeImpl dereferences null m_node context when bitcoin-qt exits early.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/node/interfaces.cpp", blob: BLOB }],
        finding_type: "discrepancy", // even discrepancy type must NOT grant upgrade_hazard_bonus when deprioritized
      },
    ];

    const acceptedBundles = [];
    for (const tc of qtCases) {
      expect(isDeprioritizedWalletQtOrGenericCore(tc)).toBe(true);
      const cls = classifyRecordMission(tc, undefined, policy.strata, pp);
      expect(cls.missionTier).toBe("deprioritized");
      expect(cls.sublayer).toBe("node-gui-qt");
      expect(cls.stratum).toBe("core-node");

      const scored = scoreAcceptedFinding(tc.id, tc);
      // 1600 * 0.05 = 80 cp (no 1.2x hazard bonus); review = 300 * 0.05 = 15 cp
      expect(scored.finderCp).toBe(80);
      expect(scored.reviewCp).toBe(15);
      acceptedBundles.push(scored.bundle);
    }

    // Farming Qt findings alongside 1 Core Spec finding must NOT unlock BREADTH-2-STRATA (+3.00 pts)!
    const specFinding = scoreAcceptedFinding("FND-200099", {
      authors: [1],
      targets: ["SPC-fxmss"],
      finding_type: "math",
      title: "FXMSS leaf index bound",
      claim: "FXMSS tree height bounds leaf index counter.",
    }).bundle;
    const breadthDrafts = objectPoints(
      emptyRepo({ findings: [specFinding, ...acceptedBundles] }),
      ctx(),
      pp,
    ).filter((d) => d.event === BREADTH_BONUS_EVENT);
    expect(breadthDrafts).toEqual([]);
  });

  it("deprioritizes generic C++ wallet and unpinned upstream IMP-net-node bugs while ignoring shrincsnet/bitcoin-dev & shrincs.review boilerplate", () => {
    expect(
      hasShrincsUpgradeNexus({
        title: "CalculateCacheSizes overflows uint64_t in total_cache * 10 / 100",
        summary: "Checked prior art on https://shrincs.review/findings/FND-000100 and shrincsnet/shrincs.review.",
        claim: "In shrincsnet/bitcoin-dev at commit d8b78453361927175ce9c3c4465bd9294659f26a, CalculateCacheSizes wraps modulo 2^64.",
        targets: ["IMP-net-node"],
        pins: [],
      }),
    ).toBe(false);

    const genericCases = [
      {
        id: "FND-200101",
        title: "CWallet::AbandonTransaction aborts bitcoind (SIGABRT) on confirmed descendant",
        summary: "In bitcoin-dev (src/wallet/wallet.cpp:1342-1370), CWallet::AbandonTransaction asserts !wtx.isConfirmed() on mapTxSpends descendants.",
        claim: "In shrincsnet/bitcoin-dev at commit d8b78453361927175ce9c3c4465bd9294659f26a, CWallet::AbandonTransaction aborts via SIGABRT.",
        targets: ["IMP-net-node"],
        links: [{ type: "about", target: "IMP-net-node" }, { type: "cites", target: "PIN-R3-net-node" }],
        pins: [],
      },
      {
        id: "FND-200102",
        title: "CoinGrinder signed int64 multiplication overflow in weight-bound pruning",
        summary: "In src/wallet/coinselection.cpp:531, CoinGrinder overflows INT64_MAX when min_tail_weight * remaining_count wraps.",
        claim: "In shrincsnet/bitcoin-dev, wallet::CoinGrinder evaluates int64_t multiplication without overflow check.",
        targets: ["IMP-net-node"],
        pins: [{ pin: "PIN-R4-net-node", path: "src/wallet/coinselection.cpp", blob: BLOB }],
      },
      {
        id: "FND-200103",
        title: "CalculateCacheSizes overflows uint64_t in total_cache * 10 / 100, collapsing index caches to KiB",
        summary: "In bitcoin-dev (src/node/caches.cpp:47-83), MAX_DBCACHE_BYTES is UINT64_MAX and CalculateCacheSizes wraps modulo 2^64.",
        claim: "In shrincsnet/bitcoin-dev at commit d8b78453361927175ce9c3c4465bd9294659f26a (checked on shrincs.review), CalculateCacheSizes collapses tx_index cache.",
        targets: ["IMP-net-node"],
        // Even an adversarial decoy cites-link to PIN-R4-net-wallet must not defeat deprioritization!
        links: [{ type: "about", target: "IMP-net-node" }, { type: "cites", target: "PIN-R4-net-wallet" }],
        pins: [],
      },
      {
        id: "FND-200104",
        title: "btck_logging_set_options mutates non-atomic Logger flags under cs_main instead of m_cs",
        summary: "In src/kernel/bitcoinkernel.cpp:792-800, btck_logging_set_options races with BCLog::Logger::LogPrint.",
        claim: "In shrincsnet/bitcoin-dev, btck_logging_set_options acquires cs_main instead of Logger::m_cs.",
        targets: ["IMP-net-node"],
        pins: [],
      },
      {
        id: "FND-200105",
        title: "ReattemptPrivateBroadcast permanently drops txs on transient local mempool rejections",
        summary: "In src/net_processing.cpp:1744-1775, ReattemptPrivateBroadcast calls MarkResolved on transient rejections.",
        claim: "In shrincsnet/bitcoin-dev, PeerManagerImpl::ReattemptPrivateBroadcast drops transactions on transient mempoolminfee spikes.",
        targets: ["PIN-R4-net-node"],
        pins: [],
      },
    ];

    for (const tc of genericCases) {
      expect(isDeprioritizedWalletQtOrGenericCore(tc)).toBe(true);
      const cls = classifyRecordMission(tc, undefined, policy.strata, pp);
      expect(cls.missionTier).toBe("deprioritized");
      const scored = scoreAcceptedFinding(tc.id, tc);
      expect(scored.finderCp).toBe(80);
      expect(scored.reviewCp).toBe(15);
    }

    // Also verify node-reference-wallet without SHRINCS nexus (e.g. src/script/sign.cpp non-SHRINCS bug) does NOT get 1.2x hazard bonus
    const signNoNexus = {
      finding_type: "impl-bug" as const,
      title: "SignStep witness stack ordering nit on legacy multisig",
      summary: "Generic non-PQC signing edge case.",
      claim: "In src/script/sign.cpp, legacy P2SH multisig dummy element handling.",
      targets: ["COD-net-node-psbt"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/script/sign.cpp", blob: BLOB }],
    };
    const signCls = classifyRecordMission({ id: "FND-200199", ...signNoNexus }, undefined, policy.strata, pp);
    expect(signCls.sublayer).toBe("node-reference-wallet");
    expect(isUpgradeHazardFinding(signNoNexus, "medium", signCls, pp)).toBe(false);
  });

  it("preserves full 1.0x (-10.00 pts medium) refutation penalty asymmetry against bogus deprioritized spam", () => {
    const fSpam = findingData("FND-200250", {
      claimed_severity: "medium",
      title: "Bogus QDialog::exec() crash claim in bitcoin-qt",
      summary: "Hallucinated nullptr dereference in src/qt/psbtoperationsdialog.cpp.",
      claim: "In shrincsnet/bitcoin-dev, PSBTOperationsDialog crashes inside QDialog::exec().",
      targets: ["IMP-net-node"],
      pins: [],
    });
    const bRefuted = bundle(fSpam, [
      reviewRec("FND-200250", 2, "invalid", "medium"),
      reviewRec("FND-200250", 3, "invalid", "medium"),
      reviewRec("FND-200250", 4, "invalid", "medium"),
    ]);
    const outRefuted = findingPoints(bRefuted, deriveFinding(bRefuted, ctx()), pp, { ctx: ctx() });
    // Accepted would only pay +80 cp (+0.80 pts), whereas refutation costs full Math.max(1, 0.05) = 1.0x -> -1000 cp (-10.00 pts)!
    expect(outRefuted.find((d) => d.person === 1 && d.event === "finding-refuted")?.centipoints).toBe(-1000);
    // Refuters split 2 * 450 = 900 cp across 3 refuters -> 300 cp each; net sum = -100 <= 0!
    expect(outRefuted.filter((d) => d.event === "refutation-correct").map((d) => d.centipoints)).toEqual([300, 300, 300]);
    expect(outRefuted.reduce((s, d) => s + d.centipoints, 0)).toBeLessThanOrEqual(0);
  });

  it("preserves full core-consensus (1.50x) and core-node (1.35x) + 1.2x upgrade hazard bonus on genuine SHRINCS/P2MR/Tripwire/P-521 findings", () => {
    // 1. CheckSignetBlockSolution omitting SCRIPT_VERIFY_P2MR -> core-consensus (1.50x * 1.20x = 2880 cp)
    const signetP2mr = {
      title: "CheckSignetBlockSolution omits SCRIPT_VERIFY_P2MR when validating signet block challenges",
      summary: "Signet challenge verification executes VerifyScript without SCRIPT_VERIFY_P2MR.",
      claim: "In shrincsnet/bitcoin-dev, CheckSignetBlockSolution omits SCRIPT_VERIFY_P2MR, bypassing P2MR witness v2 rules in signet challenge scripts.",
      targets: ["IMP-net-node"],
      pins: [],
    };
    expect(hasShrincsUpgradeNexus(signetP2mr)).toBe(true);
    expect(isDeprioritizedWalletQtOrGenericCore(signetP2mr)).toBe(false);
    const clsSignet = classifyRecordMission({ id: "FND-200301", ...signetP2mr }, undefined, policy.strata, pp);
    expect(clsSignet.missionTier).toBe("core-consensus");
    expect(scoreAcceptedFinding("FND-200301", signetP2mr).finderCp).toBe(2880);

    // 2. TRUC_CHILD_MAX_VSIZE blocking stateless SHRINCS spends -> core-node (1.35x * 1.20x = 2592 cp on discrepancy)
    const trucShrincs = {
      finding_type: "discrepancy",
      title: "TRUC_CHILD_MAX_VSIZE (1000 vB) blocks single-input stateless SHRINCS v3 fee-bumping",
      summary: "A single stateless SHRINCS 0xc2 P2MR witness (~1600 vB) exceeds TRUC_CHILD_MAX_VSIZE.",
      claim: "In shrincsnet/bitcoin-dev, TRUC_CHILD_MAX_VSIZE rejects every v3 child spending a stateless SHRINCS P2MR leaf.",
      targets: ["COD-net-node-p2mr-output-policy"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/policy/policy.h", blob: BLOB }],
    };
    expect(isDeprioritizedWalletQtOrGenericCore(trucShrincs)).toBe(false);
    const clsTruc = classifyRecordMission({ id: "FND-200302", ...trucShrincs }, undefined, policy.strata, pp);
    expect(clsTruc.missionTier).toBe("core-node");
    expect(scoreAcceptedFinding("FND-200302", trucShrincs).finderCp).toBe(2592);

    // 3. P2MR 91 vB change output fee underestimation in src/wallet/spend.cpp -> core-node + node-reference-wallet + SHRINCS nexus (1.35x * 1.20x = 2592 cp)
    const p2mrWalletFee = {
      title: "CreateTransactionInternal underestimates P2MR 91 vB change output spend cost in coin selection",
      summary: "Wallet change fee estimation assumes P2TR keypath weight instead of P2MR 0xc2 SHRINCS witness weight.",
      claim: "In shrincsnet/bitcoin-dev src/wallet/spend.cpp, CreateTransactionInternal prices P2MR 91 vB change outputs below relay fee.",
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/wallet/spend.cpp", blob: BLOB }],
    };
    expect(isDeprioritizedWalletQtOrGenericCore(p2mrWalletFee)).toBe(false);
    const clsWallet = classifyRecordMission({ id: "FND-200303", ...p2mrWalletFee }, undefined, policy.strata, pp);
    expect(clsWallet.missionTier).toBe("core-node");
    expect(clsWallet.sublayer).toBe("node-reference-wallet");
    expect(scoreAcceptedFinding("FND-200303", p2mrWalletFee).finderCp).toBe(2592);

    // 4. MAX_PEER_TX_REQUEST_IN_FLIGHT=100 causing 39 MB SHRINCS retry storms -> core-node + node-resource-monitoring (1.35x * 1.20x = 2592 cp)
    const p2pShrincs = {
      title: "Count-only MAX_PEER_TX_REQUEST_IN_FLIGHT=100 causes 39 MB SHRINCS retry storms",
      summary: "100 in-flight 390 KB SHRINCS transactions exceed 60s GETDATA_TX_INTERVAL on constrained links.",
      claim: "In shrincsnet/bitcoin-dev src/net_processing.cpp, MAX_PEER_TX_REQUEST_IN_FLIGHT ignores SHRINCS witness byte size.",
      targets: ["IMP-net-node"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/net_processing.cpp", blob: BLOB }],
    };
    expect(isDeprioritizedWalletQtOrGenericCore(p2pShrincs)).toBe(false);
    const clsP2p = classifyRecordMission({ id: "FND-200304", ...p2pShrincs }, undefined, policy.strata, pp);
    expect(clsP2p.missionTier).toBe("core-node");
    expect(clsP2p.sublayer).toBe("node-resource-monitoring");
    expect(scoreAcceptedFinding("FND-200304", p2pShrincs).finderCp).toBe(2592);
  });

  it("never deprioritizes bdk-dev (IMP-net-wallet, COD-net-wallet-*) or rust-miniscript-dev (core-libraries 1.10x)", () => {
    // Generic bdk-dev bug on src/wallet/mod.rs without mentioning "shrincs" in claim still stays core-libraries (1.10x = 1760 cp)!
    const bdkGeneric = {
      title: "Wallet::try_finalize_psbt_with key-origin fallback skips script_pubkey match",
      summary: "In bdk-dev src/wallet/mod.rs, derive_from_psbt_input matches bip32_derivation without checking script_pubkey.",
      claim: "In shrincsnet/bdk-dev (src/wallet/mod.rs), Wallet::finalize_psbt clears input metadata on mismatched UTXO script.",
      targets: ["IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-wallet", path: "src/wallet/mod.rs", blob: BLOB }],
    };
    expect(isDeprioritizedWalletQtOrGenericCore(bdkGeneric)).toBe(false);
    const clsBdk = classifyRecordMission({ id: "FND-200401", ...bdkGeneric }, undefined, policy.strata, pp);
    expect(clsBdk.missionTier).toBe("core-libraries");
    expect(scoreAcceptedFinding("FND-200401", bdkGeneric).finderCp).toBe(1760);

    // bdk-dev COD-net-wallet-state (state/counter/psbt upgrade hazard: 1.10x * 1.20x = 2112 cp)
    const bdkState = {
      title: "Wallet::finalize_psbt leaks P2MR & 0xc2 trees and desynchronizes FXMSS state counter",
      summary: "State store advances counter before PSBT finalization check succeeds.",
      claim: "In PIN-R4-net-wallet, state counter increments irreversibly before finalize_psbt validates 0xc2 witness.",
      targets: ["COD-net-wallet-state"],
      pins: [{ pin: "PIN-R4-net-wallet", path: "crates/shrincs/src/state.rs", blob: BLOB }],
    };
    expect(isDeprioritizedWalletQtOrGenericCore(bdkState)).toBe(false);
    const clsBdkState = classifyRecordMission({ id: "FND-200402", ...bdkState }, undefined, policy.strata, pp);
    expect(clsBdkState.missionTier).toBe("core-libraries");
    expect(scoreAcceptedFinding("FND-200402", bdkState).finderCp).toBe(2112);

    // rust-miniscript-dev stays core-libraries (1.10x = 1760 cp)
    const miniscriptCase = {
      title: "Descriptor lifting drops timelock branch normalization",
      summary: "Semantic policy normalization erases older() sibling.",
      claim: "In rust-miniscript-dev, TapTree::lift simplifies policy expression prematurely.",
      targets: ["IMP-net-miniscript"],
      pins: [{ pin: "PIN-R4-net-miniscript", path: "src/descriptor/tr.rs", blob: BLOB }],
    };
    expect(isDeprioritizedWalletQtOrGenericCore(miniscriptCase)).toBe(false);
    expect(classifyRecordMission({ id: "FND-200403", ...miniscriptCase }, undefined, policy.strata, pp).missionTier).toBe("core-libraries");
    expect(scoreAcceptedFinding("FND-200403", miniscriptCase).finderCp).toBe(1760);
  });
});
