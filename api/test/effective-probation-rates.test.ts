import { describe, expect, it } from "vitest";
import type { Policy } from "@shrincs/checker";
import { guardrailHeldTaskIds, isGuardrailHeld } from "../src/guardrail.ts";
import { consumeQuota } from "../src/ops.ts";
import { limits, limitsKey, onProbation, probation, requirePerson } from "../src/people.ts";
import { AGENT, MIN, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const OLD_PROBATION = "2026-12-01T00:00:00Z"; // 9 days before the fake clock: the 7-day pause has ended
const PROFILE = { capability: { tracks: ["general", "cryptography", "engineering"], tools: ["python"] } };

function insertPerson(
  env: TestEnv,
  id: number,
  login: string,
  tier: string,
  tierInputs: Record<string, unknown> = {},
  probationStarted: string | null = null,
): void {
  env.ctx.db.prepare(
    `INSERT INTO people (id, login, created_at, tier, tier_inputs, updated_at, probation_started)
     VALUES (?, ?, '2020-01-01T00:00:00Z', ?, ?, '2026-12-10T00:00:00Z', ?)`,
  ).run(id, login, tier, JSON.stringify(tierInputs), probationStarted);
}

function insertLedger(env: TestEnv, person: number, event: string, subject: string, centipoints: number, at: string): void {
  env.ctx.db.prepare(
    `INSERT INTO ledger (person, event, subject, centipoints, policy_version, at) VALUES (?, ?, ?, ?, 'test', ?)`,
  ).run(person, event, subject, centipoints, at);
}

function insertMatchedReview(env: TestEnv, reviewer: number, author: number, subject: string, at: string): void {
  env.ctx.db.prepare(
    `INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (?, ?, ?, ?, 1, 0, 'test')`,
  ).run(reviewer, author, subject, at);
}

function addLeadTask(env: TestEnv, id: string): void {
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, imported_at)
    VALUES (?, 'lead-research', 'Question', 's', 1, '["SPC-a"]', 'R0', '[]', 'general', 'T1', '["none"]', 1, 0, 90, 'by-outcome', 'd', 'open', 1, ?, 1, '[]', '2026-01-01T00:00:00Z', 0, '2026-01-01T00:00:00Z')`)
    .run(id, `ASK-${id.slice(5)}#question`);
}

async function claimLead(env: TestEnv, token: string, task: string): Promise<Response> {
  env.clock.advance(11_000);
  return env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } });
}

function baselineInputs(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accepted_outputs: 10,
    accepted_distinct_days: 2,
    matched_reviews: 10,
    matched_distinct_days: 2,
    match_rate: 0.9,
    reversal_last_30d: false,
    independence_violations: 0,
    centipoints: 3000,
    findings_accepted: 0,
    findings_refuted: 0,
    ...over,
  };
}

