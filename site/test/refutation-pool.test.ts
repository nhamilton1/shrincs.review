// Issue #56654: the leaderboard's object-refutation text must present 1.50/3.00 as base rates before
// mission multipliers and explain the shared, penalty-capped refuter pool, matching settlement.
// Fixtures mirror checker/test/points-overhaul.test.ts: two refuters on a rejected Core GRV- earn 225 cp
// each (1.50 * 1.5x), while six pile-on refuters share the 450 cp penalty cap and earn 75 cp each.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  OBJECT_REJECTED_EVENT,
  OBJECT_REVIEW_MATCHED_EVENT,
  OBJECT_REVIEW_MISMATCHED_EVENT,
  objectPoints,
  type GraveyardFrontMatter,
  type PointsPolicy,
  type RecordFile,
  type ReviewFrontMatter,
} from "@shrincs/checker";
import { common, ctx, emptyRepo, policy, rec, reviewRec } from "../../checker/test/fixtures.ts";

const pp = policy.points as unknown as PointsPolicy;
const formatPoints = (cp: number) => {
  const sign = cp < 0 ? "−" : "";
  const abs = Math.abs(cp);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};

let reviewSeq = 0;
const objReview = (
  subject: string,
  reviewer: number,
  verdict: "valid" | "invalid" | "not-reproducible",
  created = "2026-12-05",
): RecordFile<ReviewFrontMatter> => {
  const base = reviewRec(subject, reviewer, verdict as never).data;
  const id = `REV-7${String(++reviewSeq).padStart(5, "0")}`;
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

const refuteAwards = (drafts: { event: string; person: number; centipoints: number }[]) =>
  drafts
    .filter((d) => d.event === OBJECT_REVIEW_MATCHED_EVENT)
    .map((d) => [d.person, d.centipoints]);

const INDEX_PATH = resolve(import.meta.dirname, "../src/pages/leaderboards/index.astro");
const index = readFileSync(INDEX_PATH, "utf8");

/** Plain-text rendering of the object-refutation sentence in the "What scores" note. */
function renderedObjectRefutation(): string {
  const start = index.indexOf("A review that matches the outcome of a graph node or deliverable");
  if (start < 0) throw new Error("object-review sentence not found in leaderboards/index.astro");
  const tail = index.slice(start);
  const end = tail.indexOf("Accepted null results");
  if (end < 0) throw new Error("end of object-review sentence not found in leaderboards/index.astro");
  const raw = tail.slice(0, end);

  // Policy-backed numbers for the page's local constants and direct formatPoints calls.
  const values: Record<string, number> = {
    objectReview: pp.review_matched_object ?? 0,
    deliverableReview: pp.review_matched_deliverable ?? pp.review_matched_object ?? 0,
    objectRefuteBounty: pp.review_matched_object_refute ?? 0,
    deliverableRefuteBounty: pp.review_matched_deliverable_refute ?? 0,
  };
  for (const m of index.matchAll(/const\s+(\w+)\s*=\s*credit\(policy\.points\.(\w+)\)/g)) {
    const value = (policy.points as unknown as Record<string, unknown>)[m[2]!];
    if (typeof value === "number") values[m[1]!] = value;
  }
  let text = raw.replace(/\{formatPoints\((\w+)\)\}/g, (_, name: string) =>
    typeof values[name] === "number" ? formatPoints(values[name]!) : formatPoints(Number.NaN),
  );
  text = text.replace(/\b\w+ !== null &&/g, " ");
  text = text.replace(/<[^>]*>/g, " ");
  text = text.replace(/[{}]/g, " ");
  text = text.replace(/&amp;/g, "&").replace(/&nbsp;/g, " ");
  return text.replace(/\s+/g, " ").trim();
}

describe("leaderboard object-refutation examples match the shared pool policy", () => {
  it("renders the policy's 0.25/0.75 review rates and 1.50/3.00 refutation base rates", () => {
    expect(pp.review_matched_object).toBe(25);
    expect(pp.review_matched_deliverable).toBe(75);
    expect(pp.review_matched_object_refute).toBe(150);
    expect(pp.review_matched_deliverable_refute).toBe(300);
    const rendered = renderedObjectRefutation();
    expect(rendered).toContain(formatPoints(25));
    expect(rendered).toContain(formatPoints(75));
    expect(rendered).toContain(formatPoints(150));
    expect(rendered).toContain(formatPoints(300));
  });

  it("two refuters on a rejected Core graveyard record each earn 2.25 points, not the 1.50-point base rate", () => {
    const rejected = grv("GRV-000999", { authors: [7], targets: ["SPC-fxmss"], created: "2026-12-10" });
    const drafts = objectPoints(
      emptyRepo({
        graveyard: [rejected],
        reviews: [
          objReview("GRV-000999", 8, "invalid"),
          objReview("GRV-000999", 9, "not-reproducible"),
          objReview("GRV-000999", 10, "valid"),
        ],
      }),
      ctx(),
      pp,
    );
    expect(drafts.find((d) => d.event === OBJECT_REJECTED_EVENT)?.centipoints).toBe(-450);
    expect(drafts.find((d) => d.event === OBJECT_REVIEW_MISMATCHED_EVENT)?.centipoints).toBe(-75);
    expect(refuteAwards(drafts)).toEqual([
      [8, 225],
      [9, 225],
    ]);
    expect(formatPoints(pp.review_matched_object_refute!)).toBe("1.50");
    expect(formatPoints(225)).toBe("2.25");
  });

  it("six pile-on refuters share the 450 cp penalty cap and earn 75 cp each, not 2.25 or 1.50 points", () => {
    const rejected = grv("GRV-000950", { authors: [7], targets: ["SPC-fxmss"], created: "2026-12-10" });
    const drafts = objectPoints(
      emptyRepo({
        graveyard: [rejected],
        reviews: [21, 22, 23, 24, 25, 26].map((r) => objReview("GRV-000950", r, "invalid")),
      }),
      ctx(),
      pp,
    );
    expect(refuteAwards(drafts)).toEqual([
      [21, 75],
      [22, 75],
      [23, 75],
      [24, 75],
      [25, 75],
      [26, 75],
    ]);
    const matched = drafts.filter((d) => d.subject === "GRV-000950" && d.event === OBJECT_REVIEW_MATCHED_EVENT);
    expect(matched.reduce((sum, d) => sum + d.centipoints, 0)).toBe(450);
    expect(drafts.filter((d) => d.subject === "GRV-000950").reduce((sum, d) => sum + d.centipoints, 0)).toBeLessThanOrEqual(0);
    expect(formatPoints(75)).toBe("0.75");
  });

  it("requires base-rate, mission-multiplier and shared penalty-capped pool caveats in the rendered copy", () => {
    const rendered = renderedObjectRefutation();
    // 1.50 and 3.00 are base rates, not guaranteed individual payouts.
    expect(rendered).toMatch(/\bbase\b/i);
    // Mission weighting scales the per-refuter base rate (with a floor on non-Core tiers).
    expect(rendered).toMatch(/\bmission\b/i);
    expect(rendered).toMatch(/\bmultiplier|\bmultipliers|\bmultiplied|\bmultiplying|\bweight(?:ing|ed|s)?|\bscal(?:ed|es|ing)?\b/i);
    // All counted refuters share one pool capped by the rejected submission's penalty and split it.
    expect(rendered).toMatch(/\bpool\b/i);
    expect(rendered).toMatch(/\b(?:shared|capped|cap|limited|limit)\b/i);
    expect(rendered).toMatch(/\b(?:split|share[ds]?|equally)\b/i);
    expect(rendered).toMatch(/\bpenalt(?:y|ies)\b/i);
    expect(rendered).toMatch(/\bmismatched\b/i);
    expect(rendered).toMatch(/\brefut(?:er|ers|al|als|ation|ations|ing|ed)\b/i);
    // Pair-cap and linked-account rules can withhold a refuter's share without redistributing it.
    expect(rendered).toMatch(/\bpair\b/i);
    expect(rendered).toMatch(/\blinked\b/i);
    expect(rendered).toMatch(/\bwithhold\b|\bnot redistributed\b|\bwithout redistributing\b/i);
  });
});
