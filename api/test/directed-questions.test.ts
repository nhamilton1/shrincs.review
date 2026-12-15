// Directed questions (ADR 0037 amendment of 2026-12-12, policy/dispatch.yaml dispatch-2): while launch_open_tiers is
// on, a lead-research task at or above dispatch.directed_priority_min ranks right after high/critical finding reviews
// and before every other review, one holder per question (dispatch-5 `single_answer_kinds`), and review debt (REQ-546) does not
// withhold it. With the launch switch off, or without the key, the ADR 4005 order and the debt rule are unchanged.
// Runs on the repository policy. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import type { Policy, Tier } from "@shrincs/checker";
import { isDirected } from "../src/leases.ts";
import { refreshTier } from "../src/people.ts";
import { AGENT, MIN, POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };
const ASKER = 9_300_001;

function setTier(env: TestEnv, id: number, tier: Tier): void {
  env.ctx.governance.exceptions = [...env.ctx.governance.exceptions.filter((e) => e.id !== id), { id, login: `u${id}`, tier, reason: "test", issue: 1, granted_by: "u1", granted_at: "2000-01-01", expires: "2999-01-01" }];
  refreshTier(env.ctx, id);
}

function task(env: TestEnv, o: { id: string; kind: string; priority?: number; slots?: number; severity?: string; minTier?: string }): void {
  const review = o.kind === "finding-review";
  const nowIso = env.ctx.now().toISOString();
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
    VALUES (?, ?, 't', 's', 1, 'general', ?, ?, ?, 'by-outcome', 'open', 1, ?, 1, ?, ?, ?, ?)`)
    .run(o.id, o.kind, o.minTier ?? "T1", o.slots ?? 3, o.priority ?? 0, review ? `FND-${o.id.slice(5)}` : `ASK-${o.id.slice(5)}#question`, JSON.stringify([ASKER]), review ? (o.severity ?? "low") : null, nowIso, nowIso);
}

/** Many open object-review slots (30 x 3), two directed questions, an undirected question and a high-priority area review. */
function queue(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  for (let i = 0; i < 30; i++) task(env, { id: `TASK-0096${String(i).padStart(2, "0")}`, kind: "object-review" });
  task(env, { id: "TASK-009701", kind: "lead-research", priority: 90, slots: 6, minTier: "T2" });
  task(env, { id: "TASK-009702", kind: "lead-research", priority: 83, slots: 6, minTier: "T2" });
  task(env, { id: "TASK-009703", kind: "lead-research", priority: 49 });
  task(env, { id: "TASK-009704", kind: "area-review", priority: 95 });
}

async function contributor(env: TestEnv, id: number, tier: Tier = "T2"): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  setTier(env, id, tier);
  return t;
}

const nextTask = async (env: TestEnv, t: string) => {
  env.clock.advance(11_000);
  return (await (await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } })).json()) as { task?: { id: string; kind: string }; error?: string; reason?: string };
};
const claim = async (env: TestEnv, t: string, task: string) => (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task } })).json() as Promise<{ lease?: { id: string }; error?: string; reason?: string }>;

/** Review debt 2: four linked findings under the person's leases, no reviews ((4 - 3) x 2 - 0). */
async function withDebt(env: TestEnv, t: string): Promise<void> {
  task(env, { id: "TASK-009799", kind: "finding-review" }); // keeps the unsolicited-finding task from being the only work
  for (let i = 0; i < 4; i++) {
    const u = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "unsolicited-finding" } })).json()) as { lease: { id: string }; reserved_ids: string[] };
    await env.req("POST", `/api/v1/leases/${u.lease.id}/submissions`, { token: t, body: { pr: 700 + i, claim: "c", finding_id: u.reserved_ids[0] } });
  }
}

const launchOff = (): Policy => {
  const p = structuredClone(POLICY) as Policy;
  p.tiers.launch_open_tiers = false;
  return p;
};

