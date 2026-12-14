import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Deferred, Effect, Fiber } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMeta, migrate, openDb, setMeta, tx, type Db } from "../src/db.ts";
import {
  getSqliteClient,
  getSqliteClientCacheStats,
  runSqlSync,
  runSqlTransactionSync,
  sqliteClientLayer,
  txEffect,
} from "../src/sqlite-client.ts";
import { getSqliteReadCacheStats } from "../src/sqlite-reads.ts";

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

describe("unified transaction engine: nested tx inside sql.withTransaction", () => {
  it("joins outer sql.withTransaction via savepoint, isolates WAL readers until outer commit, and supports partial rollback", () => {
    const path = makeTempFile("db-effect-tx-nested-");
    const db = openFileDb(path);
    const reader = openFileDb(path, 0);
    const committed: string[] = [];

    const result = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO meta (key, value) VALUES (${"outer"}, ${"1"})`;
            yield* sql.afterCommit(Effect.sync(() => { committed.push("outer"); }));

            // Nested tx succeeds inside sql.withTransaction -> RELEASE SAVEPOINT, NOT committed yet.
            const innerVal = tx(db, () => {
              setMeta(db, "inner-ok", "1");
              runSqlSync(
                db,
                Effect.gen(function* () {
                  const innerSql = yield* SqlClient.SqlClient;
                  yield* innerSql.afterCommit(Effect.sync(() => { committed.push("inner-ok"); }));
                }),
              );
              return "ok";
            });
            expect(innerVal).toBe("ok");
            expect(getMeta(db, "inner-ok")).toBe("1");
            expect(getMeta(reader, "inner-ok")).toBeUndefined();
            expect(committed).toEqual([]);

            // Caught inner tx failure rolls back only its savepoint and discards its afterCommit callback.
            expect(() =>
              tx(db, () => {
                setMeta(db, "inner-fail", "1");
                runSqlSync(
                  db,
                  Effect.gen(function* () {
                    const innerSql = yield* SqlClient.SqlClient;
                    yield* innerSql.afterCommit(Effect.sync(() => { committed.push("inner-fail"); }));
                  }),
                );
                throw new Error("inner-boom");
              }),
            ).toThrow("inner-boom");

            expect(getMeta(db, "outer")).toBe("1");
            expect(getMeta(db, "inner-ok")).toBe("1");
            expect(getMeta(db, "inner-fail")).toBeUndefined();
            return "done";
          }),
        );
      }),
    );

    expect(result).toBe("done");
    expect(db.isTransaction).toBe(false);
    expect(getMeta(reader, "outer")).toBe("1");
    expect(getMeta(reader, "inner-ok")).toBe("1");
    expect(getMeta(reader, "inner-fail")).toBeUndefined();
    expect(committed).toEqual(["outer", "inner-ok"]);
  });

  it("rolls back nested tx writes when the enclosing sql.withTransaction fails (including under Effect.runPromise and custom client options)", async () => {
    const db = trackDb(openDb());

    const err = await Effect.runPromise(
      Effect.flip(
        txEffect(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO meta (key, value) VALUES (${"outer"}, ${"1"})`;
            tx(db, () => {
              setMeta(db, "nested-tx", "1");
            });
            expect(getMeta(db, "nested-tx")).toBe("1");
            return yield* Effect.fail("abort-outer");
          }),
        ),
      ).pipe(Effect.provide(sqliteClientLayer(db, { statementCacheSize: 8 }))),
    );

    expect(err).toBe("abort-outer");
    expect(db.isTransaction).toBe(false);
    expect(getMeta(db, "outer")).toBeUndefined();
    expect(getMeta(db, "nested-tx")).toBeUndefined();
  });
});

