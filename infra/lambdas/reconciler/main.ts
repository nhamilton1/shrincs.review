// Lambda entrypoint for `reconciler` (Node 22, ESM; reserved concurrency 1, every 15 minutes).
// Every GitHub call goes through `broker-reconciler` (BROKER_MODE=reconciler), which returns results only: the hook
// delivery listing and redeliveries (App JWT) and the lease-unverified PR listing (an internal read-only
// installation token that never leaves the broker). ADR 5035, 5061.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore, type S3ObjectStoreEffect } from "../lib/aws/s3.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { DEFAULT_REPO, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { runHttpClient } from "../lib/http-attempt.ts";
import type { FetchLike, FunctionInvoker, ObjectStore, SecretStore } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { AUTHOR_UNVERIFIED_LABEL, ReconcilerRunError, UNVERIFIED_LABEL, reconcileOnce, type ReconcilerResult } from "./handler.ts";
import { RedeliveryRefusedError, type HookDelivery, type ReconcilerDeps } from "./ports.ts";

export const REQUIRED_ENV = [
  "AWS_REGION",
  "CONTENT_REPO",
  "TASK_API_BASE",
  "INTERNAL_HMAC_SECRET_ARN",
  "BROKER_FUNCTION_NAME", // broker-reconciler (BROKER_MODE=reconciler)
  "HYGIENE_FUNCTION_NAME",
  "CHECKPOINT_BUCKET",
] as const;
export const OPTIONAL_ENV = ["CHECKPOINT_KEY"] as const;

export function configFromEnv(env: Record<string, string | undefined>): ReconcilerDeps["config"] & { checkpointKey: string } {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`reconciler: missing env ${missing.join(", ")}`);
  const int = (k: string, d: number) => {
    const n = Number(env[k] ?? d);
    if (!Number.isInteger(n) || n < 1) throw new Error(`reconciler: ${k} must be a positive integer`);
    return n;
  };
  return {
    lookbackHours: int("LOOKBACK_HOURS", 24), maxRedeliveriesPerRun: int("MAX_REDELIVERIES_PER_RUN", 200), maxPages: int("MAX_PAGES", 160),
    maxResyncPerRun: int("MAX_RESYNC_PER_RUN", 150), pageSize: int("PAGE_SIZE", 100), checkpointKey: env.CHECKPOINT_KEY ?? "reconciler/checkpoint.json",
  };
}

export interface ReconcilerPorts {
  secrets: SecretStore;
  invoker: FunctionInvoker;
  store: ObjectStore;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  logger?: Logger;
}

interface BrokerDeliveries {
  deliveries: HookDelivery[];
  truncated: boolean;
  next_cursor?: string;
}

