import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { Cause, Context, Effect, Exit, Fiber, Layer, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import type { Db } from "./db.ts";
import { getSqliteDiagnostics, type SqliteDiagnostics } from "./sqlite-diagnostics.ts";

/** Direction of a SQLite statement for deferred diagnostic attribution. */
export type SqliteOperation = "read" | "write";

/** Configuration for a borrowed-connection Effect SQLite client. */
export interface SqliteClientOptions {
  /** Maximum prepared statements cached per client (LRU). Set to `0` to disable caching. Defaults to `256`. */
  readonly statementCacheSize?: number;
  /** Elapsed time threshold in milliseconds above which a statement queues a slow diagnostic. Defaults to `100`. */
  readonly slowQueryMs?: number;
  /** Per-database, per-(op, table, reason) diagnostic cooldown window in milliseconds. Defaults to `60_000`. */
  readonly diagnosticCooldownMs?: number;
}

/** Counters for the per-database read-write prepared-statement LRU cache. */
export interface SqliteClientCacheStats {
  readonly size: number;
  readonly maxSize: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

const DEFAULT_STATEMENT_CACHE_SIZE = 256;
const DEFAULT_SLOW_QUERY_MS = 100;
const DEFAULT_DIAGNOSTIC_COOLDOWN_MS = 60_000;
const MAX_PENDING_DIAGNOSTICS = 16;

const EMPTY_PARAMS: ReadonlyArray<SQLInputValue> = [];
const NATIVE_PREPARE = DatabaseSync.prototype.prepare;
const SYNC_TX_BODY_THREW = Symbol("SqliteClient.SyncTxBodyThrew");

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

type SqliteFailureTag = SqlError.SqlErrorReason["_tag"];

type SqliteDiagnosticEvent =
  | "sqlite.read_slow"
  | "sqlite.read_failed"
  | "sqlite.write_slow"
  | "sqlite.write_failed";

interface SqliteDiagnosticFields {
  readonly op: SqliteOperation;
  readonly table: string;
  readonly elapsed_ms: number;
  readonly reason?: SqliteFailureTag;
}

interface PendingDiagnostic {
  readonly event: SqliteDiagnosticEvent;
  readonly fields: SqliteDiagnosticFields;
  readonly sink: SqliteDiagnostics.Interface;
}

interface CachedStatement {
  readonly stmt: StatementSync;
  readonly returnsRows: boolean;
}

interface CachedClientEntry {
  readonly client: SqlClient.SqlClient;
  readonly getStats: () => SqliteClientCacheStats;
}

interface ActiveTransactionFrame {
  readonly client: SqlClient.SqlClient;
  readonly fiber: Fiber.Fiber<any, any>;
}

const pendingDiagnostics: Array<PendingDiagnostic> = [];
// Share diagnostic cooldowns per borrowed DatabaseSync without retaining closed connections.
const diagnosticCooldowns = new WeakMap<Db, Map<string, number>>();
// Cache one default-configured SqlClient and statement cache per borrowed DatabaseSync without retaining closed connections.
const cachedClients = new WeakMap<Db, CachedClientEntry>();
// Track active transaction frames per borrowed DatabaseSync so synchronous reentrant calls reuse the active connection.
const activeTransactions = new WeakMap<Db, Array<ActiveTransactionFrame>>();
// Track synchronous runSqlTransactionSync call-stack frames so nested Effect.runSync calls reuse the active tx context.
const syncTransactions = new WeakMap<Db, Array<{ readonly client: SqlClient.SqlClient; readonly context: Context.Context<never> }>>();
// Map any SqlClient created by this module to its cache stats reader.
const clientStats = new WeakMap<SqlClient.SqlClient, () => SqliteClientCacheStats>();

function readClockMs(diagnostics: SqliteDiagnostics.Interface): number {
  try {
    const now = diagnostics.nowMs();
    return Number.isFinite(now) && now >= 0 ? now : NaN;
  } catch {
    return NaN;
  }
}

/** Strips leading whitespace and SQL comments so keyword/table attribution sees the real statement head. */
function stripLeadingSqlNoise(sql: string): string {
  let rest = sql;
  for (;;) {
    const trimmed = rest.trimStart();
    if (trimmed.startsWith("--")) {
      const nl = trimmed.indexOf("\n");
      rest = nl === -1 ? "" : trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/");
      rest = end === -1 ? "" : trimmed.slice(end + 2);
      continue;
    }
    return trimmed;
  }
}

/** Classifies SQL text as a read or write operation for diagnostic event and cooldown attribution. */
function classifySqlOperation(sql: string): SqliteOperation {
  const head = stripLeadingSqlNoise(sql);
  if (/^(?:SELECT|EXPLAIN)\b/i.test(head)) return "read";
  if (/^PRAGMA\b/i.test(head)) return head.includes("=") ? "write" : "read";
  if (/^WITH\b/i.test(head)) {
    return /\)\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(head) ? "write" : "read";
  }
  return "write";
}

/** Extracts an allowlisted table label from SQL text, falling back to `"other"` to avoid leaking names. */
function extractAllowlistedTable(sql: string, op: SqliteOperation): string {
  let match: RegExpExecArray | null = null;
  if (op === "write") {
    match =
      /\bINTO\s+(?:main\.)?"?([a-z0-9_]+)"?/i.exec(sql) ??
      /\bUPDATE\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?(?:main\.)?"?([a-z0-9_]+)"?/i.exec(sql) ??
      /\bFROM\s+(?:main\.)?"?([a-z0-9_]+)"?/i.exec(sql);
  } else {
    match = /\bFROM\s+(?:main\.)?"?([a-z0-9_]+)"?/i.exec(sql);
  }
  const candidate = match?.[1]?.toLowerCase();
  return candidate !== undefined && ALLOWLISTED_TABLES.has(candidate) ? candidate : "other";
}

function diagnosticEventName(op: SqliteOperation, failed: boolean): SqliteDiagnosticEvent {
  if (op === "read") {
    return failed ? "sqlite.read_failed" : "sqlite.read_slow";
  }
  return failed ? "sqlite.write_failed" : "sqlite.write_slow";
}

// Synchronous transactions and savepoints unwind before this microtask writes to stderr.
function drainSqliteDiagnostics(): void {
  for (const entry of pendingDiagnostics.splice(0)) {
    try {
      entry.sink.warn(entry.event, entry.fields);
    } catch {
      // A broken sink must not abort the batch or escape the microtask.
    }
  }
}

function queueSqliteDiagnostic(
  db: Db,
  sink: SqliteDiagnostics.Interface,
  sql: string,
  started: number,
  now: number,
  reason: SqliteFailureTag | undefined,
  cooldownMs: number,
): void {
  try {
    if (!(now >= started) || pendingDiagnostics.length >= MAX_PENDING_DIAGNOSTICS) return;
    // Best-effort bounded attribution only. Never log SQL, bindings, rows, or native errors.
    const op = classifySqlOperation(sql);
    const table = extractAllowlistedTable(sql, op);
    const key = `${op}:${table}:${reason ?? "slow"}`;
    let cooldowns = diagnosticCooldowns.get(db);
    if (cooldowns === undefined) {
      cooldowns = new Map();
      diagnosticCooldowns.set(db, cooldowns);
    }
    if (now < (cooldowns.get(key) ?? 0)) return;
    if (pendingDiagnostics.length === 0) queueMicrotask(drainSqliteDiagnostics);
    const fields: SqliteDiagnosticFields = reason !== undefined
      ? { op, table, elapsed_ms: Math.round(now - started), reason }
      : { op, table, elapsed_ms: Math.round(now - started) };
    pendingDiagnostics.push({ event: diagnosticEventName(op, reason !== undefined), fields, sink });
    cooldowns.set(key, now + cooldownMs);
  } catch {
    // Diagnostics must never alter a query result or mask its error.
  }
}

/** Normalizes bind parameters so Node 22+ and Bun 1.4.4 behave identically without leaking values on error. */
function normalizeBindParams(params: ReadonlyArray<unknown>, operation: string): ReadonlyArray<SQLInputValue> {
  if (params.length === 0) return EMPTY_PARAMS;
  let normalizedList: Array<SQLInputValue> | undefined;
  for (let i = 0; i < params.length; i++) {
    const raw = params[i];
    let bound: SQLInputValue;
    if (raw === null || typeof raw === "string" || typeof raw === "bigint") {
      bound = raw;
    } else if (typeof raw === "number") {
      if (!Number.isFinite(raw)) {
        throw new SqlError.SqlError({
          reason: new SqlError.UnknownError({
            message: "SQLite bind parameter must be a finite number",
            operation,
            cause: "non-finite number",
          }),
        });
      }
      bound = raw;
    } else if (raw === undefined) {
      bound = null;
    } else if (typeof raw === "boolean") {
      bound = raw ? 1 : 0;
    } else if (ArrayBuffer.isView(raw)) {
      bound = raw as SQLInputValue;
    } else {
      throw new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          message: "Unsupported SQLite bind parameter type",
          operation,
          cause: "unsupported parameter",
        }),
      });
    }
    if (normalizedList !== undefined) {
      normalizedList.push(bound);
    } else if (bound !== raw) {
      normalizedList = params.slice(0, i) as Array<SQLInputValue>;
      normalizedList.push(bound);
    }
  }
  return normalizedList ?? (params as ReadonlyArray<SQLInputValue>);
}

