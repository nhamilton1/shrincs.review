// Issue #50715: GET /api/v1/me exposes sourcing quotas and self-pick headroom.
import { replenishPolicy } from "@shrincs/checker";
import { expect, it } from "vitest";
import { run } from "../src/db.ts";
import { iso, utcDay } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function insertTask(env: ReturnType<typeof makeEnv>, id: string, subject: string, at: string) {
  run(
    env.ctx.db,
    `INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, subject_round, available_at, imported_at)
     VALUES (?, 'lead-research', ?, 'test', 'general', 'T1', 1, 'fixed', 'open', 1, ?, 1, ?, ?)`,
    id, subject, subject, at, at,
  );
}

function insertLease(
  env: ReturnType<typeof makeEnv>, id: string, task: string, holder: number,
  issued: string, state: string, picked: number, expires: string,
) {
  run(
    env.ctx.db,
    `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, picked, last_checkpoint_at)
     VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, ?, ?)`,
    id, task, holder, issued, issued, expires, expires, state, picked, issued,
  );
}

it("reports sourcing counts and self-pick headroom", async () => {
  const env = makeEnv();
  const id = 7_101_001;
  const token = await env.signIn(id, "quota-reader");
  run(env.ctx.db, "UPDATE people SET tier = 'T2', tier_inputs = ? WHERE id = ?", '{"accepted_outputs":5}', id);

  const now = env.clock.now();
  const nowIso = iso(now);
  const day = utcDay(now);
  const yesterday = iso(new Date(now.getTime() - DAY));
  const expires = iso(new Date(now.getTime() + HOUR));

  for (const [task, subject] of [
    ["TASK-971001", "SPC-quota#sourcing"],
    ["TASK-971002", "SPC-quota-2#sourcing"],
    ["TASK-971003", "SPC-quota-3#sourcing"],
    ["TASK-971004", "SPC-quota-4#sourcing"],
  ] as const) insertTask(env, task, subject, nowIso);

  // Two sourcing leases issued today (one active, one fulfilled), plus one active lease issued yesterday.
  insertLease(env, "LSE-q1", "TASK-971001", id, nowIso, "active", 0, expires);
  insertLease(env, "LSE-q2", "TASK-971002", id, nowIso, "fulfilled", 0, expires);
  insertLease(env, "LSE-q3", "TASK-971003", id, yesterday, "active", 0, expires);

  // Two active self-picked leases and an active dispatcher lease; one pending reservation on a sourcing task (which
  // counts only toward picked headroom) plus an expired reservation.
  insertLease(env, "LSE-p1", "TASK-000001", id, nowIso, "active", 1, expires);
  insertLease(env, "LSE-p2", "TASK-000002", id, nowIso, "active", 1, expires);
  insertLease(env, "LSE-p3", "TASK-000003", id, nowIso, "active", 0, expires);
  run(
    env.ctx.db,
    "INSERT INTO lease_reservations (id, task, holder, state, created_at, expires_at) VALUES ('RES-q1', 'TASK-971004', ?, 'pending', ?, ?)",
    id, nowIso, iso(new Date(now.getTime() + 180_000)),
  );
  run(
    env.ctx.db,
    "INSERT INTO lease_reservations (id, task, holder, state, created_at, expires_at, ended_at) VALUES ('RES-q2', 'TASK-000005', ?, 'expired', ?, ?, ?)",
    id, nowIso, iso(new Date(now.getTime() + 180_000)), nowIso,
  );

  const response = await env.req("GET", "/api/v1/me", { token });
  expect(response.status).toBe(200);
  const body = await response.json() as {
    limits: { max_picked_leases: number };
    quota_state: Record<string, unknown>;
  };
  const policy = replenishPolicy(env.ctx.policy);
  const resetsAt = "2026-12-11T00:00:00.000Z";
  const max = body.limits.max_picked_leases;
  expect(max).toBeGreaterThanOrEqual(3);
  expect(day).toBe("2026-12-10");
  expect(body.quota_state).toEqual({
    sourcing_tasks: {
      used: 2, cap: policy.per_person_tasks_per_day,
      concurrent_active: 2, concurrent_cap: policy.per_person_concurrent, resets_at: resetsAt,
    },
    picked_leases: { active: 2, pending: 1, max, remaining: max - 3 },
  });

  // Another caller's /me shows none of this usage.
  const otherId = 7_101_002;
  const otherToken = await env.signIn(otherId, "other-reader");
  run(env.ctx.db, "UPDATE people SET tier = 'T2', tier_inputs = ? WHERE id = ?", '{"accepted_outputs":5}', otherId);
  const other = await (await env.req("GET", "/api/v1/me", { token: otherToken })).json() as typeof body;
  expect(other.quota_state).toEqual({
    sourcing_tasks: {
      used: 0, cap: policy.per_person_tasks_per_day,
      concurrent_active: 0, concurrent_cap: policy.per_person_concurrent, resets_at: resetsAt,
    },
    picked_leases: { active: 0, pending: 0, max: other.limits.max_picked_leases, remaining: other.limits.max_picked_leases },
  });
});
