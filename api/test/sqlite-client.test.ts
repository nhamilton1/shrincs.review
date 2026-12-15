import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError } from "effect/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendAudit, verifyDbChain } from "../src/audit.ts";
import { getMeta, openDb, tx, type Db } from "../src/db.ts";
import { getSqliteClient, getSqliteClientCacheStats, makeSqliteClient, runSqlSync, sqliteClientLayer } from "../src/sqlite-client.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

const tempDirs: string[] = [];
const openDbs: Db[] = [];

function trackDb(db: Db): Db {
  openDbs.push(db);
  return db;
}

function makeTempFile(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return join(dir, "test.sqlite");
}

function openFileDb(path: string, busyMs?: number): Db {
  const db = trackDb(openDb(path));
  if (busyMs !== undefined) db.exec(`PRAGMA busy_timeout = ${busyMs};`);
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    if (db.isOpen) db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("borrowed connection ownership and WeakMap caching", () => {
  it("never closes the borrowed DatabaseSync on layer teardown or query failure", async () => {
    const db = trackDb(openDb());
    const closeSpy = vi.spyOn(db, "close");

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO meta (key, value) VALUES (${"k1"}, ${"v1"})`;
        const failure = yield* Effect.flip(sql`SELECT * FROM nonexistent_table`);
        expect(failure).toBeInstanceOf(SqlError.SqlError);
      }).pipe(Effect.provide(sqliteClientLayer(db))),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = ${"k1"}`;
          expect(rows).toEqual([{ value: "v1" }]);
        }).pipe(Effect.provide(sqliteClientLayer(db, { statementCacheSize: 8 }))),
      ),
    );

    expect(closeSpy).not.toHaveBeenCalled();
    expect(db.isOpen).toBe(true);
    expect(getMeta(db, "k1")).toBe("v1");
  });

  it("caches one default SqlClient per DatabaseSync in a WeakMap", () => {
    const dbA = trackDb(openDb());
    const dbB = trackDb(openDb());

    const clientA1 = getSqliteClient(dbA);
    const clientA2 = getSqliteClient(dbA);
    const clientB = getSqliteClient(dbB);

    expect(clientA1).toBe(clientA2);
    expect(clientA1).not.toBe(clientB);
    expect(clientA1.driver).toBe("node:sqlite");
  });
});