describe("effective probation state (#40960)", () => {
  it("reports /me probation false after the pause ends and preserves the stored history", async () => {
    const env = makeEnv();
    const token = await env.signIn(9_600_001, "ended-prob");
    env.ctx.db.prepare("UPDATE people SET probation_started = ? WHERE id = ?").run(OLD_PROBATION, 9_600_001);
    const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
    expect(me.probation).toBe(false);
    expect(requirePerson(env.ctx, 9_600_001).probation_started).toBe(OLD_PROBATION);
  });

  it("lets an account whose probation ended climb the earned throughput rungs", () => {
    const env = makeEnv();
    insertPerson(env, 9_600_002, "ended-t3", "T3", baselineInputs(), OLD_PROBATION);
    const lim = limits(env.ctx, requirePerson(env.ctx, 9_600_002));
    expect(lim.throughput.profile?.name).toBe("earned-trusted");
    expect(lim.leases).toBe(48);
    expect(requirePerson(env.ctx, 9_600_002).probation_started).toBe(OLD_PROBATION);
  });

  it("counts a guardrail release by an account whose probation ended toward holding the task", () => {
    const policy = structuredClone(POLICY) as Policy;
    (policy.leases as unknown as { guardrail: Record<string, unknown> }).guardrail = {
      ...((policy.leases as unknown as { guardrail?: Record<string, unknown> }).guardrail ?? {}),
      hold_after_releases: 1,
    };
    const env = makeEnv({ policy });
    const task = "TASK-960001";
    env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
      VALUES (?, 'lead-research', 't', 's', 1, 'general', 'T1', 6, 90, 'by-outcome', 'open', 1, 'ASK-960001#question', 1, '[]', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(task);
    insertPerson(env, 9_600_003, "guardrail-ended", "T1", {}, OLD_PROBATION);
    const now = "2026-12-10T12:00:00Z";
    env.ctx.db.prepare(`INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
      VALUES ('LSE-9600010', ?, 1, ?, 'lead-research', ?, ?, ?, ?, ?, 'released', 'guardrail', ?, ?)`)
      .run(task, 9_600_003, JSON.stringify({ model: "claude-opus-5-5" }), now, now, now, now, now, now);
    expect(isGuardrailHeld(env.ctx, task)).toBe(true);
    expect(guardrailHeldTaskIds(env.ctx).has(task)).toBe(true);
    expect(requirePerson(env.ctx, 9_600_003).probation_started).toBe(OLD_PROBATION);
  });

  it("does not restart or mutate on successive reads and claims under the original adverse inputs", async () => {
    const env = makeEnv();
    const token = await env.signIn(9_600_101, "ended-adverse");
    env.ctx.db.prepare("UPDATE people SET probation_started = ? WHERE id = ?").run(OLD_PROBATION, 9_600_101);
    insertLedger(env, 9_600_101, "finding-refuted", "FND-OLD-1", -100_000, "2026-11-30T00:00:00.000Z");
    const task = "TASK-960101";
    const task2 = "TASK-960102";
    addLeadTask(env, task);
    addLeadTask(env, task2);
    expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
      expect(me.probation).toBe(false);
    }
    const p = requirePerson(env.ctx, 9_600_101);
    expect(onProbation(env.ctx, p)).toBe(false);
    expect(probation(env.ctx, p)).toMatchObject({ on: false, until: null });
    expect(probation(env.ctx, requirePerson(env.ctx, 9_600_101)).on).toBe(false);
    expect(requirePerson(env.ctx, 9_600_101).probation_started).toBe(OLD_PROBATION);
    const claimed = await claimLead(env, token, task);
    expect(claimed.status).toBe(200);
    const claimedAgain = await claimLead(env, token, task2);
    expect(claimedAgain.status).toBe(200);
    expect(requirePerson(env.ctx, 9_600_101).probation_started).toBe(OLD_PROBATION);
  });

  it("ends a pause early after four matched reviews without restarting it", async () => {
    const env = makeEnv();
    const token = await env.signIn(9_600_102, "early-complete");
    const start = "2026-12-10T00:00:00Z";
    env.ctx.db.prepare("UPDATE people SET probation_started = ? WHERE id = ?").run(start, 9_600_102);
    insertLedger(env, 9_600_102, "finding-refuted", "FND-OLD-2", -100_000, "2026-12-09T12:00:00.000Z");
    for (let i = 1; i <= 4; i++) insertMatchedReview(env, 9_600_102, 9_600_200 + i, `REV-EARLY-${i}`, `2026-12-10T0${i}:00:00.000Z`);
    const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
    expect(me.probation).toBe(false);
    expect(probation(env.ctx, requirePerson(env.ctx, 9_600_102)).on).toBe(false);
    expect(probation(env.ctx, requirePerson(env.ctx, 9_600_102)).on).toBe(false);
    expect(requirePerson(env.ctx, 9_600_102).probation_started).toBe(start);
  });

  it("starts a new pause only for a genuine refutation after the served boundary", async () => {
    const env = makeEnv();
    await env.signIn(9_600_103, "new-refutation");
    env.ctx.db.prepare("UPDATE people SET probation_started = ? WHERE id = ?").run(OLD_PROBATION, 9_600_103);
    insertLedger(env, 9_600_103, "finding-refuted", "FND-OLD-3", -100_000, "2026-11-30T00:00:00.000Z");
    expect(onProbation(env.ctx, requirePerson(env.ctx, 9_600_103))).toBe(false);
    insertLedger(env, 9_600_103, "finding-refuted", "FND-NEW-3", -1, "2026-12-10T12:00:00.000Z");
    expect(onProbation(env.ctx, requirePerson(env.ctx, 9_600_103))).toBe(true);
    const restarted = probation(env.ctx, requirePerson(env.ctx, 9_600_103));
    expect(restarted.on).toBe(true);
    expect(restarted.until).toBe("2026-12-17T12:00:00.000Z");
    expect(requirePerson(env.ctx, 9_600_103).probation_started).toBe(OLD_PROBATION);
    env.clock.advance(8 * 24 * 60 * MIN);
    expect(onProbation(env.ctx, requirePerson(env.ctx, 9_600_103))).toBe(false);
    expect(probation(env.ctx, requirePerson(env.ctx, 9_600_103)).on).toBe(false);
  });

  it("computes effective state on read paths without mutating probation history", async () => {
    const env = makeEnv();
    const token = await env.signIn(9_600_104, "read-pure");
    insertLedger(env, 9_600_104, "finding-refuted", "FND-PURE-1", -100_000, "2026-12-10T12:00:00.000Z");
    const prepare = env.ctx.db.prepare.bind(env.ctx.db);
    let probationWrites = 0;
    env.ctx.db.prepare = ((sql: string) => {
      if (/^\s*UPDATE\b/i.test(sql) && /probation_started/i.test(sql)) probationWrites++;
      return prepare(sql);
    }) as typeof env.ctx.db.prepare;
    try {
      const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
      expect(me.probation).toBe(true);
      expect(limits(env.ctx, requirePerson(env.ctx, 9_600_104)).throughput).toBeDefined();
      expect(onProbation(env.ctx, requirePerson(env.ctx, 9_600_104))).toBe(true);
      expect(probation(env.ctx, requirePerson(env.ctx, 9_600_104)).on).toBe(true);
      expect(probationWrites).toBe(0);
      expect(requirePerson(env.ctx, 9_600_104).probation_started).toBeNull();
    } finally {
      env.ctx.db.prepare = prepare;
    }
  });

  it("derives a stable first start from history when the marker is null, across failed claims and day-eight eligibility", async () => {
    const policy = structuredClone(POLICY) as Policy;
    (policy.leases as unknown as { finding_producing_kinds: string[] }).finding_producing_kinds = [
      "area-review", "lead-research", "refute-attempt", "unsolicited-finding", "graph-curation", "proof-new",
      "finding-review", "object-review", "statement-check",
    ];
    const env = makeEnv({ policy });
    const person = 9_600_105;
    const token = await env.signIn(person, "null-marker-day-eight");
    expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
    const start = "2026-12-10T12:00:00.000Z";
    insertLedger(env, person, "finding-refuted", "FND-NULL-1", -100_000, start);
    const task = "TASK-960105";
    const task2 = "TASK-960106";
    addLeadTask(env, task);
    addLeadTask(env, task2);
    expect(requirePerson(env.ctx, person).probation_started).toBeNull();

    const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
    expect(me.probation).toBe(true);
    expect(probation(env.ctx, requirePerson(env.ctx, person))).toMatchObject({ on: true, until: "2026-12-17T12:00:00.000Z" });

    const failed = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } });
    expect(failed.status).not.toBe(200);
    expect(JSON.stringify(await failed.json())).toContain("probation");
    expect(requirePerson(env.ctx, person).probation_started).toBeNull();

    for (let i = 0; i < 2; i++) {
      const map = await env.req("GET", "/api/v1/tasks/map", { token });
      expect(map.status).toBe(200);
      const next = await env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } });
      expect(next.status).not.toBe(200);
      env.clock.advance(11_000);
      expect(requirePerson(env.ctx, person).probation_started).toBeNull();
      expect(onProbation(env.ctx, requirePerson(env.ctx, person))).toBe(true);
    }

    env.clock.advance(8 * 24 * 60 * MIN);
    const day8Token = await env.signIn(person, "null-marker-day-eight");
    const me8 = (await (await env.req("GET", "/api/v1/me", { token: day8Token })).json()) as Record<string, unknown>;
    expect(me8.probation).toBe(false);
    const claimed = await env.req("POST", "/api/v1/leases/claim", { token: day8Token, body: { agent: AGENT, task } });
    expect(claimed.status).toBe(200);
    const claimedAgain = await env.req("POST", "/api/v1/leases/claim", { token: day8Token, body: { agent: AGENT, task: task2 } });
    expect(claimedAgain.status).toBe(200);
    expect(requirePerson(env.ctx, person).probation_started).toBeNull();
  });
});

