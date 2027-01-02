// Lambda entrypoint for `merge-queue` (Node 22, ESM). GitHub calls use an installation
// token from `broker-merge` (contents:write, pull_requests:write). The platform path list is read from
// `policy/paths.yaml` at the base branch and cached for five minutes per warm worker.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { parse as parseYaml } from "yaml";
import { isPlatformPath } from "../../../checker/src/pr.ts";
import type { Policy } from "../../../checker/src/policy.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { DEFAULT_REPO, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { GitHubClient, GitHubError, RateLimitedError } from "../lib/github.ts";
import { retryDelay, runHttpClient } from "../lib/http-attempt.ts";
import type { FetchLike, FunctionInvoker, ObjectStore, TokenSource } from "../lib/ports.ts";
import { MergeQueue, type MergeQueueEvent, type MergeQueueResult } from "./handler.ts";
import { CheckRunsTruncatedError, type CheckRun, type MergeQueueConfig, type MergeQueueGithubPort, type OpenPull, type PrGateBackoffState, type PullDetail, type PullSummary, type QueueGroup, type ScanCursorState } from "./ports.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

export const REQUIRED_ENV = ["AWS_REGION", "CONTENT_REPO", "BROKER_FUNCTION_NAME"] as const; // broker-merge
export const SCAN_CURSOR_KEY = "merge-queue/scan-cursor.json";
/** The scan's missing-gate request history per PR head (handler.ts PR_GATE_BACKOFF_BASE_MS), next to the cursor. */
export const PR_GATE_BACKOFF_KEY = "merge-queue/pr-gate-backoff.json";
export const DIRECT_MERGE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 900, 1500, 2200];
export const DIRECT_MERGE_RETRY_JITTER_MS = 200;
export const POLICY_CACHE_MS = 5 * 60_000;
export const MAX_CORE_DEFER_MS = 3_600_000;
export const MAX_CHECK_RUN_PAGES = 10;

const DIRECT_MERGE_TRANSIENT_RACE_RE = /base branch was modified|merge already in progress/i;

class DirectMergeTransientRace {
  readonly _tag = "MergeQueue.DirectMergeTransientRace";
  constructor(
    readonly status: number,
    readonly message: string,
  ) {}
}

export function configFromEnv(env: Record<string, string | undefined>): MergeQueueConfig {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`merge-queue: missing env ${missing.join(", ")}`);
  if (env.DIRECT_MERGE_RECORDS === "true" && env.HAND_OFF_RECORDS_TO_TRAIN === "true") {
    throw new Error("merge-queue: DIRECT_MERGE_RECORDS and HAND_OFF_RECORDS_TO_TRAIN are exclusive (ADR 5098)");
  }
  const int = (k: string, d: number) => {
    const n = Number(env[k] ?? d);
    if (!Number.isInteger(n) || n < 1) throw new Error(`merge-queue: ${k} must be a positive integer`);
    return n;
  };
  return {
    baseRef: env.BASE_REF ?? "main",
    gateCheckName: env.GATE_CHECK_NAME ?? "shrincs-gate",
    gateAppSlug: env.GATE_APP_SLUG ?? "shrincs-review-bot",
    maxEnqueuePerRun: int("MAX_ENQUEUE_PER_RUN", 50),
    maxApiCalls: int("MAX_API_CALLS_PER_RUN", 300),
    pageSize: Math.min(100, int("PAGE_SIZE", 100)),
    ignoredChecks: (env.IGNORED_CHECKS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    waitForChecks: env.WAIT_FOR_CHECKS === "true",
    requireCiMergeGroup: env.REQUIRE_CI_MERGE_GROUP === "true",
    ciMergeGroupCheck: env.CI_MERGE_GROUP_CHECK ?? "ci-merge-group",
    maxQueueRemovals: int("MAX_QUEUE_REMOVALS", 2),
    ...(env.MAX_SCAN_PAGES ? { maxScanPages: int("MAX_SCAN_PAGES", 20) } : {}),
    ...(env.DIRECT_MERGE_RECORDS === "true" ? { directMergeRecords: true } : {}),
    ...(env.HAND_OFF_RECORDS_TO_TRAIN === "true" ? { handOffRecordsToTrain: true } : {}),
    ...(env.DIRECT_MERGE_PACE_MS !== undefined ? { directMergePaceMs: Math.max(0, Number(env.DIRECT_MERGE_PACE_MS) || 0) } : {}),
  };
}

type RawPull = PullSummary & Partial<Pick<PullDetail, "state" | "mergeable" | "mergeable_state" | "changed_files">>;

