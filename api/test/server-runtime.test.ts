import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { Agent, get, type IncomingMessage, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "@effect/vitest";
import { ConfigProvider, Console, Effect, Exit, Fiber, Latch, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock, TestConsole } from "effect/testing";
import { startApiWorkers } from "../src/api-workers.ts";
import { createApp, type App } from "../src/app.ts";
import { ContentSync, GitHubContentFetcher } from "../src/contentsync.ts";
import { openDb } from "../src/db.ts";
import { HttpGitHubClient } from "../src/github.ts";
import { applyWorkerOutageGrace, leaseRow, sweepIfStale } from "../src/leases.ts";
import { ServerRuntime } from "../src/server-runtime.ts";
import { serveApi } from "../src/server.ts";
import type { Ctx } from "../src/context.ts";
import { AGENT, FIXTURE, FakeClock, MIN, REAL_ROOT, makeEnv } from "./helpers.ts";

const environment = {
  CONTENT_ROOT: "",
  HOST: "127.0.0.1", API_PORT: "0", DB_PATH: ":memory:", CONTENT_SYNC: "0", AUTO_REVIEW: "0",
  GITHUB_CLIENT_ID: "test-client", GITHUB_CLIENT_SECRET: "test-oauth",
  INTERNAL_HMAC_KEY: "test-hmac", ADDRESS_HASH_KEY: "test-address", BOT_REQUEST_KEY: "test-bot",
};

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "api-runtime-"));
  cpSync(FIXTURE, root, { recursive: true });
  cpSync(join(REAL_ROOT, "policy"), join(root, "policy"), { recursive: true });
  cpSync(join(REAL_ROOT, "config/project.json"), join(root, "config/project.json"));
  environment.CONTENT_ROOT = root;
  return () => rmSync(root, { recursive: true, force: true });
});

it.effect("rejects a failed router build before workers or listen and disposes the app before SQLite", () =>
  Effect.gen(function* () {
    const failure = new Error("router SQL layer failed");
    const reads = () => Layer.effect(SqlClient.SqlClient, Effect.die(failure));
    const workers = vi.fn(startApiWorkers);
    const disposed = vi.fn();
    const startup = vi.fn<typeof createApp>((deps) => {
      const result = createApp({ ...deps, sqliteReadLayer: reads });
      const dispose = result.app.dispose;
      result.app.dispose = async () => {
        await dispose();
        disposed(deps.db.isOpen);
      };
      return result;
    });
    const error = yield* Effect.flip(serveApi.pipe(
      Effect.provide(ServerRuntime.testLayer({ createApp: startup, startApiWorkers: workers })),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(environment)),
    ));
    expect(error).toMatchObject({ cause: failure });
    expect(workers).not.toHaveBeenCalled();
    expect(disposed).toHaveBeenCalledWith(true);
    expect(startup.mock.calls[0]![0].db.isOpen).toBe(false);
  }));

it.effect("unwinds a SIGTERM during router startup without binding or starting workers", () =>
  Effect.gen(function* () {
    const terms = process.rawListeners("SIGTERM");
    const workers = vi.fn(startApiWorkers);
    const disposed = vi.fn();
    const startup = vi.fn<typeof createApp>((deps) => {
      const result = createApp(deps);
      const { ready, dispose } = result.app;
      result.app.ready = async () => {
        process.rawListeners("SIGTERM").find((listener) => !terms.includes(listener))!();
        await ready();
      };
      result.app.dispose = async () => {
        await dispose();
        disposed(deps.db.isOpen);
      };
      return result;
    });
    yield* serveApi.pipe(
      Effect.provide(ServerRuntime.testLayer({ createApp: startup, startApiWorkers: workers })),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(environment)),
    );
    expect(workers).not.toHaveBeenCalled();
    expect(disposed).toHaveBeenCalledWith(true);
    expect(startup.mock.calls[0]![0].db.isOpen).toBe(false);
    expect(process.rawListeners("SIGTERM")).toEqual(terms);
    expect(yield* TestConsole.logLines).toContain("task api shutting down (SIGTERM)");
  }));

