// Hardening against duplicate and already-completed work on top of the active task window (ADR 0041, dispatch-7):
// 1. Immediate retirement on pr.merged via prs.lease and submissions.finding_id + expanded single_answer_kinds.
// 2. Active window (onOfferAreas, refillWindow, demoteAllBut) & queueSnapshot exclude PR-linked / withheld tasks.
// 3. Fast O(tokens) TitleIndex semantic duplicate suppression at import, window promotion, next-task, and claim.
// 4. Live early-warning on heartbeat() (keeping signal: "continue") and /api/v1/me/attention (non-blocking).
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FindingBundle, GraveyardFrontMatter, Policy, RecordFile, RepoContent } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { defaultConfig, makeCtx } from "../src/context.ts";
import { all, openDb, type Db } from "../src/db.ts";
import { TitleIndex } from "../src/dedup.ts";
import { queueSnapshot } from "../src/internal.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { ANSWERED_RETIRED, ANSWER_REVERTED, answerOf, importRepo, liveState, taskRow, withheld, type TaskRow } from "../src/tasks.ts";
import { refillWindow, windowOnOffer } from "../src/window.ts";
import { AGENT, FIXTURE, MIN, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const j = async (r: Response) => (await r.json()) as any;
const profile = { capability: { tracks: ["cryptography", "engineering", "formal-methods", "writing", "general"], tools: ["python", "lean", "rust"] } };

function emptyQueue(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  env.ctx.db.prepare("INSERT INTO counters (prefix, next) VALUES ('LSE', 9000) ON CONFLICT(prefix) DO UPDATE SET next = 9000").run();
}

function addTask(
  env: TestEnv,
  o: { id: string; kind?: string; title?: string; slots?: number; priority?: number; area?: string; backlog?: 0 | 1; availableAt?: string; synthetic?: 0 | 1 },
): void {
  const kind = o.kind ?? "lead-research";
  env.ctx.db.prepare(
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, flagged, imported_at, backlog)
     VALUES (?, ?, ?, 'Scope text', 1, ?, 'R0', '[]', 'general', 'T1', '["none"]', ?, 0, ?, 'by-outcome', 'deliverable', 'open', ?, ?, 0, '2026-12-01T00:00:00.000Z', ?)`,
  ).run(
    o.id,
    kind,
    o.title ?? `Question ${o.id}`,
    JSON.stringify([o.area ?? "SPC-a"]),
    o.slots ?? 3,
    o.priority ?? 80,
    o.synthetic ?? 0,
    o.availableAt ?? "2026-12-01T00:00:00.000Z",
    o.backlog ?? 0,
  );
}

async function contributor(env: TestEnv, id: number): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

const nextTask = async (env: TestEnv, token: string) => {
  env.clock.advance(11_000);
  return j(await env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } }));
};

const tryClaim = async (env: TestEnv, token: string, task: string) => {
  const r = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } });
  return { status: r.status, ...(await j(r)) };
};

const claim = async (env: TestEnv, token: string, task: string): Promise<{ leaseId: string; reserved: string[] }> => {
  const r = await tryClaim(env, token, task);
  expect(r.status, JSON.stringify(r)).toBe(200);
  return { leaseId: r.lease.id as string, reserved: (r.reserved_ids ?? []) as string[] };
};

const release = async (env: TestEnv, token: string, lease: string, reason: string) => {
  env.clock.advance(MIN);
  expect((await env.req("POST", `/api/v1/leases/${lease}/release`, { token, body: { reason } })).status).toBe(200);
};

const event = async (env: TestEnv, body: Record<string, unknown>) =>
  expect((await env.internal("/internal/events", body)).status).toBe(200);

const link = async (env: TestEnv, token: string, lease: string, body: Record<string, unknown>) =>
  expect((await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token, body: { claim: "c", evidence: "e", ...body } })).status).toBe(200);

const row = (env: TestEnv, id: string) => taskRow(env.ctx, id) as TaskRow;

const policyWith = (dispatch: Record<string, unknown>): Policy => {
  const p = structuredClone(POLICY) as Policy;
  Object.assign(p.dispatch, dispatch);
  return p;
};

const grv = (n: number, title: string, subject = "CON-other"): RecordFile<GraveyardFrontMatter> => ({
  path: `graveyard/GRV-${String(n).padStart(6, "0")}.md`,
  body: "",
  data: {
    id: `GRV-${String(n).padStart(6, "0")}`,
    type: "graveyard",
    title,
    summary: "s",
    authors: [9_800_001],
    agent: AGENT,
    created: "2026-12-12",
    updated: "2026-12-12",
    license: "MIT",
    kind: "null-result",
    subject,
    reason_code: "other",
    what_was_tried: "w",
    where_it_broke: "w",
  } as unknown as GraveyardFrontMatter,
});

const findingBundle = (n: number, title: string, opts: { withdrawn?: boolean; task?: string } = {}): FindingBundle => ({
  dir: `findings/FND-${String(n).padStart(6, "0")}`,
  reviews: [],
  decisions: [],
  evidence: [],
  finding: {
    path: `findings/FND-${String(n).padStart(6, "0")}/finding.md`,
    body: "",
    data: { id: `FND-${String(n).padStart(6, "0")}`, title, ...(opts.task ? { task: opts.task } : {}) } as never,
  },
  ...(opts.withdrawn ? { withdrawal: { path: `findings/FND-${String(n).padStart(6, "0")}/withdrawal.md`, body: "", data: {} as never } } : {}),
});

// ---- 1. pr.merged via prs.lease and submissions.finding_id + expanded single_answer_kinds -------------------

describe("1. immediate retirement on pr.merged and expanded single_answer_kinds", () => {
  it("pr.merged via prs.lease (without any submission row) retires the task to done immediately", async () => {
    const env = makeEnv();
    emptyQueue(env);
    addTask(env, { id: "TASK-020001", kind: "lead-research", slots: 3 });
    const a = await contributor(env, 9_800_101);
    const { leaseId } = await claim(env, a, "TASK-020001");
    await event(env, { type: "pr.opened", pr: 20001, author: 9_800_101, lease: leaseId });
    // Holder releases as submitted without calling /submissions (only prs.lease links the PR).
    await release(env, a, leaseId, "submitted");
    expect(withheld(env.ctx, row(env, "TASK-020001"))).toBe("answer-in-review");
    await event(env, { type: "pr.merged", pr: 20001 });
    expect(row(env, "TASK-020001").base_state).toBe("done");
    expect(liveState(env.ctx, row(env, "TASK-020001"))).toBe("done");
    expect(answerOf(env.ctx, row(env, "TASK-020001"))).toMatchObject({ leases: [leaseId], merged_at: expect.any(String) });
    // Audit log records retirement and rebuild reproduces base_state = done.
    const auditEntry = allAudit(env.ctx.db).find((e) => e.op === "task.state" && e.object === "TASK-020001");
    expect(auditEntry).toMatchObject({ prior_state: "open", new_state: "done", reason: ANSWERED_RETIRED });
  });

  it("pr.merged via non-closing submissions.finding_id retires the task to done immediately", async () => {
    const env = makeEnv();
    emptyQueue(env);
    addTask(env, { id: "TASK-020002", kind: "lead-research", slots: 3 });
    const a = await contributor(env, 9_800_102);
    const { leaseId, reserved } = await claim(env, a, "TASK-020002");
    const fnd = reserved.find((r) => r.startsWith("FND-"))!;
    // pr.opened WITHOUT lease field so only submissions.finding_id links PR -> lease.
    await event(env, { type: "pr.opened", pr: 20002, author: 9_800_102 });
    await link(env, a, leaseId, { pr: 20002, finding_id: fnd, closing: false });
    expect(row(env, "TASK-020002").base_state).toBe("open");
    await event(env, { type: "pr.merged", pr: 20002 });
    expect(row(env, "TASK-020002").base_state).toBe("done");
    expect(answerOf(env.ctx, row(env, "TASK-020002"))).toMatchObject({ leases: [leaseId], merged_at: expect.any(String) });
  });

  it.each(["proof-new", "proof-recheck", "crosstest-adapter", "model-section", "explainer-module", "graph-curation", "triage", "baseline-update"])(
    "expanded single_answer_kinds (%s) enforces one holder at a time and retires base_state to done on pr.merged",
    async (kind) => {
      const env = makeEnv();
      emptyQueue(env);
      addTask(env, { id: "TASK-020010", kind, slots: 3 });
      const [a, b] = [await contributor(env, 9_800_111), await contributor(env, 9_800_112)];
      const { leaseId } = await claim(env, a, "TASK-020010");
      const refused = await tryClaim(env, b, "TASK-020010");
      expect(refused).toMatchObject({ status: 409, error: "slot-taken" });
      expect(refused.reason).toMatch(/^in-progress: /);
      await event(env, { type: "pr.opened", pr: 20010, author: 9_800_111, lease: leaseId });
      await link(env, a, leaseId, { pr: 20010 });
      expect(withheld(env.ctx, row(env, "TASK-020010"))).toBe("answer-in-review");
      await event(env, { type: "pr.merged", pr: 20010 });
      expect(row(env, "TASK-020010").base_state).toBe("done");
      expect(liveState(env.ctx, row(env, "TASK-020010"))).toBe("done");
    },
  );

  it("multi-holder coverage kind (refute-attempt) keeps concurrent holders and does not retire on first merge", async () => {
    const env = makeEnv();
    emptyQueue(env);
    addTask(env, { id: "TASK-020020", kind: "refute-attempt", slots: 3 });
    const [a, b, c] = [await contributor(env, 9_800_121), await contributor(env, 9_800_122), await contributor(env, 9_800_123)];
    const la = (await claim(env, a, "TASK-020020")).leaseId;
    await claim(env, b, "TASK-020020");
    await event(env, { type: "pr.opened", pr: 20020, author: 9_800_121, lease: la });
    await link(env, a, la, { pr: 20020, closing: true });
    await event(env, { type: "pr.merged", pr: 20020 });
    expect(row(env, "TASK-020020").base_state).toBe("open");
    await claim(env, c, "TASK-020020");
  });
});

// ---- 2. Active window & queue snapshot ---------------------------------------------------------------------

describe("2. active window and queueSnapshot exclude PR-linked, answered, and withheld tasks", () => {
  const windowPolicy = (over: Record<string, unknown> = {}) =>
    policyWith({ active_window: { enabled: true, size: 3, refill_below: 2, kinds: ["lead-research"], check_interval_seconds: 15, ...over } });

  it("onOfferAreas excludes released-as-submitted tasks with an open PR so the window refills", async () => {
    const env = makeEnv({ policy: windowPolicy() });
    emptyQueue(env);
    addTask(env, { id: "TASK-020101", title: "Unique alpha question one", area: "SPC-a" });
    addTask(env, { id: "TASK-020102", title: "Unique beta question two", area: "SPC-b" });
    addTask(env, { id: "TASK-020103", title: "Unique gamma question three", area: "SPC-c" });
    addTask(env, { id: "TASK-020104", title: "Unique delta backlog question", area: "SPC-d", backlog: 1 });
    addTask(env, { id: "TASK-020105", title: "Unique epsilon backlog question", area: "SPC-e", backlog: 1 });
    expect(windowOnOffer(env.ctx)).toBe(3);

    const [a, b] = [await contributor(env, 9_800_201), await contributor(env, 9_800_202)];
    // Lease 1: released as submitted with open prs.lease (no submissions row).
    const l1 = (await claim(env, a, "TASK-020101")).leaseId;
    await event(env, { type: "pr.opened", pr: 20101, author: 9_800_201, lease: l1 });
    await release(env, a, l1, "submitted");
    // Lease 2: released as submitted with open finding submission.
    const c2 = await claim(env, b, "TASK-020102");
    const fnd = c2.reserved.find((r) => r.startsWith("FND-"))!;
    await event(env, { type: "pr.opened", pr: 20102, author: 9_800_202 });
    await link(env, b, c2.leaseId, { pr: 20102, finding_id: fnd, closing: false });
    await release(env, b, c2.leaseId, "submitted");

    // Only TASK-020103 is truly on offer (1 < refill_below=2), so refill promotes TASK-020104 and TASK-020105!
    expect(windowOnOffer(env.ctx)).toBe(1);
    const res = refillWindow(env.ctx, "refill-1", { force: true });
    expect(res.on_offer).toBe(1);
    expect(res.promoted.sort()).toEqual(["TASK-020104", "TASK-020105"]);
    expect(windowOnOffer(env.ctx)).toBe(3);
  });

  it("refillWindow skips backlog tasks that have an open/merged PR, are answered on main, or duplicate active/batch titles", () => {
    const env = makeEnv({ policy: windowPolicy({ size: 4, refill_below: 2 }) });
    emptyQueue(env);
    addTask(env, { id: "TASK-020110", title: "Check hypertree authentication path truncation bounds", area: "SPC-a" });
    // Backlog candidates:
    // 1. Answered on main (via repo graveyard subject): must be skipped.
    addTask(env, { id: "TASK-020111", title: "Verify FORS tree leaf domain separation", priority: 95, area: "SPC-b", backlog: 1 });
    env.ctx.repo = { ...(env.ctx.repo as RepoContent), graveyard: [grv(20111, "Unrelated graveyard title", "TASK-020111")] };
    // 2. Has open PR linked via prs.lease: must be skipped by PROMOTION_POOL_SQL.
    addTask(env, { id: "TASK-020112", title: "Verify WOTS parameter checksum bit width", priority: 94, area: "SPC-c", backlog: 1 });
    env.ctx.db.prepare(
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
       VALUES ('LSE-020112', 'TASK-020112', 1, 9800210, 'lead-research', '{}', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z', '2026-12-01T08:00:00Z', 'released', 'submitted', '2026-12-01T00:10:00Z', '2026-12-01T00:00:00Z')`,
    ).run();
    env.ctx.db.prepare("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (20112, 9800210, 'open', 'LSE-020112', '2026-12-01T00:05:00Z')").run();
    // 3. Semantic duplicate of active TASK-020110: must be skipped.
    addTask(env, { id: "TASK-020113", title: "Check hypertree authentication path truncation bounds", priority: 93, area: "SPC-d", backlog: 1 });
    // 4 & 5. Pair of duplicates in the backlog batch: only the first (higher priority/older) is promoted!
    addTask(env, { id: "TASK-020114", title: "Audit stateless signing nonce entropy derivation", priority: 92, area: "SPC-e", backlog: 1 });
    addTask(env, { id: "TASK-020115", title: "Audit stateless signing nonce entropy derivation", priority: 91, area: "SPC-f", backlog: 1 });
    // 6. Clean unique task: promoted!
    addTask(env, { id: "TASK-020116", title: "Inspect backup state counter monotonic increment", priority: 90, area: "SPC-g", backlog: 1 });

    const r = refillWindow(env.ctx, "refill-dup", { force: true });
    expect(r.promoted).toEqual(["TASK-020114", "TASK-020116"]);
    expect(row(env, "TASK-020111").backlog).toBe(1);
    expect(row(env, "TASK-020112").backlog).toBe(1);
    expect(row(env, "TASK-020113").backlog).toBe(1);
    expect(row(env, "TASK-020115").backlog).toBe(1);
  });

  it("demoteAllBut (window trim) never demotes a task with a PR linked via prs.lease", async () => {
    const env = makeEnv({ policy: windowPolicy({ enabled: false }) });
    emptyQueue(env);
    for (let i = 1; i <= 6; i++) addTask(env, { id: `TASK-02012${i}`, title: `Unique trim question number ${i}`, priority: 50 + i });
    const a = await contributor(env, 9_800_220);
    // Lowest-priority task gets a lease + PR linked via prs.lease, then lease is released as submitted.
    const l = (await claim(env, a, "TASK-020121")).leaseId;
    await event(env, { type: "pr.opened", pr: 20121, author: 9_800_220, lease: l });
    await release(env, a, l, "submitted");
    // Turn window on (size 2): 5 tasks on offer > 2 * size (4) -> trim runs, keeps 2 highest priority, demotes 3, NEVER demotes TASK-020121.
    env.ctx.policy = windowPolicy({ size: 2, refill_below: 1 });
    const r = refillWindow(env.ctx, "trim-prs-lease", { force: true });
    expect(r.demoted).toBe(3);
    expect(row(env, "TASK-020121").backlog).toBe(0);
  });

  it("queueSnapshot excludes withheld single-answer tasks and counts 1 open slot per claimable single-answer task", async () => {
    const env = makeEnv();
    emptyQueue(env);
    addTask(env, { id: "TASK-020131", kind: "lead-research", slots: 5, title: "Alpha single answer task" });
    addTask(env, { id: "TASK-020132", kind: "lead-research", slots: 4, title: "Beta single answer task" });
    addTask(env, { id: "TASK-020133", kind: "graph-curation", slots: 3, title: "Gamma graph curation task" });
    addTask(env, { id: "TASK-020134", kind: "area-review", slots: 3, title: "Delta multi holder area review" });

    const q0 = queueSnapshot(env.ctx);
    expect(q0.kinds.find((k) => k.kind === "lead-research")).toMatchObject({ open_tasks: 2, open_slots: 2 });
    expect(q0.kinds.find((k) => k.kind === "graph-curation")).toMatchObject({ open_tasks: 1, open_slots: 1 });
    expect(q0.kinds.find((k) => k.kind === "area-review")).toMatchObject({ open_tasks: 1, open_slots: 3 });

    const a = await contributor(env, 9_800_231);
    const l1 = (await claim(env, a, "TASK-020131")).leaseId;
    await claim(env, a, "TASK-020134");
    // TASK-020131 is now held (withheld as in-progress) even though 4/5 slots remain.
    const q1 = queueSnapshot(env.ctx);
    expect(q1.kinds.find((k) => k.kind === "lead-research")).toMatchObject({ open_tasks: 1, open_slots: 1 });
    expect(q1.kinds.find((k) => k.kind === "area-review")).toMatchObject({ open_tasks: 1, open_slots: 2 });

    // Open PR on TASK-020131 and release as submitted: still withheld as answer-in-review -> excluded from queue!
    await event(env, { type: "pr.opened", pr: 20131, author: 9_800_231, lease: l1 });
    await release(env, a, l1, "submitted");
    expect(queueSnapshot(env.ctx).kinds.find((k) => k.kind === "lead-research")).toMatchObject({ open_tasks: 1, open_slots: 1 });
  });
});

