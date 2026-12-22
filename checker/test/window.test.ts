// The active task window (ADR 0041, policy/dispatch.yaml `active_window`): the policy reader and the promotion order.
import { describe, expect, it } from "vitest";
import { DEFAULT_WINDOW_POLICY, loadPolicy, pickPromotions, windowArea, windowPolicy, type Policy, type WindowCandidate } from "../src/index.ts";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..", "..");
const c = (id: string, priority: number, area: string, since = "2026-12-01T00:00:00.000Z"): WindowCandidate => ({ id, priority, area, since });

describe("windowPolicy", () => {
  const policy = loadPolicy(ROOT);

  it("reads the shipped block (dispatch-17)", () => {
    expect(policy.dispatch.version).toBe("dispatch-17");
    expect(windowPolicy(policy)).toEqual({
      enabled: true, size: 1000, refill_below: 500, kinds: ["lead-research"], check_interval_seconds: 15,
      stratum_weights: { "core-protocol": 50, "core-consensus": 22, "core-node": 18, "auxiliary-apps": 10 },
    });
  });

  it("is off without the block, and never windows a review kind", () => {
    const without = { dispatch: { version: "dispatch-5" }, leases: policy.leases } as unknown as Policy;
    expect(windowPolicy(without)).toEqual({ ...DEFAULT_WINDOW_POLICY, enabled: false });
    const review = policy.leases.review_kinds[0] as string;
    const p = { dispatch: { version: "x", active_window: { enabled: true, size: 10, refill_below: 4, kinds: [review, "lead-research", review] } }, leases: policy.leases } as unknown as Policy;
    expect(windowPolicy(p).kinds).toEqual(["lead-research"]);
    const onlyReview = { dispatch: { version: "x", active_window: { enabled: true, size: 10, refill_below: 4, kinds: [review] } }, leases: policy.leases } as unknown as Policy;
    expect(windowPolicy(onlyReview).enabled).toBe(false);
  });

  it("replaces unusable numbers and keeps refill_below at or under size", () => {
    const p = (w: Record<string, unknown>) => windowPolicy({ dispatch: { version: "x", active_window: { enabled: true, kinds: ["lead-research"], ...w } }, leases: policy.leases } as unknown as Policy);
    expect(p({ size: 0, refill_below: -1 })).toMatchObject({ size: 500, refill_below: 300 });
    expect(p({ size: 20, refill_below: 50 })).toMatchObject({ size: 20, refill_below: 20 });
    expect(p({ size: 20 })).toMatchObject({ size: 20, refill_below: 20 });
    expect(p({ size: 2.5, refill_below: "3" })).toMatchObject({ size: 500, refill_below: 300 });
  });
});

describe("pickPromotions", () => {
  it("takes the highest priority first, then the oldest, then the lowest ID", () => {
    const picked = pickPromotions([
      c("T-low", 50, "a"), c("T-new", 90, "b", "2026-12-05T00:00:00.000Z"), c("T-old", 90, "c", "2026-12-02T00:00:00.000Z"), c("T-b", 70, "d"), c("T-a", 70, "e"),
    ], 4);
    expect(picked).toEqual(["T-old", "T-new", "T-a", "T-b"]);
  });

  it("never takes a lower priority while a higher one is left, whatever the areas", () => {
    const high = Array.from({ length: 6 }, (_, i) => c(`H${i}`, 90, "crowded"));
    const picked = pickPromotions([...high, c("L0", 50, "empty-area")], 6, new Map([["crowded", 100]]));
    expect(picked).toEqual(["H0", "H1", "H2", "H3", "H4", "H5"]);
  });

  it("spreads one priority over areas instead of taking them all from the first", () => {
    const cands = [
      ...Array.from({ length: 10 }, (_, i) => c(`A${i}`, 66, "SPC-a")),
      ...Array.from({ length: 3 }, (_, i) => c(`B${i}`, 66, "SPC-b")),
      ...Array.from({ length: 3 }, (_, i) => c(`C${i}`, 66, "SPC-c")),
    ];
    const picked = pickPromotions(cands, 6);
    expect(picked).toEqual(["A0", "B0", "C0", "A1", "B1", "C1"]);
    // Plain priority-then-age order would have been six tasks of one area.
    expect(picked).not.toEqual(["A0", "A1", "A2", "A3", "A4", "A5"]);
  });

  it("counts what is already on offer, so a crowded area waits", () => {
    const cands = [c("A0", 66, "SPC-a"), c("A1", 66, "SPC-a"), c("B0", 66, "SPC-b"), c("B1", 66, "SPC-b"), c("B2", 66, "SPC-b")];
    expect(pickPromotions(cands, 3, new Map([["SPC-a", 2]]))).toEqual(["B0", "B1", "A0"]);
  });

  it("returns at most `need`, all it has when fewer, and nothing for no need", () => {
    const cands = [c("A0", 1, "x"), c("A1", 1, "y")];
    expect(pickPromotions(cands, 5)).toEqual(["A0", "A1"]);
    expect(pickPromotions(cands, 0)).toEqual([]);
    expect(pickPromotions([], 3)).toEqual([]);
  });

  it("gives the same answer for the same input in any order", () => {
    const cands = [c("A0", 66, "a"), c("B0", 66, "b"), c("A1", 66, "a"), c("C0", 70, "c"), c("B1", 66, "b")];
    expect(pickPromotions([...cands].reverse(), 4)).toEqual(pickPromotions(cands, 4));
  });

  it("within auxiliary-apps at one priority, promotes Bitcoin core libraries (net-wallet, net-miniscript) before third-party auxiliary crates", () => {
    const cands = [
      c("T-rue-1", 60, "IMP-impl-rue", "2026-12-01T00:00:00.000Z"),
      c("T-chia-1", 60, "COD-impl-chialisp-vm", "2026-12-01T00:00:00.000Z"),
      c("T-bdk-1", 60, "COD-net-wallet-psbt", "2026-12-02T00:00:00.000Z"),
      c("T-mini-1", 60, "IMP-net-miniscript", "2026-12-02T00:00:00.000Z"),
      c("T-bdk-2", 60, "IMP-net-wallet", "2026-12-03T00:00:00.000Z"),
    ];
    expect(pickPromotions(cands, 4, new Map(), {
      stratumWeights: { "auxiliary-apps": 10 },
      strataPolicy: loadPolicy(ROOT).strata,
    })).toEqual(["T-bdk-1", "T-mini-1", "T-bdk-2", "T-chia-1"]);
  });

  it("windowArea is the first target", () => {
    expect(windowArea(["SPC-x", "TVS-000001"])).toBe("SPC-x");
    expect(windowArea([])).toBe("");
    expect(windowArea("SPC-x")).toBe("");
  });
});
