// Answered questions (ADR 0037 amendment "answered questions leave the directed class", policy/dispatch.yaml
// dispatch-3; issues 1139, 1155, 1178, 1180):
// 1. next-task never offers a task again to a person who released a lease on it with already-reported,
//    premise-doubtful or out-of-scope (a claim by name still works);
// 2. a lead-research task cited by a merged deliverable is answered and no longer directed;
// 3. an answered task is retired once `answered_retire_after` people released it as already-reported after the answer
//    merged, or at once when every other slot was last released as already-reported; reopened if the answer leaves
//    main. Runs on the repository policy unless a test says otherwise. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import type { FindingBundle, GraveyardFrontMatter, Policy, RecordFile, RepoContent } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { makeCtx } from "../src/context.ts";
import { get, openDb } from "../src/db.ts";
import { isDirected } from "../src/leases.ts";
import { reassign } from "../src/ops.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { ANSWERED_RETIRED, ANSWER_REVERTED, answerOf, answeredOrPendingTaskIds, hasPendingAnswer, importRepo, liveState, taskRow, type TaskRow } from "../src/tasks.ts";
import { AGENT, FIXTURE, MIN, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };
const ASKER = 9_400_001;

/** A synthetic lead-research question (like `POST /api/v1/questions`) or finding review, open now. */
function task(env: TestEnv, o: { id: string; kind?: string; priority?: number; slots?: number }): void {
  const kind = o.kind ?? "lead-research";
  const review = kind === "finding-review";
  const nowIso = env.ctx.now().toISOString();
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
    VALUES (?, ?, 't', 's', 1, 'general', 'T1', ?, ?, 'by-outcome', 'open', 1, ?, 1, ?, ?, ?, ?)`)
    .run(o.id, kind, o.slots ?? 6, o.priority ?? (review ? 0 : 90), review ? `FND-${o.id.slice(5)}` : `ASK-${o.id.slice(5)}#question`, JSON.stringify([ASKER]), review ? "low" : null, nowIso, nowIso);
}

/** Only the tasks a test creates are open (the fixture's own tasks are retired). */
function emptyQueue(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  freshLeases(env);
}
/** Lease IDs past those the fixture's records cite (its findings name LSE-000001 and up). */
function freshLeases(env: TestEnv): void {
  env.ctx.db.prepare("INSERT INTO counters (prefix, next) VALUES ('LSE', 9000) ON CONFLICT(prefix) DO UPDATE SET next = 9000").run();
}

async function contributor(env: TestEnv, id: number): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

const j = async (r: Response) => (await r.json()) as any;
const nextTask = async (env: TestEnv, t: string) => {
  env.clock.advance(11_000);
  return j(await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } }));
};
const claim = async (env: TestEnv, t: string, task: string): Promise<string> => {
  const r = await j(await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task } }));
  expect(r.lease?.id, JSON.stringify(r)).toMatch(/^LSE-/);
  return r.lease.id as string;
};
const release = async (env: TestEnv, t: string, lease: string, reason: string) => {
  env.clock.advance(MIN);
  const r = await env.req("POST", `/api/v1/leases/${lease}/release`, { token: t, body: { reason } });
  expect(r.status).toBe(200);
  return j(r);
};
/** The gate records the pull request, the holder links it as the closing one, GitHub merges it. */
async function mergeAnswer(env: TestEnv, t: string, author: number, lease: string, pr: number): Promise<void> {
  expect((await env.internal("/internal/events", { type: "pr.opened", pr, author, lease })).status).toBe(200);
  expect((await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token: t, body: { pr, claim: "answer", evidence: "e", closing: true } })).status).toBe(200);
  env.clock.advance(MIN);
  expect((await env.internal("/internal/events", { type: "pr.merged", pr })).status).toBe(200);
}

