// Narrow port interfaces for every outside system a Lambda talks to (ADR 5020).
// Real adapters live in lib/aws/*.ts, lib/github.ts and lib/task-api.ts; in-memory fakes in lib/fakes.ts.
// Callers depend on these interfaces only, so pure logic stays testable without network or AWS.

/** S3 (one adapter serves any bucket; callers pass the bucket each time). */
export interface ObjectStore {
  /** Object bytes, or undefined when the key does not exist. */
  get(bucket: string, key: string): Promise<Buffer | undefined>;
  put(bucket: string, key: string, body: string | Buffer, opts?: { contentType?: string; cacheControl?: string; contentEncoding?: string }): Promise<void>;
  /** Conditional put with `If-None-Match: *`. Resolves false when the key already exists (412 / 409). */
  putIfAbsent(bucket: string, key: string, body: string | Buffer, opts?: { contentType?: string; contentEncoding?: string }): Promise<boolean>;
  delete(bucket: string, key: string): Promise<void>;
  /** Batch delete (up to 1,000 keys per S3 DeleteObjects request). Optional additive method. */
  deleteBatch?(bucket: string, keys: string[]): Promise<void>;
  /** All keys under a prefix (follows continuation tokens up to `limit`, default 10 000). */
  list(bucket: string, prefix: string, limit?: number): Promise<{ key: string; size: number; lastModified?: Date }[]>;
}

/**
 * ObjectStore with ETag-based optimistic concurrency (site-deployer state file). Kept separate so existing
 * ObjectStore implementations need not change.
 */
export interface VersionedObjectStore extends ObjectStore {
  /** Object bytes and ETag, or undefined when the key does not exist. */
  getVersioned(bucket: string, key: string): Promise<{ body: Buffer; etag: string } | undefined>;
  /** Conditional put with `If-Match: <etag>`. Resolves false when the object changed or is gone (412 / 409 / 404). */
  putIfMatch(bucket: string, key: string, body: string | Buffer, etag: string, opts?: { contentType?: string; cacheControl?: string; contentEncoding?: string }): Promise<boolean>;
  /** Conditional delete with `If-Match: <etag>`. Resolves false when the object changed or is gone (412 / 409 / 404). */
  deleteIfMatch?(bucket: string, key: string, etag: string): Promise<boolean>;
}

export interface QueueMessage {
  id: string;
  receiptHandle: string;
  body: string;
  attributes?: Record<string, string>;
}

/** SQS. */
export interface Queue {
  send(url: string, body: string, opts?: { delaySeconds?: number; groupId?: string; dedupId?: string }): Promise<string>;
  /** Sends in chunks of 10; resolves the input indices of failed entries (empty when all succeeded). */
  sendBatch(url: string, bodies: string[]): Promise<{ failed: number[] }>;
  receive(url: string, opts?: { max?: number; waitSeconds?: number; visibilitySeconds?: number }): Promise<QueueMessage[]>;
  delete(url: string, receiptHandle: string): Promise<void>;
  /** Same index convention as sendBatch. */
  deleteBatch(url: string, receiptHandles: string[]): Promise<{ failed: number[] }>;
}

/** Secrets Manager: secret string by ARN. Implementations cache in memory with a TTL. */
export interface SecretStore {
  getString(arn: string): Promise<string>;
}

/** KMS asymmetric signing (RSASSA_PKCS1_V1_5_SHA_256 over the raw message). */
export interface Signer {
  signRs256(keyId: string, message: Buffer): Promise<Buffer>;
}

export class FunctionError extends Error {
  constructor(
    readonly functionName: string,
    readonly kind: string,
    readonly payload: unknown,
  ) {
    super(`lambda ${functionName} failed: ${kind}`);
    this.name = "FunctionError";
  }
}

/** Lambda invoke. `invoke` is RequestResponse and throws FunctionError when the target failed. */
export interface FunctionInvoker {
  invoke<T = unknown>(functionName: string, payload: unknown): Promise<T>;
  /** `InvocationType: Event` (fire and forget; Lambda retries asynchronously). */
  invokeAsync(functionName: string, payload: unknown): Promise<void>;
}

export interface InstanceInfo {
  id: string;
  state: string; // pending | running | shutting-down | terminated | stopping | stopped
  launchTime?: Date;
  tags: Record<string, string>;
  privateIp?: string;
}

