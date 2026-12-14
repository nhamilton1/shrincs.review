// The active task window (ADR 0041, policy/dispatch.yaml `active_window`, owner direction 2026-12-13). Only a bounded
// number of question tasks is on offer; the rest wait in a backlog the dispatcher never reads. These tests measure
// work by the rows a statement hands back and by its query plan, never by time. All IDs here are synthetic.
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Policy } from "@shrincs/checker";
import { defaultConfig, makeCtx, type Ctx } from "../src/context.ts";
import { all, get, openDb, type Db } from "../src/db.ts";
import { queueSnapshot } from "../src/internal.ts";
import { DISPATCH_SQL_ACTIVE, DISPATCH_SQL_ALL } from "../src/leases.ts";
import { issuableQuestions, replenish } from "../src/replenish.ts";
import { buildSnapshot, rebuildFromAudit, statusObject } from "../src/snapshot.ts";
import { importRepo, taskPublic, taskRow, type TaskRow } from "../src/tasks.ts";
import { BACKLOG_COUNT_SQL, BACKLOG_REFUSAL, PROMOTION_POOL_SQL, WINDOW_PROMOTE, WINDOW_RELEASE, WINDOW_TRIM, refillWindow, windowOnOffer } from "../src/window.ts";
import { AGENT, FIXTURE, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const j = async (r: Response) => (await r.json()) as any;

/** The shared test policy with a small window: five on offer, refill below three. */
function windowOn(over: Record<string, unknown> = {}): Policy {
  const p = structuredClone(POLICY) as Policy;
  (p.dispatch as Record<string, unknown>).active_window = { enabled: true, size: 5, refill_below: 3, kinds: ["lead-research"], check_interval_seconds: 15, ...over };
  return p;
}
const windowOff = (): Policy => windowOn({ enabled: false });

const tid = (n: number) => `TASK-${String(10_000 + n).padStart(6, "0")}`;

/** Only the questions a test makes are open. */
function clear(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
}

/** An open question task as a `tasks/` file makes one, written straight into the database. */
function question(env: TestEnv, n: number, o: { priority?: number; area?: string; backlog?: 0 | 1; at?: string } = {}): string {
  env.ctx.db.prepare(
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, flagged, path, imported_at, backlog)
     VALUES (?, 'lead-research', 'Question', 'Scope', 1, ?, 'R0', '[]', 'general', 'T1', '["none"]', 1, 0, ?, 'by-outcome', 'd', 'open', 0, ?, 0, ?, '2026-12-01T00:00:00.000Z', ?)`,
  ).run(tid(n), JSON.stringify([o.area ?? "SPC-a"]), o.priority ?? 66, o.at ?? `2026-12-01T00:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`, `tasks/${tid(n)}.md`, o.backlog ?? 0);
  return tid(n);
}

/** A copy of the fixture repository with `count` lead-research task files added (IDs `tid(first)` onward). */
function repoWith(count: number, first = 1, root = mkdtempSync(join(tmpdir(), "shrincs-window-"))): string {
  if (first === 1) cpSync(FIXTURE, root, { recursive: true });
  for (let n = first; n < first + count; n++) {
    writeFileSync(join(root, "tasks", `${tid(n)}.md`), [
      "---", `id: ${tid(n)}`, "type: task", `title: Question ${n}`, "summary: A synthetic question.", "authors: [1]",
      'agent: { tool: none, model: none, autonomy: manual, operator_reviewed: true, protocol_version: "0.1.0" }', 'created: "2026-12-01"', 'updated: "2026-12-01"', "license: MIT",
      "kind: lead-research", "scope: Answer the question.", `targets: [SPC-${"abc"[n % 3]}]`, "baseline: R0", "pins: [{ pin: PIN-R0-bip, path: SHRINCS.md }]",
      "skill_track: general", "min_tier: T1", "slots: 1", "priority: 66", "points_basis: by-outcome", "deliverable: a finding or a null result", "---", "",
    ].join("\n"));
  }
  return root;
}

const flags = (db: Db, where = "kind = 'lead-research'") => all<{ id: string; backlog: number }>(db, `SELECT id, backlog FROM tasks WHERE ${where} ORDER BY id`);
const backlogIds = (db: Db) => flags(db).filter((r) => r.backlog === 1).map((r) => r.id);
const activeIds = (db: Db) => flags(db, "kind = 'lead-research' AND base_state = 'open'").filter((r) => r.backlog === 0).map((r) => r.id);
const audit = (db: Db, op: string) => all<{ op: string; reason: string | null; data: string | null }>(db, "SELECT op, reason, data FROM audit WHERE op = ? ORDER BY seq", op).map((r) => ({ ...r, data: JSON.parse(r.data ?? "{}") }));
const plan = (db: Db, sql: string, ...params: (string | number)[]) => all<{ detail: string }>(db, `EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail).join(" | ");
const check = (env: TestEnv) => refillWindow(env.ctx, `window-${env.clock.now().toISOString()}`, { force: true });

/** Records every statement run on `db` with the number of rows it handed back, until `stop()`. */
function watch(db: Db): { log: { sql: string; rows: number }[]; taskRows(): number; stop(): void } {
  const log: { sql: string; rows: number }[] = [];
  const original = db.prepare;
  (db as any).prepare = (sql: string) => {
    const st = original.call(db, sql);
    const allRows = st.all.bind(st);
    const one = st.get.bind(st);
    (st as any).all = (...p: any[]) => { const r = allRows(...p); log.push({ sql, rows: r.length }); return r; };
    (st as any).get = (...p: any[]) => { const r = one(...p); log.push({ sql, rows: r === undefined ? 0 : 1 }); return r; };
    return st;
  };
  return {
    log,
    /** Rows of the `tasks` table handed to the API. */
    taskRows: () => log.filter((e) => /\bFROM tasks\b/.test(e.sql)).reduce((s, e) => s + e.rows, 0),
    stop: () => { (db as any).prepare = original; },
  };
}

async function contributor(env: TestEnv, id: number): Promise<string> {
  return env.signIn(id, `u${id}`);
}
const next = (env: TestEnv, token: string) => env.req("POST", "/api/v1/leases/next", { token, body: { agent: AGENT } });
const claim = (env: TestEnv, token: string, task: string) => env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } });
/** The questions these tests make (`tid`), as opposed to the fixture's tasks and the review tasks made from them. */
const mine = (id: string) => /^TASK-01\d{4}$/.test(id);
/** `n` new people each claim one question that is on offer; returns the tasks taken, lowest ID first. */
async function take(env: TestEnv, n: number, firstPerson: number): Promise<string[]> {
  const free = all<{ id: string }>(env.ctx.db,
    "SELECT id FROM tasks t WHERE kind = 'lead-research' AND base_state = 'open' AND backlog = 0 AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = t.id) ORDER BY id LIMIT ?", n).map((r) => r.id);
  expect(free).toHaveLength(n);
  for (let i = 0; i < n; i++) expect((await claim(env, await contributor(env, firstPerson + i), free[i] as string)).status).toBe(200);
  return free;
}

