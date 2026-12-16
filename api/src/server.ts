// Production entry point: `bun api/src/server.ts`. Configuration via environment (see api/README.md).
import { mkdirSync } from "node:fs";
import { LeanRecordCache } from "@shrincs/checker";
import { Clock, ConfigProvider, Console, Deferred, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { ApiLoad } from "./api-load.ts";
import { loadApiConfig } from "./api-config.ts";
import { dispatchReviews, resettle } from "./autoreview.ts";
import { type Db } from "./db.ts";
import { BrokerIssueFiler, brokerReadToken } from "./issuefiler.ts";
import { applyWorkerOutageGrace } from "./leases.ts";
import { GitHubPullReader, PR_RECONCILE, reconcilePrsEffect, type CheckedAt } from "./pr-reconcile.ts";
import { ServerRuntime } from "./server-runtime.ts";
import { exportData } from "./snapshot.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { systemClock } from "./util.ts";

const healthzProbe = Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT 1`);

/** Probes SQLite readiness for `/healthz` outside the app's rate limits (ADR 5013). */
export function healthz(db: Db): Response {
  let ok = true;
  try {
    runSqlRead(db, healthzProbe);
  } catch {
    ok = false;
  }
  return new Response(`${JSON.stringify({ ok })}\n`, { status: ok ? 200 : 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/** A probe over its per-address rate: answered without touching SQLite. */
const HEALTHZ_LIMITED = () => new Response('{"error":"rate-limited"}\n', { status: 429, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "5", "X-Content-Type-Options": "nosniff" } });

/** Run the API until shutdown, releasing acquired resources even when startup fails. */
export const serveApi = Effect.gen(function* () {
  const runtime = yield* ServerRuntime.Service;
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
    Effect.sync(() => runtime.openDb(settings.dbPath)),
    (db) => retained ? Effect.void : Effect.try(() => db.close()).pipe(
      Effect.catch(() => Effect.sync(() => logShutdownMessage("ALERT api-shutdown-failed: database close failed"))),
    ),
  );
  // One Lambda invoker serves broker-reporter (reads + issue filing).
  const broker = settings.broker.functionName
    ? { name: settings.broker.functionName, invoker: yield* Effect.tryPromise(() => runtime.lambdaInvoker()) }
    : null;
  const readCredential = (settings.githubReadToken && Redacted.value(settings.githubReadToken)) ||
    (broker ? brokerReadToken(broker.invoker, broker.name) : null);
  const github = runtime.createGitHubClient(
    Redacted.value(settings.githubClientId), Redacted.value(settings.githubClientSecret),
    `${config.siteOrigin}/auth/github/callback`, readCredential,
  );
  // Startup import settles findings. It must see the same review gate as later content syncs.
  // Wire worker hook and content-sync handles up front so `ctx` is never mutated after `createApp`.
  let reviewHooks: { onResult: () => void; scheduleResettle: (id: string) => void } | undefined;
  let contentSync: ReturnType<typeof runtime.createContentSync> | undefined;
  const autoReview = settings.autoReview
    ? {
      ...settings.autoReview,
      invoke: yield* Effect.tryPromise(() => runtime.asyncLambdaInvoker()),
      onResult: () => { reviewHooks?.onResult(); },
      scheduleResettle: (id: string) => { reviewHooks?.scheduleResettle(id); },
    }
    : undefined;
  const pullReader = readCredential ? new GitHubPullReader(config.contentRepo, readCredential) : undefined;
  // Startup and every content sync share parsed records; bodies live in a file on the state disk, not in the heap.
  const recordCache = sync
    ? yield* Effect.try(() => {
      mkdirSync(sync.stateDir, { recursive: true });
      return new LeanRecordCache(sync.stateDir);
    }).pipe(Effect.catch(() => Effect.sync(() => {
      logShutdownMessage('ALERT content-sync-failed {"msg":"content-sync.record_cache_unavailable"}');
      return undefined;
    })))
    : undefined;
  // API_LOAD_LOG=0 turns the once-a-minute `api.load` line and its per-request timing off.
  const load = process.env.API_LOAD_LOG === "0" ? undefined : new ApiLoad();
  const { app, sweep, ctx, healthzAllowed } = yield* Effect.acquireRelease(
    Effect.sync(() => runtime.createApp({
      db, clock: systemClock, github, autoReview, pullReader, repoRoot, config, recordCache, load,
      // READ_WORKERS=0 runs snapshot builds and MCP searches on the main thread again.
      ...(sync && recordCache && process.env.READ_WORKERS !== "0" ? { readWorkers: { spoolDir: sync.stateDir } } : {}),
      secrets: {
        internalHmacKey: Redacted.value(settings.internalHmacKey),
        addressHashKey: Redacted.value(settings.addressHashKey),
        botRequestKey: Redacted.value(settings.botRequestKey),
      },
      issueFiler: broker && !settings.broker.issueFilerAbsence
        ? new BrokerIssueFiler(broker.invoker, broker.name, config.contentRepo)
        : undefined,
      issueFilerAbsence: settings.broker.issueFilerAbsence,
      bootSha: sync?.boot.sha ?? null,
      contentSync: sync ? { trigger: (sha) => contentSync ? contentSync.trigger(sha) : { scheduled: true, sha: sha ?? null } } : undefined,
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
  contentSync = sync ? runtime.createContentSync(ctx, {
    clock: yield* Clock.Clock,
    stateDir: sync.stateDir,
    fetcher: runtime.createContentFetcher(config.contentRepo, readCredential),
    minGapMs: sync.minGapMs,
    load,
  }, sync.boot) : undefined;
  const pullsChecked: CheckedAt = new Map();
  // The worker's first sweep tick comes one interval after start, but next/claim/heartbeat sweep on demand.
  // Extend the leases for the downtime before listening so no request expires them without the grace (#28884).
  // This stamps worker_sweep_at and assumes listen follows: in a fast crash loop after this point (bind or worker
  // start failure) later attempts see a gap under 3 minutes, so only the first one's 15-minute recovery window
  // applies. Fail-open on purpose: a failure alerts and the server still listens; the first 30 s tick retries it,
  // and requests in between sweep without the grace. A failing grace transaction usually means SQLite is broken.
  yield* Effect.try(() => applyWorkerOutageGrace(ctx)).pipe(
    Effect.catch(() => Effect.sync(() => logShutdownMessage('ALERT api-worker-failed {"stage":"outage-grace","error":"failure"}'))),
  );
  let boundPort = port;
  yield* runtime.startApiWorkers({
    fetch: async (r) => new URL(r.url).pathname === "/healthz" && (r.method === "GET" || r.method === "HEAD")
      ? (healthzAllowed?.(r.headers) === false ? HEALTHZ_LIMITED() : healthz(db))
      : app.fetch(r),
    // Deliberate: SIGTERM cancels pre-write I/O (body reads, GitHub calls) at once instead of at the 8 s drain deadline.
    // Writes run uninterruptibly through their last SQLite write and clients retry with idempotency keys, so an early
    // 503 is safe and keeps deploys well under the shutdown budget (server-runtime / server-lifecycle tests pin this).
    onShutdown: app.abortRequests,
    retainResources,
    // Keep idleTimeout above two sequential GitHub calls (2 × GITHUB_TIMEOUT_MS) so Bun doesn't drop sockets before 503.
    listen: (fetch, hooks) => {
      reviewHooks = hooks;
      const server = runtime.serve({
        port, hostname, maxRequestBodySize: 512 * 1024, idleTimeout: 30,
        fetch,
      });
      boundPort = server.port;
      return server;
    },
    sweep: () => {
      applyWorkerOutageGrace(ctx);
      return sweep();
    },
    dispatch: ctx.autoReview ? (shutdown) => dispatchReviews(ctx, shutdown) : undefined,
    resettle: ctx.autoReview ? (id) => resettle(ctx, id) : undefined,
    contentSync,
    contentIntervalSeconds: sync?.intervalSeconds,
    exportData: exportDir ? () => exportData(ctx, exportDir) : undefined,
    // Needs a GitHub read credential: anonymous reads are too few to spend here.
    reconcilePrs: pullReader ? (shutdown) => reconcilePrsEffect(ctx, pullReader, pullsChecked, shutdown) : undefined,
    reconcileIntervalSeconds: PR_RECONCILE.intervalSeconds,
    load,
  });
  yield* Console.log(`task api listening on ${hostname}:${boundPort}`);
  yield* logShutdown;
}).pipe(Effect.scoped);

if (import.meta.main) {
  // Explicit empty overrides differ from absent keys (notably MINISIGN_PUBKEY).
  const provider = ConfigProvider.fromEnv({ preserveEmptyStrings: true });
  await Effect.runPromise(
    serveApi.pipe(
      Effect.provide(ServerRuntime.layer),
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
    ),
  );
  process.exit(0);
}
