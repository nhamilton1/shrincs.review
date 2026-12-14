import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { ResolveDeps, ResolveInput, snapshotPlan } from "./site-snapshot-source.ts";

/** Create a fresh snapshot plan per fiber, using its clock for both freshness and retry delays. */
export const resolveSnapshotEffect = Effect.fnUntraced(function* (
  makePlan: typeof snapshotPlan, input: ResolveInput, deps: ResolveDeps,
) {
  const clock = yield* Clock.Clock;
  const plan = makePlan(input, () => deps.now?.() ?? clock.currentTimeMillisUnsafe());
  const sleep = deps.sleep?.bind(deps);
  const request = Effect.tryPromise({
    try: (signal) => deps.fetchText(input.url, signal),
    catch: (cause) => (cause as Error).message,
  });
  let step = plan.next();
  while (!step.done) {
    const ms = step.value;
    if (ms) yield* sleep ? Effect.promise((signal) => sleep(ms, signal)) : Effect.sleep(ms);
    const response = yield* Effect.result(request);
    step = plan.next(Result.isFailure(response) ? { problem: response.failure } : { text: response.success });
  }
  return step.value;
});

/** Cancellation interrupts the entire resolution, including an in-flight GET or backoff. */
export function runSnapshotPlan(makePlan: typeof snapshotPlan, input: ResolveInput, deps: ResolveDeps, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return Effect.runPromise(resolveSnapshotEffect(makePlan, input, deps), { signal });
}
