// Regression tests for the effect/sql migration of api/src/replenish.ts and api/src/window.ts.
// Verifies INDEXED BY query plans, parameterized bindings (sql.in / static branches), synchronous db.tx / savepoint
// atomicity (no nested sql.withTransaction), write change counts, error identity, and diagnostic redaction.
import type { Policy } from "@shrincs/checker";
import { loadRepo } from "@shrincs/checker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import { all, get, openDb, run, tx, type Db } from "../src/db.ts";
import {
  QUESTION_BATCH_EVENT,
  SOURCING_COMPLETE,
  SOURCING_EXHAUSTED,
  SOURCING_SUFFIX,
  afterSourcedQuestion,
  issuableQuestions,
  replenish,
  restoreSourcingTask,
  settleSourcingPay,
  sourcedDuplicateOf,
  sourcedUnderLease,
  sourcedUnderTask,
  sourcingDone,
  sourcingLeaseFor,
  sourcingProgress,
  sourcingRefusal,
} from "../src/replenish.ts";
import { importRepo, taskRow, type TaskRow } from "../src/tasks.ts";
import { ApiError } from "../src/util.ts";
import {
  BACKLOG_COUNT_SQL,
  PROMOTION_POOL_SQL,
  WINDOW_PROMOTE,
  WINDOW_RELEASE,
  WINDOW_TRIM,
  backlogCount,
  refillWindow,
  replayPlacement,
  replayWindow,
  taskWindow,
  windowOnOffer,
  windowStatus,
} from "../src/window.ts";
import { AGENT, FIXTURE, POLICY, makeEnv, type TestEnv } from "./helpers.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

afterEach(() => vi.restoreAllMocks());

function windowPolicyOn(over: Record<string, unknown> = {}): Policy {
  const p = structuredClone(POLICY) as Policy;
  (p.dispatch as Record<string, unknown>).active_window = {
    enabled: true,
    size: 4,
    refill_below: 2,
    kinds: ["lead-research"],
    check_interval_seconds: 15,
    ...over,
  };
  return p;
}

function replenishPolicyOn(over: Record<string, unknown> = {}): Policy {
  const p = structuredClone(POLICY) as Policy;
  (p.dispatch as Record<string, unknown>).replenish = {
    enabled: true,
    low_water: 3,
    target: 6,
    questions_per_task: 2,
    max_open_sourcing_tasks: 2,
    per_person_concurrent: 1,
    per_person_tasks_per_day: 2,
    priority: 96,
    area_pool: 2,
    area_kinds: ["SPC", "COD"],
    min_area_lines: 5,
    close_after_declined: 2,
    check_interval_seconds: 60,
    recycle_productive_areas: false,
    ...over,
  };
  return p;
}

