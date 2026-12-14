import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect, Option } from "effect";
import { SqlClient, SqlError, SqlSchema } from "effect/sql";
import { expect, it, vi } from "vitest";
import { appendAudit, listAudit, readAuditPage } from "../src/audit.ts";
import { publicBoard } from "../src/board.ts";
import { get, openDb, run, tx, type Db } from "../src/db.ts";
import { LEASE_BY_ID_SQL, LeaseRow } from "../src/leases.ts";
import { sqliteReadLayer } from "../src/sqlite-reads.ts";
import { queueSnapshot } from "../src/internal.ts";
import { myLedger } from "../src/ops.ts";
import { buildSnapshot, snapshotLeases } from "../src/snapshot.ts";
import { allTasksPublic, readTaskCatalog, taskPublic, taskRow } from "../src/tasks.ts";
import { makeEnv } from "./helpers.ts";

it("keeps catalog, queue, snapshot and ledger reads inside the caller's rollback boundary", () => {
  const { ctx } = makeEnv();
  const before = buildSnapshot(ctx);
  const active = queueSnapshot(ctx).active_leases;
  expect(() => tx(ctx.db, () => {
    run(ctx.db, "UPDATE tasks SET slots = 2 WHERE id = 'TASK-000001'");
    for (const slot of [2, 1]) {
      run(ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
        expires_at, hard_deadline, state, last_checkpoint_at)
        VALUES (?, 'TASK-000001', ?, ?, 'review', '{}', '', '', '', '', 'active', '')`, `L-${3 - slot}`, slot, slot);
    }
    run(ctx.db, `INSERT INTO ledger VALUES (1, 1, 25, 'credit', 'task', 'pv', '', null, null)`);
    const expected = taskPublic(ctx, taskRow(ctx, "TASK-000001")!);
    const prepare = vi.spyOn(ctx.db, "prepare");
    try {
      const task = allTasksPublic(ctx).find((t) => t.id === "TASK-000001");
      expect(prepare.mock.calls.length).toBeLessThanOrEqual(4);
      expect(task).toEqual(expected);
      expect(task?.holders.map((h) => h.lease)).toEqual(["L-2", "L-1"]);
      prepare.mockClear();
      expect(snapshotLeases(ctx).map((l) => l.id)).toEqual(["L-1", "L-2"]);
      expect(prepare.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      prepare.mockRestore();
    }
    expect(queueSnapshot(ctx).active_leases).toBe(active + 2);
    expect(myLedger(ctx, 1).total_centipoints).toBe(25);
    expect(myLedger(ctx, 2).entries).toEqual([]);
    expect(buildSnapshot(ctx).ledger).toHaveLength(1);
    throw new Error("rollback reads");
  })).toThrow("rollback reads");
  expect(buildSnapshot(ctx)).toEqual(before);
});

it("distinguishes missing tasks from malformed rows and SQL failures", () => {
  const { ctx } = makeEnv();
  const check = Effect.gen(function* () {
    expect(yield* readTaskCatalog(ctx, "' OR 1=1 --")).toEqual([]);
    run(ctx.db, "UPDATE tasks SET slots = 'broken' WHERE id = 'TASK-000001'");
    expect((yield* Effect.flip(readTaskCatalog(ctx)))._tag).toBe("SchemaError");
    ctx.db.exec("DROP TABLE tasks");
    expect(yield* Effect.flip(readTaskCatalog(ctx))).toBeInstanceOf(SqlError.SqlError);
  });
  Effect.runSync(check.pipe(Effect.provide(sqliteReadLayer(ctx.db))));
});

it("classifies node:sqlite SQLITE_BUSY as retryable and retains the native error", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-busy-"));
  const path = join(dir, "locked.sqlite");
  const writer = new DatabaseSync(path);
  const reader = new DatabaseSync(path);
  try {
    writer.exec("PRAGMA journal_mode = DELETE; CREATE TABLE locked (id INTEGER); BEGIN EXCLUSIVE");
    reader.exec("PRAGMA busy_timeout = 0");
    const error = Effect.runSync(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* Effect.flip(sql`SELECT * FROM locked`);
    }).pipe(Effect.provide(sqliteReadLayer(reader))));
    expect(error.reason._tag).toBe("LockTimeoutError");
    expect(error.isRetryable).toBe(true);
    expect(error.reason.cause).toBeInstanceOf(Error);
    expect(error.reason.cause).toMatchObject({ errcode: 5, code: "ERR_SQLITE_ERROR" });
  } finally {
    reader.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("sanitizes direct audit pagination before binding SQLite parameters", () => {
  const db = openDb();
  try {
    const entries = Array.from({ length: 101 }, () => appendAudit(db, {
      at: "2026-12-12T00:00:00Z", actor: "test", op: "history.list", object: "batch", request_id: "history",
    }));
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(listAudit(db, { after: value, limit: value })).toEqual(entries.slice(0, 100));
    }
    expect(listAudit(db, { after: 1.9, limit: 2.9 })).toEqual(entries.slice(1, 3));
    expect(listAudit(db, { after: -1, limit: 0 })).toEqual(entries.slice(0, 1));
  } finally {
    db.close();
  }
});

it("reads the caller's uncommitted board changes synchronously and leaves rollback to tx", () => {
  const { ctx } = makeEnv();
  const slots = () => publicBoard(ctx).tasks.find((task) => task.id === "TASK-000001")?.slots;
  try {
    const initial = slots();
    expect(() => tx(ctx.db, () => {
      run(ctx.db, "UPDATE tasks SET slots = 42 WHERE id = 'TASK-000001'");
      expect(slots()).toBe(42);
      throw new Error("roll back board test");
    })).toThrow("roll back board test");
    expect(slots()).toBe(initial);
  } finally {
    ctx.db.close();
  }
});

it("binds text and finite numbers, rejects writes and transaction control, and surfaces SQLite failures", () => {
  const db = openDb();
  const checks = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const value = "it's quoted; DROP TABLE meta";
    expect(yield* sql`SELECT ${value} AS value, ${1.5} AS n LIMIT ${1}`).toEqual([{ value, n: 1.5 }]);
    for (const invalid of [NaN, Infinity, -Infinity, null, true]) {
      expect(yield* Effect.flip(sql`SELECT ${invalid}`)).toBeInstanceOf(SqlError.SqlError);
    }
    expect(yield* Effect.flip(sql`INSERT INTO meta VALUES ('test', 'write')`)).toBeInstanceOf(SqlError.SqlError);
    expect(yield* Effect.flip(sql.withTransaction(sql`SELECT 1`))).toBeInstanceOf(SqlError.SqlError);
    expect(yield* sql`SELECT * FROM meta`).toEqual([]);
    const error = yield* Effect.flip(sql`SELECT * FROM missing_table`);
    expect(error.reason.cause).toBeInstanceOf(Error);
  });
  try {
    Effect.runSync(checks.pipe(Effect.provide(sqliteReadLayer(db))));
  } finally {
    db.close();
  }
});

it("classifies node:sqlite SQLITE_BUSY errcode as retryable LockTimeoutError while preserving the original cause", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-reads-busy-"));
  const path = join(dir, "busy.sqlite");
  const writer = new DatabaseSync(path);
  const reader = new DatabaseSync(path);
  try {
    writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
    reader.exec("PRAGMA busy_timeout = 0");
    writer.exec("BEGIN EXCLUSIVE");
    const error = Effect.runSync(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Effect.flip(sql`SELECT * FROM items`);
      }).pipe(Effect.provide(sqliteReadLayer(reader))),
    );
    expect(error).toBeInstanceOf(SqlError.SqlError);
    expect(error.reason._tag).toBe("LockTimeoutError");
    expect(error.isRetryable).toBe(true);
    expect(error.reason.isRetryable).toBe(true);
    expect(error.reason.cause).toBeInstanceOf(Error);
    expect((error.reason.cause as { errcode?: unknown }).errcode).toBe(5);
  } finally {
    try { writer.exec("ROLLBACK"); } catch { /* ignore if not in tx */ }
    writer.close();
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reads and rolls back readAuditPage and findLease on a file-backed WAL database", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-reads-wal-"));
  const path = join(dir, "wal.sqlite");
  const writer = openDb(path);
  const reader = openDb(path);
  const readAudit = (db: Db, after = 0) =>
    Effect.runSync(readAuditPage({ after, limit: 10 }).pipe(Effect.provide(sqliteReadLayer(db))));
  const findLease = (db: Db, id: string) =>
    Effect.runSync(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = SqlSchema.findOneOption({
          Request: LeaseRow.fields.id,
          Result: LeaseRow,
          execute: (leaseId) => sql.unsafe(LEASE_BY_ID_SQL, [leaseId]),
        });
        return yield* query(id);
      }).pipe(Effect.provide(sqliteReadLayer(db))),
    );
  const at = "2026-12-13T00:00:00.000Z";
  const insertLease = (db: Db, id: string, state: string) =>
    run(
      db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, extensions_used, points_locked, state, last_checkpoint_at)
       VALUES (?, 'TASK-000001', 1, 11, 'area-review', '{}', ?, ?, ?, ?, 0, NULL, ?, ?)`,
      id, at, at, at, at, state, at,
    );

  try {
    expect(get<{ journal_mode: string }>(writer, "PRAGMA journal_mode")?.journal_mode).toBe("wal");

    // Seed one committed audit entry and verify WAL snapshot isolation + rollback for readAuditPage.
    tx(writer, () => {
      appendAudit(writer, { at, actor: "system", op: "test.op", object: "OBJ-1", request_id: "req-1" });
    });
    expect(readAudit(reader).entries.map((e) => e.object)).toEqual(["OBJ-1"]);

    expect(() => tx(writer, () => {
      appendAudit(writer, { at, actor: "system", op: "test.op", object: "OBJ-UNCOMMITTED", request_id: "req-2" });
      expect(readAudit(writer).entries.map((e) => e.object)).toEqual(["OBJ-1", "OBJ-UNCOMMITTED"]);
      // Separate WAL connection sees only committed audit rows (no dirty read).
      expect(readAudit(reader).entries.map((e) => e.object)).toEqual(["OBJ-1"]);
      throw new Error("roll back audit wal test");
    })).toThrow("roll back audit wal test");
    expect(readAudit(writer).entries.map((e) => e.object)).toEqual(["OBJ-1"]);
    expect(readAudit(reader).entries.map((e) => e.object)).toEqual(["OBJ-1"]);

    // Verify WAL snapshot isolation, rollback, and commit visibility for findLease.
    expect(() => tx(writer, () => {
      insertLease(writer, "LSE-WAL-1", "active");
      const uncommitted = findLease(writer, "LSE-WAL-1");
      expect(Option.isSome(uncommitted)).toBe(true);
      if (Option.isSome(uncommitted)) expect(uncommitted.value.state).toBe("active");
      expect(Option.isNone(findLease(reader, "LSE-WAL-1"))).toBe(true);
      throw new Error("roll back lease insert");
    })).toThrow("roll back lease insert");
    expect(Option.isNone(findLease(writer, "LSE-WAL-1"))).toBe(true);
    expect(Option.isNone(findLease(reader, "LSE-WAL-1"))).toBe(true);

    tx(writer, () => {
      insertLease(writer, "LSE-WAL-1", "active");
    });
    const committed = findLease(reader, "LSE-WAL-1");
    expect(Option.isSome(committed)).toBe(true);
    if (Option.isSome(committed)) expect(committed.value.state).toBe("active");

    expect(() => tx(writer, () => {
      run(writer, "UPDATE leases SET state = 'released' WHERE id = ?", "LSE-WAL-1");
      const updated = findLease(writer, "LSE-WAL-1");
      expect(Option.isSome(updated) && updated.value.state).toBe("released");
      const isolated = findLease(reader, "LSE-WAL-1");
      expect(Option.isSome(isolated) && isolated.value.state).toBe("active");
      throw new Error("roll back lease update");
    })).toThrow("roll back lease update");
    const afterRollback = findLease(writer, "LSE-WAL-1");
    expect(Option.isSome(afterRollback) && afterRollback.value.state).toBe("active");
  } finally {
    writer.close();
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
