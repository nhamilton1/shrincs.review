import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { ApiLoad } from "./api-load.ts";
import type { AutoReviewRuntime } from "./autoreview.ts";
import type { ContentSync } from "./contentsync.ts";

type FetchHandler = (request: Request) => Promise<Response>;
type ReviewHooks = Required<Pick<AutoReviewRuntime, "onResult" | "scheduleResettle">>;

interface ApiWorkers {
  fetch: FetchHandler;
  /** Runs as shutdown starts, before the HTTP drain. The API passes `app.abortRequests` here on purpose (server.ts). */
  onShutdown?: () => void;
  /** Runs only if the HTTP drain misses its deadline; the drain then also waits for handlers to unwind. */
  abortRequests?: () => void;
  /** Keep the app and database alive if work outlasts the forced shutdown deadline. */
  retainResources?: () => void;
  listen: (fetch: FetchHandler, hooks: ReviewHooks) => { stop(closeActiveConnections?: boolean): void | Promise<void> };
  sweep: () => void;
  dispatch?: (shutdown: AbortSignal) => Promise<unknown> | Effect.Effect<unknown, Cause.UnknownError>;
  resettle?: (requestId: string) => void;
  contentSync?: Pick<ContentSync, "trigger" | "stop" | "drain"> & Partial<Pick<ContentSync, "close">>;
  contentIntervalSeconds?: number;
  exportData?: () => void;
  /** Check recorded-open pull requests against GitHub (pr-reconcile.ts). Resolves when the pass is over. */
  reconcilePrs?: (shutdown: AbortSignal) => Promise<unknown> | Effect.Effect<unknown, Cause.UnknownError>;
  reconcileIntervalSeconds?: number;
  /** Log its `api.load` summary once a minute, with event-loop lag and each job pass (api-load.ts). */
  load?: ApiLoad;
}

const HTTP_DRAIN = "8 seconds";
const WORKER_DRAIN = "5 seconds";
const LAG_SAMPLE_MS = 500;

type WorkerStage = "sweep" | "dispatch" | "resettle" | "content-sync" | "export" | "pr-reconcile";

const logWorkerAlert = Effect.fnUntraced(function* (message: string) {
  const sink = yield* Console.Console;
  try {
    sink.log(message);
  } catch {
    // A broken console must not retire a worker or skip shutdown cleanup.
  }
});

// The host matches the start of the line. Never inspect or stringify a thrown value.
function monitor(stage: WorkerStage, task: Effect.Effect<unknown, Cause.UnknownError>, operation?: "trigger" | "drain" | "close") {
  const alert = (error: "failure" | "defect") => {
    const detail = JSON.stringify({ stage, operation, error });
    if (stage === "dispatch" || stage === "resettle") return logWorkerAlert(`ALERT auto-review-failed ${detail}`);
    if (stage === "content-sync") return logWorkerAlert(`ALERT content-sync-failed ${detail}`);
    return logWorkerAlert(`ALERT api-worker-failed ${detail}`);
  };
  // Supervise one pass, not the whole consumer. A defect must not retire dispatch
  // silently; only a fresh kick can start another pass. Preserve scope cancellation.
  return task.pipe(
    Effect.asVoid,
    Effect.catch(() => alert("failure")),
    Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => alert("defect")),
  );
}

