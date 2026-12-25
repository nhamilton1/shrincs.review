// Regression for merge-train status freshness (issue #57126): a failed or delayed cycle must be visible in
// status.json, must distinguish cycle start from the last successful publish, and must never advance the old PR
// snapshot's updated_at as if a new scan had completed.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  backoffPassFailures,
  LOCK_LEASE_MS,
  LOCK_RENEW_EVERY,
  LockLost,
  makeStatusContext,
  publishCycleFailure,
  publishFreshCycle,
  publishStatusHeartbeat,
  runMonitoredCycle,
  STATUS_STALLED_AFTER_MS,
  withHeldLease,
  withLockHeartbeat,
} from "../src/host.ts";
import { causeSummary } from "../src/log.ts";
import { StatusBook } from "../src/publish.ts";
import { TrainStateError } from "../src/train.ts";

type Json = Record<string, any>;
const iso = (ms: number) => new Date(ms).toISOString();
const clone = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

const fields = { mode: "live", eligible: 80, skips: { "record-pr-missing": 1 }, graphqlRemaining: 900 };

function captureLogger(logs: Json[]) {
  return Logger.make(({ message, fiber, cause }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    const summary = causeSummary(cause);
    logs.push({
      msg: Array.isArray(message) ? message.join(" ") : String(message),
      ...annotations,
      ...(summary ? { cause: summary } : {}),
    });
  });
}

function setup(
  nowMs: number,
  opts: {
    readonly failOnce?: boolean;
    readonly delayMs?: (docs: Json) => number;
  } = {},
) {
  const calls: Json[] = [];
  let failNext = opts.failOnce ?? false;
  const book = new StatusBook();
  const publishDocs = (docs: Record<string, unknown>) =>
    Effect.suspend(() => {
      const doc = clone(docs);
      const delay = opts.delayMs?.(doc) ?? 0;
      const record = Effect.suspend(() => {
        calls.push(doc);
        if (failNext) {
          failNext = false;
          return Effect.fail(new Error("s3 unavailable: internal endpoint detail"));
        }
        return Effect.void;
      });
      return delay > 0 ? Effect.sleep(Duration.millis(delay)).pipe(Effect.andThen(record)) : record;
    });
  const make = makeStatusContext({ book, mode: "live", publishDocs });
  const failNextPublish = () => void (failNext = true);
  return { calls, book, make, failNextPublish };
}

const statusOf = (call: Json): Json => call["status.json"] as Json;
const lastStatus = (calls: readonly Json[]): Json => statusOf(calls[calls.length - 1]!);

