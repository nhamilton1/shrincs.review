// Lambda entrypoint for `hygiene` (async invoke from webhook-ingest with a NormalizedEvent; 03 §2.3 D, 01 §5.9).
// GitHub access uses an installation token from `broker-hygiene` (BROKER_FUNCTION_NAME); Task API calls are HMAC-signed.
// Discussions: the current handler creates none, so the DISCUSSION_QUEUE_URL token bucket is not used yet (ADR 5025);
// SQS records reaching this function are logged and acknowledged.
import { getHeapStatistics } from "node:v8";
import type { Designation } from "../../../checker/src/auto-review.ts";
import type { Tier } from "../../../checker/src/model.ts";
import * as Effect from "effect/Effect";
import * as EffectLogger from "effect/Logger";
import * as References from "effect/References";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { DEFAULT_REPO, intEnv, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { BaseBranchMissingError, BudgetExhaustedError, GitHubClient, GitHubError } from "../lib/github.ts";
import { HttpPortFailure, runHttpClient } from "../lib/http-attempt.ts";
import type { FetchLike, FunctionInvoker, SecretStore, TokenSource } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import {
  DesignationsCache,
  HeadFileCache,
  HeadTrees,
  PeopleCache,
  StepTimes,
  TreeValidation,
  TrustedConfigLoader,
  cleanupLeakedHygieneScratchDirs,
  isGitHubRateLimitError,
  MergeResultPendingError,
  makeGithubPort,
  makeTaskApiPort,
  validateMergeTreeEffect,
  type SnapshotPerson,
} from "./adapters.ts";
import { handleHygieneEffect, PR_REEVALUATE, REVIEW_REEVALUATE, type HygieneDeps, type HygieneResult } from "./handler.ts";
import { isManualIssueAuthor, manualIssueLabelAdditions } from "./issue-labels.ts";
import {
  DEFAULT_TRUSTED_BOTS,
  evaluateSpamGuard,
  parseExtraBlockedDomains,
  REMOVED_MALWARE_ISSUE_BODY,
  REMOVED_MALWARE_ISSUE_TITLE,
  REMOVED_UNTRUSTED_ISSUE_BODY,
  REMOVED_UNTRUSTED_ISSUE_TITLE,
  UNTRUSTED_COMMENT_GUIDANCE,
  type SpamGuardInput,
  type SpamGuardSurface,
} from "./spam-guard.ts";
import type { QueueCheckpoint } from "./queue-attempt.ts";
import {
  reconcileQueueEligibilityEffect,
  reconcileQueueGateEffect,
  requireNativeQueueCiEffect,
} from "./queue-gate.ts";
import { s3SharedArchives, type SharedArchives } from "./shared-archives.ts";
import {
  BASE_SNAPSHOT_ENV,
  BASE_SNAPSHOT_WRITE_KIND,
  BaseSnapshots,
  baseSnapshotSettingsFromEnv,
  isBaseSnapshotWriteRequest,
  parseBaseSnapshotWriteRequest,
  resolveCodeHash,
  s3BaseSnapshotStore,
  type BaseSnapshotWriteRequest,
} from "./base-snapshots.ts";
import { HYGIENE_API_LOOKUP_BUDGET_MS, HYGIENE_API_WRITE_BUDGET_MS, lookupDeadline, writeDeadline } from "./lookup-budget.ts";
import { isQueueTip } from "./queue-identity.ts";
import { isTrainVerdictRequest, trainVerdict, trainVerdictPrs, TRAIN_VERDICT_KIND, type TrainVerdictRequest, type TrainVerdictResult } from "./train-verdict.ts";

export const REQUIRED_ENV = ["CONTENT_REPO", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "BROKER_FUNCTION_NAME", "AWS_REGION"] as const;
export const OPTIONAL_ENV = [
  "DEFAULT_BRANCH",
  "GITHUB_API_BASE",
  "GITHUB_CALL_BUDGET",
  "DISCUSSION_QUEUE_URL",
  "VERIFY_MERGE_GROUP_CI",
  "QUEUE_CI_BUCKET",
  "BASE_ARCHIVE_BUCKET",
  "ORCHESTRATOR_BOT_USER_ID",
  "READ_BROKER_FUNCTION_NAME",
  "TRAIN_VERDICT_ONLY",
  "SPAM_GUARD_EXTRA_DOMAINS",
  "SPAM_GUARD_MAX_WRITES_PER_MIN",
  "SPAM_GUARD_GUIDANCE_REPLIES",
  ...BASE_SNAPSHOT_ENV,
] as const;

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
  /** Override the shared base archives (tests); production reads BASE_ARCHIVE_BUCKET. */
  sharedArchives?: SharedArchives;
  /** Override the prebuilt base snapshots (tests; null: none); production reads HYGIENE_BASE_SNAPSHOT_* and BASE_ARCHIVE_BUCKET. */
  baseSnapshots?: BaseSnapshots | null;
  /** This function's own name, which dedicated snapshot writers are invoked by (tests); production: AWS_LAMBDA_FUNCTION_NAME. */
  functionName?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  scratchDir?: string;
  logger?: Logger;
  /** Override the shared Task API lookup budget (tests only; production uses HYGIENE_API_LOOKUP_BUDGET_MS). */
  lookupBudgetMs?: number;
  /** Override the separate Task API write budget reserved after lookups (tests only). */
  writeBudgetMs?: number;
  /** Override wall-clock ms for rate-limit / guidance windows (tests only). */
  now?: () => number;
}

interface SqsEvent {
  Records: { messageId: string; body: string; eventSource?: string }[];
}

export type HygieneEvent = NormalizedEvent | SqsEvent | TrainVerdictRequest | BaseSnapshotWriteRequest;
export type HygieneHandlerOutput =
  | HygieneResult
  | TrainVerdictResult
  | { batchItemFailures: { itemIdentifier: string }[] }
  | { base_snapshot_write: string };

/**
 * Prebuilt base snapshots from the environment, or undefined when they are off (the default), when there is no
 * bucket, or when the code cannot be identified (a snapshot built by other code must never be restored). Invalid
 * values fall back to off and are named (never their values) in a warning.
 */
