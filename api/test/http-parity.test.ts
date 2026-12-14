// Hand-written characterization tests for the current app. See hono-golden.test.ts
// for the separate comparison with responses captured from Hono at b8127108.
// Guards HTTP-layer semantics at risk when replacing Hono: methods, HEAD, error headers,
// redirects, cookies, encoded paths, caching, and route aliases.
import { describe, expect, it } from "vitest";
import { PUBLIC_BODY_LIMIT } from "../src/app.ts";
import { INTAKE_CSP } from "../src/snapshot.ts";
import { makeEnv, type TestEnv } from "./helpers.ts";

function expectBaseHeaders(res: Response) {
  expect(res.headers.get("x-request-id")).toMatch(/^req_[A-Za-z0-9_-]+$/);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

function expectSensitiveHeaders(res: Response) {
  expectBaseHeaders(res);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
}

function expectIntakeHeaders(res: Response) {
  expectBaseHeaders(res);
  expect(res.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  expect(res.headers.get("content-security-policy")).toBe(INTAKE_CSP);
  expect(res.headers.get("strict-transport-security")).toBe("max-age=63072000; includeSubDomains");
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(res.headers.get("cache-control")).toBe("public, max-age=60");
}

function seedIntake(env: TestEnv, id = "FND-000042") {
  env.ctx.db
    .prepare("INSERT INTO intake (id, pr, pr_url, title, claim, body, finding_type, claimed_severity, author, author_login, received_at, state, redaction) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, 42, "https://github.com/shrincsnet/shrincs.review/pull/42", "Sample intake", "Sample claim", "Sample body", "spec-ambiguity", "low", 1, "alice", "2026-12-10T12:00:00.000Z", "open", null);
}

async function startOAuth(env: TestEnv): Promise<{ res: Response; state: string; setCookie: string }> {
  const res = await env.app.request("/auth/github/login", { headers: { "x-forwarded-for": "203.0.113.7" } });
  const setCookie = res.headers.get("set-cookie") ?? "";
  const state = /__Host-shrincs_oauth=([^;]+)/.exec(setCookie)?.[1] ?? "";
  return { res, state, setCookie };
}

describe("HTTP methods and route-not-found semantics", () => {
  it("returns 404 route-not-found JSON with security headers for unknown paths and wrong methods", async () => {
    const env = makeEnv();

    const missingGet = await env.req("GET", "/api/v1/does-not-exist");
    expect(missingGet.status).toBe(404);
    expectBaseHeaders(missingGet);
    expect(missingGet.headers.get("x-robots-tag")).toBeNull();
    expect(await missingGet.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });

    // Direct Web Fetch entrypoint (used by server.ts)
    const viaFetch = await env.app.fetch(new Request("http://localhost/api/v1/status", { headers: { "x-forwarded-for": "203.0.113.7" } }));
    expect(viaFetch.status).toBe(200);
    expectBaseHeaders(viaFetch);
    expect(viaFetch.headers.get("cache-control")).toBe("public, max-age=15");

    for (const method of ["POST", "DELETE", "OPTIONS"] as const) {
      const wrong = await env.req(method, "/api/v1/status", { key: null });
      expect(wrong.status, method).toBe(404);
      expectBaseHeaders(wrong);
      expect(wrong.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(await wrong.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });
    }
  });

  it("applies sensitive headers to 404s under sensitive prefixes and disabled admin controls", async () => {
    const env = makeEnv({ config: { adminHttpControls: false } });

    const authMissing = await env.req("GET", "/api/v1/auth/nonexistent");
    expect(authMissing.status).toBe(404);
    expectSensitiveHeaders(authMissing);
    expect(authMissing.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await authMissing.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });

    const adminGet = await env.req("GET", "/api/v1/admin/controls");
    expect(adminGet.status).toBe(404);
    expectSensitiveHeaders(adminGet);
    expect(adminGet.headers.get("x-robots-tag")).toBeNull();
    expect(await adminGet.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });

    const adminPost = await env.req("POST", "/api/v1/admin/control", { body: {} });
    expect(adminPost.status).toBe(404);
    expectSensitiveHeaders(adminPost);
    expect(adminPost.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await adminPost.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });
  });

  it("returns 405 JSON-RPC with Allow: POST on /api/v1/mcp for GET/DELETE/PUT/PATCH and 404 for OPTIONS", async () => {
    const env = makeEnv();

    for (const method of ["GET", "DELETE", "PUT", "PATCH"] as const) {
      const res = await env.req(method, "/api/v1/mcp", { key: null });
      expect(res.status, method).toBe(405);
      expectBaseHeaders(res);
      expect(res.headers.get("allow")).toBe("POST");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("x-robots-tag")).toBe(method === "GET" ? null : "noindex, nofollow");
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "method not allowed: POST JSON-RPC messages to this endpoint" },
      });
    }

    const opt = await env.req("OPTIONS", "/api/v1/mcp", { key: null });
    expect(opt.status).toBe(404);
    expectBaseHeaders(opt);
    expect(opt.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await opt.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });
  });
});