describe("the repository policy (dispatch-7)", () => {
  it("ships the window on: 500 on offer, refill below 300, lead-research only", () => {
    expect(POLICY.dispatch).toMatchObject({ version: "dispatch-8", active_window: { enabled: true, size: 500, refill_below: 300, kinds: ["lead-research"], check_interval_seconds: 15 } });
  });
});

describe("the dispatcher reads active tasks only", () => {
  it("the dispatch query runs on an index that holds no backlog row", () => {
    const db = openDb(":memory:");
    const p = plan(db, DISPATCH_SQL_ACTIVE, "2026-12-13T00:00:00.000Z", "unsolicited-finding");
    expect(p).toMatch(/SEARCH tasks USING INDEX tasks_active_available \(available_at<\?\)/);
    expect(p).not.toMatch(/\bSCAN tasks\b/);
    // The index is partial: a row with backlog = 1 is not in it, so it cannot be visited.
    const ddl = get<{ sql: string }>(db, "SELECT sql FROM sqlite_master WHERE name = 'tasks_active_available'")?.sql ?? "";
    expect(ddl).toMatch(/WHERE base_state = 'open' AND backlog = 0/);
  });

  it("the promotion reads the backlog best first from its index without a sort, and the count reads no task row", () => {
    const db = openDb(":memory:");
    const pool = plan(db, PROMOTION_POOL_SQL, 40);
    expect(pool).toMatch(/USING INDEX tasks_backlog_order/);
    expect(pool).not.toMatch(/TEMP B-TREE/);
    expect(plan(db, BACKLOG_COUNT_SQL)).toMatch(/USING COVERING INDEX tasks_backlog_kind/);
    expect(plan(db, `${BACKLOG_COUNT_SQL} AND kind IN ('lead-research')`)).toMatch(/USING COVERING INDEX tasks_backlog_kind \(kind=\?\)/);
  });

  it("next-task is handed the active rows and no backlog row", async () => {
    const env = makeEnv({ policy: windowOn() });
    clear(env);
    for (let n = 1; n <= 5; n++) question(env, n);
    for (let n = 6; n <= 45; n++) question(env, n, { backlog: 1 });
    const token = await contributor(env, 9_700_001);
    const w = watch(env.ctx.db);
    const res = await next(env, token);
    w.stop();
    expect(res.status).toBe(200);
    const dispatch = w.log.filter((e) => e.sql === DISPATCH_SQL_ACTIVE);
    expect(dispatch.length).toBeGreaterThan(0);
    expect(w.log.some((e) => e.sql === DISPATCH_SQL_ALL)).toBe(false);
    for (const e of dispatch) expect(e.rows).toBe(5);
    // Every read of the tasks table together stays far below the 40 waiting tasks plus the 5 active ones.
    expect(w.taskRows()).toBeLessThan(40);
    expect(activeIds(env.ctx.db)).toContain((await j(res)).task.id);
  });

  it("next-task never issues a backlog task, even when nothing else is left", async () => {
    const env = makeEnv({ policy: windowOn({ refill_below: 0 }) }); // no promotion in this test
    clear(env);
    const active = [question(env, 1), question(env, 2)];
    for (let n = 3; n <= 12; n++) question(env, n, { backlog: 1 });
    const got: string[] = [];
    for (let i = 0; i < 2; i++) got.push((await j(await next(env, await contributor(env, 9_700_010 + i)))).task.id);
    expect(got.sort()).toEqual(active);
    const res = await next(env, await contributor(env, 9_700_019));
    expect(res.status).toBe(404);
    expect((await j(res)).error).toBe("no-work");
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE t.backlog = 1")?.n).toBe(0);
  });
});