/** Adapts node:sqlite numeric `errcode` for Effect's classifier while preserving the original `cause`. */
function classifySqliteCause(cause: unknown, operation: string): SqlError.SqlErrorReason {
  const opts = { message: "SQLite statement failed", operation } as const;
  if (
    typeof cause === "object" &&
    cause !== null &&
    "errcode" in cause &&
    typeof (cause as { errcode: unknown }).errcode === "number" &&
    (!("errno" in cause) || typeof (cause as { errno: unknown }).errno !== "number")
  ) {
    const adapter = Object.create(cause) as Record<string, unknown>;
    adapter.errno = (cause as { errcode: number }).errcode;
    const classified = SqlError.classifySqliteError(adapter, opts);
    switch (classified._tag) {
      case "UniqueViolation":
        return new SqlError.UniqueViolation({ ...opts, cause, constraint: classified.constraint });
      case "AuthenticationError":
        return new SqlError.AuthenticationError({ ...opts, cause });
      case "AuthorizationError":
        return new SqlError.AuthorizationError({ ...opts, cause });
      case "ConstraintError":
        return new SqlError.ConstraintError({ ...opts, cause });
      case "LockTimeoutError":
        return new SqlError.LockTimeoutError({ ...opts, cause });
      case "ConnectionError":
        return new SqlError.ConnectionError({ ...opts, cause });
      default:
        return new SqlError.UnknownError({ ...opts, cause });
    }
  }
  return SqlError.classifySqliteError(cause, opts);
}

