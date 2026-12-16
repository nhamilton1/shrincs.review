import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Latch } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { ApiLoad, type LoadSummary } from "../src/api-load.ts";
import { startApiWorkers } from "../src/api-workers.ts";
import { ContentSync } from "../src/contentsync.ts";
import { makeEnv } from "./helpers.ts";

const listen = () => ({ stop() {} });
const fetch = async () => new Response();
const drain = async () => {};
const scheduled = { scheduled: true, sha: null } as const;

it.effect("boots content without blocking listen, delays other jobs, and stops every schedule on close", () =>
  Effect.gen(function* () {
    const sweep = vi.fn();
    const exportData = vi.fn();
    const trigger = vi.fn(() => scheduled);
    const stop = vi.fn();
    yield* Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({ fetch, listen: () => ({ stop }), sweep, contentSync: { drain, trigger, stop() {} }, exportData });
      expect(trigger).toHaveBeenCalledOnce();
      trigger.mockClear();
      yield* TestClock.adjust("29 seconds");
      expect(sweep).not.toHaveBeenCalled();
      yield* TestClock.adjust("1 second");
      expect(sweep).toHaveBeenCalledOnce();
      expect(trigger).not.toHaveBeenCalled();
      yield* TestClock.adjust("2 minutes");
      expect(trigger).toHaveBeenCalledOnce();
      expect(exportData).not.toHaveBeenCalled();
      yield* TestClock.adjust("750 seconds");
      expect(exportData).toHaveBeenCalledOnce();
    }));
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    yield* TestClock.adjust("15 minutes");
    expect(sweep).toHaveBeenCalledTimes(30);
    expect(trigger).toHaveBeenCalledTimes(6);
    expect(exportData).toHaveBeenCalledOnce();
  }));

it.effect("continues sweeping and polling at the 30s floor and coalesces busy ticks into one rerun", () =>
  Effect.gen(function* () {
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const sweep = vi.fn();
    const dispatch = vi.fn(() => pending);
    const trigger = vi.fn(() => scheduled);
    yield* startApiWorkers({ fetch, listen, sweep, dispatch, contentSync: { drain, trigger, stop() {} }, contentIntervalSeconds: 5 });
    expect(dispatch).not.toHaveBeenCalled();
    yield* TestClock.adjust("90 seconds");
    expect(sweep).toHaveBeenCalledTimes(3);
    expect(trigger).toHaveBeenCalledTimes(4);
    expect(dispatch).toHaveBeenCalledOnce();
    complete();
    yield* TestClock.adjust("29 seconds");
    expect(dispatch).toHaveBeenCalledTimes(2);
    yield* TestClock.adjust("1 second");
    expect(dispatch).toHaveBeenCalledTimes(3);
  }));

it.effect("results dispatch before the first sweep and share one rerun even after rejection", () =>
  Effect.gen(function* () {
    let onResult!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const dispatch = vi.fn(async () => {}).mockReturnValueOnce(pending);
    const sweep = vi.fn();
    yield* startApiWorkers({
      fetch, sweep, dispatch,
      listen: (_, hooks) => { onResult = hooks.onResult; return listen(); },
    });
    onResult();
    yield* TestClock.adjust("1 milli");
    onResult();
    onResult();
    yield* TestClock.adjust("1 second");
    expect(dispatch).toHaveBeenCalledOnce();
    reject(new Error("invoke"));
    yield* TestClock.adjust("1 milli");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(sweep).not.toHaveBeenCalled();
    expect(yield* TestConsole.logLines).toEqual(['ALERT auto-review-failed {"stage":"dispatch","error":"failure"}']);
  }));

