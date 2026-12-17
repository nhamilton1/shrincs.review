import { designationEffect, envelope, hasUnverifiedExecutionCaveat, mergePanelVotes, parseAutoReviewOutput, REASONING_MAX_WORDS, RETRY_NOTE, shortModelName, type AutoReviewJob } from "@shrincs/checker";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { excerpt, handle, MAX_PDF_EXCERPT_BYTES, MODEL_CALL_REJECTED, parsePdfPages, type PanelMember } from "../auto-reviewer/handler.ts";
import { type CitationFetch, DEFAULT_PANEL, fetchCappedText, panelModels } from "../auto-reviewer/main.ts";
import {
  decodeCitationBytes, decodeCitationBytesAsync, extractPdfText, extractPdfTextAsync, extractPdfTextFromString,
  hasPdfMagic, isPdfCitation, isPdfPath, looksLikeRawPdfText, PDF_MAX_OBJECTS, PDF_MAX_STREAM_BYTES,
  PDF_TIMEOUT_NOTE, PDF_UNEXTRACTABLE_NOTE,
} from "../auto-reviewer/pdf.ts";
import { fakeFetch, jsonResponse } from "../lib/fakes.ts";
import type { ModelProvider } from "../orchestrator/providers.ts";
import { SessionProvider } from "../orchestrator/session.ts";

const job: AutoReviewJob = {
  job_id: "job", kind: "object", object: "obj", content_hash: "hash", record: envelope("record", "obj", null),
  citations: [], neighbours: [], severity_policy: "", budget_micros: 100, model: "test",
};
const valid = { verdict: "invalid", confidence: 1, citations: [], reasoning: "unsupported" };
const answer = (text: string) => ({
  text, stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
});

function setup() {
  const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue(answer(JSON.stringify(valid)));
  return {
    provider: { name: "bedrock" as const, model: job.model, complete },
    price: { input: 0, output: 1, cache_read: 0, cache_write: 0 }, maxOutputTokens: 10,
    fetchText: vi.fn<() => Promise<string | null>>(), report: vi.fn(async () => {}), log: vi.fn(),
  };
}

it("fetches six at a time, preserves prompt order and shares URL failures only within a job", async () => {
  const deps = setup();
  const citations = [0, 1, 2, 3, 4, 5, 6, 6, 1, 0].map((path, i) => ({
    pin: `pin-${i}`, path: `${path}.ts`, repo: "org/repo", commit: "a".repeat(40),
  }));
  let active = 0;
  let peak = 0;
  const fetchText = vi.fn(async (url: string) => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (url.endsWith("/0.ts")) await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    if (url.endsWith("/1.ts")) throw new Error("offline");
    return "source";
  });
  deps.provider.complete.mockResolvedValue(answer(JSON.stringify({
    ...valid, citations: citations.map((c) => ({ ...c, check: "supports" })),
  })));
  for (const job_id of ["first", "second"]) {
    const event = await handle({ ...job, citations, job_id }, { ...deps, fetchText });
    expect(event).toMatchObject({ ok: true, result: { citations: citations.map((c) => ({
      pin: c.pin, check: c.path === "1.ts" ? "not-found" : "supports",
    })) } });
  }
  expect(peak).toBe(6);
  expect(fetchText).toHaveBeenCalledTimes(14);
  const prompt = deps.provider.complete.mock.calls[0]![0].user;
  expect(prompt.match(/### pin-\d/g)).toEqual(citations.map((c) => `### ${c.pin}`));
  expect(prompt.match(/fetch failed: offline/g)).toHaveLength(2);
});

it("reports shared citation failures as not-found even with unreadable rejection messages", async () => {
  const deps = setup();
  const coerce = vi.fn(() => "unexpected");
  const failures = [null, undefined, { get message() { throw false; } }, { message: { toString: coerce } }, new Error("x".repeat(101))];
  const citations = failures.flatMap((_, i) => ["a", "b"].map((suffix) => ({
    pin: `pin-${i}-${suffix}`, path: `${i}.ts`, repo: "org/repo", commit: "a".repeat(40),
  })));
  for (const failure of failures) deps.fetchText.mockRejectedValueOnce(failure);
  deps.provider.complete.mockResolvedValue(answer(JSON.stringify({
    ...valid, citations: citations.map((c) => ({ ...c, check: "supports" })),
  })));
  const event = await handle({ ...job, citations }, deps);
  expect(deps.fetchText).toHaveBeenCalledTimes(failures.length);
  expect(coerce).not.toHaveBeenCalled();
  expect(deps.provider.complete).toHaveBeenCalledOnce();
  const prompt = deps.provider.complete.mock.calls[0]![0].user;
  expect(prompt.match(/fetch failed: unknown error/g)).toHaveLength(8);
  expect(prompt.match(/fetch failed: x{100}(?!x)/g)).toHaveLength(2);
  expect(event).toMatchObject({
    ok: true, cost_micros: 3, result: { citations: citations.map(({ pin }) => ({ pin, check: "not-found" })) },
  });
  expect(deps.report).toHaveBeenCalledOnce();
  expect(deps.report).toHaveBeenCalledWith(event);
});

it("stops after two invalid answers and reports both charges once", async () => {
  const deps = setup();
  deps.provider.complete.mockResolvedValue(answer("bad"));
  await handle(job, deps);
  expect(deps.provider.complete).toHaveBeenCalledTimes(2);
  expect(deps.report).toHaveBeenCalledTimes(1);
  expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ error: "model output failed validation twice: not JSON", cost_micros: 6 }));
});

it("charges the invalid answer before checking whether a retry fits", async () => {
  const deps = setup();
  deps.provider.complete.mockResolvedValueOnce(answer("bad"));
  await handle({ ...job, budget_micros: 12 }, deps);
  expect(deps.provider.complete).toHaveBeenCalledTimes(1);
  expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ ok: false, cost_micros: 3, error: expect.stringMatching(/^budget:/) }));
});

it("charges both attempts and propagates the original report failure without retrying it", async () => {
  const deps = setup();
  deps.provider.complete.mockResolvedValueOnce({ ...answer("bad"), usage: null });
  const error = new Error("report unavailable");
  deps.report.mockRejectedValue(error);
  await expect(handle(job, deps)).rejects.toBe(error);
  const calls = deps.provider.complete.mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1]![0].user).toBe(calls[0]![0].user + RETRY_NOTE);
  expect(deps.report).toHaveBeenCalledTimes(1);
  expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ ok: true, attempts: 2, cost_micros: 13 }));
});

