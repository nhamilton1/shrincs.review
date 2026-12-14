// SQS adapter for Queue.
import { DeleteMessageBatchCommand, DeleteMessageCommand, ReceiveMessageCommand, SendMessageBatchCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import * as Effect from "effect/Effect";
import type { Queue, QueueMessage } from "../ports.ts";
import type { SdkClient } from "./sdk.ts";

const MAX_BATCH = 10;

function runSqsBatches(client: SdkClient, url: string, items: string[], operation: "send" | "delete") {
  return Effect.runPromise(Effect.gen(function* () {
    const failed: number[] = [];
    for (let i = 0; i < items.length; i += MAX_BATCH) {
      const chunk = items.slice(i, i + MAX_BATCH);
      const command = operation === "send"
        ? new SendMessageBatchCommand({ QueueUrl: url, Entries: chunk.map((MessageBody, j) => ({ Id: String(i + j), MessageBody })) })
        : new DeleteMessageBatchCommand({ QueueUrl: url, Entries: chunk.map((ReceiptHandle, j) => ({ Id: String(i + j), ReceiptHandle })) });
      const r = yield* Effect.tryPromise({ try: () => client.send(command), catch: (error) => error });
      for (const f of (r.Failed ?? []) as { Id?: string }[]) failed.push(Number(f.Id));
    }
    return { failed };
  }));
}

export class SqsQueue implements Queue {
  constructor(private readonly client: SdkClient = new SQSClient({})) {}

  async send(url: string, body: string, opts: { delaySeconds?: number; groupId?: string; dedupId?: string } = {}): Promise<string> {
    const r = await this.client.send(new SendMessageCommand({
      QueueUrl: url, MessageBody: body, DelaySeconds: opts.delaySeconds, MessageGroupId: opts.groupId, MessageDeduplicationId: opts.dedupId,
    }));
    return String(r.MessageId ?? "");
  }

  sendBatch(url: string, bodies: string[]): Promise<{ failed: number[] }> {
    return runSqsBatches(this.client, url, bodies, "send");
  }

  async receive(url: string, opts: { max?: number; waitSeconds?: number; visibilitySeconds?: number } = {}): Promise<QueueMessage[]> {
    const r = await this.client.send(new ReceiveMessageCommand({
      QueueUrl: url, MaxNumberOfMessages: Math.min(MAX_BATCH, Math.max(1, opts.max ?? 1)), WaitTimeSeconds: opts.waitSeconds ?? 0,
      VisibilityTimeout: opts.visibilitySeconds, MessageSystemAttributeNames: ["ApproximateReceiveCount", "SentTimestamp"],
    }));
    return ((r.Messages ?? []) as { MessageId?: string; ReceiptHandle?: string; Body?: string; Attributes?: Record<string, string> }[]).map((m) => ({
      id: m.MessageId ?? "", receiptHandle: m.ReceiptHandle ?? "", body: m.Body ?? "", attributes: m.Attributes,
    }));
  }

  async delete(url: string, receiptHandle: string): Promise<void> {
    await this.client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: receiptHandle }));
  }

  deleteBatch(url: string, receiptHandles: string[]): Promise<{ failed: number[] }> {
    return runSqsBatches(this.client, url, receiptHandles, "delete");
  }
}