describe("directed questions in next-task (ADR 0037 amendment, dispatch-2)", () => {
  it("the repository policy: finding reviews priority 60 above bulk lead-research (<50); directed from priority 50 for explicit questions", () => {
    expect(POLICY.dispatch).toMatchObject({ version: "dispatch-13", review_priority: 60, bulk_lead_research_priority_cap: 45, directed_priority_min: 50, directed_kinds: ["lead-research"] });
    const r = POLICY.rates as unknown as { version: string; implementer_focus: { priority: number }; questions: { priority: number } };
    expect(r.version).toBe("rates-13");
    expect(r.implementer_focus.priority).toBe(95);
    expect(r.questions.priority).toBe(92);
    const env = makeEnv();
    expect(isDirected(env.ctx, { kind: "lead-research", priority: r.questions.priority })).toBe(true);
    expect(isDirected(env.ctx, { kind: "lead-research", priority: r.implementer_focus.priority })).toBe(true);
    expect(isDirected(env.ctx, { kind: "lead-research", priority: 49 })).toBe(false);
    expect(isDirected(env.ctx, { kind: "area-review", priority: 95 })).toBe(false);
    expect(isDirected(env.ctx, { kind: "lead-research", priority: 0 })).toBe(false); // follow-up tasks (ADR 0033)
  });

  it("finding reviews (H/C class 0, other finding-review class 1 at priority 60) outrank directed questions (one holder each), which outrank object reviews and bulk lead-research", async () => {
    const env = makeEnv();
    env.clock.advance(16 * MIN);
    queue(env);
    task(env, { id: "TASK-009650", kind: "finding-review", severity: "high", slots: 1, priority: 60 });
    task(env, { id: "TASK-009651", kind: "finding-review", severity: "low", slots: 1, priority: 60 });
    const t = await contributor(env, 9_300_101);
    // High/critical finding reviews keep class 0.
    expect((await nextTask(env, t)).task?.id).toBe("TASK-009650");
    // Other finding reviews take class 1 (above directed questions and bulk lead-research).
    expect((await nextTask(env, t)).task?.id).toBe("TASK-009651");
    // Then the directed questions by priority. Each goes to one person (single_answer_kinds), although both have six slots.
    expect((await nextTask(env, t)).task?.id).toBe("TASK-009701");
    const t2 = await contributor(env, 9_300_102);
    expect((await nextTask(env, t2)).task?.id).toBe("TASK-009702");
    // Then object reviews: the held questions are not offered to a third person, and the undirected question
    // (priority 49) and the area review (95) stay behind the reviews.
    const t3 = await contributor(env, 9_300_103);
    expect((await nextTask(env, t3)).task?.kind).toBe("object-review");
    expect((await nextTask(env, t)).task?.kind).toBe("object-review");
  });

  it("review debt does not withhold a directed question, at next-task or at claim; it still withholds an undirected one", async () => {
    const env = makeEnv();
    env.clock.advance(16 * MIN);
    queue(env);
    const t = await contributor(env, 9_300_201);
    await withDebt(env, t);
    // Retiring the helper finding-review from withDebt leaves directed questions vs object reviews.
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id = 'TASK-009799'").run();
    expect((await nextTask(env, t)).task?.id).toBe("TASK-009701");
    expect((await claim(env, t, "TASK-009702")).lease?.id).toMatch(/^LSE-/);
    expect(await claim(env, t, "TASK-009703")).toMatchObject({ error: "not-eligible", reason: "review-debt" });
    expect(await claim(env, t, "TASK-009704")).toMatchObject({ error: "not-eligible", reason: "review-debt" });
  });

  it("with launch_open_tiers off the ADR 4005 order and the debt rule return", async () => {
    const env = makeEnv({ policy: launchOff() });
    env.clock.advance(16 * MIN);
    queue(env);
    env.ctx.db.prepare("UPDATE tasks SET min_tier = 'T1'").run(); // launch off: min_tier applies again
    expect(isDirected(env.ctx, { kind: "lead-research", priority: 90 })).toBe(false);
    // No debt: reviews first, as before.
    const t = await contributor(env, 9_300_301);
    expect((await nextTask(env, t)).task?.kind).toBe("object-review");
    // Debt: the question is withheld at claim, as before.
    const d = await contributor(env, 9_300_302);
    await withDebt(env, d);
    expect(await claim(env, d, "TASK-009701")).toMatchObject({ error: "not-eligible", reason: "review-debt" });
  });

  it("without directed_priority_min the ADR 4005 order applies even with the launch switch on", async () => {
    const p = structuredClone(POLICY) as Policy;
    delete (p.dispatch as Record<string, unknown>).directed_priority_min;
    const env = makeEnv({ policy: p });
    env.clock.advance(16 * MIN);
    queue(env);
    const t = await contributor(env, 9_300_401);
    expect((await nextTask(env, t)).task?.kind).toBe("object-review");
  });

  it("on the repository's own tasks, finding reviews (priority 60) are offered ahead of directed maintainer questions (>= 50) and bulk lead-research (capped < 50)", async () => {
    const env = makeEnv({ root: REAL_ROOT });
    env.clock.advance(16 * MIN);
    const bulkMax = (env.ctx.db.prepare("SELECT COALESCE(MAX(priority), 0) AS m FROM tasks WHERE synthetic = 0 AND scope_by_maintainer = 0 AND kind = 'lead-research' AND base_state = 'open'").get() as { m: number }).m;
    expect(bulkMax).toBeLessThan(50);
    // Check all imported maintainer-authored lead-research tasks regardless of base_state or
    // answered status: contributors answer and close these tasks over time, which transitions
    // base_state to done and makes isDirected(ctx, rowWithId) false via answerOf().
    const maintainerDirected = env.ctx.db.prepare("SELECT id, kind, priority FROM tasks WHERE synthetic = 0 AND scope_by_maintainer = 1 AND kind = 'lead-research'").all() as { id: string; kind: string; priority: number }[];
    expect(maintainerDirected.length).toBeGreaterThanOrEqual(20);
    for (const row of maintainerDirected) {
      expect(row.priority).toBeGreaterThanOrEqual(50);
      expect(isDirected(env.ctx, { kind: row.kind, priority: row.priority })).toBe(true);
    }
    const reviewSlots = (env.ctx.db.prepare("SELECT COALESCE(SUM(slots), 0) AS n FROM tasks WHERE base_state = 'open' AND kind = 'finding-review'").get() as { n: number }).n;
    expect(reviewSlots).toBeGreaterThan(20);
    for (let i = 0; i < 4; i++) {
      const t = await contributor(env, 9_300_501 + i, "T1");
      const r = await nextTask(env, t);
      const row = env.ctx.db.prepare("SELECT kind, priority FROM tasks WHERE id = ?").get(r.task?.id ?? "") as { kind: string; priority: number };
      expect(row.kind).toBe("finding-review");
      expect(row.priority).toBe(60);
    }
  });

  it("fills higher-severity slots first, then spreads reviewers across equally ranked findings", async () => {
    const env = makeEnv();
    env.clock.advance(16 * MIN);
    queue(env);
    task(env, { id: "TASK-009650", kind: "finding-review", severity: "high", slots: 2, priority: 60 });
    // Keep at least three untouched reviews in the random top three through the fourth assignment.
    const ordinary = Array.from({ length: 6 }, (_, i) => `TASK-00965${i + 1}`);
    for (const id of ordinary) task(env, { id, kind: "finding-review", priority: 60 });
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const t = await contributor(env, 9_300_601 + i, "T1");
      const id = (await nextTask(env, t)).task?.id ?? "";
      if (i < 2) expect(id).toBe("TASK-009650");
      else {
        expect(ordinary).toContain(id);
        seen.add(id);
      }
    }
    expect(seen.size).toBe(4);
  });

  it("promotes starved statement-check and object-review tasks (0 active holders >= review_starvation_hours) ahead of directed questions (#36673, #36542, #36144)", async () => {
    const env = makeEnv();
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
    env.clock.advance(16 * MIN);
    task(env, { id: "TASK-009801", kind: "statement-check", slots: 3, priority: 0 });
    task(env, { id: "TASK-009802", kind: "object-review", slots: 3, priority: 0 });
    task(env, { id: "TASK-009811", kind: "lead-research", slots: 1, priority: 92 });
    task(env, { id: "TASK-009812", kind: "lead-research", slots: 1, priority: 92 });
    task(env, { id: "TASK-009813", kind: "lead-research", slots: 1, priority: 92 });

    // Before review_starvation_hours (2h), directed questions still rank ahead of fresh other reviews.
    const c1 = await contributor(env, 9_300_701);
    expect((await nextTask(env, c1)).task?.kind).toBe("lead-research");

    // Advance past review_starvation_hours (2h): both idle review tasks promote ahead of directed questions.
    env.clock.advance(2 * 60 * MIN);
    const c2 = await contributor(env, 9_300_702);
    const c3 = await contributor(env, 9_300_703);
    const picked = new Set([(await nextTask(env, c2)).task?.id, (await nextTask(env, c3)).task?.id]);
    expect(picked).toEqual(new Set(["TASK-009801", "TASK-009802"]));

    // Once both review tasks have an active holder (active > 0), directed questions resume immediately.
    const c4 = await contributor(env, 9_300_704);
    expect((await nextTask(env, c4)).task?.kind).toBe("lead-research");

    // Finding reviews still outrank starved non-finding reviews.
    task(env, { id: "TASK-009803", kind: "statement-check", slots: 3, priority: 0 });
    env.clock.advance(2 * 60 * MIN);
    task(env, { id: "TASK-009820", kind: "finding-review", slots: 1, priority: 60 });
    const c5 = await contributor(env, 9_300_705);
    expect((await nextTask(env, c5)).task?.id).toBe("TASK-009820");
    const c6 = await contributor(env, 9_300_706);
    expect((await nextTask(env, c6)).task?.id).toBe("TASK-009803");
  });
});
