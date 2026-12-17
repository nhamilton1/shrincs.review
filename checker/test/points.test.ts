import { describe, expect, it } from "vitest";
import { deriveFinding } from "../src/derive.ts";
import {
  answerPoints, deliverablePoints, findingPoints, graphPoints, pointsForOutcomes, reconcileLedger, roundHalfEven, splitHalfEven, type PointsPolicy,
} from "../src/points.ts";
import { rec, bundle, ctx, findingData, policy, reviewRec } from "./fixtures.ts";

const real = policy.points as unknown as PointsPolicy;
// The classic §9.1–9.2 mechanism tests below were sized for the flat points-1/points-7 reference numbers
// (1000 medium, -600 refuted, 200 review, 10-pt graph daily cap, 3 paid reviews per pair); they keep checking
// splits, caps and zero-sum pools with those numbers. The live points-8 rules are pinned below and in points-overhaul.test.ts.
const pp: PointsPolicy = {
  ...real,
  finding_accepted: { informational: 100, low: 300, medium: 1000, high: 3000, critical: 6000 },
  finding_refuted: { informational: -200, low: -300, medium: -600, high: -1500, critical: -3000 },
  review_matched_accept: { informational: 100, low: 100, medium: 200, high: 400, critical: 400 },
  base_refute_rate: { informational: 100, low: 150, medium: 200, high: 500, critical: 1000 },
  review_mismatched_accept: undefined,
  review_mismatched_refute: undefined,
  fact_check_overturn_bonus: undefined,
  overclaim_haircut: undefined,
  review_calibration_bonus: undefined,
  mission_multipliers: undefined,
  upgrade_hazard_bonus: undefined,
  failed_refutation_accepted: 200,
  null_result_accepted: 100,
  deliverable_range: [300, 4000],
  explainer_module: 800,
  graph_node: 50,
  graph_link: 20,
  graph_daily_cap: 1000,
  pair_cap_per_30d: 3,
};
const F = "FND-000001";
const sum = (xs: { centipoints: number }[]) => xs.reduce((a, b) => a + b.centipoints, 0);
const of = (xs: { person: number; event: string; centipoints: number }[]) => xs.map((x) => [x.person, x.event, x.centipoints]);

