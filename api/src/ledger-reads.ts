import { explainLedgerEntry, LEDGER_REASON_CODES, type SnapshotLedgerEntry } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { decodeSqlRows } from "./sqlite-reads.ts";
import { parseJson } from "./util.ts";

/** Ledger wire fields stay in SQLite sequence order, including reversals and their derived explanations. */
export const LedgerEntry = Schema.Struct({
  seq: Schema.Int, person: Schema.Int, centipoints: Schema.Finite, event: Schema.String,
  subject: Schema.String, policy_version: Schema.String, at: Schema.String,
  agent: Schema.Json, reverses: Schema.NullOr(Schema.Int),
  reason_code: Schema.optionalKey(Schema.Literals(LEDGER_REASON_CODES)),
  note: Schema.optionalKey(Schema.String),
});
const decodeEntries = decodeSqlRows(Schema.Struct({ ...LedgerEntry.fields, agent: Schema.NullOr(Schema.String) }));

/** Only the public snapshot requests the entire ledger. Private reads always bind the authenticated person. */
export const readLedgerEntries = Effect.fn("Ledger.entries")(function* (scope: "snapshot" | { person: number }) {
  const sql = yield* SqlClient.SqlClient;
  const filter = scope === "snapshot" ? sql.literal("") : sql`WHERE person = ${scope.person}`;
  const rows = (yield* decodeEntries(yield* sql`SELECT * FROM ledger ${filter} ORDER BY seq`))
    .map((row) => ({ ...row, agent: parseJson<SnapshotLedgerEntry["agent"]>(row.agent, null) }));
  const bySeq = new Map(rows.map((row) => [row.seq, row]));
  return rows.map((row) => {
    const explanation = explainLedgerEntry(row, bySeq);
    return explanation ? { ...row, ...explanation } : row;
  });
});