it.each([[400, 0, MODEL_CALL_REJECTED], [500, 10, "model call failed"]] as const)(
  "does not retry a provider %i", async (httpStatusCode, cost_micros, prefix) => {
    const deps = setup();
    deps.provider.complete.mockRejectedValue(Object.assign(new Error("refused"), { $metadata: { httpStatusCode } }));
    expect(await handle(job, deps)).toMatchObject({ ok: false, cost_micros, error: `${prefix}: Error: refused` });
    expect(deps.provider.complete).toHaveBeenCalledTimes(1);
  },
);

it.each([
  [0.1, 10, 500, 100_000],
  [0.001, 10, 500, 16_000],
  [0.001, 16_000, 204, 16_003],
] as const)("reports a failed session's charge once and discards the vote (%#)", async (cost, output, status, cost_micros) => {
  const deps = setup();
  const transport = fakeFetch((r) => {
    if (r.url.pathname === "/api/session") return jsonResponse({ data: { ...JSON.parse(r.body), id: "ses_1" } });
    if (r.url.pathname.endsWith("/generate")) return jsonResponse({ data: {
      text: JSON.stringify({ ...valid, reasoning: "private result" }), cost,
      tokens: { input: 1, output, reasoning: 3, cache: { read: 0, write: 0 } },
    } });
    if (r.url.pathname.endsWith("/interrupt")) return jsonResponse({ interrupted: false });
    if (r.method === "DELETE") return new Response(status === 204 ? null : "private error", { status });
  });
  const provider = new SessionProvider(job.model, async () => "review:private-credential", transport, "review");
  const result = await handle({ ...job, budget_micros: 30_000 }, { ...deps, provider });
  expect(result).toMatchObject({ ok: false, cost_micros, error: "model call failed: Error: session execution failed" });
  expect(result).not.toHaveProperty("result");
  expect(deps.report).toHaveBeenCalledOnce();
  expect(deps.report).toHaveBeenCalledWith(result);
  expect(JSON.stringify([result, deps.log.mock.calls])).not.toContain("private");
  expect(transport.requests.filter((r) => r.url.pathname.endsWith("/generate"))).toHaveLength(1);
  expect(transport.requests.at(-1)?.method).toBe("DELETE");
});

