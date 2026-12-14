// S3 adapter for ObjectStore. Conditional create uses `If-None-Match: *` (03 §2.3 B/D).
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand,
  HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import * as Effect from "effect/Effect";
import type { HeadableObjectStore, ReadableObjectStore, StreamingObjectStore, VersionedObjectStore } from "../ports.ts";
import { httpStatus, type SdkClient } from "./sdk.ts";

/** S3 minimum part size (all parts but the last). */
export const MIN_PART_BYTES = 5 * 1024 * 1024;

// Promise callers inspect the original SDK and reader errors.
function s3Operation<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (error) => error });
}

export class S3ObjectStore implements VersionedObjectStore, StreamingObjectStore, HeadableObjectStore, ReadableObjectStore {
  constructor(private readonly client: SdkClient = new S3Client({})) {}

  /** GetObject as a web stream (additive, ADR 5094): the body is handed on, never buffered. 404 → undefined. */
  async getStream(bucket: string, key: string): Promise<{ body: ReadableStream<Uint8Array>; length?: number } | undefined> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const body = r.Body as { transformToWebStream(): ReadableStream<Uint8Array> } | undefined;
      const stream = body ? body.transformToWebStream() : new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      return { body: stream, ...(r.ContentLength !== undefined ? { length: Number(r.ContentLength) } : {}) };
    } catch (e) {
      if (httpStatus(e) === 404 || (e as Error).name === "NoSuchKey") return undefined;
      throw e;
    }
  }

  /** HeadObject: size only (additive). 404 / NotFound → undefined. */
  async head(bucket: string, key: string): Promise<{ size: number } | undefined> {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0) };
    } catch (e) {
      if (httpStatus(e) === 404 || (e as Error).name === "NotFound" || (e as Error).name === "NoSuchKey") return undefined;
      throw e;
    }
  }

  /**
   * Streaming upload of unknown length (additive, ADR 5037): bodies below one part go out as a single PutObject;
   * multipart flushes whole chunks at or above `partBytes` (default 8 MiB). Any stream or S3 error
   * aborts the multipart upload, so no partial object is ever visible.
   */
  async putStream(bucket: string, key: string, body: ReadableStream<Uint8Array>, opts: { contentType?: string; partBytes?: number } = {}): Promise<number> {
    const partBytes = Math.max(MIN_PART_BYTES, opts.partBytes ?? 8 * 1024 * 1024);
    const { client } = this;
    const target = { Bucket: bucket, Key: key };
    const reader = body.getReader();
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
          const c = yield* s3Operation(() => client.send(new CreateMultipartUploadCommand({ ...target, ContentType: opts.contentType })));
          uploadId = String(c.UploadId);
        }
        const n = parts.length + 1;
        const r = yield* s3Operation(() => client.send(new UploadPartCommand({ ...target, UploadId: uploadId, PartNumber: n, Body: chunk })));
        parts.push({ ETag: String(r.ETag), PartNumber: n });
      });
      for (;;) {
        const { done, value } = yield* s3Operation(() => reader.read());
        if (done) break;
        buf.push(value);
        buffered += value.byteLength;
        total += value.byteLength;
        if (buffered >= partBytes) yield* flush;
      }
      if (!uploadId) {
        yield* s3Operation(() => client.send(new PutObjectCommand({ ...target, Body: Buffer.concat(buf), ContentType: opts.contentType })));
        return total;
      }
      if (buffered > 0) yield* flush;
      yield* s3Operation(() => client.send(new CompleteMultipartUploadCommand({ ...target, UploadId: uploadId, MultipartUpload: { Parts: parts } })));
      return total;
    });
    try {
      return await Effect.runPromise(upload);
    } catch (error) {
      // Ignore cleanup rejections only; synchronous throws stop cleanup and propagate.
      await reader.cancel().catch(() => undefined);
      if (uploadId) await client.send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId })).catch(() => undefined);
      throw error;
    }
  }

  async get(bucket: string, key: string): Promise<Buffer | undefined> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const body = r.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
      return body ? Buffer.from(await body.transformToByteArray()) : Buffer.alloc(0);
    } catch (e) {
      if (httpStatus(e) === 404 || (e as Error).name === "NoSuchKey") return undefined;
      throw e;
    }
  }

  async put(bucket: string, key: string, body: string | Buffer, opts: { contentType?: string; cacheControl?: string } = {}): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: opts.contentType, CacheControl: opts.cacheControl }));
  }

  async putIfAbsent(bucket: string, key: string, body: string | Buffer, opts: { contentType?: string } = {}): Promise<boolean> {
    try {
      await this.client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: opts.contentType, IfNoneMatch: "*" }));
      return true;
    } catch (e) {
      // 412 PreconditionFailed: exists. 409 ConditionalRequestConflict: a concurrent conditional put won the race.
      const s = httpStatus(e);
      if (s === 412 || s === 409 || (e as Error).name === "PreconditionFailed" || (e as Error).name === "ConditionalRequestConflict") return false;
      throw e;
    }
  }

  async getVersioned(bucket: string, key: string): Promise<{ body: Buffer; etag: string } | undefined> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const body = r.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
      if (typeof r.ETag !== "string" || !r.ETag) throw new Error(`s3: no ETag for ${key}`);
      return { body: body ? Buffer.from(await body.transformToByteArray()) : Buffer.alloc(0), etag: r.ETag };
    } catch (e) {
      if (httpStatus(e) === 404 || (e as Error).name === "NoSuchKey") return undefined;
      throw e;
    }
  }

  async putIfMatch(bucket: string, key: string, body: string | Buffer, etag: string, opts: { contentType?: string; cacheControl?: string } = {}): Promise<boolean> {
    try {
      await this.client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: opts.contentType, CacheControl: opts.cacheControl, IfMatch: etag }));
      return true;
    } catch (e) {
      const s = httpStatus(e);
      const n = (e as Error).name;
      if (s === 412 || s === 409 || s === 404 || n === "PreconditionFailed" || n === "ConditionalRequestConflict" || n === "NoSuchKey") return false;
      throw e;
    }
  }

  async delete(bucket: string, key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }

  async deleteIfMatch(bucket: string, key: string, etag: string): Promise<boolean> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag }));
      return true;
    } catch (e) {
      const s = httpStatus(e);
      const n = (e as Error).name;
      if (s === 412 || s === 409 || s === 404 || n === "PreconditionFailed" || n === "ConditionalRequestConflict" || n === "NoSuchKey") return false;
      throw e;
    }
  }

  /** Batch delete in chunks of 1,000 keys via S3 `DeleteObjects`. Throws if any key reports an S3 error. */
  async deleteBatch(bucket: string, keys: string[]): Promise<void> {
    const { client } = this;
    return Effect.runPromise(Effect.gen(function* () {
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const r = yield* s3Operation(() => client.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
        })));
        const errors = (r.Errors ?? []) as { Key?: string; Code?: string; Message?: string }[];
        if (errors.length > 0) {
          const sample = errors.slice(0, 3).map((e) => `${e.Key ?? "?"}:${e.Code ?? e.Message ?? "error"}`).join(", ");
          return yield* Effect.fail(new Error(`s3: DeleteObjects failed for ${errors.length} key(s): ${sample}`));
        }
      }
    }));
  }

  async list(bucket: string, prefix: string, limit = 10_000): Promise<{ key: string; size: number; lastModified?: Date }[]> {
    const { client } = this;
    return Effect.runPromise(Effect.gen(function* () {
      const out: { key: string; size: number; lastModified?: Date }[] = [];
      let token: string | undefined;
      do {
        const r = yield* s3Operation(() => client.send(new ListObjectsV2Command({
          Bucket: bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, limit - out.length),
        })));
        for (const o of (r.Contents ?? []) as { Key?: string; Size?: number; LastModified?: Date }[]) {
          if (o.Key !== undefined) out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified });
        }
        token = r.IsTruncated ? (r.NextContinuationToken as string | undefined) : undefined;
      } while (token && out.length < limit);
      return out;
    }));
  }
}