describe("HEAD requests", () => {
  it("dispatches HEAD to GET handlers with empty body while preserving status and headers", async () => {
    const env = makeEnv();
    seedIntake(env, "FND-000042");

    const generatedAt = env.clock.now().toISOString();
    const statusHead = await env.req("HEAD", "/api/v1/status", { key: null });
    expect(statusHead.status).toBe(200);
    expectBaseHeaders(statusHead);
    expect(statusHead.headers.get("content-type")).toBe("application/json");
    expect(statusHead.headers.get("cache-control")).toBe("public, max-age=15");
    expect(statusHead.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await statusHead.text()).toBe("");

    // HEAD populates the same GET cache entry
    env.clock.advance(5_000);
    const statusGet = await env.req("GET", "/api/v1/status");
    expect(statusGet.status).toBe(200);
    expect(statusGet.headers.get("cache-control")).toBe("public, max-age=10");
    expect(statusGet.headers.get("x-robots-tag")).toBeNull();
    const body = await statusGet.json() as Record<string, unknown>;
    expect(Object.keys(body).length).toBeGreaterThan(0);
    expect(body).toMatchObject({ mode: "normal", generated_at: generatedAt, components: expect.any(Array) });

    const intakeHead = await env.req("HEAD", "/findings/FND-000042", { key: null });
    expect(intakeHead.status).toBe(200);
    expectIntakeHeaders(intakeHead);
    expect(await intakeHead.text()).toBe("");

    const mcpHead = await env.req("HEAD", "/api/v1/mcp", { key: null });
    expect(mcpHead.status).toBe(405);
    expectBaseHeaders(mcpHead);
    expect(mcpHead.headers.get("allow")).toBe("POST");
    expect(mcpHead.headers.get("cache-control")).toBe("no-store");
    expect(mcpHead.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await mcpHead.text()).toBe("");

    const meHead = await env.req("HEAD", "/api/v1/me", { key: null });
    expect(meHead.status).toBe(401);
    expectSensitiveHeaders(meHead);
    expect(meHead.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await meHead.text()).toBe("");

    const postOnlyHead = await env.req("HEAD", "/api/v1/leases/claim", { key: null });
    expect(postOnlyHead.status).toBe(404);
    expectBaseHeaders(postOnlyHead);
    expect(postOnlyHead.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await postOnlyHead.text()).toBe("");
  });
});