describe("rounding and splits (§9.1)", () => {
  it("rounds half to even", () => {
    expect([0.5, 1.5, 2.5, -0.5, 2.4, 2.6].map(roundHalfEven)).toEqual([0, 2, 2, 0, 2, 3]);
  });
  it("splits conserve the total exactly", () => {
    expect(splitHalfEven(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(sum(splitHalfEven(-1500, [1, 1, 1, 1, 1, 1, 1]).map((c) => ({ centipoints: c })))).toBe(-1500);
    expect(splitHalfEven(1000, [0.7, 0.3])).toEqual([700, 300]);
    expect(splitHalfEven(5, [1, 1])).toEqual([3, 2]);
  });
  it("keeps zero-weight shares at zero and non-negative splits non-negative", () => {
    expect(splitHalfEven(800, [1 / 3, 1 / 3, 1 / 3, 0])).toEqual([266, 267, 267, 0]);
    expect(splitHalfEven(15, [0.5, 0.5, 0])).toEqual([7, 8, 0]);
    expect(splitHalfEven(-1, [0.5, 0.5, 0])).toEqual([-1, 0, 0]);
    expect(splitHalfEven(3, [7, 7, 6, 6, 4])).toEqual([1, 1, 0, 1, 0]);
    expect(splitHalfEven(100, [1, 1, 1, 3])).toEqual([17, 17, 17, 49]);
  });
});

describe("finding points (§9.2)", () => {
  it("accepted: finder gets verified-severity points, matching reviewers get review points", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const o = deriveFinding(b, ctx());
    expect(of(findingPoints(b, o, pp, { ctx: ctx() }))).toEqual([
      [1, "finding-accepted", 1000],
      [2, "review-matched", 200],
      [3, "review-matched", 200],
      [4, "review-matched", 200],
    ]);
  });
  it("co-finder shares split the award (REQ-907)", () => {
    const f = findingData(F, { authors: [1, 5], co_finder_shares: { "1": 0.75, "5": 0.25 } });
    const b = bundle(f, [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const e = findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() }).filter((x) => x.event === "finding-accepted");
    expect(of(e)).toEqual([[1, "finding-accepted", 750], [5, "finding-accepted", 250]]);
  });
  it("zero-share co-finder gets no finding-accepted entry", () => {
    const pp800 = { ...pp, finding_accepted: { ...pp.finding_accepted, medium: 800 } };
    const f = findingData(F, { authors: [101, 102, 103, 104], co_finder_shares: { "101": 0.3333333333, "102": 0.3333333333, "103": 0.3333333334 } });
    const b = bundle(f, [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const e = findingPoints(b, deriveFinding(b, ctx()), pp800, { ctx: ctx() }).filter((x) => x.event === "finding-accepted");
    expect(e.map((x) => x.person)).toEqual([101, 102, 103]);
    expect(e.every((x) => x.centipoints > 0)).toBe(true);
    expect(sum(e)).toBe(800);
  });
  it("refuted: zero-sum pool never exceeds the finder penalty", () => {
    for (const sev of ["low", "medium", "high", "critical"] as const) {
      const f = findingData(F, { claimed_severity: sev });
      const b = bundle(f, [reviewRec(F, 2, "invalid"), reviewRec(F, 3, "invalid"), reviewRec(F, 4, "invalid")]);
      const e = findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() });
      expect(e.find((x) => x.event === "finding-refuted")?.centipoints).toBe(pp.finding_refuted[sev]);
      expect(sum(e)).toBeLessThanOrEqual(0);
    }
  });
  it("pair cap (3 per 30 days) and linked people stop review payouts (REQ-909)", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const o = deriveFinding(b, ctx());
    const capped = findingPoints(b, o, pp, { ctx: ctx(), history: { pairPaid: (r) => (r === 2 ? 3 : 0), linked: (r) => r === 3 } });
    expect(of(capped).map((x) => x[0])).toEqual([1, 4]);
  });
  it("duplicates: matching duplicate-of reviews get 1 pt; spam penalty from the 3rd non-corroborating duplicate", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "duplicate-of"), reviewRec(F, 3, "duplicate-of")]);
    const o = deriveFinding(b, ctx());
    expect(of(findingPoints(b, o, pp, { ctx: ctx(), history: { duplicates30d: () => 1 } }))).toEqual([[2, "review-matched", 100], [3, "review-matched", 100]]);
    const spam = findingPoints(b, o, pp, { ctx: ctx(), history: { duplicates30d: () => 2 } });
    expect(spam.at(-1)).toMatchObject({ person: 1, event: "finding-duplicate-spam", centipoints: -200 });
    const corroborating = findingPoints(b, o, pp, { ctx: ctx(), history: { duplicates30d: () => 2 }, canonicalReceivedAt: "2026-12-01T10:00:00Z" });
    expect(corroborating.some((x) => x.event === "finding-duplicate-spam")).toBe(false);
  });
  it("withdrawal after a refuting review costs the full penalty and pays refuters", () => {
    const w = rec(`findings/${F}/withdrawal.md`, { id: F, reason_code: "x", authors: [1], created: "2026-12-05" });
    const b = { ...bundle(findingData(F), [reviewRec(F, 2, "invalid", "medium", { created: "2026-12-02" })]), withdrawal: w };
    const e = findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() });
    // With quorum.medium = 2 (quorum-4), a single refuter gets the medium refutation share (400 centipoints).
    expect(of(e)).toEqual([[1, "finding-refuted", -600], [2, "refutation-correct", 400]]);
  });
  it("pointsForOutcomes shares one pair counter", () => {
    const mk = (id: string) => bundle(findingData(id), [reviewRec(id, 2, "valid"), reviewRec(id, 3, "valid"), reviewRec(id, 4, "valid")]);
    const bs = ["FND-000001", "FND-000002", "FND-000003", "FND-000004"].map(mk);
    const e = pointsForOutcomes(bs, bs.map((b) => deriveFinding(b, ctx())), pp, { ctx: ctx() });
    expect(e.filter((x) => x.person === 2 && x.event === "review-matched")).toHaveLength(3);
  });
  it("trivial closure is non-punitive (0 finder penalty) and pays flat pair-capped review_matched_trivial (50 cp)", () => {
    expect(real.review_matched_trivial).toBe(50);
    const f = findingData(F, { claimed_severity: "informational" });
    const b = bundle(f, [reviewRec(F, 2, "trivial", "informational"), reviewRec(F, 3, "trivial", "informational")]);
    const o = deriveFinding(b, ctx());
    expect(o).toMatchObject({ state: "refuted", refutation_kind: "trivial" });
    const drafts = findingPoints(b, o, real, { ctx: ctx() });
    // 0 finder penalty; each trivial reviewer gets 50 cp review-matched.
    expect(drafts.some((d) => d.event === "finding-refuted")).toBe(false);
    expect(drafts.some((d) => d.person === 1)).toBe(false);
    expect(of(drafts)).toEqual([
      [2, "review-matched", 50],
      [3, "review-matched", 50],
    ]);

    // The same closure is free for a low claim, but an overclaim at medium or above is penalised as a refutation.
    for (const [sev, free] of [["low", true], ["medium", false], ["high", false], ["critical", false]] as const) {
      const bs = bundle(findingData(F, { claimed_severity: sev }), [reviewRec(F, 2, "trivial", "informational"), reviewRec(F, 3, "trivial", "informational")]);
      const ds = findingPoints(bs, { ...deriveFinding(bs, ctx()), state: "refuted", refutation_kind: "trivial" }, real, { ctx: ctx() });
      expect(ds.some((d) => d.event === "finding-refuted" && d.person === 1), sev).toBe(!free);
    }

    // Pair cap stops the 4th paid review for reviewer 2.
    const capped = findingPoints(b, o, real, { ctx: ctx(), history: { pairPaid: (r) => (r === 2 ? 3 : 0) } });
    expect(of(capped)).toEqual([[3, "review-matched", 50]]);

    // Auto-review trivial designation over a supporting review also stays non-punitive for finder and supporter.
    const bMixed = bundle(findingData(F, { claimed_severity: "informational" }), [
      reviewRec(F, 2, "valid", "informational"),
      reviewRec(F, 3, "trivial", "informational"),
    ]);
    const oDes = deriveFinding(bMixed, ctx({}, {
      designation: () => ({
        object: F, verdict: "trivial", severity: null, duplicate_of: null,
        effect: "decides", confirmed: false, at: "2026-12-16T00:00:00Z",
      }),
    }));
    expect(oDes).toMatchObject({ state: "refuted", refutation_kind: "trivial" });
    expect(of(findingPoints(bMixed, oDes, real, { ctx: ctx() }))).toEqual([[3, "review-matched", 50]]);

    // Falsely voting trivial on an accepted finding incurs review_mismatched_refute.
    const bAcc = bundle(findingData(F, { claimed_severity: "medium" }), [
      reviewRec(F, 2, "valid", "medium"),
      reviewRec(F, 3, "valid", "medium"),
      reviewRec(F, 4, "valid", "medium"),
      reviewRec(F, 5, "trivial", "informational"),
    ]);
    const oAcc = deriveFinding(bAcc, ctx({}, { escalationClosed: () => true }));
    expect(oAcc.state).toBe("accepted");
    const accDrafts = findingPoints(bAcc, oAcc, real, { ctx: ctx() });
    expect(accDrafts.find((d) => d.person === 5 && d.event === "review-mismatched")?.centipoints).toBe(real.review_mismatched_refute?.medium);
  });
});