function makeSqliteConnection(
  db: Db,
  options: Required<SqliteClientOptions>,
): {
  readonly connection: SqlConnection.Connection;
  readonly getStats: () => SqliteClientCacheStats;
} {
  const statementCache = new Map<string, CachedStatement>();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  const getPrepared = (
    sql: string,
  ): { readonly entry: CachedStatement; readonly usedCache: boolean } => {
    // Bypass statement cache when db.prepare is spied on or monkey-patched.
    const canCache = options.statementCacheSize > 0 && db.prepare === NATIVE_PREPARE;
    if (canCache) {
      const hit = statementCache.get(sql);
      if (hit !== undefined) {
        hits++;
        // Refresh LRU recency.
        statementCache.delete(sql);
        statementCache.set(sql, hit);
        return { entry: hit, usedCache: true };
      }
      misses++;
      const stmt = db.prepare(sql);
      const entry: CachedStatement = { stmt, returnsRows: stmt.columns().length > 0 };
      if (statementCache.size >= options.statementCacheSize) {
        const oldestKey = statementCache.keys().next().value;
        if (oldestKey !== undefined) {
          statementCache.delete(oldestKey);
          evictions++;
        }
      }
      statementCache.set(sql, entry);
      return { entry, usedCache: true };
    }
    const stmt = db.prepare(sql);
    return { entry: { stmt, returnsRows: stmt.columns().length > 0 }, usedCache: false };
  };

  const runWithDiagnostics = <A>(
    sql: string,
    params: ReadonlyArray<unknown>,
    operation: string,
    invoke: (bound: ReadonlyArray<SQLInputValue>, onCacheUsed: () => void) => A,
  ): Effect.Effect<A, SqlError.SqlError> => {
    let started: number;
    let usedCache = false;
    const diagnostics = getSqliteDiagnostics(db);
    const markCacheUsed = () => {
      usedCache = true;
    };
    return Effect.try({
      try: () => {
        started = readClockMs(diagnostics);
        const bound = normalizeBindParams(params, operation);
        const result = invoke(bound, markCacheUsed);
        const end = readClockMs(diagnostics);
        if (end - started >= options.slowQueryMs) {
          queueSqliteDiagnostic(db, diagnostics, sql, started, end, undefined, options.diagnosticCooldownMs);
        }
        return result;
      },
      catch: (cause) => {
        if (usedCache) statementCache.delete(sql);
        const end = readClockMs(diagnostics);
        if (SqlError.isSqlError(cause)) {
          queueSqliteDiagnostic(db, diagnostics, sql, started, end, cause.reason._tag, options.diagnosticCooldownMs);
          return cause;
        }
        let reason: SqlError.SqlErrorReason;
        try {
          reason = classifySqliteCause(cause, operation);
        } catch {
          // Nonstandard driver errors can throw while reading code, errcode, or errno.
          reason = new SqlError.UnknownError({ message: "SQLite statement failed", operation, cause });
        }
        queueSqliteDiagnostic(db, diagnostics, sql, started, end, reason._tag, options.diagnosticCooldownMs);
        return new SqlError.SqlError({ reason });
      },
    });
  };

  function hasMultipleStatements(sql: string): boolean {
    let sawSemicolon = false;
    for (let i = 0; i < sql.length; i++) {
      const ch = sql[i]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        if (sawSemicolon) return true;
        for (i++; i < sql.length; i++) {
          if (sql[i] === ch) {
            if (sql[i + 1] === ch) i++;
            else break;
          }
        }
        continue;
      }
      if (ch === "[") {
        if (sawSemicolon) return true;
        for (i++; i < sql.length && sql[i] !== "]"; i++) {}
        continue;
      }
      if (ch === "-" && sql[i + 1] === "-") {
        for (i += 2; i < sql.length && sql[i] !== "\n"; i++) {}
        continue;
      }
      if (ch === "/" && sql[i + 1] === "*") {
        for (i += 2; i < sql.length - 1 && !(sql[i] === "*" && sql[i + 1] === "/"); i++) {}
        i++;
        continue;
      }
      if (ch === ";") {
        sawSemicolon = true;
        continue;
      }
      if (sawSemicolon && !/\s/.test(ch)) return true;
    }
    return false;
  }

  const executeUnpreparedRows = (
    sql: string,
    params: ReadonlyArray<unknown>,
    transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
  ): Effect.Effect<ReadonlyArray<any>, SqlError.SqlError> =>
    runWithDiagnostics(sql, params, "executeUnprepared", (bound) => {
      if (
        bound.length === 0 &&
        (hasMultipleStatements(sql) ||
          /^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i.test(stripLeadingSqlNoise(sql)))
      ) {
        db.exec(sql);
        return [];
      }
      const stmt = db.prepare(sql);
      if (stmt.columns().length > 0) {
        const rows = stmt.all(...bound);
        return transformRows !== undefined ? transformRows(rows) : rows;
      }
      stmt.run(...bound);
      return [];
    });

  const execute: SqlConnection.Connection["execute"] = (sql, params, transformRows) =>
    runWithDiagnostics(sql, params, "execute", (bound, onCacheUsed) => {
      const { entry, usedCache } = getPrepared(sql);
      if (usedCache) onCacheUsed();
      if (entry.returnsRows) {
        const rows = entry.stmt.all(...bound);
        return transformRows !== undefined ? transformRows(rows) : rows;
      }
      entry.stmt.run(...bound);
      return [];
    });

  const connection: SqlConnection.Connection = {
    execute,
    executeRaw: (sql, params) =>
      runWithDiagnostics(sql, params, "executeRaw", (bound, onCacheUsed) => {
        const { entry, usedCache } = getPrepared(sql);
        if (usedCache) onCacheUsed();
        return entry.returnsRows ? entry.stmt.all(...bound) : entry.stmt.run(...bound);
      }),
    executeStream: (sql, params, transformRows) =>
      Stream.fromIterableEffect(execute(sql, params, transformRows)),
    executeValues: (sql, params) =>
      runWithDiagnostics(sql, params, "executeValues", (bound, onCacheUsed) => {
        const { entry, usedCache } = getPrepared(sql);
        if (usedCache) onCacheUsed();
        if (!entry.returnsRows) {
          entry.stmt.run(...bound);
          return [];
        }
        entry.stmt.setReturnArrays(true);
        try {
          return entry.stmt.all(...bound) as unknown as ReadonlyArray<ReadonlyArray<unknown>>;
        } finally {
          entry.stmt.setReturnArrays(false);
        }
      }),
    executeValuesUnprepared: (sql, params) =>
      runWithDiagnostics(sql, params, "executeValuesUnprepared", (bound) => {
        const stmt = db.prepare(sql);
        if (stmt.columns().length === 0) {
          stmt.run(...bound);
          return [];
        }
        stmt.setReturnArrays(true);
        return stmt.all(...bound) as unknown as ReadonlyArray<ReadonlyArray<unknown>>;
      }),
    executeUnprepared: executeUnpreparedRows,
  };

  return {
    connection,
    getStats: () => ({
      size: statementCache.size,
      maxSize: options.statementCacheSize,
      hits,
      misses,
      evictions,
    }),
  };
}

