// S3 adapter for ObjectStore. Conditional create uses `If-None-Match: *` (03 §2.3 B/D).
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand,
  HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HeadableObjectStore, ReadableObjectStore, StreamingObjectStore, VersionedObjectStore } from "../ports.ts";
import { httpStatus, type SdkClient } from "./sdk.ts";

/** S3 minimum part size (all parts but the last). */
export const MIN_PART_BYTES = 5 * 1024 * 1024;

/** Closed classification of S3 SDK and adapter error kinds. */
export type S3ErrorKind =
  | "no_such_key"
  | "head_not_found"
  | "precondition_failed"
  | "missing_etag"
  | "batch_delete_failed"
  | "unknown";

/** Typed S3 operation error carrying operation context, classified kind, and original cause. */
export class S3OperationError extends Schema.TaggedError<S3OperationError>()(
  "Lambda.S3OperationError",
  {
    operation: Schema.String,
    bucket: Schema.String,
    key: Schema.optionalKey(Schema.String),
    kind: Schema.Literals([
      "no_such_key",
      "head_not_found",
      "precondition_failed",
      "missing_etag",
      "batch_delete_failed",
      "unknown",
    ]),
    status: Schema.optionalKey(Schema.Number),
    cause: Schema.Defect(),
  },
) {}

/** Classifies an S3 SDK error by HTTP status code and error name. */
export function classifyS3Error(error: unknown): S3ErrorKind {
  const status = httpStatus(error);
  const name =
    typeof error === "object" && error !== null && "name" in error && typeof error.name === "string"
      ? error.name
      : undefined;
  if (status === 404 || name === "NoSuchKey") return "no_such_key";
  if (name === "NotFound") return "head_not_found";
  if (status === 412 || status === 409 || name === "PreconditionFailed" || name === "ConditionalRequestConflict") {
    return "precondition_failed";
  }
  return "unknown";
}

function toS3OperationError(
  operation: string,
  bucket: string,
  cause: unknown,
  key?: string,
  kind: S3ErrorKind = classifyS3Error(cause),
): S3OperationError {
  const status = httpStatus(cause);
  return new S3OperationError({
    operation,
    bucket,
    ...(key !== undefined ? { key } : {}),
    kind,
    ...(status !== undefined ? { status } : {}),
    cause,
  });
}

function sendS3Command<A>(
  operation: string,
  bucket: string,
  run: () => Promise<A>,
  key?: string,
): Effect.Effect<A, S3OperationError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => toS3OperationError(operation, bucket, cause, key),
  });
}

// Promise callers inspect the exact original SDK, reader, or domain errors.
function runS3Promise<A>(effect: Effect.Effect<A, S3OperationError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) => error.cause)));
}

/** Effect-first S3 object store operations with typed S3OperationError failures. */
export interface S3ObjectStoreEffect {
  getStreamEffect(bucket: string, key: string): Effect.Effect<{ body: ReadableStream<Uint8Array>; length?: number } | undefined, S3OperationError>;
  headEffect(bucket: string, key: string): Effect.Effect<{ size: number } | undefined, S3OperationError>;
  putStreamEffect(bucket: string, key: string, body: ReadableStream<Uint8Array>, opts?: { contentType?: string; partBytes?: number }): Effect.Effect<number, S3OperationError>;
  getEffect(bucket: string, key: string): Effect.Effect<Buffer | undefined, S3OperationError>;
  putEffect(bucket: string, key: string, body: string | Buffer, opts?: { contentType?: string; cacheControl?: string; contentEncoding?: string }): Effect.Effect<void, S3OperationError>;
  putIfAbsentEffect(bucket: string, key: string, body: string | Buffer | Readable, opts?: { contentType?: string; contentEncoding?: string; contentLength?: number }): Effect.Effect<boolean, S3OperationError>;
  getVersionedEffect(bucket: string, key: string): Effect.Effect<{ body: Buffer; etag: string } | undefined, S3OperationError>;
  putIfMatchEffect(bucket: string, key: string, body: string | Buffer, etag: string, opts?: { contentType?: string; cacheControl?: string; contentEncoding?: string }): Effect.Effect<boolean, S3OperationError>;
  deleteEffect(bucket: string, key: string): Effect.Effect<void, S3OperationError>;
  deleteIfMatchEffect(bucket: string, key: string, etag: string): Effect.Effect<boolean, S3OperationError>;
  deleteBatchEffect(bucket: string, keys: string[]): Effect.Effect<void, S3OperationError>;
  listEffect(bucket: string, prefix: string, limit?: number): Effect.Effect<{ key: string; size: number; lastModified?: Date }[], S3OperationError>;
}