const grv = (n: number, subject: string, lease?: string): RecordFile<GraveyardFrontMatter> => ({
  path: `graveyard/GRV-${String(n).padStart(6, "0")}.md`, body: "",
  data: {
    id: `GRV-${String(n).padStart(6, "0")}`, type: "graveyard", title: "Null result", summary: "s", authors: [ASKER + 99], agent: AGENT, created: "2026-12-12",
    updated: "2026-12-12", license: "MIT", kind: "null-result", subject, reason_code: "other", what_was_tried: "w", where_it_broke: "w", ...(lease ? { lease } : {}),
  } as unknown as GraveyardFrontMatter,
});
/** Import `main` with these graveyard records added to the fixture. */
function onMain(env: TestEnv, base: RepoContent, records: RecordFile<GraveyardFrontMatter>[]): void {
  importRepo(env.ctx, `import-${env.clock.now().toISOString()}`, "system:import", { ...base, graveyard: [...base.graveyard, ...records] });
  // The import reopens the fixture's own tasks; keep the queue to what the test made.
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE synthetic = 0").run();
}
const row = (env: TestEnv, id: string) => taskRow(env.ctx, id) as TaskRow;
const leaseState = (env: TestEnv, id: string) => get<{ state: string }>(env.ctx.db, "SELECT state FROM leases WHERE id = ?", id)?.state;
const stateAudit = (env: TestEnv, id: string) => allAudit(env.ctx.db).filter((e) => e.op === "task.state" && e.object === id);
const policyWith = (dispatch: Record<string, unknown>): Policy => {
  const p = structuredClone(POLICY) as Policy;
  Object.assign(p.dispatch, dispatch);
  return p;
};
/**
 * The strict issue rule off (dispatch-5 `single_answer_kinds`, api/test/no-duplicate-work.test.ts). With it on, an
 * answered question is never issued again, so nobody can release it as already-reported after the answer merged. The
 * tests of the release-count retirement rules below describe the API with the key absent, and leases from before it.
 */
const SEVERAL_HOLDERS = { single_answer_kinds: [] };

describe("the repository policy (dispatch-5)", () => {
  it("retires answered questions on merge and does not re-offer after already-reported, premise-doubtful or out-of-scope", () => {
    expect(POLICY.dispatch).toMatchObject({ version: "dispatch-13", answered_retire_after: 0, no_reoffer_release_reasons: ["already-reported", "premise-doubtful", "out-of-scope"] });
  });
});

describe("1. next-task does not offer a task again to whoever released it as done, doubtful or out of scope", () => {
  it("already-reported: the next lease is another task, not the one just released (issues 1139, 1155); others still get it", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009801", priority: 90 });
    task(env, { id: "TASK-009802", priority: 80 });
    const a = await contributor(env, 9_400_101);
    const first = await nextTask(env, a);
    expect(first.task.id).toBe("TASK-009801");
    await release(env, a, first.lease.id, "already-reported");
    // Before the fix the same task came straight back (same load, higher priority).
    const second = await nextTask(env, a);
    expect(second.task.id).toBe("TASK-009802");
    await release(env, a, second.lease.id, "premise-doubtful");
    const none = await nextTask(env, a);
    expect(none).toMatchObject({ error: "no-work" });
    expect(none.reason).toContain("released-before");
    // A claim by name still works.
    expect(await claim(env, a, "TASK-009801")).toMatch(/^LSE-/);
    // Someone else is still offered both tasks.
    const b = await contributor(env, 9_400_102);
    expect((await nextTask(env, b)).task.id).toBe("TASK-009802");
  });

  it("out-of-scope also excludes; time-exhausted does not", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009811", priority: 90 });
    const a = await contributor(env, 9_400_111);
    const l1 = (await nextTask(env, a)).lease.id;
    await release(env, a, l1, "time-exhausted");
    const l2 = await nextTask(env, a);
    expect(l2.task.id).toBe("TASK-009811");
    await release(env, a, l2.lease.id, "out-of-scope");
    expect(await nextTask(env, a)).toMatchObject({ error: "no-work" });
  });

  it("the list of reasons is policy: an empty list re-offers as before", async () => {
    const env = makeEnv({ policy: policyWith({ no_reoffer_release_reasons: [] }) });
    emptyQueue(env);
    task(env, { id: "TASK-009821", priority: 90 });
    const a = await contributor(env, 9_400_121);
    const l1 = (await nextTask(env, a)).lease.id;
    await release(env, a, l1, "already-reported");
    expect((await nextTask(env, a)).task.id).toBe("TASK-009821");
  });
});

