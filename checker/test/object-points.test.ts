// Settlement of accepted graph nodes and deliverables (§9.2, REQ-908, REQ-1108; issue #584). Pure rule tests.
import { describe, expect, it } from "vitest";
import { acceptanceInstant, nodeAcceptedAt } from "../src/derive.ts";
import type { Designation } from "../src/auto-review.ts";
import type { CommonFrontMatter, GraveyardFrontMatter, RecordFile, RepoContent, ReviewFrontMatter } from "../src/model.ts";
import { OBJECT_POINT_EVENTS, OBJECT_REVIEW_MATCHED_EVENT, OBJECT_REVIEW_MISMATCHED_EVENT, acceptedObjects, objectPoints as allObjectPoints, type PointsPolicy } from "../src/points.ts";
import { common, conRec, ctx, decisionRec, emptyRepo, policy, rec, reviewRec, spcRec } from "./fixtures.ts";

// Mechanism fixture sized for the classic flat numbers (50/20 graph, 1000 daily cap, 100 null-result, 500/1000 vectors/adapter).
// The live points-8 mission multipliers, decay, breadth and fact-checking penalties are tested in points-overhaul.test.ts.
const pp: PointsPolicy = {
  ...(policy.points as unknown as PointsPolicy),
  graph_node: 50,
  graph_link: 20,
  graph_daily_cap: 1000,
  null_result_accepted: 100,
  null_result_daily_cap: undefined,
  null_result_target_decay: undefined,
  failed_refutation_accepted: 200,
  failed_refutation_daily_cap: undefined,
  deliverable_daily_cap: undefined,
  deliverable_range: [300, 4000],
  vectors_by_outcome: 500,
  adapter_by_outcome: 1000,
  explainer_module: 800,
  mission_multipliers: undefined,
  breadth_bonus: undefined,
  object_rejected_penalty: undefined,
  review_mismatched_object: undefined,
};
const sum = (xs: { centipoints: number }[]) => xs.reduce((a, b) => a + b.centipoints, 0);
/** Graph and deliverable entries only: matched/mismatched object reviews are tested in object-review-points.test.ts & points-overhaul.test.ts. */
const objectPoints = (...args: Parameters<typeof allObjectPoints>) =>
  allObjectPoints(...args).filter((e) => e.event !== OBJECT_REVIEW_MATCHED_EVENT && e.event !== OBJECT_REVIEW_MISMATCHED_EVENT);
const of = (xs: { person: number; event: string; subject: string; centipoints: number }[]) => xs.map((x) => [x.person, x.event, x.subject, x.centipoints]);