for (const mode of ["SIGTERM", "startup failure", "startup failure with throwing console"] as const) {
  it.effect(`alerts once on SQLite close failure without changing the outcome of ${mode}`, () =>
    Effect.gen(function* () {
      const terms = process.rawListeners("SIGTERM");
      const failure = new Error("router startup failed");
      const db = openDb();
      const close = vi.spyOn(db, "close").mockImplementation(() => {
        throw new Error("private SQLite details");
      });
      const runtime = ServerRuntime.testLayer({
        openDb: () => db,
        createApp: (deps) => {
          const result = createApp(deps);
          const ready = result.app.ready;
          result.app.ready = async () => {
            await ready();
            if (mode !== "SIGTERM") throw failure;
            process.rawListeners("SIGTERM").find((listener) => !terms.includes(listener))!();
          };
          return result;
        },
      });
      try {
        const server = serveApi.pipe(
          Effect.provide(runtime),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(environment)),
        );
        if (mode === "startup failure with throwing console") {
          const sink = yield* Console.Console;
          const exit = yield* Effect.exit(server.pipe(Effect.provideService(Console.Console, {
            ...sink,
            log(message: string) {
              sink.log(message);
              if (message.startsWith("ALERT")) throw new Error("console unavailable");
            },
          })));
          if (Exit.isSuccess(exit)) throw new Error("expected router startup failure");
          expect(exit.cause.reasons).toHaveLength(1);
          const reason = exit.cause.reasons[0]!;
          expect(reason._tag === "Fail" && "cause" in reason.error && reason.error.cause).toBe(failure);
        } else if (mode === "startup failure") expect(yield* Effect.flip(server)).toHaveProperty("cause", failure);
        else yield* server;
        expect(close).toHaveBeenCalledOnce();
        expect(db.isOpen).toBe(true);
        expect(process.rawListeners("SIGTERM")).toEqual(terms);
        const lines = yield* TestConsole.logLines;
        expect(lines.join("\n")).not.toContain("private SQLite details");
        expect(lines.filter((line) => typeof line === "string" && line.startsWith("ALERT"))).toEqual([
          "ALERT api-shutdown-failed: database close failed",
        ]);
      } finally {
        close.mockRestore();
        if (db.isOpen) db.close();
      }
    }));
}

it.effect("applies the outage grace before listening so a restart's first request sweep keeps leases (#28884)", () =>
  Effect.gen(function* () {
    const terms = process.rawListeners("SIGTERM");
    const dir = mkdtempSync(join(tmpdir(), "api-grace-"));
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(dir, { recursive: true, force: true })));
    const dbPath = join(dir, "api.sqlite");
    // Before the outage: a lease and a worker tick that stamps worker_sweep_at.
    const before = makeEnv({ root: environment.CONTENT_ROOT, dbPath });
    const token = yield* Effect.promise(() => before.signIn(961, "graceuser"));
    const claim = yield* Effect.promise(() => before.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000002" } }));
    expect(claim.status).toBe(200);
    const leaseId = ((yield* Effect.promise(() => claim.json())) as { lease: { id: string } }).lease.id;
    expect(applyWorkerOutageGrace(before.ctx)).toBe(0);
    yield* Effect.promise(() => before.app.dispose());
    before.ctx.db.close();
    // Restart 90 minutes later: past the silence expiry, before the first 30 s worker tick.
    const clock = new FakeClock(before.clock.t + 90 * MIN);
    let ctx!: Ctx;
    let atListen: string | undefined;
    const listening = yield* Latch.make();
    const runtime = ServerRuntime.testLayer({
      createApp: (deps) => {
        const built = createApp({ ...deps, clock });
        ctx = built.ctx;
        return built;
      },
      serve: () => {
        atListen = leaseRow(ctx, leaseId)?.expires_at;
        listening.openUnsafe();
        return { port: 1234, stop() {} };
      },
    });
    const server = yield* Effect.forkScoped(serveApi.pipe(
      Effect.provide(runtime),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ ...environment, DB_PATH: dbPath })),
    ));
    yield* listening.await;
    expect(atListen! > clock.now().toISOString()).toBe(true);
    sweepIfStale(ctx); // what POST /leases/next or /claim does first
    expect(leaseRow(ctx, leaseId)?.state).toBe("active");
    process.rawListeners("SIGTERM").find((listener) => !terms.includes(listener))!();
    yield* Fiber.join(server);
  }));

