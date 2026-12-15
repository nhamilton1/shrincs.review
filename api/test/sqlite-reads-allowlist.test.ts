import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.ts";
import { healthz } from "../src/server.ts";
import { getSqliteReadCacheStats, runSqlRead } from "../src/sqlite-reads.ts";

afterEach(() => vi.restoreAllMocks());

const NEWLY_ALLOWLISTED_TABLES = [
  "sessions",
  "designations",
  "graveyard_mission_leases",
  "implementer_entries",
  "misalignment_checks",
  "schema_version",
  "triage_proposals",
  "auto_review_jobs",
  "bug_reports",
  "operator_audit",
] as const;

describe("sqlite-reads diagnostic table allowlist", () => {
  it("attributes every schema table created by openDb() by name instead of 'other'", async () => {
    const db = openDb(":memory:");
    try {
      const schemaTables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(schemaTables).toHaveLength(43);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const failure = new Error("synthetic read failure");
      vi.spyOn(db, "prepare").mockImplementation(() => { throw failure; });

      for (const { name } of schemaTables) {
        const read = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* Effect.flip(sql.unsafe(`SELECT * FROM ${name}`));
        });
        const err = runSqlRead(db, read);
        expect(err.reason.cause).toBe(failure);
        // Drain each warning so we never hit MAX_PENDING_READ_WARNINGS (16).
        await Promise.resolve();
        now += 10;
      }

      const reportedTables = warn.mock.calls.map((call) => (call[1] as { table: string }).table);
      expect(reportedTables).toEqual(schemaTables.map((row) => row.name));
      expect(reportedTables).not.toContain("other");
    } finally {
      db.close();
    }
  });

  it("attributes newly allowlisted tables on slow reads as well as failed reads", async () => {
    const db = openDb(":memory:");
    try {
      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      db.function("simulate_slow", () => {
        now += 150;
        return 1;
      });

      for (const table of NEWLY_ALLOWLISTED_TABLES) {
        const slowRead = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql.unsafe(`SELECT simulate_slow() AS delayed, count(*) AS n FROM ${table}`);
        });
        expect(runSqlRead(db, slowRead)).toEqual([{ delayed: 1, n: table === "schema_version" ? 1 : 0 }]);
        await Promise.resolve();
      }

      expect(warn.mock.calls.map(([event, fields]) => [event, (fields as { table: string }).table])).toEqual(
        NEWLY_ALLOWLISTED_TABLES.map((table) => ["sqlite.read_slow", table]),
      );
    } finally {
      db.close();
    }
  });

  it("strips SQL comments, whitespace, string literals, and main/quoted qualifiers before FROM attribution", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const failure = new Error("comment attribution failure");
      vi.spyOn(db, "prepare").mockImplementation(() => { throw failure; });

      const cases: ReadonlyArray<readonly [string, string]> = [
        ["SELECT /* FROM fake_table */ id FROM sessions", "sessions"],
        ["SELECT id -- FROM fake_table\nFROM designations", "designations"],
        ["SELECT id FROM /* inline comment */ graveyard_mission_leases", "graveyard_mission_leases"],
        ["SELECT id FROM -- line comment\n  implementer_entries", "implementer_entries"],
        ["SELECT 'FROM fake_table' AS label, id FROM main.\"misalignment_checks\"", "misalignment_checks"],
        ["SELECT 'escaped '' FROM fake' AS label FROM SESSIONS", "sessions"],
      ];

      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      for (const [query] of cases) {
        const err = runSqlRead(
          db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* Effect.flip(sql.unsafe(query));
          }),
        );
        expect(err.reason.cause).toBe(failure);
        await Promise.resolve();
        // Advance past the 60s cooldown so the repeated `sessions` case emits again.
        now += 61_000;
      }

      expect(warn.mock.calls.map(([, fields]) => (fields as { table: string }).table)).toEqual(
        cases.map(([, expected]) => expected),
      );
    } finally {
      db.close();
    }
  });

  it("maps unknown or unlisted tables to 'other' without leaking table names or SQL", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const failure = new Error("secret_db_error");
      vi.spyOn(db, "prepare").mockImplementation(() => { throw failure; });

      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const queries = [
        "SELECT secret_col FROM private_custom_table WHERE token = 'secret-val'",
        "SELECT /* FROM sessions */ * FROM unlisted_shadow_table",
        "SELECT 1",
      ];

      for (const query of queries) {
        runSqlRead(
          db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* Effect.flip(sql.unsafe(query));
          }),
        );
        await Promise.resolve();
        now += 61_000;
      }

      expect(warn).toHaveBeenCalledTimes(queries.length);
      for (const [event, fields] of warn.mock.calls) {
        expect(event).toBe("sqlite.read_failed");
        expect(fields).toEqual({
          table: "other",
          elapsed_ms: expect.any(Number),
          reason: "UnknownError",
        });
        const serialized = JSON.stringify(fields);
        expect(serialized).not.toContain("private_custom_table");
        expect(serialized).not.toContain("unlisted_shadow_table");
        expect(serialized).not.toContain("secret-val");
        expect(serialized).not.toContain("secret_db_error");
      }
    } finally {
      db.close();
    }
  });
});

describe("server healthz() via runSqlRead", () => {
  it("returns 200 { ok: true } and executes through the sqlite-reads client cache", async () => {
    const db = openDb(":memory:");
    try {
      expect(getSqliteReadCacheStats(db)).toBeUndefined();

      const first = healthz(db);
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe("application/json");
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(first.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await first.text()).toBe('{"ok":true}\n');
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 0, misses: 1 });

      const second = healthz(db);
      expect(second.status).toBe(200);
      expect(await second.text()).toBe('{"ok":true}\n');
      expect(getSqliteReadCacheStats(db)).toMatchObject({ size: 1, hits: 1, misses: 1 });
    } finally {
      db.close();
    }
  });

  it("returns 503 { ok: false } when the database is closed", async () => {
    const db = openDb(":memory:");
    db.close();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = healthz(db);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe('{"ok":false}\n');

    await Promise.resolve();
    expect(warn).toHaveBeenCalledWith("sqlite.read_failed", {
      table: "other",
      elapsed_ms: expect.any(Number),
      reason: expect.any(String),
    });
  });

  it("returns 503 { ok: false } when the database probe throws without leaking error details", async () => {
    const db = openDb(":memory:");
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const prepare = vi.spyOn(db, "prepare").mockImplementation(() => {
        throw new Error("private sqlite path /var/lib/secret.db");
      });

      const res = healthz(db);
      expect(prepare).toHaveBeenCalledWith("SELECT 1");
      expect(res.status).toBe(503);
      const body = await res.text();
      expect(body).toBe('{"ok":false}\n');
      expect(body).not.toContain("secret.db");
    } finally {
      db.close();
    }
  });
});
