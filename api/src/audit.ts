// Hash-chained append-only audit log (REQ-611, REQ-612, REQ-614).
import type { SnapshotAuditEntry } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { SchemaJITCompiler } from "effect/schema";
import { SqlClient } from "effect/sql";
import type { Db } from "./db.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead, sqliteReadLayer } from "./sqlite-reads.ts";
import { canonical, sha256 } from "./util.ts";

export const GENESIS = "0".repeat(64);

/** An audit entry as stored and exported. `data` carries the replay payload for REQ-614 rebuilds. */
export interface AuditEntry extends SnapshotAuditEntry {
  data: Record<string, unknown> | null;
}

export interface AuditInput {
  at: string;
  actor: string;
  op: string;
  object: string;
  prior_state?: string | null;
  new_state?: string | null;
  reason?: string | null;
  request_id: string;
  data?: Record<string, unknown> | null;
}

/** Keys that must never be written to the public log (REQ-612). */
const FORBIDDEN_KEYS = /^(?:access_token|refresh_token|token|device_code|poll_token|email|address|ip|addr|github_token|csrf_token|cookie|set_cookie|authorization|session_id|password|passphrase|secret|api_key|private_key|hmac_key)$/i;

function scrub(v: unknown, depth = 0): unknown {
  if (depth > 32) return "[truncated]";
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.test(k)) continue;
    out[k] = scrub(val, depth + 1);
  }
  return out;
}

export function entryHash(e: Omit<AuditEntry, "hash">): string {
  return sha256(
    canonical({
      seq: e.seq, at: e.at, actor: e.actor, op: e.op, object: e.object, prior_state: e.prior_state,
      new_state: e.new_state, reason: e.reason, request_id: e.request_id, data: e.data, prev_hash: e.prev_hash,
    }),
  );
}

/** Public audit entries in SQLite column order, including the full scrubbed replay payload. */
export const AuditPage = Schema.Struct({
  entries: Schema.mutable(Schema.Array(Schema.Struct({
    seq: Schema.Int, at: Schema.String, actor: Schema.String, op: Schema.String, object: Schema.String,
    prior_state: Schema.NullOr(Schema.String), new_state: Schema.NullOr(Schema.String), reason: Schema.NullOr(Schema.String),
    request_id: Schema.String, data: Schema.NullOr(Schema.JsonObject), prev_hash: Schema.String, hash: Schema.String,
  }))),
  next_after: Schema.NullOr(Schema.Int),
});
SchemaJITCompiler.enable(AuditPage.fields.entries.ast);
const decodeAuditPage = Schema.decodeUnknownEffect(AuditPage);

interface Row extends SnapshotAuditEntry {
  data: string | null;
}

const fromRow = (r: Row): AuditEntry => ({ ...r, data: r.data ? (JSON.parse(r.data) as Record<string, unknown>) : null });

/** Databases being rebuilt from an audit export: state replays must not write new entries. */
export const suppressed = new WeakSet<Db>();

/** Append one entry. Call inside the mutation's transaction so state and log commit together. */
export function appendAudit(db: Db, input: AuditInput): AuditEntry {
  if (suppressed.has(db)) return { ...input, seq: 0, prior_state: null, new_state: null, reason: null, data: null, prev_hash: GENESIS, hash: GENESIS };
  const last = runSqlRead(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ seq: number; hash: string }>`SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1`;
      return rows[0];
    }),
  );
  const data = input.data ? (scrub(input.data) as Record<string, unknown>) : null;
  const base = {
    seq: (last?.seq ?? 0) + 1,
    at: input.at,
    actor: input.actor,
    op: input.op,
    object: input.object,
    prior_state: input.prior_state ?? null,
    new_state: input.new_state ?? null,
    reason: input.reason ?? null,
    request_id: input.request_id,
    data,
    prev_hash: last?.hash ?? GENESIS,
  };
  const entry: AuditEntry = { ...base, hash: entryHash(base) };
  const encodedData = data ? JSON.stringify(data) : null;
  runSqlSync(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO audit (seq, at, actor, op, object, prior_state, new_state, reason, request_id, data, prev_hash, hash)
        VALUES (${entry.seq}, ${entry.at}, ${entry.actor}, ${entry.op}, ${entry.object}, ${entry.prior_state}, ${entry.new_state}, ${entry.reason}, ${entry.request_id}, ${encodedData}, ${entry.prev_hash}, ${entry.hash})`
        .pipe(Effect.mapError((error) => error.reason.cause));
    }),
  );
  return entry;
}

export interface AuditQuery {
  after?: number;
  limit?: number;
  object?: string;
  op?: string;
}

/** Keep optional filters indexable and bind both pagination values as sanitized finite integers. */
export const readAuditPage = Effect.fn("Audit.readPage")(function* (q: AuditQuery) {
  const sql = yield* SqlClient.SqlClient;
  const after = q.after !== undefined && Number.isFinite(q.after) ? Math.max(0, Math.floor(q.after)) : 0;
  const where = [sql`seq > ${after}`];
  if (q.object) where.push(sql`object = ${q.object}`);
  if (q.op) where.push(sql`op = ${q.op}`);
  const rawLimit = q.limit !== undefined && Number.isFinite(q.limit) ? Math.floor(q.limit) : 100;
  const limit = Math.max(1, Math.min(rawLimit, 1000));
  const rows = yield* sql<Row>`SELECT * FROM audit WHERE ${sql.and(where)} ORDER BY seq LIMIT ${limit}`;
  return yield* decodeAuditPage({
    entries: rows.map(fromRow),
    next_after: rows.length === limit ? rows.at(-1)?.seq ?? null : null,
  });
});

/** Synchronous callers share the page query and see their own uncommitted entries. */
export function listAudit(db: Db, q: AuditQuery = {}): AuditEntry[] {
  return Effect.runSync(readAuditPage(q).pipe(Effect.provide(sqliteReadLayer(db)))).entries;
}

export function allAudit(db: Db): AuditEntry[] {
  const rows = runSqlRead(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<Row>`SELECT * FROM audit ORDER BY seq`;
    }),
  );
  return rows.map(fromRow);
}

export function auditTail(db: Db, n: number): AuditEntry[] {
  const rows = runSqlRead(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<Row>`SELECT * FROM audit ORDER BY seq DESC LIMIT ${n}`;
    }),
  );
  return rows.map(fromRow).reverse();
}

/** Verify sequence continuity and the hash chain. Returns the first bad seq, or null when intact. */
export function verifyChain(entries: AuditEntry[]): { ok: boolean; bad_seq: number | null; head: string } {
  let prev = GENESIS;
  let expectSeq = entries[0]?.seq ?? 1;
  for (const e of entries) {
    const { hash, ...rest } = e;
    if (e.seq !== expectSeq || e.prev_hash !== prev || entryHash(rest) !== hash) return { ok: false, bad_seq: e.seq, head: prev };
    prev = hash;
    expectSeq++;
  }
  return { ok: true, bad_seq: null, head: prev };
}

export function verifyDbChain(db: Db): { ok: boolean; bad_seq: number | null; head: string } {
  return verifyChain(allAudit(db));
}