describe("claiming a backlog task by name", () => {
  it("is refused with a clear reason, and works once the task is promoted", async () => {
    const env = makeEnv({ policy: windowOn() });
    clear(env);
    for (let n = 1; n <= 5; n++) question(env, n);
    const waiting = question(env, 6, { backlog: 1 });
    const token = await contributor(env, 9_700_020);
    const refused = await claim(env, token, waiting);
    expect(refused.status).toBe(409);
    expect(await j(refused)).toEqual({ error: "task-not-open", reason: "backlog; it is offered when the active set has room" });
    expect(BACKLOG_REFUSAL).toBe("backlog; it is offered when the active set has room");
    expect(taskPublic(env.ctx, taskRow(env.ctx, waiting) as TaskRow)).toMatchObject({ state: "backlog", backlog: true });
    expect(taskPublic(env.ctx, taskRow(env.ctx, tid(1)) as TaskRow)).toMatchObject({ state: "open" });
    expect(taskPublic(env.ctx, taskRow(env.ctx, tid(1)) as TaskRow)).not.toHaveProperty("backlog");
    // Three of the five are taken: two on offer is below the refill mark of three, so the next check promotes.
    for (let i = 0; i < 3; i++) expect((await claim(env, await contributor(env, 9_700_021 + i), tid(1 + i))).status).toBe(200);
    expect(check(env).promoted).toEqual([waiting]);
    expect((await claim(env, token, waiting)).status).toBe(200);
  });
});

