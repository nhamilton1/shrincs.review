// Lambda entrypoint for `webhook-ingest` (function URL; 03 §2.3 D "Webhook flow", ADR 5024).
// 1 MiB cap before any work → X-Hub-Signature-256 (constant time) → bot label-loop drop → S3 conditional put on
// `audit/<delivery>` (write-once raw payload) → body-hash dedup with per-route completion under `dedup/` (ADR 5026) → fan-out:
//   jobs → SQS JOB_QUEUE_URL; api → POST /internal/events (HMAC, delivery = X-GitHub-Delivery);
//   hygiene / merge-queue / site-deployer → async Lambda invoke; orchestrator → SQS ORCHESTRATOR_QUEUE_URL;
//   train → SQS TRAIN_QUEUE_URL (merge-train host, ADR 5098).
// A queue set to `disabled` is a logged no-op route (`webhook.route-disabled`), not a failure.
// When a route fails, 502 is returned and the lock released; a redelivery (byte-identical body) re-runs only the routes
// without a completion marker. A Lambda timeout leaves a lock that expires after DEDUP_LOCK_TTL_SECONDS.
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { SqsQueue } from "../lib/aws/sqs.ts";
import { DEFAULT_REPO, intEnv, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import type { FetchLike, FunctionInvoker, ObjectStore, Queue, SecretStore } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { ingest, MAX_BODY_BYTES, toApiEvent, type FanoutFailure, type NormalizedEvent, type Route } from "./core.ts";
import { S3Dedup } from "./dedup.ts";
import type { FunctionUrlEvent } from "./handler.ts";

export const REQUIRED_ENV = [
  "WEBHOOK_SECRET_ARN", "AUDIT_BUCKET", "JOB_QUEUE_URL", "ORCHESTRATOR_QUEUE_URL", "TRAIN_QUEUE_URL", "HYGIENE_FUNCTION_NAME", "MERGE_QUEUE_FUNCTION_NAME",
  "SITE_DEPLOYER_FUNCTION_NAME", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "CONTENT_REPO", "PLATFORM_REPO", "AWS_REGION",
] as const;
export const OPTIONAL_ENV = ["SITE_WORKFLOW_PATH", "BOT_SENDER_IDS", "BOT_SENDER_LOGINS", "MAX_BODY_BYTES", "DEDUP_LOCK_TTL_SECONDS"] as const;
export const DEFAULT_SITE_WORKFLOW = ".github/workflows/site.yml";

export type WebhookConfig = Record<(typeof REQUIRED_ENV)[number], string> & Partial<Record<(typeof OPTIONAL_ENV)[number], string>>;

/**
 * JOB_QUEUE_URL / ORCHESTRATOR_QUEUE_URL / TRAIN_QUEUE_URL value for "no consumer" (`modules/github-app-broker` sets it
 * when the fleet, the orchestrator or the merge train is off). All three stay required: an empty or unset value is a configuration error at cold
 * start (readEnv), never a silent no-op.
 */
export const DISABLED_QUEUE = "disabled";
export const isDisabledQueue = (url: string): boolean => url.trim().toLowerCase() === DISABLED_QUEUE;

/** BOT_SENDER_IDS: comma-separated numeric bot-user IDs; undefined when unset (login fallback). */
export function parseBotSenderIds(v: string | undefined): Set<number> | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const ids = v.split(",").map((x) => x.trim()).filter(Boolean);
  if (!ids.every((x) => /^\d{1,15}$/.test(x))) throw new Error("BOT_SENDER_IDS must be comma-separated numeric IDs");
  return new Set(ids.map(Number));
}

export interface WebhookPorts {
  secrets: SecretStore;
  store: ObjectStore;
  queue: Queue;
  invoker: FunctionInvoker;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  logger?: Logger;
}

export function configFromEnv(env: Record<string, string | undefined> = process.env): WebhookConfig {
  return readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO, PLATFORM_REPO: env.PLATFORM_REPO ?? DEFAULT_REPO });
}

export interface FunctionUrlResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const reply = (statusCode: number, outcome: string): FunctionUrlResult => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify({ outcome }) });