const summary = (p: RawPull): PullSummary => ({
  number: p.number, node_id: p.node_id, draft: p.draft === true, head: { sha: p.head.sha, ref: p.head.ref }, base: { ref: p.base.ref },
  labels: (p.labels ?? []).map((l) => ({ name: l.name })),
});

interface CheckSuiteNode {
  checkRuns?: { pageInfo: { hasNextPage: boolean }; nodes: ({ status: string; conclusion: string | null; completedAt: string | null } | null)[] } | null;
  ciRuns?: { pageInfo: { hasNextPage: boolean }; nodes: ({ status: string; conclusion: string | null } | null)[] } | null;
}

interface OpenPullNode {
  number: number; id: string; isDraft: boolean; baseRefName: string; headRefName: string; headRefOid: string; updatedAt?: string;
  labels: { nodes: ({ name: string } | null)[] | null } | null;
  changedFiles?: number;
  files?: { nodes: ({ path: string; changeType: string } | null)[] | null } | null;
  mergeQueueEntry: { state: string } | null;
  timelineItems: { nodes: ({ createdAt: string; reason?: string | null } | null)[] } | null;
  commits?: { nodes: ({ commit: { oid: string; checkSuites: {
    pageInfo: { hasNextPage: boolean };
    // GraphQL list elements are nullable: GitHub returns null for a check suite the token cannot read.
    nodes: (CheckSuiteNode | null)[] | null;
  } | null } | null } | null)[] | null };
}

// The gate's runs on the head commit, whichever App posted them: the scan only uses them to leave out PRs with
// no passing run at all. Which App, which run is newest and whose `external_id` it carries is read over REST.
// When `ciGate` adds a second `checkRuns` alias per suite, tighten inner connection limits and cap `first` at 20 so
// GitHub's GraphQL complexity/resource ceiling never trips `RESOURCE_LIMITS_EXCEEDED`.
const gateRunsFragment = (ciGate: boolean) => `commits(last: 1) { nodes { commit { oid checkSuites(first: 10) { pageInfo { hasNextPage } nodes {
  checkRuns(first: ${ciGate ? 5 : 10}, filterBy: {checkName: $gate}) { pageInfo { hasNextPage } nodes { status conclusion completedAt } }${ciGate ? "\n  ciRuns: checkRuns(first: 3, filterBy: {checkName: $ciGate}) { pageInfo { hasNextPage } nodes { status conclusion } }" : ""}
} } } } }`;
export const openPullsQuery = (gate: boolean, ciGate = false, recordFiles = false) => `query($owner: String!, $name: String!, $base: String!, ${gate ? "$gate: String!, " : ""}${gate && ciGate ? "$ciGate: String!, " : ""}$first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, baseRefName: $base, first: $first, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        # No "mergeable": reading it makes GitHub build a test merge for every listed PR, again after every push to
        # main. consider() reads it over REST for the PRs that get that far.
        number id isDraft baseRefName headRefName headRefOid updatedAt
        labels(first: ${ciGate ? 20 : 50}) { nodes { name } }${recordFiles ? "\n        changedFiles files(first: 5) { nodes { path changeType } }" : ""}
        mergeQueueEntry { state }
        timelineItems(last: ${ciGate ? 5 : 10}, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } } }
        ${gate ? gateRunsFragment(ciGate) : ""}
      }
    }
  }
}`;

// The head of the merge queue with, per entry, whether the gate App has a gate run on the merge group commit.
export const QUEUE_GROUPS_QUERY = `query($owner: String!, $name: String!, $base: String!, $gate: String!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $base) {
      entries(first: $first) {
        totalCount
        nodes {
          pullRequest { number }
          baseCommit { oid }
          headCommit { oid checkSuites(first: 20) { pageInfo { hasNextPage } nodes {
            createdAt
            app { slug }
            checkRuns(first: 1, filterBy: {checkName: $gate}) { totalCount }
          } } }
        }
      }
    }
  }
}`;
interface QueueGroupNode {
  pullRequest: { number: number } | null;
  baseCommit: { oid: string } | null;
  headCommit: { oid: string; checkSuites: {
    pageInfo: { hasNextPage: boolean };
    nodes: ({ createdAt: string; app: { slug: string } | null; checkRuns: { totalCount: number } | null } | null)[] | null;
  } | null } | null;
}

function headCheckSuites(n: OpenPullNode) {
  const commit = n.commits?.nodes?.[0]?.commit;
  return commit?.oid === n.headRefOid ? commit.checkSuites : undefined;
}