it.effect("resettles two seconds from the first result using the latest ID and recovers after a failure", () =>
  Effect.gen(function* () {
    let schedule!: (id: string) => void;
    const resettle = vi.fn().mockImplementationOnce(() => { throw new Error("ledger"); });
    yield* startApiWorkers({
      fetch, sweep: vi.fn(), resettle,
      listen: (_, hooks) => { schedule = hooks.scheduleResettle; return listen(); },
    });
    schedule("first");
    yield* TestClock.adjust("1999 millis");
    schedule("latest");
    expect(resettle).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 milli");
    expect(resettle).toHaveBeenCalledExactlyOnceWith("latest");
    expect(yield* TestConsole.logLines).toEqual(['ALERT auto-review-failed {"stage":"resettle","error":"failure"}']);
    schedule("next");
    yield* TestClock.adjust("2 seconds");
    expect(resettle.mock.calls).toEqual([["latest"], ["next"]]);
  }));

it.effect("flushes pending resettlement before HTTP stop and flushes late resettles without launching post-stop dispatch", () =>
  Effect.gen(function* () {
    const dispatch = vi.fn(async () => {});
    const resettle = vi.fn();
    const stop = vi.fn();
    yield* Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        fetch, sweep: vi.fn(), dispatch, resettle,
        listen: (_, { scheduleResettle, onResult }) => {
          scheduleResettle("first");
          scheduleResettle("latest");
          return { stop: () => {
            stop();
            scheduleResettle("late");
            onResult();
          } };
        },
      });
      yield* TestClock.adjust("1 second");
      expect(resettle).not.toHaveBeenCalled();
    }));
    expect(resettle).toHaveBeenCalledBefore(stop);
    expect(dispatch).not.toHaveBeenCalled();
    expect(resettle.mock.calls).toEqual([["latest"], ["late"]]);
    yield* TestClock.adjust("2 seconds");
    expect(resettle).toHaveBeenCalledTimes(2);
  }));

it.effect("reports failed jobs and runs subsequent passes, decoupling dispatch kicks from sweep failures", () =>
  Effect.gen(function* () {
    const sweep = vi.fn().mockImplementationOnce(() => { throw new Error("lease"); });
    const dispatch = vi.fn(async () => {}).mockRejectedValueOnce(new Error("invoke"));
    const exportData = vi.fn().mockImplementationOnce(() => { throw new Error("snapshot"); });
    const trigger = vi.fn(() => scheduled).mockReturnValueOnce(scheduled).mockImplementationOnce(() => { throw new Error("poll"); });
    yield* startApiWorkers({ fetch, listen, sweep, dispatch, exportData, contentSync: { drain, trigger, stop() {} } });
    yield* TestClock.adjust("30 minutes");
    expect(sweep).toHaveBeenCalledTimes(60);
    expect(dispatch).toHaveBeenCalledTimes(60);
    expect(exportData).toHaveBeenCalledTimes(2);
    expect(trigger).toHaveBeenCalledTimes(13);
    expect(yield* TestConsole.logLines).toEqual([
      'ALERT api-worker-failed {"stage":"sweep","error":"failure"}',
      'ALERT auto-review-failed {"stage":"dispatch","error":"failure"}',
      'ALERT content-sync-failed {"stage":"content-sync","operation":"trigger","error":"failure"}',
      'ALERT api-worker-failed {"stage":"export","error":"failure"}',
    ]);
  }));

