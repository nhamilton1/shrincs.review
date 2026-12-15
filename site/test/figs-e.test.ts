// The numbers behind the four stateful-path figures of the primer (site/src/components/shrincs/figs-e-data.ts) and
// the places the size chart's labels are pinned to in CSS (site/src/styles/shrincs-figs.css).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FXMSS_HEIGHT, OTS_BYTES, SF_MAX, SF_MIN, SL_SIZE, balancedLeaf, fmt, headerBytes, indexBytes, indicator, pathBytes, sfSize,
  unbalancedLeaf, unbalancedSiblings, unbalancedSize,
} from "../src/components/shrincs/figs-e-data.ts";

const css = readFileSync(join(__dirname, "../src/styles/shrincs-figs.css"), "utf8");
const read = (file: string) => readFileSync(join(__dirname, "../src/components/shrincs", file), "utf8");
/** The percentage a class sets for `prop`, as written in the stylesheet. */
const pct = (cls: string, prop: string) => {
  const m = new RegExp(`\\.${cls} \\{[^}]*\\b${prop}: ([0-9.]+)%`).exec(css);
  if (!m) throw new Error(`no ${prop} percentage for .${cls}`);
  return Number(m[1]);
};

describe("stateful signature sizes", () => {
  it("reproduces the three sizes the specification prints", () => {
    expect(sfSize(1)).toBe(SF_MIN);
    expect(sfSize(FXMSS_HEIGHT)).toBe(SF_MAX);
    expect([SF_MIN, SF_MAX, SL_SIZE]).toEqual([548, 4619, 5777]);
    expect(OTS_BYTES).toBe(514);
  });
  it("is header + one-time signature + 16 bytes per level", () => {
    for (const d of [1, 2, 3, 8, 9, 64, 65, 255]) expect(sfSize(d)).toBe(headerBytes(d) + 514 + 16 * d);
    expect([1, 8, 9, 16, 17, 64, 65, 255].map(indexBytes)).toEqual([1, 1, 2, 2, 3, 8, 8, 8]);
    expect([headerBytes(1), headerBytes(255)]).toEqual([18, 25]);
    expect([pathBytes(1), pathBytes(255)]).toEqual([16, 4080]);
    expect([indicator(1), indicator(2), indicator(3), indicator(255)]).toEqual([254, 253, 252, 0]);
  });
  it("gives the sizes the figures print", () => {
    const at = [0, 1, 2, 3, 7, 8, 15, 19, 31, 63, 127, 254, 255];
    expect(at.map((c) => unbalancedSize(c, 255))).toEqual([548, 564, 580, 596, 660, 677, 789, 854, 1047, 1563, 2587, 4619, 4619]);
    expect([sfSize(8), sfSize(20)]).toEqual([660, 854]); // the two balanced depths
    expect(fmt(4619)).toBe("4,619");
  });
  it("grows by 16 bytes a counter, by 17 where the leaf index gains a byte, and not at all for the last leaf", () => {
    const sizes = Array.from({ length: 256 }, (_, c) => unbalancedSize(c, 255));
    const steps = sizes.slice(1).map((v, i) => v - sizes[i]!);
    expect(steps.flatMap((s, i) => (s === 17 ? [i + 1] : []))).toEqual([8, 16, 24, 32, 40, 48, 56]);
    expect(steps.filter((s) => s === 16)).toHaveLength(247);
    expect(steps.flatMap((s, i) => (s === 0 ? [i + 1] : []))).toEqual([255]);
    expect(Math.max(...sizes)).toBeLessThan(SL_SIZE);
  });
});

describe("which leaf a counter uses", () => {
  it("unbalanced: counter c takes the leaf at depth c + 1; the last counter takes the leaf beside it", () => {
    expect(unbalancedLeaf(0, 255)).toEqual({ index: 1, depth: 1 });
    expect(unbalancedLeaf(2, 255)).toEqual({ index: 1, depth: 3 });
    expect(unbalancedLeaf(254, 255)).toEqual({ index: 1, depth: 255 });
    expect(unbalancedLeaf(255, 255)).toEqual({ index: 0, depth: 255 });
    expect(unbalancedLeaf(256, 255)).toBeNull();
    expect(unbalancedLeaf(-1, 255)).toBeNull();
    // depth + 1 signatures: 32 at depth 31, 6 in the depth-5 drawing.
    expect(Array.from({ length: 40 }, (_, c) => unbalancedLeaf(c, 31)).filter(Boolean)).toHaveLength(32);
    expect(Array.from({ length: 40 }, (_, c) => unbalancedLeaf(c, 5)).filter(Boolean)).toHaveLength(6);
  });
  it("balanced: counter c takes leaf c, all at the tree's depth", () => {
    expect(balancedLeaf(0, 3)).toEqual({ index: 0, depth: 3 });
    expect(balancedLeaf(7, 3)).toEqual({ index: 7, depth: 3 });
    expect(balancedLeaf(8, 3)).toBeNull();
    expect(balancedLeaf(255, 8)).toEqual({ index: 255, depth: 8 });
    expect(balancedLeaf(256, 8)).toBeNull();
  });
  it("the sibling hashes of an unbalanced signature: one inner node, then every earlier leaf, deepest first", () => {
    expect(unbalancedSiblings(0, 255)).toEqual([{ kind: "inner", depth: 1 }]);
    expect(unbalancedSiblings(1, 255)).toEqual([{ kind: "inner", depth: 2 }, { kind: "leaf", counter: 0 }]);
    expect(unbalancedSiblings(2, 255)).toEqual([{ kind: "inner", depth: 3 }, { kind: "leaf", counter: 1 }, { kind: "leaf", counter: 0 }]);
    const last = unbalancedSiblings(255, 255), beforeLast = unbalancedSiblings(254, 255);
    expect(last).toHaveLength(255);
    expect(beforeLast).toHaveLength(255);
    // The two deepest leaves are each other's sibling; above them both lists are leaves 253 down to 0.
    expect(last[0]).toEqual({ kind: "leaf", counter: 254 });
    expect(beforeLast[0]).toEqual({ kind: "leaf", counter: 255 });
    expect(last.slice(1)).toEqual(beforeLast.slice(1));
    expect(last.slice(1).map((n) => (n.kind === "leaf" ? n.counter : -1))).toEqual(Array.from({ length: 254 }, (_, i) => 253 - i));
    for (const c of [0, 1, 2, 9, 100, 254, 255]) expect(unbalancedSiblings(c, 255)).toHaveLength(unbalancedLeaf(c, 255)!.depth);
  });
});

