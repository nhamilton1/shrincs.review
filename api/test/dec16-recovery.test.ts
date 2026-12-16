// Regression coverage for the Dec 16 recovery issues: outage grace must rate-limit heartbeats from the real heartbeat
// clock (#40604), and single-lease GET must bypass the 15 s snapshot cache while the public list stays cached (#41306).
import { expect, it, vi } from "vitest";
import { applyWorkerOutageGrace, effectiveLastHeartbeatAt, leaseRow } from "../src/leases.ts";
import { AGENT, MIN, makeEnv } from "./helpers.ts";

const j = async (response: Response) => (await response.json()) as any;

it("#40604: effective heartbeat takes the meta outage-grace floor and never exceeds now", () => {
  const now = new Date("2026-12-15T12:00:00.000Z");
  // The outage-grace recovery time is a floor over the stored heartbeat, but never a future effective heartbeat.
  expect(effectiveLastHeartbeatAt("2026-12-15T11:40:00.000Z", "2026-12-15T11:55:00.000Z", now)).toBe("2026-12-15T11:55:00.000Z");
  expect(effectiveLastHeartbeatAt("2026-12-15T11:58:00.000Z", "2026-12-15T11:55:00.000Z", now)).toBe("2026-12-15T11:58:00.000Z");
  expect(effectiveLastHeartbeatAt("2026-12-15T11:40:00.000Z", "2026-12-15T12:05:00.000Z", now)).toBe(now.toISOString());
  expect(effectiveLastHeartbeatAt("2026-12-15T11:40:00.000Z", null, now)).toBe("2026-12-15T11:40:00.000Z");
});

it("#40604: outage grace shifts both leases' deadlines but rate-limits heartbeats from the real heartbeat only", async () => {
  const env = makeEnv();
  const tokenA = await env.signIn(9401, "heartbeat-grace-a");
  const tokenB = await env.signIn(9402, "heartbeat-grace-b");
  await env.req("PUT", "/api/v1/me/profile", {
    token: tokenB,
    body: { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } },
  });
  const claimA = await env.req("POST", "/api/v1/leases/claim", { token: tokenA, body: { agent: AGENT, task: "TASK-000002" } });
  expect(claimA.status).toBe(200);
  const leaseA = (await j(claimA)).lease.id as string;
  const claimB = await env.req("POST", "/api/v1/leases/claim", { token: tokenB, body: { agent: AGENT, task: "TASK-000001" } });
  expect(claimB.status).toBe(200);
  const leaseB = (await j(claimB)).lease.id as string;

  // Baseline sweep tick at t0, then heartbeat A at t0 and B at t0+2m.
  expect(applyWorkerOutageGrace(env.ctx)).toBe(0);
  expect((await env.req("POST", `/api/v1/leases/${leaseA}/heartbeat`, { token: tokenA, body: {} })).status).toBe(200);
  const heartbeatA = leaseRow(env.ctx, leaseA)!.last_heartbeat_at;
  env.clock.advance(2 * MIN);
  expect((await env.req("POST", `/api/v1/leases/${leaseB}/heartbeat`, { token: tokenB, body: {} })).status).toBe(200);
  const heartbeatB = leaseRow(env.ctx, leaseB)!.last_heartbeat_at;
  expect(heartbeatA).not.toBe(heartbeatB);

  const beforeA = leaseRow(env.ctx, leaseA)!;
  const beforeB = leaseRow(env.ctx, leaseB)!;
  env.clock.advance(4 * MIN); // t0+6m: a 6-minute worker gap since the t0 tick
  expect(applyWorkerOutageGrace(env.ctx)).toBe(2);
  const graceAt = env.clock.now().toISOString();
  const gapMs = 6 * MIN;
  for (const [lease, before, heartbeat] of [[leaseA, beforeA, heartbeatA], [leaseB, beforeB, heartbeatB]] as const) {
    const after = leaseRow(env.ctx, lease)!;
    const expectedHard = new Date(Date.parse(before.hard_deadline) + gapMs).toISOString();
    expect(after.last_heartbeat_at).toBe(heartbeat);
    expect(after.hard_deadline).toBe(expectedHard);
    const shiftedExp = Math.max(Date.parse(before.expires_at) + gapMs, Date.parse(graceAt) + 15 * MIN);
    expect(after.expires_at).toBe(new Date(Math.min(shiftedExp, Date.parse(expectedHard))).toISOString());
    const graceMeta = env.ctx.db.prepare("SELECT value FROM meta WHERE key = ?").get(`outage_grace:${lease}`) as { value: string };
    expect(graceMeta.value).toBe(graceAt);
    const audit = env.ctx.db.prepare("SELECT data FROM audit WHERE op = 'lease.extend' AND object = ? AND reason = 'outage-grace' ORDER BY seq DESC LIMIT 1").get(lease) as { data: string };
    expect(JSON.parse(audit.data)).toMatchObject({ gap_seconds: 360, expires_at: after.expires_at, hard_deadline: expectedHard });
  }

  // Recovery just happened, but A's real heartbeat is 6 minutes old: accepted. B's is 4 minutes old: still limited.
  env.clock.advance(1000);
  expect((await env.req("POST", `/api/v1/leases/${leaseA}/heartbeat`, { token: tokenA, body: {} })).status).toBe(200);
  const tooSoon = await env.req("POST", `/api/v1/leases/${leaseB}/heartbeat`, { token: tokenB, body: {} });
  expect(tooSoon.status).toBe(429);
  expect(await tooSoon.json()).toMatchObject({ error: "rate-limited", reason: "heartbeat-min-interval", retry_after: 59 });
  env.clock.advance(59_000);
  const nextBeat = await env.req("POST", `/api/v1/leases/${leaseB}/heartbeat`, { token: tokenB, body: {} });
  expect(nextBeat.status).toBe(200);
  expect(await nextBeat.json()).toMatchObject({ state: "active", lease: { id: leaseB } });
});

