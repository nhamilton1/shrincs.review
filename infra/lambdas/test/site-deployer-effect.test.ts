// Effect-level tests for site-deployer stream capping, public pointer timeouts, invalidation deferral, and fiber interruption.
import { it as effectIt } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { makeLogger } from "../lib/env.ts";
import { FakeCdn, FakeInvoker, MemoryObjectStore } from "../lib/fakes.ts";
import { RateLimitedError } from "../lib/github.ts";
import type { FetchLike } from "../lib/ports.ts";
import {
  MAX_POINTER_BYTES,
  POINTER_ASSET,
  PUT_CONCURRENCY,
  invalidationCallerReference,
  isTooManyInvalidationsInProgress,
} from "../site-deployer/handler.ts";
import {
  DEFAULT_PEEK_TIMEOUT_MS,
  loadConfig,
  makeSiteDeployer,
  peekPointerPublic,
  peekPointerPublicEffect,
  readCappedEffect,
  uploadPhaseEffect,
} from "../site-deployer/main.ts";

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
}

function makeStalledStream(onCancel?: () => void | Promise<void>) {
  const reading = Latch.makeUnsafe(false);
  const cancel = vi.fn(onCancel ?? (() => {}));
  const body = new ReadableStream<Uint8Array>({
    pull() {
      reading.openUnsafe();
      return new Promise<void>(() => {});
    },
    cancel,
  }, { highWaterMark: 0 });
  return { body, cancel, reading };
}

describe("peekPointerPublicEffect (TestClock & fiber interruption)", () => {
  it("enforces the exact 5000 ms default timeout via TestClock and aborts the fetch signal", async () => {
    let observedUrl: string | undefined;
    let observedInit: RequestInit | undefined;
    const fetchFn: FetchLike = (url, init) => {
      observedUrl = url;
      observedInit = init;
      return new Promise<Response>(() => {});
    };

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        peekPointerPublicEffect(fetchFn, "shrincsnet/shrincs.review", "site-current"),
      );
      yield* Effect.yieldNow;
      expect(observedUrl).toBe(`https://github.com/shrincsnet/shrincs.review/releases/download/site-current/${POINTER_ASSET}`);
      expect(observedInit?.method).toBe("GET");
      expect(observedInit?.redirect).toBe("follow");
      expect(observedInit?.headers).toEqual({ accept: "application/octet-stream" });
      expect(observedInit?.signal?.aborted).toBe(false);

      // Must remain pending at timeoutMs - 1.
      yield* TestClock.adjust(DEFAULT_PEEK_TIMEOUT_MS - 1);
      expect(observedInit?.signal?.aborted).toBe(false);

      // Expires at exact DEFAULT_PEEK_TIMEOUT_MS.
      yield* TestClock.adjust(1);
      const result = yield* Fiber.join(fiber);
      expect(result).toBeUndefined();
      expect(observedInit?.signal?.aborted).toBe(true);
    }));
  });

  it("enforces a custom timeoutMs across headers + body reading and cleans up the stalled stream reader", async () => {
    const { body, cancel, reading } = makeStalledStream();
    let observedSignal: AbortSignal | undefined;
    const fetchFn: FetchLike = async (_url, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Response(body, { status: 200 });
    };

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        peekPointerPublicEffect(fetchFn, "shrincsnet/shrincs.review", "site-current", 1200),
      );
      yield* reading.await;
      expect(observedSignal?.aborted).toBe(false);
      expect(body.locked).toBe(true);

      yield* TestClock.adjust(1199);
      expect(observedSignal?.aborted).toBe(false);
      expect(body.locked).toBe(true);

      yield* TestClock.adjust(1);
      const result = yield* Fiber.join(fiber);
      expect(result).toBeUndefined();
      expect(observedSignal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    }));
  });

  it("propagates external fiber interruption instead of swallowing it, aborting fetch and unlocking the stream", async () => {
    const { body, cancel, reading } = makeStalledStream();
    let observedSignal: AbortSignal | undefined;
    const fetchFn: FetchLike = async (_url, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Response(body, { status: 200 });
    };

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        peekPointerPublicEffect(fetchFn, "shrincsnet/shrincs.review", "site-current", 5000),
      );
      yield* reading.await;
      expect(body.locked).toBe(true);
      expect(observedSignal?.aborted).toBe(false);

      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(observedSignal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    }));
  });

  it("cancels a late-arriving response body when a fetch port ignores AbortSignal", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchFn: FetchLike = () => new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const cancel = vi.fn();
    const lateBody = new ReadableStream<Uint8Array>({ cancel });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        peekPointerPublicEffect(fetchFn, "shrincsnet/shrincs.review", "site-current", 500),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(500);
      expect(yield* Fiber.join(fiber)).toBeUndefined();
    }));

    resolveFetch(new Response(lateBody, { status: 200 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("reads an exact MAX_POINTER_BYTES payload, URL-encodes the tag, and leaves signal non-aborted", async () => {
    const payload = new Uint8Array(MAX_POINTER_BYTES).fill(0x61);
    let observedUrl: string | undefined;
    let observedSignal: AbortSignal | undefined;
    const fetchFn: FetchLike = async (url, init) => {
      observedUrl = url;
      observedSignal = init?.signal ?? undefined;
      return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
    };

    const result = await peekPointerPublic(fetchFn, "shrincsnet/shrincs.review", "release/v1+beta");
    expect(observedUrl).toBe(`https://github.com/shrincsnet/shrincs.review/releases/download/release%2Fv1%2Bbeta/${POINTER_ASSET}`);
    expect(result).toEqual(Buffer.from(payload));
    expect(observedSignal?.aborted).toBe(false);
  });

  it("cancels non-OK response bodies (even when cancel rejects) and returns undefined", async () => {
    const cancel = vi.fn(async () => { throw new Error("cancel failed"); });
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetchFn: FetchLike = async () => new Response(body, { status: 404 });

    await expect(peekPointerPublic(fetchFn, "shrincsnet/shrincs.review", "site-current")).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("returns undefined on declared oversize, streaming oversize, null body, sync throw, and network rejection", async () => {
    const declaredCancel = vi.fn();
    const declaredBody = new ReadableStream<Uint8Array>({ cancel: declaredCancel });
    const declaredAcquire = vi.spyOn(declaredBody, "getReader");
    await expect(
      peekPointerPublic(
        async () => new Response(declaredBody, { status: 200, headers: { "content-length": String(MAX_POINTER_BYTES + 1) } }),
        "shrincsnet/shrincs.review",
        "site-current",
      ),
    ).resolves.toBeUndefined();
    expect(declaredAcquire).not.toHaveBeenCalled();
    expect(declaredCancel).toHaveBeenCalledTimes(1);

    const streamCancel = vi.fn();
    let chunksSent = 0;
    const streamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent++;
        controller.enqueue(chunksSent === 1 ? new Uint8Array(MAX_POINTER_BYTES) : new Uint8Array(1));
      },
      cancel: streamCancel,
    }, { highWaterMark: 0 });
    await expect(
      peekPointerPublic(async () => new Response(streamBody, { status: 200 }), "shrincsnet/shrincs.review", "site-current"),
    ).resolves.toBeUndefined();
    expect(streamCancel).toHaveBeenCalledTimes(1);
    expect(streamBody.locked).toBe(false);

    await expect(
      peekPointerPublic(async () => new Response(null, { status: 204 }), "shrincsnet/shrincs.review", "site-current"),
    ).resolves.toBeUndefined();

    await expect(
      peekPointerPublic(() => { throw new TypeError("sync boom"); }, "shrincsnet/shrincs.review", "site-current"),
    ).resolves.toBeUndefined();

    await expect(
      peekPointerPublic(async () => { throw new TypeError("network down"); }, "shrincsnet/shrincs.review", "site-current"),
    ).resolves.toBeUndefined();
  });
});

