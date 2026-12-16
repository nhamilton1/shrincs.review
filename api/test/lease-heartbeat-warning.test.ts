// Issue #45846: heartbeat warns before the policy no-progress auto-release, without changing signal or writing extra state.
import { describe, expect, it } from "vitest";
import { AGENT, MIN, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

async function claim(env: TestEnv, token: string): Promise<{ id: string; issued_at: string }> {
  const r = (await (await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000002" } })).json()) as any;
  expect(r.lease?.id).toBeTruthy();
  return r.lease;
}

async function heartbeat(env: TestEnv, token: string, lease: string): Promise<any> {
  const r = await env.req("POST", `/api/v1/leases/${lease}/heartbeat`, { token, body: {} });
  expect(r.status).toBe(200);
  return r.json();
}

const iso = (ms: number) => new Date(ms).toISOString();
const count = (env: TestEnv, table: "notes" | "audit" | "meta") =>
  (env.ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("heartbeat warning before no-progress release (issue #45846)", () => {
  it("warns at the policy attention threshold and carries the actual release deadline", async () => {
    const env = makeEnv();
    const t0 = await contributor(env, 810, "warn-default");
    const lease = await claim(env, t0);
    const issued = Date.parse(lease.issued_at);
    let t = t0;
    for (let m = 10; m <= 80; m += 10) {
      env.clock.advance(10 * MIN);
      t = await env.signIn(810, "warn-default");
      const hb = await heartbeat(env, t, lease.id);
      expect(hb.state, `at minute ${m}`).toBe("active");
      expect(hb.signal, `at minute ${m}`).toBe("continue");
      expect(hb.lease_warning, `at minute ${m}`).toBeUndefined();
    }
    env.clock.advance(10 * MIN); // 90 min: 60 no-progress + 30 attention
    t = await env.signIn(810, "warn-default");
    const hb = await heartbeat(env, t, lease.id);
    expect(hb.signal).toBe("continue");
    expect(hb.state).toBe("active");
    expect(hb.lease_warning).toEqual({
      kind: "progress-note-due",
      why: "no-progress",
      since: iso(issued + 60 * MIN),
      release_at: iso(issued + 150 * MIN),
      detail: expect.stringContaining("no note or submission progress"),
    });
  });

  it("uses the loaded policy thresholds rather than fixed 60/30/90 minute values", async () => {
    const env = makeEnv();
    const stuck = env.ctx.policy.leases.stuck;
    expect(stuck, "policy fixture must define leases.stuck").toBeDefined();
    if (!stuck) throw new Error("policy fixture has no leases.stuck rule");
    env.ctx.policy = {
      ...env.ctx.policy,
      leases: {
        ...env.ctx.policy.leases,
        stuck: { ...stuck, no_progress_minutes: 10, attention_after_minutes: 10, release_after_minutes: 30 },
      },
    };
    const t0 = await contributor(env, 811, "warn-policy");
    const lease = await claim(env, t0);
    const issued = Date.parse(lease.issued_at);
    let t = t0;
    env.clock.advance(10 * MIN); // stuck at 10, but attention is 10 minutes later
    const early = await heartbeat(env, t, lease.id);
    expect(early.lease_warning).toBeUndefined();
    env.clock.advance(10 * MIN); // attention at 20, release at 10 + 30 = 40
    t = await env.signIn(811, "warn-policy");
    const hb = await heartbeat(env, t, lease.id);
    expect(hb.lease_warning).toMatchObject({
      kind: "progress-note-due",
      why: "no-progress",
      since: iso(issued + 10 * MIN),
      release_at: iso(issued + 40 * MIN),
    });
    // A progress note moves the baseline, so the next heartbeat is outside the attention window again.
    expect((await env.req("POST", `/api/v1/leases/${lease.id}/notes`, { token: t, body: { type: "progress", content: "Checked the first section." } })).status).toBe(200);
    env.clock.advance(10 * MIN);
    t = await env.signIn(811, "warn-policy");
    expect((await heartbeat(env, t, lease.id)).lease_warning).toBeUndefined();
  });

  it("warns for a stuck blocked note and adds no writes beyond the heartbeat update", async () => {
    const env = makeEnv();
    const t0 = await contributor(env, 812, "warn-blocked");
    const lease = await claim(env, t0);
    const noteAt = env.clock.now().toISOString();
    expect((await env.req("POST", `/api/v1/leases/${lease.id}/notes`, { token: t0, body: { type: "obstacle", content: "Blocked: waiting for the operator to approve the build." } })).status).toBe(200);
    env.clock.advance(30 * MIN); // blocked note + 30 attention minutes
    const t = await env.signIn(812, "warn-blocked");
    // Keep the regular checkpoint audit out of this check so any extra audit row would come from the warning path.
    env.ctx.db.prepare("UPDATE leases SET last_checkpoint_at = ? WHERE id = ?").run(env.clock.now().toISOString(), lease.id);
    const before = { notes: count(env, "notes"), audit: count(env, "audit"), meta: count(env, "meta") };
    const r = await env.req("POST", `/api/v1/leases/${lease.id}/heartbeat`, { token: t, body: {} });
    expect(r.status).toBe(200);
    const hb = (await r.json()) as any;
    expect(hb.signal).toBe("continue");
    expect(hb.lease_warning).toEqual({
      kind: "progress-note-due",
      why: "blocked",
      since: noteAt,
      release_at: iso(Date.parse(noteAt) + 90 * MIN),
      detail: expect.stringContaining("blocked or waiting"),
    });
    expect({ notes: count(env, "notes"), audit: count(env, "audit"), meta: count(env, "meta") }).toEqual(before);
    expect((env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(lease.id) as { state: string }).state).toBe("active");
  });
});