describe("promotion", () => {
  it("starts below refill_below, fills to size, highest priority first, then oldest, spread over areas, one audit entry", () => {
    const env = makeEnv({ policy: windowOn({ size: 6, refill_below: 3 }) });
    clear(env);
    question(env, 1, { area: "SPC-a" });
    question(env, 2, { area: "SPC-a" });
    const X1 = question(env, 10, { priority: 90, area: "SPC-a", backlog: 1 });
    const X2 = question(env, 11, { priority: 90, area: "SPC-b", backlog: 1 });
    for (let n = 20; n < 25; n++) question(env, n, { area: "SPC-a", backlog: 1 }); // older than the b and c tasks below
    const B0 = question(env, 30, { area: "SPC-b", backlog: 1 });
    question(env, 31, { area: "SPC-b", backlog: 1 });
    const C0 = question(env, 40, { area: "SPC-c", backlog: 1 });
    const r = check(env);
    expect(r.on_offer).toBe(2);
    // Priority 90 first: the b task before the a task, because two a tasks are already on offer. Then priority 66:
    // area c (nothing on offer), then area b (one), and no further a task although five older ones wait.
    expect(r.promoted).toEqual([X2, X1, C0, B0]);
    expect(windowOnOffer(env.ctx)).toBe(6);
    const entries = audit(env.ctx.db, WINDOW_PROMOTE);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.data).toMatchObject({ on_offer_before: 2, refill_below: 3, size: 6, backlog_left: 6, tasks: [X2, X1, C0, B0] });
    // Full again: nothing more is promoted and nothing more is logged.
    expect(check(env).promoted).toEqual([]);
    expect(audit(env.ctx.db, WINDOW_PROMOTE)).toHaveLength(1);
  });

  it("does nothing at or above refill_below, and is bounded by the pool it reads", () => {
    const env = makeEnv({ policy: windowOn({ size: 6, refill_below: 3 }) });
    clear(env);
    for (let n = 1; n <= 3; n++) question(env, n);
    for (let n = 10; n < 400; n++) question(env, n, { backlog: 1 });
    expect(check(env)).toMatchObject({ on_offer: 3, promoted: [] });
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'done' WHERE id = ?").run(tid(1));
    const w = watch(env.ctx.db);
    const r = check(env);
    w.stop();
    expect(r.promoted).toHaveLength(4);
    // need 4, pool factor 8: 32 backlog rows read out of 390, plus the two on offer.
    expect(w.log.find((e) => e.sql === PROMOTION_POOL_SQL)?.rows).toBe(32);
    expect(w.taskRows()).toBeLessThan(40);
  });

  it("runs from the sweep, at most once per check interval", () => {
    const env = makeEnv({ policy: windowOn() });
    clear(env);
    question(env, 1);
    for (let n = 10; n < 20; n++) question(env, n, { backlog: 1 });
    env.sweep();
    expect(windowOnOffer(env.ctx)).toBe(5);
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'done' WHERE backlog = 0 AND kind = 'lead-research'").run();
    env.clock.advance(5_000);
    env.sweep();
    expect(windowOnOffer(env.ctx)).toBe(0); // checked five seconds ago
    env.clock.advance(11_000);
    env.sweep();
    expect(windowOnOffer(env.ctx)).toBe(5);
    expect(audit(env.ctx.db, WINDOW_PROMOTE)).toHaveLength(2);
  });
});

describe("import", () => {
  it("fills the active set, then puts new tasks in the backlog; a leased task stays active", async () => {
    const root = repoWith(12);
    const env = makeEnv({ root, policy: windowOn({ refill_below: 0 }) });
    expect(activeIds(env.ctx.db)).toEqual([1, 2, 3, 4, 5].map(tid));
    expect(backlogIds(env.ctx.db)).toEqual([6, 7, 8, 9, 10, 11, 12].map(tid));
    const imports = audit(env.ctx.db, "task.import").filter((e) => e.data.kind === "lead-research");
    expect(imports.filter((e) => e.data.backlog === true)).toHaveLength(7);
    expect(imports.filter((e) => "backlog" in e.data)).toHaveLength(7); // an active task's entry has no such key
    // One task is taken, so one place is free: of two new files the first is active, the second waits.
    const [held] = await take(env, 1, 9_700_030) as [string];
    repoWith(2, 13, root);
    importRepo(env.ctx, "import-2");
    expect(taskRow(env.ctx, tid(13))?.backlog).toBe(0);
    expect(taskRow(env.ctx, tid(14))?.backlog).toBe(1);
    expect(taskRow(env.ctx, held)?.backlog).toBe(0);
    expect(windowOnOffer(env.ctx)).toBe(5);
    // Importing again moves nothing.
    const before = flags(env.ctx.db);
    importRepo(env.ctx, "import-3");
    expect(flags(env.ctx.db)).toEqual(before);
  });

  it("a kind that is not listed and a question-sourcing task are never put in the backlog", () => {
    const env = makeEnv({ policy: windowOn({ size: 1 }) });
    clear(env);
    question(env, 1);
    check(env);
    env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, available_at, imported_at) VALUES ('TASK-019001', 'area-review', 't', 's', 'general', 'T1', 2, 'by-outcome', 'open', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`).run();
    env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, subject_round, available_at, imported_at) VALUES ('TASK-919002', 'lead-research', 't', 's', 'general', 'T1', 1, 'by-outcome', 'open', 1, 'SPC-a#sourcing', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`).run();
    for (let n = 2; n <= 9; n++) question(env, n);
    // Nine questions on offer with a size of one: far more than the window holds, so the queue is trimmed.
    expect(check(env).demoted).toBe(8);
    expect(taskRow(env.ctx, "TASK-019001")?.backlog).toBe(0);
    expect(taskRow(env.ctx, "TASK-919002")?.backlog).toBe(0);
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM tasks WHERE backlog = 1 AND kind != 'lead-research'")?.n).toBe(0);
  });
});

