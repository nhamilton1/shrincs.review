/**
 * DynamoDB state tracker for clean organizational mirror synchronization (`shrincs-review-mirror-state`).
 *
 * Key schema (matches `infra/modules/mirror-bridge/main.tf` hash_key `pk`, range_key `sk`, ttl `expires_at`):
 *  - `pk = "SUMMARY"`, `sk = "MIRROR#<mirrorKey>"` — latest per-mirror counts (synced, pending, held-closed, blocked, error)
 *  - `pk = "MIRROR#<mirrorKey>"`, `sk = "FINDING#<findingId>"` — per-finding sync state & GitHub issue/PR pointer
 *  - `pk = "RUN"`, `sk = "<finishedAtIso>#<runId>"` — rolling 90-day run history ledger
 */
import * as Effect from "effect/Effect";
import type { MirrorRunReport, MirrorSyncSummary } from "./sync.ts";

export interface DdbAttributeValue {
  S?: string;
  N?: string;
  BOOL?: boolean;
  SS?: string[];
  NULL?: boolean;
}

export interface DdbStateClient {
  putItem: (tableName: string, item: Record<string, DdbAttributeValue>) => Promise<void>;
  batchWriteItems: (tableName: string, items: Array<Record<string, DdbAttributeValue>>) => Promise<void>;
  queryByPk: (
    tableName: string,
    pk: string,
    opts?: { scanForward?: boolean; limit?: number; consistentRead?: boolean },
  ) => Promise<Array<Record<string, DdbAttributeValue>>>;
}

export interface PersistMirrorRunInput {
  runId: string;
  trigger: string;
  startedAt: string;
  finishedAt: string;
  summary: MirrorSyncSummary;
}

export interface StoredMirrorSummary {
  mirrorKey: string;
  mirrorRepo: string;
  sourceRepo: string;
  pinKeys: string[];
  pinnedCommit: string;
  baseBranchUpdated: boolean;
  totalAccepted: number;
  syncedOpen: number;
  publishedCount: number;
  reconciledClosedCount: number;
  reconciledReopenedCount: number;
  reconciledUpdatedCount: number;
  pendingCount: number;
  pendingSample: string[];
  blockedByLintCount: number;
  rateLimited: boolean;
  error: string | null;
  lastRunAt: string;
  lastRunId: string;
}

export interface StoredMirrorRun {
  runId: string;
  trigger: string;
  startedAt: string;
  finishedAt: string;
  mirrorsProcessed: number;
  publishedCount: number;
  reconciledClosedCount: number;
  reconciledReopenedCount: number;
  reconciledUpdatedCount: number;
  pendingTotal: number;
  blockedTotal: number;
  rateLimited: boolean;
  errorCount: number;
}

function s(v: string): DdbAttributeValue {
  return { S: v };
}
function n(v: number): DdbAttributeValue {
  return { N: String(v) };
}
function b(v: boolean): DdbAttributeValue {
  return { BOOL: v };
}

function mirrorSummaryToItem(report: MirrorRunReport, runId: string, finishedAt: string): Record<string, DdbAttributeValue> {
  const item: Record<string, DdbAttributeValue> = {
    pk: s("SUMMARY"),
    sk: s(`MIRROR#${report.mirrorKey}`),
    mirror_key: s(report.mirrorKey),
    mirror_repo: s(report.mirrorRepo),
    source_repo: s(report.sourceRepo),
    pin_keys_json: s(JSON.stringify(report.pinKeys)),
    pinned_commit: s(report.pinnedCommit),
    base_branch_updated: b(report.baseBranchUpdated),
    total_accepted: n(report.totalAccepted),
    synced_open: n(report.syncedOpen),
    published_count: n(report.publishedCount),
    reconciled_closed_count: n(report.reconciledClosedCount),
    reconciled_reopened_count: n(report.reconciledReopenedCount),
    reconciled_updated_count: n(report.reconciledUpdatedCount),
    pending_count: n(report.pendingCount),
    pending_sample_json: s(JSON.stringify(report.pendingIds.slice(0, 50))),
    blocked_by_lint_count: n(report.blockedByLintCount),
    rate_limited: b(report.rateLimited),
    last_run_at: s(finishedAt),
    last_run_id: s(runId),
  };
  if (report.error) item.error = s(report.error.slice(0, 1000));
  return item;
}

