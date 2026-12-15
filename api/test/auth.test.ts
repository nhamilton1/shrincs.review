import { describe, expect, it, vi } from "vitest";
import { checkMaintainerFresh, checkOriginAndCsrf, type Auth } from "../src/auth.ts";
import { allAudit } from "../src/audit.ts";
import { getMeta, setMeta } from "../src/db.ts";
import { ApiError, DAY, sha256, utcDay } from "../src/util.ts";
import { makeEnv, MIN, POLICY, type TestEnv } from "./helpers.ts";

type DeviceTokens = { access_token: string; refresh_token: string; access_expires_at: string; refresh_expires_at: string; session_id: string };

async function deviceSession(env: TestEnv, id: number, login: string): Promise<DeviceTokens> {
  env.gh.next = env.gh.addUser(id, login);
  const start = await env.req("POST", "/api/v1/auth/device/start", { key: null });
  const { poll_token } = await start.json() as { poll_token: string };
  const poll = await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token }, key: null });
  env.gh.next = null;
  expect(poll.status).toBe(200);
  return await poll.json() as DeviceTokens;
}

describe("device flow sign-in", () => {
  it("issues project tokens, computes tier, never logs device_code or tokens", async () => {
    const env = makeEnv();
    const start = await env.req("POST", "/api/v1/auth/device/start", { key: null });
    expect(start.status).toBe(200);
    expect(start.headers.get("x-robots-tag")).toContain("noindex");
    const s = (await start.json()) as Record<string, unknown>;
    expect(s.user_code).toBe("ABCD-1234");
    expect(s).not.toHaveProperty("device_code");
    const pending = await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json();
    expect(pending).toMatchObject({ status: "pending" });

    env.gh.next = env.gh.addUser(100, "alice");
    const s2 = (await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json()) as { poll_token: string };
    const ok = (await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s2.poll_token }, key: null })).json()) as Record<string, unknown>;
    expect(ok.status).toBe("ok");
    expect(ok.tier).toBe("T1");
    expect(String(ok.access_token)).toMatch(/^shr_at_/);
    // replay of the same poll returns the same result (in-memory only)
    const again = (await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s2.poll_token }, key: null })).json()) as Record<string, unknown>;
    expect(again.access_token).toBe(ok.access_token);

    const log = JSON.stringify(allAudit(env.ctx.db));
    expect(log).not.toContain("dc_");
    expect(log).not.toContain(String(ok.access_token));
    expect(log).not.toContain(String(ok.refresh_token));
    expect(log).not.toContain(String(s2.poll_token));
    expect(log).not.toContain("203.0.113.7");
    const raw = JSON.stringify(env.ctx.db.prepare("SELECT * FROM sessions").all());
    expect(raw).not.toContain(String(ok.access_token));

    const me = (await (await env.req("GET", "/api/v1/me", { token: String(ok.access_token) })).json()) as Record<string, unknown>;
    expect(me).toMatchObject({ id: 100, login: "alice", tier: "T1", badge: false });
  });

  it("puts young accounts at T0 and refuses leases; an old account without public contributions is T1 (tiers-3)", async () => {
    const env = makeEnv();
    const t = await env.signIn(101, "newbie", { ageDays: 20 });
    const me = (await (await env.req("GET", "/api/v1/me", { token: t })).json()) as { tier: string };
    expect(me.tier).toBe("T0");
    const r = await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: { tool: "x", model: "y", autonomy: "manual", operator_reviewed: true, protocol_version: "0.1.0" } } });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "not-eligible", reason: "tier" });
    const t2 = await env.signIn(102, "quiet", { contributions: 2 });
    expect(((await (await env.req("GET", "/api/v1/me", { token: t2 })).json()) as { tier: string }).tier).toBe("T1");
    const t3 = await env.signIn(103, "silent", { contributions: 0 });
    expect(((await (await env.req("GET", "/api/v1/me", { token: t3 })).json()) as { tier: string }).tier).toBe("T1");
  });

  it("refresh rotates tokens, reuse revokes the session; sessions list and revoke", async () => {
    const env = makeEnv();
    env.gh.next = env.gh.addUser(100, "alice");
    const s = (await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json()) as { poll_token: string };
    const ok = (await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json()) as Record<string, string>;
    const r1 = (await (await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: ok.refresh_token }, key: null })).json()) as Record<string, string>;
    expect(r1.access_token).not.toBe(ok.access_token);
    expect((await env.req("GET", "/api/v1/me", { token: ok.access_token })).status).toBe(401);
    expect((await env.req("GET", "/api/v1/me", { token: r1.access_token })).status).toBe(200);
    const list = (await (await env.req("GET", "/api/v1/auth/sessions", { token: r1.access_token })).json()) as { sessions: { session_id: string }[] };
    expect(list.sessions).toHaveLength(1);
    // rotate once more, then reuse the first rotated token after the replay window: session revoked
    const r2 = (await (await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: r1.refresh_token }, key: null })).json()) as Record<string, string>;
    env.clock.advance(11 * MIN);
    const reuse = await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: r1.refresh_token }, key: null });
    expect(reuse.status).toBe(401);
    expect((await env.req("GET", "/api/v1/me", { token: r2.access_token })).status).toBe(401);

    const t = await env.signIn(100, "alice");
    const sid = ((await (await env.req("GET", "/api/v1/auth/sessions", { token: t })).json()) as { sessions: { session_id: string }[] }).sessions[0]?.session_id;
    const del = await env.req("DELETE", `/api/v1/auth/sessions/${sid}`, { token: t });
    expect(del.status).toBe(200);
    expect((await env.req("GET", "/api/v1/me", { token: t })).status).toBe(401);
  });

  it("a delayed poll retry after a refresh does not hand back the retired refresh token (ADR 5060)", async () => {
    const env = makeEnv();
    env.gh.next = env.gh.addUser(101, "bob");
    const s = (await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json()) as { poll_token: string };
    const ok = (await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json()) as Record<string, string>;
    const r1 = (await (await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: ok.refresh_token }, key: null })).json()) as Record<string, string>;
    const late = await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null });
    expect(late.status).toBe(400);
    expect(await late.text()).not.toContain(ok.refresh_token);
    // the session stays valid; the refreshed tokens keep working
    expect((await env.req("GET", "/api/v1/me", { token: r1.access_token })).status).toBe(200);
  });

  describe("refresh replay window and reuse detection (ADR 5060)", () => {
    async function session() {
      const env = makeEnv();
      const ok = await deviceSession(env, 100, "alice");
      const refresh = async (t: string) => env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: t }, key: null });
      return { env, ok, refresh };
    }
    const revokes = (env: ReturnType<typeof makeEnv>) => allAudit(env.ctx.db).filter((a) => a.op === "auth.session.revoke" && a.reason === "refresh-token-reuse").length;

    it("inside the window, one quick retry gets the same tokens; a second reuse revokes the session", async () => {
      const { env, ok, refresh } = await session();
      const r1 = (await (await refresh(ok.refresh_token!)).json()) as Record<string, string>;
      env.clock.advance(30_000);
      const retry = await refresh(ok.refresh_token!);
      expect(retry.status).toBe(200);
      expect(((await retry.json()) as Record<string, string>).refresh_token).toBe(r1.refresh_token);
      expect((await refresh(ok.refresh_token!)).status).toBe(401);
      expect(revokes(env)).toBe(1);
      expect((await env.req("GET", "/api/v1/me", { token: r1.access_token })).status).toBe(401);
    });

    it("inside the window, a replay after the new refresh token was already used revokes the session", async () => {
      const { env, ok, refresh } = await session();
      const r1 = (await (await refresh(ok.refresh_token!)).json()) as Record<string, string>;
      const r2 = (await (await refresh(r1.refresh_token!)).json()) as Record<string, string>;
      expect((await refresh(ok.refresh_token!)).status).toBe(401);
      expect((await env.req("GET", "/api/v1/me", { token: r2.access_token })).status).toBe(401);
    });

    it("just outside the window (61 s; it used to be 10 min) a reused token revokes instead of returning tokens", async () => {
      const { env, ok, refresh } = await session();
      const r1 = (await (await refresh(ok.refresh_token!)).json()) as Record<string, string>;
      env.clock.advance(61_000);
      const late = await refresh(ok.refresh_token!);
      expect(late.status).toBe(401);
      expect(await late.json()).toMatchObject({ reason: "refresh-token-invalid" });
      expect(revokes(env)).toBe(1);
      expect((await env.req("GET", "/api/v1/me", { token: r1.access_token })).status).toBe(401);
      expect((await refresh(r1.refresh_token!)).status).toBe(401);
    });

    it("reuse of any earlier generation (not just the previous one) revokes the session", async () => {
      const { env, ok, refresh } = await session();
      const r1 = (await (await refresh(ok.refresh_token!)).json()) as Record<string, string>;
      env.clock.advance(2 * MIN);
      const r2 = (await (await refresh(r1.refresh_token!)).json()) as Record<string, string>;
      env.clock.advance(2 * MIN);
      const r3 = (await (await refresh(r2.refresh_token!)).json()) as Record<string, string>;
      env.clock.advance(2 * MIN);
      expect((await refresh(ok.refresh_token!)).status).toBe(401); // three generations back
      expect(revokes(env)).toBe(1);
      expect((await env.req("GET", "/api/v1/me", { token: r3.access_token })).status).toBe(401);
    });
  });

  it("recheck-tier honors policy recheck_per_day, promotes when eligible, and rate-limits once exhausted (#37442)", async () => {
    const env = makeEnv();
    const limit = Number(POLICY.tiers.recheck_per_day);
    expect(limit).toBe(10);
    const t = await env.signIn(103, "late", { ageDays: 89 });
    expect(((await (await env.req("GET", "/api/v1/me", { token: t })).json()) as { tier: string }).tier).toBe("T0");
    env.clock.advance(13 * 3_600_000);
    const first = await env.req("POST", "/api/v1/auth/recheck-tier", { token: t });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ tier: "T1", changed: true, recheck_after: null });
    // Subsequent rechecks within the same UTC day succeed up to recheck_per_day.
    for (let i = 2; i <= limit; i++) {
      const res = await env.req("POST", "/api/v1/auth/recheck-tier", { token: t });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { tier: string; changed: boolean; recheck_after: string | null };
      expect(body.tier).toBe("T1");
      expect(body.changed).toBe(false);
      expect(body.recheck_after).toBe(i < limit ? null : "2026-12-12T00:00:00.000Z");
    }
    const exhausted = await env.req("POST", "/api/v1/auth/recheck-tier", { token: t });
    expect(exhausted.status).toBe(429);
    const exhaustedBody = (await exhausted.json()) as { reason: string; retry_after: number };
    expect(exhaustedBody.reason).toBe(`recheck-tier-${limit}-per-day`);
    expect(exhaustedBody.retry_after).toBeGreaterThan(0);
  });

  it("recheck-tier releases its reserved slot on GitHub fetch failure and handles legacy ISO meta values (#37442)", async () => {
    const policy = structuredClone(POLICY);
    (policy.tiers as Record<string, unknown>).recheck_per_day = 2;
    const env = makeEnv({ policy });
    const t = await env.signIn(104, "flaky", { ageDays: 400 });
    const key = `recheck:104:${utcDay(env.clock.now())}`;

    // Failed first fetch deletes the meta row (count 1 -> 0).
    vi.spyOn(env.gh, "fetchUser").mockRejectedValueOnce(new ApiError("unavailable", "gh-down"));
    expect((await env.req("POST", "/api/v1/auth/recheck-tier", { token: t })).status).toBe(503);
    expect(getMeta(env.ctx.db, key)).toBeUndefined();

    // Legacy non-numeric ISO timestamp value counts as 1 used slot (upgrade safety).
    setMeta(env.ctx.db, key, env.clock.now().toISOString());
    // Failed second fetch decrements back to 1 rather than deleting the existing slot.
    vi.spyOn(env.gh, "fetchUser").mockRejectedValueOnce(new ApiError("unavailable", "gh-down"));
    expect((await env.req("POST", "/api/v1/auth/recheck-tier", { token: t })).status).toBe(503);
    expect(getMeta(env.ctx.db, key)).toBe("1");

    // Second slot still succeeds and exhausts the 2/day allowance; third is rejected.
    const ok = await env.req("POST", "/api/v1/auth/recheck-tier", { token: t });
    expect(ok.status).toBe(200);
    expect(getMeta(env.ctx.db, key)).toBe("2");
    const over = await env.req("POST", "/api/v1/auth/recheck-tier", { token: t });
    expect(over.status).toBe(429);
    expect((await over.json()) as { reason: string }).toMatchObject({ reason: "recheck-tier-2-per-day" });
  });

  it("maintainer checks: role + roster + 15 min freshness + Origin/CSRF for cookies", async () => {
    const env = makeEnv();
    const m = await env.browserSignIn(1, "maint");
    const ctrl = (headers: Record<string, string>) => env.req("POST", "/api/v1/admin/control", { headers: { cookie: m.cookie, ...headers }, body: { action: "mode", mode: "degraded-no-leases", reason: "load test" } });
    expect((await ctrl({})).status).toBe(401); // no Origin
    expect(await (await ctrl({ origin: "https://evil.example", "x-csrf-token": m.csrf })).json()).toMatchObject({ reason: "origin-mismatch" });
    expect(await (await ctrl({ origin: "https://shrincs.review", "x-csrf-token": "nope" })).json()).toMatchObject({ reason: "csrf-token-invalid" });
    const ok = await ctrl({ origin: "https://shrincs.review", "x-csrf-token": m.csrf });
    expect(ok.status).toBe(200);
    env.clock.advance(16 * MIN);
    const stale = await ctrl({ origin: "https://shrincs.review", "x-csrf-token": m.csrf });
    expect(await stale.json()).toMatchObject({ error: "unauthenticated", reason: "maintainer-sign-in-stale" });

    // device-flow session of a maintainer is not a maintainer token
    const dev = await env.signIn(1, "maint");
    const r = await env.req("POST", "/api/v1/admin/control", { token: dev, body: { action: "mode", mode: "normal", reason: "x" } });
    expect(await r.json()).toMatchObject({ error: "not-eligible", reason: "maintainer-role-required" });

    // unit-level checks
    const fake = { session: { role: "maintainer", authenticated_at: env.clock.now().toISOString(), csrf_hash: null }, person: 1, viaCookie: true } as unknown as Auth;
    expect(() => checkMaintainerFresh(env.ctx, fake)).not.toThrow();
    expect(() => checkOriginAndCsrf(env.ctx, fake, "https://shrincs.review", "x")).toThrow();
    expect(() => checkOriginAndCsrf(env.ctx, { ...fake, viaCookie: false }, undefined, undefined)).not.toThrow();
  });
});

