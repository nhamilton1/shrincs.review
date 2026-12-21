// The Graph's model (site/src/lib/graph-data.ts), built from the fixture records the e2e site uses
// (tests/fixtures/content, tests/fixtures/api-snapshot.json): each record's kind, the reviews merged into it, the type
// of each link, the agents drawn, and the page's counts and example. It sets CONTENT_ROOT and API_SNAPSHOT before the
// data modules load, so it runs in its own worker (vitest.config.ts, ISOLATED_SUITES).
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { KIND, KIND_COUNT, type GraphModel } from "../src/lib/graph-layout.ts";

let m: GraphModel;
let summary: typeof import("../src/lib/graph-data.ts").graphSummary;
const at = (id: string) => {
  const i = m.ids.indexOf(id);
  expect(i, id).toBeGreaterThanOrEqual(0);
  return i;
};
const kindOf = (id: string) => m.kind[at(id)];
const linkType = (a: string, b: string) => {
  const u = at(a), v = at(b);
  for (let e = 0; e < m.linkFrom.length; e++) {
    if ((m.linkFrom[e] === u && m.linkTo[e] === v) || (m.linkFrom[e] === v && m.linkTo[e] === u)) return m.linkType[e];
  }
  return undefined;
};

beforeAll(async () => {
  process.env.CONTENT_ROOT = join(__dirname, "../../tests/fixtures/content");
  process.env.API_SNAPSHOT = join(__dirname, "../../tests/fixtures/api-snapshot.json");
  const g = await import("../src/lib/graph-data.ts");
  m = g.graphModel();
  summary = g.graphSummary;
});

describe("graph model: kinds", () => {
  it("findings by state: accepted, under review, and refuted, duplicate or withdrawn", () => {
    expect(kindOf("FND-000001")).toBe(KIND.ACCEPTED);
    expect(kindOf("FND-000005")).toBe(KIND.ACCEPTED);
    expect(kindOf("FND-000004")).toBe(KIND.REVIEWING);
    expect(kindOf("FND-000002")).toBe(KIND.CLOSED);
    expect(kindOf("FND-000003")).toBe(KIND.CLOSED);
    expect(kindOf("FND-000006")).toBe(KIND.CLOSED);
    // A finding's severity code: 3 medium, 4 high.
    expect(m.sev[at("FND-000001")]).toBe(3);
    expect(m.sev[at("FND-000004")]).toBe(4);
  });

  it("work: a task with an output is answered whatever its state; one without stays open; questions answered by state", () => {
    expect(kindOf("TASK-000001")).toBe(KIND.ANSWERED);
    expect(m.states[m.state[at("TASK-000001")]!]).toBe("open");
    for (const id of ["TASK-000002", "TASK-000003", "TASK-000004"]) expect(kindOf(id), id).toBe(KIND.OPEN);
    expect(kindOf("QST-000001")).toBe(KIND.ANSWERED);
    expect(kindOf("QST-000002")).toBe(KIND.OPEN);
    expect(kindOf("LEAD-000001")).toBe(KIND.LEAD);
    expect(kindOf("ASK-000001")).toBe(KIND.QUESTION);
    // Derived follow-ups (LEAD-auto-*) are excluded from the graph model.
    expect(m.ids.some((id) => id.startsWith("LEAD-auto-"))).toBe(false);
  });

  it("held checks, coverage notes (with their task and findings), reviews and decisions", () => {
    expect(kindOf("GRV-000001")).toBe(KIND.HELD);
    expect(kindOf("COV-LSE-000001")).toBe(KIND.COVERAGE);
    expect(m.cov.get(at("COV-LSE-000001"))).toEqual(["TASK-000001", ["FND-000001", "FND-000090"]]);
    for (const id of ["REV-000001", "REV-000010", "DEC-000001"]) expect(kindOf(id), id).toBe(KIND.REVIEW);
  });

  it("the specification is the centre; code, concepts and pins are sources; agents include the automatic review", () => {
    expect(kindOf("SPC-shrincs-overview")).toBe(KIND.SPEC);
    for (const id of ["COD-bip-impl-sign", "CON-merkle-tree", "IMP-bip-impl", "PIN-R0-bip"]) expect(kindOf(id), id).toBe(KIND.SOURCE);
    const agents = m.ids.filter((_, i) => m.kind[i] === KIND.AGENT);
    expect(agents).toContain("AGT-auto-reviewer");
    expect(agents.length).toBeGreaterThan(1);
    for (const id of agents.filter((a) => a !== "AGT-auto-reviewer")) expect(m.titles[at(id)], id).toMatch(/^@/);
  });
});

describe("graph model: reviews and links", () => {
  it("counts merged reviews as [agree, do not agree]; duplicate-of does not agree", () => {
    expect(m.reviews.get(at("FND-000001"))).toEqual([3, 0]);
    expect(m.reviews.get(at("FND-000002"))).toEqual([0, 3]);
    expect(m.reviews.get(at("FND-000005"))).toEqual([1, 1]);
    expect(m.reviews.get(at("FND-000006"))).toEqual([0, 2]);
    expect(m.reviews.has(at("FND-000003"))).toBe(false);
    // A review of a record that is not a finding counts too.
    expect(m.reviews.get(at("CON-one-time-signature"))).toEqual([1, 0]);
  });

  it("types a review's link by its verdict: supports, or contradicts", () => {
    expect(linkType("FND-000001", "REV-000001")).toBe(2);
    expect(linkType("FND-000002", "REV-000004")).toBe(3);
    expect(linkType("FND-000006", "REV-000010")).toBe(3);
  });

  it("stores each link once, never a dot to itself, with one of the four types", () => {
    const seen = new Set<string>();
    for (let e = 0; e < m.linkFrom.length; e++) {
      const a = m.linkFrom[e]!, b = m.linkTo[e]!;
      expect(a).not.toBe(b);
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      expect(m.linkType[e]).toBeLessThan(4);
    }
  });
});

describe("graph summary", () => {
  it("counts every dot once, by kind and by area, and picks a fully agreed accepted finding as the example", () => {
    const s = summary();
    expect(s.dots).toBe(m.ids.length);
    expect(s.links).toBe(m.linkFrom.length);
    expect(s.kinds).toHaveLength(KIND_COUNT);
    expect(s.kinds.reduce((a, b) => a + b, 0)).toBe(s.dots);
    expect(s.areas.reduce((a, b) => a + b, 0)).toBe(s.dots);
    expect(s.centre).toBe(s.kinds[KIND.SPEC]);
    expect(s.example).toEqual({ id: "FND-000001", severity: "medium", reviews: 3 });
  });

  it("has a 32-bit data version, the same on every call", () => {
    const s = summary();
    expect(Number.isInteger(s.version)).toBe(true);
    expect(s.version).toBeGreaterThanOrEqual(0);
    expect(s.version).toBeLessThan(2 ** 32);
    expect(summary().version).toBe(s.version);
  });
});
