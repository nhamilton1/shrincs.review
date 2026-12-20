import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";
import type { DdbAttributeValue } from "../../mirror-worker/src/state.ts";
import { persistMirrorSyncState } from "../../mirror-worker/src/state.ts";
import type { FindingSyncRecord, MirrorRunReport, MirrorSyncSummary } from "../../mirror-worker/src/sync.ts";
import {
  DDB_BATCH_WRITE_MAX,
  dynamoBackoffDelayMs,
  isDynamoThrottleError,
  makeAwsDdbStateClient,
  type AwsDdbStateClientOptions,
} from "../mirror-sync/ddb.ts";
import { describeCommand } from "../lib/aws/sdk.ts";

function svcError(name: string, status = 400): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
}

function makeFakeClient(handler: (command: { name: string; input: Record<string, any> }, index: number) => unknown) {
  const sent: Array<{ name: string; input: Record<string, any> }> = [];
  const client = {
    async send(command: unknown) {
      const described = describeCommand(command);
      sent.push(described);
      return handler(described, sent.length - 1);
    },
  };
  return { client: client as unknown as DynamoDBClient, sent };
}

function makeOptions(sleeps: number[], overrides: Partial<AwsDdbStateClientOptions> = {}): AwsDdbStateClientOptions {
  return {
    batchDelayMs: 50,
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    maxAttempts: 4,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...overrides,
  };
}

function item(index: number): Record<string, DdbAttributeValue> {
  return { pk: { S: "MIRROR#libshrincs" }, sk: { S: `FINDING#FND-${String(index).padStart(6, "0")}` } };
}

