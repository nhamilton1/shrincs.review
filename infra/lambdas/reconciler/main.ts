// Lambda entrypoint for `reconciler` (Node 22, ESM; reserved concurrency 1, every 15 minutes).
// Every GitHub call goes through `broker-reconciler` (BROKER_MODE=reconciler), which returns results only: the hook
// delivery listing and redeliveries (App JWT) and the lease-unverified PR listing (an internal read-only
// installation token that never leaves the broker). ADR 5035, 5061.
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { DEFAULT_REPO, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import type { FetchLike, FunctionInvoker, ObjectStore, SecretStore } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { ReconcilerRunError, reconcileOnce } from "./handler.ts";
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
    lookbackHours: int("LOOKBACK_HOURS", 24), maxRedeliveriesPerRun: int("MAX_REDELIVERIES_PER_RUN", 50), maxPages: int("MAX_PAGES", 160),
    maxResyncPerRun: int("MAX_RESYNC_PER_RUN", 25), pageSize: int("PAGE_SIZE", 100), checkpointKey: env.CHECKPOINT_KEY ?? "reconciler/checkpoint.json",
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

export function makeReconcilerHandler(env: Record<string, string | undefined>, ports: ReconcilerPorts) {
  const e = readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const config = configFromEnv({ ...env, CONTENT_REPO: e.CONTENT_REPO });
  const log = ports.logger ?? makeLogger({ fn: "reconciler" });
  const now = ports.now ?? (() => new Date());
  const api = new TaskApiClient({ base: e.TASK_API_BASE, secret: () => ports.secrets.getString(e.INTERNAL_HMAC_SECRET_ARN), fetch: ports.fetch, sleep: ports.sleep, now, retries: 0 });

  return async (remainingMs?: () => number) => {
    const t = now();
    const since = new Date(t.getTime() - config.lookbackHours * 3_600_000).toISOString();
    const deps: ReconcilerDeps = {
      remainingMs,
      config,
      broker: {
        // The broker pages internally (≤ 5 pages per call, stops at `since`) and returns `next_cursor` when
        // truncated so reconciler can walk past 500 deliveries up to `config.maxPages`.
        listHookDeliveries: async (q) => {
          const batch = Math.min(5, q.remainingPages);
          const r = await ports.invoker.invoke<BrokerDeliveries>(e.BROKER_FUNCTION_NAME, {
            action: "list-deliveries",
            since,
            max_pages: batch,
            ...(q.cursor ? { cursor: q.cursor } : {}),
          });
          return { ...r, pages: batch };
        },
        // `id` is a decimal string end to end (an int64 above 2^53 would lose digits as a JSON number).
        redeliverHookDelivery: async (id) => {
          const r = await ports.invoker.invoke<{ results?: { id: string; ok: boolean; status?: number }[] }>(e.BROKER_FUNCTION_NAME, { action: "redeliver", ids: [id] });
          const first = r?.results?.[0];
          if (!first) throw new Error(`reconciler: broker returned no result for ${id}`);
          if (!first.ok) throw new RedeliveryRefusedError(id, first.status);
        },
        // The label is fixed inside the broker; `q.labels` is UNVERIFIED_LABEL.
        listIssues: async (q) => {
          const r = await ports.invoker.invoke<{ issues?: { number: number; pull_request: boolean }[] }>(e.BROKER_FUNCTION_NAME, { action: "list-lease-unverified", per_page: q.per_page, page: q.page });
          return (r?.issues ?? []).map((i) => ({ number: i.number, ...(i.pull_request ? { pull_request: {} } : {}) }));
        },
      },
      checkpoint: {
        getObject: async () => (await ports.store.get(e.CHECKPOINT_BUCKET, config.checkpointKey))?.toString("utf8"),
        putObject: (b) => ports.store.put(e.CHECKPOINT_BUCKET, config.checkpointKey, b, { contentType: "application/json" }),
      },
      // Check `/healthz` (`ok: true`) before resyncing `hygiene:lease-unverified` PRs.
      taskApiReachable: () => api.healthz(),
      invokeHygiene: (ev) => ports.invoker.invokeAsync(e.HYGIENE_FUNCTION_NAME, ev),
      now,
      log: (m, d) => log.info(m, d),
      warn: (m, d) => log.warn(m, d),
      error: (m, d) => log.error(m, d),
    };
    const r = await reconcileOnce(deps);
    log.info("reconciler.done", { ...r });
    // Handled, summarised failure: the Errors alarm fires, and the run above already did all it could.
    if (r.errors.length) throw new ReconcilerRunError(r);
    return r;
  };
}

let cached: ReturnType<typeof makeReconcilerHandler> | undefined;

export async function handler(_event: unknown, context?: { getRemainingTimeInMillis(): number }) {
  cached ??= makeReconcilerHandler(process.env, { secrets: new CachedSecretStore(), invoker: new LambdaInvoker(), store: new S3ObjectStore() });
  return cached(context ? () => context.getRemainingTimeInMillis() : undefined);
}
