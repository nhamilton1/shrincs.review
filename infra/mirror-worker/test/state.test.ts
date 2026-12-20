import { describe, expect, it } from "vitest";
import {
  isSameFindingState,
  loadMirrorSyncStatus,
  persistMirrorSyncState,
  type DdbAttributeValue,
  type DdbStateClient,
} from "../src/state.ts";
import type { FindingSyncRecord, MirrorRunReport, MirrorSyncSummary } from "../src/sync.ts";

function itemKey(item: Record<string, DdbAttributeValue>): string {
  return `${item.pk?.S ?? ""}|${item.sk?.S ?? ""}`;
}

function makeReport(mirrorKey: string, records: FindingSyncRecord[]): MirrorRunReport {
  return {
    mirrorKey,
    mirrorRepo: `shrincsnet/review-${mirrorKey}`,
    sourceRepo: `SHRINCS/${mirrorKey}`,
    pinKeys: [mirrorKey],
    pinnedCommit: "a".repeat(40),
    baseBranchUpdated: false,
    totalAccepted: records.filter((r) => r.status === "synced").length,
    syncedOpen: records.filter((r) => r.status === "synced").length,
    publishedCount: 0,
    reconciledClosedCount: records.filter((r) => r.status === "closed_held").length,
    reconciledReopenedCount: 0,
    reconciledUpdatedCount: 0,
    pendingCount: records.filter((r) => r.status === "pending").length,
    pendingIds: records.filter((r) => r.status === "pending").map((r) => r.findingId),
    blockedByLintCount: records.filter((r) => r.status === "blocked_lint").length,
    blockedByLint: records
      .filter((r) => r.status === "blocked_lint")
      .map((r) => ({ findingId: r.findingId, rules: r.lintRules ?? [] })),
    findingRecords: records,
    rateLimited: false,
  };
}

function makeSummary(reports: MirrorRunReport[]): MirrorSyncSummary {
  return {
    mirrorsProcessed: reports.length,
    baseBranchesUpdated: 0,
    published: [],
    reconciledClosed: [],
    reconciledReopened: [],
    reconciledUpdated: [],
    pending: reports.flatMap((r) =>
      r.pendingIds.map((findingId) => ({
        findingId,
        mirrorRepo: r.mirrorRepo,
        reason: "budget" as const,
      })),
    ),
    skippedExisting: 0,
    blockedByLint: reports.flatMap((r) => r.blockedByLint),
    rateLimited: false,
    errors: [],
    mirrorReports: reports,
  };
}

function record(mirrorKey: string, index: number, status: FindingSyncRecord["status"]): FindingSyncRecord {
  const findingId = `FND-${String(index).padStart(6, "0")}`;
  const base: FindingSyncRecord = {
    findingId,
    mirrorKey,
    mirrorRepo: `shrincsnet/review-${mirrorKey}`,
    pinKey: mirrorKey,
    status,
    severity: index % 2 === 0 ? "high" : "low",
    misalignment: index % 3 === 0,
  };
  if (status === "synced") {
    return {
      ...base,
      kind: index % 2 === 0 ? "issue" : "draft-pr",
      githubNumber: 100 + index,
      githubUrl: `https://github.com/shrincsnet/review-${mirrorKey}/issues/${100 + index}`,
    };
  }
  if (status === "blocked_lint") return { ...base, lintRules: ["docs.jargon"] };
  if (status === "closed_held") {
    return { ...base, kind: "issue", githubNumber: 50 + index, githubUrl: `https://github.com/shrincsnet/review-${mirrorKey}/issues/${50 + index}` };
  }
  return base;
}

function makeCountingDdb() {
  const store = new Map<string, Record<string, DdbAttributeValue>>();
  const puts: Array<Record<string, DdbAttributeValue>> = [];
  const batchCalls: Array<Array<Record<string, DdbAttributeValue>>> = [];
  const queryPks: string[] = [];
  let consistentReads = 0;

  const ddb: DdbStateClient = {
    putItem: async (_table, item) => {
      puts.push(item);
      store.set(itemKey(item), item);
    },
    batchWriteItems: async (_table, items) => {
      batchCalls.push(items);
      for (const item of items) store.set(itemKey(item), item);
    },
    queryByPk: async (_table, pk, opts) => {
      queryPks.push(pk);
      if (opts?.consistentRead) consistentReads++;
      return [...store.values()].filter((item) => item.pk?.S === pk);
    },
  };

  return {
    ddb,
    store,
    puts,
    batchCalls,
    queryPks,
    stats: () => ({ consistentReads, queryCount: queryPks.length, putCount: puts.length, batchCount: batchCalls.length }),
  };
}

