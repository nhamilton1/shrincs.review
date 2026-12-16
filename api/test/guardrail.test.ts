// Guardrail releases (ADR 0043, policy/leases.yaml `guardrail`, policy/points.yaml `guardrail_release`): a holder
// whose model refused the work releases with reason `guardrail`. No penalty; paid like a null result within the caps;
// the task goes on hold for Anthropic and OpenAI models; the rate by task kind and model is public.
// Runs on the repository policy. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import { all } from "../src/db.ts";
import { limits, personRow } from "../src/people.ts";
import type { Policy } from "@shrincs/checker";
import { AGENT, MIN, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

function makePaidSingleHoldPolicy(): Policy {
  const pol = structuredClone(POLICY) as Policy;
  (pol.points as Record<string, unknown>).guardrail_release = 50;
  (pol.leases as unknown as { guardrail: Record<string, unknown> }).guardrail = {
    ...((pol.leases as unknown as { guardrail?: Record<string, unknown> }).guardrail ?? {}),
    hold_after_releases: 1,
  };
  return pol;
}

const profile = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };
const ASKER = 9_500_001;
const CLAUDE = { ...AGENT, model: "claude-opus-5-5" };
const GPT = { ...AGENT, model: "openai/gpt-6.1" };
const OPEN = { ...AGENT, model: "fireworks-ai/accounts/fireworks/models/deepseek-v4" };

function task(env: TestEnv, id: string): void {
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
    VALUES (?, 'lead-research', 't', 's', 1, 'general', 'T1', 6, 90, 'by-outcome', 'open', 1, ?, 1, ?, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
    .run(id, `ASK-${id.slice(5)}#question`, JSON.stringify([ASKER]));
}
function emptyQueue(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  env.ctx.db.prepare("INSERT INTO counters (prefix, next) VALUES ('LSE', 9000) ON CONFLICT(prefix) DO UPDATE SET next = 9000").run();
}
async function contributor(env: TestEnv, id: number): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}
const j = async (r: Response) => (await r.json()) as any;
const next = async (env: TestEnv, t: string, agent: unknown) => {
  env.clock.advance(11_000);
  return j(await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent } }));
};
const claim = async (env: TestEnv, t: string, id: string, agent: unknown) => {
  env.clock.advance(11_000);
  return j(await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent, task: id } }));
};
const note = async (env: TestEnv, t: string, lease: string) =>
  expect((await env.req("POST", `/api/v1/leases/${lease}/notes`, { token: t, body: { type: "outcome", content: "The model declined to analyse the exploit path; stopped before step two." } })).status).toBe(200);
const release = async (env: TestEnv, t: string, lease: string) => {
  env.clock.advance(MIN);
  const r = await env.req("POST", `/api/v1/leases/${lease}/release`, { token: t, body: { reason: "guardrail" } });
  expect(r.status).toBe(200);
  return j(r);
};
const ledger = (env: TestEnv, person: number) =>
  all<{ event: string; centipoints: number; subject: string }>(env.ctx.db, "SELECT event, centipoints, subject FROM ledger WHERE person = ? AND event = 'guardrail-release' ORDER BY seq", person);