/** Builds Effect-first S3 object store operations backed by the given SDK client. */
export function makeS3ObjectStoreEffect(client: SdkClient = new S3Client({})): S3ObjectStoreEffect {
  const getStreamEffect = Effect.fn("S3ObjectStore.getStream")(
    function* (bucket: string, key: string) {
      const r = yield* sendS3Command(
        "S3ObjectStore.getStream",
        bucket,
        () => client.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
        key,
      );
      const body = r.Body as { transformToWebStream(): ReadableStream<Uint8Array> } | undefined;
      const stream = body
        ? yield* Effect.try({
            try: () => body.transformToWebStream(),
            catch: (cause) => toS3OperationError("S3ObjectStore.getStream", bucket, cause, key),
          })
        : new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      return { body: stream, ...(r.ContentLength !== undefined ? { length: Number(r.ContentLength) } : {}) };
    },
    Effect.catchIf((error: S3OperationError) => error.kind === "no_such_key", () => Effect.succeed(undefined)),
  );

  const headEffect = Effect.fn("S3ObjectStore.head")(
    function* (bucket: string, key: string) {
      const r = yield* sendS3Command(
        "S3ObjectStore.head",
        bucket,
        () => client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
        key,
      );
      return { size: Number(r.ContentLength ?? 0) };
    },
    Effect.catchIf(
      (error: S3OperationError) => error.kind === "no_such_key" || error.kind === "head_not_found",
      () => Effect.succeed(undefined),
    ),
  );

  const putStreamEffect = Effect.fn("S3ObjectStore.putStream")(
    function* (bucket: string, key: string, body: ReadableStream<Uint8Array>, opts: { contentType?: string; partBytes?: number } = {}) {
      const partBytes = Math.max(MIN_PART_BYTES, opts.partBytes ?? 8 * 1024 * 1024);
      const target = { Bucket: bucket, Key: key };
      // Reader lock is intentionally retained after putStream completes (see s3-stream.test.ts).
      const reader = yield* Effect.try({
        try: () => body.getReader(),
        catch: (cause) => toS3OperationError("S3ObjectStore.putStream", bucket, cause, key),
      });
      let uploadId: string | undefined;

      const upload = Effect.gen(function* () {
        let buf: Uint8Array[] = [];
        let buffered = 0;
        let total = 0;
        const parts: { ETag: string; PartNumber: number }[] = [];
        const flush = Effect.gen(function* () {
          const chunk = Buffer.concat(buf);
          buf = [];
          buffered = 0;
          if (!uploadId) {
            const c = yield* sendS3Command(
              "S3ObjectStore.putStream",
              bucket,
              () => client.send(new CreateMultipartUploadCommand({ ...target, ContentType: opts.contentType })),
              key,
            );
            uploadId = String(c.UploadId);
          }
          const n = parts.length + 1;
          const r = yield* sendS3Command(
            "S3ObjectStore.putStream",
            bucket,
            () => client.send(new UploadPartCommand({ ...target, UploadId: uploadId, PartNumber: n, Body: chunk })),
            key,
          );
          parts.push({ ETag: String(r.ETag), PartNumber: n });
        });
        for (;;) {
          const { done, value } = yield* sendS3Command("S3ObjectStore.putStream", bucket, () => reader.read(), key);
          if (done) break;
          buf.push(value);
          buffered += value.byteLength;
          total += value.byteLength;
          if (buffered >= partBytes) yield* flush;
        }
        if (!uploadId) {
          yield* sendS3Command(
            "S3ObjectStore.putStream",
            bucket,
            () => client.send(new PutObjectCommand({ ...target, Body: Buffer.concat(buf), ContentType: opts.contentType })),
            key,
          );
          return total;
        }
        if (buffered > 0) yield* flush;
        yield* sendS3Command(
          "S3ObjectStore.putStream",
          bucket,
          () => client.send(new CompleteMultipartUploadCommand({ ...target, UploadId: uploadId, MultipartUpload: { Parts: parts } })),
          key,
        );
        return total;
      });

      const cleanupOnFailure = Effect.gen(function* () {
        // Ignore cleanup rejections only; synchronous throws stop cleanup and propagate.
        const cancelPromise = yield* Effect.try({
          try: () => reader.cancel().catch(() => undefined),
          catch: (cause) => toS3OperationError("S3ObjectStore.putStream.cancel", bucket, cause, key),
        });
        yield* Effect.promise(() => cancelPromise);
        if (uploadId) {
          const id = uploadId;
          const abortPromise = yield* Effect.try({
            try: () => client.send(new AbortMultipartUploadCommand({ ...target, UploadId: id })).catch(() => undefined),
            catch: (cause) => toS3OperationError("S3ObjectStore.putStream.abort", bucket, cause, key),
          });
          yield* Effect.promise(() => abortPromise);
        }
      });

      const cleanupOnInterrupt = Effect.suspend(() => {
        const cancelPromise = (() => {
          try {
            return reader.cancel().catch(() => undefined);
          } catch {
            return Promise.resolve();
          }
        })();
        return Effect.promise(() => cancelPromise).pipe(
          Effect.andThen(
            uploadId
              ? Effect.promise(() => {
                  try {
                    return client.send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId })).catch(() => undefined);
                  } catch {
                    return Promise.resolve();
                  }
                })
              : Effect.void,
          ),
        );
      });

      return yield* upload.pipe(
        Effect.catch((uploadError) => cleanupOnFailure.pipe(Effect.andThen(Effect.fail(uploadError)))),
        Effect.onInterrupt(() => cleanupOnInterrupt),
      );
    },
  );

  const getEffect = Effect.fn("S3ObjectStore.get")(
    function* (bucket: string, key: string) {
      const r = yield* sendS3Command(
        "S3ObjectStore.get",
        bucket,
        () => client.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
        key,
      );
      const body = r.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
      if (!body) return Buffer.alloc(0);
      const bytes = yield* sendS3Command("S3ObjectStore.get", bucket, () => body.transformToByteArray(), key);
      return Buffer.from(bytes);
    },
    Effect.catchIf((error: S3OperationError) => error.kind === "no_such_key", () => Effect.succeed(undefined)),
  );

  const putEffect = Effect.fn("S3ObjectStore.put")(
    function* (bucket: string, key: string, body: string | Buffer, opts: { contentType?: string; cacheControl?: string; contentEncoding?: string } = {}) {
      yield* sendS3Command(
        "S3ObjectStore.put",
        bucket,
        () => client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: opts.contentType, CacheControl: opts.cacheControl, ContentEncoding: opts.contentEncoding })),
        key,
      );
    },
  );

  const putIfAbsentEffect = Effect.fn("S3ObjectStore.putIfAbsent")(
    // A stream body (e.g. a file) needs `contentLength`: the SDK cannot size it and S3 refuses a PUT without a length.
    function* (bucket: string, key: string, body: string | Buffer | Readable, opts: { contentType?: string; contentEncoding?: string; contentLength?: number } = {}) {
      yield* sendS3Command(
        "S3ObjectStore.putIfAbsent",
        bucket,
        () => client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: opts.contentType, ContentEncoding: opts.contentEncoding, ContentLength: opts.contentLength, IfNoneMatch: "*" })),
        key,
      );
      return true;
    },
    // 412 PreconditionFailed: exists. 409 ConditionalRequestConflict: a concurrent conditional put won the race.
    Effect.catchIf((error: S3OperationError) => error.kind === "precondition_failed", () => Effect.succeed(false)),
  );

  const getVersionedEffect = Effect.fn("S3ObjectStore.getVersioned")(
    function* (bucket: string, key: string) {
      const r = yield* sendS3Command(
        "S3ObjectStore.getVersioned",
        bucket,
        () => client.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
        key,
      );
      const body = r.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
      if (typeof r.ETag !== "string" || !r.ETag) {
        return yield* toS3OperationError("S3ObjectStore.getVersioned", bucket, new Error(`s3: no ETag for ${key}`), key, "missing_etag");
      }
      const bytes = body
        ? yield* sendS3Command("S3ObjectStore.getVersioned", bucket, () => body.transformToByteArray(), key)
        : undefined;
      return { body: bytes ? Buffer.from(bytes) : Buffer.alloc(0), etag: r.ETag };
    },
    Effect.catchIf((error: S3OperationError) => error.kind === "no_such_key", () => Effect.succeed(undefined)),
  );

  const putIfMatchEffect = Effect.fn("S3ObjectStore.putIfMatch")(
    function* (bucket: string, key: string, body: string | Buffer, etag: string, opts: { contentType?: string; cacheControl?: string; contentEncoding?: string } = {}) {
      yield* sendS3Command(
        "S3ObjectStore.putIfMatch",
        bucket,
        () => client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: opts.contentType, CacheControl: opts.cacheControl, ContentEncoding: opts.contentEncoding, IfMatch: etag })),
        key,
      );
      return true;
    },
    Effect.catchIf(
      (error: S3OperationError) => error.kind === "precondition_failed" || error.kind === "no_such_key",
      () => Effect.succeed(false),
    ),
  );

  const deleteEffect = Effect.fn("S3ObjectStore.delete")(
    function* (bucket: string, key: string) {
      yield* sendS3Command(
        "S3ObjectStore.delete",
        bucket,
        () => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
        key,
      );
    },
  );

  const deleteIfMatchEffect = Effect.fn("S3ObjectStore.deleteIfMatch")(
    function* (bucket: string, key: string, etag: string) {
      yield* sendS3Command(
        "S3ObjectStore.deleteIfMatch",
        bucket,
        () => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag })),
        key,
      );
      return true;
    },
    Effect.catchIf(
      (error: S3OperationError) => error.kind === "precondition_failed" || error.kind === "no_such_key",
      () => Effect.succeed(false),
    ),
  );

  const deleteBatchEffect = Effect.fn("S3ObjectStore.deleteBatch")(
    function* (bucket: string, keys: string[]) {
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const r = yield* sendS3Command(
          "S3ObjectStore.deleteBatch",
          bucket,
          () => client.send(new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
          })),
        );
        const errors = (r.Errors ?? []) as { Key?: string; Code?: string; Message?: string }[];
        if (errors.length > 0) {
          const sample = errors.slice(0, 3).map((e) => `${e.Key ?? "?"}:${e.Code ?? e.Message ?? "error"}`).join(", ");
          return yield* toS3OperationError(
            "S3ObjectStore.deleteBatch",
            bucket,
            new Error(`s3: DeleteObjects failed for ${errors.length} key(s): ${sample}`),
            undefined,
            "batch_delete_failed",
          );
        }
      }
    },
  );

  const listEffect = Effect.fn("S3ObjectStore.list")(
    function* (bucket: string, prefix: string, limit = 10_000) {
      const out: { key: string; size: number; lastModified?: Date }[] = [];
      let token: string | undefined;
      do {
        const r = yield* sendS3Command(
          "S3ObjectStore.list",
          bucket,
          () => client.send(new ListObjectsV2Command({
            Bucket: bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, limit - out.length),
          })),
        );
        for (const o of (r.Contents ?? []) as { Key?: string; Size?: number; LastModified?: Date }[]) {
          if (o.Key !== undefined) out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified });
        }
        token = r.IsTruncated ? (r.NextContinuationToken as string | undefined) : undefined;
      } while (token && out.length < limit);
      return out;
    },
  );

  return {
    getStreamEffect,
    headEffect,
    putStreamEffect,
    getEffect,
    putEffect,
    putIfAbsentEffect,
    getVersionedEffect,
    putIfMatchEffect,
    deleteEffect,
    deleteIfMatchEffect,
    deleteBatchEffect,
    listEffect,
  };
}