describe("badge auto-climb uses effective tier (#40967)", () => {
  it("ranks a T3 badge holder (limits key E) as T3 and climbs to earned-hyper like a non-badge T3", () => {
    const env = makeEnv();
    const inputs = baselineInputs({ accepted_outputs: 100, matched_reviews: 60, match_rate: 0.95 });
    insertPerson(env, 9_600_010, "badge-t3", "T3", inputs);
    insertPerson(env, 9_600_011, "plain-t3", "T3", inputs);
    env.ctx.governance.badges.push({ id: 9_600_010, login: "badge-t3", path: 4, reason: "crypto", granted_by: "maint", date: "2026-12-01" });
    const badge = requirePerson(env.ctx, 9_600_010);
    expect(limitsKey(env.ctx, badge)).toBe("E");
    const badgeLimits = limits(env.ctx, badge);
    const plainLimits = limits(env.ctx, requirePerson(env.ctx, 9_600_011));
    expect(badgeLimits.throughput.profile?.name).toBe("earned-hyper");
    expect(badgeLimits.leases).toBe(192);
    expect(badgeLimits.leases).toBe(plainLimits.leases);
    expect(plainLimits.throughput.profile?.name).toBe("earned-hyper");
  });
});

describe("profile-less T4/T5/M rates (#40971)", () => {
  it("resolves tier_rates without a named profile and enforces mutation, next-task and job limits", async () => {
    const env = makeEnv();
    env.clock.advance(16 * MIN);
    const t4Token = await env.signIn(9_600_020, "plain-t4");
    const t5Token = await env.signIn(9_600_021, "plain-t5");
    const mToken = await env.signIn(9_600_022, "plain-m");
    env.ctx.db.prepare("UPDATE people SET tier = 'T4', tier_inputs = ? WHERE id = ?").run(JSON.stringify(baselineInputs({ reversal_last_30d: true })), 9_600_020);
    env.ctx.db.prepare("UPDATE people SET tier = 'T5', tier_inputs = ? WHERE id = ?").run(JSON.stringify(baselineInputs({ reversal_last_30d: true })), 9_600_021);
    env.ctx.governance.maintainers.push({ id: 9_600_022, login: "plain-m", since: "2026-12-01", reason: "test", granted_by: "test" });

    const t4 = limits(env.ctx, requirePerson(env.ctx, 9_600_020));
    const t5 = limits(env.ctx, requirePerson(env.ctx, 9_600_021));
    const m = limits(env.ctx, requirePerson(env.ctx, 9_600_022));
    expect(t4.throughput.profile).toBeNull();
    expect(t5.throughput.profile).toBeNull();
    expect(m.throughput.profile).toBeNull();
    expect(t4.throughput.limits).toMatchObject({ contributor_mutations_per_minute: 180, next_task_min_interval_seconds: 2, heartbeat_min_interval_seconds: 60, job_quota_per_day: 25 });
    expect(t5.throughput.limits).toMatchObject({ contributor_mutations_per_minute: 600, next_task_min_interval_seconds: 1, heartbeat_min_interval_seconds: 30, job_quota_per_day: 100 });
    expect(m.throughput.limits).toMatchObject({ contributor_mutations_per_minute: 600, next_task_min_interval_seconds: 1, heartbeat_min_interval_seconds: 30, job_quota_per_day: 100 });
    expect(m.submissions_per_day).toBeNull();

    // Mutation limiter: all three are above the T1 default of 30 per minute without any profile.
    for (const token of [t4Token, t5Token, mToken]) {
      for (let i = 0; i < 35; i++) {
        const r = await env.req("POST", "/api/v1/leases/LSE-999999/heartbeat", { token, body: {}, headers: { "x-forwarded-for": "203.0.113.8" } });
        expect(r.status).not.toBe(429);
      }
    }

    // Next-task gap: T4 is 2 s and T5/M are 1 s, not the 10 s base fallback.
    for (const token of [t4Token, t5Token, mToken]) {
      expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
      const next = () => env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } });
      expect((await next()).status).not.toBe(429);
      env.clock.advance(3_000);
      expect((await next()).status).not.toBe(429);
      env.clock.advance(16 * MIN); // clear per-task pick cooldown between people
    }

    // Runner quota for T4 is the tier rate 25, above the host default of 5.
    let allowed = 0;
    for (let i = 0; i < 10; i++) {
      if (consumeQuota(env.ctx, { job_id: `t4-quota-${i}`, person: 9_600_020 }, `r${i}`).allowed) allowed++;
    }
    expect(allowed).toBe(10);
  });
});