describe("mission-aligned & adversarial-audit hardened policy (points-10, graded report credits in points-11)", () => {
  it("the repository policy is points-11: mission-tier multipliers, symmetric Core refutation downside, 1-tier/2-tier overclaim haircuts, deliverable caps, and sliding 30-day pair cap", () => {
    expect(real).toMatchObject({
      version: "points-11",
      overclaim_one_tier_haircut: 0.85,
      overclaim_haircut: 0.7,
      scale_refutation_penalty_by_mission: true,
      guardrail_release: 0,
      graph_daily_cap: 2500,
      null_result_daily_cap: 600,
      failed_refutation_daily_cap: 1000,
      deliverable_daily_cap: 2400,
      accept_review_pool_max_multiples: 3,
      pair_cap_per_30d: 3,
      graph_node: 60,
      graph_link: 25,
      review_matched_object: 25,
      review_matched_deliverable: 75,
      review_matched_object_refute: 150,
      review_matched_deliverable_refute: 300,
      review_mismatched_object: -75,
      vectors_by_outcome: 800,
      adapter_by_outcome: 2500,
      misalignment_origin_bonus: 0,
      misalignment_finding_origin_share: 0.15,
      mission_multipliers: {
        "core-protocol": 1.5,
        "core-consensus": 1.5,
        "core-node": 1.35,
        "core-libraries": 1.1,
        "auxiliary-apps": 0.75,
        "inventory-only": 0.35,
      },
      bug_report_accepted: { info: 25, low: 50, medium: 100, high: 200, critical: 300, blocker: 500, major: 300, feature: 200, minor: 150, cosmetic: 50 },
      security_report_accepted: { info: 25, low: 100, medium: 200, high: 300, critical: 500 },
      bug_report_cap_7d: 1000,
    });
    const [lo, hi] = real.deliverable_range;
    for (const v of [real.vectors_by_outcome!, real.adapter_by_outcome!]) expect(v >= lo && v <= hi).toBe(true);
    expect(real.finding_accepted).toEqual({ informational: 50, low: 300, medium: 1600, high: 5000, critical: 10000 });
    // 100 nodes of 85 cp in one day (8500 uncapped) pay 2500.
    const items = Array.from({ length: 100 }, (_, i) => ({ subject: `CON-n${i}`, authors: [1], links: 1, day: "2026-12-10" }));
    expect(sum(graphPoints(items, real))).toBe(2500);
    // The 30-day pair cap stops the 4th paid review of the same author.
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const paid = (prior: number) => of(findingPoints(b, deriveFinding(b, ctx()), real, { ctx: ctx(), history: { pairPaid: (r) => (r === 2 ? prior : 0) } })).map((x) => x[0]);
    expect(paid(2)).toEqual([1, 2, 3, 4]);
    expect(paid(3)).toEqual([1, 3, 4]);
  });
});

