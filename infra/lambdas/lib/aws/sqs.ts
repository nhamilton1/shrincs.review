// SQS adapter for Queue.
import { DeleteMessageBatchCommand, DeleteMessageCommand, ReceiveMessageCommand, SendMessageBatchCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Queue, QueueMessage } from "../ports.ts";
import { httpStatus, type SdkClient } from "./sdk.ts";

const MAX_BATCH = 10;

/** Closed classification of SQS SDK error kinds. */
export type SqsErrorKind =
  | "queue_not_found"
  | "invalid_receipt_handle"
  | "message_not_inflight"
  | "throttled"
  | "invalid_request"
  | "access_denied"
  | "unknown";

/** Typed SQS operation error carrying operation context, classified kind, and original cause. */
export class SqsOperationError extends Schema.TaggedError<SqsOperationError>()(
  "Lambda.SqsOperationError",
  {
    operation: Schema.String,
    queueUrl: Schema.String,
    kind: Schema.Literals([
      "queue_not_found",
      "invalid_receipt_handle",
      "message_not_inflight",
      "throttled",
      "invalid_request",
      "access_denied",
      "unknown",
    ]),
    status: Schema.optionalKey(Schema.Number),
    cause: Schema.Defect(),
  },
) {}

/** Classifies an SQS SDK error by error name and HTTP status code. */
export function classifySqsError(error: unknown): SqsErrorKind {
  const status = httpStatus(error);
  const name =
    typeof error === "object" && error !== null && "name" in error && typeof error.name === "string"
      ? error.name
      : undefined;
  if (name === "QueueDoesNotExist" || name === "AWS.SimpleQueueService.NonExistentQueue") {
    return "queue_not_found";
  }
  if (name === "ReceiptHandleIsInvalid" || name === "InvalidIdFormat") {
    return "invalid_receipt_handle";
  }
  if (name === "MessageNotInflight") {
    return "message_not_inflight";
  }
  if (name === "OverLimit" || name === "RequestThrottled" || name === "ThrottlingException" || status === 429) {
    return "throttled";
  }
  if (
    name === "BatchRequestTooLong"
    || name === "TooManyEntriesInBatchRequest"
    || name === "EmptyBatchRequest"
    || name === "BatchEntryIdsNotDistinct"
    || name === "InvalidBatchEntryId"
    || name === "InvalidMessageContents"
    || name === "InvalidAttributeName"
  ) {
    return "invalid_request";
  }
  if (name === "AccessDenied" || name === "AccessDeniedException" || status === 403) {
    return "access_denied";
  }
  return "unknown";
}

function toSqsOperationError(
  operation: string,
  queueUrl: string,
  cause: unknown,
  kind: SqsErrorKind = classifySqsError(cause),
): SqsOperationError {
  const status = httpStatus(cause);
  return new SqsOperationError({
    operation,
    queueUrl,
    kind,
    ...(status !== undefined ? { status } : {}),
    cause,
  });
}

function sendSqsCommand<A>(
  operation: string,
  queueUrl: string,
  run: () => Promise<A>,
): Effect.Effect<A, SqsOperationError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => toSqsOperationError(operation, queueUrl, cause),
  });
}

// Promise callers inspect the exact original SDK or transport errors.
function runSqsPromise<A>(effect: Effect.Effect<A, SqsOperationError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) => error.cause)));
}

/** Effect-first SQS queue operations with typed SqsOperationError failures. */
export interface SqsQueueEffect {
  sendEffect(url: string, body: string, opts?: { delaySeconds?: number; groupId?: string; dedupId?: string }): Effect.Effect<string, SqsOperationError>;
  sendBatchEffect(url: string, bodies: string[]): Effect.Effect<{ failed: number[] }, SqsOperationError>;
  receiveEffect(url: string, opts?: { max?: number; waitSeconds?: number; visibilitySeconds?: number }): Effect.Effect<QueueMessage[], SqsOperationError>;
  deleteEffect(url: string, receiptHandle: string): Effect.Effect<void, SqsOperationError>;
  deleteBatchEffect(url: string, receiptHandles: string[]): Effect.Effect<{ failed: number[] }, SqsOperationError>;
}

