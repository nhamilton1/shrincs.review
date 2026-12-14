import { expect, it, vi } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { startApiWorkers } from "../src/api-workers.ts";

const fetch = async () => new Response();

function throwingConsole(events: unknown[]) {
  return Effect.updateService(Console.Console, (sink) => ({
    ...sink,
    log(...args: unknown[]) {
      events.push(args);
      throw new Error("console unavailable");
    },
  }));
}

it.effect("a throwing alert sink cannot stop sweep ticks or retire dispatch after a defect", () =>
  Effect.gen(function* () {
    const events: unknown[] = [];
    const sweep = vi.fn().mockImplementationOnce(() => { throw false; });
    const dispatch = vi.fn(() => Effect.void).mockImplementationOnce(() => Effect.die("private"));
    yield* startApiWorkers({ fetch, listen: () => ({ stop() {} }), sweep, dispatch }).pipe(throwingConsole(events));
    yield* TestClock.adjust("60 seconds");
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      ['ALERT api-worker-failed {"stage":"sweep","error":"failure"}'],
      ['ALERT auto-review-failed {"stage":"dispatch","error":"defect"}'],
    ]);
  }));

it.effect("a throwing alert sink cannot skip forced stop or resource retention at shutdown deadlines", () =>
  Effect.gen(function* () {
    const events: unknown[] = [];
    const pending = new Promise<void>(() => {});
    const server = yield* startApiWorkers({
      fetch, sweep: vi.fn(),
      listen: () => ({
        stop(force) {
          events.push(force ? "force" : "stop");
          return pending;
        },
      }),
      abortRequests: () => events.push("abort"),
      retainResources: () => events.push("retain"),
      contentSync: {
        trigger: () => ({ scheduled: true, sha: null }),
        stop() {},
        drain() { events.push("drain"); return pending; },
      },
    }).pipe(Effect.scoped, throwingConsole(events), Effect.forkScoped);
    yield* TestClock.adjust("7999 millis");
    expect(events).toEqual(["stop"]);
    yield* TestClock.adjust("1 milli");
    expect(events).toEqual(["stop", "abort", ["ALERT api-shutdown-failed: http drain timed out"], "force"]);
    yield* TestClock.adjust("1 second");
    expect(events.slice(4)).toEqual([["ALERT api-shutdown-failed: forced stop did not complete"], "drain"]);
    yield* TestClock.adjust("4999 millis");
    expect(events).toHaveLength(6);
    yield* TestClock.adjust("1 milli");
    yield* Fiber.join(server);
    expect(events.slice(6)).toEqual([["ALERT api-shutdown-failed: worker drain timed out"], "retain"]);
  }));