function gateRuns(n: OpenPullNode): OpenPull["gateRuns"] {
  const suites = headCheckSuites(n);
  if (!suites || suites.pageInfo.hasNextPage) return undefined;
  const out: NonNullable<OpenPull["gateRuns"]> = [];
  for (const s of suites.nodes ?? []) {
    // A null suite (or a suite whose runs are unreadable/truncated) makes the listing incomplete: fail over to REST.
    if (!s?.checkRuns || s.checkRuns.pageInfo.hasNextPage) return undefined;
    for (const r of s.checkRuns.nodes ?? []) {
      if (!r) return undefined;
      out.push({ status: r.status.toLowerCase(), conclusion: r.conclusion?.toLowerCase() ?? null, completed_at: r.completedAt });
    }
  }
  return out;
}

function ciMergeGroupRuns(n: OpenPullNode): OpenPull["ciMergeGroupRuns"] {
  const suites = headCheckSuites(n);
  if (!suites || suites.pageInfo.hasNextPage) return undefined;
  const out: NonNullable<OpenPull["ciMergeGroupRuns"]> = [];
  for (const s of suites.nodes ?? []) {
    if (!s?.ciRuns || s.ciRuns.pageInfo.hasNextPage) return undefined;
    for (const r of s.ciRuns.nodes ?? []) {
      if (!r) return undefined;
      out.push({ status: r.status.toLowerCase(), conclusion: r.conclusion?.toLowerCase() ?? null });
    }
  }
  return out;
}

export interface MergePullRequestEffectOptions {
  readonly gh: GitHubClient;
  readonly repo: string;
  readonly pullNumber: number;
  readonly expectedHeadOid: string;
  readonly warn?: (msg: string, data?: Record<string, unknown>) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly delays?: readonly number[];
  readonly jitterMs?: number;
  readonly random?: () => number;
}

/**
 * Effect workflow for `githubPort(...).mergePullRequest`: retries transient 405/409
 * base-branch/merge-in-progress races using `Schedule` and Effect `Clock` (or injected `sleep`),
 * preserving exact GitHub wire behavior and error identity.
 */
export function mergePullRequestEffect(
  options: MergePullRequestEffectOptions,
): Effect.Effect<"merged" | "conflict" | "unprocessable", unknown> {
  const {
    gh,
    repo,
    pullNumber,
    expectedHeadOid,
    warn = () => {},
    sleep,
    delays = DIRECT_MERGE_RETRY_DELAYS_MS,
    jitterMs = DIRECT_MERGE_RETRY_JITTER_MS,
    random = Math.random,
  } = options;

  const attempt = Effect.tryPromise({
    try: () => gh.request<{ merged?: boolean; message?: string }>(
      "PUT",
      `/repos/${repo}/pulls/${pullNumber}/merge`,
      {
        body: { merge_method: "squash", sha: expectedHeadOid },
        allow: [405, 409, 422],
      },
    ),
    catch: (e) => e,
  }).pipe(
    Effect.flatMap((res) => {
      if (res.status === 200 && res.data?.merged) return Effect.succeed("merged" as const);
      const msg = typeof res.data?.message === "string" ? res.data.message : "";
      const transientRace = (res.status === 405 || res.status === 409)
        && DIRECT_MERGE_TRANSIENT_RACE_RE.test(msg);
      if (transientRace) return Effect.fail(new DirectMergeTransientRace(res.status, msg));
      warn("merge-queue.direct-merge-rejected", { pr: pullNumber, status: res.status, message: msg.slice(0, 200) });
      return Effect.succeed(res.status === 409 ? "conflict" as const : "unprocessable" as const);
    }),
  );

  const policy = Schedule.recurs(delays.length).pipe(
    Schedule.while(({ input, output }) =>
      input instanceof DirectMergeTransientRace && delays[output] !== undefined,
    ),
    Schedule.tap(({ output }) =>
      retryDelay(delays[output]! + Math.floor(random() * jitterMs), sleep),
    ),
  );

  return attempt.pipe(
    Effect.retry(policy),
    Effect.catchIf(
      (e): e is DirectMergeTransientRace => e instanceof DirectMergeTransientRace,
      (e) => Effect.sync(() => {
        warn("merge-queue.direct-merge-rejected", { pr: pullNumber, status: e.status, message: e.message.slice(0, 200) });
        return "conflict" as const;
      }),
    ),
  );
}