describe("error response headers and status mapping", () => {
  it("preserves security headers on ApiError responses (401, 400, 413)", async () => {
    const env = makeEnv();

    const unauthMe = await env.req("GET", "/api/v1/me");
    expect(unauthMe.status).toBe(401);
    expectSensitiveHeaders(unauthMe);
    expect(unauthMe.headers.get("x-robots-tag")).toBeNull();
    expect(await unauthMe.json()).toMatchObject({ error: "unauthenticated" });

    const unauthSessions = await env.req("GET", "/api/v1/auth/sessions");
    expect(unauthSessions.status).toBe(401);
    expectSensitiveHeaders(unauthSessions);
    expect(unauthSessions.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const badInternal = await env.req("POST", "/internal/events", { key: null, body: {} });
    expect(badInternal.status).toBe(401);
    expectSensitiveHeaders(badInternal);
    expect(badInternal.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    // 413 via Content-Length header and via actual body bytes
    const byHeader = await env.app.request("/api/v1/auth/device/poll", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.7", "content-length": String(PUBLIC_BODY_LIMIT + 1) },
      body: "{}",
    });
    expect(byHeader.status).toBe(413);
    expectSensitiveHeaders(byHeader);
    expect(byHeader.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await byHeader.json()).toEqual({ error: "invalid-input", reason: `body larger than ${PUBLIC_BODY_LIMIT} bytes` });

    const byBytes = await env.app.request("/api/v1/auth/device/poll", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.7" },
      body: "x".repeat(PUBLIC_BODY_LIMIT + 1),
    });
    expect(byBytes.status).toBe(413);
    expectSensitiveHeaders(byBytes);
    expect(await byBytes.json()).toEqual({ error: "invalid-input", reason: `body larger than ${PUBLIC_BODY_LIMIT} bytes` });
  });

  it("preserves security headers on unexpected 503 internal-error responses", async () => {
    const env = makeEnv();
    env.gh.startDeviceFlow = async () => { throw new Error("unexpected boom"); };

    const res = await env.req("POST", "/api/v1/auth/device/start", { key: null });
    expect(res.status).toBe(503);
    expectSensitiveHeaders(res);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await res.json()).toEqual({ error: "unavailable", reason: "internal-error" });
  });

  it("sets Retry-After alongside security headers on 429 rate-limited responses (REST and MCP)", async () => {
    const env = makeEnv();
    const burst = Number((env.ctx.policy.rates as unknown as Record<string, number>).public_burst ?? 30);
    for (let i = 0; i < burst; i++) {
      expect((await env.req("GET", "/api/v1/status")).status).toBe(200);
    }

    const restLimited = await env.req("GET", "/api/v1/status");
    expect(restLimited.status).toBe(429);
    expectBaseHeaders(restLimited);
    const retryAfter = Number(restLimited.headers.get("retry-after"));
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);
    expect(await restLimited.json()).toMatchObject({ error: "rate-limited", reason: "public-reads" });

    const mcpLimited = await env.req("POST", "/api/v1/mcp", { key: null, body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(mcpLimited.status).toBe(429);
    expectBaseHeaders(mcpLimited);
    expect(mcpLimited.headers.get("cache-control")).toBe("no-store");
    expect(mcpLimited.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(Number(mcpLimited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await mcpLimited.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32000 } });
  });

  it("sets Idempotent-Replayed on replayed mutations (200 and cached 4xx) and 409 on payload conflict", async () => {
    const env = makeEnv();
    const token = await env.signIn(9101, "idem");

    const ok1 = await env.req("PUT", "/api/v1/me/profile", { token, key: "idem-ok-0001", body: { tracks: ["cryptography"] } });
    expect(ok1.status).toBe(200);
    expect(ok1.headers.get("idempotent-replayed")).toBeNull();
    expectSensitiveHeaders(ok1);

    const ok2 = await env.req("PUT", "/api/v1/me/profile", { token, key: "idem-ok-0001", body: { tracks: ["cryptography"] } });
    expect(ok2.status).toBe(200);
    expect(ok2.headers.get("idempotent-replayed")).toBe("true");
    expectSensitiveHeaders(ok2);
    expect(await ok2.json()).toEqual(await ok1.json());

    const conflict = await env.req("PUT", "/api/v1/me/profile", { token, key: "idem-ok-0001", body: { tracks: ["writing"] } });
    expect(conflict.status).toBe(409);
    expectSensitiveHeaders(conflict);
    expect(await conflict.json()).toMatchObject({ error: "idempotency-conflict" });

    // Cached 400 ApiError replays with Idempotent-Replayed: true
    const err1 = await env.req("PUT", "/api/v1/me/profile", { token, key: "idem-err-0001", body: {} });
    expect(err1.status).toBe(400);
    expect(err1.headers.get("idempotent-replayed")).toBeNull();

    const err2 = await env.req("PUT", "/api/v1/me/profile", { token, key: "idem-err-0001", body: {} });
    expect(err2.status).toBe(400);
    expect(err2.headers.get("idempotent-replayed")).toBe("true");
    expect(await err2.json()).toEqual(await err1.json());
  });
});

