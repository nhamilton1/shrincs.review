// Read-only explanations for ledger adjustments (reversals and reconcile-adjust rows). They use the recorded event,
// `reverses` linkage and the reversal's stored cause only: no current repository content, amounts, settlement or scoring.
import { isReversalEvent, RECONCILE_ADJUST_EVENT } from "./points.ts";

/** Allowed reason codes for a ledger adjustment. */
export const LEDGER_REASON_CODES = ["dedupe", "superseded", "repricing", "quality", "other"] as const;
export type LedgerReasonCode = (typeof LEDGER_REASON_CODES)[number];

/** The fields an explanation needs from a ledger row. */
export interface LedgerReversalRow {
  seq: number;
  centipoints: number;
  event: string;
  subject: string;
  reverses?: number | null;
  /** Cause stored on the row at settlement; absent on legacy rows and non-reversals. */
  reversal_reason?: string | null;
}

export interface LedgerReversalExplanation {
  reason_code: LedgerReasonCode;
  /** Plain sentence naming the linked original row, derived from recorded ledger rows only. */
  note: string;
}

/**
 * Explain a ledger reversal or reconcile-adjust row from its recorded event, existing `reverses` linkage and stored cause.
 * Returns undefined for ordinary entries. Never changes amounts or scoring.
 */
export function explainLedgerEntry<Row extends LedgerReversalRow>(
  entry: Row,
  bySeq: ReadonlyMap<number, Row>,
): LedgerReversalExplanation | undefined {
  if (!isReversalEvent(entry.event)) return undefined;
  const original = entry.reverses !== null && entry.reverses !== undefined ? bySeq.get(entry.reverses) : undefined;
  const link = original
    ? `seq ${original.seq} (${original.event})`
    : entry.reverses !== null && entry.reverses !== undefined
      ? `seq ${entry.reverses} (not in this ledger view)`
      : "no linked entry";
  if (entry.event === RECONCILE_ADJUST_EVENT) {
    return {
      reason_code: "repricing",
      note: `Amount changed while the outcome still stood (repricing); reverses ${link}.`,
    };
  }
  const reason = entry.reversal_reason?.trim().replace(/\.+$/, "");
  if (reason) {
    return {
      reason_code: "superseded",
      note: `${reason}; reverses ${link}.`,
    };
  }
  return {
    reason_code: "other",
    note: `Reason unknown: the ledger does not record why the outcome stopped standing; reverses ${link}.`,
  };
}
