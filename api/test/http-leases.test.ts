import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { expect, it, onTestFinished } from "vitest";
import { run } from "../src/db.ts";
import { CurrentRequest, type TaskRequest } from "../src/http-boundary.ts";
import { api, layer } from "../src/http-leases.ts";
import { PullReadUnavailable, type PullReader, type PullState } from "../src/pr-reconcile.ts";
import { sqliteReadLayer } from "../src/sqlite-reads.ts";
import { ApiError } from "../src/util.ts";
import { AGENT, makeEnv } from "./helpers.ts";

it("includes the grace cutoff but keeps recent fulfilled leases exclusive to snapshot", async () => {
  const env = makeEnv();
  const { db, policy } = env.ctx;
  const cutoff = env.clock.now().getTime() - policy.leases.grace_minutes * 60_000;
  for (const [i, state] of ["released", "expired", "released", "fulfilled"].entries()) {
    const at = new Date(cutoff - (i === 2 ? 1 : 0)).toISOString();
    run(db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
      expires_at, hard_deadline, state, last_checkpoint_at, ended_at)
      VALUES (?, 'TASK-000001', 1, 42, 'review', '{}', ?, ?, ?, ?, ?, ?, ?)`,
      `L-${i}`, at, at, at, at, state, at, at);
  }
  for (const id of ["Z", "A"]) {
    run(db, `INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (?, 'L-0', 'T', 42, '')`, id);
    run(db, `INSERT INTO notes (lease, task, author, type, content, at) VALUES ('L-0', 'T', 42, 'progress', ?, ?)`, id, id);
    run(db, `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
      VALUES ('L-0', ?, ?, '', '', 0, ?)`, id.charCodeAt(0), id, id);
  }
  const response = await env.internal("/api/v1/leases?include_grace=1", undefined, { method: "GET" });
  const { leases } = await response.json() as { leases: { id: string }[] };
  expect(leases.map((l) => l.id)).toEqual(["L-0", "L-1"]);
  expect(leases[0]).toMatchObject({
    reserved_ids: ["A", "Z"], submissions: ["A", "Z"], notes: [{ content: "Z" }, { content: "A" }],
  });
  const snapshot = await (await env.req("GET", "/api/v1/snapshot")).json() as { leases: { id: string }[] };
  expect(snapshot.leases.map((l) => l.id)).toEqual(["L-0", "L-1", "L-2", "L-3"]);
  expect(await (await env.req("GET", "/api/v1/leases")).json()).toMatchObject({ leases: [] });
});

it("uses the first include_grace value for both cache bypass and HMAC authentication", async () => {
  const env = makeEnv();
  const path = "/api/v1/leases";
  const publicList = await env.req("GET", `${path}?include_grace=0&include_grace=1&unused=true`);
  expect(publicList.headers.get("cache-control")).toBe("public, max-age=15");
  expect(await publicList.text()).toBe(JSON.stringify({ generated_at: env.clock.now().toISOString(), leases: [] }));

  const grace = `${path}?include_grace=1&include_grace=0`;
  const unsigned = await env.req("GET", grace);
  expect(unsigned.status).toBe(401);
  // HMAC-authenticated grace-period reads are treated as private responses (no-store + security headers).
  expect(unsigned.headers.get("cache-control")).toBe("no-store");
  expect(unsigned.headers.get("x-frame-options")).toBe("DENY");
  expect(unsigned.headers.get("referrer-policy")).toBe("no-referrer");
  expect(unsigned.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(await unsigned.text()).toBe('{"error":"unauthenticated","reason":"missing-signature-headers"}');
  const signed = await env.internal(grace, undefined, { method: "GET" });
  expect(signed.headers.get("cache-control")).toBe("no-store");
  expect(signed.headers.get("x-frame-options")).toBe("DENY");
  expect(signed.headers.get("referrer-policy")).toBe("no-referrer");
  expect(signed.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(signed.headers.get("content-length")).toBeNull();
  expect(await signed.text()).toBe('{"leases":[]}');
});

it("does not cache detail misses and preserves stored declaration order, list-only notes and public reasons", async () => {
  const env = makeEnv();
  const path = "/api/v1/leases/LSE-000001";
  const miss = await env.req("GET", path);
  expect(miss.status).toBe(404);
  expect(miss.headers.get("cache-control")).toBe("no-store");
  expect(await miss.text()).toBe('{"error":"invalid-input","reason":"not-found: lease"}');

  const at = env.clock.now().toISOString();
  const agent = { extra: "legacy", ...AGENT, subagents: [{ role: "reviewer", model: "other" }] };
  run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
    expires_at, hard_deadline, state, last_checkpoint_at, public_reason)
    VALUES ('LSE-000001', 'TASK-000001', 1, 42, 'review', ?, ?, ?, ?, ?, 'active', ?, 'reason')`,
    JSON.stringify(agent), at, at, at, at, at);
  run(env.ctx.db, `INSERT INTO notes (lease, task, author, type, content, at)
    VALUES ('LSE-000001', 'TASK-000001', 42, 'progress', 'update', ?)`, at);
  env.clock.advance(5_000);
  const detail = await env.req("GET", path);
  expect(detail.status).toBe(200);
  expect(detail.headers.get("cache-control")).toBe("no-store");
  const lease = {
    id: "LSE-000001", task: "TASK-000001", slot: 1, holder: 42, holder_login: "", kind: "review",
    agent_declared: agent, issued_at: at, last_heartbeat_at: at, expires_at: at, hard_deadline: at,
    extensions_used: 0, points_locked: null, state: "active", release_reason: null, reserved_ids: [], submissions: [],
  };
  expect(await detail.text()).toBe(JSON.stringify({ ...lease, public_reason: "reason" }));
  const notes = [{ type: "progress", at, content: "update" }];
  const listBody = JSON.stringify({
    generated_at: env.clock.now().toISOString(), leases: [{ ...lease, notes, public_reason: "reason" }],
  });
  const list = await env.req("GET", "/api/v1/leases");
  expect(list.headers.get("cache-control")).toBe("public, max-age=15");
  expect(await list.text()).toBe(listBody);
  env.clock.advance(10_000);
  const cached = await env.req("GET", "/api/v1/leases");
  expect(cached.headers.get("cache-control")).toBe("public, max-age=5");
  expect(await cached.text()).toBe(listBody);
});

