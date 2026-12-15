import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { startApiWorkers } from "../src/api-workers.ts";
import { GitHubPullReader, PR_RECONCILE, PullReadUnavailable, reconcileCandidates, reconcilePrs, reconcilePrsEffect, type PullState } from "../src/pr-reconcile.ts";
import { makeEnv } from "./helpers.ts";

function pendingPulls(count = 2) {
  const env = makeEnv();
  const at = "2020-01-01T00:00:00Z";
  const insert = env.ctx.db.prepare("INSERT INTO prs (pr, author, state, updated_at, failing_since) VALUES (?, 42, 'open', ?, ?)");
  for (let pr = 1; pr <= count; pr++) insert.run(pr, at, pr === 2 ? at : null);
  return env;
}

const closed: PullState = { state: "closed", merged: false, merged_at: null };
const emptyPass = { asked: 0, merged: [], closed: [], failed: 0 };

it.effect.each([25, 26])("shutdown interrupts the scheduled read with %i candidates", (count) =>
  Effect.gen(function* () {
    const { ctx } = pendingPulls(count);
    const database = vi.fn(() => ctx.db);
    const now = vi.fn(() => ctx.now());
    const tracked = { ...ctx, now, get db() { return database(); } };
    const checked = new Map([[2, 0]]);
    const log = vi.fn();
    const interrupted = vi.fn();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const pull = vi.fn((_pr: number) => Effect.promise(() => gate.then(() => closed)));
    const openPullNumbers = vi.fn(() => Effect.promise(() => gate.then(() => new Set([2]))));
    let shutdown!: AbortSignal;
    yield* Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        fetch: async () => new Response(),
        listen: () => ({ stop() {} }),
        sweep: vi.fn(),
        reconcileIntervalSeconds: PR_RECONCILE.intervalSeconds,
        reconcilePrs: (signal) => {
          shutdown = signal;
          return reconcilePrsEffect(tracked, { pull, openPullNumbers }, checked, signal, log).pipe(
            Effect.onInterrupt(() => Effect.sync(interrupted)),
          );
        },
      });
      yield* TestClock.adjust("179 seconds");
      expect(database).not.toHaveBeenCalled();
      yield* TestClock.adjust("1 second");
      expect(shutdown.aborted).toBe(false);
      yield* TestClock.adjust("3 minutes");
      expect(openPullNumbers.mock.calls).toEqual(count === 26 ? [[]] : []);
      expect(pull.mock.calls).toEqual(count === 25 ? [[2]] : []);
    }));
    expect(interrupted).toHaveBeenCalledOnce();
    expect(shutdown.aborted).toBe(true);
    finish();
    yield* TestClock.adjust("3 minutes");
    expect(database).toHaveBeenCalledOnce();
    expect(now).toHaveBeenCalledOnce();
    expect(pull).toHaveBeenCalledTimes(count === 25 ? 1 : 0);
    expect([...checked]).toEqual([[2, 0]]);
    expect(log).not.toHaveBeenCalled();
  }));

it("caches all listed candidates before limiting individual reads and rechecks after 20 minutes", async () => {
  const { ctx, clock } = pendingPulls(203);
  const checked = new Map<number, number>();
  const openPullNumbers = vi.fn(() => Effect.succeed(new Set([2, 203])));
  const pull = vi.fn((_pr: number) => Effect.succeed(null));
  expect(await reconcilePrs(ctx, { openPullNumbers, pull }, checked)).toEqual({ ...emptyPass, asked: 200 });
  expect(openPullNumbers).toHaveBeenCalledOnce();
  expect(pull.mock.calls.map(([pr]) => pr)).toEqual([1, ...Array.from({ length: 199 }, (_, i) => i + 3)]);
  clock.advance(20 * 60_000 - 1);
  expect(reconcileCandidates(ctx, checked)).toEqual([202]);
  clock.advance(1);
  expect(reconcileCandidates(ctx, checked, 203)).toHaveLength(203);
});

