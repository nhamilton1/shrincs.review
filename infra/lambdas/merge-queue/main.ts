// Lambda entrypoint for `merge-queue` (Node 22, ESM; reserved concurrency 1). GitHub calls use an installation
// token from `broker-merge` (contents:write, pull_requests:write). The platform path list is read from
// `policy/paths.yaml` at the base branch on every run, so a policy change needs no redeploy.
import { parse as parseYaml } from "yaml";
import { isPlatformPath } from "../../../checker/src/pr.ts";
import type { Policy } from "../../../checker/src/policy.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { DEFAULT_REPO, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { GitHubClient, GitHubError, parseLink } from "../lib/github.ts";
import type { FetchLike, FunctionInvoker, TokenSource } from "../lib/ports.ts";
import { MergeQueue, type MergeQueueEvent, type MergeQueueResult } from "./handler.ts";
import type { CheckRun, MergeQueueConfig, MergeQueueGithubPort, PullDetail, PullSummary } from "./ports.ts";

export const REQUIRED_ENV = ["AWS_REGION", "CONTENT_REPO", "BROKER_FUNCTION_NAME"] as const; // broker-merge

export function configFromEnv(env: Record<string, string | undefined>): MergeQueueConfig {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`merge-queue: missing env ${missing.join(", ")}`);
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
    maxApiCalls: int("MAX_API_CALLS_PER_RUN", 120),
    pageSize: int("PAGE_SIZE", 100),
  };
}

type RawPull = PullSummary & Partial<Pick<PullDetail, "state" | "mergeable" | "mergeable_state" | "changed_files">>;

const summary = (p: RawPull): PullSummary => ({
  number: p.number, node_id: p.node_id, draft: p.draft === true, head: { sha: p.head.sha, ref: p.head.ref }, base: { ref: p.base.ref },
  labels: (p.labels ?? []).map((l) => ({ name: l.name })),
});

/** MergeQueueGithubPort over the shared GitHubClient. */
export function githubPort(gh: GitHubClient, repo: string): MergeQueueGithubPort {
  return {
    listPulls: async (q) => {
      const r = await gh.request<RawPull[]>("GET", `/repos/${repo}/pulls`, { query: { ...q, sort: "created", direction: "asc" } });
      const last = parseLink(r.headers.get("link")).last;
      const lastPage = last ? Number(new URL(last).searchParams.get("page")) : 0;
      return { pulls: r.data.map(summary), lastPage: Number.isSafeInteger(lastPage) && lastPage > 0 ? lastPage : undefined };
    },
    listOpenPullNumbers: async (sha) => (await gh.listCommitPulls(sha)).filter((p) => p.state === "open").map((p) => p.number),
    getPull: async (n) => {
      const p = (await gh.getPr(n)) as unknown as RawPull;
      return { ...summary(p), state: p.state ?? "open", mergeable: p.mergeable ?? null, mergeable_state: p.mergeable_state ?? "unknown", changed_files: p.changed_files };
    },
    listPullFiles: async (n) => (await gh.listPrFiles(n)).map((f) => ({ filename: f.filename, previous_filename: f.previous_filename })),
    listCheckRunsForRef: async (ref, q) => (await gh.request<{ check_runs: CheckRun[] }>("GET", `/repos/${repo}/commits/${ref}/check-runs`, { query: { check_name: q.check_name, per_page: 100 } })).data.check_runs ?? [],
    getQueueHistory: async (id) => {
      const query = `query($id: ID!) { node(id: $id) { ... on PullRequest {
        mergeQueueEntry { state }
        timelineItems(last: 2, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes { ... on RemovedFromMergeQueueEvent { createdAt } }
        }
      } } }`;
      type History = { mergeQueueEntry: { state: string } | null; timelineItems: { nodes: { createdAt: string }[] } };
      const { node } = await gh.graphql<{ node: History | null }>(query, { id });
      return node && { queued: !!node.mergeQueueEntry, removed: node.timelineItems.nodes.map((e) => e.createdAt) };
    },
    enqueuePullRequest: async (i) => {
      try {
        const entry = await gh.enqueuePullRequest(i.pullRequestId, i.expectedHeadOid);
        if (!entry.state) throw new Error("merge-queue: enqueuePullRequest returned no queue entry");
        return "enqueued";
      } catch (e) {
        if (e instanceof GitHubError && e.status === 200 && e.graphqlType === "UNPROCESSABLE") return "unprocessable";
        throw e;
      }
    },
  };
}

export interface MergeQueuePorts {
  invoker: FunctionInvoker;
  tokens?: TokenSource;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
}

export function makeMergeQueueHandler(env: Record<string, string | undefined>, ports: MergeQueuePorts) {
  const e = readEnv(REQUIRED_ENV, ["GITHUB_API_BASE"] as const, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const config = configFromEnv({ ...env, CONTENT_REPO: e.CONTENT_REPO });
  const log = ports.logger ?? makeLogger({ fn: "merge-queue" });
  const tokens = ports.tokens ?? new BrokerTokenSource(ports.invoker, e.BROKER_FUNCTION_NAME);
  return async (event: MergeQueueEvent) => {
    const failedOrForeignGate = event?.kind === "check_run.completed" &&
      (event.check?.conclusion !== "success" || event.check.app_slug !== config.gateAppSlug);
    if ((event?.repo && event.repo !== e.CONTENT_REPO) || event?.kind === "merge_group.destroyed" || failedOrForeignGate) {
      return { enqueued: [], skipped: {}, calls: 0, truncated: false };
    }
    // The policy read and slack for retries; the handler enforces maxApiCalls itself.
    const gh = new GitHubClient({ tokens, repo: e.CONTENT_REPO, baseUrl: e.GITHUB_API_BASE, fetch: ports.fetch, sleep: ports.sleep, budget: config.maxApiCalls + 10 });
    const text = await gh.getFileContent(config.baseRef, "policy/paths.yaml");
    // A missing policy file (or base) reads as undefined; one extra call tells "no main yet" apart (ADR 5062).
    if (text === undefined && !(await gh.branchExists(config.baseRef))) {
      log.warn("merge-queue.base-missing", { branch: config.baseRef, github_calls: gh.used });
      return { enqueued: [], skipped: {}, calls: gh.used, truncated: false, base_missing: true } satisfies MergeQueueResult;
    }
    const platform = (text ? (parseYaml(text) as { platform?: unknown }).platform : undefined);
    // Fail closed: without a readable platform list every path counts as platform, so nothing is enqueued.
    const globs = Array.isArray(platform) && platform.every((g) => typeof g === "string") ? (platform as string[]) : ["**"];
    const policy = { paths: { platform: globs } } as unknown as Policy;
    const r = await new MergeQueue({ config, github: githubPort(gh, e.CONTENT_REPO), isPlatformPath: (p) => isPlatformPath(p, policy), log: (m, d) => log.info(m, d) }).run(event ?? {});
    log.info("merge-queue.done", { enqueued: r.enqueued, skipped: r.skipped, calls: r.calls, truncated: r.truncated, github_calls: gh.used });
    return r;
  };
}

let cached: ReturnType<typeof makeMergeQueueHandler> | undefined;

export async function handler(event: MergeQueueEvent) {
  cached ??= makeMergeQueueHandler(process.env, { invoker: new LambdaInvoker() });
  return cached(event);
}
