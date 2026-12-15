// Effect-level tests for lib/aws/s3.ts: pure error classification, typed S3OperationError,
// Effect.fn operations, reader-lock preservation, and fiber interruption cleanup.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import { describe, expect, it } from "vitest";
import {
  classifyS3Error,
  makeS3ObjectStoreEffect,
  MIN_PART_BYTES,
  S3ObjectStore,
  S3OperationError,
} from "../lib/aws/s3.ts";
import { describeCommand, type SdkClient } from "../lib/aws/sdk.ts";

function sdk(h: (name: string, input: Record<string, any>) => unknown): SdkClient & { seen: { name: string; input: Record<string, any> }[] } {
  const seen: { name: string; input: Record<string, any> }[] = [];
  return {
    seen,
    async send(cmd: unknown) {
      const d = describeCommand(cmd);
      seen.push(d);
      return h(d.name, d.input);
    },
  };
}

const svcErr = (name: string, status?: number) =>
  Object.assign(new Error(name), { name, ...(status !== undefined ? { $metadata: { httpStatusCode: status } } : {}) });

function extractFailure<A, E>(exit: Exit.Exit<A, E>): E {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) throw new Error("expected failure exit");
  return Cause.squash(exit.cause) as E;
}

describe("classifyS3Error", () => {
  it("classifies 404, NoSuchKey, NotFound, 412/409 preconditions, and unknown errors", () => {
    expect(classifyS3Error(svcErr("NoSuchKey", 404))).toBe("no_such_key");
    expect(classifyS3Error(svcErr("NoSuchKey"))).toBe("no_such_key");
    expect(classifyS3Error(svcErr("Other", 404))).toBe("no_such_key");
    expect(classifyS3Error(svcErr("NotFound"))).toBe("head_not_found");
    expect(classifyS3Error(svcErr("NotFound", 404))).toBe("no_such_key");
    expect(classifyS3Error(svcErr("PreconditionFailed", 412))).toBe("precondition_failed");
    expect(classifyS3Error(svcErr("ConditionalRequestConflict", 409))).toBe("precondition_failed");
    expect(classifyS3Error(svcErr("PreconditionFailed"))).toBe("precondition_failed");
    expect(classifyS3Error(svcErr("ConditionalRequestConflict"))).toBe("precondition_failed");
    expect(classifyS3Error(svcErr("Other", 412))).toBe("precondition_failed");
    expect(classifyS3Error(svcErr("Other", 409))).toBe("precondition_failed");
    expect(classifyS3Error(svcErr("AccessDenied", 403))).toBe("unknown");
    expect(classifyS3Error(null)).toBe("unknown");
    expect(classifyS3Error("plain-string")).toBe("unknown");
  });
});