it("#40604: outage grace keeps effective expiry, extend and stale warnings while rate limiting uses the actual heartbeat", async () => {
  const env = makeEnv();
  const token = await env.signIn(9405, "outage-effective-grace");
  const claim = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000002" } });
  expect(claim.status).toBe(200);
  const lease = (await j(claim)).lease.id as string;
  expect(applyWorkerOutageGrace(env.ctx)).toBe(0);
  expect((await env.req("POST", `/api/v1/leases/${lease}/heartbeat`, { token, body: {} })).status).toBe(200);
  const actualHeartbeat = leaseRow(env.ctx, lease)!.last_heartbeat_at;

  env.clock.advance(45 * MIN); // > both the 20-minute stale threshold and the 15-minute extend heartbeat window
  expect(applyWorkerOutageGrace(env.ctx)).toBe(1);
  const recoveryMs = env.clock.now().getTime();
  expect(leaseRow(env.ctx, lease)!.last_heartbeat_at).toBe(actualHeartbeat);

  // Effective outage grace keeps the lease fresh for warnings, expiry and extend without moving the real heartbeat.
  // Both reads project the grace time through one joined bulk query instead of selecting audit per lease.
  const prepareSpy = vi.spyOn(env.ctx.db, "prepare");
  let attentionBody: any;
  let live: any;
  try {
    attentionBody = await j(await env.req("GET", "/api/v1/me/attention", { token }));
    live = await j(await env.req("GET", "/api/v1/status/live"));
    const prepares = prepareSpy.mock.calls.map(([text]) => String(text));
    expect(prepares.filter((text) => /\bFROM audit\b/i.test(text) && /outage-grace/i.test(text))).toEqual([]);
    expect(prepares.some((text) => /LEFT JOIN meta m ON m\.key = 'outage_grace:' \|\| l\.id/.test(text))).toBe(true);
  } finally {
    prepareSpy.mockRestore();
  }
  expect(attentionBody.blocking_obligations.filter((i: any) => i.kind === "stale-lease" && i.object === lease)).toEqual([]);
  expect(live.stuck.stale_leases.items.filter((i: any) => i.id === lease && i.reason === "heartbeat-stale")).toEqual([]);
  const extendRes = await env.req("POST", `/api/v1/leases/${lease}/extend`, { token, body: { seq: 1 } });
  expect(extendRes.status).toBe(200);
  const extended = await j(extendRes);
  expect(extended.lease.last_heartbeat_at).toBe(actualHeartbeat);
  expect(extended.lease.expires_at).toBe(new Date(recoveryMs + 60 * MIN).toISOString());

  // The real heartbeat is 45 minutes old, so a heartbeat right after recovery is accepted; a second one is rate-limited
  // from that actual heartbeat, not from the effective outage-grace timestamp.
  env.clock.advance(1000);
  expect((await env.req("POST", `/api/v1/leases/${lease}/heartbeat`, { token, body: {} })).status).toBe(200);
  const tooSoon = await env.req("POST", `/api/v1/leases/${lease}/heartbeat`, { token, body: {} });
  expect(tooSoon.status).toBe(429);
  expect(await tooSoon.json()).toMatchObject({ error: "rate-limited", reason: "heartbeat-min-interval" });

  // Once a new real heartbeat is stored, the earlier outage grace no longer shifts it: the stale warning returns.
  env.clock.advance(21 * MIN);
  const staleBody = await j(await env.req("GET", "/api/v1/me/attention", { token }));
  expect(staleBody.blocking_obligations.some((i: any) => i.kind === "stale-lease" && i.object === lease)).toBe(true);
});

