import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signInternalNow } from "../../../checker/src/internal-hmac.ts";
import { TaskApiClient, TaskApiError } from "../lib/task-api.ts";

const base = "https://api.invalid";
const secret = async () => "test-key";
const stall = () => new Promise<Response>(() => {});
const timeout = { name: "TimeoutError", message: "HTTP request timed out" };

beforeEach(() => {
  // The public Promise boundary runs its own Effect runtime.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(Date.now()) * 1_000_000n);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("reports only the last phase across three deadlines and replays the exact signed bytes", async () => {
  const onPostEventTimeout = vi.fn();
  const now = vi.fn(() => new Date("2026-12-10T12:00:00Z"));
  const cancel = vi.fn();
  const sends: RequestInit[] = [];
  const api = new TaskApiClient({
    base, now, onPostEventTimeout,
    secret: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return secret();
    },
    fetch: async (_, init) => {
      sends.push(init!);
      return sends.length === 3 ? stall() : new Response(new ReadableStream({ cancel }));
    },
  });
  const rejected = expect(api.postEvent({ text: "é\n" }, "delivery")).rejects.toMatchObject(timeout);
  await vi.advanceTimersByTimeAsync(100 + 24_750);
  await rejected;
  expect(onPostEventTimeout.mock.calls).toEqual([[
    { phase: "waiting_headers", retryCount: 2, timeoutMs: 8000, elapsedMs: 24_750 },
  ]]);
  expect(now).toHaveBeenCalledTimes(1);
  expect(sends).toHaveLength(3);
  expect(cancel).toHaveBeenCalledTimes(2);
  const body = '{"text":"é\\n"}';
  const headers = signInternalNow("test-key", body, { now: now.mock.results[0]!.value, delivery: "delivery" });
  for (const send of sends) {
    expect(send).toMatchObject({ body, headers, redirect: "manual" });
    expect(send.signal?.aborted).toBe(true);
  }
});

it("isolates overlapping reports and preserves both rejections when the sink throws", async () => {
  const onPostEventTimeout = vi.fn(() => { throw new Error("sink failed"); });
  const api = new TaskApiClient({
    base, secret, onPostEventTimeout, retries: 0, timeoutMs: 40,
    fetch: async (_, init) => init?.body === "{}" ? new Response(new ReadableStream()) : stall(),
  });
  const body = expect(api.postEvent({})).rejects.toMatchObject(timeout);
  await vi.advanceTimersByTimeAsync(10);
  const headers = expect(api.postEvent({ second: true })).rejects.toMatchObject(timeout);
  await vi.advanceTimersByTimeAsync(40);
  await Promise.all([body, headers]);
  expect(onPostEventTimeout.mock.calls).toEqual([
    [{ phase: "reading_body", retryCount: 0, timeoutMs: 40, elapsedMs: 40 }],
    [{ phase: "waiting_headers", retryCount: 0, timeoutMs: 40, elapsedMs: 40 }],
  ]);
});

it("stays silent on recovered duplicate, success, HTTP failure and an identical port timeout", async () => {
  const onPostEventTimeout = vi.fn();
  const lookalike = new DOMException(timeout.message, timeout.name);
  const fetch = vi.fn(stall)
    .mockImplementationOnce(stall)
    .mockResolvedValueOnce(Response.json({ reason: "duplicate-delivery" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ result: 1 }))
    .mockResolvedValueOnce(Response.json({ reason: "private" }, { status: 400 }))
    .mockRejectedValue(lookalike);
  const api = new TaskApiClient({ base, secret, fetch, onPostEventTimeout, sleep: async () => {} });
  const recovered = api.postEvent({});
  await vi.advanceTimersByTimeAsync(8000);
  expect(await recovered).toMatchObject({ duplicate: true });
  expect(await api.postEvent({})).toMatchObject({ result: 1 });
  await expect(api.postEvent({})).rejects.toBeInstanceOf(TaskApiError);
  await expect(api.postEvent({})).rejects.toBe(lookalike);
  expect(onPostEventTimeout).not.toHaveBeenCalled();
});

it("ignores deadlines outside signed event POSTs", async () => {
  const onPostEventTimeout = vi.fn();
  const api = new TaskApiClient({ base, secret, fetch: stall, onPostEventTimeout, retries: 0 });
  const rejected = [
    api.call("POST", "/internal/events", { signed: false, idempotent: false }),
    api.call("GET", "/internal/events", { idempotent: true }),
    api.call("POST", "/internal/other", { idempotent: false }),
  ].map((call) => expect(call).rejects.toMatchObject(timeout));
  await vi.advanceTimersByTimeAsync(8000);
  await Promise.all(rejected);
  expect(onPostEventTimeout).not.toHaveBeenCalled();
});
