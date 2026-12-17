// Ledger reversal explanations use only recorded ledger rows and never alter scoring.
import { describe, expect, it } from "vitest";
import { explainLedgerEntry, LEDGER_REASON_CODES, type LedgerReversalRow } from "../src/ledger-reasons.ts";

const row = (
  seq: number,
  centipoints: number,
  event: string,
  subject: string,
  reverses: number | null = null,
  reversal_reason: string | null = null,
): LedgerReversalRow => ({ seq, centipoints, event, subject, reverses, reversal_reason });

describe("ledger reversal explanations", () => {
  const rows = [
    row(1, 50, "graph-accepted", "CON-alpha"),
    row(2, -50, "reconcile-adjust", "CON-alpha", 1),
    row(3, 100, "finding-accepted", "FND-000001"),
    row(4, -100, "reversal", "FND-000001", 3),
    row(5, -200, "finding-duplicate-spam", "FND-000002"),
    row(6, 200, "reversal", "FND-000002", 5),
  ];
  const bySeq = new Map(rows.map((e) => [e.seq, e]));

  it("leaves ordinary entries unexplained and keeps the allowed reason codes stable", () => {
    expect(LEDGER_REASON_CODES).toEqual(["dedupe", "superseded", "repricing", "quality", "other"]);
    expect(explainLedgerEntry(rows[0]!, bySeq)).toBeUndefined();
    expect(explainLedgerEntry(row(7, 10, "finding-accepted", "FND-000001", null, "ignored cause"), bySeq)).toBeUndefined();
  });

  it("explains reconcile-adjust as repricing linked to the original row", () => {
    expect(explainLedgerEntry(rows[1]!, bySeq)).toEqual({
      reason_code: "repricing",
      note: "Amount changed while the outcome still stood (repricing); reverses seq 1 (graph-accepted).",
    });
    expect(explainLedgerEntry(row(8, -50, "reconcile-adjust", "CON-alpha", 1, "not a reversal cause"), bySeq)).toEqual({
      reason_code: "repricing",
      note: "Amount changed while the outcome still stood (repricing); reverses seq 1 (graph-accepted).",
    });
  });

  it("reports legacy reversals without a recorded cause as explicitly unknown", () => {
    expect(explainLedgerEntry(rows[3]!, bySeq)).toEqual({
      reason_code: "other",
      note: "Reason unknown: the ledger does not record why the outcome stopped standing; reverses seq 3 (finding-accepted).",
    });
    expect(explainLedgerEntry(rows[5]!, bySeq)).toEqual({
      reason_code: "other",
      note: "Reason unknown: the ledger does not record why the outcome stopped standing; reverses seq 5 (finding-duplicate-spam).",
    });
    for (const missing of [null, "", "   ", "..."]) {
      expect(explainLedgerEntry(row(11, -10, "reversal", "FND-000001", 3, missing), bySeq)?.reason_code).toBe("other");
    }
  });

  it("surfaces a recorded settlement cause with its deciding reviews or round", () => {
    const recorded = row(
      192880,
      -2970,
      "reversal",
      "FND-065265",
      189710,
      "Outcome changed from refuted to accepted (review round 2; reviews REV-009371, REV-009430)",
    );
    const ledgerRows: LedgerReversalRow[] = [
      ...rows,
      row(189710, 2970, "refutation-correct", "FND-065265"),
      recorded,
    ];
    const ledger = new Map(ledgerRows.map((e) => [e.seq, e]));
    expect(explainLedgerEntry(recorded, ledger)).toEqual({
      reason_code: "superseded",
      note: "Outcome changed from refuted to accepted (review round 2; reviews REV-009371, REV-009430); reverses seq 189710 (refutation-correct).",
    });
    expect(explainLedgerEntry(recorded, ledger)?.note).not.toContain("Reason unknown");
  });

  it("trims a recorded cause and drops trailing periods", () => {
    const bySeq = new Map<number, LedgerReversalRow>();
    for (const stored of ["  Outcome changed (round 1)  ", "Outcome changed (round 1).", "Outcome changed (round 1)..."]) {
      expect(explainLedgerEntry(row(12, -10, "reversal", "FND-000012", null, stored), bySeq)).toEqual({
        reason_code: "superseded",
        note: "Outcome changed (round 1); reverses no linked entry.",
      });
    }
  });

  it("reports an unlinked adjustment without inventing a target or cause", () => {
    expect(explainLedgerEntry(row(9, -10, "reversal", "FND-000009"), bySeq)).toEqual({
      reason_code: "other",
      note: "Reason unknown: the ledger does not record why the outcome stopped standing; reverses no linked entry.",
    });
    expect(explainLedgerEntry(row(10, -10, "reversal", "FND-000009", 8), bySeq)).toEqual({
      reason_code: "other",
      note: "Reason unknown: the ledger does not record why the outcome stopped standing; reverses seq 8 (not in this ledger view).",
    });
    expect(explainLedgerEntry(row(13, -10, "reversal", "FND-000009", null, "Outcome changed from accepted to refuted (review round 1)"), bySeq)).toEqual({
      reason_code: "superseded",
      note: "Outcome changed from accepted to refuted (review round 1); reverses no linked entry.",
    });
  });
});
