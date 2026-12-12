// Terminal task states (01 §4.1, REQ-402, REQ-403; audit of production data, 2026-12-12).
// (a) A task whose slots are all fulfilled is `done` once every slot's pull request is merged, and stays
//     `awaiting-outcome` while one is open (or was closed unmerged).
// (b) A synthetic review task whose subject is decided is closed, without touching leases already active on it.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo, type CommonFrontMatter, type GraveyardFrontMatter, type RecordFile, type RepoContent, type ReviewFrontMatter } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { clearDesignation } from "../src/autoreview.ts";
import { publicBoard } from "../src/board.ts";
import type { Ctx } from "../src/context.ts";
import { all, get, run } from "../src/db.ts";
import { queueSnapshot } from "../src/internal.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { SUBJECT_DECIDED, importRepo, liveState, mergedSlots, taskPublic, taskRow, type TaskRow } from "../src/tasks.ts";
import { HOUR } from "../src/util.ts";
import { AGENT, MIN, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };
async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}
const state = (ctx: Ctx, id: string) => liveState(ctx, taskRow(ctx, id) as TaskRow);
async function claim(env: TestEnv, token: string, task: string): Promise<string> {
  const r = (await (await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } })).json()) as { lease?: { id: string } };
  expect(r.lease?.id, JSON.stringify(r)).toBeTypeOf("string");
  return r.lease!.id;
}
/** The gate records the pull request, the holder links it to the lease. */
async function submit(env: TestEnv, token: string, author: number, lease: string, pr: number, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  expect((await env.internal("/internal/events", { type: "pr.opened", pr, author, lease })).status).toBe(200);
  const r = await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token, body: { pr, claim: `claim ${pr}`, evidence: "e", ...body } });
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, unknown>;
}
const merged = async (env: TestEnv, pr: number) => expect((await env.internal("/internal/events", { type: "pr.merged", pr })).status).toBe(200);
const closed = async (env: TestEnv, pr: number) => expect((await env.internal("/internal/events", { type: "pr.closed", pr })).status).toBe(200);