/** S3 adapter implementing the ObjectStore ports with Effect-first internals and Promise compatibility. */
export class S3ObjectStore implements VersionedObjectStore, StreamingObjectStore, HeadableObjectStore, ReadableObjectStore, S3ObjectStoreEffect {
  private readonly ops: S3ObjectStoreEffect;

  readonly getStreamEffect: S3ObjectStoreEffect["getStreamEffect"];
  readonly headEffect: S3ObjectStoreEffect["headEffect"];
  readonly putStreamEffect: S3ObjectStoreEffect["putStreamEffect"];
  readonly getEffect: S3ObjectStoreEffect["getEffect"];
  readonly putEffect: S3ObjectStoreEffect["putEffect"];
  readonly putIfAbsentEffect: S3ObjectStoreEffect["putIfAbsentEffect"];
  readonly getVersionedEffect: S3ObjectStoreEffect["getVersionedEffect"];
  readonly putIfMatchEffect: S3ObjectStoreEffect["putIfMatchEffect"];
  readonly deleteEffect: S3ObjectStoreEffect["deleteEffect"];
  readonly deleteIfMatchEffect: S3ObjectStoreEffect["deleteIfMatchEffect"];
  readonly deleteBatchEffect: S3ObjectStoreEffect["deleteBatchEffect"];
  readonly listEffect: S3ObjectStoreEffect["listEffect"];

