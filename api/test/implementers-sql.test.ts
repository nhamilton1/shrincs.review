import { isEnvelope } from "@shrincs/checker";
import { it as effectIt } from "@effect/vitest";
import { Effect } from "effect";
import { SqlError } from "effect/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb, run, tx } from "../src/db.ts";
import {
  addContext,
  allEntries,
  entriesWith,
  IMPLEMENTER_ONLY,
  readImplementerEntries,
  subjectView,
} from "../src/implementers.ts";
import { sqliteReadLayer } from "../src/sqlite-reads.ts";
import { makeEnv } from "./helpers.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

const IMPL_A = 7_000_101;
const IMPL_B = 7_000_102;
const MISSING_AUTHOR = 7_000_199;

const ENTRY_VIEW_KEYS = [
  "id",
  "label",
  "kind",
  "subject",
  "author",
  "author_login",
  "version",
  "supersedes",
  "superseded_by",
  "category",
  "link",
  "round_task",
  "at",
  "body",
];

function seedEntries(db: ReturnType<typeof openDb>) {
  run(
    db,
    "INSERT INTO people (id, login, created_at, updated_at) VALUES (?, ?, ?, ?)",
    IMPL_A,
    "impl-a",
    "2025-01-01T00:00:00.000Z",
    "2026-12-01T00:00:00.000Z",
  );
  run(
    db,
    "INSERT INTO people (id, login, created_at, updated_at) VALUES (?, ?, ?, ?)",
    IMPL_B,
    "impl-b",
    "2025-01-01T00:00:00.000Z",
    "2026-12-01T00:00:00.000Z",
  );

  const rows: ReadonlyArray<[string, string, string, number, number, string | null, string | null, string, string | null, string | null, string | null, string]> = [
    ["IMN-000001", "context", "FND-000001", IMPL_A, 1, null, "pointers", "First version", null, null, null, "2026-12-10T01:00:00.000Z"],
    // Same timestamp as IMN-000003 to test deterministic `(at, id)` tie-breaking.
    ["IMN-000002", "context", "FND-000001", IMPL_A, 2, "IMN-000001", "already-fixed", "Second version", "a".repeat(40), null, null, "2026-12-10T02:00:00.000Z"],
    ["IMN-000003", "context", "FND-000001", IMPL_A, 3, "IMN-000002", "reproduction", "Third version", null, null, null, "2026-12-10T02:00:00.000Z"],
    ["IMN-000004", "addressed", "FND-000001", MISSING_AUTHOR, 1, null, null, "Upstream fix", "b".repeat(40), null, null, "2026-12-10T03:00:00.000Z"],
    ["IMN-000005", "verified-fixed", "FND-000001", IMPL_B, 1, null, null, "Verified by maintainer", "c".repeat(40), null, null, "2026-12-10T04:00:00.000Z"],
    ["IMN-000006", "focus", "net-node", IMPL_A, 1, null, null, "Focus title\n\nFocus question?", "SPC-state", "TASK-000010", null, "2026-12-10T05:00:00.000Z"],
    ["ASK-000001", "question", "general", IMPL_B, 1, null, null, "Swarm question", null, "TASK-000011", "Curious why", "2026-12-10T06:00:00.000Z"],
  ];

  for (const r of rows) {
    run(
      db,
      "INSERT INTO implementer_entries (id, kind, subject, author, version, supersedes, category, body, link, round_task, why, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      ...r,
    );
  }
}

afterEach(() => vi.restoreAllMocks());