describe("unified transaction engine: sql.withTransaction and txEffect inside tx", () => {
  it("reuses active connection without deadlocking Semaphore(1) and rolls back failed nested savepoints", () => {
    const path = makeTempFile("db-effect-tx-inner-sql-");
    const db = openFileDb(path);
    const reader = openFileDb(path, 0);

    const out = tx(db, () => {
      setMeta(db, "outer", "1");

      // Nested sql.withTransaction succeeds via SAVEPOINT.
      const nestedOk = runSqlSync(
        db,
        txEffect(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO meta (key, value) VALUES (${"sql-ok"}, ${"1"})`;
            // Deeply interleaved tx inside txEffect inside tx.
            const deep = tx(db, () => {
              setMeta(db, "deep-tx", "1");
              return 7;
            });
            return deep * 6;
          }),
        ),
      );
      expect(nestedOk).toBe(42);
      expect(getMeta(reader, "sql-ok")).toBeUndefined();

      // Nested sql.withTransaction fails -> rolls back only its savepoint.
      const nestedErr = runSqlSync(
        db,
        Effect.flip(
          txEffect(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO meta (key, value) VALUES (${"sql-fail"}, ${"1"})`;
              tx(db, () => {
                setMeta(db, "deep-tx-fail", "1");
              });
              return yield* Effect.fail("sql-savepoint-boom");
            }),
          ),
        ),
      );
      expect(nestedErr).toBe("sql-savepoint-boom");

      expect(getMeta(db, "sql-fail")).toBeUndefined();
      expect(getMeta(db, "deep-tx-fail")).toBeUndefined();
      expect(getMeta(db, "sql-ok")).toBe("1");
      expect(getMeta(db, "deep-tx")).toBe("1");
      return nestedOk;
    });

    expect(out).toBe(42);
    expect(db.isTransaction).toBe(false);
    expect(getMeta(reader, "outer")).toBe("1");
    expect(getMeta(reader, "sql-ok")).toBe("1");
    expect(getMeta(reader, "deep-tx")).toBe("1");
    expect(getMeta(reader, "sql-fail")).toBeUndefined();
    expect(getMeta(reader, "deep-tx-fail")).toBeUndefined();
  });

  it("cleans up via onCommitFailure when COMMIT fails on a deferred foreign key inside tx", () => {
    const db = trackDb(openDb());
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED
      );
    `);

    expect(() =>
      tx(db, () => {
        runSqlSync(
          db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO children (id, parent_id) VALUES (${1}, ${999})`;
          }),
        );
      }),
    ).toThrow(/foreign key/i);

    expect(db.isTransaction).toBe(false);
    tx(db, () => {
      setMeta(db, "after-fk-fail", "ok");
    });
    expect(getMeta(db, "after-fk-fail")).toBe("ok");
  });

  it("does not hijack a suspended async fiber's transaction when tx or runSqlSync is called from outside", async () => {
    const db = trackDb(openDb());
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();

    const holder = Effect.runFork(
      txEffect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO meta (key, value) VALUES (${"async-holder"}, ${"1"})`;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }),
      ).pipe(Effect.provide(sqliteClientLayer(db))),
    );

    await Effect.runPromise(Deferred.await(entered));

    expect(() => tx(db, () => setMeta(db, "intruder", "1"))).toThrow(/asynchronous|runSync/i);

    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(holder));

    expect(getMeta(db, "async-holder")).toBe("1");
    expect(getMeta(db, "intruder")).toBeUndefined();
  });
});

describe("domain error identity preservation", () => {
  class DomainConflictError extends Error {
    readonly code = "DOMAIN_CONFLICT";
    constructor(message: string) {
      super(message);
      this.name = "DomainConflictError";
    }
  }

  it("preserves exact object identity for custom errors and non-Error throws without wrapping in SqlError", () => {
    const db = trackDb(openDb());
    const domainErr = new DomainConflictError("lease already held");
    const plainObj = { tag: "conflict", status: 409 };

    for (const thrown of [domainErr, plainObj, "string-error", 0, "", null] as const) {
      let caught: unknown = Symbol("not-caught");
      try {
        tx(db, () => {
          setMeta(db, "rolled-back", "1");
          throw thrown;
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBe(thrown);
      expect(SqlError.isSqlError(caught)).toBe(false);
      expect(getMeta(db, "rolled-back")).toBeUndefined();
      expect(db.isTransaction).toBe(false);
    }

    // Also preserves identity when nested inside sql.withTransaction.
    runSqlSync(
      db,
      txEffect(
        Effect.sync(() => {
          let caught: unknown;
          try {
            runSqlTransactionSync(db, () => {
              setMeta(db, "nested-rollback", "1");
              throw domainErr;
            });
          } catch (e) {
            caught = e;
          }
          expect(caught).toBe(domainErr);
          expect(getMeta(db, "nested-rollback")).toBeUndefined();
        }),
      ),
    );
  });
});

describe("async, Effect, Promise, and thenable refusal in tx", () => {
  it("refuses AsyncFunction before invocation with exact TypeError message", () => {
    const db = trackDb(openDb());
    let invoked = false;
    const asyncBody = async () => {
      invoked = true;
      setMeta(db, "never", "1");
    };

    let caught: unknown;
    try {
      // @ts-expect-error async tx body must be refused at compile time too
      tx(db, asyncBody);
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as TypeError).message).toBe("tx body is async; transaction bodies must be synchronous");
    expect(invoked).toBe(false);
    expect(db.isTransaction).toBe(false);
  });

  it("refuses lazy Effect, Promise, and custom lazy thenable with exact TypeError messages and rolls back writes", async () => {
    const db = trackDb(openDb());

    // Lazy Effect
    let effectErr: unknown;
    try {
      // @ts-expect-error Effect return must be refused at compile time too
      tx(db, () => {
        setMeta(db, "effect-partial", "1");
        return Effect.succeed(1);
      });
    } catch (e) {
      effectErr = e;
    }
    expect(effectErr).toBeInstanceOf(TypeError);
    expect((effectErr as TypeError).message).toBe(
      "tx body returned a lazy Effect; transaction bodies must be synchronous",
    );
    expect(getMeta(db, "effect-partial")).toBeUndefined();

    // Rejected Promise (observed without unhandled rejection)
    let promiseErr: unknown;
    try {
      // @ts-expect-error Promise return must be refused at compile time too
      tx(db, () => {
        setMeta(db, "promise-partial", "1");
        return Promise.reject(new Error("late rejection"));
      });
    } catch (e) {
      promiseErr = e;
    }
    expect(promiseErr).toBeInstanceOf(TypeError);
    expect((promiseErr as TypeError).message).toBe(
      "tx body returned a promise; transaction bodies must be synchronous",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(getMeta(db, "promise-partial")).toBeUndefined();

    // Custom lazy thenable (must not call .then)
    const then = vi.fn();
    let thenableErr: unknown;
    try {
      tx(db, (): unknown => {
        setMeta(db, "thenable-partial", "1");
        // oxlint-disable-next-line unicorn/no-thenable -- testing custom lazy-thenable refusal
        return { then };
      });
    } catch (e) {
      thenableErr = e;
    }
    expect(thenableErr).toBeInstanceOf(TypeError);
    expect((thenableErr as TypeError).message).toBe(
      "tx body returned a promise; transaction bodies must be synchronous",
    );
    expect(then).not.toHaveBeenCalled();
    expect(getMeta(db, "thenable-partial")).toBeUndefined();
    expect(db.isTransaction).toBe(false);
  });

  it("refuses a nested Effect/Promise inside sql.withTransaction without aborting the outer transaction", () => {
    const db = trackDb(openDb());
    runSqlSync(
      db,
      txEffect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO meta (key, value) VALUES (${"outer"}, ${"keep"})`;
          expect(() =>
            tx(db, (): unknown => {
              setMeta(db, "inner-bad", "drop");
              return Effect.void;
            }),
          ).toThrow("tx body returned a lazy Effect; transaction bodies must be synchronous");
        }),
      ),
    );
    expect(getMeta(db, "outer")).toBe("keep");
    expect(getMeta(db, "inner-bad")).toBeUndefined();
  });
});