function resolveOptions(options?: SqliteClientOptions): Required<SqliteClientOptions> {
  const statementCacheSize = options?.statementCacheSize ?? DEFAULT_STATEMENT_CACHE_SIZE;
  const slowQueryMs = options?.slowQueryMs ?? DEFAULT_SLOW_QUERY_MS;
  const diagnosticCooldownMs = options?.diagnosticCooldownMs ?? DEFAULT_DIAGNOSTIC_COOLDOWN_MS;
  return {
    statementCacheSize: Number.isFinite(statementCacheSize) && statementCacheSize > 0
      ? Math.floor(statementCacheSize)
      : 0,
    slowQueryMs: Number.isFinite(slowQueryMs) && slowQueryMs >= 0 ? slowQueryMs : DEFAULT_SLOW_QUERY_MS,
    diagnosticCooldownMs: Number.isFinite(diagnosticCooldownMs) && diagnosticCooldownMs >= 0
      ? diagnosticCooldownMs
      : DEFAULT_DIAGNOSTIC_COOLDOWN_MS,
  };
}

function attachTransactionTracking(db: Db, client: SqlClient.SqlClient): SqlClient.SqlClient {
  const originalWithTransaction = client.withTransaction;
  const trackedWithTransaction: SqlClient.SqlClient["withTransaction"] = <R, E, A>(
    effect: Effect.Effect<A, E, R>,
  ) =>
    originalWithTransaction(
      Effect.withFiber((fiber) => {
        const frame: ActiveTransactionFrame = { client, fiber };
        let stack = activeTransactions.get(db);
        if (stack === undefined) {
          stack = [];
          activeTransactions.set(db, stack);
        }
        stack.push(frame);
        return Effect.ensuring(
          effect,
          Effect.sync(() => {
            const currentStack = activeTransactions.get(db);
            if (currentStack === undefined) return;
            const idx = currentStack.lastIndexOf(frame);
            if (idx !== -1) currentStack.splice(idx, 1);
            if (currentStack.length === 0) activeTransactions.delete(db);
          }),
        );
      }),
    );
  (client as { withTransaction: SqlClient.SqlClient["withTransaction"] }).withTransaction = trackedWithTransaction;
  return client;
}

