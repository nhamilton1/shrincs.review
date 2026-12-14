import { describe, expect, it, vi } from "vitest";
import { describeCommand } from "../lib/aws/sdk.ts";
import { SqsQueue } from "../lib/aws/sqs.ts";

describe.each([
  { method: "sendBatch", name: "SendMessageBatchCommand", field: "MessageBody" },
  { method: "deleteBatch", name: "DeleteMessageBatchCommand", field: "ReceiptHandle" },
] as const)("SqsQueue.$method", ({ method, name, field }) => {
  const items = Array.from({ length: 21 }, (_, i) => `item-${i}`);

  it("skips empty input and preserves global IDs and reported failure order", async () => {
    const seen: ReturnType<typeof describeCommand>[] = [];
    const queue = new SqsQueue({
      async send(command) {
        seen.push(describeCommand(command));
        if (seen.length === 1) return { Failed: [{ Id: "8" }, { Id: "2" }, { Id: "2" }] };
        if (seen.length === 2) return {};
        return { Failed: [{ Id: "20" }, {}] };
      },
    });
    expect(await queue[method]("q", [])).toEqual({ failed: [] });
    expect(seen).toHaveLength(0);
    expect(await queue[method]("q", items)).toEqual({ failed: [8, 2, 2, 20, NaN] });
    const entries = items.map((value, i) => ({ Id: String(i), [field]: value }));
    expect(seen).toEqual([entries.slice(0, 10), entries.slice(10, 20), entries.slice(20)].map(
      (Entries) => ({ name, input: { QueueUrl: "q", Entries } }),
    ));
  });

  it("waits for each response and stops on the original transport error", async () => {
    const error = new Error("transport");
    const send = vi.fn().mockResolvedValueOnce({ Failed: [{ Id: "0" }] }).mockRejectedValueOnce(error);
    const result = new SqsQueue({ send })[method]("q", items);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
