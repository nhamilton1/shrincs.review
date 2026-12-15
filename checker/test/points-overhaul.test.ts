import { describe, expect, it } from "vitest";
import {
  BREADTH_BONUS_EVENT,
  OBJECT_REJECTED_EVENT,
  OBJECT_REVIEW_MATCHED_EVENT,
  OBJECT_REVIEW_MISMATCHED_EVENT,
  SUBLAYERS_BY_STRATUM,
  classifyRecordMission,
  classifySublayer,
  deriveFinding,
  deriveNodeStatus,
  findingPoints,
  hasUnverifiedExecutionCaveat,
  objectPoints,
  pickArea,
  pickPromotions,
  pointsForOutcomes,
  rankAreas,
  validatePointsPolicy,
  validateRecord,
  type CommonFrontMatter,
  type GraveyardFrontMatter,
  type PointsPolicy,
  type RecordFile,
  type ReviewFrontMatter,
} from "../src/index.ts";
import { BLOB, bundle, common, conRec, ctx, emptyRepo, findingData, pinRec, policy, rec, reviewRec, spcRec } from "./fixtures.ts";

const pp = policy.points as unknown as PointsPolicy;

let rSeq = 0;
const objReview = (
  subject: string,
  reviewer: number,
  verdict: "valid" | "valid-narrower" | "invalid" | "not-reproducible" = "valid",
  created = "2026-12-05",
): RecordFile<ReviewFrontMatter> => {
  const base = reviewRec(subject, reviewer, verdict as never).data;
  const id = `REV-7${String(++rSeq).padStart(5, "0")}`;
  return rec(`reviews/${id}.md`, { ...base, id, subject, created, updated: created } as ReviewFrontMatter);
};

const grv = (id: string, extra: Record<string, unknown> = {}): RecordFile<GraveyardFrontMatter> =>
  rec(`graveyard/${id}.md`, {
    ...common(id, "graveyard", extra),
    kind: "null-result",
    subject: "SPC-fxmss",
    reason_code: "claim-survived",
    what_was_tried: "checked",
    where_it_broke: "held",
    ...extra,
  } as unknown as GraveyardFrontMatter);

