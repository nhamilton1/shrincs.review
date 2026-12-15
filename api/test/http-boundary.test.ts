import { Console, Effect, Layer } from "effect";
import { Headers, HttpRouter } from "effect/http";
import { expect, it, onTestFinished, vi } from "vitest";
import { readBody, requestPath, taskMiddleware } from "../src/http-boundary.ts";
import { captureConsole, makeEnv } from "./helpers.ts";

it("counts bytes across a split UTF-8 sequence without normalizing signed JSON", async () => {
  const text = ' { "z": "🌱", "a": 1 }\r\n';
  const bytes = new TextEncoder().encode(text);
  const split = bytes.indexOf(0xf0) + 1;
  const read = (limit: number) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const init: RequestInit = { method: "POST", body, duplex: "half" };
    const request = new Request("http://localhost/internal", init);
    return readBody({ request, headers: Headers.empty, requestId: "test", path: "/internal", rawPathWithQuery: "/internal", query: new URLSearchParams() }, limit);
  };
  expect(await Effect.runPromise(read(bytes.length))).toBe(text);
  expect(await Effect.runPromise(Effect.flip(read(bytes.length - 1)))).toMatchObject({ httpStatus: 413 });
});

it("rejects oversized decoded JSON before starting a GitHub device flow", async () => {
  const { app, gh } = makeEnv();
  const start = vi.spyOn(gh, "startDeviceFlow");
  const body = Buffer.concat([Buffer.from('{"extra":"'), Buffer.alloc(22_000, 0xff), Buffer.from('"}')]);
  const response = await app.request("/api/v1/auth/device/start", { method: "POST", body });
  expect(response.status).toBe(413);
  expect(start).not.toHaveBeenCalled();
});

it("counts a replacement character emitted only when the decoder flushes", async () => {
  const request = new Request("http://localhost/internal", { method: "POST", body: Uint8Array.of(0xe2) });
  const read = readBody({ request, headers: Headers.empty, requestId: "test", path: "/internal", rawPathWithQuery: "/internal", query: new URLSearchParams() }, 2);
  expect(await Effect.runPromise(Effect.flip(read))).toMatchObject({ httpStatus: 413 });
});

it("reports shutdown during a pending MCP upload and releases the reader", async () => {
  const { app } = makeEnv();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ pull: () => app.abortRequests(), cancel }, { highWaterMark: 0 });
  const init: RequestInit = { method: "POST", body, duplex: "half" };
  const response = await app.request("/api/v1/mcp", init);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: -32000, message: "unavailable: shutting-down" } });
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

it("checks declared length before reporting an already-started shutdown", async () => {
  const { app } = makeEnv();
  app.abortRequests();
  const path = "/api/v1/auth/device/start";
  const large = await app.request(path, { method: "POST", headers: { "content-length": "65537" } });
  expect(large.status).toBe(413);
  const response = await app.request(path, { method: "POST" });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "unavailable", reason: "shutting-down" });
});

it("wraps unexpected typed failures in private JSON responses but leaves interrupts to Effect", async () => {
  const error = new Error("private storage detail");
  const { console: sink, error: log } = captureConsole();
  const routes = Layer.merge(
    HttpRouter.add("GET", "/api/v1/me/fail", Effect.fail(error)),
    HttpRouter.add("GET", "/api/v1/me/interrupt", Effect.interrupt),
  ).pipe(Layer.provide(taskMiddleware(() => {})));
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true, middleware: Effect.provideService(Console.Console, sink),
  });
  onTestFinished(dispose);

  const failed = await handler(new Request("http://localhost/api/v1/me/fail"));
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "unavailable", reason: "internal-error" });
  expect(failed.headers.get("x-request-id")).toMatch(/^req_/);
  expect(failed.headers.get("x-content-type-options")).toBe("nosniff");
  expect(failed.headers.get("cache-control")).toBe("no-store");
  expect(log).toEqual([["http.unexpected_failure", {
    requestId: failed.headers.get("x-request-id"), source: "failure", method: "GET", route: "/api/v1/me/fail", error: "Error",
  }]]);

  const interrupted = await handler(new Request("http://localhost/api/v1/me/interrupt"));
  expect(interrupted.status).toBe(503);
  expect(await interrupted.text()).toBe("");
  expect(log).toHaveLength(1);
});

it("quotes only bare percent signs that would synthesize an escape", () => {
  for (const hex of ["23", "24", "25", "26", "2B", "2C", "2F", "3A", "3B", "3D", "3F", "40", "61"]) {
    const [a, b] = [...hex].map((c) => `%${c.charCodeAt(0).toString(16)}`);
    for (const raw of [`%${a}${b}`, `%${a}${hex[1]}`, `%${hex[0]}${b}`]) {
      expect(requestPath(`/Q${raw}1`)).toBe(`/Q%25${hex}1`);
    }
  }
  expect(requestPath("/api/v1/leases/%2E%2E/%ZZ")).toBe("/api/v1/leases/../%ZZ");
  expect(requestPath("/api/v1/leases/%2E%2E/%25ZZ")).toBe("/api/v1/leases/../%25ZZ");
  expect(requestPath("/%ZZ/%%32F")).toBe("/%ZZ/%252F");
});

it("keeps literal malformed escapes and decoded subjects out of each other's cache", async () => {
  const env = makeEnv();
  const get = (id: string) => env.req("GET", `/api/v1/implementer/subjects/${id}`);
  for (const [id, subject] of [
    ["a%%32Fb", "a%2Fb"], ["a%252Fb", "a%2Fb"], ["%%32%35", "%25"], ["%2525", "%25"],
    ["a%2Fb", "a/b"], ["%25", "%"], ["Q%%32%331", "Q%231"],
    ["%%36%31", "%61"], ["%FF%2F", "%FF%2F"], ["a&kind=b", "a&kind=b"], ["a?kind=b", "a"],
  ] as const) {
    expect(await (await get(id)).json(), id).toMatchObject({ subject });
  }
  env.clock.advance(5_000);
  const question = await get("Q%231");
  expect(question.headers.get("cache-control")).toBe("public, max-age=15");
  expect(await question.json()).toMatchObject({ subject: "Q#1" });
  const literal = await get("Q%%32%331");
  expect(literal.headers.get("cache-control")).toBe("public, max-age=10");
  expect(await literal.json()).toMatchObject({ subject: "Q%231" });
  const hit = await get("a%2Fb");
  expect(hit.headers.get("cache-control")).toBe("public, max-age=10");
  expect(await hit.json()).toMatchObject({ subject: "a/b" });
  expect((await env.req("GET", "/api/v1/st%%36%31tus")).status).toBe(404);
});
