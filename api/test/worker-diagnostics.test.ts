import { expect, it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import { TestClock, TestConsole } from "effect/testing";
import { startApiWorkers } from "../src/api-workers.ts";

const fetch = async () => new Response();
const listen = () => ({ stop() {} });

it.effect("never formats thrown values and keeps dispatch alive after a mixed defect and interruption", () =>
  Effect.gen(function* () {
    const toString = vi.fn(() => { throw new Error("private payload"); });
    const sweep = vi.fn().mockImplementationOnce(() => { throw { toString }; });
    let passes = 0;
    yield* startApiWorkers({
      fetch, listen, sweep,
      dispatch: () => {
        passes++;
        if (passes === 1) return Effect.failCause(Cause.combine(Cause.die(new Error("private stack")), Cause.interrupt()));
        if (passes === 2) return Promise.reject(new Error("private rejection"));
        return Effect.void;
      },
    });
    yield* TestClock.adjust("90 seconds");
    expect(toString).not.toHaveBeenCalled();
    expect(passes).toBe(3);
    expect(yield* TestConsole.logLines).toEqual([
      'ALERT api-worker-failed {"stage":"sweep","error":"failure"}',
      'ALERT auto-review-failed {"stage":"dispatch","error":"defect"}',
      'ALERT auto-review-failed {"stage":"dispatch","error":"failure"}',
    ]);
  }));

it.effect("stops dispatch silently on pure interruption while scheduled sweeps continue", () =>
  Effect.gen(function* () {
    const sweep = vi.fn();
    const dispatch = vi.fn(() => Effect.failCause(Cause.interrupt()));
    yield* startApiWorkers({ fetch, listen, sweep, dispatch });
    yield* TestClock.adjust("60 seconds");
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(yield* TestConsole.logLines).toEqual([]);
  }));

it.effect("distinguishes stop failures from timeouts and still flushes resettlement and drains content", () =>
  Effect.gen(function* () {
    const stop = vi.fn((force?: boolean) => {
      if (force) return Promise.reject(new Error("private rejection"));
      throw new Error("private stop");
    });
    const abortRequests = vi.fn();
    yield* Effect.scoped(startApiWorkers({
      fetch, sweep: vi.fn(), abortRequests,
      listen: (_, hooks) => {
        hooks.scheduleResettle("private request");
        return { stop };
      },
      resettle: (id) => { throw new Error(id); },
      contentSync: {
        trigger() { throw new Error("private trigger"); },
        stop() {},
        drain: async () => { throw new Error("private drain"); },
      },
    }));
    expect(stop.mock.calls).toEqual([[], [true]]);
    expect(abortRequests).toHaveBeenCalledOnce();
    expect(yield* TestConsole.logLines).toEqual([
      'ALERT content-sync-failed {"stage":"content-sync","operation":"trigger","error":"failure"}',
      'ALERT auto-review-failed {"stage":"resettle","error":"failure"}',
      "ALERT api-shutdown-failed: http stop failed",
      "ALERT api-shutdown-failed: forced stop failed",
      'ALERT content-sync-failed {"stage":"content-sync","operation":"drain","error":"failure"}',
    ]);
  }));

it.effect("reports only the worker deadline when shutdown interrupts an active dispatch", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    const draining = yield* Latch.make();
    const interrupted = vi.fn();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        fetch, sweep: vi.fn(),
        listen: (_, hooks) => {
          hooks.onResult();
          return { stop() { draining.openUnsafe(); } };
        },
        dispatch: () => started.open.pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.sync(() => { interrupted(); })),
        ),
      });
      yield* started.await;
    })));
    yield* draining.await;
    yield* TestClock.adjust("4999 millis");
    expect(interrupted).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 milli");
    yield* Fiber.join(server);
    expect(interrupted).toHaveBeenCalledOnce();
    expect(yield* TestConsole.logLines).toEqual(["ALERT api-shutdown-failed: worker drain timed out"]);
  }));

it.effect("reports a rejected forced content close once after the worker drain deadline", () =>
  Effect.gen(function* () {
    const draining = yield* Latch.make();
    const close = vi.fn(async () => { throw new Error("private close rejection"); });
    const server = yield* Effect.forkScoped(Effect.scoped(startApiWorkers({
      fetch, listen, sweep: vi.fn(),
      contentSync: {
        trigger() { return { scheduled: true, sha: null }; },
        stop() {},
        drain: () => {
          draining.openUnsafe();
          return new Promise<void>(() => {});
        },
        close,
      },
    })));
    yield* draining.await;
    yield* TestClock.adjust("4999 millis");
    expect(close).not.toHaveBeenCalled();
    expect(yield* TestConsole.logLines).toEqual([]);
    yield* TestClock.adjust("1 milli");
    yield* Fiber.join(server);
    expect(close).toHaveBeenCalledOnce();
    expect(yield* TestConsole.logLines).toEqual([
      "ALERT api-shutdown-failed: worker drain timed out",
      'ALERT content-sync-failed {"stage":"content-sync","operation":"close","error":"failure"}',
    ]);
  }));
