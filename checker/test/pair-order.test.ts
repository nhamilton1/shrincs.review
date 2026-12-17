// Pair-cap ordering regression (#54834, slug pair-order): the rolling 30-day `(reviewer, author)` cap is applied
// chronologically across finding and object review payouts with deterministic ties, so input order cannot bypass it.
import { describe, expect, it } from "vitest";
import {
  OBJECT_REVIEW_MATCHED_EVENT,
  deriveFinding,
  objectPoints,
  pointsForOutcomes,
  type CommonFrontMatter,
  type FindingBundle,
  type PointsPolicy,
  type RecordFile,
  type ReviewFrontMatter,
} from "../src/index.ts";
import { bundle, common, ctx, emptyRepo, findingData, policy, rec, reviewRec } from "./fixtures.ts";

const pp = policy.points as unknown as PointsPolicy;
let revSeq = 0;

const at = (hour: number, minute: number) => `2026-12-05T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`;
const rev = (subject: string, reviewer: number, verdict: "valid" | "invalid" = "valid", created = at(1, 0)): RecordFile<ReviewFrontMatter> => {
  const base = reviewRec(subject, reviewer, verdict as never).data;
  const id = `REV-9${String(++revSeq).padStart(5, "0")}`;
  return rec(`reviews/${id}.md`, { ...base, id, subject, created, updated: created } as ReviewFrontMatter);
};
const tvs = (id: string, created = "2026-12-01") =>
  rec(`crosstest/vectors/${id}.md`, common(id, "test-vector-set", { authors: [1], created, targets: ["SPC-fxmss"] }) as unknown as CommonFrontMatter);

const findingBundle = (id: string, reviewTime: string, severity: "medium" | "high" = "medium", authors: number[] = [1]): FindingBundle => {
  const r2 = rev(id, 2, "valid", reviewTime);
  const rOther = rev(id, 10, "valid", reviewTime);
  return bundle(findingData(id, { authors, created: "2026-12-01", claimed_severity: severity, targets: ["SPC-fxmss"] }), [r2, rOther]);
};
const findingSubjects = (bundles: FindingBundle[]) => {
  const outcomes = bundles.map((b) => deriveFinding(b, ctx()));
  return pointsForOutcomes(bundles, outcomes, pp, { ctx: ctx() })
    .filter((d) => d.person === 2 && d.event === "review-matched")
    .map((d) => d.subject);
};

const objectRepo = (reviews: RecordFile<ReviewFrontMatter>[], nodes: RecordFile<CommonFrontMatter>[] = []) => emptyRepo({ nodes, reviews });
const objectSubjects = (nodes: RecordFile<CommonFrontMatter>[], reviews: RecordFile<ReviewFrontMatter>[], reviewer: number) =>
  objectPoints(objectRepo(reviews, nodes), ctx(), pp)
    .filter((d) => d.person === reviewer && d.event === OBJECT_REVIEW_MATCHED_EVENT)
    .map((d) => d.subject);