function makeTrackedSqliteClient(
  db: Db,
  options?: SqliteClientOptions,
): {
  readonly clientEffect: Effect.Effect<SqlClient.SqlClient, never, Reactivity.Reactivity>;
  readonly getStats: () => SqliteClientCacheStats;
} {
  const resolved = resolveOptions(options);
  const { connection, getStats } = makeSqliteConnection(db, resolved);
  const semaphore = Semaphore.makeUnsafe(1);
  const acquirers = SqlClient.makeSqliteAcquirers({
    connection: Effect.succeed(connection),
    semaphore,
    isTransaction: () => db.isTransaction,
  });
  const clientEffect = SqlClient.make({
    ...acquirers,
    driver: "node:sqlite",
    compiler: Statement.makeCompilerSqlite(),
    beginTransaction: "BEGIN IMMEDIATE",
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    spanAttributes: [["db.system.name", "sqlite"]],
  }).pipe(Effect.map((client) => attachTransactionTracking(db, client)));
  return { clientEffect, getStats };
}

/**
 * Builds a full read-write Effect SQLite client borrowing an existing `node:sqlite` `DatabaseSync`.
 * The caller retains ownership of closing `db`; transactions use `BEGIN IMMEDIATE` and nested savepoints.
 */
export function makeSqliteClient(
  db: Db,
  options?: SqliteClientOptions,
): Effect.Effect<SqlClient.SqlClient, never, Reactivity.Reactivity> {
  const { clientEffect, getStats } = makeTrackedSqliteClient(db, options);
  return Effect.tap(clientEffect, (client) => Effect.sync(() => { clientStats.set(client, getStats); }));
}

