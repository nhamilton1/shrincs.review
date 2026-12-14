import type { AutoReviewJob } from "@shrincs/checker";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutoReviewerDeps } from "../auto-reviewer/handler.ts";
import { handler } from "../auto-reviewer/main.ts";

vi.mock("../auto-reviewer/handler.ts", () => ({
  handle: async (_job: AutoReviewJob, deps: AutoReviewerDeps) => ({ text: await deps.fetchText("https://example.invalid/file") }),
}));

const job = { model: "us.anthropic.claude-opus-5-5" } as AutoReviewJob;
const fetchFile = vi.fn<typeof fetch>();
const cap = 2 * 1024 * 1024;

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
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([404, 403])("discards HTTP %i without reading or waiting for cancellation", async (status) => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const pull = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel, pull }, { highWaterMark: 0 });
  fetchFile.mockResolvedValueOnce(new Response(body, { status }));
  if (status === 404) await expect(handler(job)).resolves.toEqual({ text: null });
  else await expect(handler(job)).rejects.toMatchObject({ status, message: "HTTP 403" });
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

it("keeps a 404 miss when cancel throws synchronously", async () => {
  const response = new Response("missing", { status: 404 });
  const cancel = vi.spyOn(response.body!, "cancel").mockImplementation(() => { throw false; });
  fetchFile.mockResolvedValueOnce(response);
  await expect(handler(job)).resolves.toEqual({ text: null });
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(["throws", "rejects"])("cancels each discarded response before retry even when cleanup %s", async (mode) => {
  const events: string[] = [];
  fetchFile.mockImplementation(async () => {
    const status = fetchFile.mock.calls.length === 1 ? 429 : 503;
    events.push(`fetch ${status}`);
    const response = new Response("discard", { status });
    vi.spyOn(response.body!, "cancel").mockImplementation(() => {
      events.push(`cancel ${status}`);
      if (mode === "throws") throw false;
      return Promise.reject(new Error("cleanup failed"));
    });
    return response;
  });
  const result = expect(handler(job)).rejects.toMatchObject({ status: 503, message: "HTTP 503" });
  await Promise.all([result, vi.runAllTimersAsync()]);
  expect(events).toEqual(["fetch 429", "cancel 429", "fetch 503", "cancel 503", "fetch 503", "cancel 503"]);
});

it("cancels before retrying a throwing citation header accessor and returns the next response", async () => {
  const events: string[] = [];
  fetchFile.mockImplementation(async () => {
    const attempt = fetchFile.mock.calls.length;
    events.push(`fetch ${attempt}`);
    const response = new Response(attempt === 1 ? "discard" : "source");
    if (attempt === 1) {
      vi.spyOn(response.headers, "get").mockImplementation(() => {
        throw new Error("unreadable citation header");
      });
    }
    vi.spyOn(response.body!, "cancel").mockImplementation(async () => { events.push(`cancel ${attempt}`); });
    return response;
  });
  const result = expect(handler(job)).resolves.toEqual({ text: "source" });
  await Promise.all([result, vi.runAllTimersAsync()]);
  expect(events).toEqual(["fetch 1", "cancel 1", "fetch 2", "cancel 2"]);
});

it.each(["declared", "streamed"])("cancels and unlocks all three %s oversize bodies", async (kind) => {
  const bodies: ReadableStream<Uint8Array>[] = [];
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.enqueue(new Uint8Array(cap));
    controller.enqueue(Uint8Array.of(1));
  });
  fetchFile.mockImplementation(async () => {
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    bodies.push(body);
    return new Response(body, { headers: { "content-length": kind === "declared" ? String(cap + 1) : "1" } });
  });
  const result = expect(handler(job)).rejects.toThrow(`response exceeds ${cap} bytes`);
  await vi.runAllTimersAsync();
  await result;
  expect(pull).toHaveBeenCalledTimes(kind === "declared" ? 0 : 3);
  expect(cancel).toHaveBeenCalledTimes(3);
  expect(bodies.map((body) => body.locked)).toEqual([false, false, false]);
});

it("unlocks after decoding a split UTF-8 character at the exact byte cap", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(cap - 3).fill(97));
      controller.enqueue(Uint8Array.of(0xe2));
      controller.enqueue(Uint8Array.of(0x82, 0xac));
      controller.close();
    },
  });
  fetchFile.mockResolvedValueOnce(new Response(body, { headers: { "content-length": String(cap) } }));
  await expect(handler(job)).resolves.toEqual({ text: `${"a".repeat(cap - 3)}€` });
  expect(body.locked).toBe(false);
});

it("unlocks on read failure without replacing the rejection", async () => {
  const failure = Object.assign(new Error("read failed"), { status: 400 });
  const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(failure) });
  fetchFile.mockResolvedValueOnce(new Response(body));
  await expect(handler(job)).rejects.toBe(failure);
  expect(body.locked).toBe(false);
});

it("returns the text and still cancels when releaseLock throws", async () => {
  const response = new Response("source");
  const body = response.body!;
  const reader = body.getReader();
  const release = reader.releaseLock.bind(reader);
  vi.spyOn(reader, "releaseLock").mockImplementation(() => { release(); throw false; });
  vi.spyOn(body, "getReader").mockReturnValue(reader);
  const cancel = vi.spyOn(body, "cancel");
  fetchFile.mockResolvedValueOnce(response);
  await expect(handler(job)).resolves.toEqual({ text: "source" });
  expect(body.locked).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(["getter", "comparison"])("preserves a read failure when status %s throws", async (mode) => {
  const failure = {
    get status() {
      if (mode === "getter") throw new Error("unreadable");
      return Symbol("not comparable");
    },
  };
  const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(failure) });
  fetchFile.mockResolvedValueOnce(new Response(body));
  await expect(handler(job)).rejects.toBe(failure);
  expect(fetchFile).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

it.each([null, undefined])("preserves a nullish rejection (%s) without retrying", async (failure) => {
  fetchFile.mockRejectedValue(failure);
  await expect(handler(job)).rejects.toBe(failure);
  expect(fetchFile).toHaveBeenCalledOnce();
});