describe("getMeta, setMeta, and migrate on Effect SQL", () => {
  it("reads via runSqlRead and writes via runSqlSync with upsert semantics and rollback isolation", () => {
    const db = trackDb(openDb());
    expect(getMeta(db, "missing")).toBeUndefined();

    setMeta(db, "k", "v1");
    expect(getMeta(db, "k")).toBe("v1");
    setMeta(db, "k", "v2");
    expect(getMeta(db, "k")).toBe("v2");

    // Read-only cache served getMeta and read-write cache served setMeta.
    expect(getSqliteReadCacheStats(db)?.size).toBeGreaterThanOrEqual(1);
    expect(getSqliteClientCacheStats(db)?.size).toBeGreaterThanOrEqual(1);

    expect(() =>
      tx(db, () => {
        setMeta(db, "k", "v3-uncommitted");
        expect(getMeta(db, "k")).toBe("v3-uncommitted");
        throw new Error("rollback meta");
      }),
    ).toThrow("rollback meta");
    expect(getMeta(db, "k")).toBe("v2");
  });

  it("applies all migrations atomically via migrate(db) and is idempotent on repeated calls", () => {
    const db = trackDb(new DatabaseSync(":memory:"));
    migrate(db);

    const versionAfterFirst = runSqlSync(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ version: number }>`SELECT version FROM schema_version`;
      }),
    );
    expect(versionAfterFirst).toHaveLength(1);
    expect(versionAfterFirst[0]!.version).toBeGreaterThanOrEqual(18);

    setMeta(db, "persist", "yes");
    migrate(db);
    expect(getMeta(db, "persist")).toBe("yes");
    expect(db.isTransaction).toBe(false);
  });
});

