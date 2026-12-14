import { describe, expect, it } from "vitest";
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
});
