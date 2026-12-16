// Regression tests for the effect/sql migration of api/src/tasks.ts.
// Verifies runSqlRead spy-safety & SELECT-only routing, runSqlSync writes inside db.tx (no nested savepoints),
// sql.in parameterized queries, ERR_OUT_OF_RANGE rollback in answeredOrPendingTaskIds, deriveCtx single person read,
// counter repair & collision re-id/retask, review history null bindings, and zero SQL/params in diagnostic logs.
import { GENERATED_TASK_ID_FLOOR } from "@shrincs/checker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import { all, get, tx } from "../src/db.ts";
import { questionScopeOf } from "../src/question-match.ts";
import {
  ESCALATION_SUFFIX,
  answerOf,
  answeredDuplicateIndex,
  answeredOrPendingTaskIds,
  allSlotCounts,
  bumpCounter,
  closedEscalations,
  deriveCtx,
  deriveCtxWithoutDesignations,
  ensureSynthetic,
  hasPendingAnswer,
  importRepo,
  markMatched,
  mergedSlots,
  nextId,
  recordReviewHistory,
  repairTaskCounters,
  slotCounts,
  taskPublic,
  taskRow,
  withheld,
  withheldSets,
  type TaskRow,
} from "../src/tasks.ts";
import { iso } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

afterEach(() => vi.restoreAllMocks());

