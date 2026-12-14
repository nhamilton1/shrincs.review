// Regression tests for HTTP boundary hardening: requestPath percent-escape synthesis,
// SchemaIssue logging, typed failure headers, bounded per-route snapshotCache, and app.ready().
import { Data, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import { CACHE_MAX_BYTES, SnapshotCache, cacheKey } from "../src/app.ts";
import { requestPath, taskMiddleware } from "../src/http-boundary.ts";
import { makeEnv } from "./helpers.ts";

class CustomSqlError extends Data.TaggedError("CustomSqlError")<{ readonly message: string }> {}

describe("requestPath percent-escape synthesis hardening (C02)", () => {
  it("prevents snapshot cache poisoning when bare % + valid run synthesizes a URI-reserved escape", async () => {
    const env = makeEnv();

    const poisonedAttempt = await env.req("GET", "/api/v1/implementer/subjects/Q%%32%331");
    expect(poisonedAttempt.status).toBe(200);
    expect(poisonedAttempt.headers.get("cache-control")).toBe("public, max-age=15");
    expect(await poisonedAttempt.json()).toMatchObject({ subject: "Q%231" });

    env.clock.advance(1_000);
    const realSubject = await env.req("GET", "/api/v1/implementer/subjects/Q%231");
    expect(realSubject.status).toBe(200);
    expect(realSubject.headers.get("cache-control")).toBe("public, max-age=15");
    expect(await realSubject.json()).toMatchObject({ subject: "Q#1" });
  });

  it("prevents idempotency-key collisions between Q%%32%331 and Q%231", async () => {
    const env = makeEnv();
    const token = await env.signIn(9401, "c02idem");
    const opts = { token, key: "idem-c02-0001", body: { type: "progress", content: "Checking notes." } };

    const first = await env.req("POST", "/api/v1/leases/Q%%32%331/notes", opts);
    expect(first.status).toBe(404);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(await first.json()).toMatchObject({ reason: "not-found: Q%231" });

    const second = await env.req("POST", "/api/v1/leases/Q%231/notes", opts);
    expect(second.status).toBe(409);
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(await second.json()).toMatchObject({ error: "idempotency-conflict" });
  });

  it("escapes bare % whenever decoding synthesizes any %XX sequence without dot-segment resolution", () => {
    const escapes = ["23", "24", "25", "26", "2B", "2C", "2F", "3A", "3B", "3D", "3F", "40", "61"];
    for (const hex of escapes) {
      const encodedHex = [...hex].map((ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`).join("");
      const synthesized = `/api/v1/implementer/subjects/Q%${encodedHex}1`;
      const real = `/api/v1/implementer/subjects/Q%${hex}1`;
      expect(requestPath(synthesized), `%${hex}`).not.toBe(requestPath(real));
      expect(requestPath(synthesized), `%${hex}`).toBe(`/api/v1/implementer/subjects/Q%25${hex}1`);
    }

    // Bare % followed by one literal hex digit and one encoded hex digit also synthesizes %23.
    expect(requestPath("/api/v1/implementer/subjects/Q%2%331")).toBe("/api/v1/implementer/subjects/Q%25231");
    expect(requestPath("/api/v1/implementer/subjects/Q%2%331")).not.toBe(requestPath("/api/v1/implementer/subjects/Q%231"));
    // Bare % followed by one encoded hex digit and one literal hex digit also synthesizes %2F.
    expect(requestPath("/api/v1/implementer/subjects/a%%32Fb")).toBe("/api/v1/implementer/subjects/a%252Fb");
    expect(requestPath("/api/v1/implementer/subjects/a%%32Fb")).not.toBe(requestPath("/api/v1/implementer/subjects/a%2Fb"));

    // Direct callers do not get WHATWG URL dot-segment normalization.
    expect(requestPath("/api/v1/leases/%2E%2E/%ZZ")).toBe("/api/v1/leases/../%ZZ");
    expect(requestPath("/api/v1/leases/%2E%2E/%25ZZ")).toBe("/api/v1/leases/../%25ZZ");
    expect(requestPath("/api/v1/leases/%2E%2E/%ZZ")).not.toBe(requestPath("/api/v1/leases/%2E%2E/%25ZZ"));
  });

  it("does not merge escaped bare % into adjacent invalid UTF-8 runs in cache or idempotency keys", async () => {
    const env = makeEnv();
    const pairs = [
      ["Q%c0%%331", "Q%c0%31", "Q%c0%25%331", "Q%c0%25%331"],
      ["Q%c0%%331", "Q%c0%31", "Q%c0%2531", "Q%c0%2531"],
      ["Q%c0%%32%331", "Q%c0%231", "Q%c0%25%32%331", "Q%c0%25%32%331"],
      ["Q%ff%%32%661", "Q%ff%2f1", "Q%ff%25%32%661", "Q%ff%25%32%661"],
      ["Q%c0%Z%%32%33", "Q%c0%Z%23", "Q%c0%25Z%2523", "Q%c0%25Z%23"],
    ] as const;

    for (const [firstRaw, firstSubject, secondRaw, secondSubject] of pairs) {
      const firstPath = `/api/v1/implementer/subjects/${firstRaw}`;
      const secondPath = `/api/v1/implementer/subjects/${secondRaw}`;
      expect(requestPath(firstPath), `${firstRaw} vs ${secondRaw}`).not.toBe(requestPath(secondPath));

      const first = await env.req("GET", firstPath);
      expect(first.status, firstRaw).toBe(200);
      expect(await first.json(), firstRaw).toMatchObject({ subject: firstSubject });

      env.clock.advance(2_000);
      const second = await env.req("GET", secondPath);
      expect(second.status, secondRaw).toBe(200);
      expect(second.headers.get("cache-control"), secondRaw).toBe("public, max-age=15");
      expect(await second.json(), secondRaw).toMatchObject({ subject: secondSubject });
      env.clock.advance(20_000);
    }

    const token = await env.signIn(9402, "c02utf8");
    const opts = { token, key: "idem-c02-utf8-01", body: { type: "progress", content: "Checking notes." } };
    const first = await env.req("POST", "/api/v1/leases/Q%c0%%331/notes", opts);
    expect(first.status).toBe(404);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(await first.json()).toMatchObject({ reason: "not-found: Q%c0%31" });

    for (const colliding of ["Q%c0%25%331", "Q%c0%2531"]) {
      const second = await env.req("POST", `/api/v1/leases/${colliding}/notes`, opts);
      expect(second.status, colliding).toBe(409);
      expect(second.headers.get("idempotent-replayed"), colliding).toBeNull();
      expect(await second.json(), colliding).toMatchObject({ error: "idempotency-conflict" });
    }
  });
});

describe("error logging and typed-failure middleware coverage (C08, #4905225709)", () => {
  it("logs only the declared field path when Schema.asserts fails on a response", async () => {
    const env = makeEnv();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      (env.ctx.policy.rates as unknown as { version: unknown }).version = 123;
      const res = await env.req("GET", "/api/v1/status");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "unavailable", reason: "internal-error" });
      expect(errorSpy.mock.calls).toEqual([["http.schema_mismatch", "$.limits.rates.version", {
        requestId: res.headers.get("x-request-id"), source: "defect", method: "GET", route: "/api/v1/status",
      }]]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("applies security headers to every non-interrupt typed failure escaping a route", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rows = Schema.Array(Schema.Record(Schema.String, Schema.Struct({ id: Schema.Int })));
    const decodeFail = Schema.decodeUnknownEffect(rows)([{ "private-key": { id: "private-value" } }]);
    const routes = Layer.mergeAll(
      HttpRouter.add("GET", "/api/v1/admin/sql-fail", Effect.fail(new CustomSqlError({ message: "sqlite busy" }))),
      HttpRouter.add("GET", "/api/v1/admin/schema-fail", decodeFail.pipe(Effect.as(HttpServerResponse.empty()))),
    ).pipe(
      Layer.provide(HttpServer.layerServices),
      Layer.provide(taskMiddleware(() => {})),
    );
    const { handler, dispose, ready } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    try {
      await ready();
      const ids = [];
      for (const path of ["/api/v1/admin/sql-fail", "/api/v1/admin/schema-fail"]) {
        const res = await handler(new Request(`http://localhost${path}`));
        ids.push(res.headers.get("x-request-id"));
        expect(res.status, path).toBe(503);
        expect(res.headers.get("x-request-id")).toMatch(/^req_[A-Za-z0-9_-]+$/);
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(await res.json()).toEqual({ error: "unavailable", reason: "internal-error" });
      }
      expect(errorSpy.mock.calls).toEqual([
        ["http.unexpected_failure", {
          requestId: ids[0], source: "failure", method: "GET", route: "/api/v1/admin/sql-fail",
        }],
        ["http.schema_mismatch", "$[0][*].id", {
          requestId: ids[1], source: "failure", method: "GET", route: "/api/v1/admin/schema-fail",
        }],
      ]);
    } finally {
      errorSpy.mockRestore();
      await dispose();
    }
  });
});

describe("snapshotCache scoping, delimiter safety, byte cap, and expiry pruning (C03, C01)", () => {
  it("scopes cache keys per route so ignored query parameters share one entry", async () => {
    const env = makeEnv();

    // /api/v1/tasks ignores `after` and `limit`, so different values share one cache entry.
    const t1 = await env.req("GET", "/api/v1/tasks?after=1");
    expect(t1.status).toBe(200);
    expect(t1.headers.get("cache-control")).toBe("public, max-age=15");
    const body1 = await t1.json();

    env.clock.advance(5_000);
    const t2 = await env.req("GET", "/api/v1/tasks?after=2&limit=999");
    expect(t2.status).toBe(200);
    expect(t2.headers.get("cache-control")).toBe("public, max-age=10");
    expect(await t2.json()).toEqual(body1);

    // /api/v1/board ignores all query params including kind/state/after/limit.
    const b1 = await env.req("GET", "/api/v1/board?kind=a&after=1");
    expect(b1.status).toBe(200);
    expect(b1.headers.get("cache-control")).toBe("public, max-age=15");
    env.clock.advance(4_000);
    const b2 = await env.req("GET", "/api/v1/board?kind=b&after=2");
    expect(b2.status).toBe(200);
    expect(b2.headers.get("cache-control")).toBe("public, max-age=11");

    // /api/v1/audit ignores kind/state but keys on after/limit/object/op.
    const a1 = await env.req("GET", "/api/v1/audit?after=0&kind=ignored1");
    expect(a1.status).toBe(200);
    expect(a1.headers.get("cache-control")).toBe("public, max-age=15");
    env.clock.advance(3_000);
    const a2 = await env.req("GET", "/api/v1/audit?after=0&kind=ignored2");
    expect(a2.status).toBe(200);
    expect(a2.headers.get("cache-control")).toBe("public, max-age=12");
    const a3 = await env.req("GET", "/api/v1/audit?after=1");
    expect(a3.status).toBe(200);
    expect(a3.headers.get("cache-control")).toBe("public, max-age=15");
  });

  it("separates path and query with ? and prevents &param path/query collisions (C01)", async () => {
    expect(cacheKey("/api/v1/tasks", new URLSearchParams("state=open&kind=area-review"))).toBe(
      "/api/v1/tasks?kind=area-review&state=open",
    );
    expect(cacheKey("/api/v1/tasks/TASK-000001&kind=foo", new URLSearchParams())).not.toBe(
      cacheKey("/api/v1/tasks/TASK-000001", new URLSearchParams("kind=foo")),
    );

    const env = makeEnv();
    const bogus = await env.req("GET", "/api/v1/tasks/TASK-000001&kind=foo");
    expect(bogus.status).toBe(404);
    expect(bogus.headers.get("cache-control")).toBe("public, max-age=15");

    env.clock.advance(2_000);
    const real = await env.req("GET", "/api/v1/tasks/TASK-000001?kind=foo");
    expect(real.status).toBe(200);
    expect(real.headers.get("cache-control")).toBe("public, max-age=15");
    expect(await real.json()).toMatchObject({ id: "TASK-000001" });
  });

  it("enforces byte budget via LRU eviction and prunes expired entries", () => {
    expect(CACHE_MAX_BYTES).toBe(256 * 1024 * 1024);

    const cache = new SnapshotCache({ ttlMs: 15_000, maxEntries: 10, maxBytes: 100 });
    const makeRes = (n: number) => HttpServerResponse.raw(new Uint8Array(n), { status: 200, contentType: "application/json" });

    cache.set("a", makeRes(40), 40, 1_000);
    cache.set("b", makeRes(40), 40, 2_000);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(80);

    // Touch "a" so "b" becomes least-recently-used.
    expect(cache.get("a", 3_000)?.remaining).toBe(13_000);

    // Inserting 50 bytes exceeds 100-byte cap: evicts "b" (40 B), keeping "a" (40 B) + "c" (50 B) = 90 B.
    cache.set("c", makeRes(50), 50, 4_000);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(90);
    expect(cache.get("b", 4_000)).toBeUndefined();
    expect(cache.get("a", 4_000)).toBeDefined();
    expect(cache.get("c", 4_000)).toBeDefined();

    // Oversized single response (> maxBytes) is skipped without evicting existing entries.
    cache.set("huge", makeRes(101), 101, 5_000);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(90);
    expect(cache.get("huge", 5_000)).toBeUndefined();

    // After TTL elapses for "a" (1_000 + 15_000 = 16_000) and "c" (4_000 + 15_000 = 19_000), expired entries are pruned.
    expect(cache.get("missing", 20_000)).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);

    // Also verifies pruning on insert releases stale buffers before counting toward budget.
    cache.set("old1", makeRes(60), 60, 20_000);
    cache.set("old2", makeRes(40), 40, 21_000);
    expect(cache.bytes).toBe(100);
    cache.set("fresh", makeRes(25), 25, 40_000);
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(25);
  });
});

describe("app startup readiness (C14)", () => {
  it("exposes ready() on App['app'] and resolves once router initialization completes", async () => {
    const env = makeEnv();
    expect(typeof env.app.ready).toBe("function");
    await expect(env.app.ready()).resolves.toBeUndefined();
  });
});