describe("read/write queries, Effect SQL helpers, and bind parameter normalization", () => {
  it("supports sql.insert, sql.update, sql.in, sql.and, raw, values, unprepared, stream, and batch", async () => {
    const db = trackDb(openDb());
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, flag INTEGER NOT NULL, note TEXT, raw BLOB)");

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const inserted = yield* sql<{ id: number; name: string }>`
          INSERT INTO items ${sql.insert([
            { id: 1, name: "alpha", flag: true, note: undefined, raw: new Uint8Array([1, 2]) },
            { id: 2, name: "beta", flag: false, note: "second", raw: null },
            { id: 3, name: "gamma", flag: true, note: "third", raw: new Uint8Array([3]) },
          ])} RETURNING id, name
        `;
        expect(inserted).toEqual([
          { id: 1, name: "alpha" },
          { id: 2, name: "beta" },
          { id: 3, name: "gamma" },
        ]);

        const updateRaw = yield* sql`
          UPDATE items SET ${sql.update({ name: "beta-updated", flag: true, note: null }, ["note"])}
          WHERE id = ${2}
        `.raw;
        expect(updateRaw).toMatchObject({ changes: 1 });

        const filtered = yield* sql<{ id: number; name: string; flag: number; note: string | null }>`
          SELECT id, name, flag, note FROM items
          WHERE ${sql.and([sql.in("id", [1, 2]), sql`flag = ${true}`])}
          ORDER BY id ASC
        `;
        expect(filtered).toEqual([
          { id: 1, name: "alpha", flag: 1, note: null },
          { id: 2, name: "beta-updated", flag: 1, note: "second" },
        ]);

        // Empty sql.and([]) compiles to 1=1.
        const allIds = yield* sql<{ id: number }>`SELECT id FROM items WHERE ${sql.and([])} ORDER BY id ASC`;
        expect(allIds).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

        // values() returns tuple rows and restores cached statement to object rows afterwards.
        const query = sql<{ id: number; name: string }>`SELECT id, name FROM items WHERE id IN ${sql.in([1, 3])} ORDER BY id ASC`;
        const asValues = yield* query.values;
        expect(asValues).toEqual([
          [1, "alpha"],
          [3, "gamma"],
        ]);
        const asObjects = yield* query;
        expect(asObjects).toEqual([
          { id: 1, name: "alpha" },
          { id: 3, name: "gamma" },
        ]);

        // valuesUnprepared and unprepared (including multi-statement DDL).
        expect(yield* sql`SELECT id, name FROM items WHERE id = ${1}`.valuesUnprepared).toEqual([[1, "alpha"]]);
        yield* sql`CREATE TABLE scratch_a (v INTEGER); CREATE TABLE scratch_b (v INTEGER);`.unprepared;
        expect(yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE name LIKE 'scratch_%' ORDER BY name`.unprepared).toEqual([
          { name: "scratch_a" },
          { name: "scratch_b" },
        ]);

        // stream() yields all rows in order.
        const streamed = yield* Stream.runCollect(sql<{ id: number }>`SELECT id FROM items ORDER BY id DESC`.stream);
        expect(Array.from(streamed)).toEqual([{ id: 3 }, { id: 2 }, { id: 1 }]);

        // batch() executes statements in order on one connection.
        const [first, second] = yield* sql.batch([
          sql<{ n: number }>`SELECT COUNT(*) AS n FROM items`,
          sql<{ id: number }>`SELECT id FROM items WHERE id = ${2}`,
        ]);
        expect(first).toEqual([{ n: 3 }]);
        expect(second).toEqual([{ id: 2 }]);
      }).pipe(Effect.provide(sqliteClientLayer(db))),
    );
  });

  it("rejects non-finite numbers and unsupported bind parameter types without leaking values", () => {
    const db = trackDb(openDb());
    const secret = { token: "super-secret-value" };
    for (const invalid of [NaN, Infinity, -Infinity, secret, Symbol("secret")]) {
      const error = runSqlSync(
        db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* Effect.flip(sql`SELECT ${invalid} AS v`);
        }),
      );
      expect(error).toBeInstanceOf(SqlError.SqlError);
      expect(error.reason._tag).toBe("UnknownError");
      expect(error.message).not.toContain("super-secret-value");
    }
  });
});

describe("transactions: BEGIN IMMEDIATE, nested savepoints, WAL locking, isTransaction, onCommitFailure", () => {
  it("takes the write lock at BEGIN IMMEDIATE across WAL connections and isolates readers", () => {
    const path = makeTempFile("sqlite-client-lock-");
    const a = openFileDb(path);
    const b = openFileDb(path, 0);

    runSqlSync(
      a,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO meta (key, value) VALUES (${"k"}, ${"before"})`;
      }),
    );

    runSqlSync(
      a,
      Effect.gen(function* () {
        const sqlA = yield* SqlClient.SqlClient;
        yield* sqlA.withTransaction(
          Effect.gen(function* () {
            // Even before a writes anything, BEGIN IMMEDIATE holds the write lock so b is refused.
            yield* sqlA`SELECT value FROM meta WHERE key = ${"k"}`;
            const contended = runSqlSync(
              b,
              Effect.gen(function* () {
                const sqlB = yield* SqlClient.SqlClient;
                return yield* Effect.flip(sqlB.withTransaction(sqlB`SELECT value FROM meta WHERE key = ${"k"}`));
              }),
            );
            expect(contended).toBeInstanceOf(SqlError.SqlError);
            expect(contended.reason._tag).toBe("LockTimeoutError");
            expect(contended.isRetryable).toBe(true);

            yield* sqlA`UPDATE meta SET value = ${"during"} WHERE key = ${"k"}`;
            // WAL snapshot isolation: reader on b sees only committed data.
            const readerView = runSqlSync(
              b,
              Effect.gen(function* () {
                const sqlB = yield* SqlClient.SqlClient;
                return yield* sqlB<{ value: string }>`SELECT value FROM meta WHERE key = ${"k"}`;
              }),
            );
            expect(readerView).toEqual([{ value: "before" }]);
          }),
        );
      }),
    );

    expect(getMeta(b, "k")).toBe("during");
    expect(a.isTransaction).toBe(false);
    expect(b.isTransaction).toBe(false);
  });

  it("supports nested savepoints, partial rollback, outer rollback, and afterCommit callbacks", () => {
    const path = makeTempFile("sqlite-client-sp-");
    const db = openFileDb(path);
    const other = openFileDb(path, 0);
    const committedEvents: string[] = [];

    // Caught inner failure rolls back only the inner savepoint and discards its afterCommit callback.
    runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO meta (key, value) VALUES (${"outer"}, ${"1"})`;
            yield* sql.afterCommit(Effect.sync(() => { committedEvents.push("outer"); }));

            const innerErr = yield* Effect.flip(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`INSERT INTO meta (key, value) VALUES (${"inner-fail"}, ${"1"})`;
                  yield* sql.afterCommit(Effect.sync(() => { committedEvents.push("inner-fail"); }));
                  return yield* Effect.fail("inner-boom");
                }),
              ),
            );
            expect(innerErr).toBe("inner-boom");

            const deepValue = yield* sql.withTransaction(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`INSERT INTO meta (key, value) VALUES (${"deep-ok"}, ${"1"})`;
                  yield* sql.afterCommit(Effect.sync(() => { committedEvents.push("deep-ok"); }));
                  return 42;
                }),
              ),
            );
            expect(deepValue).toBe(42);

            // Released savepoint is NOT committed yet; another connection cannot see it.
            expect(getMeta(other, "deep-ok")).toBeUndefined();
            expect(committedEvents).toEqual([]);
          }),
        );
      }),
    );

    expect(getMeta(db, "outer")).toBe("1");
    expect(getMeta(db, "inner-fail")).toBeUndefined();
    expect(getMeta(db, "deep-ok")).toBe("1");
    expect(committedEvents).toEqual(["outer", "deep-ok"]);
    expect(db.isTransaction).toBe(false);

    // Outer failure rolls back inner committed savepoints and keeps audit chain contiguous.
    const outerErr = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Effect.flip(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* Effect.sync(() =>
                appendAudit(db, {
                  at: "2026-12-14T00:00:00.000Z",
                  actor: "system",
                  op: "test.outer",
                  object: "OBJ-1",
                  request_id: "req-1",
                }),
              );
              yield* sql.withTransaction(sql`INSERT INTO meta (key, value) VALUES (${"rolled-back"}, ${"1"})`);
              return yield* Effect.fail("outer-boom");
            }),
          ),
        );
      }),
    );
    expect(outerErr).toBe("outer-boom");
    expect(getMeta(db, "rolled-back")).toBeUndefined();
    expect(db.isTransaction).toBe(false);
    expect(verifyDbChain(db).ok).toBe(true);
  });

  it("detects transactions ended externally via isTransaction and refuses further statements in that tx", () => {
    const db = trackDb(openDb());
    const error = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Effect.flip(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO meta (key, value) VALUES (${"k"}, ${"v"})`;
              db.exec("ROLLBACK");
              return yield* sql`SELECT * FROM meta`;
            }),
          ),
        );
      }),
    );
    expect(error).toBeInstanceOf(SqlError.SqlError);
    expect(error.message).toMatch(/already ended/i);
    expect(db.isTransaction).toBe(false);
  });

  it("rolls back an open transaction via onCommitFailure when COMMIT fails on a deferred foreign key", () => {
    const db = trackDb(openDb());
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED
      );
    `);

    const commitErr = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* Effect.flip(
          sql.withTransaction(sql`INSERT INTO children (id, parent_id) VALUES (${1}, ${999})`),
        );
      }),
    );

    expect(commitErr).toBeInstanceOf(SqlError.SqlError);
    expect(commitErr.reason._tag).toBe("ConstraintError");
    expect(db.isTransaction).toBe(false);

    // Connection remains healthy and usable for subsequent transactions.
    runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO parents (id) VALUES (${1})`;
            yield* sql`INSERT INTO children (id, parent_id) VALUES (${1}, ${1})`;
          }),
        );
      }),
    );
    const rows = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: number; parent_id: number }>`SELECT id, parent_id FROM children`;
      }),
    );
    expect(rows).toEqual([{ id: 1, parent_id: 1 }]);
  });

  it("poisons the connection if onCommitFailure ROLLBACK fails and recovers once ROLLBACK succeeds", async () => {
    const db = trackDb(openDb());
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED
      );
    `);

    const originalExec = db.exec.bind(db);
    let failNextRollback = true;
    vi.spyOn(db, "exec").mockImplementation((sqlText: string) => {
      if (sqlText === "ROLLBACK" && failNextRollback) {
        failNextRollback = false;
        throw Object.assign(new Error("simulated rollback failure"), { errcode: 5 });
      }
      return originalExec(sqlText);
    });

    // COMMIT fails (deferred FK), then ROLLBACK fails -> promoted to defect and connection is poisoned.
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(sql`INSERT INTO children (id, parent_id) VALUES (${1}, ${999})`);
      }).pipe(Effect.provide(sqliteClientLayer(db))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(true);
    }
    expect(db.isTransaction).toBe(true);

    // Next borrow retries ROLLBACK while holding the semaphore, un-poisons the connection, and succeeds.
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM children`;
      }).pipe(Effect.provide(sqliteClientLayer(db))),
    );
    expect(db.isTransaction).toBe(false);
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("refuses runSqlSync cleanly when the connection semaphore is contended by an async transaction", async () => {
    const db = trackDb(openDb());
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();

    const holderFiber = Effect.runFork(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO meta (key, value) VALUES (${"held"}, ${"1"})`;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }),
        );
      }).pipe(Effect.provide(sqliteClientLayer(db))),
    );

    await Effect.runPromise(Deferred.await(entered));

    expect(() =>
      runSqlSync(
        db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql`SELECT * FROM meta`;
        }),
      ),
    ).toThrow(/asynchronous|runSync/i);

    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(holderFiber));

    expect(getMeta(db, "held")).toBe("1");
  });
});

describe("SQLite error classification and cause preservation", () => {
  it("classifies UniqueViolation, ConstraintError, LockTimeoutError, and UnknownError while preserving cause", () => {
    const db = trackDb(openDb());
    db.exec("CREATE TABLE uniq_items (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE)");

    runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO uniq_items (id, code) VALUES (${1}, ${"A"})`;

        const uniqueErr = yield* Effect.flip(sql`INSERT INTO uniq_items (id, code) VALUES (${2}, ${"A"})`);
        expect(uniqueErr.reason._tag).toBe("UniqueViolation");
        if (uniqueErr.reason._tag === "UniqueViolation") {
          expect(uniqueErr.reason.constraint).toBe("uniq_items.code");
        }
        expect(uniqueErr.isRetryable).toBe(false);
        expect(uniqueErr.reason.cause).toBeInstanceOf(Error);

        const notNullErr = yield* Effect.flip(sql`INSERT INTO uniq_items (id, code) VALUES (${3}, ${null})`);
        expect(notNullErr.reason._tag).toBe("ConstraintError");
        expect(notNullErr.isRetryable).toBe(false);
        expect(notNullErr.reason.cause).toBeInstanceOf(Error);

        const syntaxErr = yield* Effect.flip(sql`SELEC 1`);
        expect(syntaxErr.reason._tag).toBe("UnknownError");
        expect(syntaxErr.isRetryable).toBe(false);
      }),
    );
  });

  it("preserves falsy causes and handles throwing getters on driver errors", async () => {
    const db = trackDb(openDb());
    const diag = fakeSqliteDiagnostics(db);
    diag.warn.mockImplementation(() => { throw new Error("sink failed"); });
    const prepare = vi.spyOn(db, "prepare");
    const throwingGetters = ["errcode", "errno", "code"].map((key) =>
      Object.defineProperty({}, key, { get() { throw new Error("private getter"); } }),
    );
    for (const cause of [false, 0, "", null, undefined, ...throwingGetters]) {
      prepare.mockImplementationOnce(() => { throw cause; });
      const error = runSqlSync(
        db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* Effect.flip(sql`SELECT * FROM audit`);
        }),
      );
      expect(error.reason._tag).toBe("UnknownError");
      expect(error.reason.cause).toBe(cause);
    }
    await Promise.resolve();
  });
});