describe("(a) a task is done once every slot's pull request is merged", () => {
  it("one slot: full, awaiting-outcome while the pull request is open, done when it is merged", async () => {
    const env = makeEnv();
    const a = await contributor(env, 301, "a");
    expect(state(env.ctx, "TASK-000002")).toBe("open");
    const lease = await claim(env, a, "TASK-000002");
    expect(state(env.ctx, "TASK-000002")).toBe("full");
    expect(await submit(env, a, 301, lease, 11)).toMatchObject({ state: "fulfilled" });
    expect(state(env.ctx, "TASK-000002")).toBe("awaiting-outcome");
    expect(mergedSlots(env.ctx, "TASK-000002")).toBe(0);
    await merged(env, 11);
    expect(state(env.ctx, "TASK-000002")).toBe("done");
    // Every reader of the state agrees: the task view, the snapshot the site builds from, the queue, a claim.
    expect(taskPublic(env.ctx, taskRow(env.ctx, "TASK-000002") as TaskRow)).toMatchObject({ state: "done", slots: 1, fulfilled: 1, active: 0 });
    expect(buildSnapshot(env.ctx).tasks.find((t) => t.id === "TASK-000002")).toMatchObject({ state: "done" });
    env.clock.advance(16_000);
    const listed = (await (await env.req("GET", "/api/v1/tasks?state=done")).json()) as { tasks: { id: string }[] };
    expect(listed.tasks.map((t) => t.id)).toEqual(["TASK-000002"]);
    const b = await contributor(env, 302, "b");
    expect(await (await env.req("POST", "/api/v1/leases/claim", { token: b, body: { agent: AGENT, task: "TASK-000002" } })).json()).toMatchObject({ error: "task-not-open" });
    // The stored state does not move: a re-import keeps the task, and the live state stays done.
    expect(taskRow(env.ctx, "TASK-000002")?.base_state).toBe("open");
    importRepo(env.ctx, "again");
    expect(state(env.ctx, "TASK-000002")).toBe("done");
  });

  it("two slots: done only when both are merged", async () => {
    const env = makeEnv();
    const a = await contributor(env, 311, "a");
    const b = await contributor(env, 312, "b");
    const la = await claim(env, a, "TASK-000001");
    const lb = await claim(env, b, "TASK-000001");
    await submit(env, a, 311, la, 21, { closing: true });
    await merged(env, 21);
    expect(state(env.ctx, "TASK-000001")).toBe("full"); // one slot still held
    await submit(env, b, 312, lb, 22, { closing: true });
    expect(state(env.ctx, "TASK-000001")).toBe("awaiting-outcome"); // second pull request open
    expect(publicBoard(env.ctx).tasks.find((t) => t.id === "TASK-000001")?.state).toBe("awaiting-outcome");
    expect(mergedSlots(env.ctx, "TASK-000001")).toBe(1);
    await merged(env, 22);
    expect(state(env.ctx, "TASK-000001")).toBe("done");
    expect(publicBoard(env.ctx).tasks.find((t) => t.id === "TASK-000001")?.state).toBe("done");
  });

  it("an area review with a finding pull request still open is not done until that is merged too", async () => {
    const env = makeEnv();
    const a = await contributor(env, 321, "a");
    const b = await contributor(env, 322, "b");
    const la = await claim(env, a, "TASK-000001");
    const lb = await claim(env, b, "TASK-000001");
    const fnd = get<{ id: string }>(env.ctx.db, "SELECT id FROM lease_ids WHERE lease = ? AND prefix = 'FND'", la)!.id;
    await submit(env, a, 321, la, 31, { finding_id: fnd, closing: false }); // the finding, lease stays active
    await submit(env, a, 321, la, 32, { closing: true }); // the coverage note closes the lease
    await submit(env, b, 322, lb, 33, { closing: true });
    await merged(env, 32);
    await merged(env, 33);
    expect(state(env.ctx, "TASK-000001")).toBe("awaiting-outcome");
    await merged(env, 31);
    expect(state(env.ctx, "TASK-000001")).toBe("done");
  });

  it("a slot whose only pull request was closed unmerged keeps the task awaiting-outcome (no policy reopens it)", async () => {
    const env = makeEnv();
    const a = await contributor(env, 331, "a");
    const lease = await claim(env, a, "TASK-000002");
    await submit(env, a, 331, lease, 41);
    await closed(env, 41);
    expect(state(env.ctx, "TASK-000002")).toBe("awaiting-outcome");
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM leases WHERE id = ?", lease)?.state).toBe("fulfilled"); // unchanged
    // The holder opens a replacement pull request and links it to the same lease: merged, the task is done.
    await submit(env, a, 331, lease, 42);
    expect(state(env.ctx, "TASK-000002")).toBe("awaiting-outcome");
    await merged(env, 42);
    expect(state(env.ctx, "TASK-000002")).toBe("done");
  });

  it("a pull request the API has no record of does not count as merged", async () => {
    const env = makeEnv();
    const a = await contributor(env, 341, "a");
    const lease = await claim(env, a, "TASK-000002");
    const r = await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token: a, body: { pr: 51, claim: "c", evidence: "e" } });
    expect(r.status).toBe(200);
    await merged(env, 51); // no pr.opened was recorded, so there is no row to mark
    expect(state(env.ctx, "TASK-000002")).toBe("awaiting-outcome");
  });
});

// ---- (b) review tasks of decided subjects -------------------------------------------------------------

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const base = loadRepo(CONTENT);
const A = 7001, R1 = 7101, R2 = 7102;
const front = (id: string, type: string, authors: number[], extra: Record<string, unknown> = {}) =>
  ({ id, type, title: id, summary: "s", authors, agent: AGENT, created: "2026-12-01", updated: "2026-12-01", license: "MIT", ...extra });
const con = (slug: string): RecordFile<CommonFrontMatter> => ({ path: `graph/concepts/CON-${slug}.md`, body: "", data: front(`CON-${slug}`, "concept", [A], { links: [] }) as unknown as CommonFrontMatter });
const grv = (n: number): RecordFile<GraveyardFrontMatter> => ({ path: `graveyard/GRV-00090${n}.md`, body: "", data: front(`GRV-00090${n}`, "graveyard", [A], { kind: "null-result" }) as unknown as GraveyardFrontMatter });
let revSeq = 910000;
const review = (subject: string, reviewer: number, verdict = "valid"): RecordFile<ReviewFrontMatter> => {
  const id = `REV-${++revSeq}`;
  return { path: `reviews/${id}.md`, body: "", data: { ...front(id, "review", [reviewer], { created: "2026-12-05", updated: "2026-12-05" }), subject, subject_blob_sha: "a".repeat(40), review_round: 1, lease: "LSE-000001", verdict, reproduction: "not-applicable", reviewer_confidence: 0.9 } as unknown as ReviewFrontMatter };
};
const withObjects = (extra: { nodes?: RecordFile<CommonFrontMatter>[]; reviews?: RecordFile<ReviewFrontMatter>[]; graveyard?: RecordFile<GraveyardFrontMatter>[] }): RepoContent =>
  ({ ...base, nodes: [...base.nodes, ...(extra.nodes ?? [])], reviews: [...base.reviews, ...(extra.reviews ?? [])], graveyard: [...base.graveyard, ...(extra.graveyard ?? [])] });