describe("first use on a full queue", () => {
  it("keeps the best `size` on offer, never moves a task with a lease or a submission, and logs one entry", async () => {
    const env = makeEnv({ policy: windowOff() });
    clear(env);
    for (let n = 1; n <= 20; n++) question(env, n, { area: `SPC-${"abcd"[n % 4]}`, priority: n === 20 ? 90 : 66 });
    const held = (await j(await claim(env, await contributor(env, 9_700_040), tid(19)))).task.id as string;
    env.ctx.policy = windowOn();
    const r = check(env);
    expect(r).toMatchObject({ on_offer: 19, demoted: 14, promoted: [] });
    expect(windowOnOffer(env.ctx)).toBe(5);
    const kept = activeIds(env.ctx.db).filter((id) => id !== held);
    expect(kept).toHaveLength(5);
    expect(kept).toContain(tid(20)); // the highest priority stays
    expect(taskRow(env.ctx, held)?.backlog).toBe(0);
    const entries = audit(env.ctx.db, WINDOW_TRIM);
    expect(entries).toHaveLength(1);
    expect([...entries[0]!.data.kept].sort()).toEqual(kept);
    expect(entries[0]!.data).toMatchObject({ size: 5, on_offer_before: 19, demoted: 14, kinds: ["lead-research"] });
    // The kept tasks are spread over the four areas, not the five oldest of one.
    const areas = new Set(kept.map((id) => JSON.parse(taskRow(env.ctx, id)!.targets)[0]));
    expect(areas.size).toBe(4);
    expect(check(env)).toMatchObject({ demoted: 0, promoted: [] });
    expect(audit(env.ctx.db, WINDOW_TRIM)).toHaveLength(1);
  });

  it("also trims when new tasks reached the backlog before the first sweep, and leaves a few more than `size` alone", () => {
    const env = makeEnv({ policy: windowOn() });
    clear(env);
    for (let n = 1; n <= 30; n++) question(env, n);
    question(env, 31, { backlog: 1 }); // imported at start-up, before any sweep: the active set was already full
    expect(check(env)).toMatchObject({ on_offer: 30, demoted: 25 });
    expect(windowOnOffer(env.ctx)).toBe(5);
    // Leases that end put tasks back on offer: ten on offer with a size of five is not trimmed.
    env.ctx.db.prepare("UPDATE tasks SET backlog = 0 WHERE id IN (SELECT id FROM tasks WHERE backlog = 1 ORDER BY id LIMIT 5)").run();
    expect(windowOnOffer(env.ctx)).toBe(10);
    expect(check(env)).toMatchObject({ demoted: 0, promoted: [] });
    expect(audit(env.ctx.db, WINDOW_TRIM)).toHaveLength(1);
  });
});

