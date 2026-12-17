// Regression for #56707: decimal co-author weights must preserve exact half-centipoint
// residuals and earlier-author tie order in splitHalfEven (ADR-1004).
import { describe, expect, it } from "vitest";
import { splitHalfEven } from "../src/points.ts";

const sum = (parts: number[]): number => parts.reduce((a, b) => a + b, 0);

describe("decimal ties in splitHalfEven (#56707)", () => {
  it("gives exact half-centipoint ties to the earlier author for both residual directions", () => {
    // 75 cp at 18% / 82%: half-even starts at [14, 62], so subtract 1 from the earlier author.
    expect(splitHalfEven(75, [0.18, 0.82])).toEqual([13, 62]);
    expect(splitHalfEven(75, [18, 82])).toEqual([13, 62]);
    // 75 cp at 86% / 14%: half-even starts at [64, 10], so add 1 to the earlier author.
    expect(splitHalfEven(75, [0.86, 0.14])).toEqual([65, 10]);
    expect(splitHalfEven(75, [86, 14])).toEqual([65, 10]);
    expect(splitHalfEven(75, [0, 0.18, 0.82])).toEqual([0, 13, 62]);
    expect(splitHalfEven(75, [0.18, 0.82, 0])).toEqual([13, 62, 0]);
    expect(splitHalfEven(75, [1.8e-8, 8.2e-8])).toEqual([13, 62]);
    // Residual-free decimals keep their exact shares.
    expect(splitHalfEven(100, [0.18, 0.82])).toEqual([18, 82]);
  });

  it("rounds initial shares half-even before assigning residuals", () => {
    // Raw shares 2.5 and 2.5 round to 2 each (even), leaving +1 for the earlier author.
    expect(splitHalfEven(5, [1, 1])).toEqual([3, 2]);
    // Raw shares 3.5 and 3.5 round to 4 each (even), leaving -1 for the earlier author.
    expect(splitHalfEven(7, [1, 1])).toEqual([3, 4]);
    expect(splitHalfEven(10, [1, 1, 1, 1])).toEqual([3, 3, 2, 2]);
    // Raw shares 0.5 round to 0, not 1.
    expect(splitHalfEven(1, [0.5, 0.5])).toEqual([1, 0]);
    expect(splitHalfEven(-1, [0.5, 0.5])).toEqual([-1, 0]);
    expect(splitHalfEven(-5, [1, 1])).toEqual([-3, -2]);
    expect(splitHalfEven(-7, [1, 1])).toEqual([-3, -4]);
  });

  it("keeps the same tie order and conservation for signed allocations", () => {
    expect(splitHalfEven(-2, [0.05, 0.32, 0.32, 0.31])).toEqual([0, -1, -1, 0]);
    expect(splitHalfEven(-75, [0.18, 0.82])).toEqual([-13, -62]);
    expect(splitHalfEven(-75, [18, 82])).toEqual([-13, -62]);
    expect(splitHalfEven(-75, [0.86, 0.14])).toEqual([-65, -10]);
    expect(splitHalfEven(-75, [86, 14])).toEqual([-65, -10]);
    expect(splitHalfEven(-75, [0, 0.18, 0.82])).toEqual([0, -13, -62]);
    for (const total of [75, -75, 3, -3, 5, -5]) {
      expect(sum(splitHalfEven(total, [0.18, 0.82]))).toBe(total);
    }
    for (const parts of [splitHalfEven(-1, [0.5, 0.5]), splitHalfEven(-75, [0.18, 0.82, 0])]) {
      expect(parts.some((part) => Object.is(part, -0))).toBe(false);
    }
    // Extreme scales stay conserved through the existing fallback ordering.
    expect(sum(splitHalfEven(5, [1, 1, 1e-90]))).toBe(5);
    expect(sum(splitHalfEven(-5, [1, 1, 1e-90]))).toBe(-5);
  });

  it("mirrors signed splits when a positive-weight integral share has zero remainder", () => {
    expect(splitHalfEven(5, [1, 1, 8])).toEqual([1, 0, 4]);
    expect(splitHalfEven(-5, [1, 1, 8])).toEqual([-1, 0, -4]);
    expect(splitHalfEven(5, [0.1, 0.1, 0.8])).toEqual([1, 0, 4]);
    expect(splitHalfEven(-5, [0.1, 0.1, 0.8])).toEqual([-1, 0, -4]);
    // 15 arrives from the other residual direction; the negative still mirrors the positive.
    expect(splitHalfEven(15, [1, 1, 8])).toEqual([2, 2, 11]);
    expect(splitHalfEven(-15, [1, 1, 8])).toEqual([-2, -2, -11]);
    expect(splitHalfEven(15, [0.1, 0.1, 0.8])).toEqual([2, 2, 11]);
    expect(splitHalfEven(-15, [0.1, 0.1, 0.8])).toEqual([-2, -2, -11]);
  });

  it("keeps zero-weight shares at zero and orders unequal remainders by size", () => {
    expect(splitHalfEven(75, [0, 0.18, 0.82, 0])).toEqual([0, 13, 62, 0]);
    expect(splitHalfEven(-75, [0, 0.18, 0.82, 0])).toEqual([0, -13, -62, 0]);
    expect(splitHalfEven(75, [0.18, 0, 0.82])).toEqual([13, 0, 62]);
    expect(splitHalfEven(-75, [0.18, 0.82, 0])).toEqual([-13, -62, 0]);
    expect(splitHalfEven(75, [0, 0, 0])).toEqual([0, 0, 0]);
    expect(splitHalfEven(-75, [0, 0])).toEqual([0, 0]);
    expect(splitHalfEven(0, [0.18, 0.82])).toEqual([0, 0]);
    // Unequal remainders: subtract from the smallest / add to the largest.
    expect(splitHalfEven(11, [1, 2, 3])).toEqual([2, 4, 5]);
    expect(splitHalfEven(11, [0.1, 0.2, 0.3])).toEqual([2, 4, 5]);
    expect(splitHalfEven(101, [0.18, 0.32, 0.5])).toEqual([18, 32, 51]);
    expect(splitHalfEven(101, [18, 32, 50])).toEqual([18, 32, 51]);
  });

  it("breaks multi-author ties by earlier author order", () => {
    expect(splitHalfEven(1, [0.333333333333, 0.333333333334, 0.333333333333])).toEqual([0, 1, 0]);
    expect(splitHalfEven(-1, [0.333333333333, 0.333333333334, 0.333333333333])).toEqual([0, -1, 0]);
    expect(splitHalfEven(1, [0.5, 0.5])).toEqual([1, 0]);
    expect(splitHalfEven(-1, [0.5, 0.5])).toEqual([-1, 0]);
  });

  it("bounds the exact path and retains fallback ordering and conservation", () => {
    // Relative decimal scales beyond the checked 128-bit range use the existing ordering.
    expect(splitHalfEven(5, [1, 1, 1e-90])).toEqual([3, 2, 0]);
    expect(splitHalfEven(-5, [1, 1, 1e-90])).toEqual([-3, -2, 0]);
    expect(splitHalfEven(5, [1e-90, 1, 1])).toEqual([0, 3, 2]);
    expect(splitHalfEven(-5, [1e-90, 1, 1])).toEqual([0, -3, -2]);
    expect(splitHalfEven(5, [1, 1, 1e-40])).toEqual([3, 2, 0]);
    expect(splitHalfEven(-5, [1, 1, 1e-40])).toEqual([-3, -2, 0]);
    // Totals outside the safe integer range also fall back while conserving the total.
    const unsafe = 2 ** 53;
    expect(splitHalfEven(unsafe, [0.18, 0.82])).toEqual([1621295865853379, 7385903388887613]);
    expect(splitHalfEven(-unsafe, [0.18, 0.82])).toEqual([-1621295865853378, -7385903388887614]);
    expect(sum(splitHalfEven(unsafe, [0.18, 0.82]))).toBe(unsafe);
    expect(sum(splitHalfEven(-unsafe, [0.18, 0.82]))).toBe(-unsafe);
  });

  it("matches decimal and scaled integer weights for every half-centipoint pair", () => {
    let cases = 0;
    let changed = 0;
    for (let n = 1; n <= 240; n++) {
      for (let a = 1; a < 100; a++) {
        if ((n * a) % 100 !== 50) continue;
        cases++;
        const scaled = [a, 100 - a];
        const decimal = [a / 100, (100 - a) / 100];
        const positive = splitHalfEven(n, scaled);
        const positiveDecimal = splitHalfEven(n, decimal);
        const negative = splitHalfEven(-n, scaled);
        const negativeDecimal = splitHalfEven(-n, decimal);
        if (positive.some((part, i) => part !== positiveDecimal[i])) changed++;
        expect(positive).toEqual(positiveDecimal);
        expect(negative).toEqual(negativeDecimal);
        expect(negative).toEqual(positive.map((part) => (part === 0 ? 0 : -part)));
        expect(sum(positive)).toBe(n);
        expect(sum(negative)).toBe(-n);
      }
    }
    expect(cases).toBe(612);
    expect(changed).toBe(0);
  });
});