it("tolerates legacy partial agent declarations and large points_locked values across lease reads", async () => {
  const env = makeEnv();
  const at = env.clock.now().toISOString();
  const partialAgent = { tool: "legacy-cli", legacy_flag: true };
  run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
    expires_at, hard_deadline, points_locked, state, last_checkpoint_at)
    VALUES ('LSE-000002', 'TASK-000001', 1, 42, 'review', ?, ?, ?, ?, ?, ?, 'active', ?)`,
    JSON.stringify(partialAgent), at, at, at, at, 1e20, at);

  const list = await env.req("GET", "/api/v1/leases");
  expect(list.status).toBe(200);
  expect(await list.json()).toMatchObject({
    leases: [{ id: "LSE-000002", agent_declared: partialAgent, points_locked: 1e20 }],
  });

  const detail = await env.req("GET", "/api/v1/leases/LSE-000002");
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ id: "LSE-000002", agent_declared: partialAgent, points_locked: 1e20 });

  const grace = await env.internal("/api/v1/leases?include_grace=1", undefined, { method: "GET" });
  expect(grace.status).toBe(200);
  expect(await grace.json()).toMatchObject({
    leases: [{ id: "LSE-000002", agent_declared: partialAgent, points_locked: 1e20 }],
  });
});

it("returns typed 401 and 429 (with Retry-After) from standalone HttpApiBuilder.layer(Leases.api)", async () => {
  const env = makeEnv();
  let limited = false;
  const provideCurrentRequest = HttpRouter.middleware<{ provides: TaskRequest }>()((next) => Effect.gen(function* () {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    const request = yield* HttpServerRequest.toWeb(incoming);
    const url = new URL(request.url);
    return yield* Effect.provideService(next, CurrentRequest, {
      request, headers: incoming.headers, path: url.pathname, rawPathWithQuery: `${url.pathname}${url.search}`, query: url.searchParams, requestId: "req_standalone",
    });
  }), { global: true });
  const routes = HttpApiBuilder.layer(api).pipe(
    Layer.provide(layer(env.ctx, () => {
      if (limited) throw new ApiError("rate-limited", "internal-per-address", 17);
    })),
    Layer.provide(sqliteReadLayer(env.ctx.db)),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(provideCurrentRequest),
  );
  const { handler, dispose, ready } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  onTestFinished(dispose);
  await ready();

  const unauth = await handler(new Request("http://localhost/api/v1/leases?include_grace=1"));
  expect(unauth.status).toBe(401);
  expect(await unauth.json()).toEqual({ error: "unauthenticated", reason: "missing-signature-headers" });

  limited = true;
  const rateLimited = await handler(new Request("http://localhost/api/v1/leases?include_grace=1"));
  expect(rateLimited.status).toBe(429);
  expect(rateLimited.headers.get("retry-after")).toBe("17");
  expect(await rateLimited.json()).toEqual({ error: "rate-limited", reason: "internal-per-address", retry_after: 17 });
});

it("issue #36594: claim_hash includes pr so distinct PR-only submissions produce distinct hashes", async () => {
  const env = makeEnv();
  const token = await env.signIn(7101, "hasher");
  await env.req("PUT", "/api/v1/me/profile", {
    token,
    body: { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } },
  });
  const claim = await (await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000001" } })).json() as { lease: { id: string } };
  const leaseId = claim.lease.id;

  const s1 = await (await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token, body: { pr: 1001, closing: false } })).json() as { claim_hash: string; receipt_time: string };
  const s2 = await (await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token, body: { pr: 1002, closing: false } })).json() as { claim_hash: string; receipt_time: string };
  expect(s1.claim_hash).not.toBe(s2.claim_hash);

  env.clock.advance(5_000);
  const s1Replay = await (await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token, body: { pr: 1001, closing: false } })).json() as { claim_hash: string; receipt_time: string };
  expect(s1Replay.claim_hash).toBe(s1.claim_hash);
  expect(s1Replay.receipt_time).toBe(s1.receipt_time);
});

it("issue #36585: verifies an unknown PR via pullReader when hitting the unverified-submissions cap and falls back cleanly on errors", async () => {
  const responses = new Map<number, Effect.Effect<PullState | null, PullReadUnavailable>>();
  const asked: number[] = [];
  const pullReader: PullReader = {
    pull(pr: number) {
      asked.push(pr);
      return responses.get(pr) ?? Effect.succeed(null);
    },
  };
  const env = makeEnv({ pullReader });
  const holder = 7102;
  const token = await env.signIn(holder, "gate-outage");
  await env.req("PUT", "/api/v1/me/profile", {
    token,
    body: { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } },
  });

  // Seed 8 fulfilled leases with unverified closing submissions (no `prs` rows).
  const at = env.clock.now().toISOString();
  for (let i = 1; i <= 8; i++) {
    const lid = `LSE-UNV-${i}`;
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
      expires_at, hard_deadline, state, last_checkpoint_at, ended_at)
      VALUES (?, 'TASK-000001', ?, ?, 'area-review', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)`,
      lid, i + 10, holder, at, at, at, at, at, at);
    run(env.ctx.db, `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
      VALUES (?, ?, ?, 'h', ?, 1, ?)`,
      lid, 8000 + i, `https://github.com/shrincsnet/shrincs.review/pull/${8000 + i}`, at, at);
  }

  const claim = await (await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000002" } })).json() as { lease: { id: string } };
  const leaseId = claim.lease.id;

  // When GitHub is unavailable, gracefully fall back to unverified-submissions cap (403) with retry_after: 180 (#37534).
  responses.set(9001, Effect.fail(new PullReadUnavailable({ reason: "HTTP 503" })));
  const unavailableRes = await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token, body: { pr: 9001, closing: true } });
  expect(unavailableRes.status).toBe(403);
  expect(await unavailableRes.json()).toMatchObject({ error: "limit-reached", reason: "unverified-submissions", retry_after: 180 });

  // When GitHub confirms the PR is open and authored by the holder, backfill `prs` and allow the submission.
  responses.set(9002, Effect.succeed({ state: "open", merged: false, merged_at: null, author_id: holder }));
  const okRes = await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token, body: { pr: 9002, closing: true } });
  expect(okRes.status).toBe(200);
  expect(await okRes.json()).toMatchObject({ lease: leaseId, pr: 9002, state: "fulfilled", closing: true });
  expect(asked).toEqual([9001, 9002]);
  const prRow = env.ctx.db.prepare("SELECT author, state, lease FROM prs WHERE pr = 9002").get() as { author: number; state: string; lease: string | null };
  expect(prRow).toEqual({ author: holder, state: "open", lease: leaseId });
});