describe("db.prepare spy bypass and LRU cache stats in sqlite-client", () => {
  it("bypasses the LRU cache while vi.spyOn(db, 'prepare') is active, prevents cache poisoning, and resumes after restore", () => {
    const db = trackDb(openDb());
    getSqliteClient(db);

    const readVal = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ v: number }>`SELECT 123 AS v`;
    });

    // Warm the read-write client cache.
    expect(runSqlSync(db, readVal)).toEqual([{ v: 123 }]);
    const statsAfterFirst = getSqliteClientCacheStats(db)!;
    expect(runSqlSync(db, readVal)).toEqual([{ v: 123 }]);
    const statsAfterHit = getSqliteClientCacheStats(db)!;
    expect(statsAfterHit.hits).toBe(statsAfterFirst.hits + 1);
    expect(statsAfterHit.misses).toBe(statsAfterFirst.misses);

    // Install spy on db.prepare: must observe every call and honor mockImplementationOnce on already-cached SQL.
    const spy = vi.spyOn(db, "prepare");
    expect(runSqlSync(db, readVal)).toEqual([{ v: 123 }]);
    const injected = new Error("injected prepare failure");
    spy.mockImplementationOnce(() => {
      throw injected;
    });
    const err = runSqlSync(db, Effect.flip(readVal));
    expect(err).toBeInstanceOf(SqlError.SqlError);
    expect(err.reason.cause).toBe(injected);
    expect(spy).toHaveBeenCalledTimes(2);

    // Cache stats and cached entries were not altered or evicted while spied.
    const statsWhileSpied = getSqliteClientCacheStats(db)!;
    expect(statsWhileSpied).toEqual(statsAfterHit);

    // Restoring native db.prepare resumes LRU cache hits cleanly.
    spy.mockRestore();
    expect(runSqlSync(db, readVal)).toEqual([{ v: 123 }]);
    const statsAfterRestore = getSqliteClientCacheStats(db)!;
    expect(statsAfterRestore.hits).toBe(statsAfterHit.hits + 1);
    expect(statsAfterRestore.misses).toBe(statsAfterHit.misses);
  });

  it("bypasses the LRU cache when db.prepare is monkey-patched and resumes after restoration", () => {
    const db = trackDb(openDb());
    const readVal = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ v: number }>`SELECT 456 AS v`;
    });

    expect(runSqlSync(db, readVal)).toEqual([{ v: 456 }]);
    const statsBeforePatch = getSqliteClientCacheStats(db)!;

    const seen: string[] = [];
    const original = db.prepare;
    (db as unknown as { prepare: typeof db.prepare }).prepare = (sqlText: string) => {
      seen.push(sqlText);
      return original.call(db, sqlText);
    };
    try {
      expect(runSqlSync(db, readVal)).toEqual([{ v: 456 }]);
      expect(seen).toEqual(["SELECT 456 AS v"]);
    } finally {
      (db as unknown as { prepare: typeof db.prepare }).prepare = original;
    }

    expect(runSqlSync(db, readVal)).toEqual([{ v: 456 }]);
    const statsAfterRestore = getSqliteClientCacheStats(db)!;
    expect(statsAfterRestore.hits).toBe(statsBeforePatch.hits + 1);
  });

  it("evicts a stale cached statement when native execution fails and recovers afterwards", () => {
    const db = trackDb(openDb());
    db.exec("CREATE TABLE ephemeral_cache_test (id INTEGER PRIMARY KEY)");
    const readEphemeral = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ id: number }>`SELECT id FROM ephemeral_cache_test`;
    });

    expect(runSqlSync(db, readEphemeral)).toEqual([]);
    const sizeBeforeDrop = getSqliteClientCacheStats(db)!.size;

    db.exec("DROP TABLE ephemeral_cache_test");
    const err = runSqlSync(db, Effect.flip(readEphemeral));
    expect(err).toBeInstanceOf(SqlError.SqlError);
    expect(getSqliteClientCacheStats(db)!.size).toBe(sizeBeforeDrop - 1);

    db.exec("CREATE TABLE ephemeral_cache_test (id INTEGER PRIMARY KEY)");
    expect(runSqlSync(db, readEphemeral)).toEqual([]);
  });
});