/** Start API workers and the listener in one scope. On close, stop ticks before draining the listener and active jobs. */
export const startApiWorkers = Effect.fn("ApiWorkers.start")(function* (jobs: ApiWorkers) {
  const { contentSync, dispatch, resettle, exportData, load } = jobs;
  // Time one pass for the load log. Sweep, resettle and export never await, so their cpu_ms is their whole cost.
  const timed = (stage: WorkerStage, task: Effect.Effect<unknown, Cause.UnknownError>) => monitor(stage, load
    ? Effect.suspend(() => {
      const startedAt = load.begin();
      return Effect.ensuring(task, Effect.sync(() => load.job(stage, startedAt)));
    })
    : task);

  // One consumer serializes dispatch; results and ticks share one pending rerun.
  const kicks = yield* Queue.dropping<void, Cause.Done>(1);
  const shutdown = new AbortController();
  const kickDispatch = () => { if (dispatch) Queue.offerUnsafe(kicks, undefined); };
  const dispatching = dispatch
    ? yield* Effect.forkScoped(Stream.runForEach(Stream.fromQueue(kicks), () =>
      timed("dispatch", Effect.gen(function* () {
        if (shutdown.signal.aborted) return;
        const pass = yield* Effect.try(() => dispatch(shutdown.signal));
        yield* (Effect.isEffect(pass) ? pass : Effect.tryPromise(() => pass));
      }))))
    : undefined;

  // Peek starts the window on the first result. Only the latest request ID survives until flush.
  const resettles = yield* Queue.sliding<string>(1);
  const flushResettle = Effect.gen(function* () {
    const id = yield* Queue.poll(resettles);
    if (resettle && Option.isSome(id)) yield* timed("resettle", Effect.try(() => resettle(id.value)));
  });
  const hooks: ReviewHooks = {
    onResult: kickDispatch,
    scheduleResettle: (id) => { Queue.offerUnsafe(resettles, id); },
  };

  // Bun may lose the socket before the handler settles. Track calls independently of connections.
  const requestsIdle = yield* Latch.make(true);
  let activeRequests = 0;
  const fetch: FetchHandler = async (request) => {
    if (shutdown.signal.aborted) return new Response(null, { status: 503 });
    if (++activeRequests === 1) requestsIdle.closeUnsafe();
    try {
      return await jobs.fetch(request);
    } finally {
      if (--activeRequests === 0) requestsIdle.openUnsafe();
    }
  };

  // Schedules finalize first. Queued reviews are durable; only join the current invoke.
  yield* Effect.acquireRelease(Effect.sync(() => jobs.listen(fetch, hooks)), (server) => {
    shutdown.abort();
    jobs.onShutdown?.();
    Queue.shutdownUnsafe(kicks);
    contentSync?.stop();
    const forceStop = Effect.tryPromise(async () => server.stop(true)).pipe(
      Effect.timeout("1 second"),
      Effect.catch((error) => logWorkerAlert(Cause.isTimeoutError(error)
        ? "ALERT api-shutdown-failed: forced stop did not complete"
        : "ALERT api-shutdown-failed: forced stop failed")),
    );
    let httpStopped = false;
    return Effect.gen(function* () {
      yield* flushResettle;
      yield* Effect.tryPromise(async () => server.stop()).pipe(
        Effect.tap(() => Effect.sync(() => { httpStopped = true; })),
        Effect.andThen(requestsIdle.await),
        Effect.timeout(HTTP_DRAIN),
        Effect.catch((error) => Effect.gen(function* () {
          jobs.abortRequests?.();
          yield* logWorkerAlert(Cause.isTimeoutError(error)
            ? "ALERT api-shutdown-failed: http drain timed out"
            : "ALERT api-shutdown-failed: http stop failed");
          if (!httpStopped) yield* forceStop;
        })),
      );
      // If cancellation started at the deadline, give the handler time to unwind.
      // Queue shutdown interrupts the idle consumer; await its exit without propagating it.
      yield* Effect.all([
        jobs.abortRequests ? requestsIdle.await : Effect.void,
        dispatching ? Fiber.await(dispatching) : Effect.void,
        contentSync ? monitor("content-sync", Effect.tryPromise(() => contentSync.drain()), "drain") : Effect.void,
      ], { concurrency: "unbounded", discard: true }).pipe(
        Effect.timeout(WORKER_DRAIN),
        Effect.tap(() => Effect.sync(() => {
          if (activeRequests > 0) jobs.retainResources?.();
        })),
        Effect.catch(() => Effect.gen(function* () {
          yield* logWorkerAlert("ALERT api-shutdown-failed: worker drain timed out");
          if (jobs.retainResources) jobs.retainResources();
          else if (contentSync?.close) yield* monitor("content-sync", Effect.tryPromise(() => contentSync.close!()), "close");
        })),
      );
      yield* flushResettle;
    });
  });

  if (resettle) {
    yield* Effect.forkScoped(Queue.peek(resettles).pipe(
      Effect.andThen(Effect.delay(flushResettle, "2 seconds")),
      Effect.forever,
    ));
  }
  // Dispatch also expires stalled reviews, even when lease maintenance fails.
  if (load) {
    load.flush(); // the first window starts here, not at the startup import
    // A timer that fires late measured how long the thread was busy with something else.
    let last = yield* Clock.currentTimeMillis;
    const sampleLag = Effect.map(Clock.currentTimeMillis, (now) => {
      load.lag(now - last - LAG_SAMPLE_MS);
      last = now;
    });
    yield* Effect.forkScoped(Effect.schedule(sampleLag, Schedule.spaced(LAG_SAMPLE_MS)));
    const summary = Effect.suspend(() => logWorkerAlert(JSON.stringify(load.flush())));
    yield* Effect.forkScoped(Effect.schedule(summary, Schedule.fixed("1 minute")));
  }
  const tick = timed("sweep", Effect.try(() => jobs.sweep())).pipe(Effect.andThen(Effect.sync(kickDispatch)));
  yield* Effect.forkScoped(Effect.schedule(tick, Schedule.fixed("30 seconds")));
  if (contentSync) {
    const seconds = jobs.contentIntervalSeconds;
    const interval = seconds !== undefined && Number.isFinite(seconds) ? Math.max(30, seconds) : 150;
    const poll = monitor("content-sync", Effect.try(() => contentSync.trigger()), "trigger");
    yield* poll;
    yield* Effect.forkScoped(Effect.schedule(poll, Schedule.fixed(interval * 1000)));
  }
  if (exportData) {
    const snapshot = timed("export", Effect.try(exportData));
    yield* Effect.forkScoped(Effect.schedule(snapshot, Schedule.fixed("15 minutes")));
  }
  const { reconcilePrs } = jobs;
  if (reconcilePrs) {
    // One pass at a time: the first starts an interval after start, the next an interval after the last one ended.
    const seconds = jobs.reconcileIntervalSeconds;
    const interval = seconds !== undefined && Number.isFinite(seconds) ? Math.max(30, seconds) : 300;
    const pass = timed("pr-reconcile", Effect.gen(function* () {
      const job = yield* Effect.try(() => reconcilePrs(shutdown.signal));
      yield* (Effect.isEffect(job) ? job : Effect.tryPromise(() => job));
    }));
    yield* Effect.forkScoped(Effect.schedule(pass, Schedule.spaced(interval * 1000)));
  }
});