describe("mirror-sync DynamoDB state persistence", () => {
  it("emits zero finding-row writes on an unchanged reconcile tick while still refreshing summary and run ledger", async () => {
    const libRecords = Array.from({ length: 60 }, (_, i) =>
      record("libshrincs", i + 1, i % 4 === 0 ? "synced" : i % 4 === 1 ? "pending" : i % 4 === 2 ? "blocked_lint" : "closed_held"),
    );
    const bdkRecords = Array.from({ length: 30 }, (_, i) =>
      record("net-wallet", i + 101, i % 2 === 0 ? "synced" : "pending"),
    );
    const summary = makeSummary([makeReport("libshrincs", libRecords), makeReport("net-wallet", bdkRecords)]);
    const fake = makeCountingDdb();

    const first = await persistMirrorSyncState(fake.ddb, "state-table", {
      runId: "run-1",
      trigger: "eventbridge.15m",
      startedAt: "2026-12-19T21:00:00.000Z",
      finishedAt: "2026-12-19T21:01:00.000Z",
      summary,
    });

    expect(first.findingItemsWritten).toBe(90);
    expect(fake.batchCalls).toHaveLength(2);
    expect(fake.batchCalls.map((items) => items.length)).toEqual([60, 30]);
    // Strongly consistent reads are used to diff each mirror's existing finding rows.
    expect(fake.stats()).toMatchObject({ consistentReads: 2, queryCount: 2, batchCount: 2 });
    expect(fake.queryPks).toEqual(["MIRROR#libshrincs", "MIRROR#net-wallet"]);
    // 2 mirror SUMMARY rows + 1 RUN ledger row.
    expect(fake.puts).toHaveLength(3);

    const firstFindingRows = new Map(
      [...fake.store.entries()].filter(([key]) => key.includes("|FINDING#")).map(([key, value]) => [key, value]),
    );
    expect(firstFindingRows.size).toBe(90);
    const baseline = fake.stats();

    const second = await persistMirrorSyncState(fake.ddb, "state-table", {
      runId: "run-2",
      trigger: "eventbridge.15m",
      startedAt: "2026-12-19T21:15:00.000Z",
      finishedAt: "2026-12-19T21:16:00.000Z",
      summary: makeSummary([makeReport("libshrincs", libRecords), makeReport("net-wallet", bdkRecords)]),
    });

    expect(second.findingItemsWritten).toBe(0);
    // No BatchWriteItem call at all on the unchanged tick: only the 2 SUMMARY rows and 1 new RUN row are written.
    expect(fake.stats()).toMatchObject({
      batchCount: baseline.batchCount,
      putCount: baseline.putCount + 3,
      queryCount: baseline.queryCount + 2,
    });
    expect(fake.batchCalls).toHaveLength(2);
    expect(fake.store.size).toBe(94); // 90 findings + 2 summaries + 2 run ledger rows
    for (const [key, before] of firstFindingRows) {
      const after = fake.store.get(key)!;
      expect(after.updated_at?.S).toBe(before.updated_at?.S);
      expect(after.last_run_id?.S).toBe("run-1");
      expect(after.status?.S).toBe(before.status?.S);
    }

    const status = await loadMirrorSyncStatus(fake.ddb, "state-table");
    expect(status.mirrors).toHaveLength(2);
    expect(status.mirrors.find((m) => m.mirrorKey === "libshrincs")?.lastRunId).toBe("run-2");
    expect(status.recentRuns.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
  });

  it("writes only findings whose semantic state transitioned or that are new", async () => {
    const fake = makeCountingDdb();
    const initial = [
      { ...record("libshrincs", 1, "synced"), severity: "high" },
      record("libshrincs", 2, "pending"),
      { ...record("libshrincs", 3, "blocked_lint"), lintRules: ["docs.jargon"] },
      { ...record("libshrincs", 4, "pending"), error: "old transient error" },
    ];
    const first = await persistMirrorSyncState(fake.ddb, "state-table", {
      runId: "run-1",
      trigger: "cli",
      startedAt: "2026-12-19T21:00:00.000Z",
      finishedAt: "2026-12-19T21:00:05.000Z",
      summary: makeSummary([makeReport("libshrincs", initial)]),
    });
    expect(first.findingItemsWritten).toBe(4);
    const baseline = fake.stats();

    const next = [
      // FND-000001 unchanged except run bookkeeping -> must be skipped.
      { ...record("libshrincs", 1, "synced"), severity: "high" },
      // FND-000002 pending -> synced with a GitHub pointer -> must be written.
      {
        findingId: "FND-000002",
        mirrorKey: "libshrincs",
        mirrorRepo: "shrincsnet/review-libshrincs",
        pinKey: "libshrincs",
        status: "synced" as const,
        kind: "issue" as const,
        githubNumber: 222,
        githubUrl: "https://github.com/shrincsnet/review-libshrincs/issues/222",
        severity: "low",
        misalignment: false,
      },
      // FND-000003 rules expanded -> must be written.
      { ...record("libshrincs", 3, "blocked_lint"), lintRules: ["docs.jargon", "docs.claim"] },
      // FND-000004 error cleared -> must be written so the stale error attribute is removed.
      record("libshrincs", 4, "pending"),
      // FND-000005 new pending row -> must be written.
      record("libshrincs", 5, "pending"),
    ];
    const second = await persistMirrorSyncState(fake.ddb, "state-table", {
      runId: "run-2",
      trigger: "cli",
      startedAt: "2026-12-19T21:15:00.000Z",
      finishedAt: "2026-12-19T21:15:05.000Z",
      summary: makeSummary([makeReport("libshrincs", next)]),
    });

    expect(second.findingItemsWritten).toBe(4);
    expect(fake.batchCalls).toHaveLength(2);
    expect(fake.stats()).toMatchObject({ batchCount: baseline.batchCount + 1 });
    expect(fake.batchCalls[1]!.map((it) => it.sk?.S)).toEqual([
      "FINDING#FND-000002",
      "FINDING#FND-000003",
      "FINDING#FND-000004",
      "FINDING#FND-000005",
    ]);

    const unchanged = fake.store.get("MIRROR#libshrincs|FINDING#FND-000001")!;
    expect(unchanged.last_run_id?.S).toBe("run-1");
    expect(unchanged.updated_at?.S).toBe("2026-12-19T21:00:05.000Z");

    const transitioned = fake.store.get("MIRROR#libshrincs|FINDING#FND-000002")!;
    expect(transitioned.status?.S).toBe("synced");
    expect(transitioned.github_number?.N).toBe("222");
    expect(transitioned.last_run_id?.S).toBe("run-2");
    expect(transitioned.updated_at?.S).toBe("2026-12-19T21:15:05.000Z");

    const clearedError = fake.store.get("MIRROR#libshrincs|FINDING#FND-000004")!;
    expect("error" in clearedError).toBe(false);
    expect(clearedError.last_run_id?.S).toBe("run-2");

    const newPending = fake.store.get("MIRROR#libshrincs|FINDING#FND-000005")!;
    expect(newPending.status?.S).toBe("pending");
    expect(newPending.last_run_id?.S).toBe("run-2");
  });

  it("does not query finding rows when a mirror report has no finding records", async () => {
    const fake = makeCountingDdb();
    const res = await persistMirrorSyncState(fake.ddb, "state-table", {
      runId: "run-empty",
      trigger: "cli",
      startedAt: "2026-12-19T22:00:00.000Z",
      finishedAt: "2026-12-19T22:00:01.000Z",
      summary: makeSummary([makeReport("libshrincs", [])]),
    });
    expect(res.findingItemsWritten).toBe(0);
    expect(fake.stats()).toMatchObject({ queryCount: 0, batchCount: 0, putCount: 2 });
  });

  it("isSameFindingState ignores run bookkeeping only and detects any semantic add/remove/change", () => {
    const base: Record<string, DdbAttributeValue> = {
      pk: { S: "MIRROR#libshrincs" },
      sk: { S: "FINDING#FND-000001" },
      status: { S: "synced" },
      github_number: { N: "42" },
      misalignment: { BOOL: false },
      updated_at: { S: "2026-12-19T21:00:00.000Z" },
      last_run_id: { S: "run-1" },
    };
    const desired = { ...base, updated_at: { S: "2026-12-19T21:15:00.000Z" }, last_run_id: { S: "run-2" } };
    expect(isSameFindingState(base, desired)).toBe(true);
    expect(isSameFindingState(undefined, desired)).toBe(false);
    expect(isSameFindingState(base, { ...desired, status: { S: "pending" } })).toBe(false);
    expect(isSameFindingState(base, { ...desired, github_number: { N: "43" } })).toBe(false);
    expect(isSameFindingState(base, { ...desired, severity: { S: "high" } })).toBe(false);
    expect(isSameFindingState(base, { ...desired, error: { S: "boom" } })).toBe(false);
    expect(isSameFindingState({ ...base, error: { S: "boom" } }, desired)).toBe(false);
  });
});
