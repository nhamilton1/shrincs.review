import { Effect, Layer, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import type { Db } from "./db.ts";

const unsupported = new SqlError.SqlError({
  reason: new SqlError.UnknownError({
    message: "SQLite reads support only prepared SELECTs with text or finite number parameters",
    cause: "unsupported operation",
  }),
});

const SQLITE_EXECUTE_ERROR_OPTS = { message: "SQLite SELECT failed", operation: "execute" } as const;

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
      return Effect.try({
        try: () => {
          const rows = db.prepare(sql).all(...params);
          return transformRows ? transformRows(rows) : rows;
        },
        catch: (cause) => new SqlError.SqlError({
          reason: classifySqliteCause(cause),
        }),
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