for (const mode of ["SIGTERM", "interrupt", "forced"] as const) {
  it.effect(`keeps signal guards through ${mode} teardown and releases only idle resources`, () =>
    Effect.gen(function* () {
      const terms = process.rawListeners("SIGTERM");
      const ints = process.rawListeners("SIGINT");
      const polling = yield* Latch.make();
      const entered = yield* Latch.make();
      const release = yield* Latch.make();
      const stop = vi.fn();
      let fetch!: (request: Request) => Promise<Response>;
      const broker = vi.fn(async () => ({ invoke: vi.fn() }));
      const invoker = vi.fn(async () => vi.fn());
      const draining = yield* Latch.make();
      const drain = vi.fn<() => Promise<void>>();
      const latest = vi.fn(async () => {
        polling.openUnsafe();
        await Effect.runPromise(release.await);
        return null;
      });
      const start = vi.fn(async (signal?: AbortSignal) => {
        entered.openUnsafe();
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("cancelled");
      });
      const create = vi.fn(createApp);
      const runtime = ServerRuntime.testLayer({
        serve: (options) => {
          expect(options.port).toBe(0);
          fetch = options.fetch;
          return { port: 1234, stop };
        },
        lambdaInvoker: broker,
        asyncLambdaInvoker: invoker,
        createGitHubClient: (...args) => {
          const client = new HttpGitHubClient(...args);
          client.startDeviceFlow = start;
          return client;
        },
        createContentFetcher: (...args) => {
          const fetcher = new GitHubContentFetcher(...args);
          fetcher.latest = latest;
          return fetcher;
        },
        createContentSync: (...args) => {
          const sync = new ContentSync(...args);
          const drainContent = sync.drain.bind(sync);
          sync.drain = () => {
            draining.openUnsafe();
            const pending = drainContent();
            drain.mockImplementationOnce(() => pending);
            return drain();
          };
          return sync;
        },
        createApp: create,
      });
      try {
        const server = yield* Effect.forkScoped(serveApi.pipe(
          Effect.provide(runtime),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({
            ...environment, CONTENT_SYNC: "1", CONTENT_STATE_DIR: join(environment.CONTENT_ROOT, "state"),
            AUTO_REVIEW: "1", AUTO_REVIEW_FUNCTION_NAME: "review", BROKER_REPORTER_FUNCTION_NAME: "broker",
          })),
        ));
        // Binding precedes the boot poll. Wait until the worker really owns in-flight I/O.
        yield* polling.await;
        const { app, ctx } = create.mock.results[0]!.value as App;
        const dispose = app.dispose;
        const disposed = vi.fn();
        app.dispose = async () => {
          await dispose();
          disposed(ctx.db.isOpen);
        };
        const request = fetch(new Request("http://localhost/api/v1/auth/device/start", { method: "POST" }));
        yield* entered.await;
        expect(latest).toHaveBeenCalledOnce();
        expect(broker).toHaveBeenCalledOnce();
        expect(invoker).toHaveBeenCalledOnce();
        const term = process.rawListeners("SIGTERM").find((listener) => !terms.includes(listener))!;
        if (mode === "interrupt") yield* Effect.forkScoped(Fiber.interrupt(server));
        else term();
        yield* TestClock.adjust("1 second");
        expect(stop).toHaveBeenCalledOnce();
        expect(process.rawListeners("SIGTERM")).toContain(term);
        term();
        expect(start.mock.calls[0]![0]!.aborted).toBe(true);
        yield* Effect.promise(() => request);
        yield* draining.await;
        expect(drain).toHaveBeenCalledOnce();
        expect(ctx.db.isOpen).toBe(true);
        expect(disposed).not.toHaveBeenCalled();
        if (mode === "forced") yield* TestClock.adjust("5 seconds");
        else yield* release.open;
        if (mode === "interrupt") yield* Fiber.await(server);
        else yield* Fiber.join(server);
        expect(process.rawListeners("SIGTERM")).toEqual(terms);
        expect(process.rawListeners("SIGINT")).toEqual(ints);
        if (mode === "forced") {
          expect(ctx.db.isOpen).toBe(true);
          expect(disposed).not.toHaveBeenCalled();
          yield* release.open;
          yield* Effect.promise(() => drain.mock.results[0]!.value);
          yield* Effect.promise(dispose);
          ctx.db.close();
        } else {
          expect(disposed).toHaveBeenCalledWith(true);
          expect(ctx.db.isOpen).toBe(false);
        }
      } finally {
        yield* release.open;
      }
    }), 10_000);
}

