import { describe, expect, it } from "vitest";
import { ledgerFreshnessLabel, snapshotLedgerEntryCount, snapshotLedgerMaxSeq } from "../src/lib/snapshot-freshness.ts";

describe("snapshot ledger freshness", () => {
  it("reads the API stamp when present", () => {
    const snapshot = { generated_at: "2026-12-15T18:00:00Z", ledger_entry_count: 1234, ledger_max_seq: 1234, ledger: [] };
    expect(snapshotLedgerEntryCount(snapshot)).toBe(1234);
    expect(snapshotLedgerMaxSeq(snapshot)).toBe(1234);
  });

  it("falls back to the ledger array for older snapshots without the stamp", () => {
    const snapshot = { ledger: [{ seq: 4 }, { seq: 9 }, { seq: 7 }] };
    expect(snapshotLedgerEntryCount(snapshot)).toBe(3);
    expect(snapshotLedgerMaxSeq(snapshot)).toBe(9);
  });

  it("reports an empty ledger without inventing entries", () => {
    expect(snapshotLedgerEntryCount({ ledger: [] })).toBe(0);
    expect(snapshotLedgerMaxSeq({ ledger: [] })).toBeNull();
    expect(ledgerFreshnessLabel(0, null)).toBe("ledger empty");
  });

  it("formats a readable watermark with thousands separators", () => {
    expect(ledgerFreshnessLabel(15, 15)).toBe("ledger entries 15, latest #15");
    expect(ledgerFreshnessLabel(12345, 12345)).toBe("ledger entries 12,345, latest #12345");
  });
});
