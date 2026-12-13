// Production entry point: `bun api/src/server.ts`. Configuration via environment (see api/README.md).
import { ConfigProvider, Console, Effect, Redacted } from "effect";
import { loadApiConfig } from "./api-config.ts";
import { startApiWorkers } from "./api-workers.ts";
import { createApp } from "./app.ts";
import { asyncLambdaInvoker, dispatch, resettleForTest } from "./autoreview.ts";
import { ContentSync, GitHubContentFetcher } from "./contentsync.ts";
import { type Db, openDb } from "./db.ts";
import { HttpGitHubClient } from "./github.ts";
import { BrokerIssueFiler, brokerReadToken, lambdaInvoker } from "./issuefiler.ts";
import { exportData } from "./snapshot.ts";
import { systemClock } from "./util.ts";

// Answer /healthz outside the app's rate limits (ADR 5013).
function healthz(db: Db): Response {
  let ok = true;
  try {
    db.prepare("SELECT 1").get();
  } catch {
    ok = false;
  }
  return new Response(`${JSON.stringify({ ok })}\n`, { status: ok ? 200 : 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/** Run the API until shutdown, releasing acquired resources even when startup fails. */
export const serveApi = Effect.gen(function* () {
  // Acquired first so the signal guard stays installed throughout drain/disposal and detaches last.
  const signals = yield* Effect.acquireRelease(
    Effect.sync(() => {
      let triggered: string | null = null;
      let notify: ((signal: string) => void) | null = null;
      const onSignal = (signal: string) => {
        if (triggered !== null) {
          console.log(`task api ignoring duplicate ${signal} during shutdown`);
          return;
        }
        triggered = signal;
        notify?.(signal);
      };
      const onTerm = () => onSignal("SIGTERM");
      const onInt = () => onSignal("SIGINT");
      process.on("SIGTERM", onTerm);
      process.on("SIGINT", onInt);
      return {
        await: Effect.callback<string>((resume) => {
          if (triggered !== null) {
            resume(Effect.succeed(triggered));
            return;
          }
          notify = (signal) => resume(Effect.succeed(signal));
          return Effect.sync(() => { notify = null; });
        }),
        detach: () => {
          process.off("SIGTERM", onTerm);
          process.off("SIGINT", onInt);
        },
      };
    }),
    (s) => Effect.sync(() => s.detach()),
  );
  const settings = yield* loadApiConfig;
  const { config, repoRoot, contentSync: sync, exportDir, hostname, port } = settings;
  const shutdownController = new AbortController();
  // Reverse release order: stop workers and drain pushes, dispose the app, close SQLite, then detach signals.
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => openDb(settings.dbPath)),
    (db) => Effect.try(() => db.close()).pipe(Effect.ignore),
  );
  // One broker client serves both reads and issue filing. A fixed read token takes precedence.
  const broker = settings.broker.functionName
    ? { name: settings.broker.functionName, invoker: yield* Effect.tryPromise(() => lambdaInvoker()) }
    : null;
  const readCredential = (settings.githubReadToken && Redacted.value(settings.githubReadToken)) ||
    (broker ? brokerReadToken(broker.invoker, broker.name) : null);
  const github = new HttpGitHubClient(
    Redacted.value(settings.githubClientId), Redacted.value(settings.githubClientSecret),
    `${config.siteOrigin}/auth/github/callback`, readCredential,
    { shutdownSignal: shutdownController.signal },
  );
  // Startup import settles findings. It must see the same review gate as later content syncs.
  const autoReview = settings.autoReview
    ? { ...settings.autoReview, invoke: yield* Effect.tryPromise(() => asyncLambdaInvoker()) }
    : undefined;
  const { app, sweep, ctx } = yield* Effect.acquireRelease(
    Effect.sync(() => createApp({
      db, clock: systemClock, github, autoReview, repoRoot, config,
      shutdownSignal: shutdownController.signal,
      secrets: {
        internalHmacKey: Redacted.value(settings.internalHmacKey),
        addressHashKey: Redacted.value(settings.addressHashKey),
        botRequestKey: Redacted.value(settings.botRequestKey),
      },
      issueFiler: broker && !settings.broker.issueFilerAbsence
        ? new BrokerIssueFiler(broker.invoker, broker.name, config.contentRepo)
        : undefined,
      issueFilerAbsence: settings.broker.issueFilerAbsence,
    })),
    ({ app }) => Effect.tryPromise(() => app.dispose()).pipe(
      Effect.timeout("1 second"),
      Effect.catch(() => Console.log("ALERT api-shutdown-failed: app disposal did not complete")),
    ),
  );
  // Fail fast if router or layer construction rejects instead of serving 200 /healthz on a broken app.
  yield* Effect.tryPromise(() => app.ready());
  const contentSync = sync ? new ContentSync(ctx, {
    stateDir: sync.stateDir,
    fetcher: new GitHubContentFetcher(config.contentRepo, readCredential),
    minGapMs: sync.minGapMs,
  }, sync.boot) : undefined;
  if (contentSync) ctx.contentSync = contentSync;
  let boundPort = port;
  yield* startApiWorkers({
    fetch: app.fetch,
    onShutdown: () => shutdownController.abort(new Error("api shutting down")),
    // Keep idleTimeout above two sequential GitHub calls (2 × GITHUB_TIMEOUT_MS) so Bun doesn't drop sockets before 503.
    listen: (fetch, hooks) => {
      if (ctx.autoReview) Object.assign(ctx.autoReview, hooks);
      const server = Bun.serve({
        port, hostname, maxRequestBodySize: 512 * 1024, idleTimeout: 30,
        fetch: (r) => new URL(r.url).pathname === "/healthz" && (r.method === "GET" || r.method === "HEAD") ? healthz(db) : fetch(r),
      });
      if (typeof server.port === "number") boundPort = server.port;
      return server;
    },
    sweep,
    dispatch: ctx.autoReview ? () => dispatch(ctx, { shouldStop: () => shutdownController.signal.aborted }) : undefined,
    resettle: ctx.autoReview ? (id) => resettleForTest(ctx, id) : undefined,
    contentSync,
    contentIntervalSeconds: sync?.intervalSeconds,
    exportData: exportDir ? () => exportData(ctx, exportDir) : undefined,
  });
  yield* Console.log(`task api listening on ${hostname}:${boundPort}`);
  const signal = yield* signals.await;
  yield* Console.log(`task api shutting down (${signal})`);
}).pipe(Effect.scoped);

if (import.meta.main) {
  // Explicit empty overrides differ from absent keys (notably MINISIGN_PUBKEY).
  const provider = ConfigProvider.fromEnv({ preserveEmptyStrings: true });
  await Effect.runPromise(Effect.provideService(serveApi, ConfigProvider.ConfigProvider, provider));
  process.exit(0);
}

declare const Bun: { serve(o: { port: number; hostname: string; fetch: (r: Request) => Response | Promise<Response>; maxRequestBodySize: number; idleTimeout?: number }): { port?: number; stop(closeActiveConnections?: boolean): void | Promise<void> } };
