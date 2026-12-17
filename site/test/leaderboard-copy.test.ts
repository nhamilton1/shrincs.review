// Issue #56735: the leaderboard multiplier copy and cost-basis chart must include every active mission tier
// (including deprioritized 0.05x), and the refutation-penalty wording must name the charged submitter and the
// trivial Low/Info exception. The velocity, historical ADR and pair-cap copy is checked against telemetry,
// ADR 1004 and the checker/policy sources.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { SnapshotLedgerEntry } from "@shrincs/checker";
import {
  VELOCITY_FLOOR_DAYS_BY_ITEMS,
  VELOCITY_MIN_HOURS,
  VELOCITY_MIN_ITEMS,
  computePersonVelocity,
} from "../src/lib/leaderboard-telemetry.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const index = read("site/src/pages/leaderboards/index.astro");
const costBasis = read("site/src/components/CostBasisVisual.astro");
const points = parse(read("policy/points.yaml")) as {
  mission_multipliers: Record<string, number>;
  review_matched_trivial?: number;
  pair_cap_per_30d: number;
  base_refute_rate: Record<string, number>;
  fact_check_overturn_bonus: Record<string, number>;
};

describe("leaderboard copy matches the active points policy", () => {
  it("uses the policy's full multiplier map, including 0.05x deprioritized", () => {
    const multipliers = points.mission_multipliers;
    expect(multipliers.deprioritized).toBe(0.05);
    expect(`${multipliers.deprioritized.toFixed(2)}x`).toBe("0.05x");
    for (const tier of Object.keys(multipliers)) {
      expect(index, `index.astro descriptor for ${tier}`).toContain(`"${tier}":`);
      expect(costBasis, `CostBasisVisual.astro descriptor for ${tier}`).toContain(`"${tier}":`);
    }
  });

  it("derives every displayed multiplier from policy instead of a stale hardcoded list", () => {
    expect(index).toContain("policy.points.mission_multipliers?.[tier]");
    expect(index).toContain("MISSION_TIERS.flatMap");
    expect(index).toContain("${value.toFixed(2)}x");
    expect(index).not.toContain("inventory-only pins (0.35x)");

    expect(costBasis).toContain("MISSION_TIERS");
    expect(costBasis).toContain("pts.mission_multipliers");
    expect(costBasis).toContain("aria-label={s2AriaLabel}");
    expect(costBasis).toContain("lowestMultRow?.mult");
    expect(costBasis).not.toContain("from 0.35x inventory-only");
    for (const tier of Object.keys(points.mission_multipliers)) {
      expect(costBasis, `CostBasis facts value for ${tier}`).toContain(`multText("${tier}")`);
    }
  });

  it("labels the accessible multiplier chart from the policy's lowest tier to the peak", () => {
    expect(costBasis).toContain("const s2AriaLabel = `Mission perimeter multipliers from ${(lowestMultRow?.mult ?? 0).toFixed(2)}x");
    expect(costBasis).toContain("up to ${topMult.toFixed(2)}x consensus and ${peakMult.toFixed(2)}x soft-fork blockers`;");
    expect(costBasis).toContain(".sort((a, b) => b.mult - a.mult || a.order - b.order)");
    expect(costBasis).toContain("const lowestMultRow = stage2Rows[stage2Rows.length - 1];");
    expect(costBasis).not.toMatch(/aria-label="[^"]*0\.35x/);
  });

  it("states that only the submitter pays finding refutations and rejected-object penalties", () => {
    expect(index).toContain("only the submitter (the first author, tied to the PR author) pays the penalty at the claimed severity");
    expect(index).toContain("co-authors are never charged");
    expect(index).toContain("Only the submitter (first author) of the rejected object loses points, never co-authors");
    expect(costBasis).toContain("Only the submitter (first author) pays a refutation or rejected-object penalty");
    expect(costBasis).toContain("co-authors share awards only");
    expect(costBasis).toContain("(submitter −{objRejectMin}..−{objRejectMax})");
  });

  it("states the trivial Low/Informational exception with the policy's flat review credit", () => {
    const trivial = points.review_matched_trivial ?? 50;
    expect(trivial).toBe(50);
    expect(index).toContain("policy.points.review_matched_trivial");
    expect(index).toContain("Low and Informational claims closed as trivial");
    expect(index).toContain("the finder loses nothing, and each counted trivial review earns a flat {trivialReviewCredit} cp");
    expect(index).toContain("Medium and higher claims still pay the standard refutation penalty");

    expect(costBasis).toContain("pts.review_matched_trivial");
    expect(costBasis).toContain("Low/Info claims closed as trivial cost the finder 0");
    expect(costBasis).toContain("pay each counted trivial review");
    expect(costBasis).toContain("Medium+ still pays the standard penalty");
    expect(costBasis).toContain("{trivialCredit} cp");
  });
});

