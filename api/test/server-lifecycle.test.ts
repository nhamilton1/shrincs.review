// Production server wiring and lifecycle tests (C10, C11, C13, C14, C23).
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigProvider, Effect, Exit, Fiber, Latch } from "effect";
import * as App from "../src/app.ts";
import * as AutoReview from "../src/autoreview.ts";
import { run } from "../src/db.ts";
import * as IssueFiler from "../src/issuefiler.ts";
import { serveApi } from "../src/server.ts";
import { FIXTURE, makeEnv, REAL_ROOT } from "./helpers.ts";

const tmps: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmps.push(dir);
  return dir;
}

function makeContentRoot(base: string): string {
  const root = join(base, "content");
  cpSync(FIXTURE, root, { recursive: true });
  cpSync(join(REAL_ROOT, "policy"), join(root, "policy"), { recursive: true });
  cpSync(join(REAL_ROOT, "config", "project.json"), join(root, "config", "project.json"));
  return root;
}

const baseCredentials = {
  GITHUB_CLIENT_ID: "test-client",
  GITHUB_CLIENT_SECRET: "test-oauth",
  INTERNAL_HMAC_KEY: "test-hmac",
  ADDRESS_HASH_KEY: "test-address",
  BOT_REQUEST_KEY: "test-bot",
};

function provideEnv(overrides: Record<string, string | undefined>) {
  return Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnvRecord({ ...baseCredentials, ...overrides }, { preserveEmptyStrings: true }),
  );
}

/**
 * Minimal Bun.serve shim backed by node:http when running under Vitest/Node so `serveApi` executes its real
 * listener, /healthz bypass, hook attachment, and non-idle shutdown path in both Node and Bun.
 */