describe("prepared-statement cache", () => {
  it("reuses prepared statements, evicts LRU entries at capacity, and evicts on failure", async () => {
    const db = trackDb(openDb());

    const client = await Effect.runPromise(
      makeSqliteClient(db, { statementCacheSize: 2 }).pipe(Effect.provide(Reactivity.layer)),
    );

    const runQuery = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.runPromise(Effect.provideService(eff, SqlClient.SqlClient, client));

    // Cache hit on repeated query.
    await runQuery(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`SELECT ${1} AS a`;
      yield* sql`SELECT ${2} AS a`;
    }));
    expect(getSqliteClientCacheStats(client)).toMatchObject({ size: 1, misses: 1, hits: 1, evictions: 0 });

    // Fill cache to 2 entries (a, b), refresh a, add c -> b is evicted, a stays cached.
    await runQuery(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`SELECT ${1} AS b`;
      yield* sql`SELECT ${3} AS a`; // refreshes a
      yield* sql`SELECT ${1} AS c`; // evicts b
      yield* sql`SELECT ${4} AS a`; // cache hit!
    }));
    expect(getSqliteClientCacheStats(client)).toMatchObject({ size: 2, misses: 3, hits: 3, evictions: 1 });

    await runQuery(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`SELECT ${2} AS b`; // b was evicted -> re-prepared
    }));
    expect(getSqliteClientCacheStats(client)).toMatchObject({ size: 2, misses: 4, hits: 3, evictions: 2 });

    // Execution failure evicts the cached entry.
    db.exec("CREATE TABLE ephemeral (id INTEGER PRIMARY KEY)");
    await runQuery(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`SELECT id FROM ephemeral`;
      db.exec("DROP TABLE ephemeral");
      const err = yield* Effect.flip(sql`SELECT id FROM ephemeral`);
      expect(err).toBeInstanceOf(SqlError.SqlError);
      db.exec("CREATE TABLE ephemeral (id INTEGER PRIMARY KEY)");
      expect(yield* sql`SELECT id FROM ephemeral`).toEqual([]);
    }));
  });
});