const designate = (ctx: Ctx, object: string, verdict = "valid") =>
  run(ctx.db, `INSERT OR REPLACE INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related)
    VALUES (?, 'object', 'ARJ-x', 'h', ?, NULL, 0.9, NULL, '[]', 'r', 'm', 0, 'decides', NULL, NULL, ?, 0)`, object, verdict, ctx.now().toISOString());
const reviewTask = (ctx: Ctx, subject: string) => get<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE synthetic = 1 AND kind = 'object-review' AND subject = ?", subject);
const stateAudit = (ctx: Ctx, task: string) => allAudit(ctx.db).filter((e) => e.op === "task.state" && e.object === task).map((e) => [e.prior_state, e.new_state, e.reason]);
const openSlots = (ctx: Ctx) => queueSnapshot(ctx).kinds.find((k) => k.kind === "object-review")?.open_slots ?? 0;
/** An active lease of `holder` on a review task (the dispatch path is covered in leases.test.ts). */
function activeLease(ctx: Ctx, task: string, holder: number, id: string, slot = 1): string {
  const now = ctx.now();
  const at = now.toISOString(), later = new Date(now.getTime() + 6 * HOUR).toISOString();
  run(ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
    VALUES (?,?,?,?, 'object-review', ?, ?, ?, ?, ?, 'active', ?)`, id, task, slot, holder, JSON.stringify(AGENT), at, at, later, later, at);
  return id;
}

describe("(b) review tasks close when their subject is decided", () => {
  it("an accepting designation closes the node's open review task and frees the queue of its slots", () => {
    const env = makeEnv({ root: CONTENT });
    const repo = withObjects({ nodes: [con("a"), con("b")] });
    importRepo(env.ctx, "r1", "system:import", repo);
    const t = reviewTask(env.ctx, "CON-a")!;
    expect(t.base_state).toBe("open");
    env.clock.advance(2 * MIN); // past the review-slot jitter
    const before = openSlots(env.ctx);
    designate(env.ctx, "CON-a");
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(reviewTask(env.ctx, "CON-a")).toMatchObject({ id: t.id, base_state: "done" });
    expect(state(env.ctx, t.id)).toBe("done");
    expect(stateAudit(env.ctx, t.id)).toEqual([["open", "done", SUBJECT_DECIDED]]);
    expect(openSlots(env.ctx)).toBe(before - t.slots);
    // The undecided node keeps its task; a later import changes nothing and logs nothing more.
    expect(reviewTask(env.ctx, "CON-b")?.base_state).toBe("open");
    importRepo(env.ctx, "r3", "system:import", repo);
    expect(stateAudit(env.ctx, t.id)).toHaveLength(1);
    // No new task is made for the decided node.
    expect(all(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND subject = 'CON-a'")).toHaveLength(1);
  });

  it.each([
    { name: "accepted by reviews", reviews: () => [review("CON-a", R1), review("CON-a", R2)] },
    { name: "rejected by reviews", reviews: () => [review("CON-a", R1, "invalid"), review("CON-a", R2, "invalid")] },
    { name: "rejected by the designation", reviews: () => [], verdict: "invalid" },
  ])("closes the review task of a node $name", ({ reviews, verdict }) => {
    const env = makeEnv({ root: CONTENT });
    importRepo(env.ctx, "r1", "system:import", withObjects({ nodes: [con("a")] }));
    const t = reviewTask(env.ctx, "CON-a")!;
    if (verdict) designate(env.ctx, "CON-a", verdict);
    importRepo(env.ctx, "r2", "system:import", withObjects({ nodes: [con("a")], reviews: reviews() }));
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("done");
  });

  it("a split vote leaves the node a draft and its review task open", () => {
    const env = makeEnv({ root: CONTENT });
    importRepo(env.ctx, "r1", "system:import", withObjects({ nodes: [con("a")] }));
    importRepo(env.ctx, "r2", "system:import", withObjects({ nodes: [con("a")], reviews: [review("CON-a", R1), review("CON-a", R2, "invalid")] }));
    expect(reviewTask(env.ctx, "CON-a")?.base_state).toBe("open");
  });

  it("a lease already active on the task is not cancelled: it heartbeats, submits and is fulfilled as before", async () => {
    const env = makeEnv({ root: CONTENT });
    const repo = withObjects({ nodes: [con("a")] });
    importRepo(env.ctx, "r1", "system:import", repo);
    const t = reviewTask(env.ctx, "CON-a")!;
    const token = await contributor(env, R1, "reviewer-one");
    const lease = activeLease(env.ctx, t.id, R1, "LSE-000901");
    designate(env.ctx, "CON-a");
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("done");
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM leases WHERE id = ?", lease)?.state).toBe("active");
    env.clock.advance(11 * MIN);
    const hb = (await (await env.req("POST", `/api/v1/leases/${lease}/heartbeat`, { token, body: {} })).json()) as Record<string, unknown>;
    expect(hb).toMatchObject({ state: "active", signal: "continue" });
    expect(await submit(env, token, R1, lease, 61)).toMatchObject({ state: "fulfilled" });
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM review_history WHERE reviewer = ? AND subject = 'CON-a' AND source = 'lease'", R1)?.n).toBe(1);
    // The closed task takes no new reviewer, by claim order or by the freed slot of an expired lease.
    const other = await contributor(env, R2, "reviewer-two");
    env.clock.advance(2 * MIN);
    const next = (await (await env.req("POST", "/api/v1/leases/next", { token: other, body: { agent: AGENT } })).json()) as { task?: { id: string } };
    expect(next.task?.id).not.toBe(t.id);
  });

  it("reassigning an expired slot of a closed review task does not reopen it", async () => {
    const env = makeEnv({ root: CONTENT });
    const repo = withObjects({ nodes: [con("a")] });
    importRepo(env.ctx, "r1", "system:import", repo);
    const t = reviewTask(env.ctx, "CON-a")!;
    const lease = activeLease(env.ctx, t.id, R1, "LSE-000902");
    run(env.ctx.db, "UPDATE leases SET state = 'expired', ended_at = ? WHERE id = ?", env.clock.now().toISOString(), lease);
    designate(env.ctx, "CON-a");
    importRepo(env.ctx, "r2", "system:import", repo);
    const m = await env.browserSignIn(env.ctx.governance.maintainers[0]!.id as number, "maint");
    const r = await env.req("POST", `/api/v1/admin/leases/${lease}/reassign`, { headers: { cookie: m.cookie, origin: "https://shrincs.review", "x-csrf-token": m.csrf }, body: { reason: "requeue" } });
    expect(await r.json()).toMatchObject({ state: "requeued" });
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("done");
  });

  it("a cleared designation makes the node a draft again and reopens its review task", () => {
    const env = makeEnv({ root: CONTENT });
    const repo = withObjects({ nodes: [con("a")] });
    importRepo(env.ctx, "r1", "system:import", repo);
    const t = reviewTask(env.ctx, "CON-a")!;
    designate(env.ctx, "CON-a");
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("done");
    clearDesignation(env.ctx, "CON-a", "operator:test", "wrong", "r3");
    importRepo(env.ctx, "r4", "system:import", repo);
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("open");
    expect(stateAudit(env.ctx, t.id)).toEqual([["open", "done", SUBJECT_DECIDED], ["done", "open", "subject-undecided"]]);
    expect(all(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND subject = 'CON-a'")).toHaveLength(1);
  });

  it("a graveyard null result keeps its review task until it has the required reviews, then the task closes", () => {
    const env = makeEnv({ root: CONTENT });
    const g = grv(1);
    importRepo(env.ctx, "r1", "system:import", withObjects({ graveyard: [g] }));
    const t = reviewTask(env.ctx, g.data.id)!;
    expect(t.base_state).toBe("open");
    importRepo(env.ctx, "r2", "system:import", withObjects({ graveyard: [g], reviews: [review(g.data.id, R1)] }));
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("open");
    importRepo(env.ctx, "r3", "system:import", withObjects({ graveyard: [g], reviews: [review(g.data.id, R1), review(g.data.id, R2)] }));
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("done");
  });

  it("second-look and other suffixed subjects are not matched by a node's closure", () => {
    const env = makeEnv({ root: CONTENT });
    const repo = withObjects({ nodes: [con("a")] });
    importRepo(env.ctx, "r1", "system:import", repo);
    const t = reviewTask(env.ctx, "CON-a")!;
    run(env.ctx.db, `INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, subject_round, available_at, imported_at)
      SELECT 'TASK-999001', kind, title, scope, skill_track, min_tier, slots, points_basis, 'open', 1, 'CON-a#second-look', 1, available_at, imported_at FROM tasks WHERE id = ?`, t.id);
    designate(env.ctx, "CON-a");
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(taskRow(env.ctx, t.id)?.base_state).toBe("done");
    expect(taskRow(env.ctx, "TASK-999001")?.base_state).toBe("open");
  });
});
