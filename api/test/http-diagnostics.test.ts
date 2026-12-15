import { Console, Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { expect, it, onTestFinished, vi } from "vitest";
import { attemptSync, finishRequest, taskMiddleware } from "../src/http-boundary.ts";
import { api as catalogApi } from "../src/http-catalog.ts";
import { ApiError } from "../src/util.ts";
import { captureConsole } from "./helpers.ts";

function diagnosticFixture(typedFailure?: unknown) {
  const { console: sink, error: log } = captureConsole();
  const failure = new Error("private message", { cause: { token: "private cause" } });
  const rows = Schema.Record(Schema.String, Schema.Struct({ version: Schema.Int }));
  const routes = Layer.mergeAll(
    HttpRouter.add("POST", "/sync/:id", finishRequest(attemptSync(() => { throw failure; }))),
    HttpRouter.add("POST", "/typed/:id", Effect.fail(typedFailure ?? { _tag: "private tag", failure })),
    HttpRouter.add("POST", "/defect/:id", Effect.die(failure)),
    HttpRouter.add("POST", "/schema/:id", attemptSync(() => {
      Schema.asserts(rows, { "private key": { version: "private value" } });
      throw failure;
    })),
    HttpRouter.add("POST", "/limited", attemptSync(() => { throw new ApiError("rate-limited", "busy", 17); })),
    HttpRouter.add("POST", "/interrupt", Effect.interrupt),
  ).pipe(Layer.provide(taskMiddleware(() => { throw failure; })));
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true, middleware: Effect.provideService(Console.Console, sink),
  });
  onTestFinished(dispose);
  const request = (path: string) => handler(new Request(`http://localhost${path}?private-query`, {
    method: "POST", body: "private body", headers: { "X-Request-Id": "req_abcdefghijkl", authorization: "private" },
  }));
  return { request, log };
}

it("correlates each unexpected failure once using only generated IDs and registered templates", async () => {
  const { request, log } = diagnosticFixture();
  const cases = [
    ["/sync/private", "/sync/:id", "sync", "Error"],
    // A tag that is not identifier-shaped ("private tag") is never logged; the constructor name stands in.
    ["/typed/private%ZZ", "/typed/:id", "failure", "Object"],
    ["/defect/private", "/defect/:id", "defect", "Error"],
    ["/internal/private", undefined, "failure", "Error"],
  ] as const;
  const responses = await Promise.all(cases.map(([path]) => request(path)));
  const ids = responses.map((response) => response.headers.get("x-request-id"));
  expect(new Set(ids).size).toBe(cases.length);
  expect(log).toHaveLength(cases.length);
  for (const [index, [, route, source, kind]] of cases.entries()) {
    const response = responses[index]!;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "unavailable", reason: "internal-error" });
    expect(ids[index]).toMatch(/^req_[A-Za-z0-9_-]{12}$/);
    expect(ids[index]).not.toBe("req_abcdefghijkl");
    expect(log).toContainEqual(["http.unexpected_failure", {
      requestId: ids[index], source, route, method: route ? "POST" : undefined, error: kind,
    }]);
  }
});

it("keeps dynamic record keys and values out of correlated schema errors", async () => {
  const { request, log } = diagnosticFixture();
  const response = await request("/schema/private");
  expect(response.status).toBe(503);
  expect(log).toEqual([["http.schema_mismatch", "$[*].version", {
    requestId: response.headers.get("x-request-id"), source: "sync", method: "POST", route: "/schema/:id",
  }]]);
});

it.each(["slots", "active", "fulfilled"])("warns once for the public task %s field without exposing the row index", async (field) => {
  // Each case needs a fresh once-per-route warning set.
  vi.resetModules();
  const { checkPublicProjection } = await import("../src/http-public-projection.ts");
  const endpoint = catalogApi.groups.catalog.endpoints.tasks;
  const task = {
    id: "one", kind: "area-review", title: "Review", state: "open", slots: 1, active: 0, fulfilled: 0,
    holders: [], flagged: false, skill_track: "", min_tier: "T1", tools_needed: [], priority: 1,
    points_basis: "", targets: [], baseline: "R1", synthetic: false, subject: null, available_at: "", path: null,
  };
  const projection = { generated_at: "", tasks: [task, { ...task, id: "two", [field]: "private value" }] };
  const { console: sink, warn } = captureConsole();
  Effect.runSync(Effect.provideService(Effect.sync(() => {
    checkPublicProjection(endpoint, projection);
    checkPublicProjection(endpoint, projection);
  }), Console.Console, sink));
  expect(warn).toEqual([["public_projection.schema_mismatch", "/api/v1/tasks", `$.tasks[*].${field}`]]);
});