describe("deferred slow/failed read+write diagnostics", () => {
  it("reports bounded allowlisted read+write slow and failure diagnostics without SQL or params", async () => {
    const db = trackDb(openDb());
    const diag = fakeSqliteDiagnostics(db);
    await Promise.resolve();
    let now = 0;
    diag.nowMs.mockImplementation(() => now);
    const warn = diag.warn;

    db.function("slow_fn", () => {
      now += 120;
      return 1;
    });

    runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Seed a row so WHERE slow_fn() = 1 evaluates on both read and update.
        yield* sql`INSERT INTO meta (key, value) VALUES (${"secret-key"}, ${"secret-val"})`;
        // Slow allowlisted read
        yield* sql`SELECT key FROM meta WHERE slow_fn() = 1`;
        // Slow allowlisted write
        yield* sql`UPDATE meta SET value = ${"v2"} WHERE key = ${"secret-key"} AND slow_fn() = 1`;
        // Failed unlisted write (table -> "other", no secret in log)
        yield* Effect.flip(sql`INSERT INTO private_secrets (token) VALUES (${"tok_12345"})`);
        // Failed allowlisted read
        yield* Effect.flip(sql`SELECT missing_col FROM tasks WHERE id = ${"secret-task"}`);
      }),
    );

    // Deferred: nothing emitted synchronously before microtask flush.
    expect(warn).not.toHaveBeenCalled();
    await Promise.resolve();

    expect(warn.mock.calls).toEqual([
      ["sqlite.read_slow", { op: "read", table: "meta", elapsed_ms: 120 }],
      ["sqlite.write_slow", { op: "write", table: "meta", elapsed_ms: 120 }],
      ["sqlite.write_failed", { op: "write", table: "other", elapsed_ms: 0, reason: "UnknownError" }],
      ["sqlite.read_failed", { op: "read", table: "tasks", elapsed_ms: 0, reason: "UnknownError" }],
    ]);

    const serialized = JSON.stringify(warn.mock.calls);
    expect(serialized).not.toContain("secret-key");
    expect(serialized).not.toContain("secret-val");
    expect(serialized).not.toContain("tok_12345");
    expect(serialized).not.toContain("private_secrets");
    expect(serialized).not.toContain("SELECT");
  });

  it.each(["commit", "rollback"] as const)(
    "defers slow and failed read+write diagnostics outside the transaction stack on %s",
    async (outcome) => {
      const db = trackDb(openDb());
      const diag = fakeSqliteDiagnostics(db);
      let now = 0;
      diag.nowMs.mockImplementation(() => now);
      const lockStates: boolean[] = [];
      diag.warn.mockImplementation(() => {
        lockStates.push(db.isTransaction);
        throw new Error("sink failed");
      });

      db.function("delay_fn", () => {
        now += 100;
        return 1;
      });

      const body = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO meta (key, value) VALUES (${"k"}, ${"1"})`;
            yield* sql`UPDATE meta SET value = ${"2"} WHERE key = ${"k"} AND delay_fn() = 1`;
            yield* sql`SELECT key FROM meta WHERE delay_fn() = 1`;
            yield* Effect.flip(sql`SELECT missing FROM tasks`);
            expect(lockStates).toEqual([]);
            if (outcome === "rollback") return yield* Effect.fail("abort-tx");
          }),
        );
      });

      if (outcome === "rollback") {
        expect(runSqlSync(db, Effect.flip(body))).toBe("abort-tx");
      } else {
        runSqlSync(db, body);
      }

      expect(db.isTransaction).toBe(false);
      expect(lockStates).toEqual([]);
      await Promise.resolve();
      expect(lockStates).toEqual([false, false, false]);
    },
  );

  it("also defers diagnostics outside legacy db.tx", async () => {
    const db = trackDb(openDb());
    const diag = fakeSqliteDiagnostics(db);
    const lockStates: boolean[] = [];
    diag.warn.mockImplementation(() => { lockStates.push(db.isTransaction); });

    tx(db, () => {
      runSqlSync(
        db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* Effect.flip(sql`SELECT missing FROM audit`);
        }),
      );
      expect(lockStates).toEqual([]);
    });

    await Promise.resolve();
    expect(lockStates).toEqual([false]);
  });

  it("enforces cooldown, bounded queue overflow without suppressing the next batch, and guarded clock", async () => {
    const db = trackDb(openDb());
    const diag = fakeSqliteDiagnostics(db);
    await Promise.resolve();
    let now = 0;
    const clock = diag.nowMs.mockImplementation(() => now);
    const warn = diag.warn;

    const failRead = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* Effect.flip(sql`SELECT * FROM missing_tbl`);
    });

    // Cooldown deduplicates within 60s.
    runSqlSync(db, failRead);
    runSqlSync(db, failRead);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(1);

    // Bounded queue (16): 17 distinct cooldown windows in one tick -> 16 emitted, 17th dropped without suppressing next batch.
    warn.mockClear();
    for (let i = 0; i < 17; i++) {
      now += 60_000;
      runSqlSync(db, failRead);
    }
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(16);

    runSqlSync(db, failRead);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(17);

    // Guarded clock: a throwing nowMs() drops diagnostic without changing result.
    warn.mockClear();
    clock.mockImplementation(() => { throw new Error("broken clock"); });
    const rows = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ v: number }>`SELECT 7 AS v`;
      }),
    );
    expect(rows).toEqual([{ v: 7 }]);
    await Promise.resolve();
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps single-statement unprepared queries with semicolons in literals or comments returning rows", () => {
    const db = trackDb(openDb());
    const result = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const literal = yield* sql.unsafe<{ x: string }>("SELECT 'a; b' AS x").unprepared;
        const comment = yield* sql.unsafe<{ x: number }>("SELECT /* ; */ 1 AS x -- trailing ; text\n").unprepared;
        const multi = yield* sql.unsafe("CREATE TABLE tmp_multi (id INTEGER); INSERT INTO tmp_multi VALUES (42)").unprepared;
        const after = yield* sql<{ id: number }>`SELECT id FROM tmp_multi`;
        return { literal, comment, multi, after };
      }),
    );
    expect(result.literal).toEqual([{ x: "a; b" }]);
    expect(result.comment).toEqual([{ x: 1 }]);
    expect(result.multi).toEqual([]);
    expect(result.after).toEqual([{ id: 42 }]);
  });
});