/** Builds Effect-first SQS queue operations backed by the given SDK client. */
export function makeSqsQueueEffect(client: SdkClient = new SQSClient({})): SqsQueueEffect {
  const runSqsBatchesEffect = (operationName: string, url: string, items: string[], mode: "send" | "delete") =>
    Effect.gen(function* () {
      const failed: number[] = [];
      for (let i = 0; i < items.length; i += MAX_BATCH) {
        const chunk = items.slice(i, i + MAX_BATCH);
        const command = mode === "send"
          ? new SendMessageBatchCommand({ QueueUrl: url, Entries: chunk.map((MessageBody, j) => ({ Id: String(i + j), MessageBody })) })
          : new DeleteMessageBatchCommand({ QueueUrl: url, Entries: chunk.map((ReceiptHandle, j) => ({ Id: String(i + j), ReceiptHandle })) });
        const r = yield* sendSqsCommand(operationName, url, () => client.send(command));
        for (const f of (r.Failed ?? []) as { Id?: string }[]) failed.push(Number(f.Id));
      }
      return { failed };
    });

  const sendEffect = Effect.fn("SqsQueue.send")(function* (
    url: string,
    body: string,
    opts: { delaySeconds?: number; groupId?: string; dedupId?: string } = {},
  ) {
    const r = yield* sendSqsCommand(
      "SqsQueue.send",
      url,
      () => client.send(new SendMessageCommand({
        QueueUrl: url,
        MessageBody: body,
        DelaySeconds: opts.delaySeconds,
        MessageGroupId: opts.groupId,
        MessageDeduplicationId: opts.dedupId,
      })),
    );
    return String(r.MessageId ?? "");
  });

  const sendBatchEffect = Effect.fn("SqsQueue.sendBatch")(function* (url: string, bodies: string[]) {
    return yield* runSqsBatchesEffect("SqsQueue.sendBatch", url, bodies, "send");
  });

  const receiveEffect = Effect.fn("SqsQueue.receive")(function* (
    url: string,
    opts: { max?: number; waitSeconds?: number; visibilitySeconds?: number } = {},
  ) {
    const r = yield* sendSqsCommand(
      "SqsQueue.receive",
      url,
      () => client.send(new ReceiveMessageCommand({
        QueueUrl: url,
        MaxNumberOfMessages: Math.min(MAX_BATCH, Math.max(1, opts.max ?? 1)),
        WaitTimeSeconds: opts.waitSeconds ?? 0,
        VisibilityTimeout: opts.visibilitySeconds,
        MessageSystemAttributeNames: ["ApproximateReceiveCount", "SentTimestamp"],
      })),
    );
    return ((r.Messages ?? []) as { MessageId?: string; ReceiptHandle?: string; Body?: string; Attributes?: Record<string, string> }[]).map((m) => ({
      id: m.MessageId ?? "",
      receiptHandle: m.ReceiptHandle ?? "",
      body: m.Body ?? "",
      attributes: m.Attributes,
    }));
  });

  const deleteEffect = Effect.fn("SqsQueue.delete")(function* (url: string, receiptHandle: string) {
    yield* sendSqsCommand(
      "SqsQueue.delete",
      url,
      () => client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: receiptHandle })),
    );
  });

  const deleteBatchEffect = Effect.fn("SqsQueue.deleteBatch")(function* (url: string, receiptHandles: string[]) {
    return yield* runSqsBatchesEffect("SqsQueue.deleteBatch", url, receiptHandles, "delete");
  });

  return {
    sendEffect,
    sendBatchEffect,
    receiveEffect,
    deleteEffect,
    deleteBatchEffect,
  };
}

/** SQS adapter implementing the Queue port with Effect-first internals and Promise compatibility. */
export class SqsQueue implements Queue, SqsQueueEffect {
  private readonly ops: SqsQueueEffect;

  readonly sendEffect: SqsQueueEffect["sendEffect"];
  readonly sendBatchEffect: SqsQueueEffect["sendBatchEffect"];
  readonly receiveEffect: SqsQueueEffect["receiveEffect"];
  readonly deleteEffect: SqsQueueEffect["deleteEffect"];
  readonly deleteBatchEffect: SqsQueueEffect["deleteBatchEffect"];

  constructor(client: SdkClient = new SQSClient({})) {
    this.ops = makeSqsQueueEffect(client);
    this.sendEffect = this.ops.sendEffect;
    this.sendBatchEffect = this.ops.sendBatchEffect;
    this.receiveEffect = this.ops.receiveEffect;
    this.deleteEffect = this.ops.deleteEffect;
    this.deleteBatchEffect = this.ops.deleteBatchEffect;
  }

  send(url: string, body: string, opts: { delaySeconds?: number; groupId?: string; dedupId?: string } = {}): Promise<string> {
    return runSqsPromise(this.sendEffect(url, body, opts));
  }

  sendBatch(url: string, bodies: string[]): Promise<{ failed: number[] }> {
    return runSqsPromise(this.sendBatchEffect(url, bodies));
  }

  receive(url: string, opts: { max?: number; waitSeconds?: number; visibilitySeconds?: number } = {}): Promise<QueueMessage[]> {
    return runSqsPromise(this.receiveEffect(url, opts));
  }

  delete(url: string, receiptHandle: string): Promise<void> {
    return runSqsPromise(this.deleteEffect(url, receiptHandle));
  }

  deleteBatch(url: string, receiptHandles: string[]): Promise<{ failed: number[] }> {
    return runSqsPromise(this.deleteBatchEffect(url, receiptHandles));
  }
}
