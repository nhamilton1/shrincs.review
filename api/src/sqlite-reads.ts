import { SchemaJITCompiler } from "effect/schema";
import { Effect, Layer, Schema, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import type { Db } from "./db.ts";

/** Compile a bulk read once; decode the entire result without creating a fiber per row. */
export function decodeSqlRows<A>(row: Schema.Decoder<A>) {
  const rows = Schema.Array(row);
  SchemaJITCompiler.enable(rows.ast);
  return Schema.decodeUnknownEffect(rows);
}

/** Synchronous domain callers, including callers inside db.tx, borrow the same connection. */
export function runSqlRead<A, E>(db: Db, read: Effect.Effect<A, E, SqlClient.SqlClient>): A {
  return Effect.runSync(read.pipe(Effect.provide(sqliteReadLayer(db))));
}

const unsupported = new SqlError.SqlError({
  reason: new SqlError.UnknownError({
    message: "SQLite reads support only prepared SELECTs with text or finite number parameters",
    cause: "unsupported operation",
  }),
});

const SQLITE_EXECUTE_ERROR_OPTS = { message: "SQLite SELECT failed", operation: "execute" } as const;

const SLOW_READ_MS = 100;
const MAX_PENDING_READ_WARNINGS = 16;
type ReadFailureTag = SqlError.SqlErrorReason["_tag"];
const pendingReadWarnings: Array<{ table: string; elapsed_ms: number; reason: ReadFailureTag | undefined }> = [];
// runSqlRead builds fresh layers. Share the cooldown across them without retaining closed databases.
const readWarnings = new WeakMap<Db, Map<string, number>>();

function readClockMs(): number {
  try {
    const now = performance.now();
    return Number.isFinite(now) && now >= 0 ? now : NaN;
  } catch {
    return NaN;
  }
}

// db.tx and its savepoints unwind synchronously before the microtask can write to stderr.
function drainReadWarnings() {
  for (const fields of pendingReadWarnings.splice(0)) {
    try {
      console.warn(fields.reason ? "sqlite.read_failed" : "sqlite.read_slow", fields);
    } catch {
      // A broken sink must not abort the batch or escape the microtask.
    }
  }
}

function queueReadWarning(db: Db, sql: string, started: number, now: number, reason?: ReadFailureTag) {
  try {
    if (!(now >= started) || pendingReadWarnings.length >= MAX_PENDING_READ_WARNINGS) return;
    // Best-effort attribution only. Never log SQL, bindings, rows, or the native error.
    const source = /\bFROM\s+([a-z0-9_]+)/i.exec(sql)?.[1]?.toLowerCase();
    const table = source && /^(audit|intake|leases|ledger|people|prs|submissions|tasks)$/.test(source)
      ? source : "other";
    const key = `${table}:${reason ?? "slow"}`;
    let warnings = readWarnings.get(db);
    if (!warnings) {
      warnings = new Map();
      readWarnings.set(db, warnings);
    }
    if (now < (warnings.get(key) ?? 0)) return;
    if (pendingReadWarnings.length === 0) queueMicrotask(drainReadWarnings);
    pendingReadWarnings.push({ table, elapsed_ms: Math.round(now - started), reason });
    warnings.set(key, now + 60_000);
  } catch {
    // Diagnostics must never change a synchronous read or replace its failure.
  }
}

/** Adapt node:sqlite's numeric `errcode` for Effect's classifier while preserving the original `cause`. */
function classifySqliteCause(cause: unknown): SqlError.SqlErrorReason {
  if (
    typeof cause === "object" && cause !== null &&
    "errcode" in cause && typeof (cause as { errcode: unknown }).errcode === "number" &&
    (!("errno" in cause) || typeof (cause as { errno: unknown }).errno !== "number")
  ) {
    const adapter = Object.create(cause) as Record<string, unknown>;
    adapter.errno = (cause as { errcode: number }).errcode;
    const classified = SqlError.classifySqliteError(adapter, SQLITE_EXECUTE_ERROR_OPTS);
    switch (classified._tag) {
      case "UniqueViolation":
        return new SqlError.UniqueViolation({ ...SQLITE_EXECUTE_ERROR_OPTS, cause, constraint: classified.constraint });
      case "AuthenticationError":
        return new SqlError.AuthenticationError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
      case "AuthorizationError":
        return new SqlError.AuthorizationError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
      case "ConstraintError":
        return new SqlError.ConstraintError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
      case "LockTimeoutError":
        return new SqlError.LockTimeoutError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
      case "ConnectionError":
        return new SqlError.ConnectionError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
      default:
        return new SqlError.UnknownError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
    }
  }
  return SqlError.classifySqliteError(cause, SQLITE_EXECUTE_ERROR_OPTS);
}

/** Borrow the API's SQLite connection for trusted SELECTs. Only db.ts owns transactions and the caller owns close. */
export function sqliteReadLayer(db: Db) {
  const connection: SqlConnection.Connection = {
    execute: (sql, params, transformRows) => {
      if (!/^\s*SELECT\s/i.test(sql) || sql.includes(";") ||
          !params.every((p): p is string | number => typeof p === "string" || Number.isFinite(p))) {
        return Effect.fail(unsupported);
      }
      let started: number;
      return Effect.try({
        try: () => {
          started = readClockMs();
          const rows = db.prepare(sql).all(...params);
          const result = transformRows ? transformRows(rows) : rows;
          const end = readClockMs();
          if (end - started >= SLOW_READ_MS) queueReadWarning(db, sql, started, end);
          return result;
        },
        catch: (cause) => {
          const end = readClockMs();
          let reason: SqlError.SqlErrorReason;
          try {
            reason = classifySqliteCause(cause);
          } catch {
            // Nonstandard driver errors can throw while reading code, errcode or errno.
            reason = new SqlError.UnknownError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
          }
          queueReadWarning(db, sql, started, end, reason._tag);
          return new SqlError.SqlError({ reason });
        },
      });
    },
    executeRaw: () => Effect.fail(unsupported),
    executeStream: () => Stream.fail(unsupported),
    executeValues: () => Effect.fail(unsupported),
    executeValuesUnprepared: () => Effect.fail(unsupported),
    executeUnprepared: () => Effect.fail(unsupported),
  };
  return Layer.effect(SqlClient.SqlClient, SqlClient.make({
    driver: "node:sqlite",
    compiler: Statement.makeCompilerSqlite(),
    acquirer: Effect.succeed(connection),
    transactionAcquirer: Effect.fail(unsupported),
    spanAttributes: [["db.system.name", "sqlite"]],
  })).pipe(Layer.provide(Reactivity.layer));
}
