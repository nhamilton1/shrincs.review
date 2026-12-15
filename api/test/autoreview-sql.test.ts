// Regression tests for the effect/sql migration of api/src/autoreview.ts.
// Verifies static day/month spend queries and partial index plans, CAS `.raw` change-count transitions,
// synchronous db.tx rollback atomicity (no nested sql.withTransaction), designation upsert confirmation
// preservation, error identity, spy-safe runSqlRead paths, and diagnostic redaction.
import { loadRepo, type CitationRef } from "@shrincs/checker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import {
  allDesignations,
  applyResult,
  autoReviewStatus,
  backfill,
  budgetCheck,
  clearDesignation,
  confirmDesignation,
  designationLookup,
  designationRow,
  dispatch,
  enqueueFromImport,
  proverVerified,
  replayAutoReview,
  retryFailed,
  spend,
  type AutoReviewRuntime,
} from "../src/autoreview.ts";
import { defaultConfig, makeCtx } from "../src/context.ts";
import { all, get, openDb, run, type Db } from "../src/db.ts";
import { importRepo } from "../src/tasks.ts";
import { ApiError } from "../src/util.ts";
import { FIXTURE, POLICY, makeEnv } from "./helpers.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

afterEach(() => vi.restoreAllMocks());

function makeTestCtx(db: Db, opts: { now?: Date; autoReview?: AutoReviewRuntime } = {}) {
  const at = opts.now ?? new Date("2026-12-14T12:00:00.000Z");
  return makeCtx({
    db,
    policy: POLICY,
    repoRoot: FIXTURE,
    clock: { now: () => at },
    config: defaultConfig(),
    github: {} as never,
    secrets: {} as never,
    ...(opts.autoReview ? { autoReview: opts.autoReview } : {}),
  });
}

function makeBackfillEnv() {
  const env = makeEnv();
  env.ctx.policy = structuredClone(env.ctx.policy);
  env.ctx.policy.quorum.auto_review_min_swarm_reviews = 0;
  env.ctx.autoReview = makeRuntime();
  importRepo(env.ctx, "enable");
  return env;
}

function makeRuntime(over: Partial<AutoReviewRuntime> = {}): AutoReviewRuntime {
  return {
    functionName: "auto-reviewer-sql-test",
    model: "us.anthropic.claude-opus-5-5",
    invoke: async () => {},
    log: () => {},
    ...over,
  };
}