describe("tasks.ts effect/sql migration", () => {
  it("keeps pure SELECTs spy-safe via runSqlRead and avoids nested SAVEPOINTs in writes", () => {
    const { ctx } = makeEnv();
    const { db } = ctx;
    const prepared: string[] = [];
    const orig = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      prepared.push(sql);
      return orig(sql);
    });

    const t = taskRow(ctx, "TASK-000001");
    expect(t?.id).toBe("TASK-000001");
    expect(slotCounts(ctx, "TASK-000001")).toEqual({ active: 0, fulfilled: 0 });
    expect(allSlotCounts(ctx).size).toBe(0);
    expect(mergedSlots(ctx, "TASK-000001")).toBe(0);

    // Every read went through db.prepare (runSqlRead bypasses LRU cache when spied on).
    expect(prepared.some((s) => /SELECT \* FROM tasks WHERE id = \?/i.test(s))).toBe(true);
    expect(prepared.some((s) => /FROM leases WHERE task = \?/i.test(s))).toBe(true);
    expect(prepared.some((s) => /\bSAVEPOINT\b/i.test(s))).toBe(false);

    // Writes inside tx remain synchronous and create no nested savepoints.
    tx(db, () => {
      ensureSynthetic(ctx, {
        kind: "finding-review",
        subject: "FND-9001",
        round: 1,
        title: "Review FND-9001 (round 1)",
        slots: 2,
        badgeSlots: 0,
        minTier: "T1",
        track: "general",
        authors: [101],
        severity: null,
        targets: ["FND-9001"],
        baseline: "R0",
        immediate: true,
      }, "req-synth-1", "system:test");
    });
    expect(prepared.some((s) => /\bSAVEPOINT\b/i.test(s))).toBe(false);
    const created = get<TaskRow>(db, "SELECT * FROM tasks WHERE subject = 'FND-9001'");
    expect(created).toBeDefined();
    expect(created?.subject_severity).toBeNull();
  });

  it("propagates RangeError ERR_OUT_OF_RANGE from answeredOrPendingTaskIds and rolls back tx", () => {
    const { ctx } = makeEnv();
    const { db } = ctx;
    db.exec(`
      INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
        expires_at, hard_deadline, state, last_checkpoint_at)
      VALUES ('L-SAFE', 'TASK-000001', 1, 42, 'lead-research', '{}', '', '', '', '', 'fulfilled', '');
      INSERT INTO prs (pr, author, state, updated_at) VALUES (501, 42, 'closed', '');
      INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
      VALUES ('L-SAFE', 501, '', '', '', 9007199254740992, '');
    `);

    let caught: unknown;
    try {
      tx(db, () => {
        db.exec("UPDATE prs SET state = 'open' WHERE pr = 501");
        answeredOrPendingTaskIds(ctx);
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(RangeError);
    expect(String(caught)).toMatch(/9007199254740992/);
    // Rollback restored PR state to 'closed'.
    expect(get<{ state: string }>(db, "SELECT state FROM prs WHERE pr = 501")?.state).toBe("closed");
    expect([...answeredOrPendingTaskIds(ctx).pending]).toEqual([]);
  });

  it("preserves single person read per reviewer and activeReviewLeases in deriveCtx", () => {
    const { ctx } = makeEnv();
    const { db } = ctx;
    const now = iso(ctx.now());
    db.prepare("INSERT INTO people(id,login,created_at,tier,updated_at) VALUES (8001,'rev',?,'T2',?)").run(now, now);
    ensureSynthetic(ctx, {
      kind: "finding-review",
      subject: "FND-8001",
      round: 1,
      title: "Review FND-8001",
      slots: 2,
      badgeSlots: 0,
      minTier: "T1",
      track: "general",
      authors: [1],
      severity: "low",
      targets: ["FND-8001"],
      baseline: "R0",
      immediate: true,
    }, "req-der-1", "system:test");
    const taskId = get<{ id: string }>(db, "SELECT id FROM tasks WHERE subject = 'FND-8001'")!.id;
    db.prepare(
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
       VALUES ('L-ACT', ?, 1, 8001, 'finding-review', '{}', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'active', ?)`,
    ).run(taskId, now, now, now);

    for (const build of [deriveCtx, deriveCtxWithoutDesignations]) {
      const dctx = build(ctx);
      const spy = vi.spyOn(db, "prepare");
      try {
        expect(dctx.people(8001)).toEqual({ tier: "T2", badge: false, conflicted: false });
        expect(spy.mock.calls.filter(([s]) => /\bFROM people\b/i.test(s))).toHaveLength(1);
        expect(dctx.activeReviewLeases?.("FND-8001")).toBe(1);
        expect(dctx.activeReviewLeases?.("FND-MISSING")).toBe(0);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("handles counters, repairTaskCounters, and sql.in queries across answerOf/withheld/answeredDuplicateIndex", () => {
    const { ctx } = makeEnv();
    const { db } = ctx;
    const now = iso(ctx.now());

    // Counter bump & repair above generated floor.
    bumpCounter(ctx, "TASK", GENERATED_TASK_ID_FLOOR + 10);
    db.prepare("UPDATE counters SET next = ? WHERE prefix = 'TASK'").run(GENERATED_TASK_ID_FLOOR + 50);
    repairTaskCounters(ctx);
    const id = nextId(ctx, "TASK");
    expect(id).toMatch(/^TASK-0000/);

    // Set up merged PRs and open PRs on a lead-research task to exercise answerOf, hasPendingAnswer, withheld, withheldSets, and answeredDuplicateIndex.
    db.prepare(
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, points_basis, deliverable, base_state, synthetic, available_at, imported_at)
       VALUES ('TASK-000901', 'lead-research', 'Verify WOTS chain boundary length', 'scope', 1, 'general', 'T1', 2, 'by-outcome', '', 'open', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
       VALUES ('L-ANS-1', 'TASK-000901', 1, 77, 'lead-research', '{}', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'fulfilled', ?)`,
    ).run(now, now, now);
    db.prepare("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (901, 77, 'merged', 'L-ANS-1', ?)").run(now);
    db.prepare(
      "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at) VALUES ('L-ANS-1', 901, 'https://example/901', 'h', ?, 1, NULL, ?)",
    ).run(now, now);

    const task = taskRow(ctx, "TASK-000901")!;
    const ans = answerOf(ctx, task);
    expect(ans).toEqual({ records: [], leases: ["L-ANS-1"], merged_at: now });
    expect(hasPendingAnswer(ctx, task)).toBe(false);
    expect(withheld(ctx, task)).toBe("answered");

    const sets = withheldSets(ctx);
    expect(sets.answered.has("TASK-000901")).toBe(true);

    // answeredDuplicateIndex queries DB via json_each + sql.in(strictKinds) for synthetic answered task.
    const dupIdx = answeredDuplicateIndex(ctx, ["lead-research"], new Set(["TASK-000901"]));
    expect(dupIdx.get("lead-research")?.matchQuestion(["Verify WOTS chain boundary length"], questionScopeOf(task))?.id).toBe("TASK-000901");

    // taskPublic without preloaded occupancy reads live counts and holders via runSqlRead.
    const pub = taskPublic(ctx, task);
    expect(pub.id).toBe("TASK-000901");
    expect(pub.fulfilled).toBe(1);
    expect(pub.active).toBe(0);
  });

  it("moves collided generated tasks across all referencing tables and repairs in-place takeovers with sql.in", () => {
    const { ctx } = makeEnv();
    const { db } = ctx;
    const now = iso(ctx.now());

    // Simulate a generated task sitting on TASK-000001 (which is in the repo) along with leases, notes, implementer_entries, and misalignments.
    tx(db, () => {
      db.prepare("UPDATE tasks SET synthetic = 1, kind = 'finding-review', subject = 'FND-COLLIDE', subject_round = 1 WHERE id = 'TASK-000001'").run();
      db.prepare(
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
         VALUES ('L-COL-1', 'TASK-000001', 1, 50, 'finding-review', '{}', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'active', ?)`,
      ).run(now, now, now);
      db.prepare(
        "INSERT INTO notes (lease, task, author, type, content, at) VALUES ('L-COL-1', 'TASK-000001', 50, 'progress', 'note', ?)",
      ).run(now);
      db.prepare(
        `INSERT INTO implementer_entries (id, kind, subject, author, version, body, round_task, at)
         VALUES ('IMN-000001', 'second-look', 'FND-COLLIDE', 50, 1, 'body', 'TASK-000001', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO misalignments (id, grv_id, mission_lease, proposer, title, proposal, task_id, state, created_at)
         VALUES ('MIS-000001', 'GRV-000001', 'GML-1', 50, 'title', 'prop', 'TASK-000001', 'open', ?)`,
      ).run(now);
    });

    importRepo(ctx, "req-reimport-collide", "system:test");

    const reidAudit = allAudit(db).find((a) => a.op === "task.reid" && a.object === "TASK-000001");
    expect(reidAudit).toBeDefined();
    const movedTo = (reidAudit!.data as { to: string }).to;
    expect(movedTo).not.toBe("TASK-000001");
    expect(get<{ task: string }>(db, "SELECT task FROM leases WHERE id = 'L-COL-1'")?.task).toBe(movedTo);
    expect(get<{ task: string }>(db, "SELECT task FROM notes WHERE lease = 'L-COL-1'")?.task).toBe(movedTo);
    expect(get<{ round_task: string }>(db, "SELECT round_task FROM implementer_entries WHERE id = 'IMN-000001'")?.round_task).toBe(movedTo);
    expect(get<{ task_id: string }>(db, "SELECT task_id FROM misalignments WHERE id = 'MIS-000001'")?.task_id).toBe(movedTo);
  });

  it("writes review_history with null matched via runSqlSync and updates unmatched rows via markMatched", () => {
    const { ctx } = makeEnv();
    const { db } = ctx;
    const now = iso(ctx.now());

    recordReviewHistory(ctx, 10, [10, 20, 30], "FND-0001", now, "repo");
    // Self-review (10 -> 10) is ignored; idempotent on repeat.
    recordReviewHistory(ctx, 10, [20], "FND-0001", now, "repo");

    const rows = all<{ reviewer: number; author: number; matched: number | null }>(
      db,
      "SELECT reviewer, author, matched FROM review_history WHERE subject = 'FND-0001' ORDER BY author",
    );
    expect(rows).toEqual([
      { reviewer: 10, author: 20, matched: null },
      { reviewer: 10, author: 30, matched: null },
    ]);

    markMatched(ctx, "FND-0001", "support", [{ reviewer: 10, verdict: "valid" }]);
    // Second call with different side must not overwrite already-set matched.
    markMatched(ctx, "FND-0001", "refute", [{ reviewer: 10, verdict: "valid" }]);

    const updated = all<{ author: number; matched: number | null }>(
      db,
      "SELECT author, matched FROM review_history WHERE subject = 'FND-0001' ORDER BY author",
    );
    expect(updated).toEqual([
      { author: 20, matched: 1 },
      { author: 30, matched: 1 },
    ]);
  });

  it("returns closedEscalations cleanly and logs no SQL or bind params on read failure", async () => {
    const diagnostics = fakeSqliteDiagnostics();
    const { ctx } = makeEnv({ sqliteDiagnostics: diagnostics });
    const { db } = ctx;
    expect(closedEscalations(ctx)).toEqual([]);

    const secretTaskId = "SECRET-TASK-TOKEN-99999";
    const warnSpy = diagnostics.warn;
    const prepareSpy = vi.spyOn(db, "prepare").mockImplementationOnce(() => {
      throw new Error(`simulated failure mentioning ${secretTaskId}`);
    });
    try {
      expect(() => taskRow(ctx, secretTaskId)).toThrow();
    } finally {
      prepareSpy.mockRestore();
    }
    // Flush deferred diagnostic microtask.
    await Promise.resolve();
    for (const call of warnSpy.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain(secretTaskId);
      expect(serialized).not.toContain("SELECT * FROM tasks");
    }
    // Also verify escalation suffix constant is used cleanly.
    expect(ESCALATION_SUFFIX).toBe("#escalation");
  });
});