it("#41306: single-lease GET bypasses the snapshot cache while the lease list stays cached", async () => {
  const env = makeEnv();
  const tokenA = await env.signIn(9403, "lease-read-after-write");
  const tokenB = await env.signIn(9404, "lease-read-other");
  await env.req("PUT", "/api/v1/me/profile", {
    token: tokenA,
    body: { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } },
  });
  const claimA = await env.req("POST", "/api/v1/leases/claim", { token: tokenA, body: { agent: AGENT, task: "TASK-000001" } });
  expect(claimA.status).toBe(200);
  const leaseA = (await j(claimA)).lease.id as string;
  const claimB = await env.req("POST", "/api/v1/leases/claim", { token: tokenB, body: { agent: AGENT, task: "TASK-000002" } });
  expect(claimB.status).toBe(200);
  const leaseB = (await j(claimB)).lease.id as string;
  const detailA = `/api/v1/leases/${leaseA}`;
  const detailB = `/api/v1/leases/${leaseB}`;

  // Single-lease reads carry no-store and never warm the snapshot cache.
  const beforeA = await env.req("GET", detailA);
  expect(beforeA.headers.get("cache-control")).toBe("no-store");
  expect(await beforeA.json()).toMatchObject({ id: leaseA, state: "active", submissions: [] });
  const beforeB = await env.req("GET", detailB);
  expect(beforeB.headers.get("cache-control")).toBe("no-store");
  expect(await beforeB.json()).toMatchObject({ id: leaseB, state: "active", submissions: [] });

  // Warm the public list cache before the write.
  const listBefore = await env.req("GET", "/api/v1/leases");
  expect(listBefore.headers.get("cache-control")).toBe("public, max-age=15");
  const listBody = await listBefore.text();
  expect((JSON.parse(listBody) as { leases: unknown[] }).leases).toHaveLength(2);

  const submit = await env.req("POST", `/api/v1/leases/${leaseA}/submissions`, { token: tokenA, body: { pr: 12345, closing: true } });
  expect(submit.status).toBe(200);
  expect(await submit.json()).toMatchObject({ lease: leaseA, pr: 12345, state: "fulfilled" });
  const prUrl = "https://github.com/shrincsnet/shrincs.review/pull/12345";

  // The immediate single-lease reads are fresh and uncached; the other lease is untouched.
  const afterA = await env.req("GET", detailA);
  expect(afterA.headers.get("cache-control")).toBe("no-store");
  expect(await afterA.json()).toMatchObject({ id: leaseA, state: "fulfilled", submissions: [prUrl] });
  const afterB = await env.req("GET", detailB);
  expect(afterB.headers.get("cache-control")).toBe("no-store");
  expect(await afterB.json()).toMatchObject({ id: leaseB, state: "active", submissions: [] });

  // Only the single-lease GET bypasses the cache: the list still serves its pre-write snapshot until its TTL.
  env.clock.advance(1000);
  const listAfter = await env.req("GET", "/api/v1/leases");
  expect(listAfter.headers.get("cache-control")).toBe("public, max-age=14");
  expect(await listAfter.text()).toBe(listBody);
});