let seq = 0;
/** An object review in `reviews/` by `reviewer`, created on `created`. */
const objReview = (subject: string, reviewer: number, verdict: "valid" | "invalid" = "valid", created = "2026-12-01"): RecordFile<ReviewFrontMatter> => {
  const r = reviewRec(subject, reviewer, verdict).data;
  const id = `REV-9${String(++seq).padStart(5, "0")}`;
  return rec(`reviews/${id}.md`, { ...r, id, subject, created, updated: created } as ReviewFrontMatter);
};
const two = (subject: string, created = "2026-12-01", reviewers: [number, number] = [8, 9]) => [objReview(subject, reviewers[0], "valid", created), objReview(subject, reviewers[1], "valid", created)];
const valid = (at: string, extra: Partial<Designation> = {}): Designation => ({ object: "", verdict: "valid", severity: null, duplicate_of: null, effect: "decides", confirmed: false, at, ...extra });
const withDesignations = (m: Record<string, Designation>) => ctx({}, { designation: (id) => m[id] });
const links = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "depends-on", target: `CON-t${i}` }));
const node = (path: string, id: string, type: string, extra: Record<string, unknown> = {}) => rec(path, common(id, type, extra) as unknown as CommonFrontMatter);
const grv = (id: string, kind: string, extra: Record<string, unknown> = {}) =>
  rec(`graveyard/${id}.md`, { ...common(id, "graveyard", extra), kind, subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y" } as unknown as GraveyardFrontMatter);

describe("graph points (§9.2, REQ-1108)", () => {
  it("pays the node and each declared link to the author once the node is accepted, and nothing before", () => {
    const n = conRec("a", { links: links(3) });
    expect(objectPoints(emptyRepo({ nodes: [n] }), ctx(), pp)).toEqual([]);
    expect(objectPoints(emptyRepo({ nodes: [n], reviews: [objReview("CON-a", 8)] }), ctx(), pp)).toEqual([]);
    const paid = objectPoints(emptyRepo({ nodes: [n], reviews: two("CON-a") }), ctx(), pp);
    expect(of(paid)).toEqual([[1, "graph-accepted", "CON-a", pp.graph_node + 3 * pp.graph_link]]);
    expect(paid[0]?.policy_version).toBe(pp.version);
  });
  it("pays on an accepting automatic designation (ADR 0035), not on needs-info, an advisory one or a rejected node", () => {
    const repo = emptyRepo({ nodes: [conRec("a"), conRec("b"), conRec("c"), conRec("d")], reviews: [objReview("CON-d", 8, "invalid"), objReview("CON-d", 9, "invalid")] });
    const c = withDesignations({
      "CON-a": valid("2026-12-11T07:40:45.080Z"), "CON-b": valid("2026-12-11T08:00:00.000Z", { verdict: "needs-info" }),
      "CON-c": valid("2026-12-11T09:00:00.000Z", { proof_related: true }),
    });
    expect(of(objectPoints(repo, c, pp))).toEqual([[1, "graph-accepted", "CON-a", pp.graph_node]]);
  });
  it("splits a node equally among its authors, each under their own cap", () => {
    const n = conRec("a", { authors: [1, 2, 3], links: links(1) }); // 70 cp
    expect(of(objectPoints(emptyRepo({ nodes: [n], reviews: two("CON-a") }), ctx(), pp))).toEqual([
      [1, "graph-accepted", "CON-a", 24], [2, "graph-accepted", "CON-a", 23], [3, "graph-accepted", "CON-a", 23],
    ]);
  });
  it("caps each person at graph_daily_cap per UTC day of acceptance; the next day starts a fresh cap", () => {
    // 30 nodes of 70 cp on day one (2100 uncapped), 2 on day two; a co-author on one late node has their own cap.
    const nodes = Array.from({ length: 30 }, (_, i) => conRec(`n${String(i).padStart(2, "0")}`, { links: links(1), ...(i === 29 ? { authors: [1, 2] } : {}) }));
    const later = [conRec("z1"), conRec("z2")];
    const des: Record<string, Designation> = {};
    nodes.forEach((n, i) => (des[n.data.id] = valid(`2026-12-11T10:${String(i).padStart(2, "0")}:00.000Z`)));
    later.forEach((n) => (des[n.data.id] = valid("2026-12-12T00:00:01.000Z")));
    const out = objectPoints(emptyRepo({ nodes: [...later, ...nodes].reverse() }), withDesignations(des), pp);
    const mine = out.filter((e) => e.person === 1);
    const dayOne = mine.filter((e) => e.subject.startsWith("CON-n"));
    expect(sum(dayOne)).toBe(pp.graph_daily_cap);
    // In acceptance order: 14 full nodes (980), then 20 cp of the 15th, then nothing.
    expect(dayOne.map((e) => e.centipoints)).toEqual([...Array.from({ length: 14 }, () => 70), 20]);
    expect(dayOne.map((e) => e.subject)).toEqual(Array.from({ length: 15 }, (_, i) => `CON-n${String(i).padStart(2, "0")}`));
    expect(of(mine.filter((e) => e.subject.startsWith("CON-z")))).toEqual([[1, "graph-accepted", "CON-z1", 50], [1, "graph-accepted", "CON-z2", 50]]);
    // The co-author of the 30th node is far below their own cap and gets their half.
    expect(of(out.filter((e) => e.person === 2))).toEqual([[2, "graph-accepted", "CON-n29", 35]]);
    for (const p of [1, 2]) for (const day of ["2026-12-11", "2026-12-12"]) {
      const ids = new Set(acceptedObjects(emptyRepo({ nodes: [...later, ...nodes] }), withDesignations(des)).filter((a) => a.day === day).map((a) => a.subject));
      expect(sum(out.filter((e) => e.person === p && ids.has(e.subject)))).toBeLessThanOrEqual(pp.graph_daily_cap);
    }
  });
  it("is a pure function of its inputs: record order does not change the result", () => {
    const nodes = Array.from({ length: 25 }, (_, i) => conRec(`n${i}`, { links: links(i % 4), authors: i % 3 === 0 ? [1, 2] : [1] }));
    const reviews = nodes.flatMap((n, i) => two(n.data.id, i % 2 === 0 ? "2026-12-01" : "2026-12-02"));
    const a = objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp);
    const b = objectPoints(emptyRepo({ nodes: [...nodes].reverse(), reviews: [...reviews].reverse() }), ctx(), pp);
    expect(b).toEqual(a);
    expect(objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp)).toEqual(a);
  });
  it("only curated node types earn graph points; deprecated and superseded nodes earn nothing", () => {
    const spc = spcRec("s");
    const old = conRec("old");
    const newer = conRec("new", { links: [{ type: "supersedes", target: "CON-old" }] });
    const gone = conRec("gone", { deprecated: true });
    const prf = node("proofs/registry/PRF-000001.md", "PRF-000001", "proof");
    const repo = emptyRepo({ nodes: [spc, old, newer, gone, prf], reviews: [spc, old, newer, gone, prf].flatMap((n) => two(n.data.id)) });
    expect(of(objectPoints(repo, ctx(), pp))).toEqual([[1, "graph-accepted", "CON-new", 70], [1, "graph-accepted", "SPC-s", 70]]);
  });
  it("reviews by an author do not accept their own node", () => {
    const n = conRec("a", { authors: [1, 2] });
    expect(objectPoints(emptyRepo({ nodes: [n], reviews: [objReview("CON-a", 2), objReview("CON-a", 8)] }), ctx(), pp)).toEqual([]);
  });
});