describe("S3ObjectStore Effect-first API", () => {
  it("maps 404/NoSuchKey/NotFound accurately and preserves S3OperationError identity on other failures", async () => {
    const denied = svcErr("AccessDenied", 403);
    const bareNotFound = svcErr("NotFound");
    const c = sdk((name, input) => {
      if (name === "HeadObjectCommand") {
        if (input.Key === "notfound-name") throw bareNotFound;
        if (input.Key === "denied") throw denied;
        return { ContentLength: 42 };
      }
      if (name === "GetObjectCommand") {
        if (input.Key === "missing") throw svcErr("NoSuchKey", 404);
        if (input.Key === "notfound-name") throw bareNotFound;
        if (input.Key === "empty") return {};
        if (input.Key === "denied") throw denied;
        return { Body: { transformToByteArray: async () => new Uint8Array([1, 2]), transformToWebStream: () => new ReadableStream({ start: (ctl) => ctl.close() }) }, ContentLength: 2 };
      }
      return {};
    });

    const store = new S3ObjectStore(c);

    // Head maps bare NotFound to undefined; Get does not swallow bare NotFound without 404.
    expect(await Effect.runPromise(store.headEffect("b", "notfound-name"))).toBeUndefined();
    expect(await Effect.runPromise(store.headEffect("b", "ok"))).toEqual({ size: 42 });
    expect(await Effect.runPromise(store.getEffect("b", "missing"))).toBeUndefined();
    expect(await Effect.runPromise(store.getEffect("b", "empty"))).toEqual(Buffer.alloc(0));

    const getNotFoundExit = await Effect.runPromiseExit(store.getEffect("b", "notfound-name"));
    const getNotFoundErr = extractFailure(getNotFoundExit);
    expect(getNotFoundErr).toBeInstanceOf(S3OperationError);
    expect(getNotFoundErr._tag).toBe("Lambda.S3OperationError");
    expect(getNotFoundErr.kind).toBe("head_not_found");
    expect(getNotFoundErr.cause).toBe(bareNotFound);

    const headDeniedExit = await Effect.runPromiseExit(store.headEffect("b", "denied"));
    const headDeniedErr = extractFailure(headDeniedExit);
    expect(headDeniedErr).toBeInstanceOf(S3OperationError);
    expect(headDeniedErr.operation).toBe("S3ObjectStore.head");
    expect(headDeniedErr.bucket).toBe("b");
    expect(headDeniedErr.key).toBe("denied");
    expect(headDeniedErr.status).toBe(403);
    expect(headDeniedErr.kind).toBe("unknown");
    expect(headDeniedErr.cause).toBe(denied);

    // Effect.catchTag recovers typed S3OperationError cleanly.
    const recovered = await Effect.runPromise(
      store.getEffect("b", "denied").pipe(
        Effect.catchTag("Lambda.S3OperationError", (err) => Effect.succeed(Buffer.from(err.operation))),
      ),
    );
    expect(recovered?.toString()).toBe("S3ObjectStore.get");

    // Empty body on getStream returns a closed stream with no length.
    const emptyStream = await Effect.runPromise(store.getStreamEffect("b", "empty"));
    expect(emptyStream?.length).toBeUndefined();
    const reader = emptyStream!.body.getReader();
    expect((await reader.read()).done).toBe(true);
  });

  it("classifies missing_etag and batch_delete_failed with exact Promise Error messages", async () => {
    const c = sdk((name) => {
      if (name === "GetObjectCommand") return { Body: { transformToByteArray: async () => new Uint8Array() } };
      if (name === "DeleteObjectsCommand") return { Errors: [{ Key: "a", Code: "AccessDenied" }] };
      return {};
    });
    const store = new S3ObjectStore(c);

    const versionedExit = await Effect.runPromiseExit(store.getVersionedEffect("b", "no-etag"));
    const versionedErr = extractFailure(versionedExit);
    expect(versionedErr).toBeInstanceOf(S3OperationError);
    expect(versionedErr.kind).toBe("missing_etag");
    expect(versionedErr.cause).toBeInstanceOf(Error);
    expect((versionedErr.cause as Error).message).toBe("s3: no ETag for no-etag");
    await expect(store.getVersioned("b", "no-etag")).rejects.toThrow("s3: no ETag for no-etag");

    const batchExit = await Effect.runPromiseExit(store.deleteBatchEffect("b", ["a"]));
    const batchErr = extractFailure(batchExit);
    expect(batchErr).toBeInstanceOf(S3OperationError);
    expect(batchErr.kind).toBe("batch_delete_failed");
    expect(batchErr.cause).toBeInstanceOf(Error);
    expect((batchErr.cause as Error).message).toBe("s3: DeleteObjects failed for 1 key(s): a:AccessDenied");
  });

  it("preserves putIfAbsent vs putIfMatch/deleteIfMatch 404 semantics", async () => {
    const notFound404 = svcErr("NoSuchKey", 404);
    const c = sdk(() => {
      throw notFound404;
    });
    const ops = makeS3ObjectStoreEffect(c);

    // putIfAbsent does NOT swallow 404.
    const absentExit = await Effect.runPromiseExit(ops.putIfAbsentEffect("b", "k", "v"));
    const absentErr = extractFailure(absentExit);
    expect(absentErr).toBeInstanceOf(S3OperationError);
    expect(absentErr.kind).toBe("no_such_key");
    expect(absentErr.cause).toBe(notFound404);

    // putIfMatch and deleteIfMatch map 404 to false.
    expect(await Effect.runPromise(ops.putIfMatchEffect("b", "k", "v", '"e1"'))).toBe(false);
    expect(await Effect.runPromise(ops.deleteIfMatchEffect("b", "k", '"e1"'))).toBe(false);
  });

  it("cancels reader and aborts multipart upload when putStreamEffect fiber is interrupted", async () => {
    const events: string[] = [];
    const partUploaded = Latch.makeUnsafe(false);
    let pulled = 0;

    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        pulled += 1;
        if (pulled === 1) {
          ctl.enqueue(new Uint8Array(MIN_PART_BYTES));
          return;
        }
        // Stay pending on second pull so the fiber can be interrupted mid-upload.
        return new Promise<void>(() => undefined);
      },
      cancel() {
        events.push("cancel");
      },
    }, { highWaterMark: 0 });

    const c = sdk((name, input) => {
      events.push(name);
      if (name === "CreateMultipartUploadCommand") return { UploadId: "u-int" };
      if (name === "UploadPartCommand") {
        partUploaded.openUnsafe();
        return { ETag: '"p1"' };
      }
      if (name === "AbortMultipartUploadCommand") {
        events.push(`abort:${input.UploadId}`);
        return {};
      }
      return {};
    });

    const store = new S3ObjectStore(c);
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(store.putStreamEffect("b", "k", body, { partBytes: 1 }));
        yield* partUploaded.await;
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(body.locked).toBe(true);
    expect(events).toEqual([
      "CreateMultipartUploadCommand",
      "UploadPartCommand",
      "cancel",
      "AbortMultipartUploadCommand",
      "abort:u-int",
    ]);
  });

  it("retains reader lock on putStreamEffect completion", async () => {
    const body = new ReadableStream<Uint8Array>({ start: (ctl) => { ctl.enqueue(new Uint8Array([1, 2, 3])); ctl.close(); } });
    const c = sdk(() => ({}));
    const ops = makeS3ObjectStoreEffect(c);

    expect(await Effect.runPromise(ops.putStreamEffect("b", "k", body))).toBe(3);
    expect(body.locked).toBe(true);
    expect(c.seen.map((s) => s.name)).toEqual(["PutObjectCommand"]);
  });
});