/**
 * Run bookkeeping attributes change on every tick even when the finding's mirrored state is unchanged.
 * They must not force a DynamoDB rewrite; `updated_at` records the last actual state transition.
 */
const FINDING_RUN_BOOKKEEPING_KEYS = new Set(["updated_at", "last_run_id"]);

function attributeValuesEqual(a: DdbAttributeValue | undefined, b: DdbAttributeValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.S === b.S &&
    a.N === b.N &&
    a.BOOL === b.BOOL &&
    a.NULL === b.NULL &&
    JSON.stringify(a.SS) === JSON.stringify(b.SS)
  );
}

/** True when the stored finding row already matches every semantic field of the desired row. */
export function isSameFindingState(
  existing: Record<string, DdbAttributeValue> | undefined,
  desired: Record<string, DdbAttributeValue>,
): boolean {
  if (!existing) return false;
  const keys = new Set([...Object.keys(existing), ...Object.keys(desired)]);
  for (const key of keys) {
    if (FINDING_RUN_BOOKKEEPING_KEYS.has(key)) continue;
    if (!attributeValuesEqual(existing[key], desired[key])) return false;
  }
  return true;
}

function findingRecordToItem(
  rec: MirrorRunReport["findingRecords"][number],
  runId: string,
  finishedAt: string,
): Record<string, DdbAttributeValue> {
  const it: Record<string, DdbAttributeValue> = {
    pk: s(`MIRROR#${rec.mirrorKey}`),
    sk: s(`FINDING#${rec.findingId}`),
    finding_id: s(rec.findingId),
    mirror_key: s(rec.mirrorKey),
    mirror_repo: s(rec.mirrorRepo),
    pin_key: s(rec.pinKey),
    status: s(rec.status),
    updated_at: s(finishedAt),
    last_run_id: s(runId),
  };
  if (rec.kind) it.kind = s(rec.kind);
  if (rec.githubNumber !== undefined) it.github_number = n(rec.githubNumber);
  if (rec.githubUrl) it.github_url = s(rec.githubUrl);
  if (rec.severity) it.severity = s(rec.severity);
  if (rec.misalignment !== undefined) it.misalignment = b(rec.misalignment);
  if (rec.lintRules && rec.lintRules.length > 0) it.lint_rules_json = s(JSON.stringify(rec.lintRules));
  if (rec.error) it.error = s(rec.error.slice(0, 500));
  return it;
}

function ddbCall<A>(label: string, run: () => Promise<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({
    try: run,
    catch: (error) => error,
  }).pipe(Effect.annotateLogs({ ddbOperation: label }));
}

const persistMirrorSyncStateEffect = Effect.fn("MirrorState.persistMirrorSyncState")(function* (
  ddb: DdbStateClient,
  tableName: string,
  input: PersistMirrorRunInput,
) {
  const { runId, trigger, startedAt, finishedAt, summary } = input;
  const runTtl = Math.floor(Date.parse(finishedAt) / 1000) + 90 * 24 * 3600;
  let findingItemsWritten = 0;

  for (const report of summary.mirrorReports) {
    yield* ddbCall("put_summary", () => ddb.putItem(tableName, mirrorSummaryToItem(report, runId, finishedAt)));

    if (report.findingRecords.length > 0) {
      // A strong read lets consecutive ticks (or a CLI rerun right after a Lambda tick) diff accurately.
      const existingRows = yield* ddbCall("query_findings", () =>
        ddb.queryByPk(tableName, `MIRROR#${report.mirrorKey}`, { consistentRead: true }),
      );
      const existingBySk = new Map<string, Record<string, DdbAttributeValue>>();
      for (const row of existingRows) {
        const sk = row.sk?.S;
        if (sk) existingBySk.set(sk, row);
      }

      const itemsToWrite: Array<Record<string, DdbAttributeValue>> = [];
      for (const rec of report.findingRecords) {
        const desired = findingRecordToItem(rec, runId, finishedAt);
        const sk = desired.sk?.S ?? "";
        const existing = existingBySk.get(sk);
        if (existing && isSameFindingState(existing, desired)) continue;
        itemsToWrite.push(desired);
      }

      if (itemsToWrite.length > 0) {
        yield* ddbCall("batch_write_findings", () => ddb.batchWriteItems(tableName, itemsToWrite));
        findingItemsWritten += itemsToWrite.length;
      }
    }
  }

  const pendingTotal = summary.mirrorReports.reduce((acc, r) => acc + r.pendingCount, 0);
  const blockedTotal = summary.mirrorReports.reduce((acc, r) => acc + r.blockedByLintCount, 0);
  yield* ddbCall("put_run", () =>
    ddb.putItem(tableName, {
      pk: s("RUN"),
      sk: s(`${finishedAt}#${runId}`),
      run_id: s(runId),
      trigger: s(trigger),
      started_at: s(startedAt),
      finished_at: s(finishedAt),
      mirrors_processed: n(summary.mirrorsProcessed),
      published_count: n(summary.published.length),
      reconciled_closed_count: n(summary.reconciledClosed.length),
      reconciled_reopened_count: n(summary.reconciledReopened.length),
      reconciled_updated_count: n(summary.reconciledUpdated.length),
      pending_total: n(pendingTotal),
      blocked_total: n(blockedTotal),
      rate_limited: b(summary.rateLimited),
      error_count: n(summary.errors.length),
      expires_at: n(runTtl),
    }),
  );

  return { findingItemsWritten };
});