describe("acceptance date", () => {
  it("is the day the second supporting review was created, or the designation time, whichever is earlier", () => {
    const n = conRec("a");
    const reviews = [objReview("CON-a", 8, "valid", "2026-12-03"), objReview("CON-a", 9, "valid", "2026-12-05"), objReview("CON-a", 7, "valid", "2026-12-09")];
    expect(nodeAcceptedAt(n, [], ctx())).toBeUndefined();
    expect(nodeAcceptedAt(n, reviews.slice(0, 1), ctx())).toBeUndefined();
    expect(nodeAcceptedAt(n, reviews, ctx())).toBe("2026-12-05T23:59:59.999Z");
    expect(nodeAcceptedAt(n, reviews, withDesignations({ "CON-a": valid("2026-12-04T10:00:00.000Z") }))).toBe("2026-12-04T10:00:00.000Z");
    expect(nodeAcceptedAt(n, reviews, withDesignations({ "CON-a": valid("2026-12-07T10:00:00.000Z") }))).toBe("2026-12-05T23:59:59.999Z");
    // Reviews dated the designation's own day never move the acceptance earlier (a bare date is the end of its day).
    expect(nodeAcceptedAt(n, two("CON-a", "2026-12-04"), withDesignations({ "CON-a": valid("2026-12-04T10:00:00.000Z") }))).toBe("2026-12-04T10:00:00.000Z");
    expect(nodeAcceptedAt(n, [], withDesignations({ "CON-a": valid("2026-12-04T10:00:00.000Z", { verdict: "needs-info" }) }))).toBeUndefined();
    // Designated again after an edit: the run of accepting designations began earlier, and that date stands.
    expect(nodeAcceptedAt(n, [], withDesignations({ "CON-a": valid("2026-12-08T10:00:00.000Z", { accepted_since: "2026-12-04T10:00:00.000Z" }) }))).toBe("2026-12-04T10:00:00.000Z");
  });
  it("reads bare dates as the end of the UTC day and normalises timestamps", () => {
    expect(acceptanceInstant("2026-12-11")).toBe("2026-12-11T23:59:59.999Z");
    expect(acceptanceInstant("2026-12-11T20:00:00-05:00")).toBe("2026-12-12T01:00:00.000Z");
    expect(acceptanceInstant("soon")).toBe("9999-12-31T23:59:59.999Z");
  });
  it("applies the cap on the acceptance day, not the day the node was written", () => {
    const nodes = Array.from({ length: 12 }, (_, i) => conRec(`n${String(i).padStart(2, "0")}`, { links: links(5), created: "2026-12-01" })); // 150 cp each
    const reviews = nodes.flatMap((n, i) => two(n.data.id, i < 6 ? "2026-12-02" : "2026-12-03"));
    const out = objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp);
    expect(sum(out)).toBe(1800); // 900 a day: under the cap on both days
    const oneDay = objectPoints(emptyRepo({ nodes, reviews: nodes.flatMap((n) => two(n.data.id, "2026-12-02")) }), ctx(), pp);
    expect(sum(oneDay)).toBe(pp.graph_daily_cap);
  });
});