function getOrCreateClientEntry(db: Db): CachedClientEntry {
  let entry = cachedClients.get(db);
  if (entry === undefined) {
    const { clientEffect, getStats } = makeTrackedSqliteClient(db);
    const client = Effect.runSync(clientEffect.pipe(Effect.provide(Reactivity.layer)));
    clientStats.set(client, getStats);
    entry = { client, getStats };
    cachedClients.set(db, entry);
  }
  return entry;
}

/**
 * Returns the `WeakMap`-cached full read-write Effect SQLite client for a borrowed `DatabaseSync`.
 * Shares one semaphore, prepared statement cache, and transaction service without retaining closed databases.
 */
export function getSqliteClient(db: Db): SqlClient.SqlClient {
  return getOrCreateClientEntry(db).client;
}

/** Inspect prepared-statement cache counters for a database's default client or a custom SqlClient from `makeSqliteClient`. */
export function getSqliteClientCacheStats(target: Db | SqlClient.SqlClient): SqliteClientCacheStats | undefined {
  return clientStats.get(target as SqlClient.SqlClient)?.() ?? cachedClients.get(target as Db)?.getStats();
}

/**
 * Provides a `SqlClient.SqlClient` layer for a borrowed `DatabaseSync` without closing it on scope exit.
 * Reuses the `WeakMap`-cached client when `options` is omitted; builds a dedicated client when custom options are given.
 */
export function sqliteClientLayer(db: Db, options?: SqliteClientOptions): Layer.Layer<SqlClient.SqlClient> {
  if (options === undefined) {
    return Layer.succeed(SqlClient.SqlClient, getSqliteClient(db));
  }
  return Layer.effect(SqlClient.SqlClient, makeSqliteClient(db, options)).pipe(Layer.provide(Reactivity.layer));
}