export function persistMirrorSyncState(
  ddb: DdbStateClient,
  tableName: string,
  input: PersistMirrorRunInput,
): Promise<{ findingItemsWritten: number }> {
  return Effect.runPromise(persistMirrorSyncStateEffect(ddb, tableName, input));
}

function getStr(item: Record<string, DdbAttributeValue>, key: string, fallback = ""): string {
  return item[key]?.S ?? fallback;
}
function getNum(item: Record<string, DdbAttributeValue>, key: string, fallback = 0): number {
  const raw = item[key]?.N;
  return raw !== undefined ? Number(raw) : fallback;
}
function getBool(item: Record<string, DdbAttributeValue>, key: string): boolean {
  return item[key]?.BOOL === true;
}

export async function loadMirrorSyncStatus(
  ddb: DdbStateClient,
  tableName: string,
  runLimit = 10,
): Promise<{ mirrors: StoredMirrorSummary[]; recentRuns: StoredMirrorRun[] }> {
  const summaryRows = await ddb.queryByPk(tableName, "SUMMARY");
  const runRows = await ddb.queryByPk(tableName, "RUN", { scanForward: false, limit: runLimit });

  const mirrors: StoredMirrorSummary[] = summaryRows.map((r) => ({
    mirrorKey: getStr(r, "mirror_key"),
    mirrorRepo: getStr(r, "mirror_repo"),
    sourceRepo: getStr(r, "source_repo"),
    pinKeys: JSON.parse(getStr(r, "pin_keys_json", "[]")) as string[],
    pinnedCommit: getStr(r, "pinned_commit"),
    baseBranchUpdated: getBool(r, "base_branch_updated"),
    totalAccepted: getNum(r, "total_accepted"),
    syncedOpen: getNum(r, "synced_open"),
    publishedCount: getNum(r, "published_count"),
    reconciledClosedCount: getNum(r, "reconciled_closed_count"),
    reconciledReopenedCount: getNum(r, "reconciled_reopened_count"),
    reconciledUpdatedCount: getNum(r, "reconciled_updated_count"),
    pendingCount: getNum(r, "pending_count"),
    pendingSample: JSON.parse(getStr(r, "pending_sample_json", "[]")) as string[],
    blockedByLintCount: getNum(r, "blocked_by_lint_count"),
    rateLimited: getBool(r, "rate_limited"),
    error: r.error?.S ?? null,
    lastRunAt: getStr(r, "last_run_at"),
    lastRunId: getStr(r, "last_run_id"),
  }));

  const recentRuns: StoredMirrorRun[] = runRows.map((r) => ({
    runId: getStr(r, "run_id"),
    trigger: getStr(r, "trigger"),
    startedAt: getStr(r, "started_at"),
    finishedAt: getStr(r, "finished_at"),
    mirrorsProcessed: getNum(r, "mirrors_processed"),
    publishedCount: getNum(r, "published_count"),
    reconciledClosedCount: getNum(r, "reconciled_closed_count"),
    reconciledReopenedCount: getNum(r, "reconciled_reopened_count"),
    reconciledUpdatedCount: getNum(r, "reconciled_updated_count"),
    pendingTotal: getNum(r, "pending_total"),
    blockedTotal: getNum(r, "blocked_total"),
    rateLimited: getBool(r, "rate_limited"),
    errorCount: getNum(r, "error_count"),
  }));

  return { mirrors, recentRuns };
}