describe("deliverables (REQ-908)", () => {
  it("pays accepted null results, failed refutations and explainer modules their policy amount, split equally", () => {
    const nul = grv("GRV-000001", "null-result");
    const fr = grv("GRV-000002", "failed-refutation", { authors: [1, 2] });
    const other = grv("GRV-000003", "abandoned-approach");
    const draft = grv("GRV-000004", "failed-refutation");
    const exp = node("explainer/modules/EXP-01-a.md", "EXP-01-a", "explainer", { authors: [3] });
    const repo: RepoContent = emptyRepo({
      graveyard: [nul, fr, other, draft], nodes: [exp],
      reviews: [...two("GRV-000001"), ...two("GRV-000002"), ...two("GRV-000003"), objReview("GRV-000004", 8), ...two("EXP-01-a")],
    });
    expect(of(objectPoints(repo, ctx(), pp)).sort()).toEqual([
      [1, "failed-refutation-accepted", "GRV-000002", 100],
      [1, "null-result-accepted", "GRV-000001", pp.null_result_accepted],
      [2, "failed-refutation-accepted", "GRV-000002", 100],
      [3, "explainer-approved", "EXP-01-a", pp.explainer_module],
    ]);
  });
  it("auto-accepts and pays merged null-result graveyard records when null_result_object_reviews_required is 0 (#3980)", () => {
    const nul = grv("GRV-000010", "null-result", { authors: [1, 2] });
    const base = ctx();
    const withRequired = (n: number) => ({ ...base, policy: { ...base.policy, quorum: { ...base.policy.quorum, deliverables: { ...base.policy.quorum.deliverables, null_result_object_reviews_required: n } } } });
    // (a) 0 required reviews and 0 reviews -> accepted on merge and pays null_result_accepted (split among authors).
    expect(of(objectPoints(emptyRepo({ graveyard: [nul] }), withRequired(0), pp))).toEqual([
      [1, "null-result-accepted", "GRV-000010", 50],
      [2, "null-result-accepted", "GRV-000010", 50],
    ]);
    // (b) Non-zero null_result_object_reviews_required preserves quorum: 0 or 1 review pays nothing; 2 reviews pay.
    expect(objectPoints(emptyRepo({ graveyard: [nul] }), withRequired(2), pp)).toEqual([]);
    expect(objectPoints(emptyRepo({ graveyard: [nul], reviews: [objReview("GRV-000010", 8)] }), withRequired(2), pp)).toEqual([]);
    expect(of(objectPoints(emptyRepo({ graveyard: [nul], reviews: two("GRV-000010") }), withRequired(2), pp))).toEqual([
      [1, "null-result-accepted", "GRV-000010", 50],
      [2, "null-result-accepted", "GRV-000010", 50],
    ]);
    // (c) A disputing review, rejecting/redacting decision, or deprecation prevents payout even when required is 0.
    expect(objectPoints(emptyRepo({ graveyard: [nul], reviews: [objReview("GRV-000010", 8, "invalid")] }), withRequired(0), pp)).toEqual([]);
    expect(objectPoints(emptyRepo({ graveyard: [nul], reviews: [objReview("GRV-000010", 8, "invalid"), objReview("GRV-000010", 9, "invalid")] }), withRequired(0), pp)).toEqual([]);
    expect(objectPoints(emptyRepo({ graveyard: [nul], decisions: [decisionRec("GRV-000010", { kind: "contested-adjudication", outcome: "rejected" })] }), withRequired(0), pp)).toEqual([]);
    expect(objectPoints(emptyRepo({ graveyard: [grv("GRV-000010", "null-result", { deprecated: true })] }), withRequired(0), pp)).toEqual([]);
  });
  it("pays vector sets and adapters the amount their lease locked, clamped to the range; deliverables are not capped", () => {
    const tvs = Array.from({ length: 4 }, (_, i) => node(`crosstest/vectors/TVS-00000${i + 1}.md`, `TVS-00000${i + 1}`, "test-vector-set"));
    const adp = node("crosstest/adapters/ADP-x/ADP-x.md", "ADP-x", "adapter");
    const repo = emptyRepo({ nodes: [...tvs, adp], reviews: [...tvs, adp].flatMap((n) => two(n.data.id)) });
    const locked: Record<string, number> = { "TVS-000001": 700, "TVS-000002": 4000, "TVS-000003": 99999, "ADP-x": 100 };
    expect(of(objectPoints(repo, ctx(), pp, { pointsLocked: (id) => locked[id] })).sort()).toEqual([
      [1, "adapter-accepted", "ADP-x", pp.deliverable_range[0]],
      [1, "vectors-accepted", "TVS-000001", 700],
      [1, "vectors-accepted", "TVS-000002", 4000],
      [1, "vectors-accepted", "TVS-000003", pp.deliverable_range[1]],
      // No lock: the by-outcome amount (owner decision 2026-12-12).
      [1, "vectors-accepted", "TVS-000004", 500],
    ]);
  });
  it("pays a vector set or adapter whose lease locked nothing the policy's by-outcome amount, split equally among its authors", () => {
    expect(pp).toMatchObject({ vectors_by_outcome: 500, adapter_by_outcome: 1000 });
    const tvs = node("crosstest/vectors/TVS-000001.md", "TVS-000001", "test-vector-set", { authors: [1, 2] });
    const adp = node("crosstest/adapters/ADP-x/ADP-x.md", "ADP-x", "adapter", { authors: [3] });
    const draft = node("crosstest/vectors/TVS-000002.md", "TVS-000002", "test-vector-set");
    const repo = emptyRepo({ nodes: [tvs, adp, draft], reviews: [...two("TVS-000001"), ...two("ADP-x"), objReview("TVS-000002", 8)] });
    const expected = [
      [1, "vectors-accepted", "TVS-000001", 250],
      [2, "vectors-accepted", "TVS-000001", 250],
      [3, "adapter-accepted", "ADP-x", 1000],
    ];
    // A by-outcome lease (null), no lease at all (undefined) and no lease facts give the same entries.
    expect(of(objectPoints(repo, ctx(), pp, { pointsLocked: () => null })).sort()).toEqual(expected);
    expect(of(objectPoints(repo, ctx(), pp, { pointsLocked: () => undefined })).sort()).toEqual(expected);
    expect(of(objectPoints(repo, ctx(), pp)).sort()).toEqual(expected);
    // The amount is clamped to deliverable_range like a locked one.
    expect(of(objectPoints(repo, ctx(), { ...pp, vectors_by_outcome: 100, adapter_by_outcome: 99999 })).sort()).toEqual([
      [1, "vectors-accepted", "TVS-000001", 150],
      [2, "vectors-accepted", "TVS-000001", 150],
      [3, "adapter-accepted", "ADP-x", pp.deliverable_range[1]],
    ]);
    // A policy without the keys (points-3 and earlier) pays nothing without a lock, as before.
    const old: PointsPolicy = { ...pp };
    delete old.vectors_by_outcome;
    delete old.adapter_by_outcome;
    expect(objectPoints(repo, ctx(), old, { pointsLocked: () => null })).toEqual([]);
  });
  it("names every event it can emit in OBJECT_POINT_EVENTS", () => {
    const repo = emptyRepo({
      nodes: [
        conRec("a"),
        node("graph/code/COD-flockroot-a.md", "COD-flockroot-a", "code-location"),
        conRec("bad"),
        node("proofs/registry/PRF-000001.md", "PRF-000001", "proof"),
        node("crosstest/vectors/TVS-000001.md", "TVS-000001", "test-vector-set"),
        node("crosstest/adapters/ADP-impl-flockroot/ADP-impl-flockroot.md", "ADP-impl-flockroot", "adapter"),
        node("explainer/modules/EXP-01-a.md", "EXP-01-a", "explainer"),
        node("web/digests/DIG-000001.md", "DIG-000001", "web-digest"),
        node("web/topics/TOP-core-protocol-a.md", "TOP-core-protocol-a", "web-topic"),
      ],
      graveyard: [grv("GRV-000001", "null-result"), grv("GRV-000002", "failed-refutation")],
      governance: {
        maintainers: [{ id: 6456095, login: "Rob1Ham", since: "2026-12-10", reason: "owner", granted_by: "owner" }],
        badges: [], exceptions: [], conflicts: [],
        bug_credits: [
          { issue: 101, reporter: 42, kind: "bug", severity: "major", reason: "fixed API bug", granted_by: "Rob1Ham", granted_at: "2026-12-14" },
          { reporter: 42, kind: "security", severity: "low", advisory: "GHSA-2c3v-4w5x-6pqr", reason: "fixed platform advisory", granted_by: "Rob1Ham", granted_at: "2026-12-16" },
        ],
      },
    });
    const acceptedNodes = repo.nodes.filter((n) => n.data.id !== "CON-bad");
    repo.reviews = [
      ...acceptedNodes.flatMap((n) => two(String(n.data.id))),
      ...repo.graveyard.flatMap((n) => two(String(n.data.id))),
      objReview("CON-bad", 8, "invalid"),
      objReview("CON-bad", 9, "invalid"),
      objReview("CON-bad", 10, "valid"),
    ];
    const realPp = policy.points as unknown as PointsPolicy;
    const desCtx = withDesignations({ "PRF-000001": valid("2026-12-01T10:00:00.000Z", { prover_verified: true }) });
    const events = new Set(allObjectPoints(repo, desCtx, realPp, { pointsLocked: () => 400 }).map((e) => e.event));
    expect([...events].sort()).toEqual([...OBJECT_POINT_EVENTS].sort());
  });

  it("settles proof-accepted for REQ-908 accepted PRF-* proofs (issue #36048)", () => {
    const prf = node("proofs/registry/PRF-000001.md", "PRF-000001", "proof", { authors: [10, 11] });
    const des = withDesignations({ "PRF-000001": valid("2026-12-02T10:00:00.000Z", { prover_verified: true }) });

    // Reviews alone without prover_verified or decision earn nothing; prover_verified with <2 reviews earns nothing.
    expect(objectPoints(emptyRepo({ nodes: [prf], reviews: two("PRF-000001") }), ctx(), pp, { pointsLocked: () => 1200 })).toEqual([]);
    expect(objectPoints(emptyRepo({ nodes: [prf], reviews: [objReview("PRF-000001", 8)] }), des, pp, { pointsLocked: () => 1200 })).toEqual([]);

    // prover_verified + statement_check_quorum (2) pays locked points split across authors.
    const lockedPaid = objectPoints(emptyRepo({ nodes: [prf], reviews: two("PRF-000001", "2026-12-03") }), des, pp, { pointsLocked: () => 1200 });
    expect(of(lockedPaid)).toEqual([
      [10, "proof-accepted", "PRF-000001", 600],
      [11, "proof-accepted", "PRF-000001", 600],
    ]);

    // Without a lock (by-outcome), pays deliverable_range[0] (300 in pp) split across authors.
    const unlockedPaid = objectPoints(emptyRepo({ nodes: [prf], reviews: two("PRF-000001", "2026-12-03") }), des, pp, { pointsLocked: () => null });
    expect(of(unlockedPaid)).toEqual([
      [10, "proof-accepted", "PRF-000001", 150],
      [11, "proof-accepted", "PRF-000001", 150],
    ]);

    // Accepting maintainer decision pays even without prover_verified designation; rejected decision blocks payout.
    const acceptedDec = decisionRec("PRF-000001", { outcome: "accepted", created: "2026-12-04" });
    expect(of(objectPoints(emptyRepo({ nodes: [prf], decisions: [acceptedDec] }), ctx(), pp, { pointsLocked: () => 800 }))).toEqual([
      [10, "proof-accepted", "PRF-000001", 400],
      [11, "proof-accepted", "PRF-000001", 400],
    ]);
    const rejectedDec = decisionRec("PRF-000001", { outcome: "rejected", created: "2026-12-04" });
    expect(objectPoints(emptyRepo({ nodes: [prf], reviews: two("PRF-000001"), decisions: [rejectedDec] }), des, pp, { pointsLocked: () => 800 })).toEqual([]);

    // Deprecated proof earns nothing.
    const depPrf = node("proofs/registry/PRF-000002.md", "PRF-000002", "proof", { deprecated: true });
    expect(objectPoints(emptyRepo({ nodes: [depPrf], decisions: [decisionRec("PRF-000002", { outcome: "accepted" })] }), ctx(), pp, { pointsLocked: () => 800 })).toEqual([]);
  });
});