it.effect("logs one api.load line a minute with job passes and timer lag, and stops both on close", () =>
  Effect.gen(function* () {
    const t = { now: 0, thread: 0 };
    const load = new ApiLoad({ now: () => t.now, threadCpu: () => t.thread, processCpu: () => t.thread });
    const lag = vi.spyOn(load, "lag");
    // A pass that throws is still counted: it used the thread.
    const sweep = vi.fn(() => { t.thread += 40; }).mockImplementationOnce(() => {
      t.thread += 25;
      throw new Error("lease");
    });
    const loadLines = Effect.map(TestConsole.logLines, (lines) =>
      lines.filter((line): line is string => typeof line === "string" && line.startsWith("{")).map((line) => JSON.parse(line) as LoadSummary));
    yield* Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({ fetch, listen, sweep, load });
      yield* TestClock.adjust("59 seconds");
      expect(yield* loadLines).toEqual([]);
      expect(lag).toHaveBeenCalledTimes(118);
      t.now = 60_000;
      yield* TestClock.adjust("75 seconds");
      const lines = yield* loadLines;
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ msg: "api.load", window_s: 60, routes: [], loop_lag_ms: { p50: 0, p99: 0, max: 0 } });
      expect(lines[0]?.cpu_ms.main).toBe(lines[0]?.cpu_ms.jobs);
      // A sweep and a summary are both due on each minute, so that pass lands in either window: count all three.
      const windows = [...lines, load.flush()];
      expect(windows.map((line) => line.jobs.sweep?.n ?? 0).reduce((a, b) => a + b)).toBe(4);
      expect(windows.map((line) => line.cpu_ms.jobs).reduce((a, b) => a + b)).toBe(25 + 3 * 40);
    }));
    const samples = lag.mock.calls.length;
    expect(new Set(lag.mock.calls.map(([ms]) => ms))).toEqual(new Set([0])); // the TestClock is never late
    yield* TestClock.adjust("10 minutes");
    expect(yield* loadLines).toHaveLength(2);
    expect(lag).toHaveBeenCalledTimes(samples);
  }));

it.effect("persistent sweep failure does not starve auto-review dispatch kicks", () =>
  Effect.gen(function* () {
    const sweep = vi.fn(() => { throw new Error("persistent-sweep-boom"); });
    const dispatch = vi.fn(async () => {});
    yield* startApiWorkers({ fetch, listen, sweep, dispatch });
    yield* TestClock.adjust("5 minutes");
    expect(sweep).toHaveBeenCalledTimes(10);
    expect(dispatch).toHaveBeenCalledTimes(10);
    expect(yield* TestConsole.logLines).toEqual(Array(10).fill('ALERT api-worker-failed {"stage":"sweep","error":"failure"}'));
  }));

it.effect("waits for a running dispatch after HTTP drains and starts no new sweep during shutdown", () =>
  Effect.gen(function* () {
    const stopped = yield* Latch.make();
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const sweep = vi.fn();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({ fetch, listen: () => ({ stop() { stopped.openUnsafe(); } }), sweep, dispatch: () => pending });
      yield* Effect.sleep("59 seconds");
    })));
    yield* TestClock.adjust("59 seconds");
    yield* stopped.await;
    yield* TestClock.adjust("2 seconds");
    expect(server.pollUnsafe()).toBeUndefined();
    expect(sweep).toHaveBeenCalledOnce();
    complete();
    yield* Fiber.join(server);
  }));

it.effect("joins an in-flight dispatch pass on shutdown without launching a buffered second pass", () =>
  Effect.gen(function* () {
    let onResult!: () => void;
    let completePass1!: () => void;
    const pass1 = new Promise<void>((resolve) => { completePass1 = resolve; });
    const dispatch = vi.fn(async () => {}).mockReturnValueOnce(pass1);
    const shutdown = yield* Latch.make();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        fetch, sweep: vi.fn(), dispatch,
        listen: (_, hooks) => { onResult = hooks.onResult; return listen(); },
      });
      // Start pass #1, buffer a second kick while pass #1 is running, then shut down.
      onResult();
      yield* TestClock.adjust("1 milli");
      expect(dispatch).toHaveBeenCalledOnce();
      onResult();
      yield* shutdown.await;
    })));
    yield* TestClock.adjust("10 millis");
    yield* shutdown.open;
    yield* TestClock.adjust("1 second");
    expect(server.pollUnsafe()).toBeUndefined();
    expect(dispatch).toHaveBeenCalledOnce();
    completePass1();
    yield* Fiber.join(server);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(yield* TestConsole.logLines).toEqual([]);
  }));