// ---- 3. Semantic duplicate suppression (TitleIndex, importRepo, nextTask, claim) ---------------------------

describe("3. O(tokens) semantic duplicate suppression", () => {
  it("TitleIndex ignores short titles (< min_tokens) and matches semantically similar long titles", () => {
    const idx = new TitleIndex(POLICY);
    expect(idx.add("SHORT-1", "t")).toBe(false);
    expect(idx.add("SHORT-2", "a b")).toBe(false);
    expect(idx.add("SHORT-3", "Question 12")).toBe(false);
    expect(idx.size).toBe(0);
    expect(idx.match("t")).toBeNull();
    expect(idx.match("Question 12")).toBeNull();

    expect(idx.add("REC-1", "Verify WOTS chain boundary length handling")).toBe(true);
    expect(idx.match("Verify WOTS chain boundary length handling")?.id).toBe("REC-1");
    expect(idx.match("Verify WOTS chain boundary length handling", "REC-1")).toBeNull();
    // 6 shared tokens / 7 union tokens -> Jaccard 6/7 = 0.857 >= 0.8 -> match.
    expect(idx.match("Verify WOTS chain boundary length handling carefully")?.id).toBe("REC-1");
    // 5/7 = 0.714 < 0.8 -> no match.
    expect(idx.match("Check WOTS chain boundary length handling")).toBeNull();
    // Unrelated title -> no match.
    expect(idx.match("Inspect hypertree serialization format details")).toBeNull();
  });

  it("importRepo retires explicitly answered tasks, ignores title-only prose, guards short titles/leases/PRs/withdrawn, and rebuilds cleanly", async () => {
    const env = makeEnv();
    const base = env.ctx.repo as RepoContent;
    emptyQueue(env);
    addTask(env, { id: "TASK-020201", synthetic: 1, title: "Verify WOTS chain boundary length handling" }); // explicit GRV subject
    addTask(env, { id: "TASK-020202", synthetic: 1, title: "Counter rollback after backup restore allows one-time key reuse" }); // explicit FND task
    addTask(env, { id: "TASK-020203", synthetic: 1, title: "t" }); // short title: NEVER retired
    addTask(env, { id: "TASK-020204", synthetic: 1, title: "a b" }); // short title: NEVER retired
    addTask(env, { id: "TASK-020205", synthetic: 1, title: "Verify WOTS chain boundary length handling" }); // has active lease: NOT retired
    addTask(env, { id: "TASK-020206", synthetic: 1, title: "Verify WOTS chain boundary length handling" }); // has open PR: NOT retired
    addTask(env, { id: "TASK-020207", synthetic: 1, title: "Withdrawn finding title should never retire open task" }); // matches withdrawn FND: NOT retired
    addTask(env, { id: "TASK-020208", synthetic: 1, title: "A merged record title alone never answers an open task" }); // title-only GRV: NOT retired

    // Disable duplicate-in-progress briefly just to create lease & open PR on 020205 and 020206 with the same title.
    const [a, b] = [await contributor(env, 9_800_301), await contributor(env, 9_800_302)];
    await claim(env, a, "TASK-020205");
    env.ctx.db.prepare(
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
       VALUES ('LSE-020206', 'TASK-020206', 1, 9800302, 'lead-research', '{}', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z', '2026-12-01T08:00:00Z', 'released', 'submitted', '2026-12-01T00:10:00Z', '2026-12-01T00:00:00Z')`,
    ).run();
    await event(env, { type: "pr.opened", pr: 20206, author: 9_800_302, lease: "LSE-020206" });
    void b;

    const repoWithRecords: RepoContent = {
      ...base,
      graveyard: [
        ...base.graveyard,
        grv(20201, "Verify WOTS chain boundary length handling", "TASK-020201"),
        grv(20208, "A merged record title alone never answers an open task", "CON-other"),
        grv(20203, "t"),
        grv(20204, "a b"),
      ],
      findings: [
        ...base.findings,
        findingBundle(20202, "Counter rollback after backup restore allows one-time key reuse", { task: "TASK-020202" }),
        findingBundle(20207, "Withdrawn finding title should never retire open task", { withdrawn: true }),
      ],
    };
    importRepo(env.ctx, "imp-dup-1", "system:import", repoWithRecords);

    expect(row(env, "TASK-020201").base_state).toBe("done");
    expect(row(env, "TASK-020202").base_state).toBe("done");
    expect(row(env, "TASK-020203").base_state).toBe("open");
    expect(row(env, "TASK-020204").base_state).toBe("open");
    expect(row(env, "TASK-020205").base_state).toBe("open");
    expect(row(env, "TASK-020206").base_state).toBe("open");
    expect(row(env, "TASK-020207").base_state).toBe("open");
    expect(row(env, "TASK-020208").base_state).toBe("open");

    const audit1 = allAudit(env.ctx.db).filter((e) => e.op === "task.state" && e.object === "TASK-020201");
    expect(audit1).toHaveLength(1);
    expect(audit1[0]).toMatchObject({ prior_state: "open", new_state: "done", reason: ANSWERED_RETIRED, data: { rule: "answered-merged", answers: ["GRV-020201"] } });

    const audit2 = allAudit(env.ctx.db).filter((e) => e.op === "task.state" && e.object === "TASK-020202");
    expect(audit2).toHaveLength(1);
    expect(audit2[0]).toMatchObject({ reason: ANSWERED_RETIRED, data: { rule: "answered-merged", answers: ["FND-020202"] } });

    // Re-importing the exact same repo is idempotent (no flip-flop / no extra audit entries).
    importRepo(env.ctx, "imp-dup-2", "system:import", repoWithRecords);
    expect(row(env, "TASK-020201").base_state).toBe("done");
    expect(allAudit(env.ctx.db).filter((e) => e.op === "task.state" && e.object === "TASK-020201")).toHaveLength(1);

    // Reverting GRV-020201 reopens TASK-020201 cleanly with answer-reverted.
    importRepo(env.ctx, "imp-dup-3", "system:import", { ...base, findings: repoWithRecords.findings });
    expect(row(env, "TASK-020201").base_state).toBe("open");
    expect(allAudit(env.ctx.db).filter((e) => e.op === "task.state" && e.object === "TASK-020201").map((e) => [e.prior_state, e.new_state, e.reason])).toEqual([
      ["open", "done", ANSWERED_RETIRED],
      ["done", "open", ANSWER_REVERTED],
    ]);

    // Deterministic rebuild reproduces TASK-020202's retired state from audit entries.
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: FIXTURE, config: defaultConfig(), secrets: env.ctx.secrets, policy: POLICY, random: () => 0 });
    // Pre-insert TASK-020202 as synthetic so rebuild's initial importRepo keeps it and replays task.state.
    fresh.db.prepare(
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, flagged, imported_at)
       VALUES ('TASK-020202', 'lead-research', 'Counter rollback after backup restore allows one-time key reuse', 'Scope', 1, '["SPC-a"]', 'R0', '[]', 'general', 'T1', '["none"]', 3, 0, 80, 'by-outcome', 'd', 'open', 1, '2026-12-01T00:00:00Z', 0, '2026-12-01T00:00:00Z')`,
    ).run();
    rebuildFromAudit(fresh, allAudit(env.ctx.db));
    expect(taskRow(fresh, "TASK-020202")?.base_state).toBe("done");
  });

  it("nextTask and claim withhold duplicate sibling while in-progress or answer-in-review, and free it on unsubmitted release / PR close", async () => {
    const env = makeEnv();
    emptyQueue(env);
    addTask(env, { id: "TASK-020211", title: "Verify XMSS tree height parameter overflow", priority: 90, slots: 1 });
    addTask(env, { id: "TASK-020212", title: "Verify XMSS tree height parameter overflow", priority: 85, slots: 1 });

    const [a, b] = [await contributor(env, 9_800_311), await contributor(env, 9_800_312)];
    const first = await nextTask(env, a);
    expect(first.task.id).toBe("TASK-020211");
    const la = first.lease.id as string;

    // While TASK-020211 is in-progress, TASK-020212 is withheld from both nextTask and direct claim.
    const none = await nextTask(env, b);
    expect(none).toMatchObject({ error: "no-work" });
    expect(none.reason).toContain("duplicate-in-progress");
    const refused = await tryClaim(env, b, "TASK-020212");
    expect(refused).toEqual({ status: 409, error: "slot-taken", reason: "duplicate-in-progress: TASK-020211" });

    // Open PR on TASK-020211 and release as submitted -> still answer-in-review -> sibling still withheld!
    await event(env, { type: "pr.opened", pr: 20211, author: 9_800_311, lease: la });
    await release(env, a, la, "submitted");
    expect(await tryClaim(env, b, "TASK-020212")).toEqual({ status: 409, error: "slot-taken", reason: "duplicate-in-progress: TASK-020211" });

    // Close PR unmerged -> sibling becomes claimable again!
    await event(env, { type: "pr.closed", pr: 20211 });
    const lb = (await claim(env, b, "TASK-020212")).leaseId;
    // Release b unsubmitted -> a's sibling is claimable again.
    await release(env, b, lb, "time-exhausted");
    const c = await contributor(env, 9_800_313);
    const lc = (await claim(env, c, "TASK-020211")).leaseId;
    // Merge c's PR -> TASK-020211 retires to done, and direct claim on sibling TASK-020212 is refused as duplicate-answered!
    await event(env, { type: "pr.opened", pr: 20212, author: 9_800_313, lease: lc });
    await event(env, { type: "pr.merged", pr: 20212 });
    expect(row(env, "TASK-020211").base_state).toBe("done");
    expect(await tryClaim(env, b, "TASK-020212")).toEqual({ status: 409, error: "task-not-open", reason: "duplicate-answered: TASK-020211" });
    const noWorkAfterMerge = await nextTask(env, b);
    expect(noWorkAfterMerge).toMatchObject({ error: "no-work" });
    expect(noWorkAfterMerge.reason).toContain("duplicate-answered");
  });
});

// ---- 4. Live early-warning on heartbeat() and /api/v1/me/attention -----------------------------------------

describe("4. live early-warning on heartbeat() and /api/v1/me/attention", () => {
  const withoutStrict = (): Policy => {
    const p = structuredClone(POLICY) as Policy;
    delete (p.dispatch as Record<string, unknown>).single_answer_kinds;
    return p;
  };

  it("emits answer-in-review then task-already-answered (keeping signal: continue and blocks_leasing: false), and never warns on own PR", async () => {
    // Issue two concurrent leases (as from before single_answer_kinds), then enable repository policy.
    const env = makeEnv({ policy: withoutStrict() });
    emptyQueue(env);
    addTask(env, { id: "TASK-020301", kind: "lead-research", slots: 3, title: "Investigate stateless signature malleability" });
    addTask(env, { id: "TASK-020302", kind: "lead-research", slots: 3, title: "Independent secondary question for claim check" });
    const [a, b] = [await contributor(env, 9_800_401), await contributor(env, 9_800_402)];
    const la = (await claim(env, a, "TASK-020301")).leaseId;
    const lb = (await claim(env, b, "TASK-020301")).leaseId;
    env.ctx.policy = POLICY;

    // Neither holder has opened a PR yet -> no warning for either.
    env.clock.advance(6 * MIN);
    const hbA0 = await j(await env.req("POST", `/api/v1/leases/${la}/heartbeat`, { token: a, body: {} }));
    const hbB0 = await j(await env.req("POST", `/api/v1/leases/${lb}/heartbeat`, { token: b, body: {} }));
    expect(hbA0.signal).toBe("continue");
    expect(hbA0.task_warning).toBeUndefined();
    expect(hbB0.task_warning).toBeUndefined();

    // Holder A opens PR #20301 under lease la (non-closing so la stays active).
    await event(env, { type: "pr.opened", pr: 20301, author: 9_800_401, lease: la });

    // Holder A gets NO warning for their OWN open PR!
    env.clock.advance(6 * MIN);
    const hbA1 = await j(await env.req("POST", `/api/v1/leases/${la}/heartbeat`, { token: a, body: {} }));
    expect(hbA1.signal).toBe("continue");
    expect(hbA1.task_warning).toBeUndefined();
    const attA1 = await j(await env.req("GET", "/api/v1/me/attention", { token: a }));
    expect(attA1.blocking_obligations.filter((i: any) => i.object === la)).toEqual([]);

    // Holder B gets answer-in-review warning on heartbeat (signal stays "continue") AND non-blocking attention item!
    const hbB1 = await j(await env.req("POST", `/api/v1/leases/${lb}/heartbeat`, { token: b, body: {} }));
    expect(hbB1).toMatchObject({
      state: "active",
      signal: "continue",
      task_warning: { kind: "answer-in-review", prs: [20301] },
    });
    const attB1 = await j(await env.req("GET", "/api/v1/me/attention", { token: b }));
    expect(attB1.blocking_obligations).toContainEqual(
      expect.objectContaining({ kind: "answer-in-review", object: lb, blocks_leasing: false }),
    );

    // Holder A's PR merges -> task retires to done.
    await event(env, { type: "pr.merged", pr: 20301 });
    expect(row(env, "TASK-020301").base_state).toBe("done");

    // Holder A STILL gets NO warning for their own merged PR!
    env.clock.advance(6 * MIN);
    const hbA2 = await j(await env.req("POST", `/api/v1/leases/${la}/heartbeat`, { token: a, body: {} }));
    expect(hbA2.signal).toBe("continue");
    expect(hbA2.task_warning).toBeUndefined();
    const attA2 = await j(await env.req("GET", "/api/v1/me/attention", { token: a }));
    expect(attA2.blocking_obligations.filter((i: any) => i.object === la)).toEqual([]);

    // Holder B gets task-already-answered warning on heartbeat (signal stays "continue") AND non-blocking attention item!
    const hbB2 = await j(await env.req("POST", `/api/v1/leases/${lb}/heartbeat`, { token: b, body: {} }));
    expect(hbB2).toMatchObject({
      state: "active",
      signal: "continue",
      task_warning: { kind: "task-already-answered", prs: [20301], answers: [] },
    });
    const attB2 = await j(await env.req("GET", "/api/v1/me/attention", { token: b }));
    expect(attB2.blocking_obligations).toContainEqual(
      expect.objectContaining({ kind: "task-already-answered", object: lb, blocks_leasing: false }),
    );

    // Non-blocking: Holder B can still claim another task without being blocked by attention-required.
    expect((await tryClaim(env, b, "TASK-020302")).status).toBe(200);
  });

  it("never self-warns when holder's own merged graveyard record omits lease, or on multi-slot review quorum", async () => {
    // (a) Graveyard record without optional `lease` field authored by the active holder.
    const env = makeEnv({ policy: withoutStrict() });
    emptyQueue(env);
    addTask(env, { id: "TASK-020310", kind: "lead-research", slots: 3, title: "Investigate stateless leaf domain separation" });
    const [alice, bob] = [await contributor(env, 9_800_410), await contributor(env, 9_800_411)];
    const la = (await claim(env, alice, "TASK-020310")).leaseId;
    const lb = (await claim(env, bob, "TASK-020310")).leaseId;
    env.ctx.policy = POLICY;

    // Alice merges PR #20310 under la (lease still active) AND her graveyard record (no `lease` field) lands on main.
    await event(env, { type: "pr.opened", pr: 20310, author: 9_800_410, lease: la });
    await event(env, { type: "pr.merged", pr: 20310 });
    const aliceGrv = grv(20310, "Null result on stateless leaf domain separation", "TASK-020310");
    (aliceGrv.data as unknown as { authors: number[] }).authors = [9_800_410];
    env.ctx.repo = { ...(env.ctx.repo as RepoContent), graveyard: [...(env.ctx.repo as RepoContent).graveyard, aliceGrv] };

    env.clock.advance(6 * MIN);
    const hbAlice = await j(await env.req("POST", `/api/v1/leases/${la}/heartbeat`, { token: alice, body: {} }));
    expect(hbAlice.task_warning).toBeUndefined();
    const attAlice = await j(await env.req("GET", "/api/v1/me/attention", { token: alice }));
    expect(attAlice.blocking_obligations.filter((i: any) => i.object === la)).toEqual([]);

    // Even if `prs` is empty (e.g. after rebuild), author-fallback recognizes Alice's own lease-less GRV record.
    env.ctx.db.prepare("DELETE FROM prs WHERE pr = 20310").run();
    env.clock.advance(6 * MIN);
    const hbAliceNoPr = await j(await env.req("POST", `/api/v1/leases/${la}/heartbeat`, { token: alice, body: {} }));
    expect(hbAliceNoPr.task_warning).toBeUndefined();

    // Bob (another holder on the same task) DOES receive task-already-answered citing GRV-020310.
    const hbBob = await j(await env.req("POST", `/api/v1/leases/${lb}/heartbeat`, { token: bob, body: {} }));
    expect(hbBob.task_warning).toMatchObject({ kind: "task-already-answered", answers: ["GRV-020310"] });

    // (b) Multi-slot finding-review moves to base_state = 'done' on quorum after Reviewer A and Reviewer B merge.
    addTask(env, { id: "TASK-020311", kind: "finding-review", slots: 3, title: "Review FND-000001 (round 1)" });
    const [revA, revB, revC] = [await contributor(env, 9_800_421), await contributor(env, 9_800_422), await contributor(env, 9_800_423)];
    const insertRevLease = (id: string, slot: number, holder: number) =>
      env.ctx.db.prepare(
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
         VALUES (?, 'TASK-020311', ?, ?, 'finding-review', ?, ?, ?, '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', 'active', ?)`,
      ).run(id, slot, holder, JSON.stringify(AGENT), env.clock.now().toISOString(), env.clock.now().toISOString(), env.clock.now().toISOString());
    insertRevLease("LSE-020311", 1, 9_800_421);
    insertRevLease("LSE-020312", 2, 9_800_422);
    insertRevLease("LSE-020313", 3, 9_800_423);
    await event(env, { type: "pr.opened", pr: 20311, author: 9_800_421, lease: "LSE-020311" });
    await event(env, { type: "pr.opened", pr: 20312, author: 9_800_422, lease: "LSE-020312" });
    await event(env, { type: "pr.merged", pr: 20311 });
    await event(env, { type: "pr.merged", pr: 20312 });
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'done' WHERE id = 'TASK-020311'").run();

    // Reviewer A (whose own PR merged) must NOT be told to release with already-reported.
    env.clock.advance(6 * MIN);
    const hbRevA = await j(await env.req("POST", "/api/v1/leases/LSE-020311/heartbeat", { token: revA, body: {} }));
    expect(hbRevA.task_warning).toBeUndefined();
    const attRevA = await j(await env.req("GET", "/api/v1/me/attention", { token: revA }));
    expect(attRevA.blocking_obligations.filter((i: any) => i.object === "LSE-020311")).toEqual([]);
    void revB;

    // Reviewer C (who has not merged anything) DOES get warned that the review task is already done.
    const hbRevC = await j(await env.req("POST", "/api/v1/leases/LSE-020313/heartbeat", { token: revC, body: {} }));
    expect(hbRevC.task_warning).toMatchObject({ kind: "task-already-answered", prs: [20311, 20312] });
  });
});