describe("deliverables, graph and answers", () => {
  it("deliverables use fixed amounts or the locked amount within range", () => {
    expect(of(deliverablePoints({ kind: "failed-refutation", subject: "GRV-000001", authors: [1] }, pp))).toEqual([[1, "failed-refutation-accepted", 200]]);
    expect(deliverablePoints({ kind: "proof", subject: "PRF-000001", authors: [1], points_locked: 99999 }, pp)[0]?.centipoints).toBe(4000);
    expect(deliverablePoints({ kind: "explainer", subject: "EXP-01-a", authors: [1, 2] }, pp).map((x) => x.centipoints)).toEqual([400, 400]);
  });
  it("graph points cap at 10 pts per person per UTC day", () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ subject: `CON-n${i}`, authors: [1], links: 1, day: "2026-12-10" }));
    expect(sum(graphPoints(items, pp))).toBe(1000);
    expect(sum(graphPoints(items.slice(0, 1), pp, { graphPointsToday: () => 990 }))).toBe(10);
  });
  it("answer points cap at 4 pts per day", () => {
    expect(answerPoints(1, true, "QST-000001", "2026-12-10", pp)[0]?.centipoints).toBe(400);
    expect(answerPoints(1, false, "QST-000001", "2026-12-10", pp, { answerPointsToday: () => 300 })[0]?.centipoints).toBe(100);
  });
});

describe("reconcileLedger (REQ-903, REQ-5104)", () => {
  it("takes back changed entries and appends new ones; unchanged entries produce nothing", () => {
    const posted = [{ person: 1, centipoints: 1000, event: "finding-accepted", subject: F, policy_version: "points-1" }];
    expect(reconcileLedger(posted, posted, "points-1")).toEqual([]);
    const r = reconcileLedger(posted, [{ ...posted[0]!, centipoints: 300 }], "points-2");
    // Only the amount changed: the outcome stands, so the take-back is a reconcile-adjust, not a reversal.
    expect(of(r)).toEqual([[1, "reconcile-adjust", -1000], [1, "finding-accepted", 300]]);
    expect(r[0]!.note).toBe("reversal-of:finding-accepted");
    expect(reconcileLedger([...posted, ...r], [{ ...posted[0]!, centipoints: 300 }], "points-2")).toEqual([]);
  });
  it("is a reversal only when the outcome no longer stands (ADR 4004 amendment, 2026-12-12)", () => {
    const posted = [{ person: 1, centipoints: 70, event: "graph-accepted", subject: "CON-a", policy_version: "points-1" }];
    // The node is no longer accepted: nothing is desired and nothing stands.
    expect(of(reconcileLedger(posted, [], "points-2"))).toEqual([[1, "reversal", -70]]);
    expect(of(reconcileLedger(posted, [], "points-2", { stands: () => false }))).toEqual([[1, "reversal", -70]]);
    // Still accepted, but a cap now pays it 0 (acceptance order moved under the daily cap): an adjustment.
    expect(of(reconcileLedger(posted, [], "points-2", { stands: (d) => d.subject === "CON-a" }))).toEqual([[1, "reconcile-adjust", -70]]);
    // The cap rose and the node is paid in full: an adjustment whatever `stands` says.
    expect(of(reconcileLedger(posted, [{ ...posted[0]!, centipoints: 150 }], "points-2", { stands: () => false }))).toEqual([[1, "reconcile-adjust", -70], [1, "graph-accepted", 150]]);
  });
  it("counts posted reconcile-adjust rows like reversals, so settlement stays idempotent", () => {
    const posted = [
      { person: 1, centipoints: 70, event: "graph-accepted", subject: "CON-a", policy_version: "points-1" },
      { person: 1, centipoints: -70, event: "reconcile-adjust", subject: "CON-a", policy_version: "points-2", note: "reversal-of:graph-accepted" },
      { person: 1, centipoints: 150, event: "graph-accepted", subject: "CON-a", policy_version: "points-2" },
    ];
    expect(reconcileLedger(posted, [{ ...posted[2]! }], "points-2")).toEqual([]);
    expect(of(reconcileLedger(posted, [], "points-2"))).toEqual([[1, "reversal", -150]]);
  });
});