/** Effect workflow for paginated check-run reads (up to `MAX_CHECK_RUN_PAGES` pages of 100). */
export const listCheckRunsForRefEffect = Effect.fnUntraced(function* (
  gh: GitHubClient,
  repo: string,
  ref: string,
  q: { check_name?: string },
): Effect.fn.Return<CheckRun[], unknown> {
  const runs: CheckRun[] = [];
  let total = 0;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page++) {
    const res = yield* Effect.tryPromise({
      try: () => gh.request<{ total_count?: number; check_runs: CheckRun[] }>(
        "GET",
        `/repos/${repo}/commits/${ref}/check-runs`,
        { query: { check_name: q.check_name, per_page: 100, page } },
      ),
      catch: (e) => e,
    });
    const batch = res.data.check_runs ?? [];
    total = Math.max(total, res.data.total_count ?? batch.length);
    runs.push(...batch);
    if (batch.length < 100 || runs.length >= total) break;
  }
  if (total > runs.length) {
    return yield* Effect.fail(new CheckRunsTruncatedError(runs.length, total));
  }
  return runs;
});

/** GraphQL `timelineItems(last:)` limit needed to enforce `removalHold`'s cumulative `maxRemovals * 3` ceiling. */
export function queueRemovalHistoryLimit(maxQueueRemovals = 2): number {
  return Math.min(100, Math.max(10, maxQueueRemovals * 3));
}

