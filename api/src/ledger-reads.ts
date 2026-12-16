import type { SnapshotLedgerEntry } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { decodeSqlRows } from "./sqlite-reads.ts";
import { parseJson } from "./util.ts";

/** Ledger wire fields stay in SQLite sequence order, including reversals. */
export const LedgerEntry = Schema.Struct({
  seq: Schema.Int, person: Schema.Int, centipoints: Schema.Finite, event: Schema.String,
  subject: Schema.String, policy_version: Schema.String, at: Schema.String,
  agent: Schema.Json, reverses: Schema.NullOr(Schema.Int),
});
const decodeEntries = decodeSqlRows(Schema.Struct({ ...LedgerEntry.fields, agent: Schema.NullOr(Schema.String) }));

/** Only the public snapshot requests the entire ledger. Private reads always bind the authenticated person. */
export const readLedgerEntries = Effect.fn("Ledger.entries")(function* (scope: "snapshot" | { person: number }) {
  const sql = yield* SqlClient.SqlClient;
  const filter = scope === "snapshot" ? sql.literal("") : sql`WHERE person = ${scope.person}`;
  const rows = yield* decodeEntries(yield* sql`SELECT * FROM ledger ${filter} ORDER BY seq`);
  return rows.map((row) => ({ ...row, agent: parseJson<SnapshotLedgerEntry["agent"]>(row.agent, null) }));
});

/** Global ledger watermark shared by public snapshots and authenticated ledger reads for freshness comparison. */
export const readLedgerWatermark = Effect.fn("Ledger.watermark")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ ledger_entry_count: number; ledger_max_seq: number | null }>`
    SELECT COUNT(*) AS ledger_entry_count, MAX(seq) AS ledger_max_seq FROM ledger`;
  return { ledger_entry_count: rows[0]?.ledger_entry_count ?? 0, ledger_max_seq: rows[0]?.ledger_max_seq ?? null };
});