describe("2. a question answered by a merged deliverable is not directed", () => {
  it("a graveyard record whose subject is the task: the unanswered question and then the reviews come first", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 2 }) });
    const base = env.ctx.repo as RepoContent;
    emptyQueue(env);
    task(env, { id: "TASK-009831", priority: 90 });
    task(env, { id: "TASK-009832", priority: 80, slots: 1 });
    for (let i = 0; i < 3; i++) task(env, { id: `TASK-00984${i}`, kind: "object-review", slots: 3 });
    expect(isDirected(env.ctx, row(env, "TASK-009831"))).toBe(true);
    onMain(env, base, [grv(901, "TASK-009831")]);
    expect(answerOf(env.ctx, row(env, "TASK-009831"))).toMatchObject({ records: ["GRV-000901"] });
    expect(answerOf(env.ctx, row(env, "TASK-009832"))).toBeNull();
    expect(isDirected(env.ctx, row(env, "TASK-009831"))).toBe(false);
    expect(isDirected(env.ctx, row(env, "TASK-009832"))).toBe(true);
    // Without its ID the check is the policy one only (kind and priority).
    expect(isDirected(env.ctx, { kind: "lead-research", priority: 90 })).toBe(true);
    // The import recorded the answer once.
    expect(allAudit(env.ctx.db).filter((e) => e.op === "task.answered").map((e) => e.object)).toEqual(["TASK-009831"]);
    onMain(env, base, [grv(901, "TASK-009831")]);
    expect(allAudit(env.ctx.db).filter((e) => e.op === "task.answered")).toHaveLength(1);
    const a = await contributor(env, 9_400_131);
    expect((await nextTask(env, a)).task.id).toBe("TASK-009832"); // the unanswered question, despite priority 80 < 90
    const b = await contributor(env, 9_400_132);
    // Then reviews (the import also opened an object review of the new graveyard record), not the answered question.
    expect(["finding-review", "object-review"]).toContain((await nextTask(env, b)).task.kind);
  });

  it("a record whose lease is one of the task's leases answers it; a withdrawn finding does not", async () => {
    const env = makeEnv();
    const base = env.ctx.repo as RepoContent;
    emptyQueue(env);
    task(env, { id: "TASK-009851" });
    const a = await contributor(env, 9_400_151);
    const lease = await claim(env, a, "TASK-009851");
    const byHolder = (authors: number[]): RecordFile<GraveyardFrontMatter> => {
      const g = grv(902, "CON-something", lease);
      return { ...g, data: { ...g.data, authors } as GraveyardFrontMatter };
    };
    env.ctx.repo = { ...base, graveyard: [byHolder([9_400_151])] };
    expect(answerOf(env.ctx, row(env, "TASK-009851"))).toMatchObject({ records: ["GRV-000902"], leases: [lease] });
    expect(answeredOrPendingTaskIds(env.ctx).answered.has("TASK-009851")).toBe(true);
    // `lease:` is front matter anyone can write: a record by someone else that names this lease (and no task)
    // does not answer the task, so it cannot retire another contributor's open question.
    env.ctx.repo = { ...base, graveyard: [byHolder([ASKER + 99])] };
    expect(answerOf(env.ctx, row(env, "TASK-009851"))).toBeNull();
    expect(answeredOrPendingTaskIds(env.ctx).answered.has("TASK-009851")).toBe(false);
    // A record written under another task that only names this one as its `subject` (a cross-check) answers its own
    // task, not this one: the gate cannot tie that `subject` to the branch.
    const crossCheck = (task?: string): RecordFile<GraveyardFrontMatter> => {
      const g = grv(904, "TASK-009851");
      return { ...g, data: { ...g.data, ...(task ? { task } : {}) } as GraveyardFrontMatter };
    };
    env.ctx.repo = { ...base, graveyard: [crossCheck("TASK-909001")] };
    expect(answerOf(env.ctx, row(env, "TASK-009851"))).toBeNull();
    expect(answeredOrPendingTaskIds(env.ctx).answered.has("TASK-009851")).toBe(false);
    env.ctx.repo = { ...base, graveyard: [crossCheck()] };
    expect(answerOf(env.ctx, row(env, "TASK-009851"))?.records).toEqual(["GRV-000904"]);
    const finding = (withdrawn: boolean): FindingBundle => ({
      dir: "findings/FND-000903", reviews: [], decisions: [], evidence: [],
      finding: { path: "findings/FND-000903/finding.md", body: "", data: { id: "FND-000903", task: "TASK-009851", lease } as never },
      ...(withdrawn ? { withdrawal: { path: "findings/FND-000903/withdrawal.md", body: "", data: {} as never } } : {}),
    });
    env.ctx.repo = { ...base, findings: [finding(false)] };
    expect(answerOf(env.ctx, row(env, "TASK-009851"))?.records).toEqual(["FND-000903"]);
    env.ctx.repo = { ...base, findings: [finding(true)] };
    expect(answerOf(env.ctx, row(env, "TASK-009851"))).toBeNull();
  });

  it("a lease of the task whose closing pull request merged answers it before the import runs; an open PR leaves directed until closed", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 2 }) });
    emptyQueue(env);
    task(env, { id: "TASK-009861", priority: 90, slots: 3 });
    task(env, { id: "TASK-009862", priority: 70, slots: 3 });
    const a = await contributor(env, 9_400_161);
    const b = await contributor(env, 9_400_162);
    const lease = await claim(env, a, "TASK-009861");
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 961, author: 9_400_161, lease })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token: a, body: { pr: 961, claim: "c", evidence: "e" } })).status).toBe(200);
    expect(answerOf(env.ctx, row(env, "TASK-009861"))).toBeNull(); // open, not merged
    expect(hasPendingAnswer(env.ctx, row(env, "TASK-009861"))).toBe(true);
    expect(isDirected(env.ctx, row(env, "TASK-009861"))).toBe(false); // in-flight PR leaves Class 1
    // Untouched lower-priority question beats the higher-priority one with an open PR.
    expect((await nextTask(env, b)).task.id).toBe("TASK-009862");
    // If the open PR closes without merging, the question returns to Class 1 (and untouched still beats fulfilled on tie).
    expect((await env.internal("/internal/events", { type: "pr.closed", pr: 961 })).status).toBe(200);
    expect(hasPendingAnswer(env.ctx, row(env, "TASK-009861"))).toBe(false);
    expect(isDirected(env.ctx, row(env, "TASK-009861"))).toBe(true);
    // Re-open & merge answers it.
    expect((await env.internal("/internal/events", { type: "pr.merged", pr: 961 })).status).toBe(200);
    expect(answerOf(env.ctx, row(env, "TASK-009861"))).toMatchObject({ records: [], leases: [lease], merged_at: expect.any(String) });
    expect(isDirected(env.ctx, row(env, "TASK-009861"))).toBe(false);
  });

  it("untouched lead-research tasks beat partially-fulfilled ones even at lower priority", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 2 }) });
    emptyQueue(env);
    task(env, { id: "TASK-009865", priority: 85, slots: 3 });
    task(env, { id: "TASK-009866", priority: 70, slots: 3 });
    const a = await contributor(env, 9_400_165);
    const b = await contributor(env, 9_400_166);
    const la = await claim(env, a, "TASK-009865");
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 965, author: 9_400_165, lease: la })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${la}/submissions`, { token: a, body: { pr: 965, claim: "c", evidence: "e" } })).status).toBe(200);
    expect((await env.internal("/internal/events", { type: "pr.closed", pr: 965 })).status).toBe(200);
    // TASK-009865 now has active=0, fulfilled=1 (load 1/3); TASK-009866 has active=0, fulfilled=0 (load 0/3).
    expect((await nextTask(env, b)).task.id).toBe("TASK-009866");
  });

  it("other kinds ask no question", () => {
    const env = makeEnv();
    env.ctx.repo = { ...(env.ctx.repo as RepoContent), graveyard: [grv(904, "TASK-000001")] };
    expect(answerOf(env.ctx, row(env, "TASK-000001"))).toBeNull(); // the fixture's area review
  });
});

describe("3. retiring an answered question", () => {
  it("answered_retire_after: 0 (repo policy) retires immediately on pr.merged while leaving active leases untouched", async () => {
    // Two leases on one question, as issued before the strict issue rule; then the repository policy.
    const env = makeEnv({ policy: policyWith(SEVERAL_HOLDERS) });
    emptyQueue(env);
    task(env, { id: "TASK-009870", slots: 3 });
    const [a, b, c] = [await contributor(env, 9_400_170), await contributor(env, 9_400_270), await contributor(env, 9_400_370)];
    const la = await claim(env, a, "TASK-009870");
    const lb = await claim(env, b, "TASK-009870"); // stays active
    env.ctx.policy = POLICY;
    await mergeAnswer(env, a, 9_400_170, la, 970);
    expect(liveState(env.ctx, row(env, "TASK-009870"))).toBe("done");
    expect(stateAudit(env, "TASK-009870")[0]?.data).toMatchObject({ rule: "answered-merged", retire_after: 0 });
    expect(leaseState(env, lb)).toBe("active");
    expect(await nextTask(env, c)).toMatchObject({ error: "no-work" });
  });

  it("two different people release it as already-reported after the answer merged: retired; an active lease is untouched", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 2, ...SEVERAL_HOLDERS }) });
    emptyQueue(env);
    task(env, { id: "TASK-009871" }); // six slots
    const [a, b, c, d, e] = [await contributor(env, 9_400_171), await contributor(env, 9_400_172), await contributor(env, 9_400_173), await contributor(env, 9_400_174), await contributor(env, 9_400_175)];
    // Released as already-reported before any answer merged: not counted.
    const early = await claim(env, e, "TASK-009871");
    expect((await release(env, e, early, "already-reported")).task_retired).toBeUndefined();
    const la = await claim(env, a, "TASK-009871");
    await mergeAnswer(env, a, 9_400_171, la, 971);
    const lb = await claim(env, b, "TASK-009871");
    expect((await release(env, b, lb, "already-reported")).task_retired).toBeUndefined();
    // The same person twice is one person.
    const lb2 = await claim(env, b, "TASK-009871");
    expect((await release(env, b, lb2, "already-reported")).task_retired).toBeUndefined();
    expect(row(env, "TASK-009871").base_state).toBe("open");
    const lc = await claim(env, c, "TASK-009871"); // stays active
    const ld = await claim(env, d, "TASK-009871");
    expect((await release(env, d, ld, "already-reported")).task_retired).toBe(true);
    expect(liveState(env.ctx, row(env, "TASK-009871"))).toBe("done");
    const [audit] = stateAudit(env, "TASK-009871");
    expect(audit).toMatchObject({ actor: "system:dispatcher", prior_state: "open", new_state: "done", reason: ANSWERED_RETIRED });
    expect(audit?.data).toMatchObject({ rule: "already-reported-after-answer", already_reported_by: 2, retire_after: 2, leases: [la] });
    // Not offered and not claimable any more.
    const f = await contributor(env, 9_400_176);
    expect(await nextTask(env, f)).toMatchObject({ error: "no-work" });
    expect(await j(await env.req("POST", "/api/v1/leases/claim", { token: f, body: { agent: AGENT, task: "TASK-009871" } }))).toMatchObject({ error: "task-not-open" });
    // The active lease keeps working: heartbeat says continue, its pull request links and fulfils it.
    expect(leaseState(env, lc)).toBe("active");
    env.clock.advance(5 * MIN);
    expect(await j(await env.req("POST", `/api/v1/leases/${lc}/heartbeat`, { token: c, body: {} }))).toMatchObject({ state: "active", signal: "continue" });
    expect((await env.req("POST", `/api/v1/leases/${lc}/submissions`, { token: c, body: { pr: 972, claim: "c", evidence: "e" } })).status).toBe(200);
    expect(leaseState(env, lc)).toBe("fulfilled");
    // An admin reassign of a released slot does not reopen it.
    reassign(env.ctx, "u1", lb, { reason: "requeue test" }, "rq");
    expect(row(env, "TASK-009871").base_state).toBe("done");
  });

  it("a two-slot question: when the slot that did not answer was last released as already-reported, it is retired at once", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 2, ...SEVERAL_HOLDERS }) });
    emptyQueue(env);
    task(env, { id: "TASK-009881", slots: 2 });
    const [a, b] = [await contributor(env, 9_400_181), await contributor(env, 9_400_182)];
    const la = await claim(env, a, "TASK-009881");
    await mergeAnswer(env, a, 9_400_181, la, 981);
    const lb = await claim(env, b, "TASK-009881");
    expect((await release(env, b, lb, "already-reported")).task_retired).toBe(true);
    expect(stateAudit(env, "TASK-009881")[0]?.data).toMatchObject({ rule: "other-slots-already-reported", already_reported_by: 1 });
  });

  it("with already_reported_retire_after off, an unanswered question is never retired by already-reported releases", async () => {
    const env = makeEnv({ policy: policyWith({ already_reported_retire_after: 0 }) });
    emptyQueue(env);
    task(env, { id: "TASK-009891", slots: 2 });
    for (const id of [9_400_191, 9_400_192, 9_400_193]) {
      const t = await contributor(env, id);
      await release(env, t, await claim(env, t, "TASK-009891"), "already-reported");
    }
    expect(row(env, "TASK-009891").base_state).toBe("open");
    expect(stateAudit(env, "TASK-009891")).toEqual([]);
  });

  it("answered_retire_after is policy", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 3, ...SEVERAL_HOLDERS }) });
    emptyQueue(env);
    task(env, { id: "TASK-009901" });
    const a = await contributor(env, 9_400_201);
    await mergeAnswer(env, a, 9_400_201, await claim(env, a, "TASK-009901"), 991);
    const out: unknown[] = [];
    for (const id of [9_400_202, 9_400_203, 9_400_204]) {
      const t = await contributor(env, id);
      out.push((await release(env, t, await claim(env, t, "TASK-009901"), "already-reported")).task_retired);
    }
    expect(out).toEqual([undefined, undefined, true]);
  });

  it("the import retires from history; it reopens the task when the answer leaves main; a rebuild restores both", async () => {
    // Releases recorded while the rule could not fire (as before this release), then an import with the rule on.
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 99, ...SEVERAL_HOLDERS }) });
    const base = env.ctx.repo as RepoContent;
    freshLeases(env);
    const asker = await env.signIn(ASKER, "asker");
    const q = await j(await env.req("POST", "/api/v1/questions", { token: asker, body: { title: "Reused state on restore", question: "What does a node do with a reused state after a restore?" } }));
    const id = q.task as string;
    expect(row(env, id)).toMatchObject({ kind: "lead-research", slots: 2, base_state: "open" });
    onMain(env, base, [grv(905, id)]); // answered by a record only: the answer time is this import
    for (const p of [9_400_211, 9_400_212]) {
      const t = await contributor(env, p);
      await release(env, t, await claim(env, t, id), "already-reported");
    }
    const active = await claim(env, await contributor(env, 9_400_213), id);
    expect(row(env, id).base_state).toBe("open");
    env.ctx.policy = policyWith({ answered_retire_after: 2, ...SEVERAL_HOLDERS });
    onMain(env, base, [grv(905, id)]);
    expect(row(env, id).base_state).toBe("done");
    expect(stateAudit(env, id).map((e) => [e.actor, e.reason, (e.data as any)?.rule])).toEqual([["system:import", ANSWERED_RETIRED, "already-reported-after-answer"]]);
    expect(leaseState(env, active)).toBe("active");
    // A rebuild from the audit log restores the retired state (the import it runs first sees no leases).
    const rebuilt = () => {
      const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: FIXTURE, config: env.ctx.config, secrets: env.ctx.secrets, policy: env.ctx.policy, random: () => 0 });
      rebuildFromAudit(fresh, allAudit(env.ctx.db));
      return (taskRow(fresh, id) as TaskRow).base_state;
    };
    expect(rebuilt()).toBe("done");
    // The answer is reverted: the next import reopens the task, with an audit entry.
    onMain(env, base, []);
    expect(row(env, id).base_state).toBe("open");
    expect(stateAudit(env, id).map((e) => [e.prior_state, e.new_state, e.reason])).toEqual([["open", "done", ANSWERED_RETIRED], ["done", "open", ANSWER_REVERTED]]);
    expect(allAudit(env.ctx.db).filter((e) => e.object === id && e.op.startsWith("task.") && e.op.endsWith("answered")).map((e) => e.op)).toEqual(["task.answered", "task.unanswered"]);
    expect(rebuilt()).toBe("open");
    // A task closed for another reason is never reopened by this rule.
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'done' WHERE id = ?").run(id);
    onMain(env, base, []);
    expect(row(env, id).base_state).toBe("done");
  });
});

describe("3b. a question with no linked answer that enough people released as already-reported (dispatch-9, issue 5301)", () => {
  it("the repository policy retires it after two different people", () => {
    expect(POLICY.dispatch).toMatchObject({ version: "dispatch-13", already_reported_retire_after: 2 });
  });

  it("is retired by the second person's release, not by one person releasing twice; next-task and a claim no longer issue it", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009895" });
    const [a, b, c] = [await contributor(env, 9_400_231), await contributor(env, 9_400_232), await contributor(env, 9_400_233)];

    const la = await nextTask(env, a);
    expect(la.task.id).toBe("TASK-009895");
    expect((await release(env, a, la.lease.id, "already-reported")).task_retired).toBeUndefined();
    expect((await release(env, a, await claim(env, a, "TASK-009895"), "already-reported")).task_retired).toBeUndefined();
    expect(row(env, "TASK-009895").base_state).toBe("open");

    const lb = await nextTask(env, b);
    expect(lb.task.id).toBe("TASK-009895");
    expect((await release(env, b, lb.lease.id, "already-reported")).task_retired).toBe(true);
    expect(row(env, "TASK-009895").base_state).toBe("done");
    const audit = stateAudit(env, "TASK-009895");
    expect(audit.map((e) => [e.actor, e.prior_state, e.new_state, e.reason])).toEqual([["system:dispatcher", "open", "done", ANSWERED_RETIRED]]);
    expect(audit[0]?.data).toMatchObject({ rule: "already-reported-unlinked", already_reported_by: 2, retire_after: 2, released_leases: [la.lease.id, expect.stringMatching(/^LSE-/), lb.lease.id] });

    expect(await nextTask(env, c)).toMatchObject({ error: "no-work" });
    const refused = await env.req("POST", "/api/v1/leases/claim", { token: c, body: { agent: AGENT, task: "TASK-009895" } });
    expect(refused.status).not.toBe(200);
    // An admin reassign of a released slot does not reopen it, and neither does an import.
    reassign(env.ctx, "u1", lb.lease.id, { reason: "requeue test" }, "rq-5301");
    onMain(env, env.ctx.repo as RepoContent, []);
    expect(row(env, "TASK-009895").base_state).toBe("done");
    expect(stateAudit(env, "TASK-009895")).toHaveLength(1);
  });

  it("the number of people is policy; other release reasons, other kinds and sourcing tasks are not counted", async () => {
    const env = makeEnv({ policy: policyWith({ already_reported_retire_after: 3 }) });
    emptyQueue(env);
    task(env, { id: "TASK-009896" });
    task(env, { id: "TASK-009898" });
    task(env, { id: "TASK-009899", kind: "area-review" });
    task(env, { id: "TASK-009900" });
    env.ctx.db.prepare("UPDATE tasks SET subject = 'ASK-009900#sourcing' WHERE id = 'TASK-009900'").run();
    const ids = [9_400_241, 9_400_242, 9_400_243];
    const out: unknown[] = [];
    for (const id of ids) {
      const t = await contributor(env, id);
      out.push((await release(env, t, await claim(env, t, "TASK-009896"), "already-reported")).task_retired);
      await release(env, t, await claim(env, t, "TASK-009898"), "premise-doubtful");
      // Leases as they would stand after an already-reported release of a task of another kind and of a sourcing task.
      const at = env.clock.now().toISOString();
      for (const [other, kind] of [["TASK-009899", "area-review"], ["TASK-009900", "lead-research"]] as const) {
        env.ctx.db.prepare(`INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
          VALUES (?, ?, 1, ?, ?, '{}', ?, ?, ?, ?, 'released', 'already-reported', ?, ?)`).run(`LSE-${other.slice(5)}-${id}`, other, id, kind, at, at, at, at, at, at);
      }
    }
    expect(out).toEqual([undefined, undefined, true]);
    onMain(env, env.ctx.repo as RepoContent, []);
    expect(["TASK-009896", "TASK-009898", "TASK-009899"].map((id) => row(env, id).base_state)).toEqual(["done", "open", "open"]);
    // A sourcing task is left to its own rule (replenish.close_after_declined): this one never closes it.
    expect(allAudit(env.ctx.db).filter((e) => (e.data as any)?.rule === "already-reported-unlinked").map((e) => e.object)).toEqual(["TASK-009896"]);
  });

  it("is not retired while an answer to it waits in an open pull request; the import retires it once that closes unmerged", async () => {
    const env = makeEnv({ policy: policyWith({ already_reported_retire_after: 2, ...SEVERAL_HOLDERS }) });
    emptyQueue(env);
    task(env, { id: "TASK-009902" });
    const [a, b, c] = [await contributor(env, 9_400_251), await contributor(env, 9_400_252), await contributor(env, 9_400_253)];
    await release(env, a, await claim(env, a, "TASK-009902"), "already-reported");
    const lc = await claim(env, c, "TASK-009902");
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 995, author: 9_400_253, lease: lc })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${lc}/submissions`, { token: c, body: { pr: 995, claim: "answer", evidence: "e", closing: true } })).status).toBe(200);
    expect((await release(env, b, await claim(env, b, "TASK-009902"), "already-reported")).task_retired).toBeUndefined();
    onMain(env, env.ctx.repo as RepoContent, []);
    expect(row(env, "TASK-009902").base_state).toBe("open");

    expect((await env.internal("/internal/events", { type: "pr.closed", pr: 995 })).status).toBe(200);
    onMain(env, env.ctx.repo as RepoContent, []);
    expect(row(env, "TASK-009902").base_state).toBe("done");
    expect(stateAudit(env, "TASK-009902").map((e) => [e.actor, e.reason, (e.data as any)?.rule])).toEqual([["system:import", ANSWERED_RETIRED, "already-reported-unlinked"]]);
  });

  it("the import retires from the release history of before the rule, and a rebuild from the audit log restores it", async () => {
    const env = makeEnv({ policy: policyWith({ already_reported_retire_after: 0 }) });
    const base = env.ctx.repo as RepoContent;
    freshLeases(env);
    const asker = await env.signIn(ASKER, "asker");
    const ask = async (title: string, question: string) => (await j(await env.req("POST", "/api/v1/questions", { token: asker, body: { title, question } }))).task as string;
    const two = await ask("Reused state on restore", "What does a node do with a reused state after a restore?");
    const one = await ask("Counter file on a full disk", "What does the signer do when the counter file cannot be written because the disk is full?");
    for (const p of [9_400_261, 9_400_262]) {
      const t = await contributor(env, p);
      await release(env, t, await claim(env, t, two), "already-reported");
      if (p === 9_400_261) await release(env, t, await claim(env, t, one), "already-reported");
    }
    expect(row(env, two).base_state).toBe("open");
    env.ctx.policy = policyWith({ already_reported_retire_after: 2 });
    onMain(env, base, []);
    expect(row(env, two).base_state).toBe("done");
    expect(row(env, one).base_state).toBe("open");
    expect(stateAudit(env, two).map((e) => [e.actor, e.reason, (e.data as any)?.rule, (e.data as any)?.already_reported_by])).toEqual([["system:import", ANSWERED_RETIRED, "already-reported-unlinked", 2]]);
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: FIXTURE, config: env.ctx.config, secrets: env.ctx.secrets, policy: env.ctx.policy, random: () => 0 });
    rebuildFromAudit(fresh, allAudit(env.ctx.db));
    expect((taskRow(fresh, two) as TaskRow).base_state).toBe("done");
    expect((taskRow(fresh, one) as TaskRow).base_state).toBe("open");
  });
});