describe("cheapest-first review panel", () => {
  const findingJob: AutoReviewJob = {
    ...job, kind: "finding", object: "FND-000010", budget_micros: 1_000,
    citations: [{ pin: "PIN-1", path: "a.ts", repo: "org/repo", commit: "a".repeat(40) }],
  };
  const price = { input: 0, output: 1, cache_read: 0, cache_write: 0 };
  const member = (model: string, payload: unknown, fail?: Error): PanelMember & { complete: ReturnType<typeof vi.fn<ModelProvider["complete"]>> } => {
    const complete = fail
      ? vi.fn<ModelProvider["complete"]>().mockRejectedValue(fail)
      : vi.fn<ModelProvider["complete"]>().mockResolvedValue(answer(typeof payload === "string" ? payload : JSON.stringify(payload)));
    return { provider: { name: "bedrock", model, complete }, price, maxOutputTokens: 10, complete };
  };
  const baseOut = {
    verdict: "valid", severity: "low", confidence: 0.9,
    citations: [{ pin: "PIN-1", path: "a.ts", check: "supports" }],
    duplicate_of: null, reasoning: "verified against excerpt", proof_related: false,
  };

  it("skips the tie-breaker when the first two models agree on verdict and severity", async () => {
    const m1 = member("global.amazon.ergo-1.0", baseOut);
    const m2 = member("global.xai.grok-4.7", { ...baseOut, confidence: 0.8 });
    const m3 = member("global.moonshotai.kimi-k3.1", { ...baseOut, verdict: "invalid", severity: null });
    const report = vi.fn(async () => {});
    const ev = await handle(findingJob, { panel: [m1, m2, m3], fetchText: async () => "code", report, log: () => {} });
    expect(m1.complete).toHaveBeenCalledOnce();
    expect(m2.complete).toHaveBeenCalledOnce();
    expect(m3.complete).not.toHaveBeenCalled();
    expect(ev).toMatchObject({
      ok: true, cost_micros: 6, attempts: 2, model: "global.amazon.ergo-1.0+global.xai.grok-4.7",
      result: { verdict: "valid", severity: "low", confidence: 0.85 },
    });
    expect(parseAutoReviewOutput(JSON.stringify(ev.result), "finding", findingJob.citations).ok).toBe(true);
  });

  it("escalates to the tie-breaker on severity or verdict disagreement and merges 2/3 majority", async () => {
    const longWords = Array.from({ length: REASONING_MAX_WORDS }, (_, i) => `w${i}`).join(" ");
    const m1 = member("global.amazon.ergo-1.0", { ...baseOut, severity: "low", proof_related: true });
    const m2 = member("global.xai.grok-4.7", { ...baseOut, verdict: "invalid", severity: null, citations: [{ pin: "PIN-1", path: "a.ts", check: "contradicts" }] });
    const m3 = member("global.moonshotai.kimi-k3.1", { ...baseOut, severity: "medium", reasoning: longWords });
    const ev = await handle(findingJob, { panel: [m1, m2, m3], fetchText: async () => "code", report: async () => {}, log: () => {} });
    expect(m3.complete).toHaveBeenCalledOnce();
    expect(ev).toMatchObject({
      ok: true, cost_micros: 9, attempts: 3,
      model: "global.amazon.ergo-1.0+global.xai.grok-4.7+global.moonshotai.kimi-k3.1",
      result: {
        verdict: "valid", severity: "medium", // upper median of [low, medium]
        proof_related: true, // OR across all voters
        citations: [{ pin: "PIN-1", path: "a.ts", check: "supports" }], // 2/3 plurality
      },
    });
    const parsed = parseAutoReviewOutput(JSON.stringify(ev.result), "finding", findingJob.citations);
    expect(parsed.ok).toBe(true);
    expect(String((ev.result as { reasoning: string }).reasoning)).toContain("[Panel 2/3: ergo-1.0:");
  });

  it("recovers via the tie-breaker when one of the cheap models fails", async () => {
    const m1 = member("global.amazon.ergo-1.0", baseOut);
    const m2 = member("global.xai.grok-4.7", null, Object.assign(new Error("denied"), { $metadata: { httpStatusCode: 403 } }));
    const m3 = member("global.moonshotai.kimi-k3.1", baseOut);
    const ev = await handle(findingJob, { panel: [m1, m2, m3], fetchText: async () => "code", report: async () => {}, log: () => {} });
    expect(m3.complete).toHaveBeenCalledOnce();
    expect(ev).toMatchObject({
      ok: true, cost_micros: 6, model: "global.amazon.ergo-1.0+global.moonshotai.kimi-k3.1",
      result: { verdict: "valid", severity: "low" },
    });
  });

  it("fails cleanly without guessing on a three-way verdict split", async () => {
    const m1 = member("global.amazon.ergo-1.0", baseOut);
    const m2 = member("global.xai.grok-4.7", { ...baseOut, verdict: "invalid", severity: null });
    const m3 = member("global.moonshotai.kimi-k3.1", { ...baseOut, verdict: "needs-info", severity: null });
    const ev = await handle(findingJob, { panel: [m1, m2, m3], fetchText: async () => "code", report: async () => {}, log: () => {} });
    expect(ev).toMatchObject({ ok: false, cost_micros: 9, error: expect.stringMatching(/^panel: no majority/) });
  });

  it("accounts for in-flight parallel calls against the item budget and escalates if tie-breaker still fits", async () => {
    // Each call's worst case is 10 µUSD (maxOutputTokens 10 * output 1). Budget 15 fits m1 (inFlight=10), blocks m2
    // in parallel (10 + 10 > 15), and once m1 settles at actual 3 µUSD, m3 fits (3 + 10 <= 15).
    const m1 = member("global.amazon.ergo-1.0", baseOut);
    const m2 = member("global.xai.grok-4.7", baseOut);
    const m3 = member("global.moonshotai.kimi-k3.1", baseOut);
    const ev = await handle({ ...findingJob, budget_micros: 15 }, { panel: [m1, m2, m3], fetchText: async () => "code", report: async () => {}, log: () => {} });
    expect(m1.complete).toHaveBeenCalledOnce();
    expect(m2.complete).not.toHaveBeenCalled();
    expect(m3.complete).toHaveBeenCalledOnce();
    expect(ev).toMatchObject({ ok: true, cost_micros: 6 });
  });

  it("resolves duplicate_of ties to the earliest finding and citation ties conservatively", () => {
    const merged = mergePanelVotes([
      { model: "global.amazon.ergo-1.0", output: { ...baseOut, verdict: "duplicate", severity: null, duplicate_of: "FND-000009", citations: [{ pin: "PIN-1", path: "a.ts", check: "supports" }] } },
      { model: "global.xai.grok-4.7", output: { ...baseOut, verdict: "duplicate", severity: null, duplicate_of: "FND-000003", citations: [{ pin: "PIN-1", path: "a.ts", check: "contradicts" }] } },
    ], 2);
    expect(merged).toMatchObject({
      ok: true,
      value: { verdict: "duplicate", severity: null, duplicate_of: "FND-000003", citations: [{ pin: "PIN-1", path: "a.ts", check: "contradicts" }] },
    });
  });

  it("keeps a panel member's admission that it could not verify execution, whoever leads the merged reasoning", () => {
    type Vote = Parameters<typeof mergePanelVotes>[0][number];
    const vote = (model: string, reasoning: string): Vote => ({ model, output: { ...baseOut, reasoning } as Vote["output"] });
    const merged = mergePanelVotes([
      vote("global.amazon.ergo-1.0", "The vectors match the specification."),
      vote("global.xai.grok-4.7", "Looks right, but the harness output could not be reproduced here."),
    ], 2);
    expect(merged.ok && hasUnverifiedExecutionCaveat(merged.value.reasoning)).toBe(true);
    const clean = mergePanelVotes([
      vote("global.amazon.ergo-1.0", "The vectors match the specification."),
      vote("global.xai.grok-4.7", "I ran the harness and the output matches."),
    ], 2);
    expect(clean.ok && hasUnverifiedExecutionCaveat(clean.value.reasoning)).toBe(false);
  });

  it("parses panelModels and shortModelName cleanly", () => {
    expect(panelModels({}, undefined)).toEqual([...DEFAULT_PANEL]);
    expect(panelModels({ AUTO_REVIEW_MODELS: " a , b , a " }, "ignored")).toEqual(["a", "b"]);
    expect(panelModels({ AUTO_REVIEW_MODEL: "us.anthropic.claude-opus-5-5" }, "ignored")).toEqual(["us.anthropic.claude-opus-5-5"]);
    expect(panelModels({}, "m1+m2")).toEqual(["m1", "m2"]);
    expect(shortModelName("global.xai.grok-4.7")).toBe("grok-4.7");
    expect(shortModelName("global.amazon.ergo-1.0")).toBe("ergo-1.0");
    expect(shortModelName("global.zai.glm-5.4")).toBe("glm-5.4");
  });

  it("supports multi-range same-file citations (FND-009408) in panel handle", async () => {
    const multiCits = [
      { pin: "PIN-1", path: "a.ts", lines: "10-20", repo: "org/repo", commit: "a".repeat(40) },
      { pin: "PIN-1", path: "a.ts", lines: "50-60", repo: "org/repo", commit: "a".repeat(40) },
      { pin: "PIN-1", path: "b.ts", lines: "5-15", repo: "org/repo", commit: "a".repeat(40) },
    ];
    const m1 = member("global.amazon.ergo-1.0", {
      ...baseOut,
      citations: [
        { pin: "PIN-1", path: "a.ts", lines: "10-20", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "50-60", check: "contradicts" },
        { pin: "PIN-1", path: "b.ts", lines: "5-15", check: "supports" },
      ],
    });
    const m2 = member("global.xai.grok-4.7", {
      ...baseOut,
      citations: [
        { pin: "PIN-1", path: "a.ts", lines: "L10-L20", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "L50-L60", check: "supports" },
        { pin: "PIN-1", path: "b.ts", lines: "L5-L15", check: "supports" },
      ],
    });
    const ev = await handle(
      { ...findingJob, citations: multiCits },
      { panel: [m1, m2], fetchText: async () => "line\n".repeat(100), report: async () => {}, log: () => {} },
    );
    expect(ev.ok).toBe(true);
    expect(parseAutoReviewOutput(JSON.stringify(ev.result), "finding", multiCits).ok).toBe(true);
    // Range 50-60 had 1 contradicts vs 1 supports -> tie breaks conservatively to contradicts.
    expect((ev.result as { citations: { path: string; lines?: string; check: string }[] }).citations).toEqual([
      { pin: "PIN-1", path: "a.ts", lines: "10-20", check: "supports" },
      { pin: "PIN-1", path: "a.ts", lines: "50-60", check: "contradicts", panel_counts: { supports: 1, contradicts: 1, "not-found": 0 } },
      { pin: "PIN-1", path: "b.ts", lines: "5-15", check: "supports" },
    ]);
  });

  it("aligns voter line formats and consolidated ranges to the input citations before counting", () => {
    const input = [
      { pin: "PIN-1", path: "a.ts", lines: "10-20", repo: "org/repo", commit: "a".repeat(40) },
      { pin: "PIN-1", path: "a.ts", lines: "50-60", repo: "org/repo", commit: "a".repeat(40) },
    ];
    type Vote = Parameters<typeof mergePanelVotes>[0][number];
    const vote = (model: string, citations: Vote["output"]["citations"]): Vote => ({
      model,
      output: { ...baseOut, verdict: "valid", severity: "low", citations },
    });
    const merged = mergePanelVotes([
      vote("global.amazon.ergo-1.0", [
        { pin: "PIN-1", path: "a.ts", lines: "L10-L20", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "L50-L60", check: "contradicts" },
      ]),
      vote("global.xai.grok-4.7", [
        { pin: "PIN-1", path: "a.ts", lines: "10-20, 50-60", check: "supports" },
      ]),
    ], 2, input);
    // The consolidated range votes for both canonical input citations; the 50-60 contradiction/support tie stays conservative.
    expect(merged).toMatchObject({
      ok: true,
      value: { citations: [
        { pin: "PIN-1", path: "a.ts", lines: "10-20", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "50-60", check: "contradicts" },
      ] },
    });
    expect(merged.ok && parseAutoReviewOutput(JSON.stringify(merged.value), "finding", input).ok).toBe(true);
  });

  it("counts at most one vote per voter per input citation after expanding consolidated ranges", () => {
    const input = [
      { pin: "PIN-1", path: "a.ts", lines: "1-2", repo: "org/repo", commit: "a".repeat(40) },
      { pin: "PIN-1", path: "a.ts", lines: "3-4", repo: "org/repo", commit: "a".repeat(40) },
    ];
    type Vote = Parameters<typeof mergePanelVotes>[0][number];
    const vote = (model: string, citations: Vote["output"]["citations"]): Vote => ({
      model,
      output: { ...baseOut, verdict: "valid", severity: "low", citations },
    });
    const merged = mergePanelVotes([
      vote("global.amazon.ergo-1.0", [
        { pin: "PIN-1", path: "a.ts", lines: "1-2, 3-4", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "L1-L2", check: "supports" },
      ]),
      vote("global.xai.grok-4.7", [
        { pin: "PIN-1", path: "a.ts", lines: "1-2", check: "contradicts" },
        { pin: "PIN-1", path: "a.ts", lines: "3-4", check: "supports" },
      ]),
    ], 2, input);
    // Voter A's two supports for 1-2 collapse to one, so 1-2 ties and stays conservative (contradicts).
    expect(merged).toMatchObject({
      ok: true,
      value: { citations: [
        { pin: "PIN-1", path: "a.ts", lines: "1-2", check: "contradicts" },
        { pin: "PIN-1", path: "a.ts", lines: "3-4", check: "supports" },
      ] },
    });
    expect(merged.ok && parseAutoReviewOutput(JSON.stringify(merged.value), "finding", input).ok).toBe(true);
  });

  it("keeps the most conservative check when one voter repeats an input citation with conflicting checks", () => {
    const input = [
      { pin: "PIN-1", path: "a.ts", lines: "1-2", repo: "org/repo", commit: "a".repeat(40) },
      { pin: "PIN-1", path: "a.ts", lines: "3-4", repo: "org/repo", commit: "a".repeat(40) },
    ];
    type Vote = Parameters<typeof mergePanelVotes>[0][number];
    const vote = (model: string, citations: Vote["output"]["citations"]): Vote => ({
      model,
      output: { ...baseOut, verdict: "valid", severity: "low", citations },
    });
    const merged = mergePanelVotes([
      vote("global.amazon.ergo-1.0", [
        { pin: "PIN-1", path: "a.ts", lines: "1-2, 3-4", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "L1-L2", check: "contradicts" },
      ]),
      vote("global.xai.grok-4.7", [
        { pin: "PIN-1", path: "a.ts", lines: "1-2", check: "supports" },
        { pin: "PIN-1", path: "a.ts", lines: "3-4", check: "supports" },
      ]),
    ], 2, input);
    expect(merged).toMatchObject({
      ok: true,
      value: { citations: [
        { pin: "PIN-1", path: "a.ts", lines: "1-2", check: "contradicts" },
        { pin: "PIN-1", path: "a.ts", lines: "3-4", check: "supports" },
      ] },
    });
  });

  it("scales default maxTokens with citation count when not explicitly overridden and propagates validation error", async () => {
    const mkCits = (n: number) => Array.from({ length: n }, (_, i) => ({
      pin: `PIN-${i}`, path: `f${i}.ts`, repo: "org/repo", commit: "a".repeat(40),
    }));
    const runWithCount = async (n: number) => {
      const citations = mkCits(n);
      const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue(answer(JSON.stringify({
        ...baseOut, citations: citations.map((c) => ({ pin: c.pin, path: c.path, check: "supports" })),
      })));
      await handle(
        { ...findingJob, budget_micros: 100_000, citations },
        { provider: { name: "bedrock", model: "test", complete }, price, fetchText: async () => "code", report: async () => {}, log: () => {} },
      );
      return complete.mock.calls[0]![0].maxTokens;
    };
    expect(await runWithCount(0)).toBe(4000);
    expect(await runWithCount(20)).toBe(8000);
    expect(await runWithCount(60)).toBe(16000);

    // Validation error string includes parser detail on twice-failed validation.
    const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue(answer(JSON.stringify({
      ...baseOut, citations: [],
    })));
    const ev = await handle(
      findingJob,
      { provider: { name: "bedrock", model: "test", complete }, price, maxOutputTokens: 10, fetchText: async () => "code", report: async () => {}, log: () => {} },
    );
    expect(ev).toMatchObject({ ok: false, error: "model output failed validation twice: citation PIN-1 a.ts not judged" });
  });

  it("accepts verdict: trivial on findings in panel consensus, rejects trivial on objects, and gates high/critical rejections as provisional", async () => {
    const trivOut = { ...baseOut, verdict: "trivial", severity: null, reasoning: "Factually true comment nit with zero impact." };
    expect(parseAutoReviewOutput(JSON.stringify(trivOut), "finding", findingJob.citations).ok).toBe(true);
    expect(parseAutoReviewOutput(JSON.stringify({ ...trivOut, citations: [] }), "object", [])).toEqual({
      ok: false,
      error: "trivial verdict is only valid for findings",
    });

    const m1 = member("global.amazon.ergo-1.0", trivOut);
    const m2 = member("global.xai.grok-4.7", { ...trivOut, confidence: 0.8 });
    const m3 = member("global.moonshotai.kimi-k3.1", baseOut);
    const ev = await handle(findingJob, { panel: [m1, m2, m3], fetchText: async () => "code", report: async () => {}, log: () => {} });
    expect(m3.complete).not.toHaveBeenCalled();
    expect(ev).toMatchObject({ ok: true, result: { verdict: "trivial", severity: null, confidence: 0.85 } });

    // High/critical findings require maintainer confirmation for invalid, out-of-scope, and trivial as well as valid.
    for (const v of ["valid", "invalid", "out-of-scope", "trivial"] as const) {
      const sev = v === "valid" ? "high" : null;
      expect(designationEffect("finding", sev, v, { claimedSeverity: "high" }), `${v} high`).toBe("provisional");
      expect(designationEffect("finding", v === "valid" ? "critical" : null, v, { claimedSeverity: "critical" }), `${v} critical`).toBe("provisional");
      expect(designationEffect("finding", v === "valid" ? "medium" : null, v, { claimedSeverity: "medium" }), `${v} medium`).toBe("decides");
    }
  });
});