/** MergeQueueGithubPort over the shared GitHubClient. */
export function githubPort(
  gh: GitHubClient,
  repo: string,
  warn: (msg: string, data?: Record<string, unknown>) => void = () => {},
  sleep?: (ms: number) => Promise<void>,
  maxQueueRemovals = 2,
): MergeQueueGithubPort {
  const [owner, name] = repo.split("/");
  const historyLimit = queueRemovalHistoryLimit(maxQueueRemovals);
  // Reading checks through GraphQL may need a permission the token lacks. Without them the listing still names
  // every open PR, and the handler reads each gate over REST as before.
  let withGate = true;
  return {
    listOpenPulls: (q) => runHttpClient(Effect.gen(function* () {
      type Page = { repository: { pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (OpenPullNode | null)[] | null } | null } | null } | undefined;
      // When recordFiles is enabled (handOffRecordsToTrain), decouple missing-gate detection from ciMergeGroupRuns
      // so the listing retains page size 50 and full checkRuns(first: 10) for shrincs-gate without tripping GraphQL
      // RESOURCE_LIMITS_EXCEEDED; non-record candidates still verify ciMergeGroup over REST in consider().
      const ciGate = Boolean(q.ciMergeGroupCheck) && !q.recordFiles;
      let usedCiGate = withGate && ciGate;
      const read = (gateEnabled = withGate, ciGateEnabled = ciGate) => Effect.tryPromise({
        try: () => {
          usedCiGate = gateEnabled && ciGateEnabled;
          const maxWithChecks = ciGateEnabled ? 20 : 50;
          return gh.graphql<Page>(openPullsQuery(gateEnabled, ciGateEnabled, Boolean(q.recordFiles)), {
            owner, name, base: q.base, first: gateEnabled ? Math.min(q.first, maxWithChecks) : q.first, after: q.after ?? null,
            ...(gateEnabled ? { gate: q.gateCheckName, ...(ciGateEnabled ? { ciGate: q.ciMergeGroupCheck } : {}) } : {}),
          });
        },
        catch: (e) => e,
      });
      const fallbackWithoutGate = (e: GitHubError) => {
        // A transient GraphQL resource ceiling falls back for this page only; permission refusals latch `withGate = false`.
        const resourceLimit = typeof e.detail === "string" && e.detail.includes("RESOURCE_LIMITS_EXCEEDED");
        if (!resourceLimit) withGate = false;
        warn("merge-queue.listing-without-gate", { detail: e.detail });
        return read(false, false);
      };
      const page = yield* read().pipe(
        Effect.catchIf(
          (e): e is GitHubError => withGate && e instanceof GitHubError && e.status === 200,
          (e) => {
            const resourceLimit = typeof e.detail === "string" && e.detail.includes("RESOURCE_LIMITS_EXCEEDED");
            if (ciGate && resourceLimit) {
              // Drop only the optional ciRuns alias first so gateRuns and page size 50 survive RESOURCE_LIMITS_EXCEEDED.
              warn("merge-queue.listing-without-ci-gate", { detail: e.detail });
              return read(true, false).pipe(
                Effect.catchIf(
                  (e2): e2 is GitHubError => e2 instanceof GitHubError && e2.status === 200,
                  fallbackWithoutGate,
                ),
              );
            }
            return fallbackWithoutGate(e);
          },
        ),
      );
      // GraphQL can answer 200 with `{}` (no data, no errors) under load; guard before reading repository.
      const pullRequests = page?.repository?.pullRequests;
      if (!pullRequests) return yield* Effect.fail(new Error(`merge-queue: repository ${repo} not found`));
      const pageInfo = pullRequests.pageInfo ?? { hasNextPage: false, endCursor: null };
      const nodes = (pullRequests.nodes ?? []).filter((n): n is OpenPullNode => n !== null && typeof n === "object");
      return {
        pulls: nodes.map((n) => ({
          number: n.number, node_id: n.id, draft: n.isDraft, head: { sha: n.headRefOid, ref: n.headRefName }, base: { ref: n.baseRefName },
          labels: (n.labels?.nodes ?? []).filter((l): l is { name: string } => l !== null && l !== undefined).map((l) => ({ name: l.name })),
          queued: !!n.mergeQueueEntry,
          removed: (n.timelineItems?.nodes ?? []).filter((e): e is { createdAt: string; reason?: string | null } => e !== null && e !== undefined).map((e) => ({ at: e.createdAt, reason: e.reason ?? null })),
          updated_at: n.updatedAt, gateRuns: gateRuns(n),
          ...(usedCiGate ? { ciMergeGroupRuns: ciMergeGroupRuns(n) } : {}),
          ...(n.files && n.changedFiles !== undefined && (n.files.nodes ?? []).filter((f) => f !== null && f !== undefined).length === n.changedFiles
            ? { files: (n.files.nodes ?? []).filter((f): f is { path: string; changeType: string } => f !== null && f !== undefined).map((f) => ({ filename: f.path, status: f.changeType === "ADDED" ? "added" : f.changeType.toLowerCase() })) } : {}),
        })),
        next: pageInfo.hasNextPage && pageInfo.endCursor ? pageInfo.endCursor : undefined,
      };
    })),
    listOpenPullNumbers: async (sha) => (await gh.listCommitPulls(sha)).filter((p) => p.state === "open").map((p) => p.number),
    getPull: async (n) => {
      const p = (await gh.getPr(n)) as unknown as RawPull;
      return { ...summary(p), state: p.state ?? "open", mergeable: p.mergeable ?? null, mergeable_state: p.mergeable_state ?? "unknown", changed_files: p.changed_files };
    },
    listPullFiles: async (n) => (await gh.listPrFiles(n)).map((f) => ({ filename: f.filename, previous_filename: f.previous_filename, status: f.status })),
    listCheckRunsForRef: (ref, q) => runHttpClient(listCheckRunsForRefEffect(gh, repo, ref, q)),
    getQueueHistory: async (id) => {
      const query = `query($id: ID!) { node(id: $id) { ... on PullRequest {
        mergeQueueEntry { state }
        timelineItems(last: ${historyLimit}, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
        }
      } } }`;
      type History = { mergeQueueEntry: { state: string } | null; timelineItems: { nodes: ({ createdAt: string; reason?: string | null } | null)[] } | null };
      const data = await gh.graphql<{ node: History | null } | undefined>(query, { id });
      const node = data?.node;
      return node ? {
        queued: !!node.mergeQueueEntry,
        removed: (node.timelineItems?.nodes ?? []).filter((e): e is { createdAt: string; reason?: string | null } => e !== null && e !== undefined).map((e) => ({ at: e.createdAt, reason: e.reason ?? null })),
      } : null;
    },
    listQueueGroups: async (q) => {
      type Page = { repository: { mergeQueue: { entries: { totalCount?: number; nodes: (QueueGroupNode | null)[] | null } } | null } | null } | undefined;
      const page = await gh.graphql<Page>(QUEUE_GROUPS_QUERY, { owner, name, base: q.base, gate: q.gateCheckName, first: q.first });
      const groups: QueueGroup[] & { totalCount?: number } = [];
      const entries = page?.repository?.mergeQueue?.entries;
      const totalCount = entries?.totalCount;
      if (typeof totalCount === "number" && Number.isInteger(totalCount) && totalCount >= 0) groups.totalCount = totalCount;
      for (const n of entries?.nodes ?? []) {
        if (!n?.pullRequest || !n.headCommit || !n.baseCommit) continue;
        const suites = n.headCommit.checkSuites;
        const suiteNodes = (suites?.nodes ?? []).filter((s): s is NonNullable<typeof s> => s !== null && s !== undefined);
        // More suites than one page, or unreadable runs: unknown, never "missing".
        const readable = !!suites && !suites.pageInfo.hasNextPage && suiteNodes.length === (suites.nodes?.length ?? 0) && suiteNodes.every((s) => !!s.checkRuns);
        const gate = readable ? suiteNodes.some((s) => s.app?.slug === q.gateAppSlug && (s.checkRuns?.totalCount ?? 0) > 0) : undefined;
        // The commit's own date is the pull request's, not the group's. The first check suite on the group commit
        // appears when GitHub asks for checks, which is when hygiene was asked too. No suite yet: too new to judge.
        const first = suiteNodes.map((s) => s.createdAt).filter((x): x is string => typeof x === "string").sort()[0];
        if (!first) continue;
        groups.push({ number: n.pullRequest.number, head_sha: n.headCommit.oid, base_sha: n.baseCommit.oid, created_at: first, gate });
      }
      return groups;
    },
    enqueuePullRequest: (i) => runHttpClient(Effect.tryPromise({
      try: () => gh.enqueuePullRequest(i.pullRequestId, i.expectedHeadOid),
      catch: (e) => e,
    }).pipe(
      Effect.flatMap((entry) => entry.state
        ? Effect.succeed("enqueued" as const)
        : Effect.fail(new Error("merge-queue: enqueuePullRequest returned no queue entry"))),
      Effect.catchIf(
        (e): e is GitHubError => e instanceof GitHubError && e.status === 200 && e.graphqlType === "UNPROCESSABLE",
        (e) => Effect.sync(() => {
          warn("merge-queue.enqueue-unprocessable-detail", {
            pullRequestId: i.pullRequestId,
            head_sha: i.expectedHeadOid,
            detail: e.detail?.slice(0, 300),
          });
          return "unprocessable" as const;
        }),
      ),
    )),
    mergePullRequest: (i) => runHttpClient(mergePullRequestEffect({
      gh,
      repo,
      pullNumber: i.pullNumber,
      expectedHeadOid: i.expectedHeadOid,
      warn,
      sleep,
    })),
  };
}