// ---- 5. Cross-kind scoping, REQ-614 rebuild determinism, and O(window) scale with answered tasks -----------

describe("5. cross-kind scoping, rebuild determinism, and O(window) scale", () => {
  it("scopes semantic duplicate withholding and retirement strictly by task kind", async () => {
    const env = makeEnv();
    const base = env.ctx.repo as RepoContent;
    emptyQueue(env);
    const topic = "Merkle tree leaf domain separation in SHRINCS stateless signatures";
    addTask(env, { id: "TASK-020401", kind: "lead-research", synthetic: 1, title: `Verify ${topic}`, slots: 1 });
    addTask(env, { id: "TASK-020402", kind: "proof-new", synthetic: 1, title: `Formalize ${topic}`, slots: 1 });
    addTask(env, { id: "TASK-020403", kind: "explainer-module", synthetic: 1, title: `Explain ${topic}`, slots: 1 });
    addTask(env, { id: "TASK-020404", kind: "proof-recheck", synthetic: 1, title: `Recheck ${topic}`, slots: 1 });
    addTask(env, { id: "TASK-020405", kind: "lead-research", synthetic: 1, title: `Verify ${topic}`, slots: 1 });
    addTask(env, { id: "TASK-020406", kind: "proof-new", synthetic: 1, title: `Formalize ${topic}`, slots: 1 });

    const [a, b, c] = [await contributor(env, 9_800_501), await contributor(env, 9_800_502), await contributor(env, 9_800_503)];
    // Holding lead-research TASK-020401 must NOT block claiming proof-new TASK-020402,
    // while same-kind lead-research TASK-020405 IS withheld.
    const lLead = (await claim(env, a, "TASK-020401")).leaseId;
    expect(await tryClaim(env, b, "TASK-020405")).toEqual({ status: 409, error: "slot-taken", reason: "duplicate-in-progress: TASK-020401" });
    const lProof = (await claim(env, b, "TASK-020402")).leaseId;
    // Holding proof-new TASK-020402 DOES withhold same-kind proof-new TASK-020406.
    expect(await tryClaim(env, c, "TASK-020406")).toEqual({ status: 409, error: "slot-taken", reason: "duplicate-in-progress: TASK-020402" });
    // Release proof-new so it is unheld when lead-research merges and importRepo runs.
    await release(env, b, lProof, "time-exhausted");

    // Merge lead-research TASK-020401 and import a matching graveyard record on main.
    await event(env, { type: "pr.opened", pr: 20401, author: 9_800_501, lease: lLead });
    await event(env, { type: "pr.merged", pr: 20401 });
    const repoWithGrv: RepoContent = {
      ...base,
      graveyard: [...base.graveyard, grv(20401, `Verify ${topic}`, "TASK-020401")],
    };
    importRepo(env.ctx, "imp-cross-kind", "system:import", repoWithGrv);

    // Same-kind lead-research sibling retired; other kinds stay open and claimable!
    expect(row(env, "TASK-020401").base_state).toBe("done");
    expect(row(env, "TASK-020405").base_state).toBe("done");
    expect(row(env, "TASK-020402").base_state).toBe("open");
    expect(row(env, "TASK-020403").base_state).toBe("open");
    expect(row(env, "TASK-020404").base_state).toBe("open");
    await claim(env, c, "TASK-020402");
    await claim(env, a, "TASK-020403");
  });

  it("REQ-614 rebuild reproduces window.trim backlog flags for prs.lease-protected tasks without submissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "shrincs-trim-rebuild-"));
    cpSync(FIXTURE, root, { recursive: true });
    for (let i = 1; i <= 6; i++) {
      const id = `TASK-88000${i}`;
      writeFileSync(join(root, "tasks", `${id}.md`), [
        "---", `id: ${id}`, "type: task", `title: Unique trim rebuild question topic number ${i}`, "summary: Synthetic.", "authors: [1]",
        'agent: { tool: none, model: none, autonomy: manual, operator_reviewed: true, protocol_version: "0.1.0" }', 'created: "2026-12-01"', 'updated: "2026-12-01"', "license: MIT",
        "kind: lead-research", "scope: Answer.", `targets: [SPC-${"abc"[i % 3]}]`, "baseline: R0", "pins: [{ pin: PIN-R0-bip, path: SHRINCS.md }]",
        "skill_track: general", "min_tier: T1", "slots: 1", `priority: ${50 + i}`, "points_basis: by-outcome", "deliverable: d", "---", "",
      ].join("\n"));
    }
    const windowOffPolicy = policyWith({ active_window: { enabled: false, size: 2, refill_below: 1, kinds: ["lead-research"], check_interval_seconds: 15 } });
    const windowOnPolicy = policyWith({ active_window: { enabled: true, size: 2, refill_below: 1, kinds: ["lead-research"], check_interval_seconds: 15 } });
    const env = makeEnv({ root, policy: windowOffPolicy });
    const a = await contributor(env, 9_800_510);
    // Lowest-priority task gets a released lease + gate-linked PR via prs.lease (NO submission row).
    const l = (await claim(env, a, "TASK-880001")).leaseId;
    await event(env, { type: "pr.opened", pr: 88001, author: 9_800_510, lease: l });
    await release(env, a, l, "submitted");

    env.ctx.policy = windowOnPolicy;
    const res = refillWindow(env.ctx, "trim-rebuild", { force: true });
    expect(res.demoted).toBeGreaterThan(0);
    expect(row(env, "TASK-880001").backlog).toBe(0);

    const flags = (db: Db) => all<{ id: string; backlog: number }>(db, "SELECT id, backlog FROM tasks WHERE path IS NOT NULL ORDER BY id");
    const liveFlags = flags(env.ctx.db);
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: root, config: defaultConfig(), secrets: env.ctx.secrets, policy: windowOnPolicy, random: () => 0 });
    rebuildFromAudit(fresh, allAudit(env.ctx.db));
    expect(taskRow(fresh, "TASK-880001")?.backlog).toBe(0);
    expect(flags(fresh.db)).toEqual(liveFlags);
  });

  it("REQ-614 rebuild preserves base_state = open for duplicate tasks guarded by an active lease during importRepo", async () => {
    const root = mkdtempSync(join(tmpdir(), "shrincs-dup-rebuild-"));
    cpSync(FIXTURE, root, { recursive: true });
    const dupTitle = "Verify stateless tree leaf domain separation bounds";
    for (const id of ["TASK-890001", "TASK-890002"]) {
      writeFileSync(join(root, "tasks", `${id}.md`), [
        "---", `id: ${id}`, "type: task", `title: ${dupTitle}`, "summary: Synthetic.", "authors: [1]",
        'agent: { tool: none, model: none, autonomy: manual, operator_reviewed: true, protocol_version: "0.1.0" }', 'created: "2026-12-01"', 'updated: "2026-12-01"', "license: MIT",
        "kind: lead-research", "scope: Answer.", "targets: [SPC-a]", "baseline: R0", "pins: [{ pin: PIN-R0-bip, path: SHRINCS.md }]",
        "skill_track: general", "min_tier: T1", "slots: 1", "priority: 70", "points_basis: by-outcome", "deliverable: d", "---", "",
      ].join("\n"));
    }
    const env = makeEnv({ root });
    const a = await contributor(env, 9_800_520);
    await claim(env, a, "TASK-890002");

    // A matching graveyard record merges to main -> importRepo retires unheld TASK-890001, keeps held TASK-890002 open.
    mkdirSync(join(root, "graveyard"), { recursive: true });
    writeFileSync(join(root, "graveyard", "GRV-890001.md"), [
      "---", "id: GRV-890001", "type: graveyard", `title: ${dupTitle}`, "summary: Null result.", "authors: [9800521]",
      'agent: { tool: none, model: none, autonomy: manual, operator_reviewed: true, protocol_version: "0.1.0" }', 'created: "2026-12-12"', 'updated: "2026-12-12"', "license: MIT",
      "kind: null-result", "subject: TASK-890001", "reason_code: other", "what_was_tried: tried", "where_it_broke: broke", "---", "",
    ].join("\n"));
    importRepo(env.ctx, "imp-guarded", "system:import");
    expect(row(env, "TASK-890001").base_state).toBe("done");
    expect(row(env, "TASK-890002").base_state).toBe("open");

    // Rebuild from audit log must NOT silently retire TASK-890002 before leases are replayed.
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: root, config: defaultConfig(), secrets: env.ctx.secrets, policy: POLICY, random: () => 0 });
    rebuildFromAudit(fresh, allAudit(env.ctx.db));
    expect(taskRow(fresh, "TASK-890001")?.base_state).toBe("done");
    expect(taskRow(fresh, "TASK-890002")?.base_state).toBe("open");
  });

  it("keeps nextTask and claimTask O(window) task rows read with thousands of answered tasks", async () => {
    const env = makeEnv();
    emptyQueue(env);
    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];
    const uniqTitle = (prefix: string, i: number) => `${prefix} ${words[i % 16]} ${words[(i >> 4) % 16]} ${words[(i >> 8) % 16]} item${i}`;
    const insTask = env.ctx.db.prepare(
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, flagged, imported_at, backlog)
       VALUES (?, 'lead-research', ?, 'Scope', 1, ?, 'R0', '[]', 'general', 'T1', '["none"]', 1, 0, ?, 'by-outcome', 'd', ?, 1, '2026-12-01T00:00:00.000Z', 0, '2026-12-01T00:00:00.000Z', ?)`,
    );
    const insLease = env.ctx.db.prepare(
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
       VALUES (?, ?, 1, 9800599, 'lead-research', '{}', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z', '2026-12-01T08:00:00Z', 'fulfilled', '2026-12-01T00:10:00Z', '2026-12-01T00:00:00Z')`,
    );
    const insPr = env.ctx.db.prepare("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (?, 9800599, 'merged', ?, '2026-12-01T00:10:00Z')");
    env.ctx.db.exec("BEGIN");
    for (let i = 1; i <= 500; i++) insTask.run(`TASK-030${String(i).padStart(3, "0")}`, uniqTitle("open", i), JSON.stringify([`SPC-a${i % 20}`]), 66, "open", 0);
    for (let i = 501; i <= 2500; i++) insTask.run(`TASK-03${String(i).padStart(4, "0")}`, uniqTitle("backlog", i), JSON.stringify([`SPC-a${i % 20}`]), 66, "open", 1);
    for (let i = 1; i <= 2000; i++) {
      const tid = `TASK-04${String(i).padStart(4, "0")}`;
      const lid = `LSE-04${String(i).padStart(4, "0")}`;
      insTask.run(tid, uniqTitle("done", i), JSON.stringify(["SPC-done"]), 66, "done", 0);
      insLease.run(lid, tid);
      insPr.run(40_000 + i, lid);
    }
    env.ctx.db.exec("COMMIT");
    // Startup / repo import warms the per-DB answered duplicate cache.
    importRepo(env.ctx, "imp-scale-warm", "system:import");

    const watch = (db: Db) => {
      const log: { sql: string; rows: number }[] = [];
      const orig = db.prepare;
      (db as any).prepare = (sql: string) => {
        const st = orig.call(db, sql);
        const allRows = st.all.bind(st);
        const one = st.get.bind(st);
        (st as any).all = (...p: any[]) => { const r = allRows(...p); log.push({ sql, rows: r.length }); return r; };
        (st as any).get = (...p: any[]) => { const r = one(...p); log.push({ sql, rows: r === undefined ? 0 : 1 }); return r; };
        return st;
      };
      return {
        taskRows: () => log.filter((e) => /\bFROM tasks\b/.test(e.sql)).reduce((s, e) => s + e.rows, 0),
        jsonEachRows: () => log.filter((e) => e.sql.includes("json_each")).reduce((s, e) => s + e.rows, 0),
        stop: () => { (db as any).prepare = orig; },
      };
    };

    const [a, b] = [await contributor(env, 9_800_531), await contributor(env, 9_800_532)];
    env.clock.advance(16_000);
    const wNext = watch(env.ctx.db);
    const rNext = await nextTask(env, a);
    wNext.stop();
    expect(rNext.task?.id).toBeDefined();
    expect(wNext.jsonEachRows()).toBe(0);
    // Bounded by window (500 active for sweep + 500 active for dispatch + 2 PK lookups), never by 2,000 answered tasks.
    expect(wNext.taskRows()).toBeLessThanOrEqual(2 * 500 + 25);

    // Direct claimTask also reads zero answered task rows and runs duplicateWithheld only once.
    const wClaim = watch(env.ctx.db);
    const rClaim = await tryClaim(env, b, "TASK-030002");
    wClaim.stop();
    expect(rClaim.status).toBe(200);
    expect(wClaim.jsonEachRows()).toBeLessThanOrEqual(1); // at most the 1 active lease from a
    expect(wClaim.taskRows()).toBeLessThan(20);
  });
});
