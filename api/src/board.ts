import { Effect, Schema } from "effect";
import { SchemaJITCompiler } from "effect/schema";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { warnProjectionMismatch } from "./http-public-projection.ts";
import { sqliteReadLayer } from "./sqlite-reads.ts";
import { PublicTaskSlots } from "./task-slots.ts";
import { LIVE_LEASE_SQL, liveState, MERGED_LEASE_SQL } from "./tasks.ts";
import { iso } from "./util.ts";

const counts = { active: Schema.Int, fulfilled: Schema.Int };
const holders = Schema.Array(Schema.String);
// SQLite INTEGER affinity also accepts REAL and text from unchecked front matter.
// JSON.stringify represents non-finite numbers as null.
const boardSlots = Schema.NullOr(Schema.Union([Schema.Finite, Schema.String]));

/** Board wire format: only login names identify active holders. */
export const PublicBoard = Schema.Struct({
  schema: Schema.Literal("shrincs-board/1"),
  generated_at: Schema.String,
  ledger_entry_count: Schema.Int,
  ledger_max_seq: Schema.NullOr(Schema.Int),
  tasks: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String, slots: boardSlots, ...counts, holders })),
});
export interface PublicBoard extends Schema.Schema.Type<typeof PublicBoard> {}

const BoardRows = Schema.Array(Schema.Struct({
  id: Schema.String, base_state: Schema.String, slots: PublicTaskSlots,
  ...counts, merged: Schema.Int, logins: holders,
}));

// Compile only the two large arrays: the SQL result and the HttpApi response's tasks.
SchemaJITCompiler.enable(BoardRows.ast);
SchemaJITCompiler.enable(PublicBoard.fields.tasks.ast);
const decodeBoardRows = Schema.decodeUnknownEffect(BoardRows);

// SQLite generates this JSON. Leave validation to the batch decoder instead of running an Effect per task.
function parseLogins(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined; // Fails the required logins field with the row index.
  }
}

/** Public board occupancy without the full snapshot, per-task queries or lease identifiers. */
export const readPublicBoard = Effect.fn("Board.read")(function* (ctx: Ctx) {
  const now = iso(ctx.now());
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
     SELECT t.id, t.base_state, t.slots,
       COUNT(*) FILTER (WHERE l.state = 'active') AS active,
       COUNT(*) FILTER (WHERE l.state = 'fulfilled') AS fulfilled,
       COUNT(*) FILTER (WHERE ${sql.literal(MERGED_LEASE_SQL)}) AS merged,
       json_group_array(p.login ORDER BY l.slot) FILTER (WHERE l.state = 'active' AND p.login IS NOT NULL) AS logins
     FROM tasks t JOIN (SELECT ${now} AS now) clock LEFT JOIN leases l ON l.task = t.id AND
       (l.state = 'fulfilled' OR (${sql.literal(LIVE_LEASE_SQL)}))
     LEFT JOIN people p ON p.id = l.holder
     GROUP BY t.id ORDER BY t.id`;
  const tasks = yield* decodeBoardRows(rows.map((row) => ({
    id: row.id, base_state: row.base_state, slots: row.slots,
    active: row.active, fulfilled: row.fulfilled, merged: row.merged, logins: parseLogins(row.logins),
  })));
  const watermark = yield* sql<{ ledger_entry_count: number; ledger_max_seq: number | null }>`
    SELECT COUNT(*) AS ledger_entry_count, MAX(seq) AS ledger_max_seq FROM ledger`;
  return {
    schema: "shrincs-board/1",
    generated_at: now,
    ledger_entry_count: watermark[0]?.ledger_entry_count ?? 0,
    ledger_max_seq: watermark[0]?.ledger_max_seq ?? null,
    tasks: tasks.map((task) => {
      const { id, base_state, slots, active, fulfilled, logins } = task;
      if (!Number.isSafeInteger(slots)) warnProjectionMismatch("/api/v1/board");
      const state = liveState(ctx, { id, base_state, slots }, task);
      const wireSlots = typeof slots === "string" || Number.isFinite(slots) ? slots : null;
      return { id, state, slots: wireSlots, active, fulfilled, holders: logins };
    }),
  } satisfies PublicBoard;
});

/** Synchronous callers read through the same connection, including inside an open transaction. */
export function publicBoard(ctx: Ctx): PublicBoard {
  return Effect.runSync(readPublicBoard(ctx).pipe(Effect.provide(sqliteReadLayer(ctx.db))));
}