describe("mission-aligned points overhaul & cash-prize hardening (points-9, strata-3, dispatch-11)", () => {
  it("validates points-9 policy and rejects malformed mission, fact-check, and anti-gaming fields", () => {
    expect(validatePointsPolicy(policy)).toEqual([]);
    const bad = validatePointsPolicy({
      ...policy,
      points: {
        ...policy.points,
        mission_multipliers: { "unknown-tier": 2 } as never,
        review_mismatched_object: 10,
        overclaim_haircut: 1.5,
        accept_review_pool_max_multiples: 0,
        misalignment_finding_origin_share: 1.5,
        low_finding_target_decay: [{ max_prior: 2, multiplier: 1.5 }],
        breadth_bonus: { ...policy.points.breadth_bonus, min_finding_severity: "extreme" as never },
      },
    });
    expect(bad.map((i) => i.rule)).toEqual([
      "points.mission-multipliers",
      "points.policy-shape",
      "points.policy-shape",
      "points.policy-shape",
      "points.policy-shape",
      "points.low-finding-decay",
      "points.breadth-bonus",
    ]);
  });

  it("classifies Core Node resource monitoring and Core reference wallet sublayers and Core Libraries vs Inventory-only tiers", () => {
    expect(SUBLAYERS_BY_STRATUM["core-node"].map((s) => s.id)).toEqual([
      "node-resource-monitoring",
      "node-reference-wallet",
      "node-mempool-policy",
      "node-tests-vectors",
      "node-gui-qt",
    ]);
    expect(classifySublayer("core-node", { pins: [{ pin: "PIN-R1-net-node", path: "src/net_processing.cpp", blob: BLOB }] })).toBe("node-resource-monitoring");
    expect(classifySublayer("core-node", { pins: [{ pin: "PIN-R1-net-node", path: "src/script/sigcache.cpp", blob: BLOB }] })).toBe("node-resource-monitoring");
    expect(classifySublayer("core-node", { pins: [{ pin: "PIN-R1-net-node", path: "src/wallet/spend.cpp", blob: BLOB }] })).toBe("node-reference-wallet");
    expect(classifySublayer("core-node", { pins: [{ pin: "PIN-R1-net-node", path: "src/qt/psbtoperationsdialog.cpp", blob: BLOB }] })).toBe("node-gui-qt");

    expect(classifyRecordMission({ targets: ["COD-net-wallet-state"] }, undefined, policy.strata, pp).missionTier).toBe("core-libraries");
    expect(classifyRecordMission({ targets: ["COD-net-miniscript-mr-tree"] }, undefined, policy.strata, pp).missionTier).toBe("core-libraries");
    expect(classifyRecordMission({ targets: ["PIN-R1-net-explorer"] }, undefined, policy.strata, pp).missionTier).toBe("inventory-only");
    expect(classifyRecordMission({ targets: ["COD-flockroot-signer"] }, undefined, policy.strata, pp).missionTier).toBe("auxiliary-apps");
  });

  it("scales accepted findings & matching reviews across mission tiers and awards +20% on medium+ Bitcoin upgrade blockers", () => {
    const mkAccepted = (extra: Record<string, unknown>) => {
      const f = findingData("FND-000100", { claimed_severity: "medium", finding_type: "impl-bug", ...extra });
      const b = bundle(f, [reviewRec("FND-000100", 2, "valid"), reviewRec("FND-000100", 3, "valid")]);
      return findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() });
    };

    // Core Spec (1.50x): 1600 * 1.5 = 2400; discrepancy upgrade hazard (+20%): 2400 * 1.2 = 2880
    const specPlain = mkAccepted({ targets: ["SPC-wots-c"], finding_type: "math" });
    expect(specPlain.find((e) => e.event === "finding-accepted")?.centipoints).toBe(2400);
    expect(specPlain.find((e) => e.event === "review-matched")?.centipoints).toBe(450);

    const specDiscrepancy = mkAccepted({ targets: ["SPC-wots-c"], finding_type: "discrepancy" });
    expect(specDiscrepancy.find((e) => e.event === "finding-accepted")?.centipoints).toBe(2880);

    // Core Node P2P/propagation (1.35x * 1.20 upgrade hazard = 1.62x -> 1600 * 1.62 = 2592)
    const coreP2p = mkAccepted({
      targets: ["COD-net-node-p2p-relay"],
      links: [],
      pins: [{ pin: "PIN-R1-net-node", path: "src/net_processing.cpp", blob: BLOB }],
    });
    expect(coreP2p.find((e) => e.event === "finding-accepted")?.centipoints).toBe(2592);
    expect(coreP2p.find((e) => e.event === "review-matched")?.centipoints).toBe(405);

    // Core Libraries (1.10x): impl-bug on non-state file -> 1600 * 1.1 = 1760; state-counter file (+20%) -> 2112
    const coreLibPlain = mkAccepted({ targets: ["COD-net-wallet-verify"], links: [] });
    expect(coreLibPlain.find((e) => e.event === "finding-accepted")?.centipoints).toBe(1760);
    const coreLibState = mkAccepted({ targets: ["COD-net-wallet-state"], links: [] });
    expect(coreLibState.find((e) => e.event === "finding-accepted")?.centipoints).toBe(2112);

    // External Ecosystem (0.75x): 1600 * 0.75 = 1200; Inventory-only (0.35x): 1600 * 0.35 = 560
    const aux = mkAccepted({ targets: ["COD-flockroot-verify"], links: [] });
    expect(aux.find((e) => e.event === "finding-accepted")?.centipoints).toBe(1200);
    const inv = mkAccepted({ targets: ["PIN-R1-net-explorer"], links: [] });
    expect(inv.find((e) => e.event === "finding-accepted")?.centipoints).toBe(560);
  });

  it("penalizes wrong finding reviews, boosts fact-checkers overturning false approvals (zero-sum bounded), and haircuts gross severity inflation", () => {
    // Contested refutation on Core Spec medium claim: 1 false "valid" rubber-stamp (reviewer 2), 3 refuters (3, 4, 5)
    // Designated invalid by auto-review (decides refuted) so we test contested refutation with a rubber-stamper present.
    const fRef = findingData("FND-000201", { claimed_severity: "medium", targets: ["SPC-fxmss"] });
    const bRef = bundle(fRef, [
      reviewRec("FND-000201", 2, "valid", "medium"),
      reviewRec("FND-000201", 3, "invalid", "medium"),
      reviewRec("FND-000201", 4, "invalid", "medium"),
    ]);
    const cRef = ctx({}, {
      designation: () => ({ object: "FND-000201", verdict: "invalid", severity: null, duplicate_of: null, effect: "decides", confirmed: true, at: "2026-12-06T00:00:00Z" }),
    });
    const outRef = findingPoints(bRef, deriveFinding(bRef, cRef), pp, { ctx: cRef });
    // Finder loses -1500 (-1000 * 1.5x Core mission scale in points-10); rubber-stamper 2 loses -500; total penalty = -2000.
    // Core 1.5x perRefuter = 675 (2 * 675 = 1350) + overturnBonus (375) = 1725 <= 2000 -> [863, 862] to refuters 3 & 4!
    expect(outRef.find((e) => e.person === 1 && e.event === "finding-refuted")?.centipoints).toBe(-1500);
    expect(outRef.find((e) => e.person === 2 && e.event === "review-mismatched")?.centipoints).toBe(-500);
    expect(outRef.filter((e) => e.event === "refutation-correct").map((e) => [e.person, e.centipoints])).toEqual([
      [3, 863],
      [4, 862],
    ]);
    expect(outRef.reduce((s, e) => s + e.centipoints, 0)).toBeLessThanOrEqual(0);

    // Accepted finding where finder overclaimed `high` on an `informational` nit, reviewer 2 calibrated to `informational` (`valid-narrower`), and reviewer 5 falsely voted `invalid`
    const fOver = findingData("FND-000202", { claimed_severity: "high", finding_type: "docs", targets: ["SPC-fxmss"] });
    const bOver = bundle(fOver, [
      reviewRec("FND-000202", 2, "valid-narrower", "informational"),
      reviewRec("FND-000202", 3, "valid", "informational"),
      reviewRec("FND-000202", 5, "invalid", "informational"),
    ]);
    const cAcc = ctx({}, {
      designation: () => ({ object: "FND-000202", verdict: "valid", severity: "informational", duplicate_of: null, effect: "decides", confirmed: true, at: "2026-12-06T00:00:00Z" }),
    });
    const outOver = findingPoints(bOver, deriveFinding(bOver, cAcc), pp, { ctx: cAcc });
    // Base informational on Core 1.5x = 75; with 0.70 overclaim haircut (points-10) = roundHalfEven(50 * 1.5 * 0.70) = roundHalfEven(52.5) = 52
    expect(outOver.find((e) => e.person === 1 && e.event === "finding-accepted")?.centipoints).toBe(52);
    // Calibrated reviewer 2 gets base review (roundHalfEven(75 * 1.5) = 112) + calibration bonus (roundHalfEven(75 * 1.5) = 112) = 224!
    expect(outOver.find((e) => e.person === 2 && e.event === "review-matched")?.centipoints).toBe(224);
    // Wrong refuter 5 gets review_mismatched_refute.informational = -40
    expect(outOver.find((e) => e.person === 5 && e.event === "review-mismatched")?.centipoints).toBe(-40);
  });

  it("decays repeated null results on the same target, enforces null_result_daily_cap, penalizes rejected claims, and boosts fact-checkers", () => {
    // 10 null results on the same Core target SPC-fxmss (1.5x) on one UTC day by author 1:
    // #1..3: 40 * 1.5 = 60 each (180)
    // #4..8: 25 * 1.5 = 38 each (190; cumulative 370)
    // #9..10: 10 * 1.5 = 15 each (30; cumulative 400 < 600 daily cap)
    const sameTarget = Array.from({ length: 10 }, (_, i) =>
      grv(`GRV-0001${String(i).padStart(2, "0")}`, { authors: [1], targets: ["SPC-fxmss"], created: "2026-12-10" }),
    );
    // Plus 6 frontier null results on distinct Core targets on the same day (6 * 60 = 360 -> hits 600 daily cap at 600!)
    const freshTargets = Array.from({ length: 6 }, (_, i) =>
      grv(`GRV-0002${String(i).padStart(2, "0")}`, { authors: [1], targets: [`SPC-fresh-${i}`], created: "2026-12-10" }),
    );
    // Plus 1 false null result by author 7 that fact-checkers 8 & 9 refute (while rubber-stamper 10 voted valid)!
    const badGrv = grv("GRV-000999", { authors: [7], targets: ["SPC-fxmss"], created: "2026-12-10" });
    const repo = emptyRepo({
      graveyard: [...sameTarget, ...freshTargets, badGrv],
      reviews: [
        objReview("GRV-000999", 8, "invalid"),
        objReview("GRV-000999", 9, "not-reproducible"),
        objReview("GRV-000999", 10, "valid"),
      ],
    });
    const drafts = objectPoints(repo, ctx(), pp);

    const a1Nulls = drafts.filter((d) => d.person === 1 && d.event === "null-result-accepted");
    expect(a1Nulls.slice(0, 3).map((d) => d.centipoints)).toEqual([60, 60, 60]);
    expect(a1Nulls.slice(3, 8).map((d) => d.centipoints)).toEqual([38, 38, 38, 38, 38]);
    expect(a1Nulls.slice(8, 10).map((d) => d.centipoints)).toEqual([15, 15]);
    expect(a1Nulls.reduce((s, d) => s + d.centipoints, 0)).toBe(600); // capped at null_result_daily_cap

    // Rejected GRV-000999: author 7 gets -300 * 1.5x = -450 object-rejected (points-10); rubber-stamper 10 gets -75 object-review-mismatched;
    // fact-checkers 8 & 9 each get 150 * 1.5 = 225 object-review-matched (450 <= 450 + 75)!
    expect(drafts.find((d) => d.person === 7 && d.event === OBJECT_REJECTED_EVENT)?.centipoints).toBe(-450);
    expect(drafts.find((d) => d.person === 10 && d.event === OBJECT_REVIEW_MISMATCHED_EVENT)?.centipoints).toBe(-75);
    expect(
      drafts
        .filter((d) => d.subject === "GRV-000999" && d.event === OBJECT_REVIEW_MATCHED_EVENT)
        .map((d) => [d.person, d.centipoints]),
    ).toEqual([
      [8, 225],
      [9, 225],
    ]);
  });

  it("awards cross-stratum breadth milestones only on substantive accepted outputs (verified Low+ findings & deliverables, excluding curated graph nodes and 0-share co-authors)", () => {
    const gNodes = [
      spcRec("s1", { authors: [1] }),
      rec("graph/code/COD-net-node-p2mr-a.md", common("COD-net-node-p2mr-a", "code-location", { authors: [1] }) as unknown as CommonFrontMatter),
      rec("graph/code/COD-net-node-p2p-a.md", common("COD-net-node-p2p-a", "code-location", { authors: [1] }) as unknown as CommonFrontMatter),
      rec("graph/code/COD-flockroot-a.md", common("COD-flockroot-a", "code-location", { authors: [1] }) as unknown as CommonFrontMatter),
    ];
    const gReviews = gNodes.flatMap((n) => [objReview(String(n.data.id), 8), objReview(String(n.data.id), 9)]);
    expect(objectPoints(emptyRepo({ nodes: gNodes, reviews: gReviews }), ctx(), pp).filter((d) => d.event === BREADTH_BONUS_EVENT)).toEqual([]);

    const delivs = [
      rec("crosstest/vectors/TVS-000801.md", common("TVS-000801", "test-vector-set", { authors: [1], targets: ["SPC-fxmss"] }) as unknown as CommonFrontMatter),
      rec("crosstest/vectors/TVS-000802.md", common("TVS-000802", "test-vector-set", { authors: [1], targets: ["COD-net-node-p2mr-a"] }) as unknown as CommonFrontMatter),
      rec("crosstest/vectors/TVS-000803.md", common("TVS-000803", "test-vector-set", { authors: [1], targets: ["COD-net-node-p2p-a"] }) as unknown as CommonFrontMatter),
      rec("crosstest/vectors/TVS-000804.md", common("TVS-000804", "test-vector-set", { authors: [1], targets: ["COD-flockroot-a"] }) as unknown as CommonFrontMatter),
    ];
    const reviews = delivs.flatMap((n, idx) => [objReview(String(n.data.id), 20 + idx * 2), objReview(String(n.data.id), 21 + idx * 2)]);
    const drafts = objectPoints(emptyRepo({ nodes: delivs, reviews }), ctx(), pp);
    const breadth = drafts.filter((d) => d.event === BREADTH_BONUS_EVENT);
    expect(breadth.map((d) => [d.subject, d.centipoints])).toEqual([
      ["BREADTH-2-STRATA", 300],
      ["BREADTH-3-STRATA", 600],
      ["BREADTH-4-STRATA", 900],
    ]);
  });

  it("weights replenishment area selection and active-window promotions toward Core strata", () => {
    const r = emptyRepo({
      pins: [
        pinRec("bip", { id: "PIN-R1-bip", key: "bip", baseline: "R1" }),
        pinRec("net-node", { id: "PIN-R1-net-node", key: "net-node", baseline: "R1" }),
        pinRec("impl-flockroot", { id: "PIN-R1-impl-flockroot", key: "impl-flockroot", baseline: "R1" }),
      ],
      nodes: [
        spcRec("proto", { pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-50" }] }),
        rec("graph/code/COD-net-node-p2p-a.md", common("COD-net-node-p2p-a", "code-location", {
          pins: [{ pin: "PIN-R1-net-node", path: "src/net_processing.cpp", blob: BLOB, lines: "1-50" }],
        }) as unknown as CommonFrontMatter),
        ...Array.from({ length: 10 }, (_, i) =>
          rec(`graph/code/COD-flockroot-f${i}.md`, common(`COD-flockroot-f${i}`, "code-location", {
            pins: [{ pin: "PIN-R1-impl-flockroot", path: `src/f${i}.rs`, blob: BLOB, lines: "1-50" }],
          }) as unknown as CommonFrontMatter),
        ),
      ],
    });
    const ranked = rankAreas(r, [], { policy });
    // With random = 0.60, cumulative weights (25 proto, 30 node, 20 aux -> total 75; 0.60 * 75 = 45 falls in core-node [25, 55))!
    const picked = pickArea(ranked, new Set(), 12, () => 0.6, { "core-protocol": 25, "core-consensus": 25, "core-node": 30, "auxiliary-apps": 20 });
    expect(picked?.id).toBe("COD-net-node-p2p-a");

    // Window promotion: despite 10 auxiliary areas vs 1 core-protocol & 1 core-node area, promoting 4 tasks picks Core tasks in proportion instead of 3 auxiliary tasks.
    const cands = [
      { id: "T-proto-1", priority: 50, since: "2026-12-01T00:00:00Z", area: "SPC-proto" },
      { id: "T-proto-2", priority: 50, since: "2026-12-01T00:01:00Z", area: "SPC-proto" },
      { id: "T-node-1", priority: 50, since: "2026-12-01T00:00:00Z", area: "COD-net-node-p2p-a" },
      { id: "T-node-2", priority: 50, since: "2026-12-01T00:01:00Z", area: "COD-net-node-p2p-a" },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `T-aux-${i}`,
        priority: 50,
        since: "2026-12-01T00:00:00Z",
        area: `COD-flockroot-f${i}`,
      })),
    ];
    const promoted = pickPromotions(cands, 5, new Map(), {
      stratumWeights: { "core-protocol": 25, "core-consensus": 25, "core-node": 30, "auxiliary-apps": 20 },
      strataPolicy: policy.strata,
    });
    expect(promoted.filter((id) => id.startsWith("T-proto-") || id.startsWith("T-node-")).length).toBe(4);
    expect(promoted.filter((id) => id.startsWith("T-aux-")).length).toBe(1);
  });

  it("caps supporting review pile-on pools at 3x base award while keeping 1-3 supporters at full rate (points-9)", () => {
    const f = findingData("FND-000300", { claimed_severity: "medium", finding_type: "math", targets: ["SPC-wots-c"] });
    // Core Spec medium baseReviewAward = roundHalfEven(300 * 1.5) = 450.
    // 3 supporters: each receives full 450 (sum = 1350 = 3 * 450).
    const b3 = bundle(f, [2, 3, 4].map((r) => reviewRec("FND-000300", r, "valid", "medium")));
    const out3 = findingPoints(b3, deriveFinding(b3, ctx()), pp, { ctx: ctx() });
    expect(out3.filter((e) => e.event === "review-matched").map((e) => e.centipoints)).toEqual([450, 450, 450]);

    // 6 pile-on supporters: pool capped at 3 * 450 = 1350 -> 225 each instead of minting 6 * 450 = 2700!
    const b6 = bundle(f, [2, 3, 4, 5, 6, 7].map((r) => reviewRec("FND-000300", r, "valid", "medium")));
    const out6 = findingPoints(b6, deriveFinding(b6, ctx()), pp, { ctx: ctx() });
    expect(out6.filter((e) => e.event === "review-matched").map((e) => e.centipoints)).toEqual([225, 225, 225, 225, 225, 225]);
  });

  it("decays repeated Low/Info micro-findings by the same author on the same target without decaying Medium+ findings, and excludes Info nits from breadth milestones (points-9)", () => {
    // 5 accepted Low findings by author 1 on the same pinned file (even without explicit SPC/COD targets) + 1 Medium finding on that same file:
    // Core Node Low base = roundHalfEven(300 * 1.35) = 405 -> [405, 405, 202, 202, 101]; Medium (1600 * 1.35 * 1.20 = 2592) stays 100%!
    const pin = [{ pin: "PIN-R1-net-node", path: "src/wallet/spend.cpp", blob: BLOB }];
    const mkLow = (n: number, sev: "low" | "medium" = "low") => {
      const id = `FND-00040${n}`;
      return bundle(
        findingData(id, {
          claimed_severity: sev,
          finding_type: "impl-bug",
          claim: "P2MR 91 vB change fee calculation in spend.cpp underestimates stateless SHRINCS witness fee.",
          targets: [],
          links: [],
          pins: pin,
          created: `2026-12-1${n}`,
        }),
        [reviewRec(id, 20 + n * 2, "valid", sev), reviewRec(id, 21 + n * 2, "valid", sev)],
      );
    };
    const bs = [mkLow(1), mkLow(2), mkLow(3), mkLow(4), mkLow(5), mkLow(6, "medium")];
    const outs = bs.map((b) => deriveFinding(b, ctx()));
    const draftsFwd = pointsForOutcomes(bs, outs, pp, { ctx: ctx() });
    const draftsRev = pointsForOutcomes([...bs].reverse(), [...outs].reverse(), pp, { ctx: ctx() });
    const finderCps = (ds: typeof draftsFwd) => ds.filter((d) => d.event === "finding-accepted").map((d) => [d.subject, d.centipoints]);
    expect(finderCps(draftsFwd)).toEqual([
      ["FND-000401", 405],
      ["FND-000402", 405],
      ["FND-000403", 202],
      ["FND-000404", 202],
      ["FND-000405", 101],
      ["FND-000406", 2592],
    ]);
    expect(finderCps(draftsRev)).toEqual(finderCps(draftsFwd));

    // Informational findings across 3 strata do NOT unlock BREADTH-* milestones, while Low findings do.
    const strataTargets = ["SPC-fxmss", "COD-net-node-p2mr-a", "COD-net-node-p2p-a"];
    const infoFindings = strataTargets.map((t, i) => {
      const id = `FND-00050${i}`;
      return bundle(findingData(id, { authors: [77], claimed_severity: "informational", targets: [t] }), [
        reviewRec(id, 30, "valid", "informational"),
        reviewRec(id, 31, "valid", "informational"),
      ]);
    });
    expect(objectPoints(emptyRepo({ findings: infoFindings }), ctx(), pp).filter((d) => d.event === BREADTH_BONUS_EVENT)).toEqual([]);

    const lowFindings = strataTargets.map((t, i) => {
      const id = `FND-00051${i}`;
      return bundle(findingData(id, { authors: [77], claimed_severity: "low", targets: [t] }), [
        reviewRec(id, 30, "valid", "low"),
        reviewRec(id, 31, "valid", "low"),
      ]);
    });
    expect(
      objectPoints(emptyRepo({ findings: lowFindings }), ctx(), pp)
        .filter((d) => d.event === BREADTH_BONUS_EVENT)
        .map((d) => d.subject),
    ).toEqual(["BREADTH-2-STRATA", "BREADTH-3-STRATA"]);
  });

  it("mission-scales & daily-caps unleased deliverables while preserving lease-locked deliverables, and enforces pair_cap_per_30d on object reviews (points-9)", () => {
    const mkTvs = (n: number, target: string) =>
      rec(`crosstest/vectors/TVS-00070${n}.md`, common(`TVS-00070${n}`, "test-vector-set", { authors: [1], targets: [target] }) as unknown as CommonFrontMatter);
    // Core Spec TVS: 800 * 1.5 = 1200 cp each. Three in one day = 3600 uncapped -> capped at deliverable_daily_cap (2400 cp = 24.00 pts)!
    // Auxiliary TVS by author 2: 800 * 0.75 = 600 cp. Lease-locked TVS-000705 by author 1: locked 1800 cp still pays in full!
    const nodes = [
      mkTvs(1, "SPC-fxmss"),
      mkTvs(2, "SPC-fxmss"),
      mkTvs(3, "SPC-fxmss"),
      rec("crosstest/vectors/TVS-000704.md", common("TVS-000704", "test-vector-set", { authors: [2], targets: ["COD-flockroot-a"] }) as unknown as CommonFrontMatter),
      mkTvs(5, "SPC-fxmss"),
    ];
    // Reviewer 8 reviews all 4 of author 1's vector sets -> pair_cap_per_30d (3) pays only the first 3 object reviews!
    const reviews = nodes.flatMap((n) => [objReview(String(n.data.id), 8, "valid", "2026-12-10"), objReview(String(n.data.id), 9, "valid", "2026-12-10")]);
    const drafts = objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp, {
      pointsLocked: (id) => (id === "TVS-000705" ? 1800 : null),
    });

    const a1Vectors = drafts.filter((d) => d.person === 1 && d.event === "vectors-accepted");
    expect(a1Vectors.map((d) => [d.subject, d.centipoints])).toEqual([
      ["TVS-000701", 1200],
      ["TVS-000702", 1200],
      ["TVS-000705", 1800],
    ]);
    expect(drafts.find((d) => d.person === 2 && d.event === "vectors-accepted")?.centipoints).toBe(600);

    // Reviewer 8 reviewed 4 objects by author 1 + 1 object by author 2 -> capped at 3 for author 1 + 1 for author 2 = 4 paid object reviews!
    const r8Matched = drafts.filter((d) => d.person === 8 && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(r8Matched.map((d) => d.subject)).toEqual(["TVS-000701", "TVS-000702", "TVS-000703", "TVS-000704"]);
  });

  it("enforces points-10 adversarial audit defenses: 1-tier overclaim haircut, sliding 30-day pair cap, 30-day duplicate spam, zero-sum object refutations, target-shuffle resistance, and canonical co_finder_shares", () => {
    // 1. 1-tier overclaim (medium claimed -> low verified) takes 0.85x haircut and pays calibration bonus to narrowing reviewer.
    const f1 = findingData("FND-000901", { claimed_severity: "medium", finding_type: "impl-bug", targets: ["SPC-fxmss"] });
    const b1 = bundle(f1, [reviewRec("FND-000901", 2, "valid-narrower", "low"), reviewRec("FND-000901", 3, "valid", "medium")]);
    const c1 = ctx({}, {
      designation: () => ({ object: "FND-000901", verdict: "valid", severity: "low", duplicate_of: null, effect: "decides", confirmed: true, at: "2026-12-06T00:00:00Z" }),
    });
    const out1 = findingPoints(b1, deriveFinding(b1, c1), pp, { ctx: c1 });
    // Core 1.5x Low = 450 * 0.85 = 382.5 -> roundHalfEven = 382
    expect(out1.find((e) => e.person === 1 && e.event === "finding-accepted")?.centipoints).toBe(382);
    // Reviewer 2 narrowed to low -> base review (roundHalfEven(125 * 1.5) = 188) + calib (roundHalfEven(75 * 1.5) = 112) = 300; reviewer 3 gets 188
    expect(out1.filter((e) => e.event === "review-matched").map((e) => [e.person, e.centipoints])).toEqual([
      [2, 300],
      [3, 188],
    ]);

    // 2. Generic core-libraries `sec` finding without state/counter/recovery target gets 1.10x (1760), NOT 1.32x hazard, and link-only spoofing does not trigger hazard.
    const fLib = findingData("FND-000902", {
      claimed_severity: "medium",
      finding_type: "sec",
      targets: ["COD-net-miniscript-sighash"],
      links: [{ type: "about", target: "CON-bitcoin-state-reuse" }],
    });
    const bLib = bundle(fLib, [reviewRec("FND-000902", 2, "valid"), reviewRec("FND-000902", 3, "valid")]);
    expect(findingPoints(bLib, deriveFinding(bLib, ctx()), pp, { ctx: ctx() }).find((e) => e.event === "finding-accepted")?.centipoints).toBe(1760);

    // 3. Sliding 30-day pair cap: 4th review within 30d blocked, 5th review 35 days later paid.
    const mkTimed = (idx: number, day: string) => {
      const id = `FND-00091${idx}`;
      const r2 = reviewRec(id, 2, "valid");
      r2.data.created = day;
      const r3 = reviewRec(id, 10 + idx, "valid");
      r3.data.created = day;
      return bundle(findingData(id, { created: day }), [r2, r3]);
    };
    const timedBundles = [
      mkTimed(1, "2026-11-01"),
      mkTimed(2, "2026-11-05"),
      mkTimed(3, "2026-11-10"),
      mkTimed(4, "2026-11-15"), // 4th within 30d -> blocked
      mkTimed(5, "2026-12-20"), // >30d after Nov 1..15 -> paid!
    ];
    const timedDrafts = pointsForOutcomes(timedBundles, timedBundles.map((b) => deriveFinding(b, ctx())), pp, { ctx: ctx() });
    expect(timedDrafts.filter((d) => d.person === 2 && d.event === "review-matched").map((d) => d.subject)).toEqual([
      "FND-000911",
      "FND-000912",
      "FND-000913",
      "FND-000915",
    ]);

    // 4. 30-day duplicate spam tracking across pointsForOutcomes: 1st & 2nd non-corroborating duplicates free, 3rd within 30d incurs -200, 4th >30d later free.
    const canon = bundle(findingData("FND-000920", { authors: [99], created: "2026-10-01" }), [
      reviewRec("FND-000920", 2, "valid"),
      reviewRec("FND-000920", 3, "valid"),
    ]);
    const mkDup = (idx: number, day: string) => {
      const id = `FND-00092${idx}`;
      const rA = reviewRec(id, 30 + idx, "duplicate-of");
      rA.data.duplicate_of = "FND-000920";
      const rB = reviewRec(id, 40 + idx, "duplicate-of");
      rB.data.duplicate_of = "FND-000920";
      return bundle(findingData(id, { authors: [55], created: day }), [rA, rB]);
    };
    const dupBundles = [canon, mkDup(1, "2026-11-01"), mkDup(2, "2026-11-05"), mkDup(3, "2026-11-12"), mkDup(4, "2026-12-25")];
    const dupDrafts = pointsForOutcomes(dupBundles, dupBundles.map((b) => deriveFinding(b, ctx())), pp, { ctx: ctx() });
    expect(dupDrafts.filter((d) => d.event === "finding-duplicate-spam").map((d) => [d.subject, d.centipoints])).toEqual([
      ["FND-000923", -200],
    ]);

    // 5. Zero-sum rejected object refutations: 6 pile-on refuters on a Core GRV- cannot mint more than |authorPenalty| (450 cp).
    const pileGrv = grv("GRV-000950", { authors: [7], targets: ["SPC-fxmss"], created: "2026-12-10" });
    const pileRevs = [21, 22, 23, 24, 25, 26].map((r) => objReview("GRV-000950", r, "invalid"));
    const pileDrafts = objectPoints(emptyRepo({ graveyard: [pileGrv], reviews: pileRevs }), ctx(), pp);
    const pileSum = pileDrafts.filter((d) => d.subject === "GRV-000950").reduce((s, d) => s + d.centipoints, 0);
    expect(pileSum).toBeLessThanOrEqual(0);
    expect(pileDrafts.filter((d) => d.subject === "GRV-000950" && d.event === OBJECT_REVIEW_MATCHED_EVENT).every((d) => d.centipoints === 75)).toBe(true);

    // 6. Multi-anchor target-order shuffling cannot bypass null-result saturation decay.
    const shuffledNulls = Array.from({ length: 4 }, (_, i) =>
      grv(`GRV-00096${i}`, { authors: [1], targets: [`SPC-decoy-${i}`, "SPC-saturated"], created: "2026-12-11" }),
    );
    const shufDrafts = objectPoints(emptyRepo({ graveyard: shuffledNulls }), ctx(), pp);
    expect(shufDrafts.filter((d) => d.event === "null-result-accepted").map((d) => d.centipoints)).toEqual([60, 60, 60, 38]);

    // 7. Non-canonical co_finder_shares keys rejected by schema, and zero-share co-authors excluded from breadth.
    const nonCanon = rec("findings/FND-000970/finding.md", findingData("FND-000970", {
      authors: [1, 2],
      co_finder_shares: { "01": 0.5, "2": 0.5 },
    }));
    expect(validateRecord("finding", nonCanon).map((i) => i.rule)).toContain("finding.shares-author");
  });

  it("gates high/critical finding designations and unverified/low-confidence TVS/ADP deliverables on maintainer confirmation, and counts same-day post-designation peer overturns", () => {
    // High finding designation stored even with `effect: "decides"` and `confirmed: false` stays provisional (`in-review`) until confirmed!
    const fHigh = findingData("FND-000980", { claimed_severity: "high", targets: ["SPC-fxmss"] });
    const bHigh = bundle(fHigh, [reviewRec("FND-000980", 2, "valid", "high"), reviewRec("FND-000980", 3, "valid", "high")]);
    const unconfirmedHighCtx = ctx({}, {
      requireFinalAutoReview: true,
      designation: () => ({ object: "FND-000980", verdict: "valid", severity: "high", duplicate_of: null, effect: "decides", confirmed: false, at: "2026-12-15T01:00:00Z" }),
    });
    const outUnconfirmed = deriveFinding(bHigh, unconfirmedHighCtx);
    expect(outUnconfirmed.state).toBe("in-review");
    expect(outUnconfirmed.designation?.effect).toBe("provisional");
    expect(findingPoints(bHigh, outUnconfirmed, pp, { ctx: unconfirmedHighCtx })).toEqual([]);

    const confirmedHighCtx = ctx({}, {
      requireFinalAutoReview: true,
      designation: () => ({ object: "FND-000980", verdict: "valid", severity: "high", duplicate_of: null, effect: "decides", confirmed: true, at: "2026-12-15T01:00:00Z" }),
    });
    expect(deriveFinding(bHigh, confirmedHighCtx).state).toBe("accepted");

    // Unverified execution caveat or confidence < 0.75 on TVS-* holds draft until confirmed by maintainer or 2 peer reviews.
    expect(hasUnverifiedExecutionCaveat("The harness output could not be verified independently without running the harness.")).toBe(true);
    const tvs = rec("crosstest/vectors/TVS-000981.md", common("TVS-000981", "test-vector-set", { authors: [1], targets: ["SPC-fxmss"] }) as unknown as CommonFrontMatter);
    const unverifiedTvsCtx = ctx({}, {
      designation: () => ({
        object: "TVS-000981",
        verdict: "valid",
        severity: null,
        duplicate_of: null,
        effect: "decides",
        confirmed: false,
        at: "2026-12-15T01:00:00Z",
        confidence: 0.85,
        unverified_execution: true,
      }),
    });
    expect(deriveNodeStatus(tvs, [], unverifiedTvsCtx)).toBe("draft");
    expect(deriveNodeStatus(tvs, [objReview("TVS-000981", 8, "valid"), objReview("TVS-000981", 9, "valid")], unverifiedTvsCtx)).toBe("accepted");

    // Same-UTC-day post-designation refutations overturn a bad valid designation via reviewRecordedAt timestamps.
    const fSameDay = findingData("FND-000982", { claimed_severity: "low", targets: ["SPC-fxmss"] });
    const preRev1 = reviewRec("FND-000982", 2, "valid", "low");
    preRev1.data.created = "2026-12-15";
    const preRev2 = reviewRec("FND-000982", 3, "valid", "low");
    preRev2.data.created = "2026-12-15";
    const postRef1 = reviewRec("FND-000982", 4, "invalid", "low");
    postRef1.data.id = "REV-900001";
    postRef1.data.created = "2026-12-15";
    const postRef2 = reviewRec("FND-000982", 5, "invalid", "low");
    postRef2.data.id = "REV-900002";
    postRef2.data.created = "2026-12-15";
    const postRef3 = reviewRec("FND-000982", 6, "invalid", "low");
    postRef3.data.id = "REV-900003";
    postRef3.data.created = "2026-12-15";
    const bSameDay = bundle(fSameDay, [preRev1, preRev2, postRef1, postRef2, postRef3]);
    const sameDayCtx = ctx(
      { 4: { tier: "T2", badge: false }, 5: { tier: "T2", badge: false }, 6: { tier: "T2", badge: false } },
      {
        requireFinalAutoReview: true,
        designation: () => ({ object: "FND-000982", verdict: "valid", severity: "low", duplicate_of: null, effect: "decides", confirmed: false, at: "2026-12-15T01:00:00Z" }),
        reviewRecordedAt: (revId) => (revId.startsWith("REV-90000") ? "2026-12-15T03:00:00Z" : "2026-12-15T00:30:00Z"),
      },
    );
    const sameDayOut = deriveFinding(bSameDay, sameDayCtx);
    expect(sameDayOut.state).toBe("refuted");
    expect(sameDayOut.designation?.overturned).toBe(true);
  });

  it("uses a trailing 30-day pair-cap window so future-dated paidTimestamps do not retroactively cap earlier reviews (#38126)", () => {
    // 1. findingPoints: 3 future-dated payouts (Dec 20, 21, 22) in paidTimestamps must NOT cap an earlier Dec 10 review.
    const fEarly = findingData("FND-000990", { authors: [1], created: "2026-12-10" });
    const rEarly = reviewRec("FND-000990", 2, "valid");
    rEarly.data.created = "2026-12-10";
    const rOther = reviewRec("FND-000990", 3, "valid");
    rOther.data.created = "2026-12-10";
    const bEarly = bundle(fEarly, [rEarly, rOther]);
    const futureTs = [Date.parse("2026-12-20"), Date.parse("2026-12-21"), Date.parse("2026-12-22")];
    const findingOut = findingPoints(
      bEarly,
      deriveFinding(bEarly, ctx()),
      pp,
      {
        ctx: ctx(),
        paidTimestamps: new Map([["2|1", [...futureTs]]]),
      },
      new Map([["2|1", 3]]),
    );
    expect(findingOut.filter((d) => d.person === 2 && d.event === "review-matched").map((d) => d.subject)).toEqual(["FND-000990"]);

    // Trailing 30-day payouts (Dec 1, 2, 3) DO still cap the Dec 10 review.
    const pastTs = [Date.parse("2026-12-01"), Date.parse("2026-12-02"), Date.parse("2026-12-03")];
    const findingCapped = findingPoints(
      bEarly,
      deriveFinding(bEarly, ctx()),
      pp,
      {
        ctx: ctx(),
        paidTimestamps: new Map([["2|1", [...pastTs]]]),
      },
      new Map([["2|1", 3]]),
    );
    expect(findingCapped.filter((d) => d.person === 2 && d.event === "review-matched")).toEqual([]);

    // 2. objectPoints: 3 future-dated payouts in paidTimestamps must NOT cap an earlier Dec 10 object review.
    const tvs = rec(
      "crosstest/vectors/TVS-000991.md",
      common("TVS-000991", "test-vector-set", { authors: [1], created: "2026-12-10", targets: ["SPC-fxmss"] }) as unknown as CommonFrontMatter,
    );
    const revs = [objReview("TVS-000991", 8, "valid", "2026-12-10"), objReview("TVS-000991", 9, "valid", "2026-12-10")];
    const objOut = objectPoints(emptyRepo({ nodes: [tvs], reviews: revs }), ctx(), pp, {
      paidInCall: new Map([["8|1", 3]]),
      paidTimestamps: new Map([["8|1", [...futureTs]]]),
    });
    expect(objOut.filter((d) => d.person === 8 && d.event === OBJECT_REVIEW_MATCHED_EVENT).map((d) => d.subject)).toEqual(["TVS-000991"]);

    // Trailing 30-day payouts DO still cap the Dec 10 object review.
    const objCapped = objectPoints(emptyRepo({ nodes: [tvs], reviews: revs }), ctx(), pp, {
      paidInCall: new Map([["8|1", 3]]),
      paidTimestamps: new Map([["8|1", [...pastTs]]]),
    });
    expect(objCapped.filter((d) => d.person === 8 && d.event === OBJECT_REVIEW_MATCHED_EVENT)).toEqual([]);
  });
});