describe("rebuild from the audit log", () => {
  const rebuilt = (env: TestEnv, root: string, policy: Policy): Ctx => {
    const entries = env.ctx.db.prepare("SELECT * FROM audit ORDER BY seq").all().map((x: any) => ({ ...x, data: x.data ? JSON.parse(x.data) : null }));
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: root, config: defaultConfig(), secrets: env.ctx.secrets, policy, random: () => 0 });
    rebuildFromAudit(fresh, entries as any);
    return fresh;
  };
  const repoFlags = (db: Db) => flags(db, "path IS NOT NULL");

  it("reproduces the active set after imports, leases and a promotion", async () => {
    const root = repoWith(14);
    const policy = windowOn();
    const env = makeEnv({ root, policy });
    await take(env, 3, 9_700_050);
    env.clock.advance(20_000);
    env.sweep(); // two on offer: promotes three
    repoWith(3, 15, root);
    importRepo(env.ctx, "import-2"); // the window is full again: all three wait
    expect(audit(env.ctx.db, WINDOW_PROMOTE)).toHaveLength(1);
    const before = repoFlags(env.ctx.db);
    expect(before.filter((r) => r.backlog === 1)).toHaveLength(9);
    const fresh = rebuilt(env, root, policy);
    expect(repoFlags(fresh.db)).toEqual(before);
    expect(windowOnOffer(fresh)).toBe(windowOnOffer(env.ctx));
    // The rebuilt API carries on from the same state: nothing to trim, nothing to promote.
    expect(refillWindow(fresh, "after-rebuild", { force: true })).toMatchObject({ demoted: 0, promoted: [], released: 0 });
    expect(repoFlags(fresh.db)).toEqual(before);
  });

  it("reproduces the active set when the window was switched on over a full queue", async () => {
    const root = repoWith(16);
    const env = makeEnv({ root, policy: windowOff() });
    const [held] = await take(env, 1, 9_700_060) as [string];
    expect(backlogIds(env.ctx.db)).toEqual([]);
    const policy = windowOn();
    env.ctx.policy = policy;
    expect(check(env).demoted).toBe(10); // 15 on offer, 5 stay, the held one is not touched
    repoWith(2, 17, root);
    importRepo(env.ctx, "import-2");
    await take(env, 3, 9_700_061);
    expect(check(env).promoted).toHaveLength(3);
    const before = repoFlags(env.ctx.db);
    expect(before.find((r) => r.id === held)?.backlog).toBe(0);
    expect(before.filter((r) => r.backlog === 1)).toHaveLength(9);
    const fresh = rebuilt(env, root, policy);
    expect(repoFlags(fresh.db)).toEqual(before);
  });

  it("reproduces a window that was switched off again", () => {
    const root = repoWith(9);
    const env = makeEnv({ root, policy: windowOn() });
    expect(backlogIds(env.ctx.db)).toHaveLength(4);
    env.ctx.policy = windowOff();
    expect(check(env).released).toBe(4);
    const fresh = rebuilt(env, root, windowOff());
    expect(backlogIds(fresh.db)).toEqual([]);
    expect(repoFlags(fresh.db)).toEqual(repoFlags(env.ctx.db));
  });
});

describe("switched off", () => {
  it("is today's behaviour: every open task is issued, nothing is flagged, logged or added to any output", async () => {
    const root = repoWith(12);
    const env = makeEnv({ root, policy: windowOff() });
    env.sweep();
    expect(backlogIds(env.ctx.db)).toEqual([]);
    const w = watch(env.ctx.db);
    const got = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const body = await j(await next(env, await contributor(env, 9_700_070 + i)));
      if (body.task) got.add(body.task.id); // the fixture's own tasks are issued too; "no-work" once all are held
    }
    w.stop();
    expect([...got].filter(mine).length).toBeGreaterThan(5); // more than a window of five would hold
    expect(w.log.some((e) => e.sql === DISPATCH_SQL_ALL)).toBe(true);
    expect(w.log.some((e) => e.sql === DISPATCH_SQL_ACTIVE)).toBe(false);
    expect(all<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM audit WHERE op LIKE 'window.%'")[0]?.n).toBe(0);
    expect(all<{ data: string | null }>(env.ctx.db, "SELECT data FROM audit WHERE op IN ('task.import', 'task.synthesize')").some((r) => (r.data ?? "").includes("backlog"))).toBe(false);
    expect(statusObject(env.ctx)).not.toHaveProperty("task_window");
    const snap = buildSnapshot(env.ctx);
    expect(snap.tasks.length).toBe(all(env.ctx.db, "SELECT id FROM tasks").length);
    for (const t of all<TaskRow>(env.ctx.db, "SELECT * FROM tasks")) expect(taskPublic(env.ctx, t)).not.toHaveProperty("backlog");
    expect(queueSnapshot(env.ctx).kinds.find((k) => k.kind === "lead-research")?.open_tasks ?? 0).toBe(12 - [...got].filter(mine).length);
  });

  it("a flag left from an earlier run is ignored at once and cleared at the next check, with one audit entry", async () => {
    const env = makeEnv({ policy: windowOn() });
    clear(env);
    for (let n = 1; n <= 5; n++) question(env, n);
    const waiting = question(env, 6, { backlog: 1 });
    const token = await contributor(env, 9_700_090);
    expect((await claim(env, token, waiting)).status).toBe(409);
    env.ctx.policy = windowOff();
    expect(taskPublic(env.ctx, taskRow(env.ctx, waiting) as TaskRow)).toMatchObject({ state: "open" });
    expect((await claim(env, token, waiting)).status).toBe(200); // before any check has cleared the flag
    expect(backlogIds(env.ctx.db)).toEqual([waiting]);
    env.clock.advance(16_000);
    env.sweep();
    expect(backlogIds(env.ctx.db)).toEqual([]);
    const entries = audit(env.ctx.db, WINDOW_RELEASE);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ reason: "window-off", data: { kinds: [], released: 1 } });
  });
});