describe("redirects and cookies", () => {
  it("issues 302 redirect with Location, __Host-shrincs_oauth cookie, and sensitive headers on /auth/github/login", async () => {
    const env = makeEnv();
    const { res, state, setCookie } = await startOAuth(env);

    expect(res.status).toBe(302);
    expectSensitiveHeaders(res);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(state.length).toBeGreaterThan(10);
    expect(res.headers.get("location")).toBe(`https://github.com/login/oauth/authorize?state=${state}`);
    expect(setCookie).toBe(`__Host-shrincs_oauth=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`);
  });

  it("parses multi-cookie header and emits two distinct Set-Cookie headers on /auth/github/callback", async () => {
    const env = makeEnv();
    const ghToken = env.gh.addUser(9201, "cookieuser");
    const { state } = await startOAuth(env);

    const cb = await env.app.request(`/auth/github/callback?state=${state}&code=${ghToken}`, {
      headers: {
        "x-forwarded-for": "203.0.113.7",
        cookie: `unrelated=1; __Host-shrincs_oauth=${state}; trailing=abc`,
      },
    });
    expect(cb.status).toBe(200);
    expectSensitiveHeaders(cb);
    expect(cb.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const cookies = cb.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toMatch(/^__Host-shrincs_session=shr_at_[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400$/);
    expect(cookies[1]).toBe("__Host-shrincs_oauth=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");

    const sessionCookie = cookies[0]!.split(";")[0]!;
    const meRes = await env.req("GET", "/api/v1/me", { headers: { cookie: `foo=bar; ${sessionCookie}` } });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ id: 9201, login: "cookieuser" });
  });
});