describe("the size chart's labels sit where the data is", () => {
  const Y_MAX = 6000, TREADS = 256;
  it("heights are shares of the 6,000-byte axis", () => {
    const want = { "fgr-at--sl": SL_SIZE, "fgr-at--umax": SF_MAX, "fgr-at--b20": sfSize(20), "fgr-at--b8": sfSize(8), "fgr-at--u0": SF_MIN };
    for (const [cls, bytes] of Object.entries(want)) expect(pct(cls, "bottom"), cls).toBeCloseTo((bytes / Y_MAX) * 100, 3);
  });
  it("marks sit in the middle of their counter's tread", () => {
    const want = { "fgr-x--first": 0, "fgr-x--cross": 7, "fgr-x--cross20": 19, "fgr-x--last": 255, "fgr-xt--64": 64, "fgr-xt--128": 128, "fgr-xt--192": 192 };
    for (const [cls, counter] of Object.entries(want)) expect(pct(cls, "left"), cls).toBeCloseTo(((counter + 0.5) / TREADS) * 100, 3);
    // The crossings the chart marks are real: the unbalanced size equals the balanced one there and exceeds it after.
    expect(unbalancedSize(7, 255)).toBe(sfSize(8));
    expect(unbalancedSize(8, 255)).toBeGreaterThan(sfSize(8));
    expect(unbalancedSize(19, 255)).toBe(sfSize(20));
    expect(unbalancedSize(20, 255)).toBeGreaterThan(sfSize(20));
  });
  it("the chart is drawn in data units, so the lines need no placing", () => {
    const src = read("FigGrowth.astro");
    expect(src).toContain("const Y_MAX = 6000;");
    expect(src).toContain("viewBox={`0 0 ${COUNTERS} ${Y_MAX}`} preserveAspectRatio=\"none\"");
  });
});

describe("the four components keep to the page's rules", () => {
  const files = ["FigStatefulWalk.astro", "FigShapes.astro", "FigGrowth.astro", "FigStateFlow.astro", "figs-e-data.ts"];
  it("no inline styles or scripts, and tokens only in the stylesheet", () => {
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toMatch(/\sstyle=|<style|<script|\son[a-z]+=/);
    }
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(|gradient\(|box-shadow|text-shadow/);
    // No red in these figures: a forgery is an ink ring.
    expect(css).not.toMatch(/--color-(bad|danger|error|critical|red)/);
  });
  it("does not use the words this page avoids", () => {
    // Assembled from pieces so that this file does not contain the first of them.
    const avoided = new RegExp([["quan", "tum"].join(""), `\\b${["p", "qc"].join("")}\\b`, "fallback", "emergency", "backup path", "private key", "unlimited", "\\bproven\\b"].join("|"), "i");
    for (const f of [...files]) {
      // Markup and frontmatter strings; the comment block of sources at the top of a component is not page text.
      const src = read(f).split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
      expect(src.match(avoided)?.[0], f).toBeUndefined();
    }
    expect(css.match(avoided)?.[0]).toBeUndefined();
  });
});

describe("FigAnatomy.astro counter qualification", () => {
  it("qualifies that the counter kept beside the secret key is for stateful signing only and not stateless signing", () => {
    const src = read("FigAnatomy.astro");
    const table = src.slice(src.indexOf('<table class="fan-table"'));
    const skRow = table.slice(table.indexOf("{data.sk.name}"), table.indexOf("{data.pk.name}"));
    expect(skRow).toContain("{SK_BYTES} bytes");
    expect(skRow).toMatch(/stateful/i);
    expect(skRow).toMatch(/stateless/i);
    expect(skRow).toMatch(/counter/i);
  });
});
