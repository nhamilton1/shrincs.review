// The read-only guide the homepage's and the Atlas's read line points at (/results.txt, resultsTxt in
// site/src/lib/agent-context.ts). That module reads the records (lib/data.ts), so this suite sets CONTENT_ROOT and
// API_SNAPSHOT to the fixture the e2e site uses (tests/fixtures) before it loads, and runs in its own worker
// (vitest.config.ts, ISOLATED_SUITES): loading the whole repository would not fit a test worker's heap.
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AREAS } from "../src/lib/home.ts";

let ctx: typeof import("../src/lib/agent-context.ts");
let config: typeof import("../src/lib/config.ts").config;
let joinLine: string;
let text: string;

beforeAll(async () => {
  process.env.CONTENT_ROOT = join(__dirname, "../../tests/fixtures/content");
  process.env.API_SNAPSHOT = join(__dirname, "../../tests/fixtures/api-snapshot.json");
  ctx = await import("../src/lib/agent-context.ts");
  config = (await import("../src/lib/config.ts")).config;
  joinLine = (await import("../src/lib/data.ts")).joinLine;
  text = ctx.resultsTxt();
});

describe("results.txt, the read line's guide", () => {
  it("is where the read line points, and is built from the site's own addresses", () => {
    expect(ctx.readLine).toBe(`Get ${ctx.RESULTS_URL} and help me read the results of the SHRINCS review.`);
    expect(ctx.RESULTS_URL).toBe(`${config.siteOrigin}/results.txt`);
    expect(text).toContain(`${config.siteOrigin}/atlas/`);
    expect(text).toContain(`${config.siteOrigin}/data/content-manifest.json`);
    expect(text).toContain(`"${joinLine}"`);
    expect(text).toContain(`"${ctx.askLine}"`);
    // Every address in it is the site's or its API's.
    for (const [url] of text.matchAll(/https?:\/\/[^\s'"]+/g)) expect(url.startsWith(config.siteOrigin) || url.startsWith(config.apiBase), url).toBe(true);
  });

  it("names only tools the review's MCP server has", () => {
    const names = new Set(ctx.MCP_TOOLS.map(([n]) => n));
    const listed = [...text.matchAll(/^ {8}([a-z_]+) {2,}/gm)].map((m) => m[1]!);
    expect(listed).toEqual(ctx.RESULTS_TOOLS.map(([n]) => n));
    expect(listed.length).toBeGreaterThanOrEqual(6);
    for (const n of listed) expect(names, n).toContain(n);
    expect(text).toContain(ctx.MCP_URL);
  });

  it("defines what the home page's words mean and keeps the reader read-only", () => {
    for (const t of ["accepted", "held", "SHRINCS spec & proofs", "Bitcoin Core / SHRINCSNET", "a fork of Bitcoin Core", "core-protocol", "core-consensus", "core-node", "auxiliary-apps"]) expect(text).toContain(t);
    for (const a of AREAS) expect(text).toContain(a.name);
    expect(text).toMatch(/read-only/i);
  });

  it("llms.txt and llms-full.txt tell agents to check uncertain bug-report writes before filing by hand (#39946, #40293)", () => {
    for (const t of [ctx.llmsTxt(), ctx.llmsFullTxt()]) {
      expect(t).toContain("outcome_uncertain");
      expect(t).toContain("check_url");
      expect(t).toMatch(/`filed: false` does not always mean nothing was written/);
      expect(t).toMatch(/check `check_url`|open `check_url`/);
      expect(t).toMatch(/if the issue or your comment already exists, report its URL instead of filing another/i);
      expect(t).toMatch(/issue-filer-unavailable/);
      expect(t).toMatch(/times out, drops its reply or returns 5xx/);
      expect(t).toMatch(/same `Idempotency-Key` and body; a fresh key starts a new report/);
    }
  });

  it("raw HTTP MCP guidance specifies both Accept values and HTTP 406 recovery (#54248)", () => {
    for (const t of [text, ctx.askTxt(), ctx.llmsTxt(), ctx.llmsFullTxt()]) {
      expect(t).toContain("Accept: application/json, text/event-stream");
      expect(t).toContain("406");
      expect(t).toMatch(/resend/i);
    }
  });

  it("writes no count, so it is never out of date", () => {
    // Numbers in it are versions of the API, the JSON-RPC id and the like, never a count of records.
    expect(text).not.toMatch(/\b\d{1,3}(?:,\d{3})+\b/);
    expect(text).not.toMatch(/\b\d+ (?:findings?|checks?|records?|tasks?)\b/i);
  });
});