describe("encoded paths and trailing slashes", () => {
  it("decodes percent-encoded route parameters and sensitive prefixes", async () => {
    const env = makeEnv();
    seedIntake(env, "FND-000042");

    const taskRes = await env.req("GET", "/api/v1/tasks/TASK%2D000001");
    expect(taskRes.status).toBe(200);
    expect(await taskRes.json()).toMatchObject({ id: "TASK-000001" });

    const protoRes = await env.req("GET", `/api/v1/protocol/${env.ctx.config.protocolVersion.replace(/\./g, "%2E")}`);
    expect(protoRes.status).toBe(200);
    expect(await protoRes.json()).toMatchObject({ version: env.ctx.config.protocolVersion });

    const intakeRes = await env.req("GET", "/findings/FND%2D000042");
    expect(intakeRes.status).toBe(200);
    expectIntakeHeaders(intakeRes);

    // Encoded sensitive prefix still routes and gets sensitive headers
    const encodedMe = await env.req("GET", "/api/v1/%6de");
    expect(encodedMe.status).toBe(401);
    expectSensitiveHeaders(encodedMe);

    const encodedAuth = await env.req("GET", "/%61uth/sessions");
    expect(encodedAuth.status).toBe(401);
    expectSensitiveHeaders(encodedAuth);
    expect(encodedAuth.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    // Idempotency hash uses decoded path: replaying with percent-encoded path matches original key
    const token = await env.signIn(9250, "encidem");
    const put1 = await env.req("PUT", "/api/v1/me/profile", { token, key: "enc-path-idem-1", body: { tracks: ["writing"] } });
    expect(put1.status).toBe(200);
    const put2 = await env.req("PUT", "/api/v1/%6de/profile", { token, key: "enc-path-idem-1", body: { tracks: ["writing"] } });
    expect(put2.status).toBe(200);
    expect(put2.headers.get("idempotent-replayed")).toBe("true");
  });

  it("rejects idempotency replay between a synthesized escape and a question ID", async () => {
    const env = makeEnv();
    const token = await env.signIn(9252, "literal");
    const options = { token, key: "idem-c02-0001", body: { type: "progress", content: "Checking notes." } };
    const first = await env.req("POST", "/api/v1/leases/Q%%32%331/notes", options);
    expect(first.status).toBe(404);
    expect(await first.json()).toMatchObject({ reason: "not-found: Q%231" });
    const conflict = await env.req("POST", "/api/v1/leases/Q%231/notes", options);
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("idempotent-replayed")).toBeNull();
    expect(await conflict.json()).toMatchObject({ error: "idempotency-conflict" });
  });

  it("distinguishes malformed and escaped percent signs in idempotency keys", async () => {
    const env = makeEnv();
    const token = await env.signIn(9251, "malformed");
    const options = { token, key: "malformed-path-1", body: { type: "progress", content: "Checking notes." } };
    const first = await env.req("POST", "/api/v1/leases/abc%ZZ/notes", options);
    expect(first.status).toBe(404);
    expect(await first.json()).toMatchObject({ reason: "not-found: abc%ZZ" });

    const replay = await env.req("POST", "/api/v1/leases/%61bc%ZZ/notes", options);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");

    const conflict = await env.req("POST", "/api/v1/leases/abc%25ZZ/notes", options);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "idempotency-conflict" });
  });

  it("handles encoded slashes, malformed percent-encoding, and strict trailing slashes without 5xx", async () => {
    const env = makeEnv();

    // %2F stays inside the :id segment (decoded as "/") and hits task-not-found rather than route-not-found
    const encodedSlash = await env.req("GET", "/api/v1/tasks/TASK%2F000001");
    expect(encodedSlash.status).toBe(404);
    expectBaseHeaders(encodedSlash);
    expect(await encodedSlash.json()).toEqual({ error: "invalid-input", reason: "not-found: task" });

    for (const bad of ["/api/v1/tasks/%ZZ", "/api/v1/tasks/%E0%A4%A"]) {
      const res = await env.req("GET", bad);
      expect(res.status, bad).toBe(404);
      expectBaseHeaders(res);
      expect(await res.json()).toEqual({ error: "invalid-input", reason: "not-found: task" });
    }

    for (const path of ["/api/v1/status/", "/api/v1/Status", "/api//v1/status", "/api/v1/tasks/%ZZ/", "/api/v1/tasks//"]) {
      const miss = await env.req("GET", path);
      expect(miss.status, path).toBe(404);
      expectBaseHeaders(miss);
      expect(await miss.json(), path).toEqual({ error: "invalid-input", reason: "not-found: route" });
    }
  });
});

