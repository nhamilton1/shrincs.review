import { type Cause, Console, Effect, Fiber, Latch, Option, Queue, Schedule, Stream } from "effect";
import type { AutoReviewRuntime } from "./autoreview.ts";
import type { ContentSync } from "./contentsync.ts";

type FetchHandler = (request: Request) => Promise<Response>;
type ReviewHooks = Required<Pick<AutoReviewRuntime, "onResult" | "scheduleResettle">>;

interface ApiWorkers {
  fetch: FetchHandler;
  onShutdown?: () => void;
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
}

const HTTP_DRAIN = "8 seconds";
const WORKER_DRAIN = "5 seconds";

// Keep the host's alert markers and recover per pass, so one failure can't retire a schedule.
function monitor(stage: "sweep" | "dispatch" | "resettle" | "content-sync" | "export", task: Effect.Effect<unknown, Cause.UnknownError>) {
  return task.pipe(
    Effect.asVoid,
    Effect.catch(({ cause }) => {
      const detail = JSON.stringify({ stage, error: String(cause).slice(0, 300) });
      if (stage === "dispatch" || stage === "resettle") return Console.log(`ALERT auto-review-failed ${detail}`);
      if (stage === "content-sync") return Console.log(`ALERT content-sync-failed ${detail}`);
      return Console.log(`ALERT api-worker-failed ${detail}`);
    }),
  );
}

/** Start API workers and the listener in one scope. On close, stop ticks before draining the listener and active jobs. */
export const startApiWorkers = Effect.fn("startApiWorkers")(function* (jobs: ApiWorkers) {
  const { contentSync, dispatch, resettle, exportData } = jobs;

  // One consumer serializes dispatch; results and ticks share one pending rerun.
  const kicks = yield* Queue.dropping<void, Cause.Done>(1);
  const shutdown = new AbortController();
  const kickDispatch = () => { if (dispatch) Queue.offerUnsafe(kicks, undefined); };
  const dispatching = dispatch
    ? yield* Effect.forkScoped(Stream.runForEach(Stream.fromQueue(kicks), () =>
      monitor("dispatch", Effect.gen(function* () {
        if (shutdown.signal.aborted) return;
        const pass = yield* Effect.try(() => dispatch(shutdown.signal));
        yield* (Effect.isEffect(pass) ? pass : Effect.tryPromise(() => pass));
      }))))
    : undefined;

  // Peek starts the window on the first result. Only the latest request ID survives until flush.
  const resettles = yield* Queue.sliding<string>(1);
  const flushResettle = Effect.gen(function* () {
    const id = yield* Queue.poll(resettles);
    if (resettle && Option.isSome(id)) yield* monitor("resettle", Effect.try(() => resettle(id.value)));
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
      Effect.catch(() => Console.log("ALERT api-shutdown-failed: forced stop did not complete")),
    );
    let httpStopped = false;
    return Effect.gen(function* () {
      yield* flushResettle;
      yield* Effect.tryPromise(async () => server.stop()).pipe(
        Effect.tap(() => Effect.sync(() => { httpStopped = true; })),
        Effect.andThen(requestsIdle.await),
        Effect.timeout(HTTP_DRAIN),
        Effect.catch(() => Effect.gen(function* () {
          jobs.abortRequests?.();
          yield* Console.log("ALERT api-shutdown-failed: http drain timed out");
          if (!httpStopped) yield* forceStop;
        })),
      );
      // If cancellation started at the deadline, give the handler time to unwind.
      // Queue shutdown interrupts the idle consumer; await its exit without propagating it.
      yield* Effect.all([
        jobs.abortRequests ? requestsIdle.await : Effect.void,
        dispatching ? Fiber.await(dispatching) : Effect.void,
        contentSync ? monitor("content-sync", Effect.tryPromise(() => contentSync.drain())) : Effect.void,
      ], { concurrency: "unbounded", discard: true }).pipe(
        Effect.timeout(WORKER_DRAIN),
        Effect.tap(() => Effect.sync(() => {
          if (activeRequests > 0) jobs.retainResources?.();
        })),
        Effect.catch(() => Effect.gen(function* () {
          yield* Console.log("ALERT api-shutdown-failed: worker drain timed out");
          if (jobs.retainResources) jobs.retainResources();
          else if (contentSync?.close) yield* monitor("content-sync", Effect.tryPromise(() => contentSync.close!()));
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
  const tick = monitor("sweep", Effect.try(() => jobs.sweep())).pipe(Effect.andThen(Effect.sync(kickDispatch)));
  yield* Effect.forkScoped(Effect.schedule(tick, Schedule.fixed("30 seconds")));
  if (contentSync) {
    const seconds = jobs.contentIntervalSeconds;
    const interval = seconds !== undefined && Number.isFinite(seconds) ? Math.max(30, seconds) : 150;
    const poll = monitor("content-sync", Effect.try(() => contentSync.trigger()));
    yield* poll;
    yield* Effect.forkScoped(Effect.schedule(poll, Schedule.fixed(interval * 1000)));
  }
  if (exportData) {
    const snapshot = monitor("export", Effect.try(exportData));
    yield* Effect.forkScoped(Effect.schedule(snapshot, Schedule.fixed("15 minutes")));
  }
});
