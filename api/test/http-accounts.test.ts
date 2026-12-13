import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { expect, it, onTestFinished } from "vitest";
import { authenticate, createSession, listSessions } from "../src/auth.ts";
import type { Ctx } from "../src/context.ts";
import { run } from "../src/db.ts";
import { api, layer } from "../src/http-accounts.ts";
import { taskMiddleware } from "../src/http-boundary.ts";
import { attention } from "../src/leases.ts";
import { me, myLedger, postLedger, reverseLedger } from "../src/ops.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

function accounts(ctx: Ctx) {
  const routes = HttpApiBuilder.layer(api).pipe(
    Layer.provide(layer(ctx, ({ headers }) => {
      const auth = authenticate(ctx, headers.authorization, headers.cookie);
      if (!auth) throw new ApiError("unauthenticated");
      return auth;
    })),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(taskMiddleware(() => {})),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  onTestFinished(dispose);
  return (path: string, token?: string) => handler(new Request(`http://localhost${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));
}

it("preserves private response bytes, including stored metadata, and scopes sessions to the caller", async () => {
  const env = makeEnv();
  const { ctx } = env;
  const get = accounts(ctx);
  await env.signIn(11, "alice");
  await env.signIn(12, "bob");
  const session = createSession(ctx, 11, "orchestrator", "run");
  const at = ctx.now().toISOString();
  run(ctx.db, "UPDATE people SET capability = ? WHERE id = 11", '{"tools":["a"],"earlier":{"b":2,"a":1}}');
  run(ctx.db, "INSERT INTO implementer_reservations VALUES (11, ?, 'private note', 'maintainer', ?)", '["net-node"]', at);
  run(ctx.db, "INSERT INTO prs (pr, author, state, failing_since, updated_at) VALUES (1, 11, 'open', ?, ?)", at, at);
  run(ctx.db, "INSERT INTO advisory VALUES ('review', 'example', ?)", at);
  const seq = postLedger(ctx, {
    person: 11, centipoints: 37, event: "review-matched", subject: "example", agent: { tool: "agent", extra: [2, "é"] },
  }, "test", "test");
  reverseLedger(ctx, seq, "test", "test");
  // The ledger writer accepts integers outside the safe integer range.
  postLedger(ctx, { person: 11, centipoints: 1e22, event: "review-matched", subject: "large" }, "test", "test");

  const sessions = { sessions: listSessions(ctx, 11, session.session_id) };
  for (const [path, expected] of [
    ["/api/v1/me", me(ctx, 11)],
    ["/api/v1/me/attention", attention(ctx, 11)],
    ["/api/v1/me/ledger", myLedger(ctx, 11)],
    ["/api/v1/auth/sessions", sessions],
    ["/auth/sessions", sessions],
  ] as const) {
    const response = await get(`${path}?person=12&person=11`, session.access_token);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.has("content-length")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(JSON.stringify(expected));

    const denied = await get(path);
    expect(denied.status).toBe(401);
    expect(denied.headers.has("content-length")).toBe(false);
    expect(await denied.text()).toBe('{"error":"unauthenticated"}');
  }
});

it("retains the reason when an authenticated run has no corresponding person", async () => {
  const { ctx } = makeEnv();
  const session = createSession(ctx, 0, "orchestrator", "run");
  const response = await accounts(ctx)("/api/v1/me", session.access_token);
  expect(response.status).toBe(401);
  expect(await response.text()).toBe('{"error":"unauthenticated","reason":"unknown-person"}');
});

it("isolates all 5 account routes across distinct users and unauthenticated callers through createApp", async () => {
  const env = makeEnv();
  const { ctx } = env;
  const aliceToken = await env.signIn(11, "alice");
  const bobToken = await env.signIn(12, "bob");
  const at = ctx.now().toISOString();

  run(ctx.db, "UPDATE people SET capability = ? WHERE id = 11", '{"tools":["alice-tool"]}');
  run(ctx.db, "UPDATE people SET capability = ? WHERE id = 12", '{"tools":["bob-tool"]}');
  run(ctx.db, "INSERT INTO prs (pr, author, state, failing_since, updated_at) VALUES (101, 11, 'open', ?, ?)", at, at);
  run(ctx.db, "INSERT INTO prs (pr, author, state, failing_since, updated_at) VALUES (202, 12, 'open', ?, ?)", at, at);
  postLedger(ctx, { person: 11, centipoints: 37, event: "review-matched", subject: "alice-subject" }, "test", "alice-ledger");
  postLedger(ctx, { person: 12, centipoints: 91, event: "review-matched", subject: "bob-subject" }, "test", "bob-ledger");

  const aliceAuth = authenticate(ctx, `Bearer ${aliceToken}`, undefined)!;
  const bobAuth = authenticate(ctx, `Bearer ${bobToken}`, undefined)!;
  const aliceSessions = { sessions: listSessions(ctx, 11, aliceAuth.session.id) };
  const bobSessions = { sessions: listSessions(ctx, 12, bobAuth.session.id) };

  const routes = [
    ["/api/v1/me", me(ctx, 11), me(ctx, 12)],
    ["/api/v1/me/attention", attention(ctx, 11), attention(ctx, 12)],
    ["/api/v1/me/ledger", myLedger(ctx, 11), myLedger(ctx, 12)],
    ["/api/v1/auth/sessions", aliceSessions, bobSessions],
    ["/auth/sessions", aliceSessions, bobSessions],
  ] as const;

  for (const [path, expectedAlice, expectedBob] of routes) {
    expect(expectedAlice).not.toEqual(expectedBob);

    const aliceRes = await env.req("GET", path, { token: aliceToken });
    expect(aliceRes.status, `${path} alice`).toBe(200);
    expect(aliceRes.headers.get("cache-control"), `${path} alice`).toBe("no-store");
    expect(aliceRes.headers.get("x-frame-options"), `${path} alice`).toBe("DENY");
    expect(aliceRes.headers.get("referrer-policy"), `${path} alice`).toBe("no-referrer");
    const aliceBody = await aliceRes.json();
    expect(aliceBody, `${path} alice`).toEqual(expectedAlice);

    // Back-to-back request as a second user on the identical path must never observe user 1's payload.
    const bobRes = await env.req("GET", path, { token: bobToken });
    expect(bobRes.status, `${path} bob`).toBe(200);
    expect(bobRes.headers.get("cache-control"), `${path} bob`).toBe("no-store");
    expect(bobRes.headers.get("x-frame-options"), `${path} bob`).toBe("DENY");
    expect(bobRes.headers.get("referrer-policy"), `${path} bob`).toBe("no-referrer");
    const bobBody = await bobRes.json();
    expect(bobBody, `${path} bob`).toEqual(expectedBob);
    expect(bobBody, `${path} distinct`).not.toEqual(aliceBody);

    // Unauthenticated call immediately afterward must fail closed with 401 and no-store.
    const unauthRes = await env.req("GET", path);
    expect(unauthRes.status, `${path} unauth`).toBe(401);
    expect(unauthRes.headers.get("cache-control"), `${path} unauth`).toBe("no-store");
    expect(await unauthRes.json(), `${path} unauth`).toEqual({ error: "unauthenticated" });
  }
});