describe("caching behavior", () => {
  it("caches public reads for 15 s with remaining max-age, ignores junk params, and normalizes param order", async () => {
    const env = makeEnv();

    const first = await env.req("GET", "/api/v1/tasks?kind=area-review&junk=1");
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=15");
    expect(first.headers.get("content-type")).toBe("application/json");
    const body1 = (await first.json()) as { generated_at: string; tasks: unknown[] };

    env.clock.advance(5_000);
    const hitJunk = await env.req("GET", "/api/v1/tasks?kind=area-review&junk=2");
    expect(hitJunk.status).toBe(200);
    expect(hitJunk.headers.get("cache-control")).toBe("public, max-age=10");
    expect(await hitJunk.json()).toEqual(body1);

    // Different allowed query param is a cache miss
    const otherKind = await env.req("GET", "/api/v1/tasks?kind=finding-review");
    expect(otherKind.status).toBe(200);
    expect(otherKind.headers.get("cache-control")).toBe("public, max-age=15");

    // Parameter order is normalized into the same cache key
    const ordered1 = await env.req("GET", "/api/v1/tasks?state=open&kind=area-review");
    expect(ordered1.headers.get("cache-control")).toBe("public, max-age=15");
    env.clock.advance(4_000);
    const ordered2 = await env.req("GET", "/api/v1/tasks?kind=area-review&state=open");
    expect(ordered2.headers.get("cache-control")).toBe("public, max-age=11");

    // After full 15 s from `first`, cache expires and regenerates
    env.clock.advance(6_000);
    const refreshed = await env.req("GET", "/api/v1/tasks?kind=area-review");
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("cache-control")).toBe("public, max-age=15");
    const bodyRefreshed = (await refreshed.json()) as { generated_at: string };
    expect(bodyRefreshed.generated_at).not.toBe(body1.generated_at);
  });

  it("caches 404s from cached() endpoints and preserves custom/uncached Cache-Control on watch and grace leases", async () => {
    const env = makeEnv();

    const miss1 = await env.req("GET", "/api/v1/tasks/TASK-999999");
    expect(miss1.status).toBe(404);
    expect(miss1.headers.get("cache-control")).toBe("public, max-age=15");
    env.clock.advance(5_000);
    const miss2 = await env.req("GET", "/api/v1/tasks/TASK-999999");
    expect(miss2.status).toBe(404);
    expect(miss2.headers.get("cache-control")).toBe("public, max-age=10");

    const watchJson = await env.req("GET", "/api/v1/implementer/watch?scope=bip");
    expect(watchJson.status).toBe(200);
    expect(watchJson.headers.get("cache-control")).toBe("public, max-age=60");
    expect(watchJson.headers.get("content-type")).toMatch(/^application\/json/);

    const watchRss = await env.req("GET", "/api/v1/implementer/watch?scope=bip&format=rss");
    expect(watchRss.status).toBe(200);
    expect(watchRss.headers.get("cache-control")).toBe("public, max-age=60");
    expect(watchRss.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");

    const grace = await env.internal("/api/v1/leases?include_grace=1", undefined, { method: "GET" });
    expect(grace.status).toBe(200);
    // HMAC-authenticated grace-period reads are private (C04) and carry no-store + security headers.
    expectSensitiveHeaders(grace);
    expect(grace.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });
});

describe("route aliases", () => {
  it("serves identical session listing and current-session revocation on /api/v1/auth/sessions and /auth/sessions", async () => {
    const env = makeEnv();
    const token = await env.signIn(9301, "aliasuser");

    const canonical = await env.req("GET", "/api/v1/auth/sessions", { token });
    const alias = await env.req("GET", "/auth/sessions", { token });
    expect(canonical.status).toBe(200);
    expect(alias.status).toBe(200);
    expectSensitiveHeaders(canonical);
    expectSensitiveHeaders(alias);
    expect(canonical.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(alias.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await alias.json()).toEqual(await canonical.json());

    const noKey = await env.req("DELETE", "/auth/sessions/current", { token, key: null });
    expect(noKey.status).toBe(400);
    expectSensitiveHeaders(noKey);

    const revoked = await env.req("DELETE", "/auth/sessions/current", { token });
    expect(revoked.status).toBe(200);
    expectSensitiveHeaders(revoked);
    expect(revoked.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await env.req("GET", "/api/v1/me", { token })).status).toBe(401);
  });

  it("serves identical intake HTML and security headers across /findings/:id, /findings/:id/, and /findings/:id/index.html", async () => {
    const env = makeEnv();
    seedIntake(env, "FND-000042");

    for (const [id, status] of [["FND-000042", 200], ["FND-999999", 404]] as const) {
      const bare = await env.req("GET", `/findings/${id}`);
      const slash = await env.req("GET", `/findings/${id}/`);
      const index = await env.req("GET", `/findings/${id}/index.html`);

      const [bareHtml, slashHtml, indexHtml] = await Promise.all([bare.text(), slash.text(), index.text()]);
      for (const res of [bare, slash, index]) {
        expect(res.status, id).toBe(status);
        expectIntakeHeaders(res);
      }
      expect(slashHtml).toBe(bareHtml);
      expect(indexHtml).toBe(bareHtml);
    }
  });
});
