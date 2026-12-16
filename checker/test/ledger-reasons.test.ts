// Ledger reversal explanations use only recorded ledger rows and never alter scoring.
import { describe, expect, it } from "vitest";
import { explainLedgerEntry, LEDGER_REASON_CODES, type LedgerReversalRow } from "../src/ledger-reasons.ts";

const row = (seq: number, centipoints: number, event: string, subject: string, reverses: number | null = null): LedgerReversalRow => ({
  seq, centipoints, event, subject, reverses,
});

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
  });

  it("explains reconcile-adjust as repricing linked to the original row", () => {
    expect(explainLedgerEntry(rows[1]!, bySeq)).toEqual({
      reason_code: "repricing",
      note: expect.stringContaining("reverses seq 1 (graph-accepted)"),
    });
  });

  it("reports reversal causes as explicitly unknown instead of inferring them", () => {
    expect(explainLedgerEntry(rows[3]!, bySeq)).toEqual({
      reason_code: "other",
      note: expect.stringContaining("Reason unknown"),
    });
    expect(explainLedgerEntry(rows[3]!, bySeq)?.note).toContain("reverses seq 3 (finding-accepted)");
    expect(explainLedgerEntry(rows[5]!, bySeq)).toEqual({
      reason_code: "other",
      note: expect.stringContaining("Reason unknown"),
    });
    expect(explainLedgerEntry(rows[5]!, bySeq)?.note).toContain("reverses seq 5 (finding-duplicate-spam)");
  });

  it("reports an unlinked adjustment without inventing a target or cause", () => {
    expect(explainLedgerEntry(row(9, -10, "reversal", "FND-000009"), bySeq)).toEqual({
      reason_code: "other",
      note: expect.stringContaining("no linked entry"),
    });
    expect(explainLedgerEntry(row(10, -10, "reversal", "FND-000009", 8), bySeq)).toEqual({
      reason_code: "other",
      note: expect.stringContaining("seq 8 (not in this ledger view)"),
    });
  });
});