export function baseSnapshotsFromConfig(cfg: HygieneConfig, log: Logger, env: Record<string, string | undefined> = process.env): BaseSnapshots | undefined {
  const { settings, problems } = baseSnapshotSettingsFromEnv(cfg);
  if (problems.length > 0) log.warn("hygiene.base-snapshot", { action: "skip", outcome: "invalid-env", reason: problems.join(",") });
  if (settings.mode === "off" && !settings.write) return undefined;
  if (!cfg.BASE_ARCHIVE_BUCKET) {
    log.warn("hygiene.base-snapshot", { mode: settings.mode, action: "skip", outcome: "disabled", reason: "no-bucket" });
    return undefined;
  }
  const codeHash = resolveCodeHash({ HYGIENE_BASE_SNAPSHOT_BUILD_ID: cfg.HYGIENE_BASE_SNAPSHOT_BUILD_ID, LAMBDA_TASK_ROOT: env.LAMBDA_TASK_ROOT });
  if (!codeHash) {
    log.warn("hygiene.base-snapshot", { mode: settings.mode, action: "skip", outcome: "disabled", reason: "no-code-hash" });
    return undefined;
  }
  return new BaseSnapshots(settings, s3BaseSnapshotStore(new S3ObjectStore(), cfg.BASE_ARCHIVE_BUCKET), codeHash, log);
}

const isSqs = (e: unknown): e is SqsEvent => !!e && typeof e === "object" && Array.isArray((e as SqsEvent).Records);
const defaultTrustedLoad = TrustedConfigLoader.prototype.load;
const defaultPeopleCacheGet = PeopleCache.prototype.get;

/** Non-fatal errors acknowledged without Lambda retries; the 15-minute reconciler sweep is the recovery backstop. */
export type TransientHygieneSkip =
  | "merge-pending"
  | "head-changed"
  | "rate-limited"
  | "budget-exhausted"
  | "diff-timeout"
  | "github-5xx";

/** Classifies an error that should be cleanly acknowledged instead of failed (and retried twice by Lambda async invoke). */
export function transientHygieneSkipReason(error: unknown): TransientHygieneSkip | undefined {
  const e = error instanceof HttpPortFailure ? error.cause : error;
  if (e instanceof MergeResultPendingError || (e instanceof Error && e.name === "MergeResultPendingError")) return "merge-pending";
  if (isGitHubRateLimitError(e)) return "rate-limited";
  if (e instanceof BudgetExhaustedError) return "budget-exhausted";
  if (e instanceof Error && e.message === "hygiene: PR head changed during evaluation") return "head-changed";
  if (e instanceof GitHubError) {
    if (e.status === 422 && /diff is taking too long/i.test(e.message)) return "diff-timeout";
    // 500 too: on 2026-12-24/25 GitHub answered 500 on `POST /check-runs` 123 times in 6 h, each logged as
    // hygiene.failed. With async retries at 0 the event is dropped either way; the reconciler sweep recovers it,
    // as for 502-504. Matches the >= 500 rule in adapters.ts, handler.ts and lib/github.ts.
    if (e.status === 500 || e.status === 502 || e.status === 503 || e.status === 504) return "github-5xx";
  }
  return undefined;
}

/**
 * Effect-native hygiene Lambda handler factory. Dispatches directly to `TrustedConfigLoader.loadEffect`,
 * `PeopleCache.getEffect`, `validateMergeTreeEffect`, `requireNativeQueueCiEffect`, and `reconcileQueueGateEffect`
 * with scoped `HeadTrees` cleanup on success, failure, and interruption.
 */