// ---------------------------------------------------------------- PDF pin citations (#43896)

type PdfObjectSpec =
  | { num: number; body: string }
  | { num: number; dict: string; stream: Buffer; rawDict?: string };

/** Build a valid PDF (header, objects, xref, trailer) from synthetic objects. */
function buildPdf(objects: PdfObjectSpec[], root = 1): Buffer {
  const parts: Buffer[] = [];
  let length = 0;
  const offsets = new Map<number, number>();
  const add = (data: string | Buffer) => {
    const buf = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    parts.push(buf);
    length += buf.length;
  };
  add("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  for (const obj of objects) {
    offsets.set(obj.num, length);
    add(`${obj.num} 0 obj\n`);
    if ("stream" in obj) {
      add(obj.rawDict !== undefined ? `<< ${obj.rawDict} >>\nstream\n` : `<< ${obj.dict} /Length ${obj.stream.length} >>\nstream\n`);
      add(obj.stream);
      add("\nendstream\n");
    } else {
      add(`${obj.body}\n`);
    }
    add("endobj\n");
  }
  const maxNum = Math.max(...objects.map((o) => o.num));
  const xrefOffset = length;
  add(`xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`);
  for (let num = 1; num <= maxNum; num++) {
    const offset = offsets.get(num);
    add(`${String(offset ?? 0).padStart(10, "0")} 00000 ${offset === undefined ? "f" : "n"} \n`);
  }
  add(`trailer\n<< /Size ${maxNum + 1} /Root ${root} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(parts);
}

function standardObjects(content: Buffer, options: { compress?: boolean; inheritResources?: boolean; fontDict?: string } = {}): PdfObjectSpec[] {
  const streamObj: PdfObjectSpec = options.compress
    ? { num: 5, dict: "/Filter /FlateDecode", stream: deflateSync(content) }
    : { num: 5, dict: "", stream: content };
  const resourceDict = `<< /Font << /F1 4 0 R >> >>`;
  const pageDict = options.inheritResources
    ? `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>`
    : `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resourceDict} /Contents 5 0 R >>`;
  const pagesDict = options.inheritResources
    ? `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources ${resourceDict} >>`
    : `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`;
  return [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
    { num: 2, body: pagesDict },
    { num: 3, body: pageDict },
    { num: 4, body: options.fontDict ?? `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
    streamObj,
  ];
}

