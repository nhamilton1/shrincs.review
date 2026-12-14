import { expect, it } from "vitest";
import { MIN_PART_BYTES, S3ObjectStore } from "../lib/aws/s3.ts";
import { describeCommand } from "../lib/aws/sdk.ts";

it("puts an empty body once and retains the reader lock", async () => {
  const body = new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const seen: ReturnType<typeof describeCommand>[] = [];
  const store = new S3ObjectStore({ async send(cmd) { seen.push(describeCommand(cmd)); return {}; } });
  expect(await store.putStream("b", "k", body)).toBe(0);
  expect(body.locked).toBe(true);
  expect(seen).toEqual([{ name: "PutObjectCommand", input: { Bucket: "b", Key: "k", Body: Buffer.alloc(0), ContentType: undefined } }]);
});

it("flushes at equality before pulling again and keeps oversized chunks intact", async () => {
  const events: string[] = [];
  const sizes = [MIN_PART_BYTES - 1, 1, MIN_PART_BYTES + 2];
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      events.push("pull");
      const size = sizes.shift();
      if (size === undefined) c.close();
      else c.enqueue(new Uint8Array(size));
    },
  }, { highWaterMark: 0 });
  const store = new S3ObjectStore({ async send(cmd) {
    const { name, input } = describeCommand(cmd);
    events.push(name);
    if (name === "UploadPartCommand") {
      await Promise.resolve();
      events.push(`sent ${(input.Body as Buffer).length}`);
      return { ETag: `tag${input.PartNumber}` };
    }
    if (name === "CompleteMultipartUploadCommand") {
      expect(input.MultipartUpload).toEqual({ Parts: [{ PartNumber: 1, ETag: "tag1" }, { PartNumber: 2, ETag: "tag2" }] });
    }
    return { UploadId: "id" };
  } });
  expect(await store.putStream("b", "k", body, { partBytes: 1 })).toBe(2 * MIN_PART_BYTES + 2);
  expect(events).toEqual([
    "pull", "pull", "CreateMultipartUploadCommand", "UploadPartCommand", `sent ${MIN_PART_BYTES}`,
    "pull", "UploadPartCommand", `sent ${MIN_PART_BYTES + 2}`, "pull", "CompleteMultipartUploadCommand",
  ]);
});

it.each(["CreateMultipartUploadCommand", "UploadPartCommand"])("preserves %s rejection through failing cleanup", async (failure) => {
  const original = { failure };
  const events: string[] = [];
  const body = new ReadableStream<Uint8Array>({
    start: (c) => c.enqueue(new Uint8Array(MIN_PART_BYTES)),
    async cancel() {
      await Promise.resolve();
      events.push("cancel");
      throw new Error("cancel failed");
    },
  });
  const store = new S3ObjectStore({ async send(cmd) {
    const { name, input } = describeCommand(cmd);
    events.push(name);
    if (name === failure) throw original;
    if (name === "AbortMultipartUploadCommand") {
      events.push(`abort ${input.UploadId}`);
      throw new Error("abort failed");
    }
    return { UploadId: "id" };
  } });
  await expect(store.putStream("b", "k", body, { partBytes: 1 })).rejects.toBe(original);
  expect(body.locked).toBe(true);
  expect(events).toEqual(failure === "CreateMultipartUploadCommand"
    ? [failure, "cancel"]
    : ["CreateMultipartUploadCommand", failure, "cancel", "AbortMultipartUploadCommand", "abort id"]);
});

it.each(["cancel", "abort"])("propagates a synchronous %s throw after a failed part", async (failure) => {
  const events: string[] = [];
  const cancelError = new Error("cancel failed");
  const abortError = new Error("abort failed");
  const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(MIN_PART_BYTES)) });
  // A stream's underlying cancel hook converts throws to rejections. Fake the reader method directly.
  const reader = body.getReader();
  reader.cancel = () => {
    events.push("cancel");
    if (failure === "cancel") throw cancelError;
    return Promise.reject(cancelError);
  };
  const store = new S3ObjectStore({ send(cmd) {
    const { name } = describeCommand(cmd);
    events.push(name);
    if (name === "UploadPartCommand") return Promise.reject(new Error("part failed"));
    if (name === "AbortMultipartUploadCommand") throw abortError;
    return Promise.resolve({ UploadId: "id" });
  } });
  const stream = Object.assign(body, { getReader: () => reader });
  await expect(store.putStream("b", "k", stream, { partBytes: 1 })).rejects.toBe(failure === "cancel" ? cancelError : abortError);
  expect(events).toEqual(failure === "cancel"
    ? ["CreateMultipartUploadCommand", "UploadPartCommand", "cancel"]
    : ["CreateMultipartUploadCommand", "UploadPartCommand", "cancel", "AbortMultipartUploadCommand"]);
});

it("requests the remaining list limit after skipping missing keys and still requests a zero limit", async () => {
  const limits: unknown[] = [];
  const store = new S3ObjectStore({ async send(cmd) {
    const { MaxKeys, ContinuationToken } = describeCommand(cmd).input;
    limits.push(MaxKeys);
    if (!MaxKeys) return {};
    return { Contents: [{}, { Key: ContinuationToken ?? "first" }], IsTruncated: true, NextContinuationToken: "next" };
  } });
  expect(await store.list("b", "", 0)).toEqual([]);
  expect(await store.list("b", "", 2)).toEqual([{ key: "first", size: 0 }, { key: "next", size: 0 }]);
  expect(limits).toEqual([0, 2, 1]);
});

it("stops batch deletes on per-key errors and samples only the first three", async () => {
  const sizes: number[] = [];
  const store = new S3ObjectStore({ async send(cmd) {
    const { Objects } = describeCommand(cmd).input.Delete as { Objects: unknown[] };
    sizes.push(Objects.length);
    return sizes.length === 1 ? {} : { Errors: [{ Key: "k", Code: "Denied" }, { Message: "bad" }, {}, {}] };
  } });
  await store.deleteBatch("b", []);
  await expect(store.deleteBatch("b", Array.from({ length: 2001 }, (_, i) => String(i))))
    .rejects.toThrow("s3: DeleteObjects failed for 4 key(s): k:Denied, ?:bad, ?:error");
  expect(sizes).toEqual([1000, 1000]);
});
