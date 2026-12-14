import type { AutoReviewJob } from "@shrincs/checker";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutoReviewerDeps } from "../auto-reviewer/handler.ts";
import { handler } from "../auto-reviewer/main.ts";

vi.mock("../auto-reviewer/handler.ts", () => ({
  handle: async (_job: AutoReviewJob, deps: AutoReviewerDeps) => ({ text: await deps.fetchText("https://example.invalid/file") }),
}));

const job = { model: "us.anthropic.claude-opus-5-5" } as AutoReviewJob;
const fetchFile = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("AUTO_REVIEW", "1");
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("TASK_API_BASE", "https://example.invalid");
  vi.stubEnv("INTERNAL_HMAC_SECRET_ARN", "test");
  vi.stubGlobal("fetch", fetchFile.mockReset());
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("backs off on 429 and 5xx with additive jitter and a fresh deadline per fetch", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const timeout = vi.spyOn(AbortSignal, "timeout");
  fetchFile.mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response("excerpt"));
  const result = handler(job);
  await vi.advanceTimersByTimeAsync(324);
  expect(fetchFile).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(575);
  expect(fetchFile).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual({ text: "excerpt" });
  expect(timeout.mock.calls).toEqual([[15_000], [15_000], [15_000]]);
});

it("propagates the last statusless failure after three attempts", async () => {
  const error = new TypeError("fetch failed");
  fetchFile.mockRejectedValueOnce(new Error("reset")).mockRejectedValueOnce(new Error("timeout")).mockRejectedValue(error);
  const result = expect(handler(job)).rejects.toBe(error);
  await vi.runAllTimersAsync();
  await result;
  expect(fetchFile).toHaveBeenCalledTimes(3);
});

it("returns null for missing citations and fails other permanent errors immediately", async () => {
  fetchFile.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(handler(job)).resolves.toEqual({ text: null });
  await expect(handler(job)).rejects.toMatchObject({ status: 403, message: "HTTP 403" });
  expect(fetchFile).toHaveBeenCalledTimes(2);
});