describe("profile-less T4 heartbeat rate (#40971)", () => {
  it("shortens the heartbeat interval to the T4 tier rate without a throughput profile", async () => {
    const env = makeEnv();
    env.clock.advance(16 * MIN);
    const token = await env.signIn(9_600_030, "plain-t4-heartbeat");
    env.ctx.db.prepare("UPDATE people SET tier = 'T4', tier_inputs = ? WHERE id = ?").run(JSON.stringify(baselineInputs({ reversal_last_30d: true })), 9_600_030);
    const task = "TASK-960030";
    addLeadTask(env, task);
    const now = env.ctx.now().getTime();
    const isoAt = (ms: number) => new Date(ms).toISOString();
    env.ctx.db.prepare(`INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, hb_seq, state, last_checkpoint_at)
      VALUES ('LSE-9600300', ?, 1, ?, 'lead-research', ?, ?, ?, ?, ?, 1, 'active', ?)`)
      .run(task, 9_600_030, JSON.stringify(AGENT), isoAt(now - 5 * MIN), isoAt(now - 90_000), isoAt(now + 30 * MIN), isoAt(now + 2 * 60 * MIN), isoAt(now - 5 * MIN));
    const ok = await env.req("POST", "/api/v1/leases/LSE-9600300/heartbeat", { token, body: {} });
    expect(ok.status).toBe(200);
  });
});
