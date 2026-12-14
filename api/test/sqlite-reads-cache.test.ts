import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb, run, tx } from "../src/db.ts";
import {
  getSqliteReadCacheStats,
  getSqliteReadClient,
  runSqlRead,
  sqliteReadLayer,
} from "../src/sqlite-reads.ts";

afterEach(() => vi.restoreAllMocks());

describe("sqliteReadLayer and runSqlRead WeakMap caching", () => {
  it("reuses the same read-only SqlClient and Layer per Db and isolates distinct databases", () => {
    const db1 = openDb(":memory:");
    const db2 = openDb(":memory:");
    try {
      expect(getSqliteReadCacheStats(db1)).toBeUndefined();

      const layer1a = sqliteReadLayer(db1);
      const layer1b = sqliteReadLayer(db1);
      const layer2 = sqliteReadLayer(db2);
      expect(layer1a).toBe(layer1b);
      expect(layer1a).not.toBe(layer2);

      const client1a = getSqliteReadClient(db1);
      const client1b = getSqliteReadClient(db1);
      const client2 = getSqliteReadClient(db2);
      expect(client1a).toBe(client1b);
      expect(client1a).not.toBe(client2);

      const customLayer = sqliteReadLayer(db1, { statementCacheSize: 2 });
      expect(customLayer).not.toBe(layer1a);
    } finally {
      db1.close();
      db2.close();
    }
  });

  it("shares the cached client and statement cache between runSqlRead and sqliteReadLayer", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
      db.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("a", 1);
      db.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("b", 2);

      const readKey = (k: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ k: string; v: number }>`SELECT k, v FROM kv WHERE k = ${k}`;
        });

      expect(runSqlRead(db, readKey("a"))).toEqual([{ k: "a", v: 1 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, maxSize: 256, hits: 0, misses: 1, evictions: 0 });

      expect(Effect.runSync(readKey("b").pipe(Effect.provide(sqliteReadLayer(db))))).toEqual([{ k: "b", v: 2 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, maxSize: 256, hits: 1, misses: 1, evictions: 0 });
    } finally {
      db.close();
    }
  });
});