  constructor(client: SdkClient = new S3Client({})) {
    this.ops = makeS3ObjectStoreEffect(client);
    this.getStreamEffect = this.ops.getStreamEffect;
    this.headEffect = this.ops.headEffect;
    this.putStreamEffect = this.ops.putStreamEffect;
    this.getEffect = this.ops.getEffect;
    this.putEffect = this.ops.putEffect;
    this.putIfAbsentEffect = this.ops.putIfAbsentEffect;
    this.getVersionedEffect = this.ops.getVersionedEffect;
    this.putIfMatchEffect = this.ops.putIfMatchEffect;
    this.deleteEffect = this.ops.deleteEffect;
    this.deleteIfMatchEffect = this.ops.deleteIfMatchEffect;
    this.deleteBatchEffect = this.ops.deleteBatchEffect;
    this.listEffect = this.ops.listEffect;
  }

  /** GetObject as a web stream (additive, ADR 5094): the body is handed on, never buffered. 404 → undefined. */
  getStream(bucket: string, key: string): Promise<{ body: ReadableStream<Uint8Array>; length?: number } | undefined> {
    return runS3Promise(this.getStreamEffect(bucket, key));
  }

  /** HeadObject: size only (additive). 404 / NotFound → undefined. */
  head(bucket: string, key: string): Promise<{ size: number } | undefined> {
    return runS3Promise(this.headEffect(bucket, key));
  }

