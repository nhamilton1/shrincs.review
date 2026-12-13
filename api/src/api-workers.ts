import { type Cause, Console, Effect, Fiber, Latch, Option, Queue, Schedule, Stream } from "effect";
import type { AutoReviewRuntime } from "./autoreview.ts";
import type { ContentSync } from "./contentsync.ts";

type FetchHandler = (request: Request) => Promise<Response>;
type ReviewHooks = Required<Pick<AutoReviewRuntime, "onResult" | "scheduleResettle">>;

interface ApiWorkers {
  fetch: FetchHandler;
  listen: (fetch: FetchHandler, hooks: ReviewHooks) => { stop(closeActiveConnections?: boolean): void | Promise<void> };
  sweep: () => void;
  dispatch?: () => Promise<unknown>;
  resettle?: (requestId: string) => void;
  contentSync?: Pick<ContentSync, "trigger" | "stop" | "drain">;
  contentIntervalSeconds?: number;
  exportData?: () => void;
  /** Called at the start of shutdown before HTTP drain (e.g. abort pre-write I/O and dispatch loop). */
  onShutdown?: () => void;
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
  let shuttingDown = false;
  const kicks = yield* Queue.dropping<void, Cause.Done>(1);
  const kickDispatch = () => { if (dispatch && !shuttingDown) Queue.offerUnsafe(kicks, undefined); };
  const dispatching = dispatch
    ? yield* Effect.forkScoped(Stream.runForEach(Stream.fromQueue(kicks), () => monitor("dispatch", Effect.tryPromise(dispatch))))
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
    if (++activeRequests === 1) requestsIdle.closeUnsafe();
    try {
      return await jobs.fetch(request);
    } finally {
      if (--activeRequests === 0) requestsIdle.openUnsafe();
    }
  };

  // Schedules finalize first. Separate HTTP and worker drain budgets ensure a slow request never skips
  // worker or ContentSync teardown.
  yield* Effect.acquireRelease(Effect.sync(() => jobs.listen(fetch, hooks)), (server) => {
    // Stop delayed/queued background work immediately and let callers abort pre-write I/O.
    shuttingDown = true;
    jobs.onShutdown?.();
    contentSync?.stop();
    // End with Cause.Done before shutdown so buffered kicks are discarded without interrupting the joiner.
    Queue.endUnsafe(kicks);
    Queue.shutdownUnsafe(kicks);

    const forceStop = Effect.tryPromise(async () => server.stop(true)).pipe(
      Effect.timeout("1 second"),
      Effect.catch(() => Console.log("ALERT api-shutdown-failed: forced stop did not complete")),
    );
    let httpStopped = false;
    const httpDrain = Effect.gen(function* () {
      yield* flushResettle;
      yield* Effect.tryPromise(async () => server.stop()).pipe(Effect.catch(() => forceStop));
      httpStopped = true;
      yield* requestsIdle.await;
    }).pipe(
      Effect.timeout(HTTP_DRAIN),
      Effect.catch(() => Console.log("ALERT api-shutdown-failed: http drain timed out").pipe(
        Effect.andThen(httpStopped ? Effect.void : forceStop),
      )),
    );
    const workerDrain = Effect.all([
      dispatching ? Fiber.join(dispatching) : Effect.void,
      contentSync ? monitor("content-sync", Effect.tryPromise(() => contentSync.drain())) : Effect.void,
    ], { concurrency: "unbounded" }).pipe(
      Effect.asVoid,
      Effect.timeout(WORKER_DRAIN),
      Effect.catch(() => Console.log("ALERT api-shutdown-failed: worker drain timed out")),
    );

    return httpDrain.pipe(
      Effect.andThen(workerDrain),
      // A result may still arrive from a handler while HTTP is draining.
      Effect.ensuring(flushResettle),
    );
  });

  if (resettle) {
    yield* Effect.forkScoped(Queue.peek(resettles).pipe(
      Effect.andThen(Effect.delay(flushResettle, "2 seconds")),
      Effect.forever,
    ));
  }
  const sweep = monitor("sweep", Effect.try(jobs.sweep)).pipe(
    Effect.ensuring(Effect.sync(kickDispatch)),
  );
  yield* Effect.forkScoped(Effect.schedule(sweep, Schedule.fixed("30 seconds")));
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
