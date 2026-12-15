import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Latch } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import {
  ContentSync,
  GitHubContentFetcher,
  type ContentFetcher,
  type ContentReadCredential,
} from "../src/contentsync.ts";
import { FIXTURE, REAL_ROOT, makeEnv } from "./helpers.ts";

const REPO = "shrincsnet/shrincs.review";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeContentTarball(sha: string): Uint8Array {
  const tree = tempDir("csync-eff-tree-");
  cpSync(FIXTURE, tree, { recursive: true });
  cpSync(join(REAL_ROOT, "policy"), join(tree, "policy"), { recursive: true });
  cpSync(join(REAL_ROOT, "config"), join(tree, "config"), { recursive: true });
  const stage = tempDir("csync-eff-stage-");
  const top = `shrincsnet-shrincs.review-${sha.slice(0, 7)}`;
  cpSync(tree, join(stage, top), { recursive: true });
  const archive = join(tempDir("csync-eff-tar-"), "content.tar.gz");
  const result = spawnSync("tar", ["-czf", archive, "-C", stage, top]);
  expect(result.status).toBe(0);
  return readFileSync(archive);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.effect("interrupts an in-flight latestEffect fiber, aborts fetch, suppresses trace headers, and skips pending ETag", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    let requestSignal: AbortSignal | null | undefined;
    let capturedHeaders: Headers | undefined;
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      requestSignal = init?.signal;
      capturedHeaders = new Headers(init?.headers);
      started.openUnsafe();
      return await new Promise<Response>(() => {});
    });

    const fetcher = new GitHubContentFetcher(REPO, "ghs_test_token", 5_000);
    const fiber = yield* fetcher.latestEffect().pipe(
      Effect.provideService(FetchHttpClient.Fetch, mockFetch),
      Effect.forkScoped,
    );

    yield* started.await;
    expect(requestSignal?.aborted).toBe(false);
    expect(capturedHeaders?.has("traceparent")).toBe(false);
    expect(capturedHeaders?.has("b3")).toBe(false);

    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterrupts(exit.cause)).toBe(true);
    }
    expect(requestSignal?.aborted).toBe(true);

    // No ETag was recorded from the interrupted poll.
    const followupFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({ sha: SHA_B, commit: { committer: { date: "2026-12-14T00:00:00Z" } } }, { headers: { etag: '"e2"' } }),
    );
    const commit = yield* fetcher.latestEffect().pipe(
      Effect.provideService(FetchHttpClient.Fetch, followupFetch),
    );
    expect(commit).toEqual({ sha: SHA_B, date: "2026-12-14T00:00:00Z" });
    expect(new Headers(followupFetch.mock.calls[0]?.[1]?.headers).has("if-none-match")).toBe(false);
  }),
);

it.effect("interrupts credential acquisition when a commitEffect fiber is interrupted", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    let credentialSignal: AbortSignal | undefined;
    const mockFetch = vi.fn<typeof fetch>();
    const credential = vi.fn((signal: AbortSignal) => {
      credentialSignal = signal;
      started.openUnsafe();
      return new Promise<string>(() => {});
    });

    const fetcher = new GitHubContentFetcher(REPO, credential, 5_000, mockFetch);
    const fiber = yield* fetcher.commitEffect(SHA_B).pipe(Effect.forkScoped);

    yield* started.await;
    expect(credentialSignal?.aborted).toBe(false);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(credentialSignal?.aborted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  }),
);