it.effect("keeps SQLite open while an active content sync aborts and ignores late pushes after stop", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const sha = "a".repeat(40);
    let sawAbort = false;
    const latest = vi.fn((signal?: AbortSignal) => new Promise<null>((resolve) => {
      signal?.addEventListener("abort", () => {
        sawAbort = true;
        resolve(null);
      }, { once: true });
    })).mockResolvedValueOnce(null);
    const commit = vi.fn(async (s: string) => ({ sha: s, date: "2026-12-11T03:00:00Z" }));
    const contentSync = new ContentSync(ctx, { stateDir: "", fetcher: { latest, commit, tarball: vi.fn() }, log: () => {} }, { sha });
    const shutdown = yield* Latch.make();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => ctx.db.close()));
      yield* startApiWorkers({ fetch, listen: () => ({ stop() { contentSync.trigger(sha); } }), sweep: vi.fn(), contentSync });
      yield* shutdown.await;
    })));
    yield* TestClock.adjust("150 seconds");
    expect(latest).toHaveBeenCalledTimes(2);
    yield* shutdown.open;
    yield* Fiber.join(server);
    expect(sawAbort).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(ctx.db.isOpen).toBe(false);
  }));

it.effect("runs worker drain with its own 5 second budget even after HTTP drain times out at 8 seconds", () =>
  Effect.gen(function* () {
    let finishDispatch!: () => void;
    let finishContent!: () => void;
    const dispatchDone = new Promise<void>((resolve) => { finishDispatch = resolve; });
    const contentDone = new Promise<void>((resolve) => { finishContent = resolve; });
    let onResult!: () => void;
    const dispatch = vi.fn(() => dispatchDone);
    const contentDrain = vi.fn(() => contentDone);
    const stop = vi.fn();
    const shutdown = yield* Latch.make();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        fetch: () => new Promise<Response>(() => {}), // stuck HTTP request consumes HTTP_DRAIN
        listen: (handle, hooks) => {
          onResult = hooks.onResult;
          void handle(new Request("http://localhost/stuck"));
          return { stop };
        },
        sweep: vi.fn(),
        dispatch,
        contentSync: { trigger: () => scheduled, stop() {}, drain: contentDrain },
      });
      onResult();
      yield* TestClock.adjust("1 milli");
      yield* shutdown.await;
    })));
    yield* TestClock.adjust("10 millis");
    expect(dispatch).toHaveBeenCalledOnce();
    yield* shutdown.open;
    // Phase A: HTTP drain times out at 8 seconds.
    yield* TestClock.adjust("7 seconds");
    expect(contentDrain).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 second");
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(contentDrain).toHaveBeenCalledOnce();
    expect(server.pollUnsafe()).toBeUndefined();
    // Phase B: Worker drain gets its own 5-second budget and finishes cleanly once workers settle.
    yield* TestClock.adjust("4 seconds");
    expect(server.pollUnsafe()).toBeUndefined();
    finishDispatch();
    finishContent();
    yield* Fiber.join(server);
    expect(yield* TestConsole.logLines).toEqual(["ALERT api-shutdown-failed: http drain timed out"]);
  }));

