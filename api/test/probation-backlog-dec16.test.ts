import { describe, expect, it } from "vitest";
import { onProbation, probation, requirePerson } from "../src/people.ts";
import { markMatched } from "../src/tasks.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

const PROFILE = { capability: { tracks: ["general", "cryptography", "engineering"], tools: ["python"] } };

function clearFixtureTasks(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
}

function insertLedger(env: TestEnv, person: number, event: string, subject: string, centipoints: number, at: string): void {
  env.ctx.db.prepare(
    `INSERT INTO ledger (person, event, subject, centipoints, policy_version, at) VALUES (?, ?, ?, ?, 'test', ?)`,
  ).run(person, event, subject, centipoints, at);
}

function insertReview(env: TestEnv, reviewer: number, author: number, subject: string, at: string, matched: number | null = 1): void {
  env.ctx.db.prepare(
    `INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (?, ?, ?, ?, ?, 0, 'repo')`,
  ).run(reviewer, author, subject, at, matched);
}

function insertTask(env: TestEnv, id: string, kind: string, track = "general", synthetic = 0, subject: string | null = null, authors: number[] = []): void {
  env.ctx.db.prepare(
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, imported_at)
     VALUES (?, ?, ?, 's', 1, '["SPC-a"]', 'R0', '[]', ?, 'T1', '["none"]', 1, 0, 66, 'by-outcome', 'd', 'open', ?, ?, 1, ?, '2026-01-01T00:00:00.000Z', 0, '2026-01-01T00:00:00.000Z')`,
  ).run(id, kind, `${kind} task`, track, synthetic, subject, JSON.stringify(authors));
}

async function negativeT1(env: TestEnv, id: number, login: string, at = "2026-12-10T10:00:00.000Z"): Promise<string> {
  const token = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
  insertLedger(env, id, "finding-refuted", `FND-NEG-${id}`, -1500, at);
  return token;
}

describe("probation backlog dec16", () => {
  it("allows non-finding kinds while probation pauses finding-producing kinds, with actual T1 negative inputs", async () => {
    const env = makeEnv();
    clearFixtureTasks(env);
    const token = await negativeT1(env, 9_870_001, "neg-t1");
    const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
    expect(requirePerson(env.ctx, 9_870_001).tier).toBe("T1");
    expect(me.effective_tier).toBe("T1");
    expect(me.probation).toBe(true);
    expect(onProbation(env.ctx, requirePerson(env.ctx, 9_870_001))).toBe(true);

    insertTask(env, "TASK-987000", "lead-research");
    insertTask(env, "TASK-987001", "explainer-module");
    insertTask(env, "TASK-987002", "object-review", "general", 1, "DIG-test-0012");

    const leadClaim = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-987000" } });
    expect(leadClaim.status).not.toBe(200);
    expect(JSON.stringify(await leadClaim.json())).toContain("probation");

    const explainerClaim = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-987001" } });
    expect(explainerClaim.status).toBe(200);

    env.clock.advance(11_000);
    const next = await env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } });
    expect(next.status).toBe(200);
    const packet = (await next.json()) as { task: { id: string; kind: string } };
    expect(packet.task.id).toBe("TASK-987002");
    expect(packet.task.kind).toBe("object-review");
  });

  it("does not lift an afternoon pause from same-day date-only morning matches without chronological evidence", async () => {
    const env = makeEnv();
    clearFixtureTasks(env);
    env.clock.advance(3 * 60 * 60_000);
    const token = await negativeT1(env, 9_870_002, "neg-early", "2026-12-10T14:00:00.000Z");
    for (let i = 1; i <= 4; i++) insertReview(env, 9_870_002, 9_870_100 + i, `FND-98720${i}`, "2026-12-10");
    expect(onProbation(env.ctx, requirePerson(env.ctx, 9_870_002))).toBe(true);
    expect(probation(env.ctx, requirePerson(env.ctx, 9_870_002))).toMatchObject({ on: true, until: "2026-12-17T14:00:00.000Z" });
    const me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, unknown>;
    expect(me.probation).toBe(true);
  });

  it("credits genuine same-day review submissions at their recorded submission time", async () => {
    const env = makeEnv();
    clearFixtureTasks(env);
    env.clock.advance(2 * 60 * 60_000); // 14:00
    const reviewer = 9_870_007;
    const token = await negativeT1(env, reviewer, "neg-same-day", "2026-12-10T14:00:00.000Z");
    for (let i = 1; i <= 4; i++) {
      const subject = `FND-98770${i}`;
      const taskId = `TASK-98710${i}`;
      const leaseId = `LSE-98710${i}`;
      insertTask(env, taskId, "finding-review", "general", 1, subject, [9_870_100 + i]);
      env.clock.advance(60_000);
      const now = env.clock.now();
      const issued = now.toISOString();
      const deadline = new Date(now.getTime() + 4 * 60 * 60_000).toISOString();
      env.ctx.db.prepare(
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
         VALUES (?, ?, 1, ?, 'finding-review', '{}', ?, ?, ?, ?, 'active', ?)`,
      ).run(leaseId, taskId, reviewer, issued, issued, deadline, deadline, issued);
      const pr = 98_700 + i;
      expect((await env.internal("/internal/events", { type: "pr.opened", pr, author: reviewer, lease: leaseId })).status).toBe(200);
      const submitted = await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, {
        token,
        body: { pr, claim: `same-day review ${i}`, evidence: "evidence" },
      });
      expect(submitted.status).toBe(200);
      markMatched(env.ctx, subject, "support", [{ reviewer, verdict: "valid" }]);
    }
    const rows = env.ctx.db.prepare(
      "SELECT subject, at, matched, source FROM review_history WHERE reviewer = ? ORDER BY subject",
    ).all(reviewer) as Array<{ subject: string; at: string; matched: number; source: string }>;
    expect(rows).toEqual([
      { subject: "FND-987701", at: "2026-12-10T14:01:00.000Z", matched: 1, source: "lease" },
      { subject: "FND-987702", at: "2026-12-10T14:02:00.000Z", matched: 1, source: "lease" },
      { subject: "FND-987703", at: "2026-12-10T14:03:00.000Z", matched: 1, source: "lease" },
      { subject: "FND-987704", at: "2026-12-10T14:04:00.000Z", matched: 1, source: "lease" },
    ]);
    expect(probation(env.ctx, requirePerson(env.ctx, reviewer))).toMatchObject({ on: false, until: null });
  });

  it.each(["expired", "released"] as const)(
    "ignores a previous-day date-only match with a later %s lease on its subject",
    async (leaseState) => {
      const env = makeEnv();
      clearFixtureTasks(env);
      env.clock.advance(3 * 60 * 60_000);
      const reviewer = 9_870_008;
      await negativeT1(env, reviewer, `neg-old-${leaseState}`, "2026-12-10T14:00:00.000Z");
      const oldSubject = "FND-98780";
      insertReview(env, reviewer, 9_870_100, oldSubject, "2026-12-09");
      for (let i = 1; i <= 3; i++) {
        insertReview(env, reviewer, 9_870_100 + i, `FND-9878${i}`, `2026-12-10T14:0${i}:00.000Z`);
      }
      insertTask(env, "TASK-987190", "finding-review", "general", 1, oldSubject, [9_870_100]);
      env.ctx.db.prepare(
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
         VALUES ('LSE-987190', 'TASK-987190', 1, ?, 'finding-review', '{}', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        reviewer,
        "2026-12-10T14:20:00.000Z", "2026-12-10T14:20:00.000Z", "2026-12-10T14:30:00.000Z", "2026-12-10T14:40:00.000Z",
        leaseState, leaseState === "released" ? "cannot-assess" : null, "2026-12-10T14:30:00.000Z", "2026-12-10T14:20:00.000Z",
      );
      env.ctx.db.prepare(`INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (?, ?, 'REV', ?, ?)`)
        .run("REV-987190", "LSE-987190", reviewer, "2026-12-10T14:20:00.000Z");
      expect(onProbation(env.ctx, requirePerson(env.ctx, reviewer))).toBe(true);
      expect(probation(env.ctx, requirePerson(env.ctx, reviewer))).toMatchObject({ on: true, until: "2026-12-17T14:00:00.000Z" });
    },
  );

  it("lifts a pause early from timestamped matched reviews after its start and from later date-only days", async () => {
    const env = makeEnv();
    clearFixtureTasks(env);
    env.clock.advance(3 * 60 * 60_000);
    await negativeT1(env, 9_870_004, "neg-timed", "2026-12-10T14:00:00.000Z");
    for (let i = 1; i <= 4; i++) {
      insertReview(env, 9_870_004, 9_870_100 + i, `FND-98730${i}`, `2026-12-10T14:0${i}:00.000Z`);
    }
    expect(probation(env.ctx, requirePerson(env.ctx, 9_870_004))).toMatchObject({ on: false, until: null });

    const later = makeEnv();
    clearFixtureTasks(later);
    later.clock.advance(3 * 60 * 60_000);
    await negativeT1(later, 9_870_005, "neg-next-day", "2026-12-10T14:00:00.000Z");
    later.clock.advance(21 * 60 * 60_000);
    for (let i = 1; i <= 4; i++) insertReview(later, 9_870_005, 9_870_100 + i, `FND-98740${i}`, "2026-12-11");
    expect(probation(later.ctx, requirePerson(later.ctx, 9_870_005))).toMatchObject({ on: false, until: null });
  });

  it("does not let one set of date-only matches clear a second pause after a later refutation", async () => {
    const env = makeEnv();
    clearFixtureTasks(env);
    await negativeT1(env, 9_870_006, "neg-two-pause", "2026-12-09T10:00:00.000Z");
    for (let i = 1; i <= 4; i++) {
      insertReview(env, 9_870_006, 9_870_100 + i, `FND-98750${i}`, `2026-12-09T11:0${i}:00.000Z`);
    }
    insertLedger(env, 9_870_006, "finding-refuted", "FND-NEG-SECOND", -1500, "2026-12-10T10:00:00.000Z");
    for (let i = 1; i <= 4; i++) insertReview(env, 9_870_006, 9_870_200 + i, `FND-98760${i}`, "2026-12-10");
    expect(probation(env.ctx, requirePerson(env.ctx, 9_870_006))).toMatchObject({ on: true, until: "2026-12-17T10:00:00.000Z" });
  });

  it("counts object-review-matched ledger events from the start day toward early lift", async () => {
    const env = makeEnv();
    clearFixtureTasks(env);
    await negativeT1(env, 9_870_003, "neg-object");
    for (let i = 1; i <= 4; i++) {
      const subject = `DIG-core-protocol-00${10 + i}`;
      insertReview(env, 9_870_003, 9_870_100 + i, subject, "2026-12-10");
      insertLedger(env, 9_870_003, "object-review-matched", subject, 75, "2026-12-10T11:00:00.000Z");
    }
    expect(onProbation(env.ctx, requirePerson(env.ctx, 9_870_003))).toBe(false);
    expect(probation(env.ctx, requirePerson(env.ctx, 9_870_003)).on).toBe(false);
  });
});