/**
 * The `merge_group.checks_requested` event GitHub sent for this group, rebuilt for hygiene. Hygiene takes the PRs of
 * the group from `head_ref` and from the commits between `base_sha` and `head_sha`, and reads everything else itself.
 */
export function groupGateEvent(g: QueueGroup, baseRef: string, repo: string): NormalizedEvent {
  return {
    kind: "merge_group.checks_requested", delivery: `merge-queue-gate-${g.head_sha}`, repo, sender: { id: null, login: null },
    merge_group: { head_sha: g.head_sha, head_ref: `refs/heads/gh-readonly-queue/${baseRef}/pr-${g.number}-${g.base_sha}`, base_sha: g.base_sha, base_ref: `refs/heads/${baseRef}` },
  };
}

/**
 * Rebuilt `pull_request.synchronize` event for an open PR whose initial hygiene webhook was missed.
 * Hygiene reads all authoritative PR details from GitHub.
 */
export function prGateEvent(p: OpenPull, repo: string): NormalizedEvent {
  return {
    kind: "pull_request.synchronize", delivery: `merge-queue-pr-gate-${p.head.sha}`, repo, sender: { id: null, login: null },
    pr: {
      number: p.number, head_sha: p.head.sha, base_ref: p.base.ref, head_ref: p.head.ref, head_repo: null,
      title: "", author_id: 0, author_login: "", state: "open", merged: false, merge_commit_sha: null,
    },
  };
}

export interface MergeQueuePorts {
  invoker: FunctionInvoker;
  store?: Pick<ObjectStore, "get" | "put">;
  tokens?: TokenSource;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
}

