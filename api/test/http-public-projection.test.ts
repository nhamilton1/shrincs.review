import { expect, it } from "vitest";
import { run } from "../src/db.ts";
import { queueSnapshot } from "../src/internal.ts";
import { leasePublic, leaseRow } from "../src/leases.ts";
import { followUpItems, snapshotLeases, statusObject } from "../src/snapshot.ts";
import { allTasksPublic } from "../src/tasks.ts";
import { captureConsole, makeEnv, POLICY } from "./helpers.ts";

async function cached(env: ReturnType<typeof makeEnv>, route: string) {
  const path = `/api/v1/${route}`;
  const response = await env.req("GET", path);
  expect(response.status, route).toBe(200);
  expect(response.headers.get("cache-control")).toBe("public, max-age=15");
  const body = await response.text();
  env.clock.advance(1000);
  const hit = await env.req("GET", path);
  expect(hit.headers.get("cache-control")).toBe("public, max-age=14");
  expect(await hit.text()).toBe(body);
  return body;
}

it("serves policy drift across cache refreshes and warns once without logging values", async () => {
  const policy = structuredClone(POLICY);
  Object.assign(policy.leases.hoarding, { min_slots: "unknown", extra: "policy-marker" });
  const { console, warn } = captureConsole();
  const env = makeEnv({ policy, console });
  for (let i = 0; i < 2; i++) {
    const expected = JSON.stringify(statusObject(env.ctx));
    expect(await cached(env, "status")).toBe(expected);
    env.clock.advance(15000);
  }
  expect(warn).toEqual([["public_projection.schema_mismatch", "/api/v1/status", "$.limits.leases.hoarding.min_slots"]]);
});

it.each(["tasks", "tasks/TASK-000001", "queue", "board"])("keeps imported slot drift public on %s", async (route) => {
  const env = makeEnv();
  run(env.ctx.db, `UPDATE tasks SET slots = 1.5, tools = '[42]', scope = 'private-marker' WHERE id = 'TASK-000001'`);
  const tasks = allTasksPublic(env.ctx);
  const generated_at = env.clock.now().toISOString();
  const queue = queueSnapshot(env.ctx);
  const body = await cached(env, route);
  expect(body).not.toContain("private-marker");
  if (route === "board") {
    expect(JSON.parse(body).tasks).toContainEqual({
      id: "TASK-000001", state: "open", slots: 1.5, active: 0, fulfilled: 0, holders: [],
    });
  } else {
    const expected = route === "queue" ? queue : route === "tasks" ? { generated_at, tasks } : tasks.find(t => t.id === "TASK-000001");
    expect(body).toBe(JSON.stringify(expected));
  }
});

it.each(["", "future", Infinity])("keeps board state and slot JSON consistent with task detail for %j", async (slots) => {
  const env = makeEnv();
  run(env.ctx.db, "UPDATE tasks SET slots = ? WHERE id = 'TASK-000001'", slots);
  const task = allTasksPublic(env.ctx).find(t => t.id === "TASK-000001")!;
  const board = JSON.parse(await cached(env, "board"));
  expect(board.tasks).toContainEqual({
    id: task.id, state: task.state, slots: JSON.parse(JSON.stringify(slots)), active: 0, fulfilled: 0, holders: [],
  });
});

it("preserves unknown follow-up kinds and the untrusted envelopes", async () => {
  const env = makeEnv();
  Object.assign(env.ctx.repo!.findings[0]!.finding.data, {
    follow_ups: [{ title: "Title", question: "Question?", why: "Reason", suggested_kind: "future-kind", severity_guess: "new" }],
  });
  const expected = { generated_at: env.clock.now().toISOString(), follow_ups: followUpItems(env.ctx), priority_proposals: [] };
  const normalize = (s: string) => s.replace(/[a-f0-9]{32}/g, "BOUNDARY");
  const body = await cached(env, "follow-ups");
  expect(body).toContain("future-kind");
  expect(normalize(body)).toBe(normalize(JSON.stringify(expected)));
});

it("projects large locked points and legacy declarations on leases", async () => {
  const env = makeEnv();
  const at = env.clock.now().toISOString();
  run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
    expires_at, hard_deadline, state, last_checkpoint_at, points_locked)
    VALUES ('LSE-000001', 'TASK-000001', 1, 42, 'review', '{"tool":"legacy"}', ?, ?, ?, ?, 'active', 'private-marker', ?)`,
    at, at, at, at, 1e20);
  const expected = { generated_at: at, leases: snapshotLeases(env.ctx) };
  const body = await cached(env, "leases");
  expect(body).not.toContain("private-marker");
  expect(body).toBe(JSON.stringify(expected));
});

it("serves single-lease detail without the snapshot cache", async () => {
  const env = makeEnv();
  const at = env.clock.now().toISOString();
  run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
    expires_at, hard_deadline, state, last_checkpoint_at, points_locked)
    VALUES ('LSE-000001', 'TASK-000001', 1, 42, 'review', '{"tool":"legacy"}', ?, ?, ?, ?, 'active', 'private-marker', ?)`,
    at, at, at, at, 1e20);
  const expected = JSON.stringify(leasePublic(env.ctx, leaseRow(env.ctx, "LSE-000001")!));
  const response = await env.req("GET", "/api/v1/leases/LSE-000001");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.text();
  expect(body).not.toContain("private-marker");
  expect(body).toBe(expected);
  env.clock.advance(1000);
  const again = await env.req("GET", "/api/v1/leases/LSE-000001");
  expect(again.headers.get("cache-control")).toBe("no-store");
  expect(await again.text()).toBe(expected);
});
