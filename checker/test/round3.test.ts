// Round-3 regressions: refuted-finding penalty on the submitter only, null-result supersedes links, same-day
// withdrawal after refutation, server-recorded review times in the two-stage window, and linear plain-writing scans.
import { describe, expect, it } from "vitest";
import { deriveFinding, supersessions, type DeriveContext } from "../src/derive.ts";
import type { GraveyardFrontMatter } from "../src/model.ts";
import { parsePlainSections, plainWordCount } from "../src/plain-writing.ts";
import { findingPoints, type PointsPolicy } from "../src/points.ts";
import { bundle, common, ctx, decisionRec, emptyRepo, findingData, policy, rec, reviewRec } from "./fixtures.ts";

const pp = policy.points as unknown as PointsPolicy;
const F = "FND-000301";

describe("refuted finding penalty (points.ts)", () => {
  it("books the whole finding-refuted penalty on authors[0], even when co_finder_shares give it all to a co-author", () => {
    const f = findingData(F, { authors: [1, 5], co_finder_shares: { "1": 0, "5": 1 } });
    const b = bundle(f, [reviewRec(F, 2, "invalid"), reviewRec(F, 3, "invalid"), reviewRec(F, 4, "invalid")]);
    const o = deriveFinding(b, ctx());
    expect(o.state).toBe("refuted");
    const refuted = findingPoints(b, o, pp, { ctx: ctx() }).filter((e) => e.event === "finding-refuted");
    expect(refuted).toHaveLength(1);
    expect(refuted[0]?.person).toBe(1);
    expect(refuted[0]?.centipoints).toBeLessThan(0);
  });
});

describe("supersessions from auto-accepted null results (derive.ts)", () => {
  const grv = (id: string, extra: Record<string, unknown> = {}) =>
    rec(`graveyard/${id}.md`, { ...common(id, "graveyard", extra), kind: "null-result", subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y" } as unknown as GraveyardFrontMatter);
  const zeroRequired: DeriveContext = (() => {
    const base = ctx();
    return { ...base, policy: { ...base.policy, quorum: { ...base.policy.quorum, deliverables: { ...base.policy.quorum.deliverables, null_result_object_reviews_required: 0 } } } };
  })();
  const graveyard = [grv("GRV-000301"), grv("GRV-000302", { links: [{ type: "supersedes", target: "GRV-000301" }] })];
  const support = (i: number, reviewer: number) =>
    rec(`reviews/REV-30000${i}.md`, { ...reviewRec("GRV-000302", reviewer, "valid").data, id: `REV-30000${i}`, subject: "GRV-000302" });

  it("an auto-accepted null result with no reviews does not deprecate its supersedes target", () => {
    expect(supersessions(emptyRepo({ graveyard }), zeroRequired).has("GRV-000301")).toBe(false);
  });
  it("a maintainer accepting decision makes the link count", () => {
    const decisions = [decisionRec("GRV-000302", { outcome: "accepted" })];
    expect(supersessions(emptyRepo({ graveyard, decisions }), zeroRequired).get("GRV-000301")).toEqual(["GRV-000302"]);
  });
  it("the curated-node quorum of counted supporting reviews makes the link count", () => {
    const reviews = [support(1, 8), support(2, 9)];
    expect(supersessions(emptyRepo({ graveyard, reviews }), zeroRequired).get("GRV-000301")).toEqual(["GRV-000302"]);
    expect(supersessions(emptyRepo({ graveyard, reviews: [support(1, 8)] }), zeroRequired).has("GRV-000301")).toBe(false);
  });
});

describe("withdrawal after a same-day refutation (derive.ts)", () => {
  it("a date-only withdrawal on the day reviews refuted the finding leaves it refuted", () => {
    const reviews = [2, 3, 4].map((r, i) => reviewRec(F, r, "invalid", "medium", { created: `2026-12-03T0${i + 1}:00:00Z` }));
    const refuted = deriveFinding(bundle(findingData(F), reviews), ctx());
    expect(refuted.state).toBe("refuted");
    const withdrawal = rec(`findings/${F}/withdrawal.md`, { id: F, reason_code: "wrong-assumption", authors: [1], created: "2026-12-03" });
    const o = deriveFinding({ ...bundle(findingData(F), reviews), withdrawal }, ctx());
    expect(o.state).toBe("refuted");
  });
});

describe("two-stage designation window uses the server-recorded review time (derive.ts)", () => {
  const G = "FND-000302";
  const des = { object: G, verdict: "valid" as const, severity: "low" as const, duplicate_of: null, effect: "decides" as const, confirmed: false, at: "2026-12-15T01:00:00Z" };
  const reviews = () => [
    reviewRec(G, 2, "valid", "low", { created: "2026-12-15" }),
    reviewRec(G, 3, "valid", "low", { created: "2026-12-15" }),
    ...[4, 5, 6].map((r) => reviewRec(G, r, "invalid", "low", { created: "2026-12-16" })),
  ];
  const f = findingData(G, { claimed_severity: "low" });

  it("a future self-reported created does not count as post-designation when the server recorded it before des.at", () => {
    const c = ctx({}, { requireFinalAutoReview: true, designation: () => des, reviewRecordedAt: () => "2026-12-15T00:30:00Z" });
    const o = deriveFinding(bundle(f, reviews()), c);
    expect(o.state).toBe("accepted");
    expect(o.designation?.applied).toBe(true);
    expect(o.designation?.overturned).toBe(false);
  });
  it("control: reviews the server recorded after des.at do overturn the designation", () => {
    const c = ctx({}, { requireFinalAutoReview: true, designation: () => des, reviewRecordedAt: (_id, reviewer) => (reviewer >= 4 ? "2026-12-15T03:00:00Z" : "2026-12-15T00:30:00Z") });
    const o = deriveFinding(bundle(f, reviews()), c);
    expect(o.state).toBe("refuted");
    expect(o.designation?.overturned).toBe(true);
  });
});

describe("plain-writing scans are linear (plain-writing.ts)", () => {
  const inputs = ["## " + "?".repeat(60000) + "a", "[".repeat(60000)];
  for (const [i, s] of inputs.entries()) {
    it(`parsePlainSections and plainWordCount finish quickly on pathological input ${i + 1}`, () => {
      const t0 = performance.now();
      parsePlainSections(s);
      plainWordCount(s);
      expect(performance.now() - t0).toBeLessThan(200);
    });
  }
});
