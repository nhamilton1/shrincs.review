// Production entry point: `bun api/src/server.ts`. Configuration via environment (see api/README.md).
import { Clock, ConfigProvider, Console, Deferred, Effect, Redacted } from "effect";
import { loadApiConfig } from "./api-config.ts";
import { startApiWorkers } from "./api-workers.ts";
import { createApp } from "./app.ts";
import { asyncLambdaInvoker, dispatchReviews, resettle } from "./autoreview.ts";
import { ContentSync, GitHubContentFetcher } from "./contentsync.ts";
import { type Db, openDb } from "./db.ts";
import { HttpGitHubClient } from "./github.ts";
import { BrokerIssueFiler, brokerReadToken, lambdaInvoker } from "./issuefiler.ts";
import { GitHubPullReader, PR_RECONCILE, reconcilePrsEffect, type CheckedAt } from "./pr-reconcile.ts";
import { BrokerPullOpener } from "./pullopener.ts";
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
  const sink = yield* Console.Console;
  const logShutdownMessage = (message: string) => {
    try {
      sink.log(message);
    } catch {
      // A broken console must not change the server exit cause or escape a signal handler.
    }
  };
  // Register first so repeated signals stay handled through the last resource release.
  const signal = yield* Deferred.make<string>();
  const onTerm = () => {
    if (!Deferred.doneUnsafe(signal, Effect.succeed("SIGTERM"))) logShutdownMessage("ignoring duplicate SIGTERM during shutdown");
  };
  const onInt = () => { Deferred.doneUnsafe(signal, Effect.succeed("SIGINT")); };
  yield* Effect.acquireRelease(Effect.sync(() => {
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);
  }), () => Effect.sync(() => {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  }));
  const settings = yield* loadApiConfig;
  const { config, repoRoot, contentSync: sync, exportDir, hostname, port } = settings;
  const logShutdown = Deferred.await(signal).pipe(Effect.map((name) => logShutdownMessage(`task api shutting down (${name})`)));
  if (yield* Deferred.isDone(signal)) return yield* logShutdown;
  // On forced exit, unfinished promises may still use both the app and SQLite.
  let retained = false;
  const retainResources = () => { retained = true; };
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => openDb(settings.dbPath)),
    (db) => retained ? Effect.void : Effect.try(() => db.close()).pipe(
      Effect.catch(() => Effect.sync(() => logShutdownMessage("ALERT api-shutdown-failed: database close failed"))),
    ),
  );
  // One Lambda invoker serves broker-reporter (reads + issue filing) and broker-pulls (fork PR opening).
  const sharedInvoker = settings.broker.functionName || settings.pullBroker.functionName
    ? yield* Effect.tryPromise(() => lambdaInvoker())
    : null;
  const broker = settings.broker.functionName && sharedInvoker
    ? { name: settings.broker.functionName, invoker: sharedInvoker }
    : null;
  const pullBroker = settings.pullBroker.functionName && sharedInvoker
    ? { name: settings.pullBroker.functionName, invoker: sharedInvoker }
    : null;
  const readCredential = (settings.githubReadToken && Redacted.value(settings.githubReadToken)) ||
    (broker ? brokerReadToken(broker.invoker, broker.name) : null);
  const github = new HttpGitHubClient(
    Redacted.value(settings.githubClientId), Redacted.value(settings.githubClientSecret),
    `${config.siteOrigin}/auth/github/callback`, readCredential,
  );
  // Startup import settles findings. It must see the same review gate as later content syncs.
  const autoReview = settings.autoReview
    ? { ...settings.autoReview, invoke: yield* Effect.tryPromise(() => asyncLambdaInvoker()) }
    : undefined;
  const { app, sweep, ctx } = yield* Effect.acquireRelease(
    Effect.sync(() => createApp({
      db, clock: systemClock, github, autoReview, repoRoot, config,
      secrets: {
        internalHmacKey: Redacted.value(settings.internalHmacKey),
        addressHashKey: Redacted.value(settings.addressHashKey),
        botRequestKey: Redacted.value(settings.botRequestKey),
      },
      issueFiler: broker && !settings.broker.issueFilerAbsence
        ? new BrokerIssueFiler(broker.invoker, broker.name, config.contentRepo)
        : undefined,
      issueFilerAbsence: settings.broker.issueFilerAbsence,
      pullOpener: pullBroker
        ? new BrokerPullOpener(pullBroker.invoker, pullBroker.name, config.contentRepo)
        : undefined,
      pullOpenerAbsence: settings.pullBroker.pullOpenerAbsence,
      bootSha: sync?.boot.sha ?? null,
    })),
    ({ app }) => retained ? Effect.void : Effect.tryPromise(() => app.dispose()).pipe(
      Effect.timeout("1 second"),
      Effect.catch(() => {
        retainResources();
        return Effect.sync(() => logShutdownMessage("ALERT api-shutdown-failed: app disposal did not complete"));
      }),
    ),
  );
  // Router layers build asynchronously. Don't expose /healthz until they succeed.
  yield* Effect.tryPromise(app.ready);
  // A signal during startup must unwind acquired resources without binding or polling.
  if (yield* Deferred.isDone(signal)) return yield* logShutdown;
  const contentSync = sync ? new ContentSync(ctx, {
    clock: yield* Clock.Clock,
    stateDir: sync.stateDir,
    fetcher: new GitHubContentFetcher(config.contentRepo, readCredential),
    minGapMs: sync.minGapMs,
  }, sync.boot) : undefined;
  if (contentSync) ctx.contentSync = contentSync;
  const pullReader = readCredential ? new GitHubPullReader(config.contentRepo, readCredential) : undefined;
  const pullsChecked: CheckedAt = new Map();
  let boundPort = port;
  yield* startApiWorkers({
    fetch: async (r) => new URL(r.url).pathname === "/healthz" && (r.method === "GET" || r.method === "HEAD") ? healthz(db) : app.fetch(r),
    onShutdown: app.abortRequests,
    retainResources,
    // Keep idleTimeout above two sequential GitHub calls (2 × GITHUB_TIMEOUT_MS) so Bun doesn't drop sockets before 503.
    listen: (fetch, hooks) => {
      if (ctx.autoReview) Object.assign(ctx.autoReview, hooks);
      const server = Bun.serve({
        port, hostname, maxRequestBodySize: 512 * 1024, idleTimeout: 30,
        fetch,
      });
      boundPort = server.port;
      return server;
    },
    sweep,
    dispatch: ctx.autoReview ? (shutdown) => dispatchReviews(ctx, shutdown) : undefined,
    resettle: ctx.autoReview ? (id) => resettle(ctx, id) : undefined,
    contentSync,
    contentIntervalSeconds: sync?.intervalSeconds,
    exportData: exportDir ? () => exportData(ctx, exportDir) : undefined,
    // Needs a GitHub read credential: anonymous reads are too few to spend here.
    reconcilePrs: pullReader ? (shutdown) => reconcilePrsEffect(ctx, pullReader, pullsChecked, shutdown) : undefined,
    reconcileIntervalSeconds: PR_RECONCILE.intervalSeconds,
  });
  yield* Console.log(`task api listening on ${hostname}:${boundPort}`);
  yield* logShutdown;
}).pipe(Effect.scoped);

if (import.meta.main) {
  // Explicit empty overrides differ from absent keys (notably MINISIGN_PUBKEY).
  const provider = ConfigProvider.fromEnv({ preserveEmptyStrings: true });
  await Effect.runPromise(Effect.provideService(serveApi, ConfigProvider.ConfigProvider, provider));
  process.exit(0);
}

declare const Bun: { serve(o: { port: number; hostname: string; fetch: (r: Request) => Response | Promise<Response>; maxRequestBodySize: number; idleTimeout?: number }): { port: number; stop(closeActiveConnections?: boolean): void | Promise<void> } };