export interface RunInstancesInput {
  launchTemplate: { id?: string; name?: string; version?: string };
  subnetId?: string;
  /**
   * Primary network interface (device 0), for launch templates that define `network_interfaces`: EC2 rejects a
   * top-level SubnetId then. The request replaces the template's interface, so its security groups are given
   * here; no public IP, deleted on termination. Mutually exclusive with `subnetId` (additive, ADR 5037).
   */
  networkInterface?: { subnetId: string; securityGroupIds: string[] };
  instanceType?: string;
  market?: "spot" | "on-demand";
  tags: Record<string, string>;
  /** Plain text; the adapter base64-encodes it. */
  userData?: string;
  clientToken?: string;
}

/** EC2 (job VMs). */
export interface Compute {
  runInstance(input: RunInstancesInput): Promise<string>;
  terminate(instanceIds: string[]): Promise<void>;
  describe(q: { ids?: string[]; tags?: Record<string, string>; states?: string[] }): Promise<InstanceInfo[]>;
}

export type Item = Record<string, unknown>;

/**
 * Structured conditions (instead of raw DynamoDB expressions) so fakes can evaluate them exactly.
 * All given parts must hold.
 */
export interface Condition {
  /** Attribute must not exist (e.g. the partition key, for create-only puts). */
  notExists?: string[];
  exists?: string[];
  equals?: Record<string, unknown>;
}

/** DynamoDB. Values are plain JS (string, number, boolean, null, arrays, objects). */
export interface Table {
  get(table: string, key: Item): Promise<Item | undefined>;
  /** Resolves false when the condition failed. */
  put(table: string, item: Item, cond?: Condition): Promise<boolean>;
  /** SET the given attributes (and ADD numeric deltas). Resolves the new item, or undefined when the condition failed. */
  update(table: string, key: Item, change: { set?: Item; add?: Record<string, number>; remove?: string[] }, cond?: Condition): Promise<Item | undefined>;
}

/** CloudFront. */
export interface Cdn {
  invalidate(distributionId: string, paths: string[], callerReference?: string): Promise<string>;
}

/** Source of a GitHub bearer credential: an installation token (via the caller's broker) or an App JWT. */
export interface TokenSource {
  token(): Promise<string>;
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- additive extensions (ADR 5037)

/** Table with a full Scan (small tables with TTL, e.g. the runner `jobs` table). */
export interface ScannableTable extends Table {
  /** All items (follows LastEvaluatedKey up to `limit`, default 10 000). Eventually consistent. */
  scan(table: string, opts?: { limit?: number }): Promise<Item[]>;
}

/** ObjectStore with HeadObject, so callers can refuse large objects before buffering them. */
export interface HeadableObjectStore extends ObjectStore {
  /** Object size in bytes, or undefined when the key does not exist. */
  head(bucket: string, key: string): Promise<{ size: number } | undefined>;
}

/** ObjectStore that can read an object as a stream (GetObject body, never buffered). */
export interface ReadableObjectStore {
  /** The object body as a stream plus its length when known; undefined when the key does not exist. */
  getStream(bucket: string, key: string): Promise<{ body: ReadableStream<Uint8Array>; length?: number } | undefined>;
}

/** ObjectStore that can upload a stream of unknown length (S3 multipart upload). */
export interface StreamingObjectStore extends ObjectStore {
  /** Upload a stream; an error from the stream aborts the upload and rejects. Resolves the byte count. */
  putStream(bucket: string, key: string, body: ReadableStream<Uint8Array>, opts?: { contentType?: string; partBytes?: number }): Promise<number>;
}

/** Outbound mail as a complete RFC 5322 message (SES SendRawEmail). Used by mail-forwarder (ADR 5082). */
export interface MailSender {
  /**
   * Send `raw` to exactly `destinations` (the envelope; To/Cc headers are not used for delivery) with envelope
   * sender `source`. Resolves the provider message ID. Rejects with an error whose `name` is the SES error code
   * (`MessageRejected`, `InvalidParameterValue`, `Throttling`, ...).
   */
  sendRaw(m: { source: string; destinations: string[]; raw: Buffer }): Promise<string>;
}