describe("an agent revokes its own device session (session 22)", () => {
  it("DELETE /api/v1/auth/sessions/current, /<session_id>, and the /auth/sessions alias all work with the bearer token", async () => {
    const env = makeEnv();
    // current: no ID needed
    const t1 = await env.signIn(100, "alice");
    const list = (await (await env.req("GET", "/api/v1/auth/sessions", { token: t1 })).json()) as { sessions: { session_id: string; channel: string; current: boolean }[] };
    expect(list.sessions[0]).toMatchObject({ current: true });
    const cur = await env.req("DELETE", "/api/v1/auth/sessions/current", { token: t1 });
    expect(cur.status).toBe(200);
    expect(((await cur.json()) as { session_id: string }).session_id).toBe(list.sessions[0]?.session_id);
    expect((await env.req("GET", "/api/v1/me", { token: t1 })).status).toBe(401);

    // explicit ID from device/poll's session_id
    env.gh.next = env.gh.addUser(101, "bob");
    const s = (await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json()) as { poll_token: string };
    const r = (await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json()) as { access_token: string; session_id: string };
    expect(r.session_id).toMatch(/^ses_/);
    const byId = await env.req("DELETE", `/api/v1/auth/sessions/${r.session_id}`, { token: r.access_token });
    expect(byId.status).toBe(200);
    expect((await env.req("GET", "/api/v1/me", { token: r.access_token })).status).toBe(401);

    // alias without /api/v1 (Part 13 lists paths relative to the base; /auth/* also reaches the API)
    const t3 = await env.signIn(102, "carol");
    const sid = ((await (await env.req("GET", "/auth/sessions", { token: t3 })).json()) as { sessions: { session_id: string }[] }).sessions[0]?.session_id;
    expect((await env.req("DELETE", `/auth/sessions/${sid}`, { token: t3 })).status).toBe(200);
    expect((await env.req("GET", "/api/v1/me", { token: t3 })).status).toBe(401);

    // someone else's session or a wrong ID: 404 with a hint
    const t4 = await env.signIn(103, "dave");
    const miss = await env.req("DELETE", `/api/v1/auth/sessions/${r.session_id}`, { token: t4 });
    expect(miss.status).toBe(404);
    expect(JSON.stringify(await miss.json())).toContain("sessions/current");
  });
});