function seedTask(
  db: Db,
  id: string,
  opts: {
    kind?: string;
    backlog?: 0 | 1;
    base_state?: string;
    priority?: number;
    available_at?: string;
    targets?: string[];
    synthetic?: 0 | 1;
    subject?: string | null;
    subject_round?: number | null;
    slots?: number;
    title?: string;
  } = {},
): void {
  run(
    db,
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, path, imported_at, backlog)
     VALUES (?, ?, ?, 'Scope', 1, ?, 'R0', '[]', 'general', 'T1', '["none"]', ?, 0, ?, 'by-outcome', 'd', ?, ?, ?, ?, '[]', ?, 0, NULL, '2026-12-01T00:00:00.000Z', ?)`,
    id,
    opts.kind ?? "lead-research",
    opts.title ?? `Title ${id}`,
    JSON.stringify(opts.targets ?? ["SPC-a"]),
    opts.slots ?? 1,
    opts.priority ?? 66,
    opts.base_state ?? "open",
    opts.synthetic ?? 0,
    opts.subject ?? null,
    opts.subject_round ?? null,
    opts.available_at ?? "2026-12-01T00:00:00.000Z",
    opts.backlog ?? 0,
  );
}

function seedLease(
  db: Db,
  id: string,
  taskId: string,
  holder: number,
  opts: { state?: string; release_reason?: string | null; issued_at?: string } = {},
): void {
  const issuedAt = opts.issued_at ?? "2026-12-13T10:00:00.000Z";
  run(
    db,
    `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, last_checkpoint_at)
     VALUES (?, ?, 1, ?, 'lead-research', ?, ?, ?, '2026-12-13T12:00:00.000Z', '2026-12-13T14:00:00.000Z', ?, ?, ?)`,
    id,
    taskId,
    holder,
    JSON.stringify(AGENT),
    issuedAt,
    issuedAt,
    opts.state ?? "active",
    opts.release_reason ?? null,
    issuedAt,
  );
}

function seedSourcedQuestion(db: Db, id: string, leaseId: string, at: string, body = "Question title\n\nQuestion body?"): void {
  run(
    db,
    `INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, at)
     VALUES (?, 'question', ?, 1, 1, ?, 'SPC-a', ?)`,
    id,
    `sourcing:${leaseId}`,
    body,
    at,
  );
}

function capturePrepared(db: Db): { statements: Array<{ sql: string; params: unknown[] }>; stop(): void } {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const original = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const stmt = original(sql);
    const origAll = stmt.all.bind(stmt);
    const origRun = stmt.run.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    (stmt as any).all = (...params: unknown[]) => {
      statements.push({ sql, params });
      return origAll(...(params as any));
    };
    (stmt as any).run = (...params: unknown[]) => {
      statements.push({ sql, params });
      return origRun(...(params as any));
    };
    (stmt as any).get = (...params: unknown[]) => {
      statements.push({ sql, params });
      return origGet(...(params as any));
    };
    return stmt;
  });
  return {
    statements,
    stop: () => vi.restoreAllMocks(),
  };
}

function explain(db: Db, sql: string, params: unknown[]): string {
  return all<{ detail: string }>(db, `EXPLAIN QUERY PLAN ${sql}`, ...(params as any)).map((r) => r.detail).join(" | ");
}

function clearFixtureTasks(env: TestEnv): void {
  run(env.ctx.db, "UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'");
}

describe("window.ts effect/sql migration", () => {
  it("preserves INDEXED BY plans, exact PROMOTION_POOL_SQL text, and parameterized bindings", () => {
    const env = makeEnv({ policy: windowPolicyOn({ size: 4, refill_below: 2 }) });
    clearFixtureTasks(env);
    seedTask(env.ctx.db, "TASK-800001", { backlog: 0, area: "SPC-a" } as any);
    for (let i = 2; i <= 10; i++) {
      seedTask(env.ctx.db, `TASK-80000${i}`, {
        backlog: 1,
        priority: 70 + i,
        available_at: `2026-12-01T00:0${i % 10}:00.000Z`,
        targets: [`SPC-${"abc"[i % 3]}`],
      });
    }

    const cap = capturePrepared(env.ctx.db);
    const status = windowStatus(env.ctx);
    const countAll = backlogCount(env.ctx);
    const countKinds = backlogCount(env.ctx, ["lead-research", "area-review"]);
    const res = refillWindow(env.ctx, "req-plan-check", { force: true });
    cap.stop();

    expect(status).toEqual({
      enabled: true,
      size: 4,
      refill_below: 2,
      kinds: ["lead-research"],
      on_offer: 1,
      active: 1,
      backlog: 9,
    });
    expect(countAll).toBe(9);
    expect(countKinds).toBe(9);
    expect(res.promoted).toHaveLength(3);

    // Every statement must keep suffix patterns parameterized (no '#sourcing' or '#misalignment' literal in SQL).
    const taskStatements = cap.statements.filter((s) => /\bFROM tasks\b|\bUPDATE tasks\b/.test(s.sql));
    expect(taskStatements.length).toBeGreaterThan(0);
    for (const s of taskStatements) {
      expect(s.sql).not.toContain("#sourcing");
      expect(s.sql).not.toContain("#misalignment");
    }

    // Exact PROMOTION_POOL_SQL string match + index plan without TEMP B-TREE.
    const promoStmt = cap.statements.find((s) => s.sql === PROMOTION_POOL_SQL);
    expect(promoStmt).toBeDefined();
    const promoPlan = explain(env.ctx.db, promoStmt!.sql, promoStmt!.params);
    expect(promoPlan).toMatch(/USING INDEX tasks_backlog_order/);
    expect(promoPlan).not.toMatch(/TEMP B-TREE/);

    // Covering index for backlogCount (both unfiltered and filtered via sql.in).
    const unfilteredBacklog = cap.statements.find((s) => s.sql === BACKLOG_COUNT_SQL);
    expect(unfilteredBacklog).toBeDefined();
    expect(explain(env.ctx.db, unfilteredBacklog!.sql, unfilteredBacklog!.params)).toMatch(/USING COVERING INDEX tasks_backlog_kind/);

    const filteredBacklog = cap.statements.find((s) => s.sql.includes("tasks_backlog_kind") && s.sql.includes("kind IN (?,?)"));
    expect(filteredBacklog).toBeDefined();
    expect(filteredBacklog!.params).toEqual(["lead-research", "area-review"]);
    expect(explain(env.ctx.db, filteredBacklog!.sql, filteredBacklog!.params)).toMatch(/USING COVERING INDEX tasks_backlog_kind/);

    // Active window reads must use tasks_active_available (no full table scan).
    const activeStmts = cap.statements.filter((s) => s.sql.includes("INDEXED BY tasks_active_available"));
    expect(activeStmts.length).toBeGreaterThanOrEqual(3);
    for (const s of activeStmts) {
      const p = explain(env.ctx.db, s.sql, s.params);
      expect(p).toMatch(/USING INDEX tasks_active_available/);
      expect(p).not.toMatch(/\bSCAN tasks\b/);
    }
  });

  it("handles empty kinds arrays safely via sql.in and static branches, and returns exact release/demote counts", () => {
    const env = makeEnv({ policy: windowPolicyOn({ size: 2, refill_below: 1, kinds: [] }) });
    clearFixtureTasks(env);
    seedTask(env.ctx.db, "TASK-801001", { kind: "lead-research", backlog: 1 });
    seedTask(env.ctx.db, "TASK-801002", { kind: "area-review", backlog: 1 });

    // Empty kinds in backlogCount takes the unfiltered branch; empty pol.kinds in windowOnOffer compiles sql.in([]) safely.
    expect(backlogCount(env.ctx, [])).toBe(2);
    expect(windowOnOffer(env.ctx, { ...taskWindow(env.ctx), enabled: true, kinds: [] })).toBe(0);
    expect(windowStatus(env.ctx)).toBeUndefined(); // windowPolicy disables the window when kinds is empty

    // Refill with kinds: ["lead-research"] releases only non-listed kind ("area-review").
    env.ctx.policy = windowPolicyOn({ size: 2, refill_below: 1, kinds: ["lead-research"] });
    const r1 = refillWindow(env.ctx, "req-kinds-shrink", { force: true });
    expect(r1.released).toBe(1);
    expect(taskRow(env.ctx, "TASK-801002")?.backlog).toBe(0);
    expect(taskRow(env.ctx, "TASK-801001")?.backlog).toBe(0); // also promoted because on_offer was 0 < 1

    // Turning the window off releases remaining backlog tasks and writes one window.release entry.
    seedTask(env.ctx.db, "TASK-801003", { kind: "lead-research", backlog: 1 });
    seedTask(env.ctx.db, "TASK-801004", { kind: "lead-research", backlog: 1 });
    env.ctx.policy = windowPolicyOn({ enabled: false });
    const rOff = refillWindow(env.ctx, "req-window-off", { force: true });
    expect(rOff.released).toBe(2);
    expect(backlogCount(env.ctx)).toBe(0);
    expect(allAudit(env.ctx.db).filter((e) => e.op === WINDOW_RELEASE && e.reason === "window-off")).toHaveLength(1);
  });

  it("rolls back refillWindow, replayWindow, and replayPlacement atomically inside an outer db.tx without nested sql.withTransaction", () => {
    const env = makeEnv({ policy: windowPolicyOn({ size: 2, refill_below: 1 }) });
    clearFixtureTasks(env);
    for (let i = 1; i <= 7; i++) {
      seedTask(env.ctx.db, `TASK-80200${i}`, { backlog: 0, targets: [`SPC-${"abc"[i % 3]}`] });
    }
    // Sourcing and misalignment tasks must never be demoted during trim.
    seedTask(env.ctx.db, "TASK-802098", { backlog: 0, synthetic: 1, subject: "SPC-a#sourcing", subject_round: 1 });
    seedTask(env.ctx.db, "TASK-802099", { backlog: 0, synthetic: 1, subject: "GRV-000001#misalignment", subject_round: 1 });

    const execSpy = vi.spyOn(env.ctx.db, "exec");
    expect(() =>
      tx(env.ctx.db, () => {
        const res = refillWindow(env.ctx, "req-rollback-trim", { force: true });
        expect(res.demoted).toBe(5);
        expect(taskRow(env.ctx, "TASK-802098")?.backlog).toBe(0);
        expect(taskRow(env.ctx, "TASK-802099")?.backlog).toBe(0);
        throw new Error("abort-outer-tx");
      }),
    ).toThrow("abort-outer-tx");

    // Unified Effect SQL transaction control issued BEGIN IMMEDIATE and rolled back the outer tx.
    const execCalls = execSpy.mock.calls.map((c) => String(c[0]));
    expect(execCalls.some((s) => s.includes("BEGIN IMMEDIATE"))).toBe(true);
    expect(execCalls.some((s) => s.includes("ROLLBACK"))).toBe(true);

    // Every demotion and audit entry rolled back cleanly.
    expect(backlogCount(env.ctx)).toBe(0);
    expect(allAudit(env.ctx.db).filter((e) => e.op === WINDOW_TRIM)).toHaveLength(0);

    // Verify replayPlacement and replayWindow mutations also participate in outer db.tx rollback.
    expect(() =>
      tx(env.ctx.db, () => {
        expect(replayPlacement(env.ctx, { op: "task.import", object: "TASK-802001", data: { backlog: true } } as any)).toBe(true);
        expect(taskRow(env.ctx, "TASK-802001")?.backlog).toBe(1);
        expect(replayWindow(env.ctx, { op: WINDOW_PROMOTE, object: "task-window", data: { tasks: ["TASK-802001"] } } as any)).toBe(true);
        expect(taskRow(env.ctx, "TASK-802001")?.backlog).toBe(0);
        expect(replayWindow(env.ctx, { op: WINDOW_TRIM, object: "task-window", data: { kinds: ["lead-research"], kept: ["TASK-802001"] } } as any)).toBe(true);
        expect(backlogCount(env.ctx)).toBe(6);
        throw new Error("abort-replay-tx");
      }),
    ).toThrow("abort-replay-tx");
    expect(backlogCount(env.ctx)).toBe(0);
  });
});

describe("replenish.ts effect/sql migration", () => {
  it("parameterizes sourcing suffixes, prefixes, and IN clauses across reads and writes", () => {
    const env = makeEnv({ policy: replenishPolicyOn() });
    const repo = loadRepo(FIXTURE);
    importRepo(env.ctx, "import-init", "system:import", repo);
    clearFixtureTasks(env);

    seedTask(env.ctx.db, "TASK-810001", { synthetic: 1, subject: `SPC-a${SOURCING_SUFFIX}`, subject_round: 1, slots: 1 });
    seedLease(env.ctx.db, "LSE-810001", "TASK-810001", 101, { state: "active", issued_at: "2026-12-13T08:00:00.000Z" });
    seedSourcedQuestion(env.ctx.db, "ASK-810001", "LSE-810001", "2026-12-13T08:05:00.000Z", "Unique question title\n\nUnique body about state counters?");

    const cap = capturePrepared(env.ctx.db);
    expect(sourcedUnderTask(env.ctx, "TASK-810001")).toBe(1);
    expect(sourcedUnderLease(env.ctx, "LSE-810001")).toBe(1);
    expect(sourcingProgress(env.ctx, "LSE-810001")).toEqual(["2026-12-13T08:05:00.000Z"]);
    expect(issuableQuestions(env.ctx)).toBe(0);
    expect(sourcingRefusal(env.ctx, 101, taskRow(env.ctx, "TASK-810001") as TaskRow)).toBe("sourcing:concurrent-cap");
    expect(sourcedDuplicateOf(env.ctx, "Unique question title", "Something else")).toBe("ASK-810001");
    cap.stop();

    for (const s of cap.statements) {
      expect(s.sql).not.toContain("#sourcing");
      expect(s.sql).not.toContain("sourcing:");
      expect(s.sql).not.toContain(QUESTION_BATCH_EVENT);
    }
  });

  it("preserves ApiError identity in sourcingLeaseFor/sourcingDone and atomic rollback on outer tx abort", () => {
    const env = makeEnv({ policy: replenishPolicyOn({ questions_per_task: 2 }) });
    clearFixtureTasks(env);
    seedTask(env.ctx.db, "TASK-820001", { synthetic: 1, subject: `SPC-a${SOURCING_SUFFIX}`, subject_round: 1 });
    seedTask(env.ctx.db, "TASK-820002", { synthetic: 0, subject: null });
    seedLease(env.ctx.db, "LSE-820001", "TASK-820001", 201, { state: "active" });
    seedLease(env.ctx.db, "LSE-820002", "TASK-820002", 201, { state: "active" });
    seedLease(env.ctx.db, "LSE-820003", "TASK-820001", 201, { state: "released" });

    // Non-string leaseId -> 400 invalid-input
    expect(() => sourcingLeaseFor(env.ctx, 201, 123)).toThrow(ApiError);
    // Missing or wrong holder -> 404
    try {
      sourcingLeaseFor(env.ctx, 999, "LSE-820001");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).httpStatus).toBe(404);
    }
    // Non-sourcing lease -> 400
    expect(() => sourcingLeaseFor(env.ctx, 201, "LSE-820002")).toThrow(/not a question-sourcing lease/);
    // Non-active lease -> 400
    expect(() => sourcingLeaseFor(env.ctx, 201, "LSE-820003")).toThrow(/lease-released/);
    // sourcingDone with 0 accepted questions -> 409
    try {
      sourcingDone(env.ctx, 201, "LSE-820001", "req-empty-done");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).httpStatus).toBe(409);
    }

    // Add 1 question and verify rollback of sourcingDone inside an outer tx.
    seedSourcedQuestion(env.ctx.db, "ASK-820001", "LSE-820001", "2026-12-13T10:10:00.000Z");
    expect(() =>
      tx(env.ctx.db, () => {
        const res = sourcingDone(env.ctx, 201, "LSE-820001", "req-done-rollback");
        expect(res).toMatchObject({ lease: "LSE-820001", lease_state: "fulfilled", accepted_under_lease: 1 });
        throw new Error("abort-sourcing-done");
      }),
    ).toThrow("abort-sourcing-done");

    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM leases WHERE id = ?", "LSE-820001")?.state).toBe("active");
    expect(taskRow(env.ctx, "TASK-820001")?.base_state).toBe("open");
    expect(allAudit(env.ctx.db).filter((e) => e.op === "lease.fulfill")).toHaveLength(0);

    // Commit for real via afterSourcedQuestion when batch reaches questions_per_task (2).
    seedSourcedQuestion(env.ctx.db, "ASK-820002", "LSE-820001", "2026-12-13T10:11:00.000Z");
    const src = sourcingLeaseFor(env.ctx, 201, "LSE-820001");
    const done = tx(env.ctx.db, () => afterSourcedQuestion(env.ctx, src, "req-batch-full"));
    expect(done).toMatchObject({ lease_state: "fulfilled", accepted_under_task: 2, remaining: 0 });
    expect(taskRow(env.ctx, "TASK-820001")?.base_state).toBe("done");
    expect(allAudit(env.ctx.db).some((e) => e.op === "task.state" && e.reason === SOURCING_COMPLETE)).toBe(true);
    // Settling again is idempotent (already paid).
    expect(settleSourcingPay(env.ctx, "req-settle-again")).toBe(0);
  });

  it("closes declined sourcing tasks via sql.in, restores sourcing tasks idempotently, and never leaks SQL/params on error", async () => {
    const env = makeEnv({ policy: replenishPolicyOn({ close_after_declined: 2 }) });
    clearFixtureTasks(env);
    seedTask(env.ctx.db, "TASK-830001", { synthetic: 1, subject: `SPC-z${SOURCING_SUFFIX}`, subject_round: 1 });
    seedLease(env.ctx.db, "LSE-830001", "TASK-830001", 301, { state: "released", release_reason: "already-reported" });
    seedLease(env.ctx.db, "LSE-830002", "TASK-830001", 302, { state: "released", release_reason: "out-of-scope" });

    const r = replenish(env.ctx, "req-close-declined", { force: true });
    expect(r.closed).toContain("TASK-830001");
    expect(allAudit(env.ctx.db).some((e) => e.op === "task.state" && e.object === "TASK-830001" && e.reason === SOURCING_EXHAUSTED)).toBe(true);

    // restoreSourcingTask is idempotent when the task already exists, and restores when absent.
    restoreSourcingTask(env.ctx, "TASK-830001", { subject: `SPC-z${SOURCING_SUFFIX}`, round: 1 });
    restoreSourcingTask(env.ctx, "TASK-830099", { subject: `SPC-y${SOURCING_SUFFIX}`, round: 1, title: "Restored sourcing" });
    expect(taskRow(env.ctx, "TASK-830099")?.title).toBe("Restored sourcing");

    // Verify SQL error propagation & no SQL/params/secrets in deferred diagnostics.
    const brokenDb = openDb(":memory:");
    const warn = fakeSqliteDiagnostics(brokenDb).warn;
    const secretLeaseId = "LSE-TOP-SECRET-TOKEN-99999";
    brokenDb.close();
    const brokenCtx = { ...env.ctx, db: brokenDb };
    expect(() => sourcedUnderLease(brokenCtx, secretLeaseId)).toThrow();
    await Promise.resolve();
    for (const call of warn.mock.calls) {
      const rendered = JSON.stringify(call);
      expect(rendered).not.toContain(secretLeaseId);
      expect(rendered).not.toContain("SELECT");
      expect(rendered).not.toContain("implementer_entries WHERE");
    }
  });
});