function resolveActiveTransaction(db: Db): {
  readonly client: SqlClient.SqlClient;
  readonly context: Context.Context<never>;
} | undefined {
  const currentFiber = Fiber.getCurrent();
  if (currentFiber !== undefined) {
    const stack = activeTransactions.get(db);
    if (stack !== undefined) {
      for (let i = stack.length - 1; i >= 0; i--) {
        const frame = stack[i]!;
        if (
          frame.fiber === currentFiber &&
          Context.getOrUndefined(currentFiber.context, frame.client.transactionService) !== undefined
        ) {
          return { client: frame.client, context: currentFiber.context };
        }
      }
    }
    const defaultClient = cachedClients.get(db)?.client;
    if (
      defaultClient !== undefined &&
      Context.getOrUndefined(currentFiber.context, defaultClient.transactionService) !== undefined
    ) {
      return { client: defaultClient, context: currentFiber.context };
    }
  }
  const syncStack = syncTransactions.get(db);
  if (syncStack !== undefined && syncStack.length > 0) {
    return syncStack[syncStack.length - 1];
  }
  return undefined;
}

function unwrapSyncError(error: unknown): unknown {
  if (SqlError.isSqlError(error) && error.reason.cause instanceof Error) {
    return error.reason.cause;
  }
  return error;
}

function runSqlSyncExit<A, E>(db: Db, effect: Effect.Effect<A, E, SqlClient.SqlClient>): Exit.Exit<A, E> {
  const active = resolveActiveTransaction(db);
  if (active !== undefined) {
    return Effect.runSyncExit(
      Effect.provideContext(effect, Context.add(active.context, SqlClient.SqlClient, active.client)),
    );
  }
  return Effect.runSyncExit(Effect.provideService(effect, SqlClient.SqlClient, getSqliteClient(db)));
}

/**
 * Runs a read or write Effect SQL operation synchronously against the `WeakMap`-cached SQLite client.
 * When called synchronously inside an active `tx(db, ...)` or `sql.withTransaction(...)` on `db`, reuses the
 * active transaction connection and savepoint context instead of re-acquiring the semaphore.
 */
export function runSqlSync<A, E>(db: Db, effect: Effect.Effect<A, E, SqlClient.SqlClient>): A {
  const exit = runSqlSyncExit(db, effect);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw unwrapSyncError(Cause.squash(exit.cause));
}

/**
 * Runs an Effect inside the current `SqlClient`'s `BEGIN IMMEDIATE` transaction (or nested savepoint).
 */
export function txEffect<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(effect);
  });
}

/**
 * Runs a synchronous callback inside the unified `effect/sql` `BEGIN IMMEDIATE` / `SAVEPOINT` transaction engine.
 * Preserves errors thrown by `fn` verbatim (without wrapping them in `SqlError`), and unwraps driver `SqlError`
 * causes when a native `Error` is present.
 */
export function runSqlTransactionSync<T>(db: Db, fn: () => T): T {
  let hasThrown = false;
  let thrownError: unknown;
  const exit = runSqlSyncExit(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql.withTransaction(
        Effect.withFiber((fiber) => {
          let stack = syncTransactions.get(db);
          if (stack === undefined) {
            stack = [];
            syncTransactions.set(db, stack);
          }
          stack.push({ client: sql, context: fiber.context });
          try {
            return Effect.succeed(fn());
          } catch (error) {
            hasThrown = true;
            thrownError = error;
            return Effect.fail(SYNC_TX_BODY_THREW);
          } finally {
            stack.pop();
            if (stack.length === 0) syncTransactions.delete(db);
          }
        }),
      );
    }),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (hasThrown) {
    throw unwrapSyncError(thrownError);
  }
  throw unwrapSyncError(Cause.squash(exit.cause));
}
