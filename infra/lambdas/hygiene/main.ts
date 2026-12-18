// Lambda entrypoint for `hygiene` (async invoke from webhook-ingest with a NormalizedEvent; 03 §2.3 D, 01 §5.9).
// GitHub access uses an installation token from `broker-hygiene` (BROKER_FUNCTION_NAME); Task API calls are HMAC-signed.
// Discussions: the current handler creates none, so the DISCUSSION_QUEUE_URL token bucket is not used yet (ADR 5025);
// SQS records reaching this function are logged and acknowledged.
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
import { BaseBranchMissingError, GitHubClient } from "../lib/github.ts";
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
  makeGithubPort,
  makeTaskApiPort,
  validateMergeTreeEffect,
  type SnapshotPerson,
} from "./adapters.ts";
import { handleHygieneEffect, PR_REEVALUATE, REVIEW_REEVALUATE, type HygieneDeps, type HygieneResult } from "./handler.ts";
import { isManualIssueAuthor, manualIssueLabelAdditions } from "./issue-labels.ts";
import type { QueueCheckpoint } from "./queue-attempt.ts";
import {
  reconcileQueueEligibilityEffect,
  reconcileQueueGateEffect,
  requireNativeQueueCiEffect,
} from "./queue-gate.ts";
import { HYGIENE_API_LOOKUP_BUDGET_MS, HYGIENE_API_WRITE_BUDGET_MS, lookupDeadline, writeDeadline } from "./lookup-budget.ts";
import { isQueueTip } from "./queue-identity.ts";
import { isTrainVerdictRequest, trainVerdict, trainVerdictPrs, TRAIN_VERDICT_KIND, type TrainVerdictRequest, type TrainVerdictResult } from "./train-verdict.ts";

export const REQUIRED_ENV = ["CONTENT_REPO", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "BROKER_FUNCTION_NAME", "AWS_REGION"] as const;
export const OPTIONAL_ENV = ["DEFAULT_BRANCH", "GITHUB_API_BASE", "GITHUB_CALL_BUDGET", "DISCUSSION_QUEUE_URL", "VERIFY_MERGE_GROUP_CI", "QUEUE_CI_BUCKET", "ORCHESTRATOR_BOT_USER_ID", "READ_BROKER_FUNCTION_NAME"] as const;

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
  /** Override the shared Task API lookup budget (tests only; production uses HYGIENE_API_LOOKUP_BUDGET_MS). */
  lookupBudgetMs?: number;
  /** Override the separate Task API write budget reserved after lookups (tests only). */
  writeBudgetMs?: number;
}

interface SqsEvent {
  Records: { messageId: string; body: string; eventSource?: string }[];
}

export type HygieneEvent = NormalizedEvent | SqsEvent | TrainVerdictRequest;
export type HygieneHandlerOutput = HygieneResult | TrainVerdictResult | { batchItemFailures: { itemIdentifier: string }[] };

const isSqs = (e: unknown): e is SqsEvent => !!e && typeof e === "object" && Array.isArray((e as SqsEvent).Records);
const defaultTrustedLoad = TrustedConfigLoader.prototype.load;
const defaultPeopleCacheGet = PeopleCache.prototype.get;

/**
 * Effect-native hygiene Lambda handler factory. Dispatches directly to `TrustedConfigLoader.loadEffect`,
 * `PeopleCache.getEffect`, `validateMergeTreeEffect`, `requireNativeQueueCiEffect`, and `reconcileQueueGateEffect`
 * with scoped `HeadTrees` cleanup on success, failure, and interruption.
 */
