// Catalog, detail and claim must use effective probation state for guardrail hold rows, not the raw stored
// probation_started column, on both the strict single-answer path and the fallback path.
import { describe, expect, it } from "vitest";
import type { Policy } from "@shrincs/checker";
import { AGENT, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const OLD_PROBATION = "2026-12-01T00:00:00Z"; // 9 days before the fake clock: the 7-day pause has ended
const CLAUDE = { ...AGENT, model: "claude-opus-5-5" };
const profile = { capability: { tracks: ["general", "cryptography", "engineering"], tools: ["python"] } };

function policyWithHold(): Policy {
  const policy = structuredClone(POLICY) as Policy;
  (policy.leases as unknown as { guardrail: Record<string, unknown> }).guardrail = {
    ...((policy.leases as unknown as { guardrail?: Record<string, unknown> }).guardrail ?? {}),
    hold_after_releases: 1,
  };
  return policy;
}

function addTask(env: TestEnv, id: string): void {
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, imported_at)
    VALUES (?, 'lead-research', 'Question', 's', 1, '["SPC-a"]', 'R0', '[]', 'general', 'T1', '["none"]', 1, 0, 90, 'by-outcome', 'd', 'open', 1, ?, 1, '[]', '2026-01-01T00:00:00Z', 0, '2026-01-01T00:00:00Z')`)
    .run(id, `ASK-${id.slice(5)}#question`);
}

function insertEndedProbation(env: TestEnv, person: number): void {
  env.ctx.db.prepare(
    `INSERT INTO people (id, login, created_at, tier, tier_inputs, updated_at, probation_started)
     VALUES (?, ?, '2020-01-01T00:00:00Z', 'T1', '{}', '2026-12-10T00:00:00Z', ?)`,
  ).run(person, `u${person}`, OLD_PROBATION);
}

function insertGuardrailRelease(env: TestEnv, task: string, holder: number): void {
  const now = "2026-12-10T12:00:00Z";
  env.ctx.db.prepare(`INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
    VALUES ('LSE-9700010', ?, 1, ?, 'lead-research', ?, ?, ?, ?, ?, 'released', 'guardrail', ?, ?)`)
    .run(task, holder, JSON.stringify({ model: "claude-opus-5-5" }), now, now, now, now, now, now);
}

async function expectParity(env: TestEnv, task: string): Promise<void> {
  const token = await env.signIn(9_700_011, "claude-checker");
  expect((await env.req("PUT", "/api/v1/me/profile", { token, body: profile })).status).toBe(200);
  const catalog = (await (await env.req("GET", "/api/v1/tasks")).json()) as { tasks: Array<Record<string, unknown>> };
  expect(catalog.tasks.find((t) => t.id === task)?.withheld).toBe("guardrail-held");
  const detail = (await (await env.req("GET", `/api/v1/tasks/${task}`)).json()) as Record<string, unknown>;
  expect(detail.withheld).toBe("guardrail-held");
  env.clock.advance(11_000);
  const claim = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: CLAUDE, task } });
  expect(claim.status).not.toBe(200);
  expect(JSON.stringify(await claim.json())).toContain("guardrail-held");
}

describe("catalog guardrail holds use effective probation (#40960)", () => {
  it("withholds the task in catalog, detail and claim on the strict single-answer path", async () => {
    const env = makeEnv({ policy: policyWithHold() });
    const task = "TASK-970001";
    addTask(env, task);
    insertEndedProbation(env, 9_700_010);
    insertGuardrailRelease(env, task, 9_700_010);
    await expectParity(env, task);
  });

  it("withholds the task in catalog, detail and claim on the fallback path without single-answer kinds", async () => {
    const policy = policyWithHold();
    delete (policy.dispatch as Record<string, unknown>).single_answer_kinds;
    const env = makeEnv({ policy });
    const task = "TASK-970001";
    addTask(env, task);
    insertEndedProbation(env, 9_700_010);
    insertGuardrailRelease(env, task, 9_700_010);
    await expectParity(env, task);
  });
});