it.effect("times out latestEffect at timeoutMs and tarballEffect at 4x timeoutMs on TestClock", () =>
  Effect.gen(function* () {
    const latestStarted = yield* Latch.make();
    const tarballStarted = yield* Latch.make();
    let latestSignal: AbortSignal | null | undefined;
    let tarballSignal: AbortSignal | null | undefined;
    const mockFetch = vi.fn<typeof fetch>()
      .mockImplementationOnce(async (_url, init) => {
        latestSignal = init?.signal;
        latestStarted.openUnsafe();
        return await new Promise<Response>(() => {});
      })
      .mockImplementationOnce(async (_url, init) => {
        tarballSignal = init?.signal;
        tarballStarted.openUnsafe();
        return new Response(new ReadableStream());
      });

    const fetcher = new GitHubContentFetcher(REPO, null, 200, mockFetch);

    const latestFiber = yield* fetcher.latestEffect().pipe(Effect.exit, Effect.forkScoped);
    yield* latestStarted.await;
    yield* TestClock.adjust(199);
    expect(latestFiber.pollUnsafe()).toBeUndefined();
    expect(latestSignal?.aborted).toBe(false);

    yield* TestClock.adjust(1);
    const latestExit = yield* Fiber.join(latestFiber);
    expect(Exit.isFailure(latestExit)).toBe(true);
    if (Exit.isFailure(latestExit)) {
      expect(Cause.squash(latestExit.cause)).toMatchObject({ message: "commits/main: request timed out" });
    }
    expect(latestSignal?.aborted).toBe(true);

    const tarballFiber = yield* fetcher.tarballEffect(SHA_B).pipe(Effect.exit, Effect.forkScoped);
    yield* tarballStarted.await;
    yield* TestClock.adjust(799);
    expect(tarballFiber.pollUnsafe()).toBeUndefined();
    expect(tarballSignal?.aborted).toBe(false);

    yield* TestClock.adjust(1);
    const tarballExit = yield* Fiber.join(tarballFiber);
    expect(Exit.isFailure(tarballExit)).toBe(true);
    if (Exit.isFailure(tarballExit)) {
      expect(Cause.squash(tarballExit.cause)).toMatchObject({ message: `tarball/${SHA_B}: request timed out` });
    }
    expect(tarballSignal?.aborted).toBe(true);
  }),
);

