import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INLINE_BODY_MAX_BYTES,
  PRELOAD_FORMAT,
  computeAskMentionsIndex,
  readPreloadedRepo,
  writePreloadedRepo,
  type PreloadedAskMentionsIndex,
} from "../src/lib/preload.ts";

const dirs: string[] = [];
function tmpFile(): string {
  const d = mkdtempSync(join(tmpdir(), "preload-test-"));
  dirs.push(d);
  return join(d, "repo.jsonl");
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("preloaded repo file (v3)", () => {
  it("round-trips arrays, empty arrays, inline bodies and spooled bodies including UTF-8 and nested FindingBundles", () => {
    const longBody = `${"SHRINCS post-quantum line one\nline two\r\n\u2028 é 😀 — ".repeat(4)}end`;
    expect(Buffer.byteLength(longBody, "utf8")).toBeGreaterThanOrEqual(INLINE_BODY_MAX_BYTES);
    const reviewBody = `Detailed review body referencing ASK-000123: ${"verified ".repeat(12)}`;
    const decBody = `Decision reasoning: ${"accepted ".repeat(10)}`;
    const wdBody = `Withdrawal note: ${"duplicate ".repeat(10)}`;
    const repo = {
      root: "/repo",
      governance: { maintainers: [1, 2] },
      baselineCurrent: null,
      graveyard: [
        { path: "graveyard/GRV-000001.md", data: { id: "GRV-000001" }, body: "line one\nline two\r\n\u2028 é 😀" },
        { path: "graveyard/GRV-000002.md", data: { id: "GRV-000002", tags: [] }, body: "" },
        { path: "graveyard/GRV-000003.md", data: { id: "GRV-000003" }, body: longBody },
      ],
      findings: [
        {
          dir: "findings/FND-000001",
          finding: { path: "findings/FND-000001/finding.md", data: { id: "FND-000001" }, body: longBody },
          reviews: [{ path: "findings/FND-000001/reviews/REV-000001.md", data: { id: "REV-000001" }, body: reviewBody }],
          decisions: [{ path: "findings/FND-000001/decisions/DEC-000001.md", data: { id: "DEC-000001" }, body: decBody }],
          withdrawal: { path: "findings/FND-000001/withdrawal.md", data: { id: "WD-000001" }, body: wdBody },
          evidence: [],
        },
      ],
      leads: [],
    };
    const f = tmpFile();
    writePreloadedRepo(f, repo);
    expect(existsSync(`${f}.bodies`)).toBe(true);

    const loaded = readPreloadedRepo<typeof repo>(f);
    expect(loaded).toEqual(repo);

    // Spooled record has enumerable lazy getter and accurate non-enumerable bodyBytes.
    const spooledGrv = loaded.graveyard[2]! as (typeof loaded.graveyard)[number] & { bodyBytes?: number };
    const desc = Object.getOwnPropertyDescriptor(spooledGrv, "body");
    expect(typeof desc?.get).toBe("function");
    expect(desc?.enumerable).toBe(true);
    expect(spooledGrv.bodyBytes).toBe(Buffer.byteLength(longBody, "utf8"));
    expect(Object.keys(spooledGrv)).toContain("body");
    expect(Object.keys(spooledGrv)).not.toContain("bodyBytes");

    // Inline short record keeps bodyBytes accurate too.
    const inlineGrv = loaded.graveyard[0]! as (typeof loaded.graveyard)[number] & { bodyBytes?: number };
    expect(inlineGrv.bodyBytes).toBe(Buffer.byteLength(repo.graveyard[0]!.body, "utf8"));
    const emptyGrv = loaded.graveyard[1]! as (typeof loaded.graveyard)[number] & { bodyBytes?: number };
    expect(emptyGrv.bodyBytes).toBe(0);

    // Nested FindingBundle records also get lazy getters + bodyBytes.
    const bundle = loaded.findings[0]!;
    expect(typeof Object.getOwnPropertyDescriptor(bundle.finding, "body")?.get).toBe("function");
    expect((bundle.finding as { bodyBytes?: number }).bodyBytes).toBe(Buffer.byteLength(longBody, "utf8"));
    expect(typeof Object.getOwnPropertyDescriptor(bundle.reviews[0]!, "body")?.get).toBe("function");
    expect((bundle.reviews[0]! as { bodyBytes?: number }).bodyBytes).toBe(Buffer.byteLength(reviewBody, "utf8"));
    expect(bundle.reviews[0]!.body).toBe(reviewBody);
    expect(bundle.decisions[0]!.body).toBe(decBody);
    expect(bundle.withdrawal?.body).toBe(wdBody);
  });

  it("writes one record per line after a header and stores [offset, byteLen] tuples for spooled bodies", () => {
    const big = "x".repeat(100);
    const repo = {
      tasks: [
        { id: 0, body: "a\nb" },
        { id: 1, body: big },
      ],
      root: "r",
    };
    const f = tmpFile();
    writePreloadedRepo(f, repo);
    const lines = readFileSync(f, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!).format).toBe(PRELOAD_FORMAT);
    expect(JSON.parse(lines[1]!)).toEqual(["tasks", { id: 0, body: "a\nb" }]);
    expect(JSON.parse(lines[2]!)).toEqual(["tasks", { id: 1, body: [0, 100] }]);
    expect(readPreloadedRepo(f)).toEqual(repo);
  });

  it("round-trips precomputed askMentionsIndex in header scalars", () => {
    const repo = {
      findings: [
        {
          finding: { path: "f.md", data: { id: "FND-000001", summary: "Answers ASK-000468" }, body: "Also ASK-000469" },
          reviews: [{ path: "r.md", data: { id: "REV-000001" }, body: "Confirms ASK-000468" }],
        },
      ],
      tasks: [{ path: "t.md", data: { id: "TASK-000001", title: "Check ASK-000468", summary: "" }, body: "" }],
      graveyard: [{ path: "g.md", data: { id: "GRV-000001", title: "", summary: "" }, body: "Tested ASK-000468" }],
    };
    const askMentionsIndex = computeAskMentionsIndex(repo);
    expect(askMentionsIndex).toEqual({
      "ASK-000468": { findings: ["FND-000001"], tasks: ["TASK-000001"], graveyard: ["GRV-000001"] },
      "ASK-000469": { findings: ["FND-000001"], tasks: [], graveyard: [] },
    });

    const f = tmpFile();
    writePreloadedRepo(f, repo, { askMentionsIndex });
    const header = JSON.parse(readFileSync(f, "utf8").split("\n")[0]!) as { scalars: { askMentionsIndex?: PreloadedAskMentionsIndex } };
    expect(header.scalars.askMentionsIndex).toEqual(askMentionsIndex);

    const loaded = readPreloadedRepo<typeof repo & { askMentionsIndex?: PreloadedAskMentionsIndex }>(f);
    expect(loaded.askMentionsIndex).toEqual(askMentionsIndex);
  });

  it("rejects a file in an older format", () => {
    const f = tmpFile();
    writeFileSync(f, JSON.stringify({ tasks: [] }));
    expect(() => readPreloadedRepo(f)).toThrow(/not a shrincs-preloaded-repo\/3/);
    writeFileSync(f, `${JSON.stringify({ format: "shrincs-preloaded-repo/2", arrays: [], scalars: {} })}\n`);
    expect(() => readPreloadedRepo(f)).toThrow(/not a shrincs-preloaded-repo\/3/);
  });

  it("rejects a record for a field the header did not declare", () => {
    const f = tmpFile();
    writeFileSync(f, `${JSON.stringify({ format: PRELOAD_FORMAT, arrays: ["tasks"], scalars: {} })}\n${JSON.stringify(["nodes", {}])}\n`);
    expect(() => readPreloadedRepo(f)).toThrow(/undeclared field/);
  });
});