describe("pair-order: chronological rolling pair cap (#54834)", () => {
  it("caps finding reviews by review time, not finding ID order, and is invariant to input permutation", () => {
    const ids = [1, 2, 3, 4, 5].map((n) => `FND-00000${n}`);
    // Reviewer 2 reviews the newest finding first when findings are listed by ascending ID.
    const reverseTime = ids.map((id, i) => findingBundle(id, at(1, 5 - i)));
    const reversePaid = findingSubjects(reverseTime);
    expect(reversePaid.slice().sort()).toEqual(["FND-000003", "FND-000004", "FND-000005"]);
    expect(findingSubjects([...reverseTime].reverse())).toEqual(reversePaid);

    // Ascending review time pays the three earliest findings; equal timestamps use deterministic subject/review tie order.
    const ascending = ids.map((id, i) => findingBundle(id, at(1, i + 1)));
    expect(findingSubjects(ascending)).toEqual(["FND-000001", "FND-000002", "FND-000003"]);
    const tied = ids.map((id) => findingBundle(id, at(2, 0)));
    expect(findingSubjects(tied)).toEqual(["FND-000001", "FND-000002", "FND-000003"]);
    expect(findingSubjects([...tied].reverse())).toEqual(["FND-000001", "FND-000002", "FND-000003"]);
  });

  it("caps object reviews chronologically across accepted and rejected objects regardless of record order", () => {
    const acceptedNodes = [1, 2, 3, 4, 5].map((n) => tvs(`TVS-00001${n}`));
    // Reviewer 8 reviews TVS-000015 first (01:01) down to TVS-000011 last (01:05).
    const acceptedReviews = acceptedNodes.flatMap((n, i) => {
      const time = at(1, 5 - i);
      return [rev(String(n.data.id), 8, "valid", time), rev(String(n.data.id), 9, "valid", time)];
    });
    const paid = objectSubjects(acceptedNodes, acceptedReviews, 8);
    expect(paid.slice().sort()).toEqual(["TVS-000013", "TVS-000014", "TVS-000015"]);
    expect(objectSubjects([...acceptedNodes].reverse(), [...acceptedReviews].reverse(), 8)).toEqual(paid);

    // Rejected objects (refutation bounty) are in the same chronological cap pool as accepted objects.
    const rejected = rec("graph/concepts/CON-r.md", common("CON-r", "concept", { authors: [1], created: "2026-12-01" }) as unknown as CommonFrontMatter);
    const rejectedReviews = [
      rev("CON-r", 8, "invalid", at(0, 30)),
      rev("CON-r", 9, "invalid", at(0, 30)),
      rev("CON-r", 10, "invalid", at(0, 30)),
    ];
    // CON-r's early refutation (00:30) plus TVS-000015/14 (01:01/01:02) fill reviewer 8's three slots; TVS-000013 is capped.
    const mixed = objectSubjects([...acceptedNodes, rejected], [...acceptedReviews, ...rejectedReviews], 8);
    expect(mixed.slice().sort()).toEqual(["CON-r", "TVS-000014", "TVS-000015"]);
  });

  it("applies one chronological pair cap across finding and object passes with shared settlement state", () => {
    const objects = [11, 12, 13].map((n) => tvs(`TVS-0000${n}`));
    const objectReviews = objects.flatMap((n, i) => {
      const time = at(1, i + 1);
      return [rev(String(n.data.id), 2, "valid", time), rev(String(n.data.id), 9, "valid", time)];
    });
    const findings = [11, 12, 13].map((n, i) => findingBundle(`FND-0000${n}`, at(2, i + 1)));
    const run = (bundles: FindingBundle[], nodes: RecordFile<CommonFrontMatter>[], reviews: RecordFile<ReviewFrontMatter>[]) => {
      const localRepo = emptyRepo({ findings: bundles, nodes, reviews });
      const outcomes = bundles.map((b) => deriveFinding(b, ctx()));
      const paidInCall = new Map<string, number>();
      const paidTimestamps = new Map<string, number[]>();
      const findingOut = pointsForOutcomes(bundles, outcomes, pp, { ctx: ctx(), repo: localRepo, paidTimestamps }, paidInCall);
      const objectOut = objectPoints(localRepo, ctx(), pp, { paidInCall, paidTimestamps });
      return {
        findings: findingOut.filter((d) => d.person === 2 && d.event === "review-matched").map((d) => d.subject),
        objects: objectOut.filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT).map((d) => d.subject),
      };
    };
    // Earlier object reviews take the three slots; the later finding reviews are capped even though findings settle first.
    const out = run(findings, objects, objectReviews);
    expect(out.findings).toEqual([]);
    expect(out.objects).toEqual(["TVS-000011", "TVS-000012", "TVS-000013"]);
    expect(run([...findings].reverse(), [...objects].reverse(), [...objectReviews].reverse())).toEqual(out);

    // Equal timestamps across both pools tie deterministically by subject: FND-* sorts before TVS-*.
    const tiedObjects = objects.map((n) => [rev(String(n.data.id), 2, "valid", at(3, 0)), rev(String(n.data.id), 9, "valid", at(3, 0))]).flat();
    const tiedFindings = [11, 12, 13].map((n) => findingBundle(`FND-0000${n}`, at(3, 0)));
    const tiedOut = run(tiedFindings, objects, tiedObjects);
    expect(tiedOut.findings).toEqual(["FND-000011", "FND-000012", "FND-000013"]);
    expect(tiedOut.objects).toEqual([]);
  });

  it("does not let zero-pay review rows consume a paid pair-cap slot", () => {
    // Medium reviews pay 0 under this policy; three earlier zero-pay rows must not fill reviewer 2's three slots.
    const zeroMedium = { ...pp, review_matched_accept: { ...pp.review_matched_accept, medium: 0 } };
    const bundles = [
      findingBundle("FND-000021", at(1, 1)),
      findingBundle("FND-000022", at(1, 2)),
      findingBundle("FND-000023", at(1, 3)),
      findingBundle("FND-000031", at(2, 0), "high"),
    ];
    const outcomes = bundles.map((b) => deriveFinding(b, ctx()));
    const paid = (bs: FindingBundle[]) =>
      pointsForOutcomes(bs, bs.map((b) => deriveFinding(b, ctx())), zeroMedium, { ctx: ctx() })
        .filter((d) => d.person === 2 && d.event === "review-matched");
    const out = paid(bundles);
    expect(out.map((d) => d.subject)).toEqual(["FND-000031"]);
    expect(out.reduce((sum, d) => sum + d.centipoints, 0)).toBe(112);
    // No zero-centipoint drafts are emitted, in either input order.
    expect(out.some((d) => d.centipoints === 0)).toBe(false);
    expect(paid([...bundles].reverse())).toEqual(out);
    expect(outcomes.length).toBe(4);
  });

  it("excludes linked-author reviews without consuming a pair-cap slot for another author", () => {
    const bundles = [
      // Linked to author 1 only; author 3 is also listed, so this rejected review must not consume (reviewer 2, author 3).
      findingBundle("FND-000051", at(1, 0), "medium", [1, 3]),
      findingBundle("FND-000052", at(1, 1), "medium", [3]),
      findingBundle("FND-000053", at(1, 2), "medium", [3]),
      findingBundle("FND-000054", at(1, 3), "medium", [3]),
    ];
    const outcomes = bundles.map((b) => deriveFinding(b, ctx()));
    const history = { linked: (reviewer: number, author: number) => reviewer === 2 && author === 1 };
    const out = pointsForOutcomes(bundles, outcomes, pp, { ctx: ctx(), history })
      .filter((d) => d.person === 2 && d.event === "review-matched");
    expect(out.map((d) => d.subject)).toEqual(["FND-000052", "FND-000053", "FND-000054"]);
    expect(out.every((d) => d.centipoints > 0)).toBe(true);
    // Reversing record order changes neither admission nor the linked exclusion.
    const reversed = pointsForOutcomes([...bundles].reverse(), [...outcomes].reverse(), pp, { ctx: ctx(), history })
      .filter((d) => d.person === 2 && d.event === "review-matched");
    expect(reversed).toEqual(out);
  });

  it("scopes the joint plan once: a repeated object pass is idempotent and a changed object plan is rejected", () => {
    const objects = [11, 12, 13].map((n) => tvs(`TVS-0000${n}`));
    const objectReviews = objects.flatMap((n, i) => {
      const time = at(1, i + 1);
      return [rev(String(n.data.id), 2, "valid", time), rev(String(n.data.id), 9, "valid", time)];
    });
    const localRepo = emptyRepo({ findings: [], nodes: objects, reviews: objectReviews });
    const outcomes: ReturnType<typeof deriveFinding>[] = [];
    const paidInCall = new Map<string, number>();
    const paidTimestamps = new Map<string, number[]>();
    const findingOut = pointsForOutcomes([], outcomes, pp, { ctx: ctx(), repo: localRepo, paidTimestamps }, paidInCall);
    expect(findingOut).toEqual([]);
    const first = objectPoints(localRepo, ctx(), pp, { paidInCall, paidTimestamps })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(first.map((d) => d.subject)).toEqual(["TVS-000011", "TVS-000012", "TVS-000013"]);
    // Exact payout delta for the admitted object reviews.
    expect(first.reduce((sum, d) => sum + d.centipoints, 0)).toBe(225);
    const paidCounts = [...paidInCall.entries()].map(([k, v]) => [k, v] as const);
    const paidTimes = [...paidTimestamps.entries()].map(([k, v]) => [k, [...v]] as const);

    // A second object pass with the same shared state must neither re-admit reviews nor mutate paid state again.
    const second = objectPoints(localRepo, ctx(), pp, { paidInCall, paidTimestamps })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(second).toEqual([]);
    expect([...paidInCall.entries()].map(([k, v]) => [k, v] as const)).toEqual(paidCounts);
    expect([...paidTimestamps.entries()].map(([k, v]) => [k, [...v]] as const)).toEqual(paidTimes);

    // A fresh settlement pass over the same inputs reproduces the exact same review payouts.
    const freshRunPaid = new Map<string, number>();
    const freshRunTimes = new Map<string, number[]>();
    pointsForOutcomes([], outcomes, pp, { ctx: ctx(), repo: localRepo, paidTimestamps: freshRunTimes }, freshRunPaid);
    expect(objectPoints(localRepo, ctx(), pp, { paidInCall: freshRunPaid, paidTimestamps: freshRunTimes })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT)).toEqual(first);

    // A different object plan under the same scope is an explicit error, not silently dropped candidates.
    const extraNode = tvs("TVS-000014");
    const extraReview = [rev("TVS-000014", 2, "valid", at(1, 4)), rev("TVS-000014", 9, "valid", at(1, 4))];
    const changedRepo = emptyRepo({ findings: [], nodes: [...objects, extraNode], reviews: [...objectReviews, ...extraReview] });
    const freshPaid = new Map<string, number>();
    const freshTimes = new Map<string, number[]>();
    pointsForOutcomes([], outcomes, pp, { ctx: ctx(), repo: localRepo, paidTimestamps: freshTimes }, freshPaid);
    expect(() => objectPoints(changedRepo, ctx(), pp, { paidInCall: freshPaid, paidTimestamps: freshTimes })).toThrow(/scope mismatch/);
  });

  it("rejects crossed explicit maps and stale cap, history or paid state for a pending plan", () => {
    const objects = [11, 12, 13].map((n) => tvs(`TVS-0000${n}`));
    const objectReviews = objects.flatMap((n, i) => {
      const time = at(1, i + 1);
      return [rev(String(n.data.id), 2, "valid", time), rev(String(n.data.id), 9, "valid", time)];
    });
    const repo = emptyRepo({ findings: [], nodes: objects, reviews: objectReviews });
    const paidInCall = new Map<string, number>();
    const paidTimestamps = new Map<string, number[]>();
    expect(pointsForOutcomes([], [], pp, { ctx: ctx(), repo, paidTimestamps }, paidInCall)).toEqual([]);

    // Each map must belong to the same joint plan; one map from another run is rejected before mutation.
    expect(() => objectPoints(repo, ctx(), pp, { paidInCall, paidTimestamps: new Map() })).toThrow(/scope mismatch/);
    expect(() => objectPoints(repo, ctx(), pp, { paidInCall: new Map(), paidTimestamps })).toThrow(/scope mismatch/);
    expect(paidInCall.size).toBe(0);
    expect(paidTimestamps.size).toBe(0);

    // Admission inputs captured when the plan was made must still match.
    expect(() => objectPoints(repo, ctx(), { ...pp, pair_cap_per_30d: 2 }, { paidInCall, paidTimestamps })).toThrow(/scope mismatch/);
    expect(() => objectPoints(repo, ctx(), pp, { paidInCall, paidTimestamps, history: { pairPaid: () => 2 } })).toThrow(/scope mismatch/);

    // Mutating either paid map after the finding pass makes the pending plan stale.
    paidInCall.set("2|1", 1);
    expect(() => objectPoints(repo, ctx(), pp, { paidInCall, paidTimestamps })).toThrow(/scope mismatch/);
    paidInCall.clear();
    paidTimestamps.set("2|1", [Date.parse(at(1, 1))]);
    expect(() => objectPoints(repo, ctx(), pp, { paidInCall, paidTimestamps })).toThrow(/scope mismatch/);
    paidTimestamps.delete("2|1");

    // Nothing consumed or mutated the rejected plan; the matching call still settles once.
    const paid = objectPoints(repo, ctx(), pp, { paidInCall, paidTimestamps })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(paid.map((d) => d.subject)).toEqual(["TVS-000011", "TVS-000012", "TVS-000013"]);
  });

  it("supports legitimate single-map call sites for the joint pair-cap plan", () => {
    const objects = [21, 22].map((n) => tvs(`TVS-0000${n}`));
    const objectReviews = objects.flatMap((n, i) => {
      const time = at(1, i + 1);
      return [rev(String(n.data.id), 2, "valid", time), rev(String(n.data.id), 9, "valid", time)];
    });
    const repo = emptyRepo({ findings: [], nodes: objects, reviews: objectReviews });

    // Only the in-call count map is shared.
    const paidOnly = new Map<string, number>();
    expect(pointsForOutcomes([], [], pp, { ctx: ctx(), repo }, paidOnly)).toEqual([]);
    const byPaid = objectPoints(repo, ctx(), pp, { paidInCall: paidOnly })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(byPaid.map((d) => d.subject)).toEqual(["TVS-000021", "TVS-000022"]);
    expect(paidOnly.get("2|1")).toBe(2);
    expect(objectPoints(repo, ctx(), pp, { paidInCall: paidOnly })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT)).toEqual([]);

    // Only the timestamp map is shared.
    const stampsOnly = new Map<string, number[]>();
    expect(pointsForOutcomes([], [], pp, { ctx: ctx(), repo, paidTimestamps: stampsOnly })).toEqual([]);
    const byTimestamps = objectPoints(repo, ctx(), pp, { paidTimestamps: stampsOnly })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(byTimestamps.map((d) => d.subject)).toEqual(["TVS-000021", "TVS-000022"]);
    expect(stampsOnly.get("2|1")).toHaveLength(2);
    expect(objectPoints(repo, ctx(), pp, { paidTimestamps: stampsOnly })
      .filter((d) => d.person === 2 && d.event === OBJECT_REVIEW_MATCHED_EVENT)).toEqual([]);
  });
});
