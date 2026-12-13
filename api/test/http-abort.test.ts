import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Latch } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { startApiWorkers } from "../src/api-workers.ts";
import { createApp } from "../src/app.ts";
import { defaultConfig } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { HttpGitHubClient } from "../src/github.ts";
import { FakeClock, FIXTURE, makeEnv, POLICY } from "./helpers.ts";

function gatedDeviceStart() {
  const { app, gh, ctx: { db } } = makeEnv();
  const entered = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const start = gh.startDeviceFlow.bind(gh);
  gh.startDeviceFlow = async () => {
    entered.openUnsafe();
    await Effect.runPromise(release.await);
    return start();
  };
  const controller = new AbortController();
  const request = new Request("http://localhost/api/v1/auth/device/start", {
    method: "POST", signal: controller.signal,
  });
  const flowCount = () => db.prepare("SELECT COUNT(*) n FROM device_flows").get()?.n;
  return { app, db, request, controller, entered, release, flowCount };
}

for (const method of ["fetch", "request"] as const) {
  it.effect(`app.${method} finishes an aborted device start before settling`, () =>
    Effect.gen(function* () {
      const { app, db, request, controller, entered, release, flowCount } = gatedDeviceStart();
      const response = yield* Effect.forkScoped(Effect.promise(() => app[method](request)));
      yield* entered.await;
      controller.abort();
      yield* TestClock.adjust("1 second");
      expect(response.pollUnsafe()).toBeUndefined();
      expect(flowCount()).toBe(0);
      yield* release.open;
      expect((yield* Fiber.join(response)).status).toBe(499);
      expect(flowCount()).toBe(1);
      yield* Effect.promise(app.dispose);
      db.close();
    }));
}

it.effect("listener shutdown joins a disconnected handler before draining content, app.dispose, and db.close", () =>
  Effect.gen(function* () {
    const { app, db, request, controller, entered, release, flowCount } = gatedDeviceStart();
    const events: string[] = [];
    const stop = vi.fn(() => { events.push("server.stop"); });
    const drain = vi.fn(async () => {
      const count = flowCount();
      events.push(`content.drain:${count}`);
      return count;
    });
    const dispose = vi.fn(async () => {
      events.push(`app.dispose:${flowCount()}`);
      await app.dispose();
    });
    const closeDb = vi.fn(() => {
      events.push(`db.close:${flowCount()}`);
      db.close();
    });
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(closeDb));
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      yield* startApiWorkers({
        fetch: app.fetch,
        listen: (handle) => {
          void handle(request);
          return { stop };
        },
        sweep: vi.fn(),
        contentSync: { trigger: () => ({ scheduled: true, sha: null }), stop() {}, drain: async () => { await drain(); } },
      });
      yield* entered.await;
      controller.abort();
    })));
    yield* entered.await;
    yield* TestClock.adjust("1 second");
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(drain).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(closeDb).not.toHaveBeenCalled();
    expect(db.isOpen).toBe(true);
    expect(flowCount()).toBe(0);
    yield* release.open;
    yield* Fiber.join(server);
    expect(drain).toHaveResolvedWith(1);
    expect(dispose).toHaveBeenCalledOnce();
    expect(closeDb).toHaveBeenCalledOnce();
    expect(db.isOpen).toBe(false);
    expect(events).toEqual(["server.stop", "content.drain:1", "app.dispose:1", "db.close:1"]);
    expect(yield* TestConsole.logLines).toEqual([]);
  }));

it.effect("shutdownSignal aborts pre-write body reads and GitHub fetches before SQLite close", () =>
  Effect.gen(function* () {
    const shutdownController = new AbortController();
    const db = openDb(":memory:");
    const enteredFetch = Latch.makeUnsafe();
    let fetchSignalAborted = false;
    const slowFetch = (async (_url: unknown, init?: RequestInit) => {
      enteredFetch.openUnsafe();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          fetchSignalAborted = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    }) as typeof fetch;
    const github = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", {
      timeoutMs: 30_000,
      fetch: slowFetch,
      shutdownSignal: shutdownController.signal,
    });
    const { app } = createApp({
      db, clock: new FakeClock(), github, repoRoot: FIXTURE, config: defaultConfig(), policy: POLICY,
      shutdownSignal: shutdownController.signal,
      secrets: { internalHmacKey: "k", addressHashKey: "a", botRequestKey: "b" },
    });
    // 1. Slow GitHub fetch on device/start + 2. Stalled POST body read on device/poll
    const stalledBody = new ReadableStream<Uint8Array>({ start() {} });
    const bodyReq = new Request("http://localhost/api/v1/auth/device/poll", {
      method: "POST",
      body: stalledBody,
      duplex: "half",
    } as RequestInit);
    const ghReq = new Request("http://localhost/api/v1/auth/device/start", { method: "POST" });

    let ghRes!: Promise<Response>;
    let bodyRes!: Promise<Response>;
    const shutdown = yield* Latch.make();
    const server = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      yield* startApiWorkers({
        fetch: app.fetch,
        onShutdown: () => shutdownController.abort(new Error("shutting down")),
        listen: (handle) => {
          ghRes = handle(ghReq);
          bodyRes = handle(bodyReq);
          return { stop() {} };
        },
        sweep: vi.fn(),
      });
      yield* enteredFetch.await;
      yield* shutdown.await;
    })));
    yield* enteredFetch.await;
    yield* shutdown.open;
    yield* Fiber.join(server);
    expect(fetchSignalAborted).toBe(true);
    expect((yield* Effect.promise(() => ghRes)).status).toBe(503);
    expect((yield* Effect.promise(() => bodyRes)).status).toBe(503);
    expect(db.isOpen).toBe(false);
    expect(yield* TestConsole.logLines).toEqual([]);
  }));