describe("snapshot and status", () => {
  const withBacklog = (waiting: number): TestEnv => {
    const env = makeEnv({ policy: windowOn() });
    clear(env);
    for (let n = 1; n <= 5; n++) question(env, n);
    for (let n = 1; n <= waiting; n++) question(env, 100 + n, { backlog: 1 });
    return env;
  };

  it("the snapshot does not grow with the backlog; the status counts it", () => {
    const small = withBacklog(10);
    const large = withBacklog(3_000);
    const a = buildSnapshot(small.ctx);
    const b = buildSnapshot(large.ctx);
    expect(b.tasks.length).toBe(a.tasks.length);
    expect(JSON.stringify(b.tasks)).toBe(JSON.stringify(a.tasks));
    expect(JSON.stringify(b).length - JSON.stringify(a).length).toBeLessThan(16); // only the digits of the count
    expect(a.status.task_window).toEqual({ enabled: true, size: 5, refill_below: 3, kinds: ["lead-research"], on_offer: 5, active: 5, backlog: 10 });
    expect(b.status.task_window).toMatchObject({ on_offer: 5, active: 5, backlog: 3_000 });
    // What the site build needs of every listed task: a known state and consistent counts (scripts/ops/site-snapshot-source.ts).
    for (const t of b.tasks) {
      expect(["open", "full", "awaiting-outcome", "done", "paused", "retired", "stale-baseline", "proposed"]).toContain(t.state);
      expect(t.holders.length).toBe(t.active);
    }
    expect(b.tasks.map((t) => t.id)).toEqual(expect.arrayContaining([1, 2, 3, 4, 5].map(tid)));
    expect(b.tasks.some((t) => t.id === tid(101))).toBe(false);
    // The full data export still lists every task.
    expect(buildSnapshot(large.ctx, 0, { allTasks: true }).tasks.length).toBe(b.tasks.length + 3_000);
  });

  it("a backlog task that is closed is listed again with its state", () => {
    const env = withBacklog(3);
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id = ?").run(tid(101));
    expect(buildSnapshot(env.ctx).tasks.find((t) => t.id === tid(101))).toMatchObject({ state: "retired" });
    expect(statusObject(env.ctx).task_window).toMatchObject({ backlog: 2 });
  });

  it("the public queue counts what is on offer, not the backlog", () => {
    const env = withBacklog(50);
    expect(queueSnapshot(env.ctx).kinds.find((k) => k.kind === "lead-research")).toMatchObject({ open_tasks: 5, open_slots: 5 });
  });
});

describe("the question pool that the refill rule counts (ADR 0040)", () => {
  const replenishOn = (p: Policy): Policy => {
    (p.dispatch as Record<string, unknown>).replenish = { ...(p.dispatch as Record<string, any>).replenish, enabled: true, low_water: 10, target: 20, check_interval_seconds: 60 };
    return p;
  };

  it("is the active questions that can be issued plus the whole backlog", async () => {
    const env = makeEnv({ policy: replenishOn(windowOn({ refill_below: 0 })) });
    clear(env);
    for (let n = 1; n <= 5; n++) question(env, n);
    for (let n = 1; n <= 40; n++) question(env, 100 + n, { backlog: 1 });
    expect(issuableQuestions(env.ctx)).toBe(45);
    expect(issuableQuestions(env.ctx, 20)).toBe(20);
    expect((await claim(env, await contributor(env, 9_700_100), tid(1))).status).toBe(200);
    expect(issuableQuestions(env.ctx)).toBe(44); // a held question is not in the pool; the backlog still is
    // Four active questions can be issued: counted alone that is below low_water (10) and the rule would open
    // sourcing tasks while forty questions wait. With the backlog the pool is at the target and nothing is opened.
    expect(windowOnOffer(env.ctx)).toBeLessThan(10);
    const r = replenish(env.ctx, "replenish-test", { force: true });
    expect(r.pool).toBe(20);
    expect(r.opened).toEqual([]);
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM tasks WHERE subject LIKE '%#sourcing'")?.n).toBe(0);
  });

  it("reads the active rows only: the backlog is counted from its index", () => {
    const env = makeEnv({ policy: replenishOn(windowOn({ refill_below: 0 })) });
    clear(env);
    for (let n = 1; n <= 5; n++) question(env, n);
    for (let n = 1; n <= 400; n++) question(env, 100 + n, { backlog: 1 });
    const w = watch(env.ctx.db);
    expect(issuableQuestions(env.ctx)).toBe(405);
    w.stop();
    expect(w.log.filter((e) => /^SELECT \* FROM tasks/.test(e.sql)).reduce((s, e) => s + e.rows, 0)).toBe(5);
  });

  it("with the window off the count is unchanged: every open question, one by one", () => {
    const env = makeEnv({ policy: replenishOn(windowOff()) });
    clear(env);
    for (let n = 1; n <= 30; n++) question(env, n);
    expect(issuableQuestions(env.ctx)).toBe(30);
  });
});