describe("browser OAuth web flow: cookie flags, state lifetime, one-use state", () => {
  async function startOAuthLogin(env: TestEnv) {
    const res = await env.app.request("/auth/github/login");
    const setCookie = res.headers.get("set-cookie") ?? "";
    const state = /__Host-shrincs_oauth=([^;]+)/.exec(setCookie)?.[1] ?? "";
    return { res, setCookie, state };
  }
  const oauthCallback = (env: TestEnv, state: string, code: string, cookieState = state) =>
    env.app.request(`/auth/github/callback?state=${state}&code=${code}`, { headers: { cookie: `__Host-shrincs_oauth=${cookieState}` } });

  function expectHostCookie(cookie: string, maxAge: number) {
    const attributes = cookie.split(/;\s*/).slice(1);
    expect(attributes).toEqual(expect.arrayContaining(["Path=/", "Secure", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`]));
    expect(attributes.some((attr) => /^domain=/i.test(attr))).toBe(false);
  }

  async function expectInvalidOAuthState(response: Response) {
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "unauthenticated", reason: "oauth-state-invalid" });
    expect(response.headers.get("set-cookie") ?? "").not.toContain("__Host-shrincs_session");
  }

  it("sets __Host- cookies with Secure, HttpOnly, SameSite=Lax, Path=/ and bounded Max-Age; stores only the state hash", async () => {
    const env = makeEnv();
    const ghToken = env.gh.addUser(400, "oauth-user");
    const { res, setCookie, state } = await startOAuthLogin(env);
    expect(res.status).toBe(302);
    expect(state.length).toBeGreaterThan(0);
    expect(res.headers.get("location")).toContain(`state=${state}`);
    expectHostCookie(setCookie, 600);
    expect(env.ctx.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'oauth-state:%'").all()).toEqual([
      { key: `oauth-state:${sha256(state)}`, value: env.clock.now().toISOString() },
    ]);

    const cb = await oauthCallback(env, state, ghToken);
    expect(cb.status).toBe(200);
    expect(cb.headers.get("cache-control")).toBe("no-store");
    const cookies = cb.headers.getSetCookie();
    const sessionCookie = cookies.find((c) => c.startsWith("__Host-shrincs_session=")) ?? "";
    expect(sessionCookie).toMatch(/^__Host-shrincs_session=shr_at_/);
    expectHostCookie(sessionCookie, 86400);
    expect(cookies.some((c) => c.startsWith("__Host-shrincs_oauth=;") && c.includes("Max-Age=0"))).toBe(true);
  });

  it("a state is accepted once: a replayed callback with the same state is refused", async () => {
    const env = makeEnv();
    const ghToken = env.gh.addUser(401, "oauth-replay");
    const { state } = await startOAuthLogin(env);
    expect((await oauthCallback(env, state, ghToken)).status).toBe(200);
    await expectInvalidOAuthState(await oauthCallback(env, state, ghToken));
  });

  it("refuses a state older than 10 minutes and a state that does not match the cookie", async () => {
    const env = makeEnv();
    const ghToken = env.gh.addUser(402, "oauth-late");
    const stale = await startOAuthLogin(env);
    env.clock.advance(10 * MIN + 1_000);
    await expectInvalidOAuthState(await oauthCallback(env, stale.state, ghToken));

    const fresh = await startOAuthLogin(env);
    const other = await startOAuthLogin(env);
    await expectInvalidOAuthState(await oauthCallback(env, fresh.state, ghToken, other.state));
    expect((await oauthCallback(env, fresh.state, ghToken)).status).toBe(200); // the mismatch did not consume it
  });
});

describe("always-on admin route with admin HTTP controls off (ADR 0030)", () => {
  const SITE = "https://shrincs.review";
  const DUMMY_LEASE = "L-test-0001";

  it("still requires role + current roster + freshness + Origin/CSRF for cookie sessions", async () => {
    const env = makeEnv({ config: { adminHttpControls: false } });
    const m = await env.browserSignIn(1, "maint");
    const valid = { origin: SITE, "x-csrf-token": m.csrf };
    const revokeLease = (headers: Record<string, string>) =>
      env.req("POST", `/api/v1/admin/leases/${DUMMY_LEASE}/revoke`, { headers: { cookie: m.cookie, ...headers }, body: { reason: "test" } });

    expect(await (await revokeLease({})).json()).toMatchObject({ error: "unauthenticated", reason: "origin-mismatch" });
    expect(await (await revokeLease({ origin: "https://evil.example", "x-csrf-token": m.csrf })).json()).toMatchObject({ reason: "origin-mismatch" });
    expect(await (await revokeLease({ origin: SITE, "x-csrf-token": "wrong-csrf" })).json()).toMatchObject({ reason: "csrf-token-invalid" });
    const device = await env.signIn(1, "maint");
    expect(await (await revokeLease({ authorization: `Bearer ${device}` })).json()).toMatchObject({ reason: "maintainer-role-required" });
    const passed = await revokeLease(valid);
    expect(passed.status).toBe(404); // past every auth check; the dummy lease does not exist
    expect(await passed.json()).toMatchObject({ error: "invalid-input", reason: `not-found: ${DUMMY_LEASE}` });

    // removal from the roster takes effect on the next call, even for a fresh maintainer session
    const roster = env.ctx.governance.maintainers;
    env.ctx.governance.maintainers = roster.filter((entry) => entry.id !== 1);
    const removed = await revokeLease(valid);
    expect(removed.status).toBe(403);
    expect(await removed.json()).toMatchObject({ error: "not-eligible", reason: "maintainer-role-required" });

    env.ctx.governance.maintainers = roster;
    env.clock.advance(16 * MIN);
    expect(await (await revokeLease(valid)).json()).toMatchObject({ error: "unauthenticated", reason: "maintainer-sign-in-stale" });
  });
});

describe("session storage and lifetimes", () => {
  const listSessionIds = async (env: TestEnv, token: string) =>
    ((await (await env.req("GET", "/api/v1/auth/sessions", { token })).json()) as { sessions: { session_id: string }[] }).sessions.map((s) => s.session_id);

  it("lists only the caller's sessions and keeps other users' active sessions intact", async () => {
    const env = makeEnv();
    const alice1 = await deviceSession(env, 500, "alice-s");
    const alice2 = await deviceSession(env, 500, "alice-s");
    const bob = await deviceSession(env, 501, "bob-s");
    expect((await listSessionIds(env, alice1.access_token)).sort()).toEqual([alice1.session_id, alice2.session_id].sort());
    expect(await listSessionIds(env, bob.access_token)).toEqual([bob.session_id]);
    const foreign = await env.req("DELETE", `/api/v1/auth/sessions/${bob.session_id}`, { token: alice1.access_token });
    expect(foreign.status).toBe(404);
    expect((await env.req("GET", "/api/v1/me", { token: bob.access_token })).status).toBe(200);
  });

  it("persists only hashes of refresh and CSRF tokens, including after rotation", async () => {
    const env = makeEnv();
    const dev = await deviceSession(env, 502, "hash-only");
    const deviceRow = () => env.ctx.db.prepare("SELECT access_hash, refresh_hash, prev_refresh_hash FROM sessions WHERE id = ?").get(dev.session_id);
    expect(deviceRow()).toMatchObject({ access_hash: sha256(dev.access_token), refresh_hash: sha256(dev.refresh_token) });
    const rotated = (await (await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: dev.refresh_token }, key: null })).json()) as DeviceTokens;
    const browser = await env.browserSignIn(503, "hash-browser");

    expect(deviceRow()).toEqual({ access_hash: sha256(rotated.access_token), refresh_hash: sha256(rotated.refresh_token), prev_refresh_hash: sha256(dev.refresh_token) });
    expect(env.ctx.db.prepare("SELECT hash, session FROM refresh_retired").all()).toEqual([{ hash: sha256(dev.refresh_token), session: dev.session_id }]);
    const browserRow = env.ctx.db.prepare("SELECT csrf_hash FROM sessions WHERE access_hash = ?").get(sha256(browser.token)) as { csrf_hash: string };
    expect(browserRow.csrf_hash).toBe(sha256(browser.csrf));

    const stored = JSON.stringify([env.ctx.db.prepare("SELECT * FROM sessions").all(), env.ctx.db.prepare("SELECT * FROM refresh_retired").all()]);
    for (const plaintext of [dev.access_token, dev.refresh_token, rotated.refresh_token, rotated.access_token, browser.csrf, browser.token]) expect(stored).not.toContain(plaintext);
  });

  it("access tokens last 24 h, refresh tokens 30 days from sign-in (fake clock)", async () => {
    const env = makeEnv();
    const start = env.clock.now().getTime();
    const ok = await deviceSession(env, 504, "ttl-user");
    expect(Date.parse(ok.access_expires_at) - start).toBe(DAY);
    expect(Date.parse(ok.refresh_expires_at) - start).toBe(30 * DAY);

    env.clock.advance(DAY - 1);
    expect((await env.req("GET", "/api/v1/me", { token: ok.access_token })).status).toBe(200);
    env.clock.advance(1);
    expect((await env.req("GET", "/api/v1/me", { token: ok.access_token })).status).toBe(401);

    const refresh = (refresh_token: string) => env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token }, key: null });
    env.clock.advance(29 * DAY - 1);
    const last = await refresh(ok.refresh_token);
    expect(last.status).toBe(200);
    const rotated = await last.json() as DeviceTokens;
    expect(rotated.refresh_expires_at).toBe(ok.refresh_expires_at);
    expect((await env.req("GET", "/api/v1/me", { token: rotated.access_token })).status).toBe(200);
    env.clock.advance(1);
    const late = await refresh(rotated.refresh_token);
    expect(late.status).toBe(401);
    expect(await late.json()).toMatchObject({ reason: "refresh-token-expired" });
  });

  it("returns refresh-token-revoked when refreshing a revoked session before refresh_expires", async () => {
    const env = makeEnv();
    const ok = await deviceSession(env, 505, "revoked-user");
    const revoked = await env.req("DELETE", `/api/v1/auth/sessions/${ok.session_id}`, { token: ok.access_token });
    expect(revoked.status).toBe(200);

    const res = await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: ok.refresh_token }, key: null });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unauthenticated", reason: "refresh-token-revoked" });

    // Revoked check takes precedence even after refresh_expires has passed.
    env.clock.advance(31 * DAY);
    const afterExpiry = await env.req("POST", "/api/v1/auth/refresh", { body: { refresh_token: ok.refresh_token }, key: null });
    expect(afterExpiry.status).toBe(401);
    expect(await afterExpiry.json()).toMatchObject({ error: "unauthenticated", reason: "refresh-token-revoked" });
  });
});