describe("merge-train status freshness (#57126)", () => {
  it("publishes a cycle-start heartbeat, then fresh docs with cycle start, finish and last success distinguished", async () => {
    const t0 = Date.parse("2026-12-17T00:14:31.972Z");
    const t1 = t0 + 102_000;
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, book, make } = setup(t0);
      const ctx = yield* make;

      const exit = yield* runMonitoredCycle(ctx, t0, Effect.succeed("ok"));
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(calls).toHaveLength(1);
      expect(statusOf(calls[0]!)).toMatchObject({
        updated_at: null,
        heartbeat_at: iso(t0),
        cycle_started_at: iso(t0),
        cycle_finished_at: null,
        cycle_in_progress: true,
        stalled: false,
        stale: true,
        last_success_at: null,
        last_success_age_ms: null,
        last_failure: null,
        last_publish_failure: null,
      });

      book.set(56804, { state: "skipped", reason: "record-pr-missing" }, t1);
      yield* TestClock.setTime(t1);
      expect(yield* publishFreshCycle(ctx, t0, t1, fields)).toBe(true);

      const fresh = calls[calls.length - 1]!;
      expect(Object.keys(fresh)).toEqual(["prs.json", "batches.json", "status.json"]);
      expect(statusOf(fresh)).toMatchObject({
        updated_at: iso(t1),
        heartbeat_at: iso(t1),
        cycle_started_at: iso(t0),
        cycle_finished_at: iso(t1),
        cycle_in_progress: false,
        stalled: false,
        stale: false,
        last_success_at: iso(t1),
        last_success_age_ms: 0,
        last_failure: null,
        last_publish_failure: null,
        eligible: 80,
      });
      expect(fresh["prs.json"]!.updated_at).toBe(iso(t1));
      expect(fresh["prs.json"]!.prs["56804"]).toMatchObject({ state: "skipped", reason: "record-pr-missing", at: iso(t1) });
      expect(fresh["batches.json"]!.updated_at).toBe(iso(t1));
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("a failed cycle publishes only a stable failure category without advancing old PR/batches data as fresh", async () => {
    const lastSuccess = Date.parse("2026-12-17T00:16:13.171Z");
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const failedAt = t0 + 15_000;
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(lastSuccess);
      const { calls, book, make } = setup(lastSuccess);
      const ctx = yield* make;
      book.set(56804, { state: "skipped", reason: "record-pr-missing" }, lastSuccess);
      expect(yield* publishFreshCycle(ctx, lastSuccess - 1_000, lastSuccess, fields)).toBe(true);
      const beforeFailure = calls.length;

      yield* TestClock.setTime(t0);
      const exit = yield* runMonitoredCycle(
        ctx,
        t0,
        Effect.gen(function* () {
          yield* TestClock.adjust(Duration.millis(15_000));
          return yield* Effect.fail(new TrainStateError({ operation: "test.cycle", cause: "boom" }));
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);

      const during = calls.slice(beforeFailure);
      // Start heartbeat and failure heartbeat: status.json only; prs.json and batches.json are not rewritten.
      expect(during).toHaveLength(2);
      for (const call of during) expect(Object.keys(call)).toEqual(["status.json"]);

      const failure = statusOf(during[1]!);
      expect(failure).toMatchObject({
        updated_at: iso(lastSuccess),
        heartbeat_at: iso(failedAt),
        cycle_started_at: iso(t0),
        cycle_finished_at: iso(failedAt),
        cycle_in_progress: false,
        stalled: false,
        stale: true,
        last_success_at: iso(lastSuccess),
        last_success_age_ms: failedAt - lastSuccess,
        last_failure: {
          at: iso(failedAt),
          started_at: iso(t0),
          error: "state_error",
        },
        last_publish_failure: null,
      });
      expect(JSON.stringify(failure)).not.toContain("boom");
      expect(failure.updated_at).not.toBe(iso(failedAt));
      expect(failure.heartbeat_at).toBe(iso(failedAt));
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    const logged = logs.find((l) => l.msg === "train.cycle-failed");
    expect(logged).toMatchObject({ category: "state_error", cause: "Train.StateError" });
  });

  it("publishes stable categories for arbitrary cycle errors while keeping exception details in logs", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const exit = yield* runMonitoredCycle(
        ctx,
        t0,
        Effect.fail(new Error("internal token=secret must stay private")),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toHaveLength(2);
      const failure = lastStatus(calls);
      expect(failure.last_failure).toMatchObject({ error: "cycle_error" });
      expect(JSON.stringify(calls)).not.toContain("secret");
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    const logged = logs.find((l) => l.msg === "train.cycle-failed");
    expect(logged).toMatchObject({ category: "cycle_error" });
    expect(logged!.cause).toContain("internal token=secret must stay private");
  });

  it("a delayed cycle heartbeats as stale and then stalled while leaving the PR snapshot timestamp at last success", async () => {
    const lastSuccess = Date.parse("2026-12-17T00:16:13.171Z");
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const cycleDurationMs = STATUS_STALLED_AFTER_MS + 5 * 60_000;
    const finishedAt = t0 + cycleDurationMs;
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(lastSuccess);
      const { calls, book, make } = setup(lastSuccess);
      const ctx = yield* make;
      book.set(56804, { state: "skipped", reason: "record-pr-missing" }, lastSuccess);
      expect(yield* publishFreshCycle(ctx, lastSuccess - 1_000, lastSuccess, fields)).toBe(true);
      const beforeDelay = calls.length;

      yield* TestClock.setTime(t0);
      const fiber = yield* Effect.forkChild(
        runMonitoredCycle(ctx, t0, Effect.sleep(Duration.millis(cycleDurationMs)).pipe(Effect.as("done"))),
      );
      yield* Effect.yieldNow;
      expect(statusOf(calls[beforeDelay]!)).toMatchObject({
        updated_at: iso(lastSuccess),
        heartbeat_at: iso(t0),
        cycle_started_at: iso(t0),
        cycle_in_progress: true,
        stalled: false,
        stale: true,
        last_success_at: iso(lastSuccess),
        last_success_age_ms: t0 - lastSuccess,
      });

      yield* TestClock.adjust(Duration.millis(STATUS_STALLED_AFTER_MS - 1_000));
      let latest = lastStatus(calls);
      expect(latest).toMatchObject({
        updated_at: iso(lastSuccess),
        cycle_started_at: iso(t0),
        cycle_in_progress: true,
        stalled: false,
        stale: true,
        last_success_at: iso(lastSuccess),
      });
      expect(latest.last_success_age_ms).toBeGreaterThan(0);
      expect(latest.heartbeat_at).not.toBe(iso(t0));

      yield* TestClock.adjust(Duration.seconds(30));
      latest = lastStatus(calls);
      expect(latest).toMatchObject({
        updated_at: iso(lastSuccess),
        cycle_started_at: iso(t0),
        cycle_in_progress: true,
        stalled: true,
        stale: true,
        last_success_at: iso(lastSuccess),
      });
      expect(latest.last_success_age_ms).toBeGreaterThanOrEqual(STATUS_STALLED_AFTER_MS);
      // No heartbeat during a delayed cycle touches the old PR/batches snapshots.
      for (const call of calls.slice(beforeDelay)) expect(Object.keys(call)).toEqual(["status.json"]);

      yield* TestClock.adjust(Duration.millis(cycleDurationMs - (STATUS_STALLED_AFTER_MS - 1_000) - 30_000));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) expect(exit.value).toBe("done");

      const afterFinish = calls.length;
      yield* TestClock.adjust(Duration.minutes(5));
      expect(calls.length).toBe(afterFinish);

      // A later fresh publish clears the in-progress/stalled state and advances the snapshot timestamp.
      yield* TestClock.setTime(finishedAt);
      expect(yield* publishFreshCycle(ctx, t0, finishedAt, fields)).toBe(true);
      expect(statusOf(calls[calls.length - 1]!)).toMatchObject({
        updated_at: iso(finishedAt),
        cycle_finished_at: iso(finishedAt),
        cycle_in_progress: false,
        stalled: false,
        stale: false,
        last_success_at: iso(finishedAt),
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("a failed publish keeps the last successful publish timestamp and publishes only a stable category", async () => {
    const lastSuccess = Date.parse("2026-12-17T00:16:13.171Z");
    const t1 = Date.parse("2026-12-17T00:18:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(lastSuccess);
      const { calls, book, make, failNextPublish } = setup(lastSuccess);
      const ctx = yield* make;
      book.set(56804, { state: "skipped", reason: "record-pr-missing" }, lastSuccess);
      yield* publishFreshCycle(ctx, lastSuccess - 1_000, lastSuccess, fields);
      const beforeFailedPublish = calls.length;
      failNextPublish();
      yield* TestClock.setTime(t1);
      expect(yield* publishFreshCycle(ctx, lastSuccess, t1, fields)).toBe(false);
      expect(calls).toHaveLength(beforeFailedPublish + 2);
      const status = lastStatus(calls);
      expect(status).toMatchObject({
        updated_at: iso(lastSuccess),
        heartbeat_at: iso(t1),
        cycle_started_at: iso(lastSuccess),
        cycle_finished_at: iso(t1),
        stale: true,
        last_success_at: iso(lastSuccess),
        last_failure: null,
        last_publish_failure: expect.objectContaining({ at: iso(t1), error: "publish_error" }),
      });
      expect(JSON.stringify(calls)).not.toContain("s3 unavailable");
      expect(JSON.stringify(calls)).not.toContain("internal endpoint detail");
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    const logged = logs.find((l) => l.msg === "train.publish-failed");
    expect(logged).toMatchObject({ category: "publish_error" });
    expect(logged!.error).toContain("s3 unavailable: internal endpoint detail");
  });

  it("a restarted process heartbeats with null timestamps and empty counts that consumers can classify as stale", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const exit = yield* runMonitoredCycle(ctx, t0, Effect.succeed("ok"));
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(calls).toHaveLength(1);
      const restarted = statusOf(calls[0]!);
      expect(restarted).toMatchObject({
        schema: "shrincs-merge-train-status/1",
        updated_at: null,
        heartbeat_at: iso(t0),
        cycle_started_at: iso(t0),
        cycle_finished_at: null,
        last_success_at: null,
        last_success_age_ms: null,
        mode: "live",
        eligible: 0,
        skipped: {},
        graphql_remaining: null,
        last_cycle: null,
        cycle_in_progress: true,
        stalled: false,
        stale: true,
        last_failure: null,
        last_publish_failure: null,
      });
      // A reader must not derive an age or freshness from a missing timestamp: null stays null, stale stays true.
      expect(Date.parse(String(restarted.heartbeat_at))).toBe(t0);
      expect(restarted.updated_at).not.toBe(restarted.heartbeat_at);
      expect(Object.is(restarted.last_success_age_ms, null)).toBe(true);

      // The startup heartbeat is valid JSON that survives serialization unchanged for the status consumer.
      expect(JSON.parse(JSON.stringify(restarted))).toEqual(restarted);

      // After a restart and a fresh cycle, consumers get a concrete timestamp and stale clears.
      const t1 = t0 + 20_000;
      yield* TestClock.setTime(t1);
      expect(yield* publishFreshCycle(ctx, t0, t1, fields)).toBe(true);
      const fresh = lastStatus(calls);
      expect(fresh).toMatchObject({
        updated_at: iso(t1),
        last_success_at: iso(t1),
        last_success_age_ms: 0,
        stale: false,
        cycle_in_progress: false,
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("renews the writer lease during the initial heartbeat and during a delayed publish", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const renewals: number[] = [];
      const renew = Effect.gen(function* () {
        renewals.push(yield* Clock.currentTimeMillis);
        return true;
      });

      const heartbeatSetup = setup(t0, {
        delayMs: (docs) => (Object.keys(docs).length === 1 ? 65_000 : 0),
      });
      const heartbeatCtx = yield* heartbeatSetup.make;
      const heartbeatFiber = yield* Effect.forkChild(
        withLockHeartbeat(renew, "me", runMonitoredCycle(heartbeatCtx, t0, Effect.succeed("ok"))),
      );
      yield* Effect.yieldNow;
      expect(heartbeatSetup.calls).toHaveLength(0);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      expect(renewals).toEqual([t0 + 30_000, t0 + 60_000]);
      yield* TestClock.adjust(Duration.seconds(5));
      const heartbeatExit = yield* Fiber.join(heartbeatFiber);
      expect(Exit.isSuccess(heartbeatExit)).toBe(true);
      expect(heartbeatSetup.calls).toHaveLength(1);

      const t1 = Date.parse("2026-12-17T00:20:00.000Z");
      yield* TestClock.setTime(t1);
      const publishRenewals: number[] = [];
      const publishRenew = Effect.gen(function* () {
        publishRenewals.push(yield* Clock.currentTimeMillis);
        return true;
      });
      const publishSetup = setup(t1, { delayMs: () => 65_000 });
      const publishCtx = yield* publishSetup.make;
      const publishFiber = yield* Effect.forkChild(
        withLockHeartbeat(publishRenew, "me", publishFreshCycle(publishCtx, t1, t1 + 1_000, fields)),
      );
      yield* Effect.yieldNow;
      expect(publishSetup.calls).toHaveLength(0);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      expect(publishRenewals).toEqual([t1 + 30_000, t1 + 60_000]);
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Fiber.join(publishFiber)).toBe(true);
      expect(publishSetup.calls).toHaveLength(1);
      expect(Object.keys(publishSetup.calls[0]!)).toEqual(["prs.json", "batches.json", "status.json"]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("renewal errors expire the lease without any successful renewal, clear ownership and stop publication", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const renewals: number[] = [];
      const renew = Effect.gen(function* () {
        renewals.push(yield* Clock.currentTimeMillis);
        return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" }));
      });
      let workFinished = false;
      const work = Effect.sleep(Duration.seconds(600)).pipe(
        Effect.andThen(Effect.sync(() => void (workFinished = true))),
      );
      const fiber = yield* Effect.forkChild(Effect.exit(withHeldLease(
        ctx.lockHeld,
        renew,
        "me",
        runMonitoredCycle(ctx, t0, work),
      )));
      yield* Effect.yieldNow;
      expect(calls).toHaveLength(1);
      expect(yield* Ref.get(ctx.lockHeld)).toBe(true);

      // Nine failed renewals over 270 s stay inside the 300 s lease: heartbeat status still publishes.
      for (let i = 0; i < 9; i++) yield* TestClock.adjust(LOCK_RENEW_EVERY);
      expect(renewals).toEqual(Array.from({ length: 9 }, (_, i) => t0 + (i + 1) * 30_000));
      expect(yield* Ref.get(ctx.lockHeld)).toBe(true);
      expect(calls).toHaveLength(10);
      for (const call of calls) expect(Object.keys(call)).toEqual(["status.json"]);

      // Before the lease boundary the writer is still unexpired; at the boundary the independent deadline expires
      // it without waiting for another renewal.
      yield* TestClock.adjust(Duration.seconds(29));
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.seconds(1));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(workFinished).toBe(false);
      expect(yield* Ref.get(ctx.lockHeld)).toBe(false);
      expect(renewals).toHaveLength(9);
      expect(renewals[8]).toBe(t0 + LOCK_LEASE_MS - 30_000);
      for (const call of calls) expect(Object.keys(call)).toEqual(["status.json"]);
      expect(lastStatus(calls)).toMatchObject({ cycle_in_progress: true, last_failure: null, stale: true });

      // An expired writer cannot write a failure heartbeat, a fresh cycle or another heartbeat over a successor.
      const afterExpiry = calls.length;
      yield* publishCycleFailure(ctx, t0, t0 + 330_000, "state_error");
      yield* publishStatusHeartbeat(ctx, t0 + 330_000);
      expect(yield* publishFreshCycle(ctx, t0, t0 + 330_000, fields)).toBe(false);
      expect(calls).toHaveLength(afterExpiry);
      expect(yield* Ref.get(ctx.freshness)).toMatchObject({ lastFailure: null, lastPublishFailure: null });
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    const expired = logs.find((l) => l.msg === "train.lock-expired");
    expect(expired).toMatchObject({ owner: "me", since_last_renewal_ms: LOCK_LEASE_MS, lease_ms: LOCK_LEASE_MS });
    expect(logs.some((l) => l.msg === "train.lock-renew-failed")).toBe(true);
    expect(logs.some((l) => l.msg === "train.failure-status-skipped")).toBe(false);
    expect(logs.filter((l) => l.msg === "train.publish-skipped").map((l) => l.operation)).toEqual([
      "cycle-failure",
      "heartbeat",
      "fresh-cycle",
    ]);
    expect(logs.filter((l) => l.msg === "train.publish-skipped").every((l) => l.reason === "lock_not_held")).toBe(true);
  });

  it("a successful renewal resets the lease deadline after earlier renewal errors", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      let calls = 0;
      const renew = Effect.gen(function* () {
        calls++;
        // Fail at 30 s, succeed at 60 s, then fail every time after that.
        if (calls === 2) return true;
        return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" }));
      });
      const fiber = yield* Effect.forkChild(Effect.exit(withLockHeartbeat(
        renew,
        "me",
        Effect.sleep(Duration.minutes(15)).pipe(Effect.as("done")),
      )));
      yield* Effect.yieldNow;
      // At 60 s the successful renewal extends the deadline from 30 s to 360 s.
      for (let i = 0; i < 11; i++) yield* TestClock.adjust(LOCK_RENEW_EVERY);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.seconds(29));
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.seconds(1));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("a slow renewal that fails after the lease deadline cannot keep the writer alive", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const renewals: number[] = [];
      const renew = Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        renewals.push(at);
        if (at < t0 + LOCK_LEASE_MS - Duration.toMillis(LOCK_RENEW_EVERY)) {
          return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" }));
        }
        yield* Effect.sleep(Duration.seconds(40));
        return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "late timeout" }));
      });
      let finished = false;
      const work = Effect.sleep(Duration.minutes(10)).pipe(
        Effect.andThen(Effect.sync(() => void (finished = true))),
      );
      const fiber = yield* Effect.forkChild(Effect.exit(withHeldLease(
        ctx.lockHeld,
        renew,
        "me",
        runMonitoredCycle(ctx, t0, work),
      )));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(300));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(finished).toBe(false);
      expect(renewals).toHaveLength(9);
      expect(renewals.at(-1)).toBe(t0 + LOCK_LEASE_MS - 30_000);
      expect(yield* Ref.get(ctx.lockHeld)).toBe(false);
      const afterExpiry = calls.length;
      yield* publishStatusHeartbeat(ctx, t0 + LOCK_LEASE_MS);
      yield* publishCycleFailure(ctx, t0, t0 + LOCK_LEASE_MS, "state_error");
      expect(yield* publishFreshCycle(ctx, t0, t0 + LOCK_LEASE_MS, fields)).toBe(false);
      expect(calls).toHaveLength(afterExpiry);
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    const expired = logs.find((l) => l.msg === "train.lock-expired");
    expect(expired).toMatchObject({ owner: "me", since_last_renewal_ms: LOCK_LEASE_MS, lease_ms: LOCK_LEASE_MS });
    expect(logs.some((l) => l.msg === "train.lock-renew-failed")).toBe(true);
  });

  it("a late-success renewal arriving after expiry does not reset ownership", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const renew = Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        if (at < t0 + LOCK_LEASE_MS - Duration.toMillis(LOCK_RENEW_EVERY)) {
          return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" }));
        }
        yield* Effect.sleep(Duration.seconds(40));
        return true;
      });
      let finished = false;
      const work = Effect.sleep(Duration.minutes(10)).pipe(
        Effect.andThen(Effect.sync(() => void (finished = true))),
      );
      const fiber = yield* Effect.forkChild(Effect.exit(withHeldLease(
        ctx.lockHeld,
        renew,
        "me",
        runMonitoredCycle(ctx, t0, work),
      )));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(300));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(finished).toBe(false);
      expect(yield* Ref.get(ctx.lockHeld)).toBe(false);
      const afterExpiry = calls.length;
      expect(afterExpiry).toBeGreaterThan(0);
      yield* publishStatusHeartbeat(ctx, t0 + 301_000);
      expect(calls).toHaveLength(afterExpiry);
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    expect(logs.find((l) => l.msg === "train.lock-expired")).toMatchObject({
      since_last_renewal_ms: LOCK_LEASE_MS,
      lease_ms: LOCK_LEASE_MS,
    });
  });

  it("a hung renewal is canceled at the lease deadline", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { make } = setup(t0);
      const ctx = yield* make;
      let renewals = 0;
      const renew = Effect.gen(function* () {
        renewals++;
        yield* Effect.never;
        return true;
      });
      let finished = false;
      const work = Effect.sleep(Duration.minutes(10)).pipe(
        Effect.andThen(Effect.sync(() => void (finished = true))),
      );
      const fiber = yield* Effect.forkChild(Effect.exit(withHeldLease(
        ctx.lockHeld,
        renew,
        "me",
        work,
      )));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(LOCK_LEASE_MS - 1));
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.millis(1));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(finished).toBe(false);
      expect(renewals).toBe(1);
      expect(yield* Ref.get(ctx.lockHeld)).toBe(false);
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    expect(logs.find((l) => l.msg === "train.lock-expired")).toMatchObject({
      since_last_renewal_ms: LOCK_LEASE_MS,
      lease_ms: LOCK_LEASE_MS,
    });
  });

  it("times the lease from the grant request start and stops a completion just past expiry", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const acquiredAt = t0 + 100_000;
    const remainingMs = LOCK_LEASE_MS - 100_000;
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(acquiredAt);
      const { make } = setup(acquiredAt);
      const ctx = yield* make;
      const renewals: number[] = [];
      const renew = Effect.gen(function* () {
        renewals.push(yield* Clock.currentTimeMillis);
        return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" }));
      });
      let finished = false;
      const work = Effect.sleep(Duration.millis(remainingMs + 1)).pipe(
        Effect.andThen(Effect.sync(() => void (finished = true))),
      );
      const fiber = yield* Effect.forkChild(Effect.exit(withHeldLease(
        ctx.lockHeld,
        renew,
        "me",
        work,
        { grantRequestedAtMs: t0 },
      )));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(remainingMs));
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(finished).toBe(false);
      expect(yield* Ref.get(ctx.lockHeld)).toBe(false);
      expect(renewals[0]).toBe(acquiredAt);
      expect(renewals.at(-1)).toBe(t0 + LOCK_LEASE_MS - 20_000);
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    expect(logs.find((l) => l.msg === "train.lock-expired")).toMatchObject({
      owner: "me",
      since_last_renewal_ms: LOCK_LEASE_MS,
      lease_ms: LOCK_LEASE_MS,
    });
  });

  it("never starts work or publishes when the grant arrives at expiry", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* TestClock.setTime(LOCK_LEASE_MS);
      const held = yield* Ref.make(false);
      const actions: string[] = [];
      const exit = yield* Effect.exit(withHeldLease(
        held,
        Effect.sync(() => { actions.push("renew"); return true; }),
        "me",
        Effect.sync(() => actions.push("start cycle")),
        { grantRequestedAtMs: 0 },
      ));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost" });
      }
      expect(actions).toEqual([]);
      expect(yield* Ref.get(held)).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())));
  });

  it("a completion one millisecond before expiry succeeds and cancellation stops renewals", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const renewals: number[] = [];
      let lost = 0;
      const renew = Effect.gen(function* () {
        renewals.push(yield* Clock.currentTimeMillis);
        return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" }));
      });
      const completed = yield* Effect.forkChild(withLockHeartbeat(
        renew,
        "me",
        Effect.sleep(Duration.millis(LOCK_LEASE_MS - 1)).pipe(Effect.as("done")),
        { onLost: () => Effect.sync(() => void (lost++)) },
      ));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(LOCK_LEASE_MS - 1));
      expect(yield* Fiber.join(completed)).toBe("done");
      expect(lost).toBe(0);

      const beforeCancel = renewals.length;
      const cancelled = yield* Effect.forkChild(withLockHeartbeat(
        Effect.gen(function* () {
          renewals.push(yield* Clock.currentTimeMillis);
          return true;
        }),
        "me",
        Effect.never,
        { onLost: () => Effect.sync(() => void (lost++)) },
      ));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(60));
      expect(renewals.length).toBe(beforeCancel + 2);
      yield* Fiber.interrupt(cancelled);
      yield* TestClock.adjust(Duration.minutes(2));
      expect(renewals.length).toBe(beforeCancel + 2);
      expect(lost).toBe(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("backs off for a minute after acquisition or waiting-status failures and keeps running", async () => {
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-17T00:17:00.000Z"));
      let attempts = 0;
      const pass = Effect.gen(function* () {
        attempts++;
        if (attempts === 1) {
          return yield* Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "acquisition failed" }));
        }
        if (attempts === 2) {
          return yield* Effect.fail(new TrainStateError({ operation: "dynamo.status", cause: "waiting status failed" }));
        }
        yield* Effect.sleep(Duration.minutes(5));
      });
      const fiber = yield* Effect.forkChild(backoffPassFailures(pass).pipe(Effect.repeat(Schedule.forever)));
      yield* Effect.yieldNow;
      expect(attempts).toBe(1);
      yield* TestClock.adjust(Duration.seconds(59));
      expect(attempts).toBe(1);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(attempts).toBe(2);
      yield* TestClock.adjust(Duration.seconds(59));
      expect(attempts).toBe(2);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(attempts).toBe(3);
      yield* Fiber.interrupt(fiber);

      const interrupted = yield* Effect.exit(backoffPassFailures(Effect.interrupt));
      expect(Exit.isFailure(interrupted)).toBe(true);
      if (Exit.isFailure(interrupted)) expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    const errors = logs.filter((l) => l.msg === "train.error");
    expect(errors).toHaveLength(2);
    expect(errors.map((l) => l.cause)).toEqual(["Train.StateError", "Train.StateError"]);
  });

  it("a partial publish failure does not advance last_success_at and leaves old status data marked stale", async () => {
    const lastSuccess = Date.parse("2026-12-17T00:16:13.171Z");
    const t1 = Date.parse("2026-12-17T00:18:00.000Z");
    const logs: Json[] = [];
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(lastSuccess);
      const calls: Json[] = [];
      let failStatusOnce = false;
      const book = new StatusBook();
      const publishDocs = (docs: Record<string, unknown>) =>
        Effect.gen(function* () {
          // Simulate publish()'s sequential PUTs: earlier documents can land before a later document fails.
          for (const [name, doc] of Object.entries(docs)) {
            if (name === "status.json" && failStatusOnce) {
              failStatusOnce = false;
              return yield* Effect.fail(new Error("s3 status put failed"));
            }
            calls.push({ [name]: clone(doc) });
          }
        });
      const ctx = yield* makeStatusContext({ book, mode: "live", publishDocs });
      book.set(56804, { state: "skipped", reason: "record-pr-missing" }, lastSuccess);
      expect(yield* publishFreshCycle(ctx, lastSuccess - 1_000, lastSuccess, fields)).toBe(true);
      const before = calls.length;
      failStatusOnce = true;
      yield* TestClock.setTime(t1);
      expect(yield* publishFreshCycle(ctx, lastSuccess, t1, fields)).toBe(false);
      const partial = calls.slice(before);
      // prs.json and batches.json landed with the new timestamp, but status.json did not; the heartbeat then
      // republishes status.json with the old updated_at and the failure category.
      expect(partial.map((c) => Object.keys(c)[0])).toEqual(["prs.json", "batches.json", "status.json"]);
      expect(partial[0]!["prs.json"]!.updated_at).toBe(iso(t1));
      expect(partial[1]!["batches.json"]!.updated_at).toBe(iso(t1));
      expect(partial[2]!["status.json"]).toMatchObject({
        updated_at: iso(lastSuccess),
        heartbeat_at: iso(t1),
        last_success_at: iso(lastSuccess),
        stale: true,
        last_publish_failure: expect.objectContaining({ at: iso(t1), error: "publish_error" }),
      });
      expect(JSON.stringify(partial)).not.toContain("s3 status put failed");
    });
    await Effect.runPromise(
      program.pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([captureLogger(logs)])))),
    );
    expect(logs.find((l) => l.msg === "train.publish-failed")).toMatchObject({ category: "publish_error" });
  });

  it("does not treat an already-started external put as undone when the lease is lost", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const sent: string[] = [];
      let release = false;
      const book = new StatusBook();
      const publishDocs = (docs: Record<string, unknown>) =>
        Effect.suspend(() => {
          if ("prs.json" in docs) {
            // The first PUT has left the process; it will still complete at the external store even if this fiber
            // is interrupted. Interruption only stops the remaining documents.
            sent.push("prs.json");
            return Effect.sleep(Duration.seconds(65)).pipe(Effect.andThen(Effect.sync(() => void (release = true))));
          }
          sent.push(...Object.keys(docs));
          return Effect.void;
        });
      const ctx = yield* makeStatusContext({ book, mode: "live", publishDocs });
      const fiber = yield* Effect.forkChild(Effect.exit(withHeldLease(
        ctx.lockHeld,
        Effect.succeed(false),
        "me",
        publishFreshCycle(ctx, t0, t0 + 1_000, fields),
      )));
      yield* Effect.yieldNow;
      expect(sent).toEqual(["prs.json"]);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(sent).toEqual(["prs.json"]);
      expect(release).toBe(false);
      expect(yield* Ref.get(ctx.freshness)).toMatchObject({ lastSuccessAtMs: null, lastPublishFailure: null });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("a writer that loses its lease interrupts a delayed publish and cannot publish failure status", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0, { delayMs: (docs) => ("prs.json" in docs ? 65_000 : 0) });
      const ctx = yield* make;
      const fiber = yield* Effect.forkChild(
        Effect.exit(withHeldLease(
          ctx.lockHeld,
          Effect.succeed(false),
          "me",
          publishFreshCycle(ctx, t0, t0 + 1_000, fields),
        )),
      );
      yield* Effect.yieldNow;
      expect(calls).toHaveLength(0);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(calls).toHaveLength(0);

      // A detained/lost writer must not write a failure heartbeat over its successor's status.
      yield* publishCycleFailure(ctx, t0, t0 + 30_000, "state_error");
      yield* publishStatusHeartbeat(ctx, t0 + 30_000);
      expect(yield* publishFreshCycle(ctx, t0, t0 + 30_000, fields)).toBe(false);
      expect(calls).toHaveLength(0);
      expect(yield* Ref.get(ctx.freshness)).toMatchObject({ lastFailure: null, lastPublishFailure: null });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("losing the lease during a cycle suppresses the failure heartbeat over a successor", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const work = Effect.sleep(Duration.seconds(60)).pipe(
        Effect.andThen(Effect.fail(new TrainStateError({ operation: "test.cycle", cause: "late failure" }))),
      );
      const fiber = yield* Effect.forkChild(
        Effect.exit(withHeldLease(
          ctx.lockHeld,
          Effect.succeed(false),
          "me",
          runMonitoredCycle(ctx, t0, work),
        )),
      );
      yield* Effect.yieldNow;
      expect(calls).toHaveLength(1);
      yield* TestClock.adjust(LOCK_RENEW_EVERY);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      }
      expect(calls).toHaveLength(1);
      expect(statusOf(calls[0]!)).toMatchObject({ cycle_in_progress: true, last_failure: null, stale: true });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("a LockLost failure result itself is never published as a cycle failure", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const exit = yield* runMonitoredCycle(ctx, t0, Effect.fail(new LockLost({ owner: "me" })));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toHaveLength(1);
      expect(statusOf(calls[0]!)).toMatchObject({ cycle_in_progress: true, last_failure: null, stale: true });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });

  it("an interrupted cycle does not publish a failure heartbeat", async () => {
    const t0 = Date.parse("2026-12-17T00:17:00.000Z");
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const { calls, make } = setup(t0);
      const ctx = yield* make;
      const exit = yield* runMonitoredCycle(ctx, t0, Effect.interrupt);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(calls).toHaveLength(1);
      expect(statusOf(calls[0]!)).toMatchObject({ cycle_in_progress: true, last_failure: null, stale: true });
    });
    await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
  });
});
