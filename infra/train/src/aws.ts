// The AWS calls the train host makes (ADR 5098), signed with the API host's SigV4 code (no AWS SDK on hosts,
// ADR 5012): Lambda Invoke (broker-train, through the proxy), SQS receive/delete (proxy) and DynamoDB (gateway
// endpoint, NO_PROXY). Credentials come from the instance role (IMDSv2) and are refreshed before they expire.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { getCredentials, proxyFor, type Fetch } from "../../host/src/aws.ts";
import { sign, type Credentials } from "../../host/src/sigv4.ts";

export type TrainFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal },
) => Promise<{ status: number; text: () => Promise<string> }>;

/** Bun's fetch with the proxy rules of the host and a per-request timeout (the API host's realFetch fixes 20 s). */
export function trainFetch(env: Record<string, string | undefined>, timeoutMs: (url: string) => number): TrainFetch {
  return async (url, init) => {
    const proxy = proxyFor(url, env);
    const timeout = AbortSignal.timeout(timeoutMs(url));
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body as never,
      signal,
      ...(proxy ? { proxy } : {}),
    } as RequestInit);
    return { status: res.status, text: () => res.text() };
  };
}

/** Lambda invokes wait for hygiene (up to its 300 s timeout); SQS long polls 20 s; everything else 30 s. */
export const timeoutFor = (url: string): number =>
  (/\/functions\/[^/]+\/invocations$/.test(url) ? 330_000 : /^https:\/\/sqs\./.test(url) ? 40_000 : 30_000);

