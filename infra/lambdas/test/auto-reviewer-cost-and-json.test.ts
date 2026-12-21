import { envelope, type AutoReviewJob } from "@shrincs/checker";
import { describe, expect, it, vi } from "vitest";
import { AUTO_REVIEW_SYSTEM } from "@shrincs/checker";
import {
  buildConverseInput,
  decideConverseCache,
  PromptCachingBedrockProvider,
  responseFromConverse,
  supportsExplicitCachePoint,
} from "../auto-reviewer/bedrock.ts";
import { isRetryableBedrockThrottle } from "../orchestrator/providers.ts";
import {
  buildStaticSystemPrompt,
  buildUserPrompt,
  duplicateReferenceError,
  handle,
  parseModelReviewOutput,
  repairJsonSyntax,
} from "../auto-reviewer/handler.ts";
import { MAX_OUTPUT_TOKENS } from "../auto-reviewer/main.ts";
import type { ModelProvider, ModelResponse } from "../orchestrator/providers.ts";

const job: AutoReviewJob = {
  job_id: "job-1",
  kind: "finding",
  object: "FND-000010",
  content_hash: "hash",
  record: envelope("A finding record", "FND-000010", null),
  citations: [],
  neighbours: [],
  severity_policy: "SEVERITY RULES: high means exploitable.",
  budget_micros: 10_000_000,
  model: "global.amazon.ergo-1.0",
};

const valid = {
  verdict: "invalid",
  severity: null,
  confidence: 0.9,
  citations: [],
  duplicate_of: null,
  reasoning: "The claim does not follow from the record.",
  proof_related: false,
};

