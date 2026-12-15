import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type CitationFetch, fetchCappedText, fetchCitation, TASK_API_RETRIES, TASK_API_TIMEOUT_MS } from "../auto-reviewer/main.ts";

const url = "https://example.invalid/file";
const fetchFile = vi.fn<CitationFetch>();
/** Jitter fixed at the middle of its [0, 150) ms range. */
const midRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };
const fetchWithMidJitter = () => fetchCitation(url, fetchFile).pipe(Effect.provideService(Random.Random, midRandom), Effect.runPromise);

beforeEach(() => {
  fetchFile.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("backs off on 429 and 5xx with additive jitter", async () => {
  fetchFile.mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response("excerpt"));
  const result = fetchWithMidJitter();
  await vi.advanceTimersByTimeAsync(324);
  expect(fetchFile).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(575);
  expect(fetchFile).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe("excerpt");
  expect(fetchFile.mock.calls.map(([u, init]) => [u, init.redirect])).toEqual([[url, "error"], [url, "error"], [url, "error"]]);
});

it("keeps the jitter below 150 ms", async () => {
  const highRandom: Random.Random = { nextDoubleUnsafe: () => 0.9999, nextIntUnsafe: () => 0 };
  fetchFile.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response("excerpt"));
  const result = fetchCitation(url, fetchFile).pipe(Effect.provideService(Random.Random, highRandom), Effect.runPromise);
  await vi.advanceTimersByTimeAsync(398);
  expect(fetchFile).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe("excerpt");
});

it("gives each attempt a fresh 15 s deadline that aborts the hung request", async () => {
  const signals: AbortSignal[] = [];
  fetchFile.mockImplementation((_u, init) => {
    signals.push(init.signal!);
    if (signals.length === 2) return Promise.resolve(new Response("late"));
    return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  });
  const result = fetchWithMidJitter();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(signals.map((s) => s.aborted)).toEqual([false]);
  await vi.advanceTimersByTimeAsync(1);
  expect(signals.map((s) => s.aborted)).toEqual([true]);
  await vi.advanceTimersByTimeAsync(324);
  expect(fetchFile).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe("late");
  expect(signals).toHaveLength(2);
});

it("fails a request that times out three times with a TimeoutError", async () => {
  fetchFile.mockImplementation(() => new Promise<Response>(() => {}));
  const result = expect(fetchCappedText(url, fetchFile)).rejects.toMatchObject({
    name: "TimeoutError", message: "The operation was aborted due to timeout",
  });
  await vi.runAllTimersAsync();
  await result;
  expect(fetchFile).toHaveBeenCalledTimes(3);
});

it("propagates the last statusless failure after three attempts", async () => {
  const error = new TypeError("fetch failed");
  fetchFile.mockRejectedValueOnce(new Error("reset")).mockRejectedValueOnce(new Error("timeout")).mockRejectedValue(error);
  const result = expect(fetchCappedText(url, fetchFile)).rejects.toBe(error);
  await vi.runAllTimersAsync();
  await result;
  expect(fetchFile).toHaveBeenCalledTimes(3);
});

it("returns null for missing citations and fails other permanent errors immediately", async () => {
  fetchFile.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(fetchCappedText(url, fetchFile)).resolves.toBeNull();
  await expect(fetchCappedText(url, fetchFile)).rejects.toMatchObject({ status: 403, message: "HTTP 403" });
  expect(fetchFile).toHaveBeenCalledTimes(2);
});

it("configures TaskApiClient with 25 s timeout and 4 retries", () => {
  expect(TASK_API_TIMEOUT_MS).toBe(25_000);
  expect(TASK_API_RETRIES).toBe(4);
});