const issueBrand = "~effect/SchemaIssue/Issue";
const forgedIssue = {
  [issueBrand]: issueBrand, _tag: "Composite",
  ast: { _tag: "Objects", propertySignatures: [{ name: "private-input" }] },
  issues: [{ _tag: "Pointer", path: ["private-input"], issue: { _tag: "InvalidType" } }],
};

it.each([
  ["forged schema issue", forgedIssue, "Composite"],
  ["malformed issue", { [issueBrand]: issueBrand, _tag: "Composite" }, "Composite"],
  ["throwing cause", Object.defineProperty(new Error("private"), "cause", {
    get() { throw new Error("private getter"); },
  }), "Error"],
] as const)("uses one generic diagnostic for a %s", async (_, failure, kind) => {
  const { request, log } = diagnosticFixture(failure);
  const response = await request("/typed/private");
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "unavailable", reason: "internal-error" });
  expect(log).toEqual([["http.unexpected_failure", {
    requestId: response.headers.get("x-request-id"), source: "failure", method: "POST", route: "/typed/:id", error: kind,
  }]]);
});

it.each([
  ["SQLite error", Object.assign(new Error("private: database is locked"), { code: "SQLITE_BUSY", errcode: 5 }), { error: "Error", code: "SQLITE_BUSY" }],
  ["Node error", Object.assign(new TypeError("private path /tmp/x"), { code: "ERR_INVALID_ARG_TYPE" }), { error: "TypeError", code: "ERR_INVALID_ARG_TYPE" }],
  ["numeric code", Object.assign(new RangeError("private"), { code: 5 }), { error: "RangeError", code: 5 }],
  ["tagged error", { _tag: "Store.Unavailable", message: "private" }, { error: "Store.Unavailable" }],
  ["tag and code built from input", { _tag: "private value with spaces", code: "private code?" }, { error: "Object" }],
  ["fractional code", Object.assign(new Error("private"), { code: 1.5 }), { error: "Error" }],
  ["string", "private string failure", { error: "string" }],
  ["null-prototype object", Object.create(null), { error: "object" }],
  ["throwing tag getter", Object.defineProperty({}, "_tag", { get() { throw new Error("private"); } }), { error: "unknown" }],
] as const)("identifies a %s in http.unexpected_failure without its message", async (_, failure, identity) => {
  const { request, log } = diagnosticFixture(failure);
  const response = await request("/typed/private");
  expect(response.status).toBe(503);
  expect(log).toEqual([["http.unexpected_failure", {
    requestId: response.headers.get("x-request-id"), source: "failure", method: "POST", route: "/typed/:id", ...identity,
  }]]);
  expect(JSON.stringify(log)).not.toContain("private");
});

it("masks record keys even when allowlisted and suppresses arbitrary declared names", async () => {
  const schema = Schema.Record(Schema.String, Schema.Struct({ "private-field": Schema.Int }));
  const result = Schema.decodeUnknownResult(schema)({ id: { "private-field": "private-value" } });
  if (result._tag !== "Failure") throw new Error("expected schema failure");
  const { request, log } = diagnosticFixture(result.failure);
  const response = await request("/typed/private");
  expect(response.status).toBe(503);
  expect(log).toEqual([["http.schema_mismatch", "$[*][*]", {
    requestId: response.headers.get("x-request-id"), source: "failure", method: "POST", route: "/typed/:id",
  }]]);
});

it("keeps throttles, route misses and interruption quiet", async () => {
  const { request, log } = diagnosticFixture();
  const limited = await request("/limited");
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("17");
  expect(await limited.json()).toEqual({ error: "rate-limited", reason: "busy", retry_after: 17 });
  expect((await request("/missing")).status).toBe(404);
  const interrupted = await request("/interrupt");
  expect(interrupted.status).toBe(503);
  expect(await interrupted.text()).toBe("");
  expect(log).toEqual([]);
});