export function makeHygieneHandlerEffect(cfg: HygieneConfig, ports: HygienePorts): (event: HygieneEvent) => Effect.Effect<HygieneHandlerOutput, unknown> {
  const verifyCi = cfg.VERIFY_MERGE_GROUP_CI === "true";
  if (cfg.VERIFY_MERGE_GROUP_CI !== undefined && !verifyCi && cfg.VERIFY_MERGE_GROUP_CI !== "false") {
    throw new Error("hygiene: invalid VERIFY_MERGE_GROUP_CI");
  }
  if (verifyCi && !cfg.QUEUE_CI_BUCKET) throw new Error("hygiene: missing QUEUE_CI_BUCKET");
  const checkpoint = verifyCi ? { bucket: cfg.QUEUE_CI_BUCKET!, store: ports.queueStore ?? new S3ObjectStore() } : undefined;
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
  // One lookup deadline per evaluation, plus a separate write client whose deadline reserves time after lookups so
  // a recovered API can still receive pr.opened/sync/checks once the lookup budget is spent.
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
      writeApi: new TaskApiClient({ ...common, deadline: writeDeadline(startedAt, lookupBudgetMs, writeBudgetMs) }),
    };
  };
  const trustedLoader = new TrustedConfigLoader(cfg.DEFAULT_BRANCH ?? "main", 5 * 60_000, Date.now, ports.scratchDir);
  const people = new PeopleCache();
  const designationsCache = new DesignationsCache();
  // Kept across invocations of this instance: records parsed and checked before are not parsed or checked again.
  const treeValidation = new TreeValidation();
  const headFiles = new HeadFileCache();
  // 01 REQ-762: hygiene owns 55% of 5,000/h; one invocation may use at most this many calls.
  const budget = intEnv(cfg.GITHUB_CALL_BUDGET, 120, 10, 2000);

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
        Effect.sync(() => new HeadTrees(gh, ports.scratchDir, undefined, steps, headFiles, undefined, { sleep: timedSleep })),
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

  const runNormalizedEventEffect = Effect.fn("hygiene.handleNormalizedEvent")(
    function* (event: NormalizedEvent) {
      const steps = times = new StepTimes();
      const { lookupApi: api, writeApi } = createTaskApiClients();
      const gh = new GitHubClient({ tokens, readTokens, repo: cfg.CONTENT_REPO, baseUrl: cfg.GITHUB_API_BASE, fetch: timedFetch("github_http"), sleep: timedSleep, budget });
      const trees = yield* Effect.acquireRelease(
        Effect.sync(() => new HeadTrees(gh, ports.scratchDir, undefined, steps, headFiles, undefined, { sleep: timedSleep })),
        (t) => Effect.sync(() => t.cleanup()),
      );
      return yield* Effect.gen(function* () {
        if (event.merge_group && event.kind !== "merge_group.checks_requested") return { evaluated: [], closed: [], intake: [] };
        if (event.workflow_run && !checkpoint) return { evaluated: [], closed: [], intake: [] };
        if (event.merge_group && !verifyCi) yield* requireNativeQueueCiEffect(gh);
        // Manual Protocol 9.5 c issues: add missing kind/component labels without loading the trusted policy.
        if (event.issue && /^issues\.(?:opened|edited)$/.test(event.kind)) {
          const n = event.issue.number;
          if (Number.isInteger(n) && n > 0 &&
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
            validateTree: (pr, paths, groupSha, authorTiers) => runHttpClient(Effect.gen(function* () {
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
                tiers: tiers.size > 0 ? tiers : undefined,
                designations: designations.size > 0 ? designations : undefined,
                memo: treeValidation,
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
        log.info("hygiene.done", { delivery: event.delivery, kind: event.kind, ...res, github_calls: gh.used, step_ms: steps.report(), record_cache: { ...treeValidation.records.stats }, rate_limit: gh.rateLimit, calls_by: gh.callsBy, read_refused: Object.keys(gh.readRefused).length ? gh.readRefused : undefined });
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
          log.error("hygiene.failed", { delivery: event.delivery, kind: event.kind, error: e, github_calls: gh.used, step_ms: steps.report(), calls_by: gh.callsBy, read_refused: Object.keys(gh.readRefused).length ? gh.readRefused : undefined });
          return Effect.fail(raw); // async invoke: Lambda retries, then the reconciler's sweep catches up (REQ-741)
        }),
      );
    },
    Effect.scoped,
  );

  return Effect.fn("hygiene.handleEvent")(function* (
    event: HygieneEvent,
  ): Effect.fn.Return<HygieneHandlerOutput, unknown> {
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

export function makeHygieneHandler(cfg: HygieneConfig, ports: HygienePorts) {
  const handleEventEffect = makeHygieneHandlerEffect(cfg, ports);
  return (event: HygieneEvent): Promise<HygieneHandlerOutput> => runHttpClient(handleEventEffect(event));
}

let cached: ReturnType<typeof makeHygieneHandler> | undefined;

export async function handler(event: HygieneEvent) {
  cached ??= makeHygieneHandler(configFromEnv(), { secrets: new CachedSecretStore(), invoker: new LambdaInvoker() });
  return cached(event);
}