describe("implementers effect/sql reads", () => {
  it("executes a single LEFT JOIN query (no 2N+1) and preserves wire order, nullability, labels, and boundaries", () => {
    const db = openDb(":memory:");
    try {
      seedEntries(db);
      const ctx = { db, now: () => new Date("2026-12-14T00:00:00.000Z") } as any;
      const prepare = vi.spyOn(db, "prepare");

      const boundary = "a".repeat(32);
      const allRows = entriesWith(ctx, boundary, { kind: "all" });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(allRows.map((r) => r.id)).toEqual([
        "IMN-000001",
        "IMN-000002",
        "IMN-000003",
        "IMN-000004",
        "IMN-000005",
        "IMN-000006",
        "ASK-000001",
      ]);

      // Exact wire key order, envelope boundary sharing, and nullability.
      for (const row of allRows) {
        expect(Object.keys(row)).toEqual(ENTRY_VIEW_KEYS);
        expect(isEnvelope(row.body)).toBe(true);
        expect(row.body.boundary).toBe(boundary);
        expect(row.body.object_id).toBe(row.id);
        expect(row.body.author_id).toBe(row.author);
      }

      // 3-step linear superseding chain without row multiplication.
      expect(allRows.slice(0, 3).map((r) => [r.id, r.version, r.supersedes, r.superseded_by])).toEqual([
        ["IMN-000001", 1, null, "IMN-000002"],
        ["IMN-000002", 2, "IMN-000001", "IMN-000003"],
        ["IMN-000003", 3, "IMN-000002", null],
      ]);

      // Author login resolution: present vs missing author in `people`.
      expect(allRows[0]!.author_login).toBe("impl-a");
      expect(allRows[3]!.author_login).toBeNull();
      expect(allRows[4]!.author_login).toBe("impl-b");

      // Label rule: `verified-fixed` is Maintainer, all others are Implementer.
      expect(allRows[0]!.label).toBe("Implementer");
      expect(allRows[4]!.label).toBe("Maintainer");
      expect(allRows[5]!.label).toBe("Implementer");

      // `allEntries` generates one fresh boundary per call, shared across all rows in that call.
      prepare.mockClear();
      const firstCall = allEntries(ctx, { kind: "implementer-only" });
      const secondCall = allEntries(ctx, { kind: "implementer-only" });
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(firstCall.map((r) => r.id)).not.toContain("ASK-000001");
      expect(new Set(firstCall.map((r) => r.body.boundary)).size).toBe(1);
      expect(firstCall[0]!.body.boundary).not.toBe(secondCall[0]!.body.boundary);
    } finally {
      db.close();
    }
  });

  it("supports all closed filter variants and legacy literals while rejecting raw SQL strings", () => {
    const db = openDb(":memory:");
    try {
      seedEntries(db);
      const ctx = { db, now: () => new Date("2026-12-14T00:00:00.000Z") } as any;
      const b = "b".repeat(32);

      // Typed filters match legacy compatibility literals byte-for-byte.
      expect(entriesWith(ctx, b, { kind: "all" })).toEqual(entriesWith(ctx, b, "1 = 1"));
      expect(entriesWith(ctx, b, { kind: "implementer-only" })).toEqual(entriesWith(ctx, b, IMPLEMENTER_ONLY));
      expect(entriesWith(ctx, b, { kind: "entry-kind", entryKind: "focus" })).toEqual(entriesWith(ctx, b, "kind = 'focus'"));
      expect(entriesWith(ctx, b, { kind: "entry-kind", entryKind: "context" })).toEqual(entriesWith(ctx, b, "kind = 'context'"));
      expect(entriesWith(ctx, b, { kind: "subject", subject: "FND-000001" }).map((r) => r.id)).toEqual([
        "IMN-000001",
        "IMN-000002",
        "IMN-000003",
        "IMN-000004",
        "IMN-000005",
      ]);
      expect(entriesWith(ctx, b, { kind: "id", id: "IMN-000004" }).map((r) => r.id)).toEqual(["IMN-000004"]);

      // Bound parameters treat SQL injection payloads as literal values.
      expect(entriesWith(ctx, b, { kind: "subject", subject: "' OR 1=1 --" })).toEqual([]);
      expect(entriesWith(ctx, b, { kind: "id", id: "'; DROP TABLE implementer_entries; --" })).toEqual([]);
      expect(entriesWith(ctx, b, { kind: "all" })).toHaveLength(7);

      // Arbitrary SQL strings or unknown kinds fail before touching SQLite and never echo input.
      const prepare = vi.spyOn(db, "prepare");
      const rawAttempt = "1 = 1 OR author = 7000101";
      let thrown: unknown;
      try {
        allEntries(ctx, rawAttempt as never);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).not.toContain(rawAttempt);
      expect(prepare).not.toHaveBeenCalled();

      expect(() => allEntries(ctx, { kind: "entry-kind", entryKind: "bogus" as never })).toThrow(TypeError);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("sees uncommitted writes synchronously inside tx and respects rollback", async () => {
    const env = makeEnv();
    const { ctx } = env;
    ctx.governance.implementers = [{
      id: IMPL_A,
      login: "impl-a",
      scope: ["net-node"],
      affiliation: "Synthetic",
      granted_by: "maint",
      granted_at: "2025-01-01",
      expires: "2999-01-01",
    }];
    await env.signIn(IMPL_A, "impl-a");

    const before = allEntries(ctx, { kind: "all" });
    expect(() =>
      tx(ctx.db, () => {
        const res = addContext(
          ctx,
          IMPL_A,
          { subject: "FND-000001", category: "pointers", body: "Uncommitted context note" },
          "req-rollback",
        ) as { entry: { id: string; author_login: string | null } };
        expect(res.entry.author_login).toBe("impl-a");
        const inside = subjectView(ctx, "FND-000001");
        expect(inside.context.map((e) => e.id)).toContain(res.entry.id);
        throw new Error("rollback implementer read");
      }),
    ).toThrow("rollback implementer read");

    expect(allEntries(ctx, { kind: "all" })).toEqual(before);
    expect(subjectView(ctx, "FND-000001").context).toEqual([]);
  });

  effectIt.effect("distinguishes empty results from SchemaError and SqlError without logging SQL or params", () =>
    Effect.gen(function* () {
      const db = openDb(":memory:");
      const warn = fakeSqliteDiagnostics(db).warn;
      const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        seedEntries(db);
        const layer = sqliteReadLayer(db);

        const missing = yield* readImplementerEntries({ kind: "subject", subject: "FND-999999" }, "c".repeat(32)).pipe(
          Effect.provide(layer),
        );
        expect(missing).toEqual([]);

        // Malformed row surfaces as SchemaError.
        run(db, "UPDATE implementer_entries SET kind = 'corrupt-kind' WHERE id = 'IMN-000001'");
        const schemaFailure = yield* Effect.flip(
          readImplementerEntries({ kind: "id", id: "IMN-000001" }, "c".repeat(32)).pipe(Effect.provide(layer)),
        );
        expect(schemaFailure._tag).toBe("SchemaError");

        // SQLite failure surfaces as SqlError.
        db.exec("DROP TABLE implementer_entries");
        const sqlFailure = yield* Effect.flip(
          readImplementerEntries({ kind: "subject", subject: "SECRET-SUBJECT-TOKEN-XYZ" }, "c".repeat(32)).pipe(
            Effect.provide(layer),
          ),
        );
        expect(sqlFailure).toBeInstanceOf(SqlError.SqlError);

        // Flush microtask queue so sqlite-reads' deferred warning runs and can be inspected.
        yield* Effect.promise(() => Promise.resolve());
        const logged = [...warn.mock.calls, ...errLog.mock.calls].map((c) => JSON.stringify(c)).join("\n");
        expect(logged).not.toContain("SELECT");
        expect(logged).not.toContain("SECRET-SUBJECT-TOKEN-XYZ");
      } finally {
        db.close();
      }
    }),
  );
});