describe("bounded LRU prepared-statement cache", () => {
  it("caps cached statements at 256 and evicts the least-recently-used SQL string", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const queryIndex = (n: number) =>
        runSqlRead(
          db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql.unsafe<{ v: number }>(`SELECT ${n} AS v`);
          }),
        );

      for (let i = 1; i <= 256; i++) {
        expect(queryIndex(i)).toEqual([{ v: i }]);
      }
      expect(getSqliteReadCacheStats(db)).toEqual({
        size: 256,
        maxSize: 256,
        hits: 0,
        misses: 256,
        evictions: 0,
      });

      // Refresh entry 1 so entry 2 becomes the LRU victim.
      expect(queryIndex(1)).toEqual([{ v: 1 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 256, hits: 1, misses: 256, evictions: 0 });

      // Inserting entry 257 must evict entry 2, leaving entry 1 cached.
      expect(queryIndex(257)).toEqual([{ v: 257 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 256, hits: 1, misses: 257, evictions: 1 });

      // Entry 1 is still a hit.
      expect(queryIndex(1)).toEqual([{ v: 1 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 256, hits: 2, misses: 257, evictions: 1 });

      // Entry 2 was evicted, so re-running it is a miss (and evicts entry 3).
      expect(queryIndex(2)).toEqual([{ v: 2 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 256, hits: 2, misses: 258, evictions: 2 });
    } finally {
      db.close();
    }
  });

  it("supports custom statementCacheSize options including disabled caching", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const size of [0, -5, Number.NaN]) {
        const layer = sqliteReadLayer(db, { statementCacheSize: size });
        const rows = Effect.runSync(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ n: number }>`SELECT ${7} AS n`;
          }).pipe(Effect.provide(layer)),
        );
        expect(rows).toEqual([{ n: 7 }]);
      }
      // Custom layers do not initialize or mutate the default WeakMap entry.
      expect(getSqliteReadCacheStats(db)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("evicts a cached statement on execution failure and recovers after schema recreation", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE scratch (id INTEGER PRIMARY KEY)");
      db.prepare("INSERT INTO scratch (id) VALUES (1)").run();

      const readScratch = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: number }>`SELECT id FROM scratch`;
      });

      expect(runSqlRead(db, readScratch)).toEqual([{ id: 1 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 0, misses: 1 });

      // Drop the table so executing the cached statement fails and evicts the entry.
      db.exec("DROP TABLE scratch");
      const err = runSqlRead(db, Effect.flip(readScratch));
      expect(err).toBeInstanceOf(SqlError.SqlError);
      expect(err.reason.cause).toBeInstanceOf(Error);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 0, hits: 1, misses: 1 });

      // Recreating the table re-prepares cleanly.
      db.exec("CREATE TABLE scratch (id INTEGER PRIMARY KEY)");
      db.prepare("INSERT INTO scratch (id) VALUES (2)").run();
      expect(runSqlRead(db, readScratch)).toEqual([{ id: 2 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 1, misses: 2 });
    } finally {
      db.close();
    }
  });

  it("evicts a cached statement on SQLITE_BUSY and preserves retryable LockTimeoutError classification", () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-reads-cache-busy-"));
    const path = join(dir, "busy.sqlite");
    const writer = new DatabaseSync(path);
    const reader = new DatabaseSync(path);
    try {
      writer.exec("CREATE TABLE locked_cache (id INTEGER PRIMARY KEY); INSERT INTO locked_cache VALUES (1)");
      reader.exec("PRAGMA busy_timeout = 0");

      const readRows = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: number }>`SELECT id FROM locked_cache`;
      });

      // Warm the statement cache on reader first.
      expect(runSqlRead(reader, readRows)).toEqual([{ id: 1 }]);
      expect(getSqliteReadCacheStats(reader)).toMatchObject({ size: 1, hits: 0, misses: 1 });

      // Lock the database exclusively from writer so cached statement execution hits SQLITE_BUSY.
      writer.exec("BEGIN EXCLUSIVE");
      const err = runSqlRead(reader, Effect.flip(readRows));
      expect(err).toBeInstanceOf(SqlError.SqlError);
      expect(err.reason._tag).toBe("LockTimeoutError");
      expect(err.isRetryable).toBe(true);
      expect(err.reason.cause).toMatchObject({ errcode: 5, code: "ERR_SQLITE_ERROR" });
      expect(getSqliteReadCacheStats(reader)).toMatchObject({ size: 0, hits: 1, misses: 1 });
    } finally {
      try { writer.exec("ROLLBACK"); } catch { /* ignore */ }
      reader.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("spy and monkey-patch compatibility on db.prepare", () => {
  it("bypasses the statement cache while vi.spyOn(db, 'prepare') is active and resumes after restore", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const readVal = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ v: number }>`SELECT 42 AS v`;
      });

      // Warm cache before installing spy.
      expect(runSqlRead(db, readVal)).toEqual([{ v: 42 }]);
      expect(runSqlRead(db, readVal)).toEqual([{ v: 42 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 1, misses: 1 });

      // Spy on db.prepare: must observe calls and honor mockImplementationOnce on already-cached SQL.
      const failure = new Error("injected prepare failure");
      const spy = vi.spyOn(db, "prepare");
      expect(runSqlRead(db, readVal)).toEqual([{ v: 42 }]);
      spy.mockImplementationOnce(() => { throw failure; });
      const err = runSqlRead(db, Effect.flip(readVal));
      expect(err.reason.cause).toBe(failure);
      expect(spy).toHaveBeenCalledTimes(2);
      // Cache stats did not advance while spied.
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 1, misses: 1 });

      // After restore, caching resumes cleanly.
      spy.mockRestore();
      expect(runSqlRead(db, readVal)).toEqual([{ v: 42 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 2, misses: 1 });
    } finally {
      db.close();
    }
  });

  it("bypasses the statement cache when db.prepare is monkey-patched and resumes when restored", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const readVal = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ v: number }>`SELECT 99 AS v`;
      });

      // Warm cache first.
      expect(runSqlRead(db, readVal)).toEqual([{ v: 99 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 0, misses: 1 });

      // Monkey-patch db.prepare (mirrors watch() in active-window.test.ts).
      const seen: string[] = [];
      const original = db.prepare;
      (db as unknown as { prepare: typeof db.prepare }).prepare = (sqlText: string) => {
        seen.push(sqlText);
        return original.call(db, sqlText);
      };
      try {
        expect(runSqlRead(db, readVal)).toEqual([{ v: 99 }]);
        expect(seen).toEqual(["SELECT 99 AS v"]);
      } finally {
        (db as unknown as { prepare: typeof db.prepare }).prepare = original;
      }

      // Restored native prepare resumes cache hits.
      expect(runSqlRead(db, readVal)).toEqual([{ v: 99 }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 1, misses: 1 });
    } finally {
      db.close();
    }
  });
});

describe("read-only guardrails and synchronous transaction boundaries", () => {
  it("still rejects writes, semicolons, invalid params, and transactions without caching them", () => {
    const db = openDb(":memory:");
    try {
      const checks = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        expect(yield* Effect.flip(sql`INSERT INTO meta VALUES ('k', 'v')`)).toBeInstanceOf(SqlError.SqlError);
        expect(yield* Effect.flip(sql.unsafe("SELECT 1; SELECT 2"))).toBeInstanceOf(SqlError.SqlError);
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, true]) {
          expect(yield* Effect.flip(sql`SELECT ${bad}`)).toBeInstanceOf(SqlError.SqlError);
        }
        expect(yield* Effect.flip(sql.withTransaction(sql`SELECT 1`))).toBeInstanceOf(SqlError.SqlError);
        expect(yield* Effect.flip(Effect.scoped(sql.reserve))).toBeInstanceOf(SqlError.SqlError);
        expect(yield* sql`SELECT * FROM meta`).toEqual([]);
      });
      runSqlRead(db, checks);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 0, misses: 1 });
    } finally {
      db.close();
    }
  });

  it("reads uncommitted writes synchronously inside db.tx and respects rollback with a warm cache", () => {
    const db = openDb(":memory:");
    try {
      run(db, "INSERT INTO meta (key, value) VALUES ('k', 'v0')");
      const readMeta = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = ${"k"}`;
      });

      // Warm cache before transaction.
      expect(runSqlRead(db, readMeta)).toEqual([{ value: "v0" }]);

      expect(() =>
        tx(db, () => {
          run(db, "UPDATE meta SET value = 'v1' WHERE key = 'k'");
          expect(runSqlRead(db, readMeta)).toEqual([{ value: "v1" }]);
          throw new Error("abort tx");
        }),
      ).toThrow("abort tx");

      expect(runSqlRead(db, readMeta)).toEqual([{ value: "v0" }]);
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 2, misses: 1 });
    } finally {
      db.close();
    }
  });
});
