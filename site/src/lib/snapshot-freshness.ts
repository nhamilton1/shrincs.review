// Snapshot freshness metadata shared by public profile, board, leaderboard and prize pages.
// The ledger watermark combines the API snapshot time with its ledger entry count and highest entry sequence.

export interface SnapshotFreshnessInput {
  generated_at?: unknown;
  ledger_entry_count?: unknown;
  ledger_max_seq?: unknown;
  ledger?: readonly { seq?: unknown }[];
}

const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Number of ledger entries in a snapshot; older snapshots without the stamp fall back to their ledger array. */
export function snapshotLedgerEntryCount(snapshot: SnapshotFreshnessInput): number {
  if (validCount(snapshot.ledger_entry_count)) return snapshot.ledger_entry_count;
  return Array.isArray(snapshot.ledger) ? snapshot.ledger.length : 0;
}

/** Highest ledger sequence number in a snapshot, or null when the ledger is empty. */
export function snapshotLedgerMaxSeq(snapshot: SnapshotFreshnessInput): number | null {
  if (snapshot.ledger_max_seq === null) return null;
  if (validCount(snapshot.ledger_max_seq)) return snapshot.ledger_max_seq;
  if (!Array.isArray(snapshot.ledger)) return null;
  let max: number | null = null;
  for (const entry of snapshot.ledger) {
    if (validCount(entry?.seq) && (max === null || entry.seq > max)) max = entry.seq;
  }
  return max;
}

/** Plain-words ledger watermark for a public snapshot note; never claims a live ledger. */
export function ledgerFreshnessLabel(entryCount: number, maxSeq: number | null): string {
  if (entryCount === 0 || maxSeq === null) return "ledger empty";
  return `ledger entries ${entryCount.toLocaleString("en-US")}, latest #${maxSeq}`;
}
