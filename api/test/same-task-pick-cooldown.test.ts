// Issue #42882: the same-task pick cooldown applies to self-picked leases only, not to
// dispatcher-assigned leases from POST /leases/next. Reservations keep their own cooldown.
import { expect, it } from "vitest";
import type { Policy } from "@shrincs/checker";
import { settleLease } from "../src/leases.ts";
import { iso } from "../src/util.ts";
import { AGENT, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const COOLDOWN_POLICY: Policy = (() => {
  const p = structuredClone(POLICY);
  p.leases.pick_cooldown_hours_same_task = 24;
  return p;
})();

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const token = await env.signIn(id, login);
  const response = await env.req("PUT", "/api/v1/me/profile", {
    token,
    body: { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } },
  });
  expect(response.status).toBe(200);
  return token;
}

function pickedOf(env: TestEnv, leaseId: string): number {
  return (env.ctx.db.prepare("SELECT picked FROM leases WHERE id = ?").get(leaseId) as { picked: number }).picked;
}

async function claim(env: TestEnv, token: string, task: string): Promise<Response> {
  return env.req("POST", "/api/v1/leases/claim", { token, body: { task, agent: AGENT } });
}

async function releaseOther(env: TestEnv, token: string, leaseId: string): Promise<void> {
  const response = await env.req("POST", `/api/v1/leases/${leaseId}/release`, {
    token,
    body: { reason: "other" },
  });
  expect(response.status).toBe(200);
}

function expire(env: TestEnv, leaseId: string): void {
  const now = env.clock.now().getTime();
  env.ctx.db.prepare("UPDATE leases SET expires_at = ? WHERE id = ?").run(iso(new Date(now + 1_000)), leaseId);
  env.clock.advance(2_000);
  settleLease(env.ctx, leaseId, env.clock.now());
  expect(env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseId)).toEqual({ state: "expired" });
}

async function claimabilityReasons(env: TestEnv, token: string, taskId: string): Promise<string[]> {
  const response = await env.req("GET", `/api/v1/tasks/${taskId}/claimability`, { token });
  expect(response.status).toBe(200);
  return ((await response.json()) as { reasons: string[] }).reasons;
}

it("blocks a self-picked lease after a non-submitted release", async () => {
  const env = makeEnv({ policy: COOLDOWN_POLICY });
  const token = await contributor(env, 9_920_001, "picked-released");
  const lease = await (await claim(env, token, "TASK-000002")).json() as any;
  expect(pickedOf(env, lease.lease.id)).toBe(1);
  await releaseOther(env, token, lease.lease.id);

  expect(await claimabilityReasons(env, token, "TASK-000002")).toContain("same-task-pick-cooldown");
  const retry = await claim(env, token, "TASK-000002");
  expect(retry.status).toBe(403);
  expect(await retry.json()).toMatchObject({
    error: "limit-reached",
    reason: expect.stringContaining("same-task-pick-cooldown"),
  });
});

it("blocks a self-picked lease after expiry", async () => {
  const env = makeEnv({ policy: COOLDOWN_POLICY });
  const token = await contributor(env, 9_920_002, "picked-expired");
  const lease = await (await claim(env, token, "TASK-000001")).json() as any;
  expect(pickedOf(env, lease.lease.id)).toBe(1);
  expire(env, lease.lease.id);

  expect(await claimabilityReasons(env, token, "TASK-000001")).toContain("same-task-pick-cooldown");
  const retry = await claim(env, token, "TASK-000001");
  expect(retry.status).toBe(403);
  expect(await retry.json()).toMatchObject({
    error: "limit-reached",
    reason: expect.stringContaining("same-task-pick-cooldown"),
  });
});

it("allows re-picking a dispatcher-assigned lease after a non-submitted release", async () => {
  const env = makeEnv({ policy: COOLDOWN_POLICY });
  // Review kinds are assigned-only and cannot be claimed back by name, so let dispatch pick a lead task.
  env.ctx.db.prepare("DELETE FROM tasks WHERE kind IN ('finding-review', 'object-review', 'statement-check')").run();
  const token = await contributor(env, 9_920_003, "assigned-released");
  const packet = await (await env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } })).json() as any;
  const taskId = packet.task.id as string;
  const leaseId = packet.lease.id as string;
  expect(pickedOf(env, leaseId)).toBe(0);
  await releaseOther(env, token, leaseId);

  expect(await claimabilityReasons(env, token, taskId)).not.toContain("same-task-pick-cooldown");
  const rePicked = await claim(env, token, taskId);
  const pickedLease = await rePicked.json() as any;
  expect(rePicked.status, JSON.stringify(pickedLease)).toBe(200);
  expect(pickedOf(env, pickedLease.lease.id)).toBe(1);
});

it("allows re-picking a dispatcher-assigned lease after expiry", async () => {
  const env = makeEnv({ policy: COOLDOWN_POLICY });
  env.ctx.db.prepare("DELETE FROM tasks WHERE kind IN ('finding-review', 'object-review', 'statement-check')").run();
  const token = await contributor(env, 9_920_004, "assigned-expired");
  const packet = await (await env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } })).json() as any;
  const taskId = packet.task.id as string;
  const leaseId = packet.lease.id as string;
  expect(pickedOf(env, leaseId)).toBe(0);
  expire(env, leaseId);

  expect(await claimabilityReasons(env, token, taskId)).not.toContain("same-task-pick-cooldown");
  const rePicked = await claim(env, token, taskId);
  const pickedLease = await rePicked.json() as any;
  expect(rePicked.status, JSON.stringify(pickedLease)).toBe(200);
  expect(pickedOf(env, pickedLease.lease.id)).toBe(1);
});