export function makeHygieneHandlerEffect(cfg: HygieneConfig, ports: HygienePorts): (event: HygieneEvent, remainingMs?: number) => Effect.Effect<HygieneHandlerOutput, unknown> {
  const verifyCi = cfg.VERIFY_MERGE_GROUP_CI === "true";
  const trainVerdictOnly = cfg.TRAIN_VERDICT_ONLY === "true";
  if (cfg.VERIFY_MERGE_GROUP_CI !== undefined && !verifyCi && cfg.VERIFY_MERGE_GROUP_CI !== "false") {
    throw new Error("hygiene: invalid VERIFY_MERGE_GROUP_CI");
  }
  if (cfg.TRAIN_VERDICT_ONLY !== undefined && !trainVerdictOnly && cfg.TRAIN_VERDICT_ONLY !== "false") {
    throw new Error("hygiene: invalid TRAIN_VERDICT_ONLY");
  }
  if (verifyCi && !cfg.QUEUE_CI_BUCKET) throw new Error("hygiene: missing QUEUE_CI_BUCKET");
  const checkpoint = verifyCi ? { bucket: cfg.QUEUE_CI_BUCKET!, store: ports.queueStore ?? new S3ObjectStore() } : undefined;
  const sharedArchives = ports.sharedArchives ?? (cfg.BASE_ARCHIVE_BUCKET ? s3SharedArchives(new S3ObjectStore(), cfg.BASE_ARCHIVE_BUCKET) : undefined);
  const log = ports.logger ?? makeLogger({ fn: "hygiene" });
  // Effect log events go to the same JSON lines as `log` (message as `msg`, annotations as fields).
  const effectLogs = EffectLogger.layer([EffectLogger.make(({ logLevel, message, fiber }) => {
    const msg = (Array.isArray(message) ? message : [message]).map(String).join(" ");
    const fields = fiber.getRef(References.CurrentLogAnnotations);
    if (logLevel === "Fatal" || logLevel === "Error") log.error(msg, fields);
    else if (logLevel === "Warn") log.warn(msg, fields);
    else if (logLevel === "Info") log.info(msg, fields);
    else log.debug(msg, fields);
  })]);
  const tokens = ports.tokens ?? new BrokerTokenSource(ports.invoker, cfg.BROKER_FUNCTION_NAME);
  // Reads go through a second broker when one is configured (another App's installation, so another hourly limit).
  // Check runs, comments and every other write stay on `tokens`: Ruleset M accepts `shrincs-gate` only from that App.
  // One broker name, or several separated by commas: one per App the gate may read with.
  const readTokens = (cfg.READ_BROKER_FUNCTION_NAME ?? "").split(",").map((n) => n.trim()).filter(Boolean).map((n) => new BrokerTokenSource(ports.invoker, n));
  // Step times of the invocation in progress (a Lambda instance handles one event at a time). `github_http` and
  // `api_http` run from the request to the response headers; `sleep` is every wait between retries.
  let times: StepTimes | undefined;
  const timedFetch = (step: string): FetchLike => {
    const inner: FetchLike = ports.fetch ?? ((input, init) => fetch(input, init));
    return (input, init) => (times ? times.time(step, () => inner(input, init)) : inner(input, init));
  };
  const innerSleep = ports.sleep ?? ((ms: number) => Effect.runPromise(Effect.sleep(ms)));
  const timedSleep = (ms: number) => (times ? times.time("sleep", () => innerSleep(ms)) : innerSleep(ms));
  const lookupBudgetMs = ports.lookupBudgetMs ?? HYGIENE_API_LOOKUP_BUDGET_MS;
  const writeBudgetMs = ports.writeBudgetMs ?? HYGIENE_API_WRITE_BUDGET_MS;
  // One lookup deadline per evaluation, plus a separate write client whose budget starts at its first write, so the
  // writes after a long base-archive load still get their full budget.
  const createTaskApiClients = () => {
    const startedAt = Date.now();
    const common = {
      base: cfg.TASK_API_BASE,
      secret: () => ports.secrets.getString(cfg.INTERNAL_HMAC_SECRET_ARN),
      fetch: timedFetch("api_http"),
      sleep: timedSleep,
    };
    return {
      lookupApi: new TaskApiClient({ ...common, deadline: lookupDeadline(startedAt, lookupBudgetMs) }),
      writeApi: new TaskApiClient({ ...common, deadline: writeDeadline(writeBudgetMs) }),
    };
  };
  const trustedLoader = new TrustedConfigLoader(cfg.DEFAULT_BRANCH ?? "main", 5 * 60_000, Date.now, ports.scratchDir);
  const people = new PeopleCache();
  const designationsCache = new DesignationsCache();
  // Kept across invocations of this instance: records parsed and checked before are not parsed or checked again.
  const treeValidation = new TreeValidation();
  const baseSnapshots = ports.baseSnapshots === undefined ? baseSnapshotsFromConfig(cfg, log) : (ports.baseSnapshots ?? undefined);
  // A base a PR run built is stored by a dedicated writer: an async invoke of this function (snapshotWriterEffect).
  const selfFunctionName = ports.functionName ?? process.env.AWS_LAMBDA_FUNCTION_NAME;
  treeValidation.baseArchives.useSnapshots(
    baseSnapshots,
    baseSnapshots?.settings.write && selfFunctionName && !trainVerdictOnly
      ? (sha, requestedBy) => ports.invoker.invokeAsync(selfFunctionName, { kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: sha, requested_by: requestedBy })
      : undefined,
  );
  const headFiles = new HeadFileCache();
  // 01 REQ-762: hygiene owns 55% of 5,000/h; one invocation may use at most this many calls.
  const budget = intEnv(cfg.GITHUB_CALL_BUDGET, 120, 10, 2000);
  const nowMs = ports.now ?? Date.now;
  const extraBlockedDomains = parseExtraBlockedDomains(cfg.SPAM_GUARD_EXTRA_DOMAINS);
  const maxSpamWritesPerMin = intEnv(cfg.SPAM_GUARD_MAX_WRITES_PER_MIN, 15, 0, 1000);
  const guidanceRepliesEnabled = cfg.SPAM_GUARD_GUIDANCE_REPLIES !== "false";
  const spamWriteTimes: number[] = [];
  const guidanceRepliedAt = new Map<string, number>();
  const GUIDANCE_TTL_MS = 24 * 60 * 60_000;
  const GUIDANCE_MAX_KEYS = 500;

  interface SpamGuardTarget {
    surface: SpamGuardSurface;
    action: string;
    threadNumber: number;
    commentId: number | null;
    nodeId: string | null;
    title: string | null;
    body: string;
    authorId: number | null;
    authorLogin: string | null;
    authorType: string | null;
    authorAssociation: string | null;
    isOwnThread: boolean;
  }

  const extractSpamTarget = (event: NormalizedEvent): SpamGuardTarget | null => {
    if (event.sender?.login && DEFAULT_TRUSTED_BOTS.has(event.sender.login)) return null;
    if (event.issue_comment && /^issue_comment\.(?:created|edited)$/.test(event.kind)) {
      const c = event.issue_comment;
      return {
        surface: c.is_pr ? "pr_comment" : "issue_comment",
        action: event.kind.split(".")[1] ?? "created",
        threadNumber: c.issue_number,
        commentId: c.id > 0 ? c.id : null,
        nodeId: c.node_id,
        title: null,
        body: c.body,
        authorId: c.author_id,
        authorLogin: c.author_login,
        authorType: c.author_type,
        authorAssociation: c.author_association,
        isOwnThread: c.author_id !== null && c.issue_author_id !== null && c.author_id === c.issue_author_id,
      };
    }
    if (event.pull_request_review_comment && /^pull_request_review_comment\.(?:created|edited)$/.test(event.kind)) {
      const c = event.pull_request_review_comment;
      return {
        surface: "pr_review_comment",
        action: event.kind.split(".")[1] ?? "created",
        threadNumber: c.pr_number,
        commentId: c.id > 0 ? c.id : null,
        nodeId: c.node_id,
        title: null,
        body: c.body,
        authorId: c.author_id,
        authorLogin: c.author_login,
        authorType: c.author_type,
        authorAssociation: c.author_association,
        isOwnThread: c.author_id !== null && c.pr_author_id !== null && c.author_id === c.pr_author_id,
      };
    }
    if (event.issue && /^issues\.(?:opened|edited|reopened)$/.test(event.kind)) {
      const i = event.issue;
      if (i.state === "closed") return null;
      return {
        surface: "issue",
        action: event.kind.split(".")[1] ?? "opened",
        threadNumber: i.number,
        commentId: null,
        nodeId: null,
        title: i.title,
        body: i.body ?? "",
        authorId: i.author_id,
        authorLogin: i.author_login,
        authorType: i.author_type,
        authorAssociation: i.author_association ?? null,
        isOwnThread: true,
      };
    }
    if (event.review && /^pull_request_review\.(?:submitted|edited)$/.test(event.kind) && event.review.body && event.review.body.trim() !== "") {
      const r = event.review;
      return {
        surface: "pr_review",
        action: event.kind.split(".")[1] ?? "submitted",
        threadNumber: r.pr,
        commentId: null,
        nodeId: r.node_id ?? null,
        title: null,
        body: r.body ?? "",
        authorId: r.user_id,
        authorLogin: r.user_login ?? null,
        authorType: r.user_type ?? null,
        authorAssociation: r.author_association ?? null,
        isOwnThread: r.user_id !== null && r.pr_author_id !== null && r.user_id === r.pr_author_id,
      };
    }
    if (event.discussion && /^discussion_comment\.(?:created|edited)$/.test(event.kind)) {
      const d = event.discussion;
      const authorId = d.comment_author_id ?? null;
      return {
        surface: "discussion_comment",
        action: event.kind.split(".")[1] ?? "created",
        threadNumber: d.number,
        commentId: null,
        nodeId: d.comment_node_id ?? null,
        title: null,
        body: d.comment_body ?? d.body ?? "",
        authorId,
        authorLogin: d.comment_author_login ?? null,
        authorType: d.comment_author_type ?? null,
        authorAssociation: d.comment_author_association ?? null,
        isOwnThread: authorId !== null && d.author_id !== null && authorId === d.author_id,
      };
    }
    if (event.discussion && /^discussion\.(?:created|edited)$/.test(event.kind)) {
      const d = event.discussion;
      return {
        surface: "discussion",
        action: event.kind.split(".")[1] ?? "created",
        threadNumber: d.number,
        commentId: null,
        nodeId: d.node_id ?? null,
        title: d.title ?? null,
        body: d.body ?? "",
        authorId: d.author_id,
        authorLogin: d.author_login ?? null,
        authorType: d.author_type ?? null,
        authorAssociation: d.author_association ?? null,
        isOwnThread: true,
      };
    }
    return null;
  };

  const claimSpamWrite = (meta: Record<string, unknown>): boolean => {
    const t = nowMs();
    const cutoff = t - 60_000;
    while (spamWriteTimes.length > 0 && spamWriteTimes[0]! <= cutoff) spamWriteTimes.shift();
    if (spamWriteTimes.length >= maxSpamWritesPerMin) {
      log.warn("ALERT spam-guard-budget-capped", {
        max_writes_per_min: maxSpamWritesPerMin,
        window_writes: spamWriteTimes.length,
        ...meta,
      });
      return false;
    }
    spamWriteTimes.push(t);
    return true;
  };

  const canPostGuidance = (threadNumber: number): boolean => {
    if (!guidanceRepliesEnabled || threadNumber <= 0) return false;
    const key = `thread:${threadNumber}`;
    const t = nowMs();
    const last = guidanceRepliedAt.get(key);
    if (last !== undefined && t - last < GUIDANCE_TTL_MS) return false;
    return true;
  };

  const markGuidancePosted = (threadNumber: number): void => {
    const key = `thread:${threadNumber}`;
    guidanceRepliedAt.set(key, nowMs());
    if (guidanceRepliedAt.size > GUIDANCE_MAX_KEYS) {
      const oldest = guidanceRepliedAt.keys().next().value;
      if (oldest !== undefined) guidanceRepliedAt.delete(oldest);
    }
  };

  const enforceSpamGuardEffect = Effect.fn("hygiene.spamGuard")(
    function* (event: NormalizedEvent, target: SpamGuardTarget): Effect.fn.Return<{ handled: boolean }, unknown> {
      const baseInput: SpamGuardInput = {
        surface: target.surface,
        action: target.action,
        title: target.title,
        body: target.body,
        authorLogin: target.authorLogin,
        authorId: target.authorId,
        authorType: target.authorType,
        authorAssociation: target.authorAssociation,
        isOwnThread: target.isOwnThread,
        extraBlockedDomains,
      };
      // Pure CPU evaluation first: benign content short-circuits with zero GitHub or Task API calls.
      let verdict = evaluateSpamGuard(baseInput);
      if (verdict.action === "allow" && !verdict.promptInjection) {
        return { handled: false };
      }

      // Only if untrusted content matched a rule, check PeopleCache for earned contributor trust.
      let peopleLookupFailed = false;
      if (verdict.trust === "untrusted" && target.authorId !== null) {
        const { lookupApi } = createTaskApiClients();
        const snapshot = yield* readPeopleEffect(lookupApi, []).pipe(
          Effect.catch((error) => {
            peopleLookupFailed = true;
            log.warn("ALERT spam-guard-people-lookup-failed", {
              delivery: event.delivery,
              surface: target.surface,
              number: target.threadNumber,
              author_id: target.authorId,
              error: error instanceof Error ? error.message : String(error),
            });
            return Effect.succeed(new Map<number, SnapshotPerson>());
          }),
        );
        const person = snapshot.get(target.authorId);
        if (person) {
          verdict = evaluateSpamGuard({ ...baseInput, person });
          if (verdict.action === "allow" && !verdict.promptInjection) {
            return { handled: false };
          }
        }
      }

      const telemetry = {
        delivery: event.delivery,
        surface: target.surface,
        number: target.threadNumber,
        author_login: target.authorLogin,
        author_id: target.authorId,
        author_association: target.authorAssociation,
        trust: verdict.trust,
        body_sha256: verdict.bodySha256,
      };

      if (verdict.promptInjection) {
        log.warn("ALERT spam-guard-prompt-injection", telemetry);
      }

      if (verdict.action === "allow") {
        return { handled: false };
      }

      log.warn("ALERT spam-guard-triggered", {
        ...telemetry,
        rule_id: verdict.ruleId,
        action: verdict.action,
        reasons: verdict.reasons,
        should_block: verdict.shouldBlock,
      });

      if (verdict.action === "alert-only") {
        // Never delete, close, or ban on alert-only (e.g. contributor quote-trap or prompt-injection telemetry).
        return { handled: false };
      }

      const gh = new GitHubClient({
        tokens,
        readTokens,
        repo: cfg.CONTENT_REPO,
        baseUrl: cfg.GITHUB_API_BASE,
        fetch: timedFetch("github_http"),
        sleep: timedSleep,
        budget,
      });
      const budgetMeta = { ...telemetry, rule_id: verdict.ruleId, action: verdict.action };

      const runModerationWrite = (step: string, fn: () => Promise<unknown>) =>
        Effect.tryPromise({ try: fn, catch: (e) => e }).pipe(
          Effect.as(true),
          Effect.catch((error) => {
            log.warn("ALERT spam-guard-write-failed", {
              ...budgetMeta,
              step,
              error: error instanceof Error ? error.message : String(error),
            });
            return Effect.succeed(false);
          }),
        );

      const tryBlockUntrusted = Effect.gen(function* () {
        // Defense-in-depth: ONLY untrusted accounts with shouldBlock === true AND verified PeopleCache lookup
        // can EVER be org-blocked (fail-safe on transient trust-lookup failures).
        if (peopleLookupFailed || !verdict.shouldBlock || verdict.trust !== "untrusted" || !target.authorLogin) return;
        if (!claimSpamWrite({ ...budgetMeta, step: "block-org-user" })) return;
        const blockRes = yield* Effect.tryPromise({
          try: () => gh.blockOrgUser(target.authorLogin!),
          catch: (e) => e,
        }).pipe(Effect.catch(() => Effect.succeed("unavailable" as const)));
        if (blockRes === "unavailable") {
          log.warn("ALERT spam-guard-block-unavailable", telemetry);
        }
      });

      if (verdict.action === "delete-and-block") {
        // Zero bot-reply amplification on malware deletions!
        if (target.surface === "issue_comment" || target.surface === "pr_comment") {
          if (target.commentId && claimSpamWrite({ ...budgetMeta, step: "delete-issue-comment" })) {
            yield* runModerationWrite("delete-issue-comment", () => gh.deleteIssueComment(target.commentId!));
          } else {
            return { handled: true };
          }
        } else if (target.surface === "pr_review_comment") {
          if (target.commentId && claimSpamWrite({ ...budgetMeta, step: "delete-pr-review-comment" })) {
            yield* runModerationWrite("delete-pr-review-comment", () => gh.deletePullReviewComment(target.commentId!));
          } else {
            return { handled: true };
          }
        } else if (target.surface === "discussion_comment" || target.surface === "pr_review") {
          const step = target.surface === "pr_review" ? "minimize-pr-review" : "minimize-discussion-comment";
          if (target.nodeId && claimSpamWrite({ ...budgetMeta, step })) {
            yield* runModerationWrite(step, () => gh.minimizeComment(target.nodeId!, "SPAM"));
          } else {
            return { handled: true };
          }
        }
        yield* tryBlockUntrusted;
        return { handled: true };
      }

      if (verdict.action === "scrub-close-lock-and-block") {
        if (target.surface === "issue" && target.threadNumber > 0) {
          if (!claimSpamWrite({ ...budgetMeta, step: "scrub-close-issue" })) return { handled: true };
          yield* runModerationWrite("scrub-close-issue", () => gh.updateIssue(target.threadNumber, {
            title: REMOVED_MALWARE_ISSUE_TITLE,
            body: REMOVED_MALWARE_ISSUE_BODY,
            state: "closed",
            state_reason: "not_planned",
          }));
          if (claimSpamWrite({ ...budgetMeta, step: "lock-issue" })) {
            yield* runModerationWrite("lock-issue", () => gh.lockIssue(target.threadNumber, "spam"));
          }
        } else if (target.surface === "discussion" && target.nodeId) {
          if (claimSpamWrite({ ...budgetMeta, step: "delete-discussion" })) {
            yield* runModerationWrite("delete-discussion", () => gh.deleteDiscussion(target.nodeId!));
          } else {
            return { handled: true };
          }
        }
        yield* tryBlockUntrusted;
        return { handled: true };
      }

      if (verdict.action === "delete-untrusted-non-text") {
        // NEVER blocks the user!
        if (target.surface === "issue_comment" || target.surface === "pr_comment") {
          if (target.commentId && claimSpamWrite({ ...budgetMeta, step: "delete-untrusted-comment" })) {
            yield* runModerationWrite("delete-untrusted-comment", () => gh.deleteIssueComment(target.commentId!));
          } else {
            return { handled: true };
          }
        } else if (target.surface === "pr_review_comment") {
          if (target.commentId && claimSpamWrite({ ...budgetMeta, step: "delete-untrusted-review-comment" })) {
            yield* runModerationWrite("delete-untrusted-review-comment", () => gh.deletePullReviewComment(target.commentId!));
          } else {
            return { handled: true };
          }
        } else if (target.surface === "discussion_comment" || target.surface === "pr_review") {
          const step = target.surface === "pr_review" ? "minimize-untrusted-pr-review" : "minimize-untrusted-discussion-comment";
          if (target.nodeId && claimSpamWrite({ ...budgetMeta, step })) {
            yield* runModerationWrite(step, () => gh.minimizeComment(target.nodeId!, "SPAM"));
          } else {
            return { handled: true };
          }
        }
        if (
          verdict.notifyGuidance &&
          (target.surface === "issue_comment" || target.surface === "pr_comment" || target.surface === "pr_review_comment") &&
          canPostGuidance(target.threadNumber) &&
          claimSpamWrite({ ...budgetMeta, step: "guidance-reply" })
        ) {
          markGuidancePosted(target.threadNumber);
          yield* runModerationWrite("guidance-reply", () => gh.commentOnIssue(target.threadNumber, UNTRUSTED_COMMENT_GUIDANCE));
        }
        return { handled: true };
      }

      if (verdict.action === "scrub-close-untrusted-markup") {
        // NEVER locks or blocks the user! Scrub both title and body so phishing URLs/HTML cannot remain visible.
        if (target.surface === "issue" && target.threadNumber > 0) {
          if (!claimSpamWrite({ ...budgetMeta, step: "scrub-close-untrusted-issue" })) return { handled: true };
          yield* runModerationWrite("scrub-close-untrusted-issue", () => gh.updateIssue(target.threadNumber, {
            title: REMOVED_UNTRUSTED_ISSUE_TITLE,
            body: REMOVED_UNTRUSTED_ISSUE_BODY,
            state: "closed",
            state_reason: "not_planned",
          }));
        } else if (target.surface === "discussion" && target.nodeId) {
          if (claimSpamWrite({ ...budgetMeta, step: "scrub-untrusted-discussion" })) {
            yield* runModerationWrite("scrub-untrusted-discussion", () => gh.updateDiscussion(target.nodeId!, {
              title: REMOVED_UNTRUSTED_ISSUE_TITLE,
              body: REMOVED_UNTRUSTED_ISSUE_BODY,
            }));
            if (claimSpamWrite({ ...budgetMeta, step: "close-untrusted-discussion" })) {
              yield* runModerationWrite("close-untrusted-discussion", () => gh.closeDiscussion(target.nodeId!, "OUTDATED"));
            }
          }
        }
        return { handled: true };
      }

      return { handled: false };
    },
  );

  const loadTrustedEffect = (gh: GitHubClient) =>
    trustedLoader.load === defaultTrustedLoad
      ? trustedLoader.loadEffect(gh)
      : Effect.tryPromise({ try: () => trustedLoader.load(gh), catch: (e) => e });

  const readPeopleEffect = (api: TaskApiClient, waits: readonly number[]) =>
    people.get === defaultPeopleCacheGet
      ? people.getEffect(api, timedSleep, waits)
      : Effect.tryPromise({ try: () => people.get(api, timedSleep, waits), catch: (e) => e });

  // Merge-train verdict (ADR 5098): a synchronous invoke from the train host's role (the only other principal the
  // function's resource policy allows). The merge-group evaluation without writing anything.
  const verdictEffect = Effect.fn("hygiene.trainVerdict")(
    function* (req: TrainVerdictRequest) {
      if (req.repo !== cfg.CONTENT_REPO || typeof req.delivery !== "string") {
        return yield* Effect.fail(new Error("train.verdict: wrong repository"));
      }
      const prs = yield* Effect.try({ try: () => trainVerdictPrs(req), catch: (e) => e });
      const steps = times = new StepTimes();
      const { lookupApi: api, writeApi } = createTaskApiClients();
      const gh = new GitHubClient({ tokens, readTokens, repo: cfg.CONTENT_REPO, baseUrl: cfg.GITHUB_API_BASE, fetch: timedFetch("github_http"), sleep: timedSleep, budget });
      const trees = yield* Effect.acquireRelease(
        Effect.sync(() => new HeadTrees(gh, ports.scratchDir, undefined, steps, headFiles, undefined, { sleep: timedSleep }, sharedArchives)),
        (t) => Effect.sync(() => t.cleanup()),
      );
      // Evaluated as a merge group (head files always read, no open-PR count), never as a queue tip.
      const ev: NormalizedEvent = {
        kind: TRAIN_VERDICT_KIND, delivery: req.delivery.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 80), repo: cfg.CONTENT_REPO,
        sender: { id: null, login: null }, merge_group: { head_sha: prs[0]!.head_sha, head_ref: "refs/heads/merge-train" },
      };
      const trusted = yield* loadTrustedEffect(gh);
      const res = yield* Effect.tryPromise({
        try: () => trainVerdict({
          policy: trusted.policy,
          orchestratorBotUserId: cfg.ORCHESTRATOR_BOT_USER_ID,
          isQueueTip: async () => false,
          github: makeGithubPort(gh, trees, trusted, ev),
          api: makeTaskApiPort(api, gh, people, trusted, ev, timedSleep, writeApi),
          validateTree: async () => [],
          repoUrl: `https://github.com/${cfg.CONTENT_REPO}`,
        }, prs),
        catch: (e) => e,
      });
      log.info("hygiene.train-verdict", {
        delivery: ev.delivery, prs: prs.length,
        passed: res.verdicts.filter((v) => v.conclusion === "success").length,
        failed: res.verdicts.filter((v) => v.conclusion === "failure").map((v) => ({ pr: v.number, reasons: v.reasons })),
        unavailable: res.verdicts.filter((v) => v.conclusion === "unavailable").map((v) => v.number),
        github_calls: gh.used, step_ms: steps.report(),
      });
      return res;
    },
    Effect.scoped,
  );

  // Dedicated base snapshot writer: an async event this function sends itself after a PR run built a base in full
  // (BaseArchiveCache.writePendingSnapshot). Builds the base from nothing and stores its snapshot; posts nothing to
  // GitHub and never fails, so a writer never lands in the async-failure DLQ (an OOM or timeout still would).
  const snapshotWriterEffect = Effect.fn("hygiene.baseSnapshotWriter")(
    function* (req: BaseSnapshotWriteRequest) {
      const parsed = parseBaseSnapshotWriteRequest(req);
      if (!parsed) {
        log.warn("hygiene.base-snapshot-writer", { outcome: "bad-request" });
        return { base_snapshot_write: "bad-request" };
      }
      if (!baseSnapshots?.settings.write) {
        log.info("hygiene.base-snapshot-writer", { base_sha: parsed.sha, requested_by: parsed.requestedBy, outcome: "write-off" });
        return { base_snapshot_write: "write-off" };
      }
      const keep = treeValidation.baseArchives.activeRoot ? new Set([treeValidation.baseArchives.activeRoot]) : undefined;
      cleanupLeakedHygieneScratchDirs(ports.scratchDir, keep);
      const steps = times = new StepTimes();
      const gh = new GitHubClient({ tokens, readTokens, repo: cfg.CONTENT_REPO, baseUrl: cfg.GITHUB_API_BASE, fetch: timedFetch("github_http"), sleep: timedSleep, budget });
      const trees = yield* Effect.acquireRelease(
        Effect.sync(() => new HeadTrees(gh, ports.scratchDir, undefined, steps, headFiles, undefined, { sleep: timedSleep }, sharedArchives)),
        (t) => Effect.sync(() => t.cleanup()),
      );
      const outcome = yield* Effect.gen(function* () {
        const trusted = yield* loadTrustedEffect(gh);
        return yield* Effect.tryPromise({
          try: () => treeValidation.baseArchives.buildAndWriteSnapshot(trees, parsed.sha, { policy: trusted.policy, records: treeValidation.records }, { writer: `writer-${parsed.requestedBy}` }),
          catch: (e) => e,
        });
      }).pipe(
        Effect.catch((raw) => {
          const e = raw instanceof HttpPortFailure ? raw.cause : raw;
          log.warn("hygiene.base-snapshot-writer-failed", { base_sha: parsed.sha, error: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : "error" });
          return Effect.succeed("failed");
        }),
      );
      log.info("hygiene.base-snapshot-writer", { base_sha: parsed.sha, requested_by: parsed.requestedBy, outcome, github_calls: gh.used, step_ms: steps.report(), rss_mb: Math.round(process.memoryUsage.rss() / 2 ** 20) });
      return { base_snapshot_write: outcome };
    },
    Effect.scoped,
  );

  const runNormalizedEventEffect = Effect.fn("hygiene.handleNormalizedEvent")(
    function* (event: NormalizedEvent) {
      const keep = treeValidation.baseArchives.activeRoot ? new Set([treeValidation.baseArchives.activeRoot]) : undefined;
      cleanupLeakedHygieneScratchDirs(ports.scratchDir, keep);
      const steps = times = new StepTimes();
      const { lookupApi: api, writeApi } = createTaskApiClients();
      const gh = new GitHubClient({ tokens, readTokens, repo: cfg.CONTENT_REPO, baseUrl: cfg.GITHUB_API_BASE, fetch: timedFetch("github_http"), sleep: timedSleep, budget });
      const trees = yield* Effect.acquireRelease(
        Effect.sync(() => new HeadTrees(gh, ports.scratchDir, undefined, steps, headFiles, undefined, { sleep: timedSleep }, sharedArchives)),
        (t) => Effect.sync(() => t.cleanup()),
      );
      return yield* Effect.gen(function* () {
        if (event.merge_group && event.kind !== "merge_group.checks_requested") return { evaluated: [], closed: [], intake: [] };
        if (event.workflow_run && !checkpoint) return { evaluated: [], closed: [], intake: [] };
        if (event.merge_group && !verifyCi) yield* requireNativeQueueCiEffect(gh);
        // Manual Protocol 9.5 c issues: add missing kind/component labels without loading the trusted policy.
        // Skip when triggered by a trusted bot (e.g. spam-guard scrubbing an issue) or when the issue is closed.
        if (event.issue && /^issues\.(?:opened|edited)$/.test(event.kind)) {
          const n = event.issue.number;
          const botSender = Boolean(event.sender?.login && DEFAULT_TRUSTED_BOTS.has(event.sender.login));
          if (!botSender && event.issue.state !== "closed" && Number.isInteger(n) && n > 0 &&
              isManualIssueAuthor({ authorType: event.issue.author_type, authorLogin: event.issue.author_login })) {
            const add = manualIssueLabelAdditions(event.issue);
            if (add.length > 0) {
              yield* Effect.tryPromise({
                try: () => gh.addLabels(n, add),
                catch: (error) => error,
              });
              log.info("hygiene.issue-labels", { delivery: event.delivery, issue: n, added: add });
            }
          }
          return { evaluated: [], closed: [], intake: [] };
        }
        // Queue notifications must fence older attempts even when policy is unavailable.
        const loadDepsEffect = Effect.fn("hygiene.loadDeps")(function* (): Effect.fn.Return<HygieneDeps, unknown> {
          const trusted = yield* loadTrustedEffect(gh);
          return {
            policy: trusted.policy,
            orchestratorBotUserId: cfg.ORCHESTRATOR_BOT_USER_ID,
            isQueueTip: (sha: string) => isQueueTip(gh, sha),
            reconcileQueueEligibility: checkpoint
              ? (pr, revoke) => runHttpClient(reconcileQueueEligibilityEffect(gh, pr, checkpoint, revoke))
              : undefined,
            github: makeGithubPort(gh, trees, trusted, event),
            api: makeTaskApiPort(api, gh, people, trusted, event, timedSleep, writeApi),
            validateTree: (pr, paths, groupSha, authorTiers, overlay) => runHttpClient(Effect.gen(function* () {
              // Snapshot tiers for every person (cached), then the author's live tier on top (issue 2890).
              const tiers = new Map<number, Tier>();
              // Without the snapshot everyone but the author gets the stricter T1 default (fails closed), visibly.
              const snapshot = yield* readPeopleEffect(api, []).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("hygiene.people_read_failed").pipe(
                    Effect.annotateLogs({
                      delivery: event.delivery, kind: event.kind, pr: pr.number, step: "validate_tree",
                      fallback: "default-tier", error: error instanceof Error ? error.message : String(error),
                    }),
                    Effect.provide(effectLogs),
                    Effect.as(new Map<number, SnapshotPerson>()),
                  ),
                ),
              );
              for (const [id, p] of snapshot) tiers.set(id, p.tier);
              if (authorTiers) for (const [id, t] of authorTiers) tiers.set(id, t);
              const designations = yield* designationsCache.getEffect(api, timedSleep, []).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("hygiene.designations_read_failed").pipe(
                    Effect.annotateLogs({
                      delivery: event.delivery, kind: event.kind, pr: pr.number, step: "validate_tree",
                      fallback: "empty-designations", error: error instanceof Error ? error.message : String(error),
                    }),
                    Effect.provide(effectLogs),
                    Effect.as(new Map<string, Designation>()),
                  ),
                ),
              );
              return yield* validateMergeTreeEffect(gh, trees, trusted, pr, paths, {
                groupSha,
                sleep: timedSleep,
                // Best-effort waiting rechecks after pull_request.closed share a 25 s deadline across up to 5 PRs:
                // keep test-merge polling bounded so one PR with mergeable=null cannot burn the entire budget.
                ...(event.kind === "pull_request.closed" ? { attempts: 2, delayMs: 1000 } : {}),
                tiers: tiers.size > 0 ? tiers : undefined,
                designations: designations.size > 0 ? designations : undefined,
                memo: treeValidation,
                ...(overlay?.overlayPaths ? { overlayPaths: overlay.overlayPaths } : {}),
                ...(overlay?.filesIncomplete ? { filesIncomplete: overlay.filesIncomplete } : {}),
              });
            })),
            repoUrl: `https://github.com/${cfg.CONTENT_REPO}`,
          };
        });
        const loadDeps = () => runHttpClient(loadDepsEffect());
        const res = checkpoint && (event.merge_group || event.workflow_run)
          ? yield* reconcileQueueGateEffect(gh, event, loadDeps, checkpoint)
          : yield* loadDepsEffect().pipe(
              // Run as a Promise, as before, with the handler's Effect log events (e.g. `hygiene.comment_failed`) on `log`.
              // The Promise boundary is kept on purpose: runPromise rejects with a squashed defect too, which
              // `catch: e => e` turns into a failure that the Effect.catch below logs as hygiene.failed. Yielding the
              // effect directly would let defects bypass that handler.
              Effect.flatMap((deps) => Effect.tryPromise({
                try: () => Effect.runPromise(handleHygieneEffect(event, deps).pipe(Effect.provide(effectLogs))),
                catch: (e) => e,
              })),
            );
        // rss_mb: the process's resident memory at the end of the run, to see how close a warm instance is to its 10 GB
        // (41 Runtime.OutOfMemory in 6 h on 2026-12-24/25, which leave no log line of their own).
        // heap_total_mb: V8's committed heap, so rss_mb minus it is native memory (2027-01-01: ~3 GB in a writer).
        // base_sha / advance_outcome: which base commit(s) the run validated against and how the warm base got there
        // (hit, identical, advanced:hops=N, behind-ephemeral:hops=N, full-reload:<reason>, group-...).
        log.info("hygiene.done", { delivery: event.delivery, kind: event.kind, ...res, base_sha: steps.noted("base_sha"), advance_outcome: steps.noted("advance_outcome"), base_snapshot: steps.noted("base_snapshot"), base_reclaim_rss_mb: steps.noted("base_reclaim_rss_mb"), github_calls: gh.used, step_ms: steps.report(), rss_mb: Math.round(process.memoryUsage.rss() / 2 ** 20), heap_total_mb: Math.round(getHeapStatistics().total_heap_size / 2 ** 20), record_cache: { ...treeValidation.records.stats }, rate_limit: gh.rateLimit, calls_by: gh.callsBy, read_refused: Object.keys(gh.readRefused).length ? gh.readRefused : undefined });
        // A base this run built in full is stored for other instances only now, after the gate result is posted
        // (HYGIENE_BASE_SNAPSHOT_WRITE). It never fails the run.
        yield* Effect.promise(() => treeValidation.baseArchives.writePendingSnapshot({ writer: event.delivery, elapsedMs: steps.report().total ?? 0 }));
        return res;
      }).pipe(
        Effect.catch((raw): Effect.Effect<HygieneResult, unknown> => {
          const e = raw instanceof HttpPortFailure ? raw.cause : raw;
          if (e instanceof BaseBranchMissingError) {
            // No trusted policy/roster to evaluate against until main exists. Expected before the first push; finishing
            // cleanly avoids a FunctionError and two async retries per event. Nothing is labelled or closed.
            log.warn("hygiene.base-missing", { delivery: event.delivery, kind: event.kind, pr: event.pr?.number ?? null, branch: e.branch, status: e.status, github_calls: gh.used });
            return Effect.succeed({ evaluated: [], closed: [], intake: [], skipped: "base-missing" });
          }
          const transient = transientHygieneSkipReason(e);
          if (transient) {
            // Retrying the whole 10 GiB invocation twice only amplifies storms; the reconciler backstop catches up.
            log.warn("hygiene.transient-skipped", {
              delivery: event.delivery,
              kind: event.kind,
              pr: event.pr?.number ?? null,
              skipped: transient,
              ...(e instanceof GitHubError ? { status: e.status } : {}),
              github_calls: gh.used,
              step_ms: steps.report(),
              calls_by: gh.callsBy,
            });
            return Effect.succeed({ evaluated: [], closed: [], intake: [], skipped: transient });
          }
          log.error("hygiene.failed", { delivery: event.delivery, kind: event.kind, error: e, github_calls: gh.used, step_ms: steps.report(), calls_by: gh.callsBy, read_refused: Object.keys(gh.readRefused).length ? gh.readRefused : undefined });
          // Async invoke with 0 retries: the event goes to the hygiene async-failures DLQ (2026-12-25) and the
          // reconciler's resync catches the PR up (REQ-741).
          return Effect.fail(raw);
        }),
      );
    },
    Effect.scoped,
  );

  return Effect.fn("hygiene.handleEvent")(function* (
    event: HygieneEvent,
    /** The Lambda context's remaining time at the start of the invocation, when known. */
    remainingMs?: number,
  ): Effect.fn.Return<HygieneHandlerOutput, unknown> {
    // Base snapshot reads and writes stop short of this invocation's timeout.
    baseSnapshots?.startInvocation(remainingMs);
    if (trainVerdictOnly) {
      if (!isTrainVerdictRequest(event)) {
        return yield* Effect.fail(new Error("hygiene: train-verdict-only mode rejects non-verdict events"));
      }
      return yield* verdictEffect(event);
    }
    if (isBaseSnapshotWriteRequest(event)) return yield* snapshotWriterEffect(event);
    if (isSqs(event)) {
      log.warn("hygiene.sqs-ignored", { records: event.Records.length });
      return { batchItemFailures: [] };
    }
    if (isTrainVerdictRequest(event)) return yield* verdictEffect(event);
    if (!event || typeof event.kind !== "string" || typeof event.delivery !== "string") {
      return yield* Effect.fail(new Error("hygiene: not a normalized event"));
    }
    if (event.repo !== null && event.repo !== cfg.CONTENT_REPO) {
      log.info("hygiene.other-repo", { delivery: event.delivery });
      return { evaluated: [], closed: [], intake: [] };
    }
    const isFailedRecordPrCheck =
      event.kind === "check_run.completed" &&
      event.check?.name === "record-pr" &&
      event.check.conclusion === "failure" &&
      event.check.app_slug === "github-actions" &&
      (event.check.pull_requests?.length ?? 0) > 0;
    // Check-run and check-suite events change nothing the gate decides (except auto-closing a failed `record-pr` run),
    // and loading the trusted policy for passing/in-progress runs cost thousands of calls an hour (2026-12-13).
    if (/^check_(?:run|suite)\./.test(event.kind) && !isFailedRecordPrCheck) {
      return { evaluated: [], closed: [], intake: [], skipped: "check-event" };
    }
    // These events change nothing the gate decides or handles; return before scratch cleanup and client setup.
    if (event.merge_group && event.kind !== "merge_group.checks_requested") {
      return { evaluated: [], closed: [], intake: [] };
    }
    if (event.workflow_run && !checkpoint) {
      return { evaluated: [], closed: [], intake: [] };
    }
    // Spam-guard fast path: pure CPU first (zero GitHub/broker/Task API calls on benign comments).
    const spamTarget = extractSpamTarget(event);
    if (spamTarget) {
      const spamRes = yield* enforceSpamGuardEffect(event, spamTarget);
      if (spamRes.handled || (spamTarget.surface !== "issue" && spamTarget.surface !== "pr_review")) {
        return { evaluated: [], closed: [], intake: [] };
      }
      // Clean or alert-only `issues.(opened|edited)` falls through to manual Protocol 9.5 c labelling,
      // and clean `pull_request_review` falls through to PR gate re-evaluation.
    }
    // A plain comment review changes no approval; spam-guard above still ran for human comments first.
    if (event.review && event.kind === "pull_request_review.submitted" && event.review.state.toLowerCase() === "commented") {
      return { evaluated: [], closed: [], intake: [] };
    }
    // Queue notifications and unrelated webhooks must not trigger a cold policy reload.
    // Workflow and group events have their own checkpoint handling below.
    const isManualIssueEvent = event.issue !== undefined && /^issues\.(?:opened|edited)$/.test(event.kind);
    if (!event.merge_group && !event.workflow_run && !REVIEW_REEVALUATE.test(event.kind)
      && event.kind !== "pull_request.closed" && !PR_REEVALUATE.test(event.kind) && !isFailedRecordPrCheck
      && !isManualIssueEvent) {
      return { evaluated: [], closed: [], intake: [] };
    }
    return yield* runNormalizedEventEffect(event);
  });
}

/** The part of the Lambda context hygiene reads. */
export interface HygieneLambdaContext {
  getRemainingTimeInMillis?: () => number;
}

export function makeHygieneHandler(cfg: HygieneConfig, ports: HygienePorts) {
  const handleEventEffect = makeHygieneHandlerEffect(cfg, ports);
  return (event: HygieneEvent, context?: HygieneLambdaContext): Promise<HygieneHandlerOutput> =>
    runHttpClient(handleEventEffect(event, context?.getRemainingTimeInMillis?.()));
}

let cached: ReturnType<typeof makeHygieneHandler> | undefined;

export async function handler(event: HygieneEvent, context?: HygieneLambdaContext) {
  cached ??= makeHygieneHandler(configFromEnv(), { secrets: new CachedSecretStore(), invoker: new LambdaInvoker() });
  return cached(event, context);
}