describe("scale: 12,000 open questions", () => {
  const fill = (env: TestEnv, count: number): void => {
    clear(env);
    const stmt = env.ctx.db.prepare(
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, flagged, imported_at)
       VALUES (?, 'lead-research', 'Question', 'Scope', 1, ?, 'R0', '[]', 'general', 'T1', '["none"]', 1, 0, ?, 'by-outcome', 'd', 'open', 0, '2026-12-01T00:00:00.000Z', 0, '2026-12-01T00:00:00.000Z')`);
    env.ctx.db.exec("BEGIN");
    for (let i = 1; i <= count; i++) stmt.run(tid(i), JSON.stringify([`SPC-area-${i % 40}`]), 66 + (i % 5));
    env.ctx.db.exec("COMMIT");
  };
  /** Rows of the tasks table handed to the API by one next-task call, the sweep it runs included. */
  const nextTaskRows = async (env: TestEnv, person: number): Promise<{ rows: number; statements: number; dispatch: number }> => {
    const token = await contributor(env, person);
    env.clock.advance(16_000); // past the window's check interval, so the call pays for the check too
    const w = watch(env.ctx.db);
    const res = await next(env, token);
    w.stop();
    expect(res.status).toBe(200);
    return { rows: w.taskRows(), statements: w.log.length, dispatch: w.log.filter((e) => e.sql === DISPATCH_SQL_ACTIVE || e.sql === DISPATCH_SQL_ALL).reduce((s, e) => s + e.rows, 0) };
  };

  it("bounds the task rows one next-task call reads by the window, not by the queue", async () => {
    const on = makeEnv(); // the shipped policy: 500 on offer, refill below 300
    fill(on, 12_000);
    expect(check(on)).toMatchObject({ on_offer: 12_000, demoted: 11_500 });
    expect(statusObject(on.ctx).task_window).toMatchObject({ on_offer: 500, active: 500, backlog: 11_500 });
    const withWindow = await nextTaskRows(on, 9_700_200);

    const offPolicy = structuredClone(POLICY) as Policy;
    ((offPolicy.dispatch as Record<string, any>).active_window as Record<string, unknown>).enabled = false;
    const off = makeEnv({ policy: offPolicy });
    fill(off, 12_000);
    const without = await nextTaskRows(off, 9_700_201);

    // Without the window the dispatcher is handed every open task on every call.
    expect(without.dispatch).toBe(12_000);
    expect(without.rows).toBeGreaterThanOrEqual(12_000);
    // With it: the 500 active rows for the dispatcher, and at most as many again for the window's own check.
    expect(withWindow.dispatch).toBe(500);
    expect(withWindow.rows).toBeLessThanOrEqual(2 * 500 + 10);
    // The number of statements does not depend on the queue either.
    expect(withWindow.statements).toBeLessThanOrEqual(without.statements + 5);
    console.info(`next-task at 12,000 open questions: task rows read ${without.rows} without the window, ${withWindow.rows} with it; dispatcher rows ${without.dispatch} -> ${withWindow.dispatch}; statements ${without.statements} -> ${withWindow.statements}`);

    // Twice the backlog, same work.
    const larger = makeEnv();
    fill(larger, 24_000);
    check(larger);
    const twice = await nextTaskRows(larger, 9_700_202);
    expect(twice.rows).toBe(withWindow.rows);
    expect(twice.dispatch).toBe(500);
  });

  it("the snapshot at 12,000 open questions lists the active ones", () => {
    const env = makeEnv();
    fill(env, 12_000);
    check(env);
    const snap = buildSnapshot(env.ctx);
    expect(snap.tasks.filter((t) => t.state === "open" && t.id.startsWith("TASK-")).length).toBe(500);
    expect(snap.tasks.length).toBeLessThan(600);
    expect(snap.status.task_window).toMatchObject({ backlog: 11_500 });
  });
});