export class AwsTransportError extends Schema.TaggedError<AwsTransportError>()(
  "TrainAws.TransportError",
  {
    service: Schema.String,
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class AwsRequestError extends Schema.TaggedError<AwsRequestError>()(
  "TrainAws.RequestError",
  {
    service: Schema.String,
    target: Schema.String,
    status: Schema.Number,
    body: Schema.String,
  },
) {}

export class AwsConditionalCheckFailed extends Schema.TaggedError<AwsConditionalCheckFailed>()(
  "TrainAws.ConditionalCheckFailed",
  {
    target: Schema.String,
    body: Schema.String,
  },
) {}

export class AwsFunctionError extends Schema.TaggedError<AwsFunctionError>()(
  "TrainAws.FunctionError",
  {
    functionName: Schema.String,
    errorType: Schema.String,
  },
) {}

export class AwsInvalidInputError extends Schema.TaggedError<AwsInvalidInputError>()(
  "TrainAws.InvalidInputError",
  {
    message: Schema.String,
  },
) {}

export class AwsDecodeError extends Schema.TaggedError<AwsDecodeError>()(
  "TrainAws.DecodeError",
  {
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type AwsError =
  | AwsTransportError
  | AwsRequestError
  | AwsConditionalCheckFailed
  | AwsFunctionError
  | AwsInvalidInputError
  | AwsDecodeError;

export const SqsMessage = Schema.Struct({
  MessageId: Schema.String,
  ReceiptHandle: Schema.String,
  Body: Schema.String,
  Attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export interface SqsMessage extends Schema.Schema.Type<typeof SqsMessage> {}

export const SqsReceiveResponse = Schema.Struct({
  Messages: Schema.optionalKey(Schema.Array(SqsMessage)),
});
export interface SqsReceiveResponse extends Schema.Schema.Type<typeof SqsReceiveResponse> {}

export type DdbOp = "GetItem" | "PutItem" | "UpdateItem" | "DeleteItem" | "Query" | "BatchWriteItem";

export interface Interface {
  readonly region: string;
  readonly request: (
    service: string,
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string,
  ) => Effect.Effect<{ readonly status: number; readonly text: string }, AwsTransportError>;
  readonly json: <T>(
    service: string,
    host: string,
    target: string,
    version: "1.0" | "1.1",
    payload: unknown,
  ) => Effect.Effect<T, AwsTransportError | AwsRequestError | AwsConditionalCheckFailed | AwsDecodeError>;
  readonly invoke: <T>(
    functionName: string,
    payload: unknown,
  ) => Effect.Effect<T, AwsTransportError | AwsRequestError | AwsFunctionError | AwsInvalidInputError | AwsDecodeError>;
  readonly sqsReceive: (
    queueUrl: string,
    waitSeconds?: number,
    max?: number,
  ) => Effect.Effect<SqsReceiveResponse, AwsTransportError | AwsRequestError | AwsConditionalCheckFailed | AwsDecodeError>;
  readonly sqsDelete: (
    queueUrl: string,
    receipts: readonly string[],
  ) => Effect.Effect<void, AwsTransportError | AwsRequestError | AwsConditionalCheckFailed | AwsDecodeError>;
  readonly ddb: <T>(
    op: DdbOp,
    payload: unknown,
  ) => Effect.Effect<T, AwsTransportError | AwsRequestError | AwsConditionalCheckFailed | AwsDecodeError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/train/Aws",
) {}

export interface AwsOptions {
  readonly region: string;
  readonly env: Record<string, string | undefined>;
  readonly fetch?: TrainFetch | Fetch;
}

const decodeSqsReceive = Schema.decodeUnknownEffect(SqsReceiveResponse);

export const layer = (options: AwsOptions) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fetchImpl: TrainFetch = options.fetch ?? trainFetch(options.env, timeoutFor);
      const credsRef = yield* Ref.make<Option.Option<Credentials & { expiration?: string }>>(Option.none());
      const credsLock = Semaphore.makeUnsafe(1);

      const isFresh = (c: Credentials & { expiration?: string }, nowMs: number) =>
        !c.expiration || Date.parse(c.expiration) - 5 * 60_000 > nowMs;

      const credentials = Effect.fn("TrainAws.credentials")(function* (service: string, url: string) {
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(credsRef);
        if (Option.isSome(cached) && isFresh(cached.value, nowMs)) return cached.value;

        return yield* credsLock.withPermits(1)(
          Effect.gen(function* () {
            const innerNow = yield* Clock.currentTimeMillis;
            const again = yield* Ref.get(credsRef);
            if (Option.isSome(again) && isFresh(again.value, innerNow)) return again.value;
            const fresh = yield* Effect.tryPromise({
              try: (signal) =>
                getCredentials(
                  (u, init) => fetchImpl(u, { ...init, signal }),
                  options.env,
                ),
              catch: (cause) => new AwsTransportError({ service, url, cause }),
            });
            yield* Ref.set(credsRef, Option.some(fresh));
            return fresh;
          }),
        );
      });

      const request = Effect.fn("TrainAws.request")(function* (
        service: string,
        url: string,
        method: string,
        headers: Record<string, string>,
        body: string,
      ) {
        const creds = yield* credentials(service, url);
        const nowMs = yield* Clock.currentTimeMillis;
        const signed = sign({
          method,
          url,
          headers,
          body,
          region: options.region,
          service,
          credentials: creds,
          date: new Date(nowMs),
        });
        const res = yield* Effect.tryPromise({
          try: (signal) => fetchImpl(url, { method, headers: signed, body, signal }),
          catch: (cause) => new AwsTransportError({ service, url, cause }),
        });
        const text = yield* Effect.tryPromise({
          try: () => res.text(),
          catch: (cause) => new AwsTransportError({ service, url, cause }),
        });
        return { status: res.status, text };
      });

      const json = Effect.fn("TrainAws.json")(function* <T>(
        service: string,
        host: string,
        target: string,
        version: "1.0" | "1.1",
        payload: unknown,
      ) {
        const url = `https://${host}/`;
        const r = yield* request(
          service,
          url,
          "POST",
          { "content-type": `application/x-amz-json-${version}`, "x-amz-target": target },
          JSON.stringify(payload),
        );
        if (r.status !== 200) {
          const body = r.text.slice(0, 300);
          if (/ConditionalCheckFailedException/.test(r.text)) {
            return yield* new AwsConditionalCheckFailed({ target, body });
          }
          return yield* new AwsRequestError({ service, target, status: r.status, body });
        }
        if (!r.text) return {} as T;
        return yield* Effect.try({
          try: () => JSON.parse(r.text) as T,
          catch: (cause) => new AwsDecodeError({ target, cause }),
        });
      });

      const invoke = Effect.fn("TrainAws.invoke")(function* <T>(functionName: string, payload: unknown) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(functionName)) {
          return yield* new AwsInvalidInputError({ message: "bad function name" });
        }
        const url = `https://lambda.${options.region}.amazonaws.com/2015-03-31/functions/${functionName}/invocations`;
        const r = yield* request("lambda", url, "POST", { "content-type": "application/json" }, JSON.stringify(payload));
        if (r.status !== 200) {
          return yield* new AwsRequestError({
            service: "lambda",
            target: `invoke:${functionName}`,
            status: r.status,
            body: r.text.slice(0, 300),
          });
        }
        const body = yield* Effect.try({
          try: () => JSON.parse(r.text) as T & { errorMessage?: string; errorType?: string },
          catch: (cause) => new AwsDecodeError({ target: `invoke:${functionName}`, cause }),
        });
        if (Predicate.isObject(body) && "errorType" in body && typeof body.errorType === "string") {
          return yield* new AwsFunctionError({ functionName, errorType: body.errorType });
        }
        return body as T;
      });

      const sqsReceive = Effect.fn("TrainAws.sqsReceive")(function* (queueUrl: string, waitSeconds = 20, max = 10) {
        const raw = yield* json<unknown>(
          "sqs",
          `sqs.${options.region}.amazonaws.com`,
          "AmazonSQS.ReceiveMessage",
          "1.0",
          {
            QueueUrl: queueUrl,
            WaitTimeSeconds: waitSeconds,
            MaxNumberOfMessages: max,
            MessageSystemAttributeNames: ["SentTimestamp"],
          },
        );
        return yield* decodeSqsReceive(raw).pipe(
          Effect.mapError((cause) => new AwsDecodeError({ target: "AmazonSQS.ReceiveMessage", cause })),
        );
      });

      const sqsDelete = Effect.fn("TrainAws.sqsDelete")(function* (queueUrl: string, receipts: readonly string[]) {
        // DeleteMessageBatch takes at most 10 entries. A failed entry is only logged: the messages are idempotent
        // wake-ups, and SQS redelivers them.
        for (let start = 0; start < receipts.length; start += 10) {
          const res = yield* json<{ readonly Failed?: unknown }>(
            "sqs",
            `sqs.${options.region}.amazonaws.com`,
            "AmazonSQS.DeleteMessageBatch",
            "1.0",
            {
              QueueUrl: queueUrl,
              Entries: receipts.slice(start, start + 10).map((r, i) => ({ Id: String(i), ReceiptHandle: r })),
            },
          );
          const failed = Array.isArray(res.Failed) ? res.Failed.length : 0;
          if (failed) yield* Effect.logWarning("train.events-delete-failed").pipe(Effect.annotateLogs({ failed }));
        }
      });

      const ddb = Effect.fn("TrainAws.ddb")(function* <T>(op: DdbOp, payload: unknown) {
        return yield* json<T>("dynamodb", `dynamodb.${options.region}.amazonaws.com`, `DynamoDB_20120810.${op}`, "1.0", payload);
      });

      return Service.of({ region: options.region, request, json, invoke, sqsReceive, sqsDelete, ddb });
    }),
  );

const notStubbed = (method: string) => () => Effect.die(new Error(`TrainAws.${method} not stubbed`));

/** A TrainAws for tests: every method not in `overrides` dies naming itself. Region defaults to us-east-1. */
export const make = (overrides: Partial<Interface> = {}): Interface =>
  Service.of({
    region: "us-east-1",
    request: notStubbed("request"),
    json: notStubbed("json"),
    invoke: notStubbed("invoke"),
    sqsReceive: notStubbed("sqsReceive"),
    sqsDelete: notStubbed("sqsDelete"),
    ddb: notStubbed("ddb"),
    ...overrides,
  });

export const testLayer = (overrides: Partial<Interface> = {}) => Layer.succeed(Service, make(overrides));

export * as TrainAws from "./aws.ts";