describe("readCappedEffect (acquireUseRelease & interruption)", () => {
  it("cancels and unlocks a stalled stream when interrupted via Fiber.interrupt", async () => {
    const { body, cancel, reading } = makeStalledStream();

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(readCappedEffect(body, undefined, 16));
      yield* reading.await;
      expect(body.locked).toBe(true);

      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    }));
  });

  it("preserves exact failure identity for non-Error and Error stream rejections while unlocking the reader", async () => {
    const rateLimited = new RateLimitedError(1500);
    for (const failure of [null, undefined, false, rateLimited] as const) {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(failure);
        },
        cancel,
      });
      const exit = await Effect.runPromiseExit(readCappedEffect(body, undefined, 16));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBe(failure);
      }
      expect(body.locked).toBe(false);
      expect(cancel).not.toHaveBeenCalled();
    }
  });
});

describe("uploadPhaseEffect & makeSiteDeployer orchestration", () => {
  it("uploadPhaseEffect drains started writes on failure and preserves original error identity", async () => {
    const failure = new Error("s3 put boom");
    const files = Array.from({ length: PUT_CONCURRENCY + 2 }, (_, i) => ({ path: `${i}.js`, body: new Uint8Array() }));
    let started = 0;
    let finished = 0;

    const exit = await Effect.runPromiseExit(
      uploadPhaseEffect(files, async (file) => {
        started++;
        if (file.path === "0.js") throw failure;
        await new Promise<void>((resolve) => setImmediate(resolve));
        finished++;
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBe(failure);
    }
    expect(started).toBe(PUT_CONCURRENCY);
    expect(finished).toBe(PUT_CONCURRENCY - 1);
  });

  it("makeSiteDeployer propagates unexpected port failures with original identity and logs no secrets", async () => {
    const env = {
      SITE_BUCKET: "public-site",
      DISTRIBUTION_ID: "E123",
      PLATFORM_REPO: "shrincsnet/shrincs.review",
      ATTESTATION_SIGNER_WORKFLOW: "shrincsnet/shrincs.review/.github/workflows/site.yml",
      BROKER_FUNCTION_NAME: "none",
      AWS_REGION: "us-east-1",
    };
    const boom = new Error("s3 getVersioned outage");
    const store = new MemoryObjectStore();
    store.getVersioned = async () => { throw boom; };
    const lines: string[] = [];
    const run = makeSiteDeployer(loadConfig(env), {
      invoker: new FakeInvoker({}),
      store,
      cdn: new FakeCdn(),
      logger: makeLogger({ fn: "site-deployer" }, (line) => void lines.push(line)),
    });

    await expect(run({ delivery: "d-err" })).rejects.toBe(boom);
    expect(lines).toEqual([]);
  });
});

describe("CloudFront invalidation deferral helpers (Effect)", () => {
  effectIt.effect("recognizes TooManyInvalidationsInProgress error variants and rejects non-matching errors", () =>
    Effect.gen(function* () {
      const variants = yield* Effect.sync(() => ({
        byName: isTooManyInvalidationsInProgress(Object.assign(new Error("quota"), { name: "TooManyInvalidationsInProgress" })),
        byHashSuffix: isTooManyInvalidationsInProgress(Object.assign(new Error("quota"), { name: "com.amazonaws.cloudfront#TooManyInvalidationsInProgress" })),
        byUpperCode: isTooManyInvalidationsInProgress(Object.assign(new Error("quota"), { Code: "TooManyInvalidationsInProgress" })),
        byLowerCode: isTooManyInvalidationsInProgress(Object.assign(new Error("quota"), { code: "TooManyInvalidationsInProgress" })),
        byMessageOnly: isTooManyInvalidationsInProgress(new Error("AWS CloudFront TooManyInvalidationsInProgress: retry later")),
        unrelatedError: isTooManyInvalidationsInProgress(new Error("network reset")),
        unrelatedCode: isTooManyInvalidationsInProgress(Object.assign(new Error("denied"), { name: "AccessDenied" })),
        nullVal: isTooManyInvalidationsInProgress(null),
        primitiveVal: isTooManyInvalidationsInProgress("TooManyInvalidationsInProgress"),
      }));

      expect(variants).toEqual({
        byName: true,
        byHashSuffix: true,
        byUpperCode: true,
        byLowerCode: true,
        byMessageOnly: true,
        unrelatedError: false,
        unrelatedCode: false,
        nullVal: false,
        primitiveVal: false,
      });
    }),
  );

  effectIt.effect("defers quota errors in Effect.result flow while propagating generic failures unchanged", () =>
    Effect.gen(function* () {
      const quotaErr = Object.assign(new Error("too many"), { name: "TooManyInvalidationsInProgress" });
      const genericErr = new Error("dns failure");

      const quotaOutcome = yield* Effect.result(Effect.fail(quotaErr));
      expect(quotaOutcome._tag).toBe("Failure");
      if (quotaOutcome._tag === "Failure") {
        expect(isTooManyInvalidationsInProgress(quotaOutcome.failure)).toBe(true);
      }

      const genericOutcome = yield* Effect.result(Effect.fail(genericErr));
      expect(genericOutcome._tag).toBe("Failure");
      if (genericOutcome._tag === "Failure") {
        expect(isTooManyInvalidationsInProgress(genericOutcome.failure)).toBe(false);
        expect(genericOutcome.failure).toBe(genericErr);
      }
    }),
  );

  effectIt.effect("builds deterministic CloudFront CallerReferences within the 128-character limit", () =>
    Effect.gen(function* () {
      const pointer = { sha: "a".repeat(40), run_id: 123456789 };
      const ref1 = yield* Effect.sync(() => invalidationCallerReference(pointer, ["/", "/index.html"]));
      const ref2 = yield* Effect.sync(() => invalidationCallerReference(pointer, ["/", "/index.html"]));
      const ref3 = yield* Effect.sync(() => invalidationCallerReference(pointer, ["/", "/about"]));

      expect(ref1).toBe(ref2);
      expect(ref1).not.toBe(ref3);
      expect(ref1).toMatch(/^site-[0-9a-f]{40}-123456789-[0-9a-f]{12}$/);
      expect(ref1.length).toBeLessThanOrEqual(128);
    }),
  );
});