function installServeHarness(opts: {
  onListening?: (port: number) => void;
  onStop?: (force?: boolean) => void | Promise<void>;
} = {}) {
  const realBun = (globalThis as Record<string, unknown>).Bun;
  const serveCalls: Array<{ port: number; hostname: string }> = [];
  const shim = {
    serve(cfg: { port: number; hostname: string; fetch: (r: Request) => Response | Promise<Response> }) {
      serveCalls.push({ port: cfg.port, hostname: cfg.hostname });
      let actualPort = cfg.port;
      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const method = req.method ?? "GET";
          const hasBody = method !== "GET" && method !== "HEAD" && chunks.length > 0;
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(", "));
          }
          const webReq = new Request(`http://${cfg.hostname}:${actualPort}${req.url ?? "/"}`, {
            method,
            headers,
            ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
          });
          const webRes = await cfg.fetch(webReq);
          res.statusCode = webRes.status;
          webRes.headers.forEach((value, key) => res.setHeader(key, value));
          const body = Buffer.from(await webRes.arrayBuffer());
          res.end(body);
        } catch {
          res.statusCode = 500;
          res.end("internal error");
        }
      });
      // Synchronously start listening; onListening notifies once bound.
      server.listen(cfg.port, cfg.hostname, () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          actualPort = addr.port;
          opts.onListening?.(addr.port);
        }
      });
      return {
        get port() { return actualPort; },
        async stop(force?: boolean) {
          await opts.onStop?.(force);
          await new Promise<void>((resolve) => {
            if (force) server.closeAllConnections?.();
            server.close(() => resolve());
          });
        },
      };
    },
  };
  (globalThis as Record<string, unknown>).Bun = shim;
  return {
    serveCalls,
    restore() {
      if (realBun === undefined) delete (globalThis as Record<string, unknown>).Bun;
      else (globalThis as Record<string, unknown>).Bun = realBun;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of tmps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("serveApi lifecycle and production wiring", () => {
  it("fails fast if app.ready() rejects before Bun.serve binds, closing SQLite and detaching signal listeners", async () => {
    const tmp = makeTmp("shrincs-ready-fail-");
    const contentRoot = makeContentRoot(tmp);
    const termBefore = process.listenerCount("SIGTERM");
    const intBefore = process.listenerCount("SIGINT");

    const harness = installServeHarness();
    let capturedDb: { isOpen: boolean } | undefined;
    const origCreateApp = App.createApp;
    vi.spyOn(App, "createApp").mockImplementation((deps) => {
      capturedDb = deps.db;
      const built = origCreateApp(deps);
      return {
        ...built,
        app: {
          ...built.app,
          ready: async () => { throw new Error("router layer build failed"); },
        },
      };
    });

    try {
      const exit = await Effect.runPromise(Effect.exit(serveApi.pipe(provideEnv({
        API_PORT: "0",
        HOST: "127.0.0.1",
        CONTENT_ROOT: contentRoot,
        CONTENT_SYNC: "0",
        DB_PATH: join(tmp, "api.sqlite"),
      }))));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(harness.serveCalls).toHaveLength(0);
      expect(capturedDb?.isOpen).toBe(false);
      expect(process.listenerCount("SIGTERM")).toBe(termBefore);
      expect(process.listenerCount("SIGINT")).toBe(intBefore);
    } finally {
      harness.restore();
    }
  });

  it("wires autoReview hooks, broker, contentSync, exportData, ignores duplicate SIGTERM during non-idle drain, and releases resources cleanly", async () => {
    const tmp = makeTmp("shrincs-lifecycle-");
    const contentRoot = makeContentRoot(tmp);
    const stateDir = join(tmp, "state");
    const exportDir = join(tmp, "export");
    const termBefore = process.listenerCount("SIGTERM");
    const intBefore = process.listenerCount("SIGINT");

    const listening = Latch.makeUnsafe();
    let boundPort = 0;
    const stopGate = Latch.makeUnsafe();
    const stopEntered = Latch.makeUnsafe();
    const harness = installServeHarness({
      onListening: (port) => { boundPort = port; listening.openUnsafe(); },
      onStop: async () => {
        stopEntered.openUnsafe();
        await Effect.runPromise(stopGate.await);
      },
    });

    const invoke = vi.fn(async () => {});
    const brokerInvoker: IssueFiler.Invoker = {
      invoke: vi.fn(async () => ({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z", permissions: {} })),
    };
    vi.spyOn(AutoReview, "asyncLambdaInvoker").mockResolvedValue(invoke);
    vi.spyOn(IssueFiler, "lambdaInvoker").mockResolvedValue(brokerInvoker);

    // Intercept content-sync fetch so no external network calls occur.
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://api.github.com/")) {
        return Promise.resolve(new Response(null, { status: 304 }));
      }
      return realFetch(input, init);
    });

    let capturedApp: App.App | undefined;
    let disposeCalled = false;
    const origCreateApp = App.createApp;
    vi.spyOn(App, "createApp").mockImplementation((deps) => {
      const built = origCreateApp(deps);
      const origDispose = built.app.dispose;
      built.app.dispose = async () => {
        disposeCalled = true;
        expect(built.ctx.db.isOpen).toBe(true);
        await origDispose();
      };
      capturedApp = built;
      return built;
    });

    const logs: string[] = [];
    const origLog = console.log;
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    try {
      const fiber = Effect.runFork(serveApi.pipe(provideEnv({
        API_PORT: "0",
        HOST: "127.0.0.1",
        CONTENT_ROOT: contentRoot,
        CONTENT_STATE_DIR: stateDir,
        CONTENT_SYNC: "1",
        CONTENT_SYNC_MIN_GAP_SECONDS: "0",
        EXPORT_DIR: exportDir,
        DB_PATH: join(tmp, "api.sqlite"),
        AUTO_REVIEW_FUNCTION_NAME: "shrincs-auto-reviewer",
        AUTO_REVIEW_MODEL: "test-model",
        BROKER_REPORTER_FUNCTION_NAME: "shrincs-broker-reporter",
      })));

      await Effect.runPromise(listening.await);
      expect(boundPort).toBeGreaterThan(0);

      // Verify all production hooks and subsystems were wired.
      expect(capturedApp?.ctx.autoReview?.onResult).toBeTypeOf("function");
      expect(capturedApp?.ctx.autoReview?.scheduleResettle).toBeTypeOf("function");
      expect(capturedApp?.ctx.contentSync).toBeDefined();
      expect(capturedApp?.ctx.issueFiler).toBeDefined();

      // Verify /healthz and an HttpApi route both answer 200.
      const healthRes = await realFetch(`http://127.0.0.1:${boundPort}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      const boardRes = await realFetch(`http://127.0.0.1:${boundPort}/api/v1/board`);
      expect(boardRes.status).toBe(200);

      // Trigger first SIGTERM, wait until drain is mid-stop, then send a duplicate SIGTERM.
      process.emit("SIGTERM");
      await Effect.runPromise(stopEntered.await);
      process.emit("SIGTERM");
      expect(logs.some((l) => l.includes("ignoring duplicate SIGTERM during shutdown"))).toBe(true);
      expect(disposeCalled).toBe(false);
      expect(capturedApp?.ctx.db.isOpen).toBe(true);

      // Let HTTP stop finish and verify full teardown order and zero signal listener leaks.
      stopGate.openUnsafe();
      await Effect.runPromise(Fiber.join(fiber));

      expect(disposeCalled).toBe(true);
      expect(capturedApp?.ctx.db.isOpen).toBe(false);
      expect(process.listenerCount("SIGTERM")).toBe(termBefore);
      expect(process.listenerCount("SIGINT")).toBe(intBefore);
    } finally {
      console.log = origLog;
      harness.restore();
    }
  });

  it("detaches SIGTERM and SIGINT listeners cleanly when serveApi is interrupted in-process", async () => {
    const tmp = makeTmp("shrincs-interrupt-");
    const contentRoot = makeContentRoot(tmp);
    const termBefore = process.listenerCount("SIGTERM");
    const intBefore = process.listenerCount("SIGINT");

    const listening = Latch.makeUnsafe();
    const harness = installServeHarness({ onListening: () => listening.openUnsafe() });
    try {
      const fiber = Effect.runFork(serveApi.pipe(provideEnv({
        API_PORT: "0",
        HOST: "127.0.0.1",
        CONTENT_ROOT: contentRoot,
        CONTENT_SYNC: "0",
        DB_PATH: join(tmp, "api.sqlite"),
      })));
      await Effect.runPromise(listening.await);
      expect(process.listenerCount("SIGTERM")).toBe(termBefore + 1);
      expect(process.listenerCount("SIGINT")).toBe(intBefore + 1);

      await Effect.runPromise(Fiber.interrupt(fiber));
      expect(process.listenerCount("SIGTERM")).toBe(termBefore);
      expect(process.listenerCount("SIGINT")).toBe(intBefore);
    } finally {
      harness.restore();
    }
  });
});

describe("auto-review dispatch shutdown check (C11)", () => {
  it("stops the dispatch loop before invoking subsequent queued jobs once shutdown begins", async () => {
    const shutdownController = new AbortController();
    const invoked: string[] = [];
    const env = makeEnv();
    env.ctx.shutdownSignal = shutdownController.signal;
    env.ctx.autoReview = {
      functionName: "shrincs-auto-reviewer",
      model: "test-model",
      invoke: async (_fn, payload) => {
        invoked.push(payload.job_id);
        // Shutdown begins while item #1 is being invoked.
        shutdownController.abort(new Error("shutting down"));
      },
      log: () => {},
    };
    const finding = env.ctx.repo?.findings[0]?.finding.data.id as string;
    expect(finding).toBeTruthy();

    const now = "2026-12-13T12:00:00.000Z";
    run(env.ctx.db, "DELETE FROM auto_review_jobs");
    run(env.ctx.db, "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
      "ARJ-1", "finding", finding, "h1", "queued", now, now);
    run(env.ctx.db, "INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
      "ARJ-2", "finding", finding, "h2", "queued", now, now);

    const out = await AutoReview.dispatch(env.ctx);
    expect(invoked).toEqual(["ARJ-1"]);
    expect(out.dispatched).toEqual(["ARJ-1"]);

    const rows = env.ctx.db.prepare("SELECT id, state, reserved_micros FROM auto_review_jobs ORDER BY id").all() as Array<{ id: string; state: string; reserved_micros: number }>;
    expect(rows).toEqual([
      { id: "ARJ-1", state: "dispatched", reserved_micros: 2_000_000 },
      { id: "ARJ-2", state: "queued", reserved_micros: 0 },
    ]);
  });
});