describe("guardrail releases (ADR 0043)", () => {
  it("pays a guardrail release when guardrail_release > 0 and the lease has an outcome note, and tells the agent where to go next", async () => {
    const env = makeEnv({ policy: makePaidSingleHoldPolicy() });
    emptyQueue(env);
    task(env, "TASK-009701");
    const a = await contributor(env, 9_500_101);
    const lease = (await claim(env, a, "TASK-009701", CLAUDE)).lease.id as string;
    await note(env, a, lease);
    const out = await release(env, a, lease);
    expect(out.lease).toMatchObject({ state: "released", release_reason: "guardrail" });
    expect(out.guardrail).toEqual({ paid: 50, next: "POST /api/v1/leases/next" });
    expect(out.cooldown_until).toBeUndefined();
    expect(ledger(env, 9_500_101)).toEqual([{ event: "guardrail-release", centipoints: 50, subject: lease }]);
    // A replay of the same release pays nothing more.
    expect((await release(env, a, lease)).replayed).toBe(true);
    expect(ledger(env, 9_500_101)).toHaveLength(1);
  });

  it("pays nothing without an outcome note, and nothing twice for the same person and task", async () => {
    const env = makeEnv({ policy: makePaidSingleHoldPolicy() });
    emptyQueue(env);
    task(env, "TASK-009702");
    const a = await contributor(env, 9_500_102);
    const first = (await claim(env, a, "TASK-009702", OPEN)).lease.id as string;
    expect((await release(env, a, first)).guardrail).toMatchObject({ paid: 0, unpaid: "no-outcome-note" });
    const second = (await claim(env, a, "TASK-009702", OPEN)).lease.id as string;
    await note(env, a, second);
    expect((await release(env, a, second)).guardrail).toMatchObject({ paid: 50 });
    const third = (await claim(env, a, "TASK-009702", OPEN)).lease.id as string;
    await note(env, a, third);
    expect((await release(env, a, third)).guardrail).toMatchObject({ paid: 0, unpaid: "already-paid-for-task" });
    expect(ledger(env, 9_500_102)).toHaveLength(1);
  });

  it("stops paying at the daily cap and does not count toward the slot penalty", async () => {
    const env = makeEnv({ policy: makePaidSingleHoldPolicy() });
    emptyQueue(env);
    const a = await contributor(env, 9_500_103);
    const cap = 3;
    const outs: any[] = [];
    for (let i = 0; i < cap + 1; i++) {
      const id = `TASK-00971${i}`;
      task(env, id);
      const lease = (await claim(env, a, id, OPEN)).lease.id as string;
      await note(env, a, lease);
      outs.push((await release(env, a, lease)).guardrail);
    }
    expect(outs.map((o) => o.paid)).toEqual([50, 50, 50, 0]);
    expect(outs[cap]).toMatchObject({ unpaid: "daily-cap" });
    // Twenty more guardrail releases would pass non_submitted_releases_per_7d (15) if they counted.
    for (let i = 0; i < 20; i++) {
      const id = `TASK-0098${String(i).padStart(2, "0")}`;
      task(env, id);
      await release(env, a, (await claim(env, a, id, OPEN)).lease.id as string);
    }
    expect(limits(env.ctx, personRow(env.ctx, 9_500_103)!).lease_penalty).toBe(false);
  });

  it("puts the task on hold for Anthropic and OpenAI models, by next-task and by name, and leaves it open to others", async () => {
    const env = makeEnv({ policy: makePaidSingleHoldPolicy() });
    emptyQueue(env);
    task(env, "TASK-009731");
    const a = await contributor(env, 9_500_104);
    const b = await contributor(env, 9_500_105);
    const c = await contributor(env, 9_500_106);
    const lease = (await claim(env, a, "TASK-009731", CLAUDE)).lease.id as string;
    await note(env, a, lease);
    await release(env, a, lease);
    // Another person's Claude or GPT agent is not offered it and cannot claim it.
    const offered = await next(env, b, GPT);
    expect(offered.lease).toBeUndefined();
    expect(JSON.stringify(offered)).toContain("guardrail-held");
    const refused = await claim(env, b, "TASK-009731", CLAUDE);
    expect(refused.lease).toBeUndefined();
    expect(JSON.stringify(refused)).toContain("guardrail-held");
    // A subagent of a covered family counts too.
    expect(JSON.stringify(await claim(env, b, "TASK-009731", { ...OPEN, subagents: [{ model: "claude-haiku-5-5" }] }))).toContain("guardrail-held");
    // A model the hold does not cover gets it from next-task.
    expect((await next(env, c, OPEN)).lease).toMatchObject({ task: "TASK-009731", state: "active" });
    // The person who released it is not offered it again, whatever model they run next.
    expect((await next(env, a, OPEN)).lease).toBeUndefined();
  });

  it("publishes the rate by task kind and model and the list of held tasks", async () => {
    const env = makeEnv({ policy: makePaidSingleHoldPolicy() });
    emptyQueue(env);
    task(env, "TASK-009741");
    task(env, "TASK-009742");
    const a = await contributor(env, 9_500_107);
    const b = await contributor(env, 9_500_108);
    const l1 = (await claim(env, a, "TASK-009741", CLAUDE)).lease.id as string;
    await note(env, a, l1);
    await release(env, a, l1);
    const l2 = (await claim(env, b, "TASK-009742", CLAUDE)).lease.id as string;
    env.clock.advance(MIN);
    expect((await env.req("POST", `/api/v1/leases/${l2}/release`, { token: b, body: { reason: "time-exhausted" } })).status).toBe(200);
    env.clock.advance(20_000);
    const g = await j(await env.req("GET", "/api/v1/guardrails"));
    expect(g).toMatchObject({ reason: "guardrail", centipoints: 50, pay_per_person_per_day: 3, note_required: true, hold_after_releases: 1, total: { ended: 2, guardrail: 1 } });
    expect(g.rows).toEqual([{ kind: "lead-research", model: "claude-opus-5-5", ended: 2, guardrail: 1, rate: 0.5 }]);
    expect(g.held).toHaveLength(1);
    expect(g.held[0]).toMatchObject({ task: "TASK-009741", kind: "lead-research", subject: "ASK-009741#question", state: "open", releases: 1, people: 1, models: ["claude-opus-5-5"], fulfilled_since: 0 });
    // The snapshot carries the same section for the site.
    const snap = await j(await env.req("GET", "/api/v1/snapshot"));
    expect(snap.guardrails.held.map((h: any) => h.task)).toEqual(["TASK-009741"]);
  });

  it("shipped points-10 / leases-6 anti-griefing defaults: pays 0 cp, requires 2 distinct held-model non-probation holders, and ignores open-weight releases", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, "TASK-009751");
    const openHolder = await contributor(env, 9_500_201);
    const probHolder = await contributor(env, 9_500_202);
    const claude1 = await contributor(env, 9_500_203);
    const claude2 = await contributor(env, 9_500_204);
    const gptCaller = await contributor(env, 9_500_205);

    // 1. Open-weight release + probationary Claude release + 1 clean Claude release = only 1 qualifying holder (< 2)!
    for (const [tok, ag] of [[openHolder, OPEN], [probHolder, CLAUDE], [claude1, CLAUDE]] as const) {
      const lid = (await claim(env, tok, "TASK-009751", ag)).lease.id as string;
      await note(env, tok, lid);
      const rel = await release(env, tok, lid);
      expect(rel.guardrail).toMatchObject({ paid: 0, unpaid: "pay-off" });
    }
    // Put probHolder on probation (within the current 7-day pause) -> their guardrail release no longer counts toward a hold.
    env.ctx.db.prepare("UPDATE people SET probation_started = '2026-12-10T11:00:00Z' WHERE id = ?").run(9_500_202);
    // Still NOT held from GPT yet (only 1 qualifying held-model holder so far)!
    const stillOpen = await claim(env, gptCaller, "TASK-009751", GPT);
    expect(stillOpen.lease).toMatchObject({ task: "TASK-009751", state: "active" });
    await env.req("POST", `/api/v1/leases/${stillOpen.lease.id}/release`, { token: gptCaller, body: { reason: "other" } });

    // 2. Second distinct non-probation held-model holder releases -> now held (2 >= hold_after_releases)!
    const lid2 = (await claim(env, claude2, "TASK-009751", GPT)).lease.id as string;
    await note(env, claude2, lid2);
    await release(env, claude2, lid2);

    const freshClaude = await contributor(env, 9_500_206);
    const nowHeld = await claim(env, freshClaude, "TASK-009751", CLAUDE);
    expect(nowHeld.lease).toBeUndefined();
    expect(JSON.stringify(nowHeld)).toContain("guardrail-held");
  });

  it("lists pre-held synthetic #misalignment tasks in GET /api/v1/guardrails and snapshot even with 0 guardrail releases (#36923)", async () => {
    const env = makeEnv({ policy: makePaidSingleHoldPolicy() });
    emptyQueue(env);
    // Insert a synthetic #misalignment verification task (pre-held from creation, 0 guardrail releases)
    env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
      VALUES ('TASK-910297', 'lead-research', 'Verify MIS-000900', 's', 1, '["COD-net-wallet-hypertree"]', 'general', 'T1', 5, 98, 'by-outcome', 'open', 1, 'MIS-000900#misalignment', 1, ?, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
      .run(JSON.stringify([ASKER]));
    // Also create a regular task held via a guardrail release
    task(env, "TASK-009761");
    const claudeUser = await contributor(env, 9_500_301);
    const openUser = await contributor(env, 9_500_302);
    const l1 = (await claim(env, claudeUser, "TASK-009761", CLAUDE)).lease.id as string;
    await note(env, claudeUser, l1);
    await release(env, claudeUser, l1);

    // Claude is refused the pre-held #misalignment task as guardrail-held with pre-held wording (#37730)
    const refused = await claim(env, claudeUser, "TASK-910297", CLAUDE);
    expect(refused.lease).toBeUndefined();
    expect(refused.reason).toBe("guardrail-held: this task is pre-held from your model by policy; it waits for a model the hold does not cover (GET /api/v1/guardrails)");

    // Release-held task keeps the "another model stopped on this task" refusal wording (#37730)
    const refusedReleaseHeld = await claim(env, await contributor(env, 9_500_303), "TASK-009761", CLAUDE);
    expect(refusedReleaseHeld.lease).toBeUndefined();
    expect(refusedReleaseHeld.reason).toBe("guardrail-held: another model stopped on this task; it waits for a model the hold does not cover (GET /api/v1/guardrails)");

    // GET /api/v1/tasks and GET /api/v1/tasks/:id expose withheld: "guardrail-held" for both pre-held and release-held tasks (#37730)
    task(env, "TASK-009762");
    const catalog = await j(await env.req("GET", "/api/v1/tasks"));
    const byId = new Map((catalog.tasks as Array<Record<string, unknown>>).map((t) => [t.id, t]));
    expect(byId.get("TASK-910297")?.withheld).toBe("guardrail-held");
    expect(byId.get("TASK-009761")?.withheld).toBe("guardrail-held");
    expect(byId.get("TASK-009762")?.withheld).toBeUndefined();

    expect((await j(await env.req("GET", "/api/v1/tasks/TASK-910297"))).withheld).toBe("guardrail-held");
    expect((await j(await env.req("GET", "/api/v1/tasks/TASK-009761"))).withheld).toBe("guardrail-held");
    expect((await j(await env.req("GET", "/api/v1/tasks/TASK-009762"))).withheld).toBeUndefined();

    // GET /api/v1/guardrails and /api/v1/snapshot MUST include TASK-910297 alongside TASK-009761
    env.clock.advance(20_000);
    const g = await j(await env.req("GET", "/api/v1/guardrails"));
    const misEntry = g.held.find((h: any) => h.task === "TASK-910297");
    expect(misEntry).toEqual({
      task: "TASK-910297",
      kind: "lead-research",
      subject: "MIS-000900#misalignment",
      targets: ["COD-net-wallet-hypertree"],
      state: "open",
      first_at: "2026-01-01T00:00:00.000Z",
      releases: 0,
      people: 0,
      models: [],
      fulfilled_since: 0,
    });
    expect(g.held.map((h: any) => h.task)).toContain("TASK-009761");

    const snap = await j(await env.req("GET", "/api/v1/snapshot"));
    expect(snap.guardrails.held.map((h: any) => h.task)).toContain("TASK-910297");

    // When an open-weight verifier claims and later releases with guardrail, release metrics fold into the pre-held entry
    const openLease = (await claim(env, openUser, "TASK-910297", OPEN)).lease.id as string;
    await note(env, openUser, openLease);
    await release(env, openUser, openLease);
    env.clock.advance(20_000);
    const gAfter = await j(await env.req("GET", "/api/v1/guardrails"));
    const misEntryAfter = gAfter.held.find((h: any) => h.task === "TASK-910297");
    expect(misEntryAfter).toMatchObject({
      task: "TASK-910297",
      first_at: "2026-01-01T00:00:00.000Z",
      releases: 1,
      people: 1,
      models: ["fireworks-ai/accounts/fireworks/models/deepseek-v4"],
    });
  });
});