it.effect("worker drain times out after its own 5 second budget when workers stay stuck", () =>
  Effect.gen(function* () {
    const retainResources = vi.fn();
    let finishHttp!: () => void;
    const http = new Promise<void>((resolve) => { finishHttp = resolve; });
    const contentSync = {
      stop() {},
      trigger: () => scheduled,
      drain: () => new Promise<void>(() => {}),
    };
    const stop = vi.fn(async () => { await http; });
    const server = yield* Effect.forkScoped(Effect.scoped(startApiWorkers({
      fetch, listen: () => ({ stop }), sweep: vi.fn(), contentSync, retainResources,
    })));
    yield* TestClock.adjust("6 seconds");
    finishHttp();
    yield* TestClock.adjust("4 seconds");
    expect(server.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(server);
    expect(retainResources).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(yield* TestConsole.logLines).toEqual(["ALERT api-shutdown-failed: worker drain timed out"]);
  }));

it.effect("a stuck request times out HTTP drain at 8 seconds", () =>
  Effect.gen(function* () {
    const release = yield* Latch.make();
    const stop = vi.fn(() => Effect.runPromise(release.await));
    const server = yield* Effect.forkScoped(Effect.scoped(startApiWorkers({
      fetch: vi.fn(fetch).mockReturnValueOnce(new Promise<Response>(() => {})),
      listen: (handle) => {
        void handle(new Request("http://localhost/stuck"));
        void handle(new Request("http://localhost/quick"));
        return { stop };
      },
      sweep: vi.fn(),
    })));
    yield* TestClock.adjust("6 seconds");
    yield* release.open;
    yield* TestClock.adjust("1 second");
    expect(server.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(server);
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(yield* TestConsole.logLines).toEqual(["ALERT api-shutdown-failed: http drain timed out"]);
  }));

it.effect("forces shutdown after 8 second HTTP drain and bounds even a stuck force close", () =>
  Effect.gen(function* () {
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const cancelImports = vi.fn();
    const server = yield* Effect.forkScoped(Effect.scoped(startApiWorkers({
      fetch, listen: () => ({ stop }), sweep: vi.fn(),
      contentSync: { trigger: () => scheduled, stop: cancelImports, drain },
    })));
    yield* TestClock.adjust("7 seconds");
    expect(cancelImports).toHaveBeenCalledBefore(stop);
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    yield* TestClock.adjust("1 second");
    expect(stop.mock.calls).toEqual([[], [true]]);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(server);
    expect(yield* TestConsole.logLines).toEqual([
      "ALERT api-shutdown-failed: http drain timed out",
      "ALERT api-shutdown-failed: forced stop did not complete",
    ]);
  }));

it.effect("keeps SQLite open through a scheduled poll and discards late pushes on stop", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const sha = "a".repeat(40);
    let finishPoll!: () => void;
    const poll = new Promise<null>((resolve) => { finishPoll = () => resolve(null); });
    const latest = vi.fn(() => poll).mockResolvedValueOnce(null);
    const commit = vi.fn(async (sha: string) => ({ sha, date: "2026-12-11T03:00:00Z" }));
    const contentSync = new ContentSync(ctx, { stateDir: "", fetcher: { latest, commit, tarball: vi.fn() } }, { sha });
    const shutdown = yield* Latch.make();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => ctx.db.close()));
      yield* startApiWorkers({ fetch, listen: () => ({ stop() { contentSync.trigger(sha); } }), sweep: vi.fn(), contentSync });
      yield* shutdown.await;
    })));
    yield* TestClock.adjust("150 seconds");
    expect(latest).toHaveBeenCalledTimes(2);
    yield* shutdown.open;
    yield* TestClock.adjust("1 second");
    expect(ctx.db.isOpen).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    finishPoll();
    yield* Fiber.join(server);
    expect(commit).not.toHaveBeenCalled();
    expect(ctx.db.isOpen).toBe(false);
  }));