describe("an import does not read settled answers again", () => {
  it("answered and retired questions cost no per-task queries on the next import, and still reopen when the answer leaves main", async () => {
    const env = makeEnv();
    emptyQueue(env);
    const base = env.ctx.repo as RepoContent;
    const ids = Array.from({ length: 25 }, (_, i) => `TASK-9806${String(i).padStart(2, "0")}`);
    for (const id of ids) task(env, { id });
    const answers = ids.map((id, i) => grv(980_600 + i, id));
    onMain(env, base, answers);
    for (const id of ids) expect(row(env, id).base_state).toBe("done");
    const audits = () => allAudit(env.ctx.db).filter((e) => ids.includes(e.object)).length;
    const settled = audits();
    // The same content again: nothing to write, and no statement that reads one task's answer or history.
    const statements: string[] = [];
    const prepare = env.ctx.db.prepare.bind(env.ctx.db);
    env.ctx.db.prepare = ((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as typeof env.ctx.db.prepare;
    try {
      onMain(env, base, answers);
    } finally {
      env.ctx.db.prepare = prepare;
    }
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter((q) => /FROM audit WHERE object = \?/.test(q))).toEqual([]);
    expect(statements.filter((q) => /FROM leases WHERE task = \?/.test(q))).toEqual([]);
    expect(audits()).toBe(settled);
    for (const id of ids) expect(row(env, id).base_state).toBe("done");
    // One answer leaves main: that task alone is looked at again and reopened.
    onMain(env, base, answers.slice(1));
    expect(row(env, ids[0]!).base_state).toBe("open");
    expect(stateAudit(env, ids[0]!).at(-1)).toMatchObject({ new_state: "open", reason: ANSWER_REVERTED });
    for (const id of ids.slice(1)) expect(row(env, id).base_state).toBe("done");
  });
});

describe("4. record IDs: the API reserves each once and tells the gate whose they are (issue 1166)", () => {
  it("two people reserving GRV IDs never get the same one, also past an unreserved ID merged on main", async () => {
    const env = makeEnv();
    const base = env.ctx.repo as RepoContent;
    emptyQueue(env);
    task(env, { id: "TASK-009911" });
    task(env, { id: "TASK-009912" }); // a question has one holder at a time (dispatch-5)
    const [a, b] = [await contributor(env, 9_400_221), await contributor(env, 9_400_222)];
    const la = await claim(env, a, "TASK-009911");
    const lb = await claim(env, b, "TASK-009912");
    const reserve = async (t: string, body: Record<string, unknown>) => j(await env.req("POST", "/api/v1/ids/reserve", { token: t, body }));
    const ra = await reserve(a, { prefix: "GRV", lease: la, count: 2 });
    const rb = await reserve(b, { prefix: "GRV", lease: lb });
    expect(new Set([...ra.ids, ...rb.ids]).size).toBe(3);
    // Someone merges a record under a number nobody reserved, ahead of the counter: the import moves the counter past it.
    onMain(env, base, [grv(950, "TASK-009911")]);
    const after = await reserve(b, { prefix: "GRV" });
    expect(after.ids).toEqual(["GRV-000951"]);
    // The gate's view: the lease's reservations, and every ID its holder reserved (under any lease or none).
    const v = await j(await env.internal(`/internal/leases/verify?lease=${lb}&holder=9400222`, undefined, { method: "GET" }));
    expect(v.reserved_ids).toEqual(expect.arrayContaining(rb.ids)); // with the FND the lease was issued with
    expect(v.holder_reserved_ids).toEqual([...v.reserved_ids, "GRV-000951"].sort());
    expect(v.holder_reserved_ids).not.toContain(ra.ids[0]);
  });
});
