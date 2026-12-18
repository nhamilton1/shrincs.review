import { describe, expect, it } from "vitest";
import { DynamoJobsTable } from "../dispatcher/jobs-table.ts";
import { DynamoTable } from "../lib/aws/dynamodb.ts";
import { describeCommand } from "../lib/aws/sdk.ts";

const key = { id: { S: "a" } };
const invalid = { id: { unsupported: true } };

function scanPages(...pages: unknown[]) {
  const calls: ReturnType<typeof describeCommand>[] = [];
  const table = new DynamoTable({
    async send(command: unknown) {
      calls.push(describeCommand(command));
      if (!pages.length) throw new Error("unexpected scan");
      const page = pages.shift();
      if (page instanceof Error) throw page;
      return page;
    },
  });
  return { table, calls };
}

describe("DynamoTable.scan pagination", () => {
  it("continues through empty pages and stops decoding and fetching at the limit", async () => {
    const { table, calls } = scanPages(
      { Items: [], LastEvaluatedKey: key },
      { Items: [key, invalid], LastEvaluatedKey: { id: { S: "b" } } },
    );
    expect(await table.scan("jobs", { limit: 1 })).toEqual([{ id: "a" }]);
    expect(calls).toStrictEqual([
      { name: "ScanCommand", input: { TableName: "jobs", ExclusiveStartKey: undefined } },
      { name: "ScanCommand", input: { TableName: "jobs", ExclusiveStartKey: key } },
    ]);
  });

  it("still requests the first page at zero limit", async () => {
    const { table, calls } = scanPages({ Items: [invalid], LastEvaluatedKey: key });
    expect(await table.scan("jobs", { limit: 0 })).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("rejects with the original SDK error instead of returning partial rows", async () => {
    const error = new Error("scan failed");
    const { table, calls } = scanPages({ Items: [key], LastEvaluatedKey: key }, error);
    await expect(table.scan("jobs")).rejects.toBe(error);
    expect(calls).toHaveLength(2);
  });

  it("fails on a malformed selected row before fetching the next page", async () => {
    const { table, calls } = scanPages({ Items: [invalid], LastEvaluatedKey: key });
    await expect(table.scan("jobs")).rejects.toThrow("dynamodb: unsupported attribute type");
    expect(calls).toHaveLength(1);
  });

  it("reports truncation at the default 10,000-item limit and reads every row with an unbounded limit", async () => {
    const firstPage = Array.from({ length: 10_000 }, (_, i) => ({ id: { S: `job-${i}` } }));
    const liveJob = { id: { S: "live-running" }, state: { S: "RUNNING" } };

    const capped = scanPages({ Items: firstPage, LastEvaluatedKey: key }, { Items: [liveJob] });
    const cappedResult = await capped.table.scanWithStatus("jobs");
    expect(cappedResult.items).toHaveLength(10_000);
    expect(cappedResult.truncated).toBe(true);
    expect(capped.calls).toHaveLength(1);

    const full = scanPages({ Items: firstPage, LastEvaluatedKey: key }, { Items: [liveJob] });
    const fullResult = await full.table.scanWithStatus("jobs", { limit: Number.POSITIVE_INFINITY });
    expect(fullResult.items).toHaveLength(10_001);
    expect(fullResult.items[10_000]).toEqual({ id: "live-running", state: "RUNNING" });
    expect(fullResult.truncated).toBe(false);
    expect(full.calls).toHaveLength(2);
  });

  it("reports truncation when items exceed the limit or a continuation key remains, and not on an exact final page", async () => {
    const extra = scanPages({ Items: [key, invalid] });
    expect(await extra.table.scanWithStatus("jobs", { limit: 1 })).toEqual({ items: [{ id: "a" }], truncated: true });

    const continued = scanPages({ Items: [key], LastEvaluatedKey: { id: { S: "b" } } });
    expect(await continued.table.scanWithStatus("jobs", { limit: 1 })).toEqual({ items: [{ id: "a" }], truncated: true });

    const exact = scanPages({ Items: [key] });
    expect(await exact.table.scanWithStatus("jobs", { limit: 1 })).toEqual({ items: [{ id: "a" }], truncated: false });
  });
});

describe("DynamoJobsTable.scanJobsWithStatus", () => {
  function jobsTable(result: { items: Record<string, unknown>[]; truncated: boolean }, limits: (number | undefined)[] = []) {
    const table = {
      async get() { return undefined; },
      async put() { return true; },
      async update() { return undefined; },
      async scan() { return result.items; },
      async scanWithStatus(_table: string, opts?: { limit?: number }) {
        limits.push(opts?.limit);
        return result;
      },
    };
    return new DynamoJobsTable(table, "jobs", () => new Date("2026-12-10T12:00:00Z"));
  }

  it("scans past the default 10,000-item window and surfaces truncation instead of returning a partial list", async () => {
    const job = { kind: "job", job_id: "live-running", state: "RUNNING", expires_at: 0 };
    const limits: (number | undefined)[] = [];
    const truncated = jobsTable({ items: [job], truncated: true }, limits);
    expect(await truncated.scanJobsWithStatus()).toEqual({ jobs: [job], truncated: true });
    expect(limits[0]).toBeGreaterThan(10_000);
    await expect(truncated.scanJobs()).rejects.toThrow("jobs scan truncated");

    const complete = jobsTable({ items: [job], truncated: false });
    expect(await complete.scanJobs()).toEqual([job]);
  });
});
