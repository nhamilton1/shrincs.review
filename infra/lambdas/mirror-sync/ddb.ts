import {
  BatchWriteItemCommand,
  DynamoDBClient,
  PutItemCommand,
  QueryCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import type { DdbAttributeValue, DdbStateClient } from "../../mirror-worker/src/state.ts";

/** DynamoDB's hard limit per BatchWriteItem request. */
export const DDB_BATCH_WRITE_MAX = 25;
/** Gentle spacing between 25-item batches so large first-time backfills do not burst one hot partition. */
export const DDB_DEFAULT_BATCH_DELAY_MS = 50;
export const DDB_DEFAULT_BASE_DELAY_MS = 50;
export const DDB_DEFAULT_MAX_DELAY_MS = 2_000;
export const DDB_DEFAULT_MAX_ATTEMPTS = 8;

export interface AwsDdbStateClientOptions {
  /** Delay between consecutive 25-item batch requests (sequential, never concurrent). */
  batchDelayMs?: number;
  /** Base delay for bounded equal-jitter exponential backoff on throttle responses. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** True for DynamoDB throttling errors that are safe to retry with backoff. */
export function isDynamoThrottleError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const err = error as { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof err.name === "string" ? err.name : typeof err.code === "string" ? err.code : "";
  if (
    name === "ProvisionedThroughputExceededException" ||
    name === "ThrottlingException" ||
    name === "RequestLimitExceeded" ||
    name === "Throttling"
  ) {
    return true;
  }
  return err.$metadata?.httpStatusCode === 429;
}

/** Bounded equal-jitter exponential backoff: cap halves the jitter range so retries stay deterministic-bounded. */
export function dynamoBackoffDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number; random?: () => number } = {},
): number {
  const baseDelayMs = options.baseDelayMs ?? DDB_DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DDB_DEFAULT_MAX_DELAY_MS;
  const random = options.random ?? Math.random;
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  return Math.round(cap * (0.5 + 0.5 * random()));
}

export function makeDefaultAwsDdbStateClient(region?: string): DdbStateClient {
  return makeAwsDdbStateClient(new DynamoDBClient(region ? { region } : {}));
}

export function makeAwsDdbStateClient(
  client: DynamoDBClient = new DynamoDBClient({}),
  options: AwsDdbStateClientOptions = {},
): DdbStateClient {
  const batchDelayMs = options.batchDelayMs ?? DDB_DEFAULT_BATCH_DELAY_MS;
  const baseDelayMs = options.baseDelayMs ?? DDB_DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DDB_DEFAULT_MAX_DELAY_MS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DDB_DEFAULT_MAX_ATTEMPTS);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const backoff = (attempt: number): number => dynamoBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, random });

  async function sendWithThrottleRetry<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        if (!isDynamoThrottleError(error) || attempt >= maxAttempts - 1) throw error;
        await sleep(backoff(attempt));
      }
    }
  }

  return {
    async putItem(tableName, item) {
      await sendWithThrottleRetry(() =>
        client.send(
          new PutItemCommand({
            TableName: tableName,
            Item: item as Record<string, AttributeValue>,
          }),
        ),
      );
    },

    async batchWriteItems(tableName, items) {
      for (let i = 0; i < items.length; i += DDB_BATCH_WRITE_MAX) {
        let pending = items.slice(i, i + DDB_BATCH_WRITE_MAX).map((item) => ({
          PutRequest: { Item: item as Record<string, AttributeValue> },
        }));
        let retry = 0;

        while (pending.length > 0) {
          let res;
          try {
            res = await client.send(
              new BatchWriteItemCommand({
                RequestItems: { [tableName]: pending },
              }),
            );
          } catch (error) {
            if (!isDynamoThrottleError(error) || retry >= maxAttempts - 1) throw error;
            await sleep(backoff(retry));
            retry++;
            continue;
          }

          const unprocessed = res.UnprocessedItems?.[tableName] ?? [];
          pending = unprocessed
            .filter((r) => Boolean(r.PutRequest?.Item))
            .map((r) => ({ PutRequest: { Item: r.PutRequest!.Item! } }));
          if (pending.length === 0) break;

          if (retry >= maxAttempts - 1) {
            throw new Error(
              `dynamodb batchWriteItems: ${pending.length} item(s) remained unprocessed after ${maxAttempts} attempts`,
            );
          }
          await sleep(backoff(retry));
          retry++;
        }

        if (i + DDB_BATCH_WRITE_MAX < items.length && batchDelayMs > 0) {
          await sleep(batchDelayMs);
        }
      }
    },

    async queryByPk(tableName, pk, opts) {
      const out: Array<Record<string, DdbAttributeValue>> = [];
      let exclusiveStartKey: Record<string, AttributeValue> | undefined;
      for (;;) {
        const res = await sendWithThrottleRetry(() =>
          client.send(
            new QueryCommand({
              TableName: tableName,
              KeyConditionExpression: "pk = :pk",
              ExpressionAttributeValues: { ":pk": { S: pk } },
              ScanIndexForward: opts?.scanForward ?? true,
              ...(opts?.consistentRead ? { ConsistentRead: true } : {}),
              ...(opts?.limit ? { Limit: Math.max(1, opts.limit - out.length) } : {}),
              ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
            }),
          ),
        );
        for (const item of res.Items ?? []) {
          out.push(item as Record<string, DdbAttributeValue>);
        }
        if (opts?.limit && out.length >= opts.limit) break;
        if (!res.LastEvaluatedKey) break;
        exclusiveStartKey = res.LastEvaluatedKey;
      }
      return out;
    },
  };
}