/** Effect workflow for `makeReconcilerHandler`, using Effect `Clock` and native `*Effect` client calls. */
export function makeReconcilerHandlerEffect(env: Record<string, string | undefined>, ports: ReconcilerPorts) {
  const e = readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const config = configFromEnv({ ...env, CONTENT_REPO: e.CONTENT_REPO });
  const log = ports.logger ?? makeLogger({ fn: "reconciler" });
  const storeEffect = ports.store as ObjectStore & Partial<S3ObjectStoreEffect>;

  // `id` is a decimal string end to end (an int64 above 2^53 would lose digits as a JSON number).
  const redeliverHookDeliveryEffect = Effect.fn("reconciler.broker.redeliverHookDelivery")(function* (id: string) {
    const r = yield* Effect.tryPromise({
      try: () => ports.invoker.invoke<{ results?: { id: string; ok: boolean; status?: number }[] }>(
        e.BROKER_FUNCTION_NAME,
        { action: "redeliver", ids: [id] },
      ),
      catch: (error) => error,
    });
    const first = r?.results?.[0];
    if (!first) return yield* Effect.fail(new Error(`reconciler: broker returned no result for ${id}`));
    if (!first.ok) return yield* Effect.fail(new RedeliveryRefusedError(id, first.status));
  });

  // The labels are fixed inside the broker; each resync label maps to its own fixed read-only listing action.
  const listIssuesEffect = Effect.fn("reconciler.broker.listIssues")(function* (q: { labels: string; per_page: number; page: number }) {
    const action = q.labels === UNVERIFIED_LABEL ? "list-lease-unverified"
      : q.labels === AUTHOR_UNVERIFIED_LABEL ? "list-author-unverified"
      : undefined;
    if (!action) return yield* Effect.fail(new Error(`reconciler: unsupported resync label ${q.labels}`));
    const r = yield* Effect.tryPromise({
      try: () => ports.invoker.invoke<{ issues?: { number: number; pull_request: boolean }[] }>(
        e.BROKER_FUNCTION_NAME,
        { action, per_page: q.per_page, page: q.page },
      ),
      catch: (error) => error,
    });
    return (r?.issues ?? []).map((i) => ({ number: i.number, ...(i.pull_request ? { pull_request: {} } : {}) }));
  });

  const getCheckpointEffect = Effect.fn("reconciler.checkpoint.getObject")(function* () {
    const raw = typeof storeEffect.getEffect === "function"
      ? yield* storeEffect.getEffect(e.CHECKPOINT_BUCKET, config.checkpointKey).pipe(Effect.mapError((error) => error.cause))
      : yield* Effect.tryPromise({
        try: () => ports.store.get(e.CHECKPOINT_BUCKET, config.checkpointKey),
        catch: (error) => error,
      });
    return raw?.toString("utf8");
  });

  const putCheckpointEffect = Effect.fn("reconciler.checkpoint.putObject")(function* (body: string) {
    if (typeof storeEffect.putEffect === "function") {
      yield* storeEffect.putEffect(e.CHECKPOINT_BUCKET, config.checkpointKey, body, { contentType: "application/json" }).pipe(
        Effect.mapError((error) => error.cause),
      );
      return;
    }
    yield* Effect.tryPromise({
      try: () => ports.store.put(e.CHECKPOINT_BUCKET, config.checkpointKey, body, { contentType: "application/json" }),
      catch: (error) => error,
    });
  });

  const invokeHygieneEffect = Effect.fn("reconciler.lambda.invokeHygiene")(function* (ev: NormalizedEvent) {
    yield* Effect.tryPromise({
      try: () => ports.invoker.invokeAsync(e.HYGIENE_FUNCTION_NAME, ev),
      catch: (error) => error,
    });
  });

  return Effect.fn("reconciler.invoke")(function* (
    remainingMs?: () => number,
  ): Effect.fn.Return<ReconcilerResult, unknown> {
    return yield* Clock.clockWith((clock) => Effect.gen(function* () {
      const invocationNow = ports.now ?? (() => new Date(clock.currentTimeMillisUnsafe()));
      const api = new TaskApiClient({
        base: e.TASK_API_BASE,
        secret: () => ports.secrets.getString(e.INTERNAL_HMAC_SECRET_ARN),
        fetch: ports.fetch,
        sleep: ports.sleep,
        now: invocationNow,
        retries: 0,
      });
      const t = invocationNow();
      const since = new Date(t.getTime() - config.lookbackHours * 3_600_000).toISOString();

      // The broker pages internally (≤ 5 pages per call, stops at `since`) and returns `next_cursor` when
      // truncated so reconciler can walk past 500 deliveries up to `config.maxPages`.
      const listHookDeliveriesEffect = Effect.fn("reconciler.broker.listHookDeliveries")(function* (q: { remainingPages: number; cursor?: string }) {
        const batch = Math.min(5, q.remainingPages);
        const r = yield* Effect.tryPromise({
          try: () => ports.invoker.invoke<BrokerDeliveries>(e.BROKER_FUNCTION_NAME, {
            action: "list-deliveries",
            since,
            max_pages: batch,
            ...(q.cursor ? { cursor: q.cursor } : {}),
          }),
          catch: (error) => error,
        });
        return { ...r, pages: batch };
      });

      const taskApiReachableEffect = Effect.fn("reconciler.taskApi.healthz")(function* () {
        return yield* api.healthzEffect();
      });

      const deps: ReconcilerDeps = {
        remainingMs,
        config,
        broker: {
          listHookDeliveries: (q) => Effect.runPromise(listHookDeliveriesEffect(q)),
          redeliverHookDelivery: (id) => Effect.runPromise(redeliverHookDeliveryEffect(id)),
          listIssues: (q) => Effect.runPromise(listIssuesEffect(q)),
        },
        checkpoint: {
          getObject: () => Effect.runPromise(getCheckpointEffect()),
          putObject: (b) => Effect.runPromise(putCheckpointEffect(b)),
        },
        // Check `/healthz` (`ok: true`) before resyncing `hygiene:lease-unverified` PRs.
        taskApiReachable: () => runHttpClient(taskApiReachableEffect()),
        invokeHygiene: (ev) => Effect.runPromise(invokeHygieneEffect(ev)),
        now: invocationNow,
        sleep: ports.sleep,
        log: (m, d) => log.info(m, d),
        warn: (m, d) => log.warn(m, d),
        error: (m, d) => log.error(m, d),
      };

      const r = yield* Effect.tryPromise({
        try: () => reconcileOnce(deps),
        catch: (error) => error,
      });
      log.info("reconciler.done", { ...r });
      // Handled, summarised failure: the Errors alarm fires, and the run above already did all it could.
      if (r.errors.length) return yield* Effect.fail(new ReconcilerRunError(r));
      return r;
    }));
  });
}

export function makeReconcilerHandler(env: Record<string, string | undefined>, ports: ReconcilerPorts) {
  const handleEffect = makeReconcilerHandlerEffect(env, ports);
  return (remainingMs?: () => number) => runHttpClient(handleEffect(remainingMs));
}

let cached: ReturnType<typeof makeReconcilerHandler> | undefined;

export async function handler(_event: unknown, context?: { getRemainingTimeInMillis(): number }) {
  cached ??= makeReconcilerHandler(process.env, { secrets: new CachedSecretStore(), invoker: new LambdaInvoker(), store: new S3ObjectStore() });
  return cached(context ? () => context.getRemainingTimeInMillis() : undefined);
}