it.effect("gives workers a fresh deadline after HTTP drains and retains resources on timeout", () =>
  Effect.gen(function* () {
    let finishHttp!: () => void;
    const http = new Promise<void>((resolve) => { finishHttp = resolve; });
    const retainResources = vi.fn();
    const contentSync = {
      stop() {},
      trigger: () => scheduled,
      drain: vi.fn(() => new Promise<void>(() => {})),
    };
    const stop = vi.fn(() => http);
    const server = yield* Effect.forkScoped(Effect.scoped(startApiWorkers({
      fetch, listen: () => ({ stop }), sweep: vi.fn(), contentSync, retainResources,
    })));
    yield* TestClock.adjust("5 seconds");
    finishHttp();
    yield* TestClock.adjust("4 seconds");
    expect(contentSync.drain).toHaveBeenCalledOnce();
    expect(retainResources).not.toHaveBeenCalled();
    expect(server.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(server);
    expect(retainResources).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(yield* TestConsole.logLines).toEqual(["ALERT api-shutdown-failed: worker drain timed out"]);
  }));

it.effect("a forced drain aborts content and joins cancellation before database disposal", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const settle = vi.fn();
    const aborted = vi.fn();
    const reading = yield* Latch.make();
    const sync = new ContentSync(ctx, {
      stateDir: "",
      fetcher: {
        latest: (signal) => new Promise(() => {
          signal!.addEventListener("abort", () => aborted(ctx.db.isOpen));
          reading.openUnsafe();
        }),
        commit: vi.fn(), tarball: vi.fn(), settle,
      },
    });
    const worker = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => ctx.db.close()));
      yield* startApiWorkers({ fetch, listen, sweep: vi.fn(), contentSync: sync });
      yield* reading.await;
    })));
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(worker);
    expect(aborted).toHaveBeenCalledExactlyOnceWith(true);
    expect(settle).toHaveBeenCalledExactlyOnceWith(false);
    expect(ctx.db.isOpen).toBe(false);
  }));

it.effect("aborts pre-write I/O at the HTTP deadline and joins the actual handler and both workers", () =>
  Effect.gen(function* () {
    const release = yield* Latch.make();
    const stop = vi.fn(() => Effect.runPromise(release.await));
    const handler = yield* Latch.make();
    const invoke = yield* Latch.make();
    const started = yield* Latch.make();
    const abortRequests = vi.fn();
    const contentDrain = vi.fn(drain);
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        abortRequests,
        fetch: vi.fn(fetch).mockImplementationOnce(async () => {
          await Effect.runPromise(handler.await);
          return new Response();
        }),
        dispatch: () => {
          started.openUnsafe();
          return Effect.runPromise(invoke.await);
        },
        contentSync: { trigger: () => scheduled, stop() {}, drain: contentDrain },
        listen: (handle, hooks) => {
          hooks.onResult();
          void handle(new Request("http://localhost/stuck"));
          void handle(new Request("http://localhost/quick"));
          return { stop };
        },
        sweep: vi.fn(),
      });
      yield* started.await;
    })));
    yield* TestClock.adjust("5 seconds");
    yield* release.open;
    yield* TestClock.adjust("2 seconds");
    expect(server.pollUnsafe()).toBeUndefined();
    expect(abortRequests).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 second");
    expect(abortRequests).toHaveBeenCalledOnce();
    expect(contentDrain).toHaveBeenCalledOnce();
    yield* invoke.open;
    yield* TestClock.adjust("1 second");
    expect(server.pollUnsafe()).toBeUndefined();
    yield* handler.open;
    yield* Fiber.join(server);
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(yield* TestConsole.logLines).toEqual(["ALERT api-shutdown-failed: http drain timed out"]);
  }));

it.effect("checks pull request state one pass at a time, an interval after the last pass ended, and aborts it on close", () =>
  Effect.gen(function* () {
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    const reconcilePrs = vi.fn((shutdown: AbortSignal) => {
      signal = shutdown;
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    yield* Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({ fetch, listen, sweep: vi.fn(), reconcilePrs, reconcileIntervalSeconds: 300 });
      yield* TestClock.adjust("299 seconds");
      expect(reconcilePrs).not.toHaveBeenCalled();
      yield* TestClock.adjust("1 second");
      expect(reconcilePrs).toHaveBeenCalledOnce();
      // The first pass is still running: no second one starts beside it.
      yield* TestClock.adjust("20 minutes");
      expect(reconcilePrs).toHaveBeenCalledOnce();
      finish();
      yield* TestClock.adjust("299 seconds");
      expect(reconcilePrs).toHaveBeenCalledOnce();
      yield* TestClock.adjust("2 seconds");
      expect(reconcilePrs).toHaveBeenCalledTimes(2);
      expect(signal?.aborted).toBe(false);
    }));
    expect(signal?.aborted).toBe(true);
  }));
