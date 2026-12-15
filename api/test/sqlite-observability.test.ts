import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, it, vi } from "vitest";
import { tx } from "../src/db.ts";
import { runSqlRead } from "../src/sqlite-reads.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

afterEach(() => vi.restoreAllMocks());

it("reports only bounded SQLite failure fields and attempts each read once across fresh layers", async () => {
  const db = new DatabaseSync(":memory:");
  const diag = fakeSqliteDiagnostics(db);
  try {
    const warn = diag.warn;
    const failure = Object.assign(new Error("private /data/private.sqlite"), { errcode: 5 });
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw failure; });
    const read = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* Effect.flip(sql`SELECT private_column FROM private_table WHERE id = ${"private value"}`);
    });
    for (let i = 0; i < 2; i++) {
      const error = runSqlRead(db, read);
      expect(error.reason.cause).toBe(failure);
      expect(error.isRetryable).toBe(true);
    }
    expect(prepare).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(warn.mock.calls).toEqual([["sqlite.read_failed", {
      table: "other", elapsed_ms: expect.any(Number), reason: "LockTimeoutError",
    }]]);
  } finally {
    db.close();
  }
});

it("keeps falsy causes when the warning sink throws", async () => {
  const db = new DatabaseSync(":memory:");
  const diag = fakeSqliteDiagnostics(db);
  try {
    const warn = diag.warn.mockImplementation(() => { throw new Error("sink failed"); });
    const prepare = vi.spyOn(db, "prepare");
    const throwingGetters = ["errcode", "errno", "code"].map((key) =>
      Object.defineProperty({}, key, { get() { throw new Error("private getter failure"); } })
    );
    for (const cause of [false, 0, "", null, undefined, ...throwingGetters]) {
      prepare.mockImplementationOnce(() => { throw cause; });
      const error = runSqlRead(db, Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Effect.flip(sql`SELECT * FROM audit`);
      }));
      expect(error.reason._tag).toBe("UnknownError");
      expect(error.reason.cause).toBe(cause);
    }
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

it("warns only on slow reads, limits repeats for a minute and returns rows even if logging fails", async () => {
  const db = new DatabaseSync(":memory:");
  const diag = fakeSqliteDiagnostics(db);
  try {
    let now = 0;
    diag.nowMs.mockImplementation(() => now);
    const warn = diag.warn.mockImplementation(() => { throw new Error("sink failed"); });
    db.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY); INSERT INTO tasks VALUES (1), (2)");
    let delay = 99;
    db.function("simulate_work", () => {
      now += delay;
      return null;
    });
    const read = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT id, simulate_work() AS value FROM tasks ORDER BY id DESC LIMIT 1`;
    });
    runSqlRead(db, read);
    await Promise.resolve();
    expect(warn).not.toHaveBeenCalled();
    delay = 100;
    expect(runSqlRead(db, read)).toEqual([{ id: 2, value: null }]);
    runSqlRead(db, read);
    await Promise.resolve();
    expect(warn.mock.calls).toEqual([["sqlite.read_slow", { table: "tasks", elapsed_ms: 100 }]]);
    now += 60_000;
    runSqlRead(db, read);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it.each(["start", "finish"])("drops a broken %s clock sample without changing either read", async (phase) => {
  const db = new DatabaseSync(":memory:");
  const diag = fakeSqliteDiagnostics(db);
  try {
    const warn = diag.warn;
    const clock = diag.nowMs.mockReturnValue(200);
    const prepare = vi.spyOn(db, "prepare");
    const failure = new Error("driver failed");
    const breakClock = () => {
      if (phase === "finish") clock.mockReturnValueOnce(0);
      clock.mockImplementationOnce(() => { throw new Error("clock failed"); });
    };
    breakClock();
    expect(runSqlRead(db, Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT 42 AS value`;
    }))).toEqual([{ value: 42 }]);
    prepare.mockImplementationOnce(() => { throw failure; });
    breakClock();
    const error = runSqlRead(db, Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* Effect.flip(sql`SELECT 42 AS value`);
    }));
    expect(error.reason.cause).toBe(failure);
    expect(prepare).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it.each(["commit", "rollback"])("defers slow and failed reads past savepoint rollback and outer %s", async (outcome) => {
  const db = new DatabaseSync(":memory:");
  const diag = fakeSqliteDiagnostics(db);
  try {
    let now = 0;
    diag.nowMs.mockImplementation(() => now);
    const lockStates: boolean[] = [];
    diag.warn.mockImplementation(() => {
      lockStates.push(db.isTransaction);
      throw new Error("sink failed");
    });
    db.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY)");
    db.function("delay", () => { now += 100; return 1; });
    const slow = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT id FROM tasks WHERE delay() ORDER BY id DESC`;
    });
    const failed = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* Effect.flip(sql`SELECT missing FROM tasks`);
    });
    const outer = () => tx(db, () => {
      db.exec("INSERT INTO tasks VALUES (1)");
      expect(runSqlRead(db, slow)).toEqual([{ id: 1 }]);
      expect(runSqlRead(db, failed).reason.cause).toBeInstanceOf(Error);
      now += 60_000;
      expect(() => tx(db, () => {
        db.exec("INSERT INTO tasks VALUES (2)");
        expect(runSqlRead(db, slow)).toEqual([{ id: 2 }, { id: 1 }]);
        const error = runSqlRead(db, failed);
        expect(lockStates).toEqual([]);
        throw error.reason.cause;
      })).toThrow(/missing/);
      expect(db.prepare("SELECT id FROM tasks").all()).toEqual([{ id: 1 }]);
      expect(lockStates).toEqual([]);
      if (outcome === "rollback") throw new Error("outer rollback");
    });
    if (outcome === "rollback") expect(outer).toThrow("outer rollback");
    else outer();
    expect(db.prepare("SELECT id FROM tasks").all()).toEqual(outcome === "commit" ? [{ id: 1 }] : []);
    expect(lockStates).toEqual([]);
    await Promise.resolve();
    expect(lockStates).toEqual([false, false, false, false]);
  } finally {
    db.close();
  }
});

it("drops overflow without suppressing the next batch", async () => {
  const db = new DatabaseSync(":memory:");
  const diag = fakeSqliteDiagnostics(db);
  try {
    let now = 0;
    diag.nowMs.mockImplementation(() => now);
    const warn = diag.warn;
    const failed = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* Effect.flip(sql`SELECT * FROM missing`);
    });
    for (let i = 0; i < 17; i++) {
      now += 60_000;
      runSqlRead(db, failed);
    }
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(16);
    runSqlRead(db, failed);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(17);
  } finally {
    db.close();
  }
});