export function makeWebhookHandler(cfg: WebhookConfig, ports: WebhookPorts) {
  const log = ports.logger ?? makeLogger({ fn: "webhook-ingest" });
  const api = new TaskApiClient({ base: cfg.TASK_API_BASE, secret: () => ports.secrets.getString(cfg.INTERNAL_HMAC_SECRET_ARN), fetch: ports.fetch, sleep: ports.sleep, now: ports.now });
  const repos = new Set([cfg.CONTENT_REPO, cfg.PLATFORM_REPO]);
  const botSenderIds = parseBotSenderIds(cfg.BOT_SENDER_IDS);
  const botSenderLogins = cfg.BOT_SENDER_LOGINS?.trim()
    ? new Set(cfg.BOT_SENDER_LOGINS.split(",").map((s) => s.trim()).filter(Boolean))
    : undefined;
  const maxBodyBytes = intEnv(cfg.MAX_BODY_BYTES, MAX_BODY_BYTES, 1024, 10 * 1024 * 1024);
  const lockTtlMs = intEnv(cfg.DEDUP_LOCK_TTL_SECONDS, 120, 31, 3600) * 1000;
  const nowMs = () => (ports.now ? ports.now().getTime() : Date.now());

  async function send(route: Route, ev: NormalizedEvent): Promise<void> {
    const msg = JSON.stringify(ev);
    switch (route) {
      // A queue whose consumer is not deployed (or, for jobs, the runner fleet in quarantine mode, ADR 5094) is
      // "disabled": the route is a logged no-op and counts as completed, instead of a failing SendMessage that 502s,
      // skips the later routes and makes GitHub and the reconciler redeliver forever.
      case "jobs":
      case "orchestrator":
      case "train": {
        const url = route === "jobs" ? cfg.JOB_QUEUE_URL : route === "orchestrator" ? cfg.ORCHESTRATOR_QUEUE_URL : cfg.TRAIN_QUEUE_URL;
        if (isDisabledQueue(url)) return void log.info("webhook.route-disabled", { route });
        await ports.queue.send(url, msg);
        return;
      }
      case "api": {
        const body = toApiEvent(ev);
        if (body) await api.postEvent({ ...body, repo: ev.repo }, ev.delivery);
        return;
      }
      case "hygiene":
        // Hygiene only processes pull_request, pull_request_review, merge_group, workflow_run, and opened/edited
        // issues (manual Protocol 9.5 c labelling); avoid invoking it on noisy check_run/check_suite/comment/discussion
        // events (which it drops immediately on entry).
        if (!/^(pull_request|pull_request_review|merge_group|workflow_run)\./.test(ev.kind) &&
            !(ev.issue && /^issues\.(?:opened|edited)$/.test(ev.kind))) return;
        await ports.invoker.invokeAsync(cfg.HYGIENE_FUNCTION_NAME, ev);
        return;
      case "merge-queue":
        await ports.invoker.invokeAsync(cfg.MERGE_QUEUE_FUNCTION_NAME, ev);
        return;
      case "site-deployer":
        await ports.invoker.invokeAsync(cfg.SITE_DEPLOYER_FUNCTION_NAME, ev);
        return;
    }
  }

  return async (event: FunctionUrlEvent): Promise<FunctionUrlResult> => {
    const raw = event.body ?? "";
    // Cheap size check before decoding, reading secrets or writing anything.
    if ((event.isBase64Encoded ? Math.floor((raw.length * 3) / 4) - 2 : Buffer.byteLength(raw, "utf8")) > maxBodyBytes) return reply(413, "too-large");
    const body = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;

    const webhookSecret = await ports.secrets.getString(cfg.WEBHOOK_SECRET_ARN);
    const dedup = new S3Dedup(ports.store, cfg.AUDIT_BUCKET, lockTtlMs, nowMs);
    let failure: FanoutFailure | undefined;
    try {
      const r = await ingest({ headers, body }, {
        webhookSecret,
        sideRoutes: { siteWorkflowPath: cfg.SITE_WORKFLOW_PATH ?? DEFAULT_SITE_WORKFLOW, platformRepo: cfg.PLATFORM_REPO, train: !isDisabledQueue(cfg.TRAIN_QUEUE_URL) },
        dedup,
        logger: log,
        onFanoutFailure: (detail) => { failure = detail; },
        botSenderIds,
        botSenderLogins,
        maxBodyBytes,
        putIfAbsent: (key, b) => ports.store.putIfAbsent(cfg.AUDIT_BUCKET, key, b, { contentType: "application/json" }),
        send: async (route, ev) => {
          if (ev.repo !== null && !repos.has(ev.repo)) {
            log.warn("webhook.foreign-repo", { route });
            return;
          }
          await send(route, ev);
        },
      });
      // The signature covers neither header. Only log internal classifications, including the bad-signature alarm marker.
      log.info("webhook", { outcome: r.outcome, routes: r.routes });
      return reply(r.status, r.outcome);
    } catch {
      log.error("webhook.fanout-failed", failure ?? { operation: "ingest" });
      return reply(502, "fanout-failed");
    }
  };
}

let cached: ((e: FunctionUrlEvent) => Promise<FunctionUrlResult>) | undefined;

export async function handler(event: FunctionUrlEvent): Promise<FunctionUrlResult> {
  cached ??= makeWebhookHandler(configFromEnv(), { secrets: new CachedSecretStore(), store: new S3ObjectStore(), queue: new SqsQueue(), invoker: new LambdaInvoker() });
  return cached(event);
}