describe("leaderboard copy matches velocity, ADR 1004 and pair-cap sources", () => {
  it("explains velocity qualification, the six-hour floor and the joined fallback from telemetry", () => {
    expect(VELOCITY_MIN_HOURS).toBe(24);
    expect(VELOCITY_MIN_ITEMS).toBe(10);
    expect(VELOCITY_FLOOR_DAYS_BY_ITEMS).toBe(0.25);
    expect(index).toContain("VELOCITY_FLOOR_DAYS_BY_ITEMS");
    expect(index).toContain("const velocityFloorHours = VELOCITY_FLOOR_DAYS_BY_ITEMS * 24;");
    expect(index).toContain("first positive non-reversal ledger credit");
    expect(index).toContain("falling back to their earliest ledger entry when they have none");
    expect(index).toContain("distinct event-and-subject pairs with a positive net balance");
    expect(index).toContain("at least {VELOCITY_MIN_HOURS} hours have elapsed or {VELOCITY_MIN_ITEMS} credited items have posted");
    expect(index).toContain("dividing by at least {velocityFloorHours} hours once {VELOCITY_MIN_ITEMS} items have posted and by at least one day otherwise");
  });

  it("matches the issue's velocity fixtures for the floor and the joined fallback", () => {
    const now = Date.parse("2026-12-14T20:00:00Z");
    const row = (seq: number, centipoints: number, at: string): SnapshotLedgerEntry => ({
      seq,
      person: 6,
      centipoints,
      event: centipoints > 0 ? "review-matched" : "finding-refuted",
      subject: `S${seq}`,
      policy_version: "points-11",
      at,
      agent: null,
      reverses: null,
    });
    const sprint = Array.from({ length: 10 }, (_, i) => row(i + 1, 100, new Date(now - 3_600_000).toISOString()));
    const sprintV = computePersonVelocity(sprint, new Map(sprint.map((r) => [r.seq, r])), now);
    expect(sprintV.velocityCpPerDay).toBe(4000);

    const debit = [row(1, -400, new Date(now - 24 * 3_600_000).toISOString())];
    const debitV = computePersonVelocity(debit, new Map(debit.map((r) => [r.seq, r])), now);
    expect(debitV.joinedDate).toBe("2026-12-13");
    expect(debitV.velocityCpPerDay).toBe(-400);
  });

  it("distinguishes historical ADR 1004 from current refuter-pool and per-author pair-cap sources", () => {
    const adr = read("docs/adr/1004-quotes-and-points-arithmetic.md");
    expect(adr).toContain("Refuter pool = `min(|penalty|, Q(claimed) × base_refute_rate)`, split equally; shares withheld by the pair cap or a link are not redistributed (sum stays ≤ 0).");
    expect(adr).toContain("Pair cap and linked-people checks key on the finder (`authors[0]`) for the cap");
    expect(points.pair_cap_per_30d).toBe(3);
    expect(points.base_refute_rate.low).toBe(200);
    expect(points.fact_check_overturn_bonus.low).toBe(100);

    const current = index.indexOf("data-score-current-rule");
    const historical = index.indexOf("data-score-historical-adr");
    expect(current).toBeGreaterThan(-1);
    expect(historical).toBeGreaterThan(current);
    const rule = index.slice(current, historical);
    expect(rule).toContain("mismatched-reviewer penalties");
    expect(rule).toContain("mission-scaled base refute rate");
    expect(rule).toContain("overturn bonus");
    expect(rule).toContain("split equally");
    expect(rule).toContain("not redistributed");
    expect(rule).toContain("{policy.points.pair_cap_per_30d}");
    expect(rule).toContain("per reviewer–author pair");
    expect(rule).toContain("every listed author, not only the first author");
    const hist = index.slice(historical);
    expect(hist).toContain("docs/adr/1004-quotes-and-points-arithmetic.md");
    expect(hist).toContain("min(|penalty|, Q(claimed) × base_refute_rate)");
    expect(hist).toContain("authors[0]");
  });
});