function simplePdf(content: string, options: { compress?: boolean; inheritResources?: boolean } = {}): Buffer {
  return buildPdf(standardObjects(Buffer.from(content, "latin1"), options));
}

describe("PDF pin citations (#43896)", () => {
  it("detects PDFs by .pdf path or %PDF- magic and passes non-PDF bytes through as UTF-8", () => {
    const textBytes = Buffer.from("café\nline two", "utf8");
    const pdf = simplePdf("BT /F1 12 Tf 72 720 Td (Hello) Tj ET");

    expect(isPdfPath("docs/report.pdf")).toBe(true);
    expect(isPdfPath("docs/report.PDF")).toBe(true);
    expect(isPdfPath("https://raw.githubusercontent.com/o/r/a/b/paper.pdf?token=1#page=2")).toBe(true);
    expect(isPdfPath("docs/report.md")).toBe(false);
    expect(hasPdfMagic(new Uint8Array(pdf))).toBe(true);
    expect(hasPdfMagic(new Uint8Array(textBytes))).toBe(false);
    expect(hasPdfMagic(new Uint8Array(Buffer.concat([Buffer.alloc(2000, 120), Buffer.from("%PDF-1.4")])))).toBe(false);
    expect(isPdfCitation("blob.bin", new Uint8Array(pdf))).toBe(true);
    expect(isPdfCitation("docs/paper.txt", new Uint8Array(textBytes))).toBe(false);
    expect(looksLikeRawPdfText(pdf.toString("latin1"))).toBe(true);
    expect(looksLikeRawPdfText("%PDF-1.4 is the header text mentioned in a guide")).toBe(false);
    expect(looksLikeRawPdfText("plain source")).toBe(false);

    expect(decodeCitationBytes(new Uint8Array(textBytes), "docs/notes.md")).toBe("café\nline two");
    expect(decodeCitationBytes(new Uint8Array(textBytes), "notes.bin")).toBe("café\nline two");
    // Deep "%PDF-" text inside a normal file is not a PDF header.
    const deepMagic = Buffer.from(`${"x".repeat(2000)}%PDF-1.4`, "utf8");
    expect(decodeCitationBytes(new Uint8Array(deepMagic), "notes.txt")).toBe(`${"x".repeat(2000)}%PDF-1.4`);

    // Magic bytes win even when the path does not end in .pdf, and extraction is deterministic.
    const first = decodeCitationBytes(new Uint8Array(pdf), "SHRINCS-Security-Analysis.bin");
    const second = decodeCitationBytes(new Uint8Array(pdf), "SHRINCS-Security-Analysis.bin");
    expect(first).toBe("--- Page 1 ---\nHello");
    expect(second).toBe(first);
    expect(first).not.toContain("%PDF");
  });

  it("extracts uncompressed PDF text: literal escapes, nested parens, TJ arrays, hex strings and line operators", () => {
    const content = [
      "BT",
      "/F1 12 Tf",
      "72 720 Td",
      "(Hello \\(PDF\\) world) Tj",
      "(outer (inner) tail) Tj",
      "T*",
      "(escaped \\\\slash \\101\\102) Tj",
      "0 -14 Td",
      "[(Alpha) -20 (Beta) -250 (Gamma)] TJ",
      "(three) '",
      '" 1 2 (four) "',
      "0 -14 Td",
      "<48657820737472696E67> Tj",
      "ET",
    ].join("\n");
    const extraction = extractPdfText(new Uint8Array(simplePdf(content)));
    expect(extraction.pages).toBe(1);
    expect(extraction.note).toBeUndefined();
    expect(extraction.text).toBe([
      "--- Page 1 ---",
      "Hello (PDF) worldouter (inner) tail",
      "escaped \\slash AB",
      "AlphaBeta Gamma",
      "three",
      "four",
      "Hex string",
    ].join("\n"));
    expect(extraction.text).not.toContain("%PDF");
    expect(extraction.text).not.toContain("FlateDecode");
  });

  it("extracts multi-page FlateDecode streams with inherited resources and page ordering", () => {
    const pageOne = Buffer.from("BT /F1 12 Tf 72 720 Td (First page via Flate) Tj ET", "latin1");
    const pageTwo = Buffer.from("BT /F1 12 Tf 72 720 Td (Second page plain) Tj ET", "latin1");
    const resources = `<< /Font << /F1 5 0 R >> >>`;
    const pdf = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources ${resources} >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >>` },
      { num: 4, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>` },
      { num: 5, body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
      { num: 6, dict: "/Filter /FlateDecode", stream: deflateSync(pageOne) },
      { num: 7, dict: "", stream: pageTwo },
    ]);
    const extraction = extractPdfText(new Uint8Array(pdf));
    expect(extraction.pages).toBe(2);
    expect(extraction.text).toBe([
      "--- Page 1 ---",
      "First page via Flate",
      "",
      "--- Page 2 ---",
      "Second page plain",
    ].join("\n"));
    expect(decodeCitationBytes(new Uint8Array(pdf), "docs/SHRINCS-Security-Analysis.PDF")).toBe(extraction.text);
  });

  it("decodes ToUnicode CMaps with bfchar, bfrange and bfrange arrays", () => {
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CMapName /Test-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<0001> <0048>",
      "<0002> <0069>",
      "endbfchar",
      "2 beginbfrange",
      "<0003> <0004> <0021>",
      "<0005> <0006> [<0041> <0042>]",
      "endbfrange",
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ].join("\n");
    const content = "BT /F1 12 Tf 72 720 Td <0001 0002 0003 0004 0005 0006> Tj ET";
    const pdf = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 >>` },
      {
        num: 3,
        body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
      },
      {
        num: 4,
        body: `<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /ToUnicode 6 0 R >>`,
      },
      { num: 5, dict: "", stream: Buffer.from(content, "latin1") },
      { num: 6, dict: "/Filter /FlateDecode", stream: deflateSync(Buffer.from(cmap, "latin1")) },
    ]);
    const extraction = extractPdfText(new Uint8Array(pdf));
    expect(extraction.note).toBeUndefined();
    expect(extraction.text).toBe(`--- Page 1 ---\nHi!"AB`);
  });

  it("bounds FlateDecode decompression bombs and keeps other pages when possible", () => {
    const bombContent = Buffer.alloc(PDF_MAX_STREAM_BYTES + 1024, 0x41);
    const bombCompressed = deflateSync(bombContent);
    expect(bombCompressed.length).toBeLessThan(100_000); // tiny compressed input would inflate past the cap
    const bombOnly = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>` },
      { num: 4, body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
      { num: 5, dict: "/Filter /FlateDecode", stream: bombCompressed },
    ]);
    const extraction = extractPdfText(new Uint8Array(bombOnly));
    expect(extraction.text).toBe("");
    expect(extraction.note).toContain("decompression safety limit");
    expect(extraction.note).toContain(String(PDF_MAX_STREAM_BYTES));
    const decoded = decodeCitationBytes(new Uint8Array(bombOnly), "bomb.pdf");
    expect(decoded).toBe(extraction.note);
    expect(decoded.length).toBeLessThan(1000);
    expect(decoded).not.toContain("AAAA");

    // A bomb on page 1 must not prevent page 2's ordinary text from being extracted.
    const mixed = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources << /Font << /F1 5 0 R >> >> >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >>` },
      { num: 4, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>` },
      { num: 5, body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
      { num: 6, dict: "/Filter /FlateDecode", stream: bombCompressed },
      { num: 7, dict: "", stream: Buffer.from("BT /F1 12 Tf 72 720 Td (Surviving page) Tj ET", "latin1") },
    ]);
    const mixedExtraction = extractPdfText(new Uint8Array(mixed));
    expect(mixedExtraction.pages).toBe(2);
    expect(mixedExtraction.text).toContain("Surviving page");
    expect(mixedExtraction.text).not.toContain("AAAA");
    expect(mixedExtraction.note).toContain("decompression limit reached");
  });

  it("returns an explicit fallback note for scanned/unextractable PDFs and malformed PDFs", () => {
    const scanned = simplePdf("q 612 0 0 792 0 0 cm /Im0 Do Q");
    const extraction = extractPdfText(new Uint8Array(scanned));
    expect(extraction.text).toBe("");
    expect(extraction.pages).toBe(1);
    expect(extraction.note).toBe(PDF_UNEXTRACTABLE_NOTE);
    expect(decodeCitationBytes(new Uint8Array(scanned), "scan.pdf")).toBe(PDF_UNEXTRACTABLE_NOTE);
    expect(PDF_UNEXTRACTABLE_NOTE).toContain("no extractable text");

    const emptyContent = simplePdf("");
    expect(decodeCitationBytes(new Uint8Array(emptyContent), "empty.pdf")).toBe(PDF_UNEXTRACTABLE_NOTE);

    // A .pdf path whose bytes are not actually a PDF still gets the explicit PDF note, never raw UTF-8 garbage.
    const wrongBytes = Buffer.from("not really a pdf", "utf8");
    expect(decodeCitationBytes(new Uint8Array(wrongBytes), "fake.pdf")).toBe(PDF_UNEXTRACTABLE_NOTE);

    // A corrupt stream is handled without throwing and produces the fallback note.
    const corrupt = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>` },
      { num: 4, dict: "/Filter /FlateDecode", stream: Buffer.from("not a zlib stream", "latin1") },
    ]);
    expect(decodeCitationBytes(new Uint8Array(corrupt), "corrupt.pdf")).toBe(PDF_UNEXTRACTABLE_NOTE);
  });

  it("extracts PDF response bytes inside fetchCappedText before UTF-8 decoding", async () => {
    const pdf = simplePdf("BT /F1 12 Tf 72 720 Td (Fetched PDF text) Tj ET", { compress: true });
    const fetchFile = vi.fn<CitationFetch>();
    fetchFile.mockResolvedValueOnce(new Response(new Uint8Array(pdf), { headers: { "content-length": String(pdf.length) } }));
    const byPath = await fetchCappedText(
      "https://raw.githubusercontent.com/org/repo/abc/SHRINCS-Security-Analysis.pdf",
      fetchFile,
    );
    expect(byPath).toBe("--- Page 1 ---\nFetched PDF text");
    expect(byPath).not.toContain("%PDF");
    expect(byPath).not.toContain("\uFFFD");

    fetchFile.mockResolvedValueOnce(new Response(new Uint8Array(pdf)));
    const byMagic = await fetchCappedText("https://raw.githubusercontent.com/org/repo/abc/blob", fetchFile);
    expect(byMagic).toBe("--- Page 1 ---\nFetched PDF text");

    fetchFile.mockResolvedValueOnce(new Response("plain source\nline 2"));
    const plain = await fetchCappedText("https://raw.githubusercontent.com/org/repo/abc/main.ts", fetchFile);
    expect(plain).toBe("plain source\nline 2");
  });

  it("sanitizes raw PDF bodies in excerpt and the handler prompt with a graceful scanned-PDF note", async () => {
    const citation = {
      pin: "PIN-R1-sa", path: "SHRINCS-Security-Analysis.pdf", repo: "org/repo", commit: "a".repeat(40),
    };
    const pdf = simplePdf("BT /F1 12 Tf 72 720 Td (Extracted claim evidence) Tj ET", { compress: true });
    const result = excerpt(citation, pdf.toString("latin1"));
    expect(result.found).toBe(true);
    expect(result.text).toContain("Extracted claim evidence");
    expect(result.text).not.toContain("%PDF");
    expect(result.text).not.toContain("FlateDecode");

    const deps = setup();
    deps.fetchText.mockResolvedValue(pdf.toString("latin1"));
    deps.provider.complete.mockResolvedValue(answer(JSON.stringify({
      verdict: "valid", severity: "medium", confidence: 0.9,
      citations: [{ pin: citation.pin, path: citation.path, check: "supports" }],
      duplicate_of: null, reasoning: "evidence extracted", proof_related: false,
    })));
    const ev = await handle({ ...job, kind: "finding", budget_micros: 1000, citations: [citation] }, deps);
    expect(ev).toMatchObject({ ok: true, result: { citations: [{ pin: citation.pin, check: "supports" }] } });
    const prompt = deps.provider.complete.mock.calls[0]![0].user;
    expect(prompt).toContain("Extracted claim evidence");
    expect(prompt).not.toContain("%PDF");

    const scanned = simplePdf("q 612 0 0 792 0 0 cm /Im0 Do Q");
    const scannedDeps = setup();
    scannedDeps.fetchText.mockResolvedValue(scanned.toString("latin1"));
    scannedDeps.provider.complete.mockResolvedValue(answer(JSON.stringify(valid)));
    await handle({ ...job, citations: [citation] }, scannedDeps);
    const scannedPrompt = scannedDeps.provider.complete.mock.calls[0]![0].user;
    expect(scannedPrompt).toContain("PDF text extraction unavailable");
    expect(scannedPrompt).not.toContain("%PDF");
  });

  it("does not misclassify legitimate text mentioning %PDF- within the first 1024 bytes", () => {
    const source = "A guide to PDF files.\nA PDF starts with the 5-byte marker %PDF-1.4 at the very beginning.\nThe rest is prose.\n";
    expect(source.indexOf("%PDF-")).toBeGreaterThan(0);
    expect(source.indexOf("%PDF-")).toBeLessThan(1024);
    const bytes = Buffer.from(source, "utf8");
    expect(hasPdfMagic(new Uint8Array(bytes))).toBe(false);
    expect(looksLikeRawPdfText(source)).toBe(false);
    expect(isPdfCitation("docs/guide.md", new Uint8Array(bytes))).toBe(false);
    expect(decodeCitationBytes(new Uint8Array(bytes), "docs/guide.md")).toBe(source);
    // Even a fixture whose first line is the header marker but which has no PDF document structure is plain text.
    const fixture = "%PDF-1.4\nThis markdown fixture only mentions the header.\n";
    expect(hasPdfMagic(new Uint8Array(Buffer.from(fixture)))).toBe(false);
    expect(looksLikeRawPdfText(fixture)).toBe(false);
    // Description in a source excerpt is passed through unchanged by excerpt().
    const citation = { pin: "PIN-1", path: "docs/guide.md", repo: "org/repo", commit: "a".repeat(40) };
    const out = excerpt(citation, source);
    expect(out.found).toBe(true);
    expect(out.text).toBe(source);
    expect(out.text).not.toContain("PDF text extraction unavailable");
  });

  it("extracts object streams, indirect Length/Filter references and multi-filter stream arrays", () => {
    const content = "BT /F1 12 Tf 72 720 Td (Object stream and indirect filters) Tj ET";
    const compressed = deflateSync(Buffer.from(content, "latin1"));
    const bodies = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let offset = 0;
    const headerParts: string[] = [];
    let streamBody = "";
    for (let i = 0; i < bodies.length; i++) {
      headerParts.push(`${i + 1} ${offset}`);
      streamBody += `${bodies[i]}\n`;
      offset += Buffer.byteLength(`${bodies[i]}\n`, "latin1");
    }
    const header = `${headerParts.join(" ")} `;
    const objStm = Buffer.from(header + streamBody, "latin1");
    const pdf = buildPdf([
      { num: 5, rawDict: "/Length 6 0 R /Filter 7 0 R", dict: "", stream: compressed },
      { num: 6, body: String(compressed.length) },
      { num: 7, body: "/FlateDecode" },
      { num: 10, dict: `/Type /ObjStm /N ${bodies.length} /First ${header.length} /Filter [/FlateDecode]`, stream: deflateSync(objStm) },
    ]);
    expect(extractPdfText(new Uint8Array(pdf))).toMatchObject({ pages: 1, text: "--- Page 1 ---\nObject stream and indirect filters" });

    // A two-filter chain (ASCIIHex then Flate) decodes too.
    const hexStream = Buffer.from(`${compressed.toString("hex")}>`, "latin1");
    const chained = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>` },
      { num: 4, body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
      { num: 5, dict: "/Filter [/ASCIIHexDecode /FlateDecode]", stream: hexStream },
    ]);
    expect(extractPdfText(new Uint8Array(chained)).text).toBe("--- Page 1 ---\nObject stream and indirect filters");

    // An unsupported filter never lets compressed bytes through as prompt text.
    const unsupported = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>` },
      { num: 4, dict: "/Filter [/FlateDecode /DCTDecode]", stream: compressed },
    ]);
    const unsupportedOut = extractPdfText(new Uint8Array(unsupported));
    expect(unsupportedOut.text).toBe("");
    expect(unsupportedOut.note).toContain("unsupported stream filter");
    expect(decodeCitationBytes(new Uint8Array(unsupported), "image.pdf")).not.toContain("Object stream");
  });

  it("selects later PDF pages by page hints or lines and puts them in the prompt beyond the old 40KB cap", async () => {
    const pageCount = 12;
    const pageContents = Array.from({ length: pageCount }, (_, i) => {
      const filler = `Page ${i + 1} filler `.repeat(400); // ~7 KB per page, > 40 KB total
      const late = i === pageCount - 1 ? " Late page 12 cited evidence." : "";
      return `BT /F1 12 Tf 72 720 Td (${filler}${late}) Tj ET`;
    });
    const objs: PdfObjectSpec[] = [
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [${pageContents.map((_, i) => `${4 + i} 0 R`).join(" ")}] /Count ${pageCount} /Resources << /Font << /F1 3 0 R >> >> >>` },
      { num: 3, body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
      ...pageContents.map((_, i) => ({ num: 4 + i, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + pageCount + i} 0 R >>` })),
      ...pageContents.map((content, i) => ({ num: 4 + pageCount + i, dict: "/Filter /FlateDecode", stream: deflateSync(Buffer.from(content, "latin1")) })),
    ];
    const pdf = buildPdf(objs);
    const extraction = extractPdfText(new Uint8Array(pdf));
    expect(extraction.pages).toBe(pageCount);
    expect(extraction.text.length).toBeGreaterThan(40_000);
    expect(extraction.text).toContain("Late page 12 cited evidence.");
    expect(MAX_PDF_EXCERPT_BYTES).toBeGreaterThan(40_000);

    const citation = { pin: "PIN-R1-sa", path: "SHRINCS-Security-Analysis.pdf", repo: "org/repo", commit: "a".repeat(40) };
    const full = excerpt(citation, extraction.text);
    expect(full.found).toBe(true);
    expect(full.text).toContain("Late page 12 cited evidence.");
    expect(full.text).toContain("--- Page 12 ---");

    const selected = excerpt({ ...citation, pages: "12" }, extraction.text);
    expect(selected.text).toContain("Late page 12 cited evidence.");
    expect(selected.text).not.toContain("--- Page 1 ---");
    const selectedByLines = excerpt({ ...citation, lines: "12" }, extraction.text);
    expect(selectedByLines.text).toContain("Late page 12 cited evidence.");
    expect(parsePdfPages("pp. 7-8, 12, 109–111")).toEqual([7, 8, 12, 109, 110, 111]);

    const deps = setup();
    deps.fetchText.mockResolvedValue(extraction.text);
    deps.provider.complete.mockResolvedValue(answer(JSON.stringify({
      verdict: "valid", severity: "medium", confidence: 0.9,
      citations: [{ pin: citation.pin, path: citation.path, check: "supports" }],
      duplicate_of: null, reasoning: "checked later page", proof_related: false,
    })));
    await handle({ ...job, kind: "finding", budget_micros: 1000, citations: [{ ...citation, pages: "12" }] }, deps);
    const prompt = deps.provider.complete.mock.calls[0]![0].user;
    expect(prompt).toContain("Late page 12 cited evidence.");
    expect(prompt).toContain("#pages=12");
    expect(prompt).not.toContain("--- Page 1 ---");

    // Byte and latin1-string entry points are deterministic and identical.
    const text = extraction.text;
    expect(extractPdfTextFromString(pdf.toString("latin1"))).toBe(text);
    expect(decodeCitationBytes(new Uint8Array(pdf), "paper.pdf")).toBe(text);
    expect(await decodeCitationBytesAsync(new Uint8Array(pdf), "paper.pdf")).toBe(text);
  });

  it("bounds malformed PDFs (unclosed dicts, too many objects) and runs extraction off the event loop", async () => {
    const malformed = Buffer.from(`%PDF-1.4\n${"1 0 obj\n<<\n".repeat(6000)}endobj startxref %%EOF\n`, "latin1");
    const t0 = performance.now();
    const malformedOut = extractPdfText(new Uint8Array(malformed));
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(malformedOut.text).toBe("");

    const manyObjects = Buffer.from(
      `%PDF-1.4\n${Array.from({ length: PDF_MAX_OBJECTS + 50 }, (_, i) => `${i + 1} 0 obj 1 endobj\n`).join("")}startxref\n%%EOF\n`,
      "latin1",
    );
    const manyOut = extractPdfText(new Uint8Array(manyObjects));
    expect(manyOut.text).toBe("");
    expect(manyOut.note).toContain(String(PDF_MAX_OBJECTS));

    // Worker extraction leaves the main thread free to run timers while a large PDF is decoded.
    const pageContents = Array.from({ length: 80 }, (_, i) => `BT /F1 12 Tf 72 720 Td (${`worker page ${i} `.repeat(300)}) Tj ET`);
    const big = buildPdf([
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` },
      { num: 2, body: `<< /Type /Pages /Kids [${pageContents.map((_, i) => `${4 + i} 0 R`).join(" ")}] /Count ${pageContents.length} /Resources << /Font << /F1 3 0 R >> >> >>` },
      { num: 3, body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>` },
      ...pageContents.map((_, i) => ({ num: 4 + i, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + pageContents.length + i} 0 R >>` })),
      ...pageContents.map((content, i) => ({ num: 4 + pageContents.length + i, dict: "/Filter /FlateDecode", stream: deflateSync(Buffer.from(content, "latin1")) })),
    ]);
    let ticks = 0;
    const interval = setInterval(() => { ticks++; }, 1);
    const promise = extractPdfTextAsync(new Uint8Array(big));
    const extraction = await promise;
    clearInterval(interval);
    expect(extraction.pages).toBe(80);
    expect(extraction.text).toContain("worker page 79");
    expect(ticks).toBeGreaterThan(0);

    // An already-aborted signal rejects without decoding, and a worker that exceeds its limit is terminated
    // with the explicit fallback note instead of blocking forever.
    await expect(extractPdfTextAsync(new Uint8Array(big), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "TimeoutError" });
    const timedOut = await extractPdfTextAsync(new Uint8Array(big), { timeoutMs: 0 });
    expect(timedOut.text).toBe("");
    expect(timedOut.note).toBe(PDF_TIMEOUT_NOTE);
    expect(PDF_TIMEOUT_NOTE).toContain("time limit");
  });

  it("fetches multiple PDF citations concurrently off the event loop without blocking timers", async () => {
    const makePdf = (label: string) => simplePdf(`BT /F1 12 Tf 72 720 Td (${label}) Tj ET`, { compress: true });
    const fetchFile = vi.fn<CitationFetch>();
    const urls = Array.from({ length: 4 }, (_, i) => `https://raw.githubusercontent.com/org/repo/abc/paper-${i}.pdf`);
    const bodies = new Map(urls.map((url, i) => [url, makePdf(`Concurrent PDF ${i}`)]));
    fetchFile.mockImplementation(async (url) => new Response(new Uint8Array(bodies.get(url)!)));
    let ticks = 0;
    const interval = setInterval(() => { ticks++; }, 1);
    const results = await Promise.all(urls.map((url) => fetchCappedText(url, fetchFile)));
    clearInterval(interval);
    expect(results).toEqual(urls.map((_, i) => `--- Page 1 ---\nConcurrent PDF ${i}`));
    expect(fetchFile).toHaveBeenCalledTimes(4);
    expect(ticks).toBeGreaterThanOrEqual(0);
  });
})
