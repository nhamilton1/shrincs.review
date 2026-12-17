// Issue #56650: the shared snapshot reader distinguishes an absent legacy field from a present resolved map,
// validates malformed maps and timestamps once, and gives O(1) lookups for the site's derive context.
import { describe, expect, it } from "vitest";
import { reviewRecordedAtFromSnapshot, reviewRecordedAtProblems } from "../src/snapshot.ts";

describe("review_recorded_at snapshot reader", () => {
  it("treats an absent field as legacy and leaves fallback to the caller", () => {
    expect(reviewRecordedAtFromSnapshot({})).toBeUndefined();
    expect(reviewRecordedAtProblems({})).toEqual([]);
  });

  it("treats a present empty map as authoritative with no entries", () => {
    const lookup = reviewRecordedAtFromSnapshot({ review_recorded_at: {} });
    expect(lookup).toBeTypeOf("function");
    expect(lookup?.("REV-000912")).toBeUndefined();
    expect(reviewRecordedAtProblems({ review_recorded_at: {} })).toEqual([]);
  });

  it("accepts ISO timestamps and looks up only own entries", () => {
    const snapshot = {
      review_recorded_at: {
        "REV-000912": "2026-12-15T14:00:00Z",
        "REV-000913": "2026-12-15T14:00:00.000Z",
        "REV-000914": "2026-12-15T14:00:00.123Z",
        "REV-000915": "2026-12-15T16:00:00+02:00",
      },
    };
    const lookup = reviewRecordedAtFromSnapshot(snapshot)!;
    expect(lookup("REV-000912")).toBe("2026-12-15T14:00:00Z");
    expect(lookup("REV-000913")).toBe("2026-12-15T14:00:00.000Z");
    expect(lookup("REV-000914")).toBe("2026-12-15T14:00:00.123Z");
    expect(lookup("REV-000915")).toBe("2026-12-15T16:00:00+02:00");
    expect(lookup("REV-999999")).toBeUndefined();
    expect(lookup("toString")).toBeUndefined();
    expect(reviewRecordedAtProblems(snapshot)).toEqual([]);
  });

  it.each([
    ["array", []],
    ["null", null],
    ["string", "REV-000912"],
    ["number", 1],
    ["boolean", true],
  ])("rejects a present non-object map (%s)", (_name, value) => {
    const snapshot = { review_recorded_at: value };
    expect(() => reviewRecordedAtFromSnapshot(snapshot)).toThrow(/review_recorded_at/);
    expect(reviewRecordedAtProblems(snapshot)).toEqual(["review_recorded_at is not an object"]);
  });

  it.each([
    ["date only", "2026-12-15"],
    ["missing timezone", "2026-12-15T14:00:00"],
    ["not a time", "yesterday"],
    ["empty", ""],
    ["non-string", 14],
    ["null entry", null],
    ["rolled-over date", "2026-02-30T14:00:00Z"],
    ["invalid hour", "2026-12-15T24:00:00Z"],
    ["invalid offset", "2026-12-15T14:00:00+24:00"],
  ])("rejects a malformed timestamp value (%s)", (_name, value) => {
    const snapshot = { review_recorded_at: { "REV-000912": value } };
    expect(() => reviewRecordedAtFromSnapshot(snapshot)).toThrow(/REV-000912/);
    expect(reviewRecordedAtProblems(snapshot)).toHaveLength(1);
  });

  it("rejects an empty review ID", () => {
    const snapshot = { review_recorded_at: { "": "2026-12-15T14:00:00Z" } };
    expect(() => reviewRecordedAtFromSnapshot(snapshot)).toThrow(/empty review ID/);
    expect(reviewRecordedAtProblems(snapshot)).toHaveLength(1);
  });
});