function response(overrides: Partial<ModelResponse> = {}): ModelResponse {
  return {
    text: JSON.stringify(valid),
    stopReason: "end_turn",
    usage: { inputTokens: 1200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...overrides,
  };
}

function setup(complete: ModelProvider["complete"]) {
  const logs: string[] = [];
  return {
    logs,
    deps: {
      provider: { name: "bedrock" as const, model: job.model, complete },
      price: { input: 1, output: 3, cache_read: 0.03, cache_write: 1.25 },
      maxOutputTokens: 16_000,
      fetchText: async () => "code",
      report: async () => {},
      log: (line: string) => { logs.push(line); },
    },
  };
}

describe("prompt caching on the static system prefix", () => {
  it("disables Ergo single-turn cachePoint by default while preserving model capability and explicit opt-in", () => {
    expect(supportsExplicitCachePoint("global.amazon.ergo-1.0")).toBe(true);
    expect(supportsExplicitCachePoint("us.anthropic.claude-opus-5-5")).toBe(true);
    expect(supportsExplicitCachePoint("global.xai.grok-4.7")).toBe(false);
    expect(supportsExplicitCachePoint("global.moonshotai.kimi-k3.1")).toBe(false);

    expect(decideConverseCache("global.amazon.ergo-1.0")).toBe(false);
    expect(decideConverseCache("global.amazon.ergo-1.0", { expectedReuse: 1 })).toBe(false);
    expect(decideConverseCache("global.amazon.ergo-1.0", { expectedReuse: 1, enableExplicitCache: true })).toBe(true);
    expect(decideConverseCache("global.amazon.ergo-1.0", { expectedReuse: 4 })).toBe(true);
    expect(decideConverseCache("us.anthropic.claude-opus-5-5")).toBe(true);
    expect(decideConverseCache("global.xai.grok-4.7", { enableExplicitCache: true })).toBe(false);
    expect(decideConverseCache("global.moonshotai.kimi-k3.1", { enableExplicitCache: true })).toBe(false);
  });

  it("places a cachePoint after system when enabled, but never for Grok/Kimi or after the unique user prompt", () => {
    const req = { system: "STATIC", user: "UNIQUE", maxTokens: 100 };
    expect(buildConverseInput("global.amazon.ergo-1.0", req).system).toEqual([{ text: "STATIC" }]);
    expect(buildConverseInput("global.amazon.ergo-1.0", req, true).system).toEqual([
      { text: "STATIC" },
      { cachePoint: { type: "default" } },
    ]);
    expect(buildConverseInput("us.anthropic.claude-opus-5-5", req).system).toEqual([
      { text: "STATIC" },
      { cachePoint: { type: "default" } },
    ]);
    expect(buildConverseInput("global.xai.grok-4.7", req).system).toEqual([{ text: "STATIC" }]);
    expect(buildConverseInput("global.amazon.ergo-1.0", req, true).messages).toEqual([
      { role: "user", content: [{ text: "UNIQUE" }] },
    ]);
  });

  it("sends the cachePoint through ConverseCommand only when opted in and reports cache read/write tokens", async () => {
    const send = vi.fn(async (_command: unknown) => ({
      output: { message: { content: [{ text: JSON.stringify(valid) }] } },
      stopReason: "end_turn",
      usage: { inputTokens: 500, outputTokens: 20, cacheReadInputTokens: 1500, cacheWriteInputTokens: 0 },
    }));
    const provider = new PromptCachingBedrockProvider({ send } as never, "global.amazon.ergo-1.0");
    const out = await provider.complete({ system: "STATIC", user: "UNIQUE", maxTokens: 100 });
    expect(out.usage).toEqual({ inputTokens: 500, outputTokens: 20, cacheReadTokens: 1500, cacheWriteTokens: 0 });
    const defaultSent = send.mock.calls[0]![0] as unknown as { input: { system: unknown[]; messages: unknown[] } };
    expect(defaultSent.input.system).toEqual([{ text: "STATIC" }]);
    expect(defaultSent.input.messages).toEqual([{ role: "user", content: [{ text: "UNIQUE" }] }]);

    const optedIn = new PromptCachingBedrockProvider({ send } as never, "global.amazon.ergo-1.0", { enableExplicitCache: true });
    await optedIn.complete({ system: "STATIC", user: "UNIQUE", maxTokens: 100 });
    const sent = send.mock.calls[1]![0] as unknown as { input: { system: unknown[]; messages: unknown[] } };
    expect(sent.input.system).toEqual([{ text: "STATIC" }, { cachePoint: { type: "default" } }]);
    expect(responseFromConverse({ usage: { inputTokens: 1, outputTokens: 2 } }).usage).toEqual({
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
    });
  });

  it("moves the static severity policy into the cached system prefix exactly once", () => {
    const system = buildStaticSystemPrompt(job.severity_policy);
    const user = buildUserPrompt(job, []);
    expect(system.startsWith(AUTO_REVIEW_SYSTEM)).toBe(true);
    expect(system).toContain("SEVERITY RULES: high means exploitable.");
    expect(user).toContain("A finding record");
    expect(user).not.toContain("SEVERITY RULES: high means exploitable.");
    expect(user).not.toContain("## Severity policy");
    expect(system.split("SEVERITY RULES: high means exploitable.")).toHaveLength(2);
  });
});

describe("robust model JSON extraction without loosening schema validation", () => {
  const parse = (text: string) => parseModelReviewOutput(text, "finding", []);

  it("recovers JSON wrapped in prose before and after it", () => {
    const parsed = parse(`Let me verify the claim first.\n\n${JSON.stringify(valid)}\n\nThat is my final answer.`);
    expect(parsed).toMatchObject({ ok: true, recovery: "embedded", value: { verdict: "invalid" } });
  });

  it("recovers fenced JSON with surrounding prose, uppercase language tag or trailing spaces", () => {
    const fenced = parse("Here is the result:\n```JSON\n" + JSON.stringify(valid) + "\n```  \nThanks");
    expect(fenced).toMatchObject({ ok: true, recovery: "fenced", value: { verdict: "invalid" } });
    const noNewline = parse("```json " + JSON.stringify(valid) + "```");
    expect(noNewline.ok).toBe(true);
  });

  it("repairs literal control characters inside strings and trailing commas", () => {
    const raw = `{
      "verdict": "invalid",
      "severity": null,
      "confidence": 0.9,
      "citations": [],
      "duplicate_of": null,
      "reasoning": "line one
line two	tabbed",
      "proof_related": false,
    }`;
    expect(parse(raw)).toMatchObject({ ok: true, recovery: "repaired", value: { reasoning: "line one\nline two\ttabbed" } });
    expect(repairJsonSyntax('{"a":"x\\ny","b":[1,2,],}')).toEqual({ text: '{"a":"x\\ny","b":[1,2]}', changed: true });
  });

  it("keeps strict schema rejection and reports the schema error rather than 'not JSON'", () => {
    const bad = parse(`prose\n${JSON.stringify({ ...valid, verdict: "valid", severity: null })}`);
    expect(bad).toEqual({ ok: false, error: "severity required for a valid finding", recovery: "none" });
    expect(parse(`prose ${JSON.stringify({ ...valid, unexpected: true })}`).ok).toBe(false);
    expect(parse("not json at all")).toEqual({ ok: false, error: "not JSON", recovery: "none" });
  });

  it("does not retry a truncated max_tokens answer, avoiding a second full-context call", async () => {
    const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue(
      response({ text: "{\"verdict\":\"valid\"", stopReason: "max_tokens" }),
    );
    const { deps, logs } = setup(complete);
    const ev = await handle(job, deps);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(ev).toMatchObject({ ok: false, error: expect.stringMatching(/truncated \(max_tokens, not retried\)/) });
    const call = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).find((l) => l.msg === "auto-review.model-call");
    expect(call).toMatchObject({ model: job.model, attempt: 1, stop: "max_tokens", output_valid: false });
  });

  it("gives Ergo 1.0 enough output budget for reasoning tokens plus the JSON answer", async () => {
    expect(MAX_OUTPUT_TOKENS["global.amazon.ergo-1.0"]).toBeGreaterThanOrEqual(32_000);
    const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue(response());
    const { deps, logs } = setup(complete);
    await handle(job, { ...deps, maxOutputTokens: MAX_OUTPUT_TOKENS["global.amazon.ergo-1.0"] });
    expect(complete.mock.calls[0]![0].maxTokens).toBe(32_000);
    const call = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).find((l) => l.msg === "auto-review.model-call");
    expect(call).toMatchObject({ model: job.model, max_tokens: 32_000, output_tokens: 40 });
  });

  it("rejects duplicate_of a later finding at the Lambda boundary so the model retries instead of failing the job", async () => {
    const later = {
      ...valid, verdict: "duplicate", severity: null, duplicate_of: "FND-000011",
      reasoning: "Same claim as the later finding.",
    };
    expect(duplicateReferenceError(job, { ...valid, verdict: "duplicate", severity: null, duplicate_of: "FND-000011", confidence: 0.9, citations: [], reasoning: "x", proof_related: false })).toBe(
      "duplicate_of FND-000011 is not earlier than FND-000010",
    );
    const complete = vi.fn<ModelProvider["complete"]>()
      .mockResolvedValueOnce(response({ text: JSON.stringify(later) }))
      .mockResolvedValueOnce(response({ text: JSON.stringify(valid) }));
    const { deps, logs } = setup(complete);
    const ev = await handle(job, deps);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(ev).toMatchObject({ ok: true, attempts: 2, result: { verdict: "invalid" } });
    const callLogs = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === "auto-review.model-call");
    expect(callLogs[0]).toMatchObject({ attempt: 1, output_valid: false, error: "duplicate_of FND-000011 is not earlier than FND-000010" });
    expect(callLogs[1]).toMatchObject({ attempt: 2, output_valid: true });
  });

  it("recognizes retryable Bedrock throttle/503 errors only (never retrying uncertain 500s)", () => {
    expect(isRetryableBedrockThrottle({ name: "ThrottlingException" })).toBe(true);
    expect(isRetryableBedrockThrottle({ name: "TooManyRequestsException" })).toBe(true);
    expect(isRetryableBedrockThrottle({ name: "ServiceUnavailableException" })).toBe(true);
    expect(isRetryableBedrockThrottle({ $metadata: { httpStatusCode: 429 } })).toBe(true);
    expect(isRetryableBedrockThrottle({ $metadata: { httpStatusCode: 503 } })).toBe(true);
    expect(isRetryableBedrockThrottle({ name: "ValidationException", $metadata: { httpStatusCode: 400 } })).toBe(false);
    expect(isRetryableBedrockThrottle({ $metadata: { httpStatusCode: 500 } })).toBe(false);
    expect(isRetryableBedrockThrottle(new Error("boom"))).toBe(false);
  });

  it("caps persistent 429 retries at 3 total attempts and settles zero cost when rejected before inference", async () => {
    const throttled = vi.fn<ModelProvider["complete"]>().mockRejectedValue(
      Object.assign(new Error("rate limited"), { name: "ThrottlingException", $metadata: { httpStatusCode: 429 } }),
    );
    const { deps } = setup(throttled);
    const ev = await handle(job, deps);
    expect(throttled).toHaveBeenCalledTimes(3);
    expect(ev).toMatchObject({ ok: false, cost_micros: 0 });
  });

  it("retries a 429 throttle cheaply and succeeds without escalating to a pricier panel member", async () => {
    const validOut = {
      verdict: "invalid", severity: null, confidence: 0.9, citations: [],
      duplicate_of: null, reasoning: "The claim does not follow from the record.", proof_related: false,
    };
    const ergo = vi.fn<ModelProvider["complete"]>()
      .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { name: "ThrottlingException", $metadata: { httpStatusCode: 429 } }))
      .mockResolvedValue(response({ text: JSON.stringify(validOut) }));
    const grok = vi.fn<ModelProvider["complete"]>().mockResolvedValue(response({ text: JSON.stringify(validOut) }));
    const kimi = vi.fn<ModelProvider["complete"]>().mockResolvedValue(response({ text: JSON.stringify(validOut) }));
    const logs: string[] = [];
    const price = { input: 1, output: 3, cache_read: 0.03, cache_write: 1.25 };
    const ev = await handle(job, {
      panel: [
        { provider: { name: "bedrock", model: "global.amazon.ergo-1.0", complete: ergo }, price, maxOutputTokens: 16_000 },
        { provider: { name: "bedrock", model: "global.xai.grok-4.7", complete: grok }, price, maxOutputTokens: 16_000 },
        { provider: { name: "bedrock", model: "global.moonshotai.kimi-k3.1", complete: kimi }, price, maxOutputTokens: 16_000 },
      ],
      fetchText: async () => "code",
      report: async () => {},
      log: (line) => { logs.push(line); },
    });
    expect(ergo).toHaveBeenCalledTimes(2);
    expect(grok).toHaveBeenCalledTimes(1);
    expect(kimi).not.toHaveBeenCalled();
    expect(ev).toMatchObject({ ok: true, model: "global.amazon.ergo-1.0+global.xai.grok-4.7", result: { verdict: "invalid" } });
  });

  it("aborts the request and releases in-flight budget on provider timeout so subsequent members run within budget", async () => {
    const validOut = {
      verdict: "invalid", severity: null, confidence: 0.9, citations: [],
      duplicate_of: null, reasoning: "The claim does not follow from the record.", proof_related: false,
    };
    let seenSignal: AbortSignal | undefined;
    const hanging = vi.fn<ModelProvider["complete"]>().mockImplementation((_req, signal) => {
      seenSignal = signal;
      return new Promise(() => {});
    });
    const cheap = vi.fn<ModelProvider["complete"]>().mockResolvedValue(response({
      text: JSON.stringify(validOut),
      usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }));
    const price = { input: 0, output: 10, cache_read: 0, cache_write: 0 };
    const logs: string[] = [];
    // With quorum: 1, `hanging` runs first (worst = 100 µUSD) and times out -> books 100 and releases inFlight.
    // Remaining budget is 250 - 100 = 150 >= 100, so `cheap` MUST be admitted (fails if inFlight leaked!) and settles at 10 µUSD.
    const ev = await handle({ ...job, budget_micros: 250 }, {
      quorum: 1,
      panel: [
        { provider: { name: "bedrock", model: "global.amazon.ergo-1.0", complete: hanging }, price, maxOutputTokens: 10 },
        { provider: { name: "bedrock", model: "global.xai.grok-4.7", complete: cheap }, price, maxOutputTokens: 10 },
      ],
      callTimeoutMs: 25,
      fetchText: async () => "code",
      report: async () => {},
      log: (line) => { logs.push(line); },
    });
    expect(hanging).toHaveBeenCalledTimes(1);
    expect(seenSignal?.aborted).toBe(true);
    expect(cheap).toHaveBeenCalledTimes(1);
    expect(ev).toMatchObject({ ok: true, cost_micros: 110, result: { verdict: "invalid" } });
    const panelLog = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === "auto-review.panel");
    expect(panelLog).toMatchObject({ cost_micros: 110, attempts: 2 });
  });

  it("avoids retry when prose/fences or minor syntax hid a valid answer, and logs detailed usage", async () => {
    const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue(
      response({
        text: "Explanation first.\n```json\n" + JSON.stringify(valid) + "\n```\nDone.",
        usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 1900, cacheWriteTokens: 80 },
      }),
    );
    const { deps, logs } = setup(complete);
    const ev = await handle(job, deps);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(ev).toMatchObject({ ok: true, attempts: 1, cost_micros: 1000 + 150 + 1900 * 0.03 + 80 * 1.25 });
    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const callLog = parsedLogs.find((l) => l.msg === "auto-review.model-call");
    expect(callLog).toMatchObject({
      job: job.job_id, model: job.model, attempt: 1,
      input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 1900, cache_write_input_tokens: 80,
      output_valid: true, output_recovery: "fenced",
    });
    const completion = parsedLogs.find((l) => l.msg === "auto-review.complete");
    expect(completion).toMatchObject({
      ok: true, attempts: 1, cost_micros: expect.any(Number),
      model_usage: [{ model: job.model, calls: 1, input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 1900, cache_write_input_tokens: 80 }],
    });
  });
});