it.each(["idle keep-alive", "slow POST"])("serves traffic under Bun and exits on SIGTERM (%s)", async (mode) => {
  const child = spawn("bun", ["--smol", "--no-env-file", "src/server.ts"], {
    cwd: new URL("../", import.meta.url),
    env: { PATH: process.env.PATH, ...environment },
    timeout: 45_000, killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let slow: ReturnType<typeof httpRequest> | undefined;
  let logs = "";
  child.stderr.on("data", (data) => { logs += data; });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.stdout.on("data", (data) => {
        logs += data;
        const match = /task api listening on 127\.0\.0\.1:(\d+)\r?\n/.exec(logs);
        if (match) resolve(Number(match[1]));
      });
      closed.then(() => reject(new Error(`Bun exited before listening: ${logs}`)), reject);
    });
    async function request(path: string) {
      const req = get({ host: environment.HOST, port, path, agent });
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        req.once("response", resolve);
        req.once("error", reject);
      });
      let body = "";
      for await (const chunk of response) body += chunk;
      expect(response.statusCode, body).toBe(200);
      return { req, headers: response.headers, body: JSON.parse(body) };
    }
    const health = await request("/healthz");
    expect(health.body).toEqual({ ok: true });
    expect(health.headers["cache-control"]).toBe("no-store");
    const status = await request("/api/v1/status");
    expect(status.body.protocol.version).toEqual(expect.any(String));
    expect(status.headers["content-type"]).toMatch(/^application\/json(?:; charset=utf-8)?$/i);
    expect(status.req.reusedSocket).toBe(true);
    expect(status.req.socket?.destroyed).toBe(false);
    if (mode === "slow POST") {
      // Reuse the established connection. Leave the JSON body incomplete so no
      // authentication call can run, then round-trip a second socket as a barrier.
      slow = httpRequest({
        host: environment.HOST, port, agent, path: "/api/v1/auth/device/poll", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": "100" },
      });
      slow.on("error", () => {}); // The server can reset the socket on forced close.
      await new Promise<void>((resolve, reject) => slow!.write("{", (error) => error ? reject(error) : resolve()));
      expect(slow.reusedSocket).toBe(true);
      const health = await fetch(`http://${environment.HOST}:${port}/healthz`);
      expect(await health.json()).toEqual({ ok: true });
      expect(slow.destroyed).toBe(false);
    }
    const start = performance.now();
    child.kill("SIGTERM");
    if (slow) {
      await new Promise<void>((resolve, reject) => {
        const check = () => { if (logs.includes("task api shutting down (SIGTERM)")) resolve(); };
        child.stdout.on("data", check);
        check();
        closed.then(() => reject(new Error(`Bun exited before draining: ${logs}`)), reject);
      });
      expect(child.kill("SIGTERM")).toBe(true);
    }
    expect(await closed, logs).toEqual([0, null]);
    const elapsed = performance.now() - start;
    expect(logs).toContain("task api shutting down (SIGTERM)");
    expect(elapsed).toBeLessThan(8_000);
    expect(logs).not.toContain("ALERT api-shutdown-failed");
  } finally {
    slow?.destroy();
    agent.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}, 50_000);
