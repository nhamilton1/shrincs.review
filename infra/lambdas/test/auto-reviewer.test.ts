import { envelope, RETRY_NOTE, type AutoReviewJob } from "@shrincs/checker";
import { expect, it, vi } from "vitest";
import { handle, MODEL_CALL_REJECTED } from "../auto-reviewer/handler.ts";
import type { ModelProvider } from "../orchestrator/providers.ts";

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
  expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ error: "model output failed validation twice", cost_micros: 6 }));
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