it("falls back on bulk rejection but preserves a synchronous throw without another read", async () => {
  const { ctx } = pendingPulls(26);
  const failure = new Error("listing failed");
  const pull = vi.fn(() => Effect.succeed(null));
  const checked = new Map<number, number>();
  await expect(reconcilePrs(ctx, { pull, openPullNumbers() { throw failure; } }, checked)).rejects.toBe(failure);
  expect(pull).not.toHaveBeenCalled();
  const reader = { pull, openPullNumbers: () => Effect.fail(failure) };
  expect(await reconcilePrs(ctx, reader, checked)).toEqual({ ...emptyPass, asked: 26 });
  expect(pull).toHaveBeenCalledTimes(26);
});

it.each([2, 26])("discards a late answer with %i candidates before clock, cache, or further reads", async (count) => {
  const { ctx } = pendingPulls(count);
  const now = vi.fn(() => ctx.now());
  const shutdown = new AbortController();
  const checked = new Map<number, number>();
  // Asynchronous answers, so the abort lands while the read is outstanding.
  const pull = vi.fn((_pr: number) => Effect.promise(async () => closed));
  const openPullNumbers = vi.fn(() => Effect.promise(async () => new Set([2])));
  const pass = reconcilePrs({ ...ctx, now }, { pull, openPullNumbers }, checked, shutdown.signal);
  if (count === 26) expect(openPullNumbers).toHaveBeenCalledOnce();
  else expect(pull).toHaveBeenCalledWith(2);
  shutdown.abort();
  expect(await pass).toEqual({ ...emptyPass, asked: count === 26 ? 0 : 1 });
  expect(await reconcilePrs({ ...ctx, now }, { pull, openPullNumbers }, checked, shutdown.signal)).toEqual(emptyPass);
  expect(now).toHaveBeenCalledOnce();
  expect(checked.size).toBe(0);
  expect(pull).toHaveBeenCalledTimes(count === 26 ? 0 : 1);
  expect(reconcileCandidates(ctx, checked)).toHaveLength(count);
});

it("preserves pass-level clock and logging errors at the Promise boundary", async () => {
  const { ctx } = pendingPulls();
  const failure = new Error("pass failed");
  const fail = (): never => { throw failure; };
  const pull = vi.fn(() => Effect.fail(new PullReadUnavailable({ reason: "HTTP 503" })));
  await expect(reconcilePrs({ ...ctx, now: fail }, { pull }, new Map())).rejects.toBe(failure);
  expect(pull).not.toHaveBeenCalled();
  await expect(reconcilePrs(ctx, { pull }, new Map(), undefined, fail)).rejects.toBe(failure);
  expect(pull).toHaveBeenCalledOnce();
});

it("recovers from a row write failure and caches a missing PR at the time of the answer", async () => {
  const { ctx } = pendingPulls();
  ctx.db.exec("CREATE TRIGGER reject_close BEFORE UPDATE ON prs BEGIN SELECT RAISE(ABORT, 'private detail'); END");
  const pull = (pr: number) => Effect.succeed(pr === 2 ? closed : null);
  const checked = new Map<number, number>();
  const log = vi.fn();
  let time = ctx.now().getTime();
  const result = await reconcilePrs({ ...ctx, now: () => new Date(++time) }, { pull }, checked, undefined, log);
  expect(result).toEqual({ ...emptyPass, asked: 2, failed: 1 });
  expect([...checked]).toEqual([[1, time]]);
  expect(log.mock.calls).toEqual([[JSON.stringify({ msg: "pr-reconcile.pass", ...result })]]);
});

it("counts a falsey synchronous throw during shutdown as a failed lookup", async () => {
  const shutdown = new AbortController();
  const pull = (): never => {
    shutdown.abort();
    throw undefined;
  };
  expect(await reconcilePrs(pendingPulls().ctx, { pull }, new Map(), shutdown.signal, vi.fn()))
    .toEqual({ ...emptyPass, asked: 1, failed: 1 });
});

it.effect("GitHubPullReader bounds a read by its timeout on the caller's clock and aborts the request", () =>
  Effect.gen(function* () {
    const fetchFn = vi.fn((_url: URL | string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const reader = new GitHubPullReader("o/r", "tok", fetchFn as typeof fetch, 1_000);
    const read = yield* Effect.forkChild(Effect.flip(reader.pull(1)));
    yield* TestClock.adjust("999 millis");
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.join(read)).toEqual(new PullReadUnavailable({ reason: "timed out" }));
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  }));