describe("mirror-sync AWS DynamoDB state client", () => {
  it("classifies DynamoDB throttle errors and ignores non-throttle failures", () => {
    expect(isDynamoThrottleError(svcError("ProvisionedThroughputExceededException"))).toBe(true);
    expect(isDynamoThrottleError(svcError("ThrottlingException"))).toBe(true);
    expect(isDynamoThrottleError(svcError("RequestLimitExceeded"))).toBe(true);
    expect(isDynamoThrottleError(svcError("Throttling", 429))).toBe(true);
    expect(isDynamoThrottleError(svcError("ValidationException"))).toBe(false);
    expect(isDynamoThrottleError(svcError("ConditionalCheckFailedException"))).toBe(false);
    expect(isDynamoThrottleError(new Error("plain"))).toBe(false);
    expect(isDynamoThrottleError(null)).toBe(false);
  });

  it("computes bounded equal-jitter exponential backoff", () => {
    expect(dynamoBackoffDelayMs(0, { baseDelayMs: 100, maxDelayMs: 500, random: () => 0 })).toBe(50);
    expect(dynamoBackoffDelayMs(0, { baseDelayMs: 100, maxDelayMs: 500, random: () => 1 })).toBe(100);
    expect(dynamoBackoffDelayMs(1, { baseDelayMs: 100, maxDelayMs: 500, random: () => 1 })).toBe(200);
    expect(dynamoBackoffDelayMs(5, { baseDelayMs: 100, maxDelayMs: 500, random: () => 1 })).toBe(500);
    expect(dynamoBackoffDelayMs(5, { baseDelayMs: 100, maxDelayMs: 500, random: () => 0 })).toBe(250);
  });

  it("writes batches sequentially in 25-item chunks with gentle pacing between chunks", async () => {
    const sleeps: number[] = [];
    const { client, sent } = makeFakeClient(() => ({ UnprocessedItems: {} }));
    const ddb = makeAwsDdbStateClient(client, makeOptions(sleeps));
    const items = Array.from({ length: 60 }, (_, i) => item(i + 1));

    await ddb.batchWriteItems("state-table", items);

    expect(sent.map((c) => c.name)).toEqual([
      "BatchWriteItemCommand",
      "BatchWriteItemCommand",
      "BatchWriteItemCommand",
    ]);
    expect(sent.map((c) => c.input.RequestItems["state-table"].length)).toEqual([
      DDB_BATCH_WRITE_MAX,
      DDB_BATCH_WRITE_MAX,
      10,
    ]);
    expect(sleeps).toEqual([50, 50]);
  });

  it("retries ProvisionedThroughputExceededException with bounded jittered backoff", async () => {
    const sleeps: number[] = [];
    const throttle = svcError("ProvisionedThroughputExceededException");
    const { client, sent } = makeFakeClient((_command, index) => {
      if (index === 0) throw throttle;
      return { UnprocessedItems: {} };
    });
    const ddb = makeAwsDdbStateClient(client, makeOptions(sleeps));

    await ddb.batchWriteItems("state-table", [item(1)]);
    expect(sent).toHaveLength(2);
    expect(sleeps).toEqual([75]);
  });

  it("bounds throttle retries and preserves the original error when retries are exhausted", async () => {
    const sleeps: number[] = [];
    const throttle = svcError("ThrottlingException");
    const { client, sent } = makeFakeClient(() => {
      throw throttle;
    });
    const ddb = makeAwsDdbStateClient(client, makeOptions(sleeps, { maxAttempts: 3, maxDelayMs: 10_000 }));

    await expect(ddb.putItem("state-table", item(1))).rejects.toBe(throttle);
    expect(sent).toHaveLength(3);
    expect(sleeps).toEqual([75, 150]);
  });

  it("does not retry non-throttle errors", async () => {
    const sleeps: number[] = [];
    const validation = svcError("ValidationException");
    const { client, sent } = makeFakeClient(() => {
      throw validation;
    });
    const ddb = makeAwsDdbStateClient(client, makeOptions(sleeps));

    await expect(ddb.putItem("state-table", item(1))).rejects.toBe(validation);
    expect(sent).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("retries only UnprocessedItems and throws if items remain unprocessed after bounded attempts", async () => {
    const sleeps: number[] = [];
    const items = [item(1), item(2), item(3)];
    let firstRequest = true;
    const { client, sent } = makeFakeClient((command) => {
      if (command.name !== "BatchWriteItemCommand") throw new Error("unexpected command");
      if (!firstRequest) return { UnprocessedItems: {} };
      firstRequest = false;
      return {
        UnprocessedItems: {
          "state-table": [
            { PutRequest: { Item: command.input.RequestItems["state-table"][1].PutRequest.Item } },
            { PutRequest: { Item: command.input.RequestItems["state-table"][2].PutRequest.Item } },
          ],
        },
      };
    });
    const ddb = makeAwsDdbStateClient(client, makeOptions(sleeps));

    await ddb.batchWriteItems("state-table", items);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.input.RequestItems["state-table"].map((r: any) => r.PutRequest.Item.sk.S)).toEqual([
      "FINDING#FND-000002",
      "FINDING#FND-000003",
    ]);
    expect(sleeps).toEqual([75]);

    const alwaysUnprocessed = makeFakeClient((command) => ({
      UnprocessedItems: { "state-table": command.input.RequestItems["state-table"] },
    }));
    const exhaustSleeps: number[] = [];
    const ddbExhaust = makeAwsDdbStateClient(
      alwaysUnprocessed.client,
      makeOptions(exhaustSleeps, { maxAttempts: 2 }),
    );
    await expect(ddbExhaust.batchWriteItems("state-table", items)).rejects.toThrow(
      /3 item\(s\) remained unprocessed after 2 attempts/,
    );
    expect(alwaysUnprocessed.sent).toHaveLength(2);
    expect(exhaustSleeps).toEqual([75]);
  });

  it("retries throttled query pages and honors consistentRead + pagination", async () => {
    const sleeps: number[] = [];
    const throttle = svcError("ProvisionedThroughputExceededException");
    const { client, sent } = makeFakeClient((command, index) => {
      if (command.name !== "QueryCommand") throw new Error("unexpected command");
      if (index === 0) throw throttle;
      if (index === 1) return { Items: [{ pk: { S: "P" }, sk: { S: "A" } }], LastEvaluatedKey: { pk: { S: "P" }, sk: { S: "A" } } };
      return { Items: [{ pk: { S: "P" }, sk: { S: "B" } }] };
    });
    const ddb = makeAwsDdbStateClient(client, makeOptions(sleeps));

    const rows = await ddb.queryByPk("state-table", "P", { consistentRead: true });
    expect(rows.map((r) => r.sk?.S)).toEqual(["A", "B"]);
    expect(sent).toHaveLength(3);
    expect(sent.every((c) => c.input.ConsistentRead === true)).toBe(true);
    expect(sent[2]!.input.ExclusiveStartKey).toEqual({ pk: { S: "P" }, sk: { S: "A" } });
    expect(sleeps).toEqual([75]);
  });

  it("emits zero BatchWriteItem commands on an unchanged reconcile tick through the real adapter", async () => {
    const store = new Map<string, Record<string, DdbAttributeValue>>();
    const { client, sent } = makeFakeClient((command) => {
      if (command.name === "PutItemCommand") {
        const it = command.input.Item as Record<string, DdbAttributeValue>;
        store.set(`${it.pk!.S}|${it.sk!.S}`, it);
        return {};
      }
      if (command.name === "BatchWriteItemCommand") {
        for (const req of command.input.RequestItems["state-table"]) {
          const it = req.PutRequest.Item as Record<string, DdbAttributeValue>;
          store.set(`${it.pk!.S}|${it.sk!.S}`, it);
        }
        return { UnprocessedItems: {} };
      }
      if (command.name === "QueryCommand") {
        const pk = command.input.ExpressionAttributeValues[":pk"].S;
        return { Items: [...store.values()].filter((it) => it.pk?.S === pk) };
      }
      throw new Error(`unexpected command ${command.name}`);
    });
    const ddb = makeAwsDdbStateClient(client, makeOptions([], { batchDelayMs: 0 }));

    const records: FindingSyncRecord[] = Array.from({ length: 40 }, (_, i) => ({
      findingId: `FND-${String(i + 1).padStart(6, "0")}`,
      mirrorKey: "libshrincs",
      mirrorRepo: "shrincsnet/review-libshrincs",
      pinKey: "libshrincs",
      status: i % 2 === 0 ? "synced" : "pending",
      severity: "medium",
      misalignment: false,
      ...(i % 2 === 0
        ? {
            kind: "issue" as const,
            githubNumber: 100 + i,
            githubUrl: `https://github.com/shrincsnet/review-libshrincs/issues/${100 + i}`,
          }
        : {}),
    }));
    const report: MirrorRunReport = {
      mirrorKey: "libshrincs",
      mirrorRepo: "shrincsnet/review-libshrincs",
      sourceRepo: "SHRINCS/libshrincs",
      pinKeys: ["libshrincs"],
      pinnedCommit: "b".repeat(40),
      baseBranchUpdated: false,
      totalAccepted: 20,
      syncedOpen: 20,
      publishedCount: 0,
      reconciledClosedCount: 0,
      reconciledReopenedCount: 0,
      reconciledUpdatedCount: 0,
      pendingCount: 20,
      pendingIds: records.filter((r) => r.status === "pending").map((r) => r.findingId),
      blockedByLintCount: 0,
      blockedByLint: [],
      findingRecords: records,
      rateLimited: false,
    };
    const summary: MirrorSyncSummary = {
      mirrorsProcessed: 1,
      baseBranchesUpdated: 0,
      published: [],
      reconciledClosed: [],
      reconciledReopened: [],
      reconciledUpdated: [],
      pending: [],
      skippedExisting: 0,
      blockedByLint: [],
      rateLimited: false,
      errors: [],
      mirrorReports: [report],
    };

    const first = await persistMirrorSyncState(ddb, "state-table", {
      runId: "run-1",
      trigger: "eventbridge.15m",
      startedAt: "2026-12-19T21:00:00.000Z",
      finishedAt: "2026-12-19T21:01:00.000Z",
      summary,
    });
    expect(first.findingItemsWritten).toBe(40);
    const firstBatchCommands = sent.filter((c) => c.name === "BatchWriteItemCommand").length;
    const firstPutCommands = sent.filter((c) => c.name === "PutItemCommand").length;
    expect(firstBatchCommands).toBe(2); // 25 + 15 items

    const second = await persistMirrorSyncState(ddb, "state-table", {
      runId: "run-2",
      trigger: "eventbridge.15m",
      startedAt: "2026-12-19T21:15:00.000Z",
      finishedAt: "2026-12-19T21:16:00.000Z",
      summary: { ...summary, mirrorReports: [{ ...report, findingRecords: records.map((r) => ({ ...r })) }] },
    });
    expect(second.findingItemsWritten).toBe(0);
    expect(sent.filter((c) => c.name === "BatchWriteItemCommand").length).toBe(firstBatchCommands);
    expect(sent.filter((c) => c.name === "PutItemCommand").length).toBe(firstPutCommands + 2); // summary + RUN
  });
});