it.effect("invalidates a cached credential on HTTP 401, suppresses invalidate errors, and retries with a fresh token", () =>
  Effect.gen(function* () {
    const staleToken = "ghs_stale_secret_token";
    const freshToken = "ghs_fresh_secret_token";
    let currentToken = staleToken;
    const invalidated: string[] = [];

    const credential: ContentReadCredential = Object.assign(
      async (_signal: AbortSignal) => currentToken,
      {
        invalidate(used: string) {
          invalidated.push(used);
          if (currentToken === used) currentToken = freshToken;
          throw new Error(`secret invalidate detail: ${used}`);
        },
      },
    );

    const mockFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(`bad credentials ${staleToken}`, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ sha: SHA_B, commit: { committer: { date: "2026-12-14T01:00:00Z" } } }));

    const fetcher = new GitHubContentFetcher(REPO, credential, 5_000, mockFetch);

    const first = yield* fetcher.commitEffect(SHA_B).pipe(Effect.exit);
    expect(Exit.isFailure(first)).toBe(true);
    if (Exit.isFailure(first)) {
      const error = Cause.squash(first.cause) as Error;
      expect(error.message).toBe(`commits/${SHA_B}: HTTP 401`);
      expect(error.message).not.toContain(staleToken);
    }
    expect(invalidated).toEqual([staleToken]);

    const second = yield* fetcher.commitEffect(SHA_B);
    expect(second).toEqual({ sha: SHA_B, date: "2026-12-14T01:00:00Z" });
    expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${staleToken}`);
    expect(new Headers(mockFetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(`Bearer ${freshToken}`);
  }),
);

it("calls native *Effect methods directly from ContentSync without routing through Promise adapters", async () => {
  const { ctx } = makeEnv();
  const stateDir = tempDir("csync-eff-direct-");
  const tarball = makeContentTarball(SHA_B);
  const mockFetch = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ sha: SHA_B, commit: { committer: { date: "2026-12-14T02:00:00Z" } } }, { headers: { etag: '"e1"' } }))
    .mockResolvedValueOnce(Response.json({ status: "behind" }))
    .mockResolvedValueOnce(new Response(tarball));

  const fetcher = new GitHubContentFetcher(REPO, null, 5_000, mockFetch);
  const latestEffectSpy = vi.spyOn(fetcher, "latestEffect");
  const containsEffectSpy = vi.spyOn(fetcher, "containsEffect");
  const tarballToFileEffectSpy = vi.spyOn(fetcher, "tarballToFileEffect");
  const protoLatest = GitHubContentFetcher.prototype.latest;

  const sync = new ContentSync(ctx, { stateDir, fetcher, log: () => {} }, { sha: SHA_A, date: "2026-12-10T16:00:00Z" });
  expect(fetcher.latest).toBe(protoLatest);

  const outcome = await sync.sync();
  expect(outcome.status).toBe("imported");
  expect(outcome.sha).toBe(SHA_B);
  expect(latestEffectSpy).toHaveBeenCalledOnce();
  expect(containsEffectSpy).toHaveBeenCalledOnce();
  expect(tarballToFileEffectSpy).toHaveBeenCalledOnce();
});

it("keeps full compatibility with Promise-only ContentFetcher fakes and Effect-native custom fakes", async () => {
  const tarball = makeContentTarball(SHA_B);

  // 1) Promise-only fake (no *Effect methods at all)
  {
    const { ctx } = makeEnv();
    const stateDir = tempDir("csync-eff-promise-fake-");
    const calls: string[] = [];
    const promiseOnly: ContentFetcher = {
      async latest() {
        calls.push("latest");
        return { sha: SHA_B, date: "2026-12-14T02:00:00Z" };
      },
      async commit(sha) {
        calls.push(`commit:${sha}`);
        return { sha, date: "2026-12-14T02:00:00Z" };
      },
      async tarball() {
        calls.push("tarball");
        return tarball;
      },
    };
    const sync = new ContentSync(ctx, { stateDir, fetcher: promiseOnly, log: () => {} }, { sha: SHA_A, date: "2026-12-10T16:00:00Z" });
    const p1 = sync.sync();
    expect(sync.sync()).toBe(p1);
    const outcome = await p1;
    expect(outcome.status).toBe("imported");
    expect(calls).toEqual(["latest", "tarball"]);
  }

  // 2) Custom Effect-native fake: Promise methods must never be called when *Effect methods exist
  {
    const { ctx } = makeEnv();
    const stateDir = tempDir("csync-eff-native-fake-");
    const calls: string[] = [];
    const effectNative: ContentFetcher = {
      async latest() { throw new Error("Promise latest should not be called"); },
      async commit() { throw new Error("Promise commit should not be called"); },
      async tarball() { throw new Error("Promise tarball should not be called"); },
      latestEffect() {
        calls.push("latestEffect");
        return Effect.succeed({ sha: SHA_B, date: "2026-12-14T02:00:00Z" });
      },
      commitEffect(sha) {
        calls.push(`commitEffect:${sha}`);
        return Effect.succeed({ sha, date: "2026-12-14T02:00:00Z" });
      },
      tarballEffect() {
        calls.push("tarballEffect");
        return Effect.succeed(tarball);
      },
    };
    const sync = new ContentSync(ctx, { stateDir, fetcher: effectNative, log: () => {} }, { sha: SHA_A, date: "2026-12-10T16:00:00Z" });
    const outcome = await sync.sync();
    expect(outcome.status).toBe("imported");
    expect(calls).toEqual(["latestEffect", "tarballEffect"]);
  }
});

it("aborts an in-flight native fetch on ContentSync shutdown and cleans up without publishing", async () => {
  const { ctx } = makeEnv();
  const stateDir = tempDir("csync-eff-shutdown-");
  const started = Latch.makeUnsafe();
  let fetchSignal: AbortSignal | null | undefined;
  const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
    fetchSignal = init?.signal;
    started.openUnsafe();
    return await new Promise<Response>(() => {});
  });
  const fetcher = new GitHubContentFetcher(REPO, null, 30_000, mockFetch);
  const settleSpy = vi.spyOn(fetcher, "settle");
  const lines: string[] = [];
  const sync = new ContentSync(ctx, { stateDir, fetcher, log: (line) => lines.push(line) }, { sha: SHA_A });

  const running = sync.sync();
  await Effect.runPromise(started.await);
  expect(fetchSignal?.aborted).toBe(false);

  sync.stop();
  await sync.drain();

  expect(fetchSignal?.aborted).toBe(true);
  expect(await running).toEqual({ status: "failed", sha: null, error: "content sync cancelled" });
  expect(settleSpy).toHaveBeenCalledExactlyOnceWith(false);
  expect(sync.currentSha).toBe(SHA_A);
  expect(readdirSync(stateDir)).toEqual([]);
  expect(lines).toEqual([]);
});
