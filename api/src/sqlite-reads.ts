import { DatabaseSync, type StatementSync } from "node:sqlite";
import { SchemaJITCompiler } from "effect/schema";
import { Effect, Layer, Schema, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import type { Db } from "./db.ts";
import { getSqliteDiagnostics, type SqliteDiagnostics } from "./sqlite-diagnostics.ts";

/** Options for constructing a read-only Effect SQLite client. */
export interface SqliteReadOptions {
  /** Maximum prepared SELECT statements cached per database (LRU). Set to `0` to disable caching. Defaults to `256`. */
  readonly statementCacheSize?: number;
}

/** Counters for the per-database read-only prepared-statement LRU cache. */
export interface SqliteReadCacheStats {
  readonly size: number;
  readonly maxSize: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

const DEFAULT_STATEMENT_CACHE_SIZE = 256;
const NATIVE_PREPARE = DatabaseSync.prototype.prepare;

interface CachedReadEntry {
  readonly client: SqlClient.SqlClient;
  readonly layer: Layer.Layer<SqlClient.SqlClient>;
  readonly getStats: () => SqliteReadCacheStats;
}

// Cache one default-configured read-only SqlClient, layer, and statement cache per Db without retaining closed databases.
const cachedReadEntries = new WeakMap<Db, CachedReadEntry>();

/** Compile a bulk read once; decode the entire result without creating a fiber per row. */
export function decodeSqlRows<A>(row: Schema.Decoder<A>) {
  const rows = Schema.Array(row);
  SchemaJITCompiler.enable(rows.ast);
  return Schema.decodeUnknownEffect(rows);
}

/** Synchronous domain callers, including callers inside db.tx, borrow the same connection. */
export function runSqlRead<A, E>(db: Db, read: Effect.Effect<A, E, SqlClient.SqlClient>): A {
  return Effect.runSync(Effect.provideService(read, SqlClient.SqlClient, getSqliteReadClient(db)));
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

/** Known schema tables from api/src/db.ts; any other table name is reported as `"other"`. */
const ALLOWLISTED_TABLES: ReadonlySet<string> = new Set([
  "advisory",
  "audit",
  "auto_review_jobs",
  "bot_requests",
  "bug_reports",
  "controls",
  "counters",
  "deliveries",
  "designations",
  "device_flows",
  "graveyard_mission_items",
  "graveyard_mission_leases",
  "human_confirmations",
  "idempotency",
  "implementer_accepted",
  "implementer_entries",
  "implementer_reservations",
  "intake",
  "lease_ids",
  "lease_reservations",
  "leases",
  "ledger",
  "merges",
  "meta",
  "misalignment_checks",
  "misalignments",
  "notes",
  "operator_audit",
  "orchestrator_credentials",
  "orchestrator_runs",
  "people",
  "prs",
  "question_reviews",
  "quota_jobs",
  "refresh_retired",
  "reports",
  "review_history",
  "runner_approvals",
  "schema_version",
  "sessions",
  "signin_addresses",
  "submissions",
  "tasks",
  "triage_proposals",
]);

type ReadFailureTag = SqlError.SqlErrorReason["_tag"];
interface ReadWarningFields { table: string; elapsed_ms: number; reason: ReadFailureTag | undefined }
const pendingReadWarnings: Array<{ readonly fields: ReadWarningFields; readonly sink: SqliteDiagnostics.Interface }> = [];
// runSqlRead builds fresh layers. Share the cooldown across them without retaining closed databases.
const readWarnings = new WeakMap<Db, Map<string, number>>();

function readClockMs(diagnostics: SqliteDiagnostics.Interface): number {
  try {
    const now = diagnostics.nowMs();
    return Number.isFinite(now) && now >= 0 ? now : NaN;
  } catch {
    return NaN;
  }
}

/** Replaces SQL comments and single-quoted literals with spaces so comments never obscure FROM attribution. */
function stripSqlCommentsForAttribution(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'") {
      out += " ";
      for (i++; i < sql.length; i++) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i++;
          else break;
        }
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      out += " ";
      for (i += 2; i < sql.length && sql[i] !== "\n"; i++) {}
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      out += " ";
      for (i += 2; i < sql.length - 1 && !(sql[i] === "*" && sql[i + 1] === "/"); i++) {}
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Extracts an allowlisted table label from a SELECT statement, falling back to `"other"` to avoid leaking names. */
function extractAllowlistedReadTable(sql: string): string {
  const cleaned = stripSqlCommentsForAttribution(sql);
  const source = /\bFROM\s+(?:main\.)?"?([a-z0-9_]+)"?/i.exec(cleaned)?.[1]?.toLowerCase();
  return source !== undefined && ALLOWLISTED_TABLES.has(source) ? source : "other";
}

// db.tx and its savepoints unwind synchronously before the microtask can write to stderr.
function drainReadWarnings() {
  for (const { fields, sink } of pendingReadWarnings.splice(0)) {
    try {
      sink.warn(fields.reason ? "sqlite.read_failed" : "sqlite.read_slow", fields);
    } catch {
      // A broken sink must not abort the batch or escape the microtask.
    }
  }
}

function queueReadWarning(
  db: Db,
  sink: SqliteDiagnostics.Interface,
  sql: string,
  started: number,
  now: number,
  reason?: ReadFailureTag,
) {
  try {
    if (!(now >= started) || pendingReadWarnings.length >= MAX_PENDING_READ_WARNINGS) return;
    // Best-effort attribution only. Never log SQL, bindings, rows, or the native error.
    const table = extractAllowlistedReadTable(sql);
    const key = `${table}:${reason ?? "slow"}`;
    let warnings = readWarnings.get(db);
    if (!warnings) {
      warnings = new Map();
      readWarnings.set(db, warnings);
    }
    if (now < (warnings.get(key) ?? 0)) return;
    if (pendingReadWarnings.length === 0) queueMicrotask(drainReadWarnings);
    pendingReadWarnings.push({ fields: { table, elapsed_ms: Math.round(now - started), reason }, sink });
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

function resolveStatementCacheSize(options?: SqliteReadOptions): number {
  const size = options?.statementCacheSize ?? DEFAULT_STATEMENT_CACHE_SIZE;
  return Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
}

function hasValidReadParams(params: ReadonlyArray<unknown>): params is ReadonlyArray<string | number> {
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (typeof p !== "string" && !Number.isFinite(p)) return false;
  }
  return true;
}

function makeReadConnection(db: Db, maxCacheSize: number): {
  readonly connection: SqlConnection.Connection;
  readonly getStats: () => SqliteReadCacheStats;
} {
  const statementCache = new Map<string, StatementSync>();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  const connection: SqlConnection.Connection = {
    execute: (sql, params, transformRows) => {
      if (!/^\s*SELECT\s/i.test(sql) || sql.includes(";") || !hasValidReadParams(params)) {
        return Effect.fail(unsupported);
      }
      let started = NaN;
      let usedCache = false;
      const diagnostics = getSqliteDiagnostics(db);
      return Effect.try({
        try: () => {
          started = readClockMs(diagnostics);
          // Bypass statement cache when db.prepare is spied on or monkey-patched.
          const canCache = maxCacheSize > 0 && db.prepare === NATIVE_PREPARE;
          let stmt: StatementSync;
          if (canCache) {
            const hit = statementCache.get(sql);
            if (hit !== undefined) {
              hits++;
              // Refresh LRU recency.
              statementCache.delete(sql);
              statementCache.set(sql, hit);
              stmt = hit;
            } else {
              misses++;
              stmt = db.prepare(sql);
              if (statementCache.size >= maxCacheSize) {
                const oldestKey = statementCache.keys().next().value;
                if (oldestKey !== undefined) {
                  statementCache.delete(oldestKey);
                  evictions++;
                }
              }
              statementCache.set(sql, stmt);
            }
            usedCache = true;
          } else {
            stmt = db.prepare(sql);
          }
          const rows = stmt.all(...params);
          const result = transformRows ? transformRows(rows) : rows;
          const end = readClockMs(diagnostics);
          if (end - started >= SLOW_READ_MS) queueReadWarning(db, diagnostics, sql, started, end);
          return result;
        },
        catch: (cause) => {
          if (usedCache) statementCache.delete(sql);
          const end = readClockMs(diagnostics);
          let reason: SqlError.SqlErrorReason;
          try {
            reason = classifySqliteCause(cause);
          } catch {
            // Nonstandard driver errors can throw while reading code, errcode or errno.
            reason = new SqlError.UnknownError({ ...SQLITE_EXECUTE_ERROR_OPTS, cause });
          }
          queueReadWarning(db, diagnostics, sql, started, end, reason._tag);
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

  return {
    connection,
    getStats: () => ({
      size: statementCache.size,
      maxSize: maxCacheSize,
      hits,
      misses,
      evictions,
    }),
  };
}

const SQLITE_COMPILER = Statement.makeCompilerSqlite();

function makeReadClientEffect(db: Db, maxCacheSize: number) {
  const { connection, getStats } = makeReadConnection(db, maxCacheSize);
  const clientEffect = SqlClient.make({
    driver: "node:sqlite",
    compiler: SQLITE_COMPILER,
    acquirer: Effect.succeed(connection),
    borrower: (f) => f(connection),
    transactionAcquirer: Effect.fail(unsupported),
    spanAttributes: [["db.system.name", "sqlite"]],
  });
  return { clientEffect, getStats };
}

function getOrCreateReadEntry(db: Db): CachedReadEntry {
  let entry = cachedReadEntries.get(db);
  if (entry === undefined) {
    const { clientEffect, getStats } = makeReadClientEffect(db, DEFAULT_STATEMENT_CACHE_SIZE);
    const client = Effect.runSync(clientEffect.pipe(Effect.provide(Reactivity.layer)));
    const layer = Layer.succeed(SqlClient.SqlClient, client);
    entry = { client, layer, getStats };
    cachedReadEntries.set(db, entry);
  }
  return entry;
}

/** Return the WeakMap-cached read-only Effect SQLite client for a borrowed DatabaseSync. */
export function getSqliteReadClient(db: Db): SqlClient.SqlClient {
  return getOrCreateReadEntry(db).client;
}

/** Inspect prepared-statement cache counters for the default read-only SQLite client on a database. */
export function getSqliteReadCacheStats(db: Db): SqliteReadCacheStats | undefined {
  return cachedReadEntries.get(db)?.getStats();
}

/** Borrow the API's SQLite connection for trusted SELECTs. Only db.ts owns transactions and the caller owns close. */
export function sqliteReadLayer(db: Db, options?: SqliteReadOptions): Layer.Layer<SqlClient.SqlClient> {
  if (options === undefined) {
    return getOrCreateReadEntry(db).layer;
  }
  const { clientEffect } = makeReadClientEffect(db, resolveStatementCacheSize(options));
  return Layer.effect(SqlClient.SqlClient, clientEffect).pipe(Layer.provide(Reactivity.layer));
}