  /**
   * Streaming upload of unknown length (additive, ADR 5037): bodies below one part go out as a single PutObject;
   * multipart flushes whole chunks at or above `partBytes` (default 8 MiB). Any stream or S3 error
   * aborts the multipart upload, so no partial object is ever visible.
   */
  putStream(bucket: string, key: string, body: ReadableStream<Uint8Array>, opts: { contentType?: string; partBytes?: number } = {}): Promise<number> {
    return runS3Promise(this.putStreamEffect(bucket, key, body, opts));
  }

  get(bucket: string, key: string): Promise<Buffer | undefined> {
    return runS3Promise(this.getEffect(bucket, key));
  }

  put(bucket: string, key: string, body: string | Buffer, opts: { contentType?: string; cacheControl?: string; contentEncoding?: string } = {}): Promise<void> {
    return runS3Promise(this.putEffect(bucket, key, body, opts));
  }

  putIfAbsent(bucket: string, key: string, body: string | Buffer, opts: { contentType?: string; contentEncoding?: string } = {}): Promise<boolean> {
    return runS3Promise(this.putIfAbsentEffect(bucket, key, body, opts));
  }

  getVersioned(bucket: string, key: string): Promise<{ body: Buffer; etag: string } | undefined> {
    return runS3Promise(this.getVersionedEffect(bucket, key));
  }

  putIfMatch(bucket: string, key: string, body: string | Buffer, etag: string, opts: { contentType?: string; cacheControl?: string; contentEncoding?: string } = {}): Promise<boolean> {
    return runS3Promise(this.putIfMatchEffect(bucket, key, body, etag, opts));
  }

  delete(bucket: string, key: string): Promise<void> {
    return runS3Promise(this.deleteEffect(bucket, key));
  }

  deleteIfMatch(bucket: string, key: string, etag: string): Promise<boolean> {
    return runS3Promise(this.deleteIfMatchEffect(bucket, key, etag));
  }

  /** Batch delete in chunks of 1,000 keys via S3 `DeleteObjects`. Throws if any key reports an S3 error. */
  deleteBatch(bucket: string, keys: string[]): Promise<void> {
    return runS3Promise(this.deleteBatchEffect(bucket, keys));
  }

  list(bucket: string, prefix: string, limit = 10_000): Promise<{ key: string; size: number; lastModified?: Date }[]> {
    return runS3Promise(this.listEffect(bucket, prefix, limit));
  }
}