/** Effect workflow for `makeMergeQueueHandler`, using Effect `Clock` for policy TTL and core rate-limit deferral. */
export function makeMergeQueueHandlerEffect(env: Record<string, string | undefined>, ports: MergeQueuePorts) {
  const e = readEnv(REQUIRED_ENV, ["GITHUB_API_BASE"] as const, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const config = configFromEnv({ ...env, CONTENT_REPO: e.CONTENT_REPO });
  const log = ports.logger ?? makeLogger({ fn: "merge-queue" });
  const tokens = ports.tokens ?? new BrokerTokenSource(ports.invoker, e.BROKER_FUNCTION_NAME);
  // Gate backstop (ADR 5034): only when the deployment names the hygiene function and lets this role invoke it.
  const hygiene = env.HYGIENE_FUNCTION_NAME;
  const requestGroupGate = hygiene ? (g: QueueGroup) => ports.invoker.invokeAsync(hygiene, groupGateEvent(g, config.baseRef, e.CONTENT_REPO)) : undefined;
  const requestPrGate = hygiene ? (p: OpenPull) => ports.invoker.invokeAsync(hygiene, prGateEvent(p, e.CONTENT_REPO)) : undefined;
  const cursorBucket = env.SCAN_CURSOR_BUCKET || env.QUEUE_CI_BUCKET;
  const cursorStore = cursorBucket ? (ports.store ?? new S3ObjectStore()) : undefined;
  let nextScanCursor: string | undefined;
  const scanCursor = {
    cycle: 0,
    get: () => nextScanCursor,
    set: (cursor: string | undefined) => {
      nextScanCursor = cursor;
    },
    ...(cursorBucket && cursorStore ? {
      load: (): Promise<ScanCursorState | undefined> => Effect.runPromise(Effect.gen(function* () {
        const raw = yield* Effect.tryPromise({
          try: () => cursorStore.get(cursorBucket, SCAN_CURSOR_KEY),
          catch: (err) => err,
        });
        if (!raw) return undefined;
        const parsed = yield* Effect.try({
          try: () => JSON.parse(raw.toString("utf8")) as { cursor?: unknown; cycle?: unknown },
          catch: (err) => err,
        });
        const cursor = typeof parsed?.cursor === "string" && parsed.cursor.length > 0 ? parsed.cursor : undefined;
        const cycle = typeof parsed?.cycle === "number" && Number.isSafeInteger(parsed.cycle) && parsed.cycle >= 0 ? parsed.cycle : 0;
        nextScanCursor = cursor;
        scanCursor.cycle = cycle;
        return { ...(cursor !== undefined ? { cursor } : {}), cycle };
      }).pipe(
        Effect.catch((err) => Effect.sync(() => {
          log.warn("merge-queue.scan-cursor-load-failed", { error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
          return undefined;
        })),
      )),
      save: (state: ScanCursorState): Promise<void> => Effect.runPromise(Effect.tryPromise({
        try: () => cursorStore.put(cursorBucket, SCAN_CURSOR_KEY, JSON.stringify(state), { contentType: "application/json" }),
        catch: (err) => err,
      }).pipe(
        Effect.catch((err) => Effect.sync(() => {
          log.warn("merge-queue.scan-cursor-save-failed", { error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
        })),
      )),
    } : {}),
  };
  // Missing or unreadable: undefined (an empty map), so every gate-missing head is asked as if never asked.
  const prGateBackoff = cursorBucket && cursorStore ? {
    load: (): Promise<PrGateBackoffState | undefined> => Effect.runPromise(Effect.gen(function* () {
      const raw = yield* Effect.tryPromise({ try: () => cursorStore.get(cursorBucket, PR_GATE_BACKOFF_KEY), catch: (err) => err });
      if (!raw) return undefined;
      const parsed = yield* Effect.try({ try: () => JSON.parse(raw.toString("utf8")) as unknown, catch: (err) => err });
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return yield* Effect.fail(new Error("pr-gate backoff state is not an object"));
      return parsed as PrGateBackoffState;
    }).pipe(
      Effect.catch((err) => Effect.sync(() => {
        log.warn("merge-queue.pr-gate-backoff-load-failed", { error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) });
        return undefined;
      })),
    )),
    save: (state: PrGateBackoffState): Promise<void> => Effect.runPromise(Effect.tryPromise({
      try: () => cursorStore.put(cursorBucket, PR_GATE_BACKOFF_KEY, JSON.stringify(state), { contentType: "application/json" }),
      catch: (err) => err,
    }).pipe(
      Effect.catch((err) => Effect.sync(() => {
        log.warn("merge-queue.pr-gate-backoff-save-failed", { error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) });
      })),
    )),
  } : undefined;
  let cachedPolicy: { at: number; globs: string[] } | undefined;
  const loadPlatformGlobs = Effect.fnUntraced(function* (gh: GitHubClient) {
    const now = yield* Clock.currentTimeMillis;
    if (cachedPolicy && now - cachedPolicy.at < POLICY_CACHE_MS) {
      return { baseMissing: false as const, globs: cachedPolicy.globs };
    }
    const text = yield* Effect.tryPromise({
      try: () => gh.getFileContent(config.baseRef, "policy/paths.yaml"),
      catch: (err) => err,
    });
    // A missing policy file (or base) reads as undefined; one extra call tells "no main yet" apart (ADR 5062).
    if (text === undefined) {
      const exists = yield* Effect.tryPromise({
        try: () => gh.branchExists(config.baseRef),
        catch: (err) => err,
      });
      if (!exists) {
        log.warn("merge-queue.base-missing", { branch: config.baseRef, github_calls: gh.used });
        return { baseMissing: true as const };
      }
    }
    const platform = yield* Effect.try({
      try: () => (text ? (parseYaml(text) as { platform?: unknown }).platform : undefined),
      catch: (err) => err,
    });
    // Fail closed: without a readable platform list every path counts as platform, so nothing is enqueued.
    const globs = Array.isArray(platform) && platform.every((g) => typeof g === "string") ? (platform as string[]) : ["**"];
    if (text !== undefined) cachedPolicy = { at: now, globs };
    return { baseMissing: false as const, globs };
  });
  const run = Effect.fnUntraced(function* (
    event: MergeQueueEvent,
    gh: GitHubClient,
    onRateLimited: (err: { waitMs: number; exhaustedResource?: string }) => void,
  ): Effect.fn.Return<MergeQueueResult, unknown> {
    const loaded = yield* loadPlatformGlobs(gh);
    if (loaded.baseMissing) {
      return { enqueued: [], skipped: {}, calls: gh.used, truncated: false, base_missing: true } satisfies MergeQueueResult;
    }
    const policy = { paths: { platform: loaded.globs } } as unknown as Policy;
    const queue = new MergeQueue({
      config,
      github: githubPort(gh, e.CONTENT_REPO, (m, d) => log.warn(m, d), ports.sleep, config.maxQueueRemovals),
      isPlatformPath: (p) => isPlatformPath(p, policy),
      log: (m, d) => log.info(m, d),
      sleep: ports.sleep,
      requestGroupGate,
      requestPrGate,
      scanCursor,
      ...(prGateBackoff ? { prGateBackoff } : {}),
      onRateLimited,
    });
    return yield* queue.runEffect(event ?? {});
  });
  // Every admission needs REST reads. Coalesce webhook hints into the existing scheduled
  // scan only on confirmed core exhaustion. Never suppress the scan or its GraphQL gate backstop.
  let coreResetAt = 0;
  return Effect.fnUntraced(function* (event: MergeQueueEvent): Effect.fn.Return<MergeQueueResult, unknown> {
    const failedOrForeignGate = event?.kind === "check_run.completed" &&
      (event.check?.conclusion !== "success" || event.check.app_slug !== config.gateAppSlug);
    if ((event?.repo && event.repo !== e.CONTENT_REPO) || event?.kind === "merge_group.destroyed" || failedOrForeignGate) {
      return { enqueued: [], skipped: {}, calls: 0, truncated: false };
    }
    const now = yield* Clock.currentTimeMillis;
    if (event?.kind && now < coreResetAt) {
      log.info("merge-queue.deferred", { kind: event.kind, reset_at_ms: coreResetAt, github_calls: 0 });
      return { enqueued: [], skipped: {}, calls: 0, truncated: true };
    }
    // The policy read and slack for retries; the handler enforces maxApiCalls itself.
    const gh = new GitHubClient({ tokens, repo: e.CONTENT_REPO, baseUrl: e.GITHUB_API_BASE, fetch: ports.fetch, sleep: ports.sleep, budget: config.maxApiCalls + 10 });
    let caughtCoreWaitMs: number | undefined;
    const noteCoreExhaustion = (failedAt: number, waitMs: number) => {
      coreResetAt = failedAt + Math.min(waitMs, MAX_CORE_DEFER_MS);
      log.warn("merge-queue.core-exhausted", { reset_at_ms: coreResetAt, github_calls: gh.used });
    };
    const r = yield* run(event, gh, (err) => {
      if (err.exhaustedResource === "core" && Number.isFinite(err.waitMs)) caughtCoreWaitMs = err.waitMs;
    }).pipe(
      Effect.tapError((error) => {
        if (error instanceof RateLimitedError && error.exhaustedResource === "core" && Number.isFinite(error.waitMs)) {
          return Clock.currentTimeMillis.pipe(
            Effect.tap((failedAt) => Effect.sync(() => noteCoreExhaustion(failedAt, error.waitMs))),
            Effect.asVoid,
          );
        }
        return Effect.void;
      }),
    );
    if (caughtCoreWaitMs !== undefined) {
      noteCoreExhaustion(yield* Clock.currentTimeMillis, caughtCoreWaitMs);
    }
    log.info("merge-queue.done", { enqueued: r.enqueued, ...(r.merged?.length ? { merged: r.merged } : {}), skipped: r.skipped, calls: r.calls, truncated: r.truncated, github_calls: gh.used });
    return r;
  });
}

export function makeMergeQueueHandler(env: Record<string, string | undefined>, ports: MergeQueuePorts) {
  const handleEffect = makeMergeQueueHandlerEffect(env, ports);
  return (event: MergeQueueEvent): Promise<MergeQueueResult> => runHttpClient(handleEffect(event));
}

let cached: ReturnType<typeof makeMergeQueueHandler> | undefined;

export async function handler(event: MergeQueueEvent) {
  cached ??= makeMergeQueueHandler(process.env, { invoker: new LambdaInvoker() });
  return cached(event);
}