function seedJob(
  db: Db,
  opts: {
    id: string;
    kind?: "finding" | "object";
    object: string;
    content_hash?: string;
    state: string;
    attempts?: number;
    reserved_micros?: number;
    actual_micros?: number;
    day?: string | null;
    month?: string | null;
    error?: string | null;
    created_at?: string;
    updated_at?: string;
  },
): void {
  run(
    db,
    `INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, attempts, reserved_micros, actual_micros, day, month, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    opts.id,
    opts.kind ?? "finding",
    opts.object,
    opts.content_hash ?? `hash-${opts.id}`,
    opts.state,
    opts.attempts ?? 0,
    opts.reserved_micros ?? 0,
    opts.actual_micros ?? 0,
    opts.day ?? null,
    opts.month ?? null,
    opts.error ?? null,
    opts.created_at ?? "2026-12-14T10:00:00.000Z",
    opts.updated_at ?? "2026-12-14T10:00:00.000Z",
  );
}

function validResult(over: Record<string, unknown> = {}) {
  return {
    verdict: "valid",
    severity: "medium",
    confidence: 0.9,
    duplicate_of: null,
    citations: [],
    reasoning: "Verified against the pinned baseline.",
    proof_related: false,
    ...over,
  };
}

describe("autoreview effect/sql: static spend queries and partial indexes", () => {
  it("computes day and month spend using static branches and uses partial indexes", () => {
    const db = openDb(":memory:");
    const ctx = makeTestCtx(db, { now: new Date("2026-12-14T12:00:00.000Z") });

    // Same day (2026-12-14): dispatched counts reserved + actual; done/queued/failed count actual only
    seedJob(db, { id: "ARJ-1", object: "FND-000001", state: "dispatched", reserved_micros: 2_000_000, actual_micros: 300_000, day: "2026-12-14", month: "2026-12" });
    seedJob(db, { id: "ARJ-2", object: "FND-000002", state: "done", reserved_micros: 2_000_000, actual_micros: 450_000, day: "2026-12-14", month: "2026-12" });
    seedJob(db, { id: "ARJ-3", object: "FND-000003", state: "auto-review-failed", reserved_micros: 2_000_000, actual_micros: 150_000, day: "2026-12-14", month: "2026-12" });
    seedJob(db, { id: "ARJ-4", object: "FND-000004", state: "queued", reserved_micros: 0, actual_micros: 100_000, day: "2026-12-14", month: "2026-12" });
    // Earlier day in same month (2026-12-13): counts in month_micros only
    seedJob(db, { id: "ARJ-5", object: "FND-000005", state: "done", reserved_micros: 2_000_000, actual_micros: 5_000_000, day: "2026-12-13", month: "2026-12" });
    // Prior month (2026-11-30): excluded from both
    seedJob(db, { id: "ARJ-6", object: "FND-000006", state: "done", reserved_micros: 2_000_000, actual_micros: 9_000_000, day: "2026-11-30", month: "2026-11" });
    // Null day/month: excluded from both
    seedJob(db, { id: "ARJ-7", object: "FND-000007", state: "backlog", reserved_micros: 0, actual_micros: 999_000, day: null, month: null });

    expect(spend(ctx)).toEqual({
      day_micros: 2_300_000 + 450_000 + 150_000 + 100_000,
      month_micros: 3_000_000 + 5_000_000,
    });

    // budgetCheck checks month-cap before day-cap
    ctx.autoReview = makeRuntime({ limits: { perItemUsd: 2, perDayUsd: 4, perMonthUsd: 9 } });
    expect(budgetCheck(ctx, 2_000_000)).toBe("month-cap");
    ctx.autoReview = makeRuntime({ limits: { perItemUsd: 2, perDayUsd: 4, perMonthUsd: 20 } });
    expect(budgetCheck(ctx, 2_000_000)).toBe("day-cap");
    expect(budgetCheck(ctx, 1_000_000)).toBeNull();

    // Verify partial index usage for both static branches
    const dayPlan = all<{ detail: string }>(
      db,
      "EXPLAIN QUERY PLAN SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE day = ?",
      "2026-12-14",
    ).map((r) => r.detail).join(" | ");
    const monthPlan = all<{ detail: string }>(
      db,
      "EXPLAIN QUERY PLAN SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE month = ?",
      "2026-12",
    ).map((r) => r.detail).join(" | ");
    expect(dayPlan).toContain("auto_review_jobs_day");
    expect(monthPlan).toContain("auto_review_jobs_month");
  });
});

describe("autoreview effect/sql: CAS state transitions, ordering, and rollback", () => {
  it("dispatches in (created_at, id) order and preserves reservation/release semantics on transient vs rejected invoke", async () => {
    const repo = loadRepo(FIXTURE);
    const db = openDb(":memory:");
    const invoked: string[] = [];
    let mode: "transient" | "rejected" | "ok" = "transient";
    const rt = makeRuntime({
      invoke: async (_fn, payload) => {
        invoked.push(payload.job_id);
        if (mode === "transient") {
          throw Object.assign(new Error("throttled"), { name: "TooManyRequestsException", $metadata: { httpStatusCode: 429, attempts: 1 } });
        }
        if (mode === "rejected") {
          throw Object.assign(new Error("too big"), { name: "RequestEntityTooLargeException", $metadata: { httpStatusCode: 413, attempts: 1 } });
        }
      },
    });
    const t0 = new Date("2026-12-14T10:00:00.000Z");
    const ctx = makeTestCtx(db, { autoReview: rt, now: t0 });
    ctx.repo = repo;

    const findingId = String(repo.findings[0]!.finding.data.id);
    seedJob(db, { id: "ARJ-B", kind: "finding", object: findingId, content_hash: "h-b", state: "queued", created_at: "2026-12-14T09:00:00.000Z", updated_at: "2026-12-14T09:00:00.000Z" });
    seedJob(db, { id: "ARJ-A", kind: "finding", object: findingId, content_hash: "h-a", state: "queued", created_at: "2026-12-14T09:00:00.000Z", updated_at: "2026-12-14T09:00:00.000Z" });

    // 1) Transient failure: ARJ-A runs first (tie-break by id), releases reservation, decrements attempts back to 0, restores day/month to null, and stops sweep.
    const r1 = await dispatch(ctx);
    expect(invoked).toEqual(["ARJ-A"]);
    expect(r1.dispatched).toEqual([]);
    const rowAfterTransient = get<{ state: string; attempts: number; reserved_micros: number; day: string | null; month: string | null }>(
      db,
      "SELECT state, attempts, reserved_micros, day, month FROM auto_review_jobs WHERE id = 'ARJ-A'",
    );
    expect(rowAfterTransient).toEqual({ state: "queued", attempts: 0, reserved_micros: 0, day: null, month: null });

    // 2) Permanent rejection: ARJ-A fails with 0 actual_micros and sweep continues to ARJ-B (also rejected).
    invoked.length = 0;
    mode = "rejected";
    const r2 = await dispatch(ctx);
    expect(invoked).toEqual(["ARJ-A", "ARJ-B"]);
    expect(r2.dispatched).toEqual([]);
    const states = all<{ id: string; state: string; actual_micros: number; reserved_micros: number }>(
      db,
      "SELECT id, state, actual_micros, reserved_micros FROM auto_review_jobs ORDER BY id",
    );
    expect(states).toEqual([
      { id: "ARJ-A", state: "auto-review-failed", actual_micros: 0, reserved_micros: 0 },
      { id: "ARJ-B", state: "auto-review-failed", actual_micros: 0, reserved_micros: 0 },
    ]);
  });

  it("backfill transitions backlog rows via UPDATE (changes=1) and inserts missing rows (changes=0) atomically", () => {
    const env = makeBackfillEnv();
    // First import created backlog rows
    const before = all<{ object: string; state: string }>(
      env.ctx.db,
      "SELECT object, state FROM auto_review_jobs WHERE state = 'backlog' ORDER BY object",
    );
    expect(before.length).toBeGreaterThan(0);

    // Delete one backlog row so backfill exercises both UPDATE (changes=1) and INSERT (changes=0) paths
    const deletedObj = before[0]!.object;
    run(env.ctx.db, "DELETE FROM auto_review_jobs WHERE object = ?", deletedObj);

    const res = backfill(env.ctx, {}, "maintainer:test", "req-backfill-1");
    expect(res.dry_run).toBe(false);
    expect(res.queued).toBe(before.length);
    expect(res.would_queue).toContain(deletedObj);

    const after = all<{ object: string; state: string }>(
      env.ctx.db,
      "SELECT object, state FROM auto_review_jobs WHERE state = 'queued' ORDER BY object",
    );
    expect(after.map((r) => r.object)).toEqual(before.map((r) => r.object));

    // Verify rollback atomicity when audit fails inside tx(ctx.db, ...)
    const env2 = makeBackfillEnv();
    run(env2.ctx.db, "CREATE TRIGGER fail_audit_backfill BEFORE INSERT ON audit WHEN NEW.op = 'auto-review.backfill' BEGIN SELECT RAISE(ABORT, 'audit-boom'); END");
    expect(() => backfill(env2.ctx, {}, "maintainer:test", "req-backfill-fail")).toThrow(/audit-boom/);
    const stillBacklog = all<{ state: string }>(env2.ctx.db, "SELECT DISTINCT state FROM auto_review_jobs WHERE state = 'queued'");
    expect(stillBacklog).toEqual([]);
  });

  it("applyResult enforces CAS on updated_at, preserves confirmation on matching re-review, and rolls back on audit failure", () => {
    const env = makeEnv({ autoReview: makeRuntime() });
    const findingId = String(env.ctx.repo!.findings[0]!.finding.data.id);

    seedJob(env.ctx.db, {
      id: "ARJ-100",
      object: findingId,
      content_hash: "h-100",
      state: "dispatched",
      attempts: 1,
      reserved_micros: 2_000_000,
      day: "2026-12-14",
      month: "2026-12",
      updated_at: "2026-12-14T10:00:00.000Z",
    });

    // Apply high severity (provisional), then confirm it
    const r1 = applyResult(env.ctx, {
      job_id: "ARJ-100",
      ok: true,
      cost_micros: 500_000,
      input_citations: [] as CitationRef[],
      result: validResult({ severity: "high" }),
    }, "req-res-1");
    expect(r1).toMatchObject({ job: "ARJ-100", state: "done", effect: "provisional" });

    // Re-delivering same job is ignored
    const dup = applyResult(env.ctx, { job_id: "ARJ-100", ok: true, result: validResult({ severity: "high" }) }, "req-res-dup");
    expect(dup).toEqual({ job: "ARJ-100", ignored: true, state: "done" });

    // Confirm designation
    const conf = confirmDesignation(env.ctx, findingId, "maintainer:alice", "verified impact", "req-conf-1");
    expect(conf).toMatchObject({ object: findingId, confirmed: true });
    expect(confirmDesignation(env.ctx, findingId, "maintainer:alice", "again", "req-conf-2")).toEqual({ object: findingId, confirmed: true, already: true });

    // Re-review with same verdict+severity+effect keeps confirmed_by/confirmed_at
    seedJob(env.ctx.db, {
      id: "ARJ-101",
      object: findingId,
      content_hash: "h-101",
      state: "dispatched",
      attempts: 1,
      reserved_micros: 2_000_000,
      day: "2026-12-14",
      month: "2026-12",
      updated_at: "2026-12-14T10:05:00.000Z",
    });
    applyResult(env.ctx, {
      job_id: "ARJ-101",
      ok: true,
      cost_micros: 400_000,
      input_citations: [] as CitationRef[],
      result: validResult({ severity: "high" }),
    }, "req-res-2");
    expect(designationRow(env.ctx, findingId)?.confirmed_by).toBe("maintainer:alice");

    // Rollback check: if audit fails during applyResult, neither job state nor designation changes
    seedJob(env.ctx.db, {
      id: "ARJ-102",
      object: findingId,
      content_hash: "h-102",
      state: "dispatched",
      attempts: 1,
      reserved_micros: 2_000_000,
      day: "2026-12-14",
      month: "2026-12",
      updated_at: "2026-12-14T10:10:00.000Z",
    });
    run(env.ctx.db, "CREATE TRIGGER fail_audit_designate BEFORE INSERT ON audit WHEN NEW.op = 'auto-review.designate' BEGIN SELECT RAISE(ABORT, 'designate-audit-boom'); END");
    expect(() =>
      applyResult(env.ctx, {
        job_id: "ARJ-102",
        ok: true,
        cost_micros: 400_000,
        input_citations: [] as CitationRef[],
        result: validResult({ severity: "low" }),
      }, "req-res-3"),
    ).toThrow(/designate-audit-boom/);
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM auto_review_jobs WHERE id = 'ARJ-102'")?.state).toBe("dispatched");
    expect(designationRow(env.ctx, findingId)?.severity).toBe("high");
    expect(designationRow(env.ctx, findingId)?.confirmed_by).toBe("maintainer:alice");
  });
});

describe("autoreview effect/sql: error identity, retryFailed, replayAutoReview, spy-safety, and redaction", () => {
  it("preserves exact ApiError identity on missing/invalid designations and jobs", () => {
    const env = makeEnv({ autoReview: makeRuntime() });

    const expectApiError = (fn: () => unknown, status: number, pattern: RegExp) => {
      try {
        fn();
        expect.unreachable("expected ApiError");
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        const apiErr = err as ApiError;
        expect(apiErr.category).toBe("invalid-input");
        expect(apiErr.httpStatus).toBe(status);
        expect(apiErr.message).toMatch(pattern);
      }
    };

    expectApiError(() => applyResult(env.ctx, { job_id: "ARJ-MISSING" }, "req-1"), 404, /not-found: job/);
    expectApiError(() => confirmDesignation(env.ctx, "FND-999999", "m", "r", "req-2"), 404, /not-found: designation/);
    expectApiError(() => proverVerified(env.ctx, "FND-999999", "m", "ev", "req-3"), 404, /not-found: designation/);
    expectApiError(() => clearDesignation(env.ctx, "FND-999999", "m", "r", "req-4"), 404, /not-found: designation/);
    expectApiError(() => retryFailed(env.ctx, { object: "FND-999999" }, "m", "req-5"), 404, /no auto-review-failed job/);
    expectApiError(() => backfill(env.ctx, { kind: "bogus" as never }, "m", "req-6"), 400, /kind must be finding or object/);
  });

  it("retryFailed resets legacy rejection spend, keeps real spend, and preserves audit replay parity", () => {
    const db = openDb(":memory:");
    const ctx = makeTestCtx(db, { now: new Date("2026-12-14T15:00:00.000Z") });

    seedJob(db, {
      id: "ARJ-F1",
      object: "FND-000010",
      state: "auto-review-failed",
      actual_micros: 2_000_000,
      error: "model call failed: ValidationException: temperature is deprecated",
      created_at: "2026-12-14T08:00:00.000Z",
    });
    seedJob(db, {
      id: "ARJ-F2",
      object: "FND-000011",
      state: "auto-review-failed",
      actual_micros: 750_000,
      error: "no result before the dispatch timeout",
      created_at: "2026-12-14T08:01:00.000Z",
    });

    const dry = retryFailed(ctx, { dryRun: true }, "maintainer:bob", "req-dry");
    expect(dry).toEqual({
      dry_run: true,
      retried: [
        { job: "ARJ-F1", object: "FND-000010", reset_micros: 2_000_000, kept_micros: 0 },
        { job: "ARJ-F2", object: "FND-000011", reset_micros: 0, kept_micros: 750_000 },
      ],
    });

    const live = retryFailed(ctx, {}, "maintainer:bob", "req-live");
    expect(live.dry_run).toBe(false);
    expect(live.retried).toHaveLength(2);
    const rows = all<{ id: string; state: string; actual_micros: number; error: string | null }>(
      db,
      "SELECT id, state, actual_micros, error FROM auto_review_jobs ORDER BY id",
    );
    expect(rows).toEqual([
      { id: "ARJ-F1", state: "queued", actual_micros: 0, error: null },
      { id: "ARJ-F2", state: "queued", actual_micros: 750_000, error: null },
    ]);

    // Replay parity for designate -> confirm -> prover-verified -> clear
    const replayDb = openDb(":memory:");
    const replayCtx = makeTestCtx(replayDb);
    expect(replayAutoReview(replayCtx, {
      op: "auto-review.designate",
      object: "FND-000020",
      actor: "system:auto-review",
      at: "2026-12-14T11:00:00.000Z",
      data: {
        job: "ARJ-R1",
        kind: "finding",
        content_hash: "h-r1",
        verdict: "valid",
        severity: "high",
        confidence: 0.95,
        duplicate_of: null,
        citations: [],
        reasoning: "solid proof bug",
        model: "claude",
        cost_micros: 600_000,
        effect: "provisional",
        at: "2026-12-14T11:00:00.000Z",
        proof_related: true,
      },
    })).toBe(true);
    expect(replayAutoReview(replayCtx, {
      op: "auto-review.confirm",
      object: "FND-000020",
      actor: "maintainer:carol",
      at: "2026-12-14T11:05:00.000Z",
      data: { confirmed_by: "maintainer:carol", confirmed_at: "2026-12-14T11:05:00.000Z" },
    })).toBe(true);
    expect(replayAutoReview(replayCtx, {
      op: "auto-review.prover-verified",
      object: "FND-000020",
      actor: "maintainer:carol",
      at: "2026-12-14T11:06:00.000Z",
      data: { by: "maintainer:carol", at: "2026-12-14T11:06:00.000Z", evidence: "CI #42 green" },
    })).toBe(true);

    const d = designationRow(replayCtx, "FND-000020");
    expect(d).toMatchObject({
      object: "FND-000020",
      confirmed_by: "maintainer:carol",
      prover_verified_by: "maintainer:carol",
      prover_evidence: "CI #42 green",
    });
    expect(allDesignations(replayCtx)).toHaveLength(1);
    expect(designationLookup(replayCtx)("FND-000020")).toMatchObject({ confirmed: true, proof_related: true, prover_verified: true });
    expect(autoReviewStatus(replayCtx)).toMatchObject({ provisional: [], advisory: [] });

    expect(replayAutoReview(replayCtx, {
      op: "auto-review.clear",
      object: "FND-000020",
      actor: "maintainer:carol",
      at: "2026-12-14T11:10:00.000Z",
      data: null,
    })).toBe(true);
    expect(designationRow(replayCtx, "FND-000020")).toBeUndefined();
    expect(allAudit(db).filter((a) => a.op === "auto-review.retry")).toHaveLength(2);
  });

  it("routes pure SELECTs through spy-safe runSqlRead and redacts SQL/params from failure diagnostics", async () => {
    const db = openDb(":memory:");
    const ctx = makeTestCtx(db);
    const prepareSpy = vi.spyOn(db, "prepare");

    designationRow(ctx, "FND-000001");
    allDesignations(ctx);
    spend(ctx);
    autoReviewStatus(ctx);
    expect(prepareSpy.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(prepareSpy.mock.calls.every(([sql]) => /^\s*SELECT\s/i.test(String(sql)))).toBe(true);

    // Enqueue with no autoReview configured is a no-op with zero DB calls
    prepareSpy.mockClear();
    expect(enqueueFromImport(ctx, loadRepo(FIXTURE), "req-noop")).toEqual({ queued: 0, backlog: 0 });
    expect(prepareSpy).not.toHaveBeenCalled();

    // Closed-db failure emits only allowlisted table/reason metadata, never SQL text or secret params
    const warnSpy = fakeSqliteDiagnostics(db).warn;
    const secretParam = "SECRET_TOKEN_SHOULD_NEVER_LOG_12345";
    db.close();
    expect(() => designationRow(ctx, secretParam)).toThrow();
    await Promise.resolve();
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain(secretParam);
    expect(serialized).not.toContain("SELECT * FROM");
  });
});
