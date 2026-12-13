// Lambda entrypoint for `hygiene` (async invoke from webhook-ingest with a NormalizedEvent; 03 §2.3 D, 01 §5.9).
// GitHub access uses an installation token from `broker-hygiene` (BROKER_FUNCTION_NAME); Task API calls are HMAC-signed.
// Discussions: the current handler creates none, so the DISCUSSION_QUEUE_URL token bucket is not used yet (ADR 5025);
// SQS records reaching this function are logged and acknowledged.
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { DEFAULT_REPO, intEnv, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { BaseBranchMissingError, GitHubClient } from "../lib/github.ts";
import type { FetchLike, FunctionInvoker, SecretStore, TokenSource } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { HeadTrees, PeopleCache, TrustedConfigLoader, makeGithubPort, makeTaskApiPort, validateMergeTree } from "./adapters.ts";
import { handleHygiene, PR_REEVALUATE, REVIEW_REEVALUATE, type HygieneDeps, type HygieneResult } from "./handler.ts";
import type { QueueCheckpoint } from "./queue-attempt.ts";
import { reconcileQueueEligibility, requireNativeQueueCi, reconcileQueueGate } from "./queue-gate.ts";
import { isQueueTip } from "./queue-identity.ts";

export const REQUIRED_ENV = ["CONTENT_REPO", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "BROKER_FUNCTION_NAME", "AWS_REGION"] as const;
export const OPTIONAL_ENV = ["DEFAULT_BRANCH", "GITHUB_API_BASE", "GITHUB_CALL_BUDGET", "DISCUSSION_QUEUE_URL", "VERIFY_MERGE_GROUP_CI", "QUEUE_CI_BUCKET", "ORCHESTRATOR_BOT_USER_ID"] as const;

export type HygieneConfig = Record<(typeof REQUIRED_ENV)[number], string> & Partial<Record<(typeof OPTIONAL_ENV)[number], string>>;

export function configFromEnv(env: Record<string, string | undefined> = process.env): HygieneConfig {
  return readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
}

export interface HygienePorts {
  secrets: SecretStore;
  invoker: FunctionInvoker;
  /** Override the broker token source (tests). */
  tokens?: TokenSource;
  queueStore?: QueueCheckpoint["store"];
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  scratchDir?: string;
  logger?: Logger;
}

interface SqsEvent {
  Records: { messageId: string; body: string; eventSource?: string }[];
}

const isSqs = (e: unknown): e is SqsEvent => !!e && typeof e === "object" && Array.isArray((e as SqsEvent).Records);

export function makeHygieneHandler(cfg: HygieneConfig, ports: HygienePorts) {
  const verifyCi = cfg.VERIFY_MERGE_GROUP_CI === "true";
  if (cfg.VERIFY_MERGE_GROUP_CI !== undefined && !verifyCi && cfg.VERIFY_MERGE_GROUP_CI !== "false") {
    throw new Error("hygiene: invalid VERIFY_MERGE_GROUP_CI");
  }
  if (verifyCi && !cfg.QUEUE_CI_BUCKET) throw new Error("hygiene: missing QUEUE_CI_BUCKET");
  const checkpoint = verifyCi ? { bucket: cfg.QUEUE_CI_BUCKET!, store: ports.queueStore ?? new S3ObjectStore() } : undefined;
  const log = ports.logger ?? makeLogger({ fn: "hygiene" });
  const tokens = ports.tokens ?? new BrokerTokenSource(ports.invoker, cfg.BROKER_FUNCTION_NAME);
  const api = new TaskApiClient({ base: cfg.TASK_API_BASE, secret: () => ports.secrets.getString(cfg.INTERNAL_HMAC_SECRET_ARN), fetch: ports.fetch, sleep: ports.sleep });
  const trustedLoader = new TrustedConfigLoader(cfg.DEFAULT_BRANCH ?? "main", 5 * 60_000, Date.now, ports.scratchDir);
  const people = new PeopleCache();
  // 01 REQ-762: hygiene owns 55% of 5,000/h; one invocation may use at most this many calls.
  const budget = intEnv(cfg.GITHUB_CALL_BUDGET, 120, 10, 2000);

  return async (event: NormalizedEvent | SqsEvent): Promise<HygieneResult | { batchItemFailures: { itemIdentifier: string }[] }> => {
    if (isSqs(event)) {
      log.warn("hygiene.sqs-ignored", { records: event.Records.length });
      return { batchItemFailures: [] };
    }
    if (!event || typeof event.kind !== "string" || typeof event.delivery !== "string") throw new Error("hygiene: not a normalized event");
    if (event.repo !== null && event.repo !== cfg.CONTENT_REPO) {
      log.info("hygiene.other-repo", { delivery: event.delivery });
      return { evaluated: [], closed: [], intake: [] };
    }
    // Check-run and check-suite events change nothing the gate decides (handleHygiene ignores them), but loading the
    // trusted policy for them cost one to two GitHub calls each: thousands an hour once CI ran on every PR, enough to
    // exhaust the App's hourly limit (2026-12-13). Drop them before any GitHub call.
    if (/^check_(?:run|suite)\./.test(event.kind)) {
      return { evaluated: [], closed: [], intake: [], skipped: "check-event" };
    }
    // Queue notifications and unrelated webhooks must not trigger a cold policy reload.
    // Workflow and group events have their own checkpoint handling below.
    if (!event.merge_group && !event.workflow_run && !REVIEW_REEVALUATE.test(event.kind)
      && event.kind !== "pull_request.closed" && !PR_REEVALUATE.test(event.kind)) {
      return { evaluated: [], closed: [], intake: [] };
    }
    const gh = new GitHubClient({ tokens, repo: cfg.CONTENT_REPO, baseUrl: cfg.GITHUB_API_BASE, fetch: ports.fetch, sleep: ports.sleep, budget });
    const trees = new HeadTrees(gh, ports.scratchDir);
    try {
      if (event.merge_group && event.kind !== "merge_group.checks_requested") return { evaluated: [], closed: [], intake: [] };
      if (event.workflow_run && !checkpoint) return { evaluated: [], closed: [], intake: [] };
      if (event.merge_group && !verifyCi) await requireNativeQueueCi(gh);
      // Queue notifications must fence older attempts even when policy is unavailable.
      const loadDeps = async (): Promise<HygieneDeps> => {
        const trusted = await trustedLoader.load(gh);
        return {
          policy: trusted.policy,
          orchestratorBotUserId: cfg.ORCHESTRATOR_BOT_USER_ID,
          isQueueTip: (sha: string) => isQueueTip(gh, sha),
          reconcileQueueEligibility: checkpoint ? (pr, revoke) => reconcileQueueEligibility(gh, pr, checkpoint, revoke) : undefined,
          github: makeGithubPort(gh, trees, trusted, event),
          api: makeTaskApiPort(api, gh, people, trusted, event),
          validateTree: (pr, paths, groupSha) => validateMergeTree(gh, trees, trusted, pr, paths, { groupSha, sleep: ports.sleep }),
          repoUrl: `https://github.com/${cfg.CONTENT_REPO}`,
        };
      };
      const res = checkpoint && (event.merge_group || event.workflow_run)
        ? await reconcileQueueGate(gh, event, loadDeps, checkpoint)
        : await handleHygiene(event, await loadDeps());
      log.info("hygiene.done", { delivery: event.delivery, kind: event.kind, ...res, github_calls: gh.used });
      return res;
    } catch (e) {
      if (e instanceof BaseBranchMissingError) {
        // No trusted policy/roster to evaluate against until main exists. Expected before the first push; finishing
        // cleanly avoids a FunctionError and two async retries per event. Nothing is labelled or closed.
        log.warn("hygiene.base-missing", { delivery: event.delivery, kind: event.kind, pr: event.pr?.number ?? null, branch: e.branch, status: e.status, github_calls: gh.used });
        return { evaluated: [], closed: [], intake: [], skipped: "base-missing" };
      }
      log.error("hygiene.failed",{ delivery: event.delivery, kind: event.kind, error: e, github_calls: gh.used });
      throw e; // async invoke: Lambda retries, then the reconciler's sweep catches up (REQ-741)
    } finally {
      trees.cleanup();
    }
  };
}

let cached: ReturnType<typeof makeHygieneHandler> | undefined;

export async function handler(event: NormalizedEvent | SqsEvent) {
  cached ??= makeHygieneHandler(configFromEnv(), { secrets: new CachedSecretStore(), invoker: new LambdaInvoker() });
  return cached(event);
}
