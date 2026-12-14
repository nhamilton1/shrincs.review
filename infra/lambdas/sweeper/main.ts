// Lambda entrypoint for `sweeper` (Node 22, ESM; daily, re-invoked hourly until the day's sweep is done).
// GitHub calls use BROKER_FUNCTION_NAME (a broker with pull_requests/issues/discussions write, checks/contents
// read; ADR 5036). Records at main come from the tarball, unpacked to /tmp with the lib's bounded extractor.
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import { loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { DEFAULT_REPO, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { BaseBranchMissingError, GitHubClient } from "../lib/github.ts";
import type { FetchLike, FunctionInvoker, ObjectStore, SecretStore, TokenSource } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { extractTarGz } from "../lib/tar.ts";
import { Sweeper, type SweepResult } from "./handler.ts";
import type { SweepCheckRun, SweepDiscussion, SweepPull, SweeperConfig, SweeperGithubPort } from "./ports.ts";

export const REQUIRED_ENV = [
  "AWS_REGION",
  "CONTENT_REPO",
  "TASK_API_BASE",
  "INTERNAL_HMAC_SECRET_ARN",
  "BROKER_FUNCTION_NAME", // a broker with pull_requests/issues/discussions write + checks read (ADR 5036)
  "CHECKPOINT_BUCKET",
] as const;
export const OPTIONAL_ENV = ["GITHUB_API_BASE", "DEFAULT_BRANCH", "CHECKPOINT_KEY"] as const;

export function configFromEnv(env: Record<string, string | undefined>): SweeperConfig & { checkpointKey: string } {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`sweeper: missing env ${missing.join(", ")}`);
  const int = (k: string, d: number) => {
    const n = Number(env[k] ?? d);
    if (!Number.isInteger(n) || n < 1) throw new Error(`sweeper: ${k} must be a positive integer`);
    return n;
  };
  return {
    gateCheckName: env.GATE_CHECK_NAME ?? "shrincs-gate",
    gateAppSlug: env.GATE_APP_SLUG ?? "shrincs-review-bot",
    findingsCategory: env.FINDINGS_CATEGORY ?? "findings",
    staleWarnDays: int("STALE_WARN_DAYS", 3),
    staleCloseDays: int("STALE_CLOSE_DAYS", 7),
    conflictCloseDays: int("CONFLICT_CLOSE_DAYS", 3),
    pageSize: int("PAGE_SIZE", 50),
    maxApiCalls: int("MAX_API_CALLS_PER_RUN", 400),
    checkpointKey: env.CHECKPOINT_KEY ?? "sweeper/state.json",
  };
}

/** SweeperGithubPort over the shared GitHubClient (REST + GraphQL for Discussions). */
export function githubPort(gh: GitHubClient, repo: string): SweeperGithubPort {
  const [owner, name] = repo.split("/") as [string, string];
  let categories: Map<string, string> | undefined;
  const labelIds = new Map<string, string>();
  const repoId = { value: undefined as string | undefined };
  const categoryId = async (slug: string) => {
    if (!categories) {
      const d = await gh.graphql<{ repository: { id: string; discussionCategories: { nodes: { id: string; slug: string }[] } } }>(
        "query($o: String!, $n: String!) { repository(owner: $o, name: $n) { id discussionCategories(first: 50) { nodes { id slug } } } }", { o: owner, n: name });
      repoId.value = d.repository.id;
      categories = new Map(d.repository.discussionCategories.nodes.map((c) => [c.slug, c.id]));
    }
    return categories.get(slug);
  };
  const ids = async (names: string[]) => {
    const out: string[] = [];
    for (const l of names) {
      let id = labelIds.get(l);
      if (!id) {
        const d = await gh.graphql<{ repository: { label: { id: string } | null } }>("query($o: String!, $n: String!, $l: String!) { repository(owner: $o, name: $n) { label(name: $l) { id } } }", { o: owner, n: name, l });
        id = d.repository.label?.id;
        if (id) labelIds.set(l, id);
      }
      if (id) out.push(id); // a label missing from the repo is skipped, never created
    }
    return out;
  };
  return {
    listPulls: async (q) => (await gh.request<SweepPull[]>("GET", `/repos/${repo}/pulls`, { query: { state: q.state, per_page: q.per_page, page: q.page, sort: "created", direction: "asc" } })).data
      .map((p) => ({ number: p.number, draft: p.draft === true, head: { sha: p.head.sha, ref: p.head.ref }, labels: (p.labels ?? []).map((l) => ({ name: l.name })) })),
    getPull: async (n) => {
      const p = (await gh.getPr(n)) as unknown as { mergeable?: boolean | null; mergeable_state?: string };
      return { mergeable: p.mergeable ?? null, mergeable_state: p.mergeable_state ?? "unknown" };
    },
    listCheckRunsForRef: async (ref, q) => (await gh.request<{ check_runs: SweepCheckRun[] }>("GET", `/repos/${repo}/commits/${ref}/check-runs`, { query: { check_name: q.check_name, per_page: 100 } })).data.check_runs ?? [],
    addLabels: (n, ls) => gh.addLabels(n, ls),
    removeLabel: (n, l) => gh.removeLabel(n, l),
    closePull: (n) => gh.closePr(n),
    listDiscussions: async (q) => {
      const cat = await categoryId(q.category);
      if (!cat) return { nodes: [], hasNextPage: false };
      const d = await gh.graphql<{ repository: { discussions: { nodes: { id: string; number: number; title: string; labels: { nodes: { name: string }[] } }[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } } } }>(
        "query($o: String!, $n: String!, $c: ID!, $f: Int!, $a: String) { repository(owner: $o, name: $n) { discussions(categoryId: $c, first: $f, after: $a) { nodes { id number title labels(first: 50) { nodes { name } } } pageInfo { endCursor hasNextPage } } } }",
        { o: owner, n: name, c: cat, f: q.first, a: q.after ?? null });
      const ds = d.repository.discussions;
      const nodes: SweepDiscussion[] = ds.nodes.map((x) => ({ id: x.id, number: x.number, title: x.title, labels: x.labels.nodes.map((l) => l.name) }));
      return { nodes, hasNextPage: ds.pageInfo.hasNextPage, ...(ds.pageInfo.endCursor ? { endCursor: ds.pageInfo.endCursor } : {}) };
    },
    addLabelsToLabelable: async (id, names) => {
      const l = await ids(names);
      if (l.length) await gh.graphql("mutation($id: ID!, $l: [ID!]!) { addLabelsToLabelable(input: {labelableId: $id, labelIds: $l}) { clientMutationId } }", { id, l });
    },
    removeLabelsFromLabelable: async (id, names) => {
      const l = await ids(names);
      if (l.length) await gh.graphql("mutation($id: ID!, $l: [ID!]!) { removeLabelsFromLabelable(input: {labelableId: $id, labelIds: $l}) { clientMutationId } }", { id, l });
    },
  };
}

export interface SweeperPorts {
  secrets: SecretStore;
  invoker: FunctionInvoker;
  store: ObjectStore;
  tokens?: TokenSource;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  logger?: Logger;
  scratchDir?: string;
}

export interface LambdaContext {
  getRemainingTimeInMillis?: () => number;
}

function loadMainArchive(gh: GitHubClient, sha: string, scratchDir?: string) {
  const dir = join(scratchDir ?? tmpdir(), `sweeper-${sha}-${randomUUID()}`);
  const readArchive = Effect.gen(function* () {
    const archive = yield* Effect.tryPromise({ try: () => gh.downloadArchive(sha), catch: (e) => e });
    yield* Effect.tryPromise({ try: () => extractTarGz(archive.body, dir), catch: (e) => e });
    const issues: Issue[] = []; // malformed records are skipped, not fatal (CI rejects them at PR time)
    return yield* Effect.try({
      try: () => ({ sha, repo: loadRepo(dir, issues), policy: loadPolicy(dir) }),
      catch: (e) => e,
    });
  });
  // Propagate the read's Exit only after removal succeeds: a cleanup error wins as in JS finally.
  return Effect.acquireUseRelease(
    Effect.try({ try: () => mkdirSync(dir, { recursive: true }), catch: (e) => e }),
    () => Effect.exit(readArchive),
    () => Effect.try({ try: () => rmSync(dir, { recursive: true, force: true }), catch: (e) => e }),
  ).pipe(Effect.flatten);
}

export function makeSweeperHandler(env: Record<string, string | undefined>, ports: SweeperPorts) {
  const e = readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const config = configFromEnv({ ...env, CONTENT_REPO: e.CONTENT_REPO });
  const log = ports.logger ?? makeLogger({ fn: "sweeper" });
  const now = ports.now ?? (() => new Date());
  const tokens = ports.tokens ?? new BrokerTokenSource(ports.invoker, e.BROKER_FUNCTION_NAME);
  const api = new TaskApiClient({ base: e.TASK_API_BASE, secret: () => ports.secrets.getString(e.INTERNAL_HMAC_SECRET_ARN), fetch: ports.fetch, sleep: ports.sleep, now });
  const branch = e.DEFAULT_BRANCH ?? "main";

  return async (_event?: unknown, context?: LambdaContext) => {
    // The sweeper counts its own calls; the client budget adds room for the main tarball and GraphQL lookups.
    const gh = new GitHubClient({ tokens, repo: e.CONTENT_REPO, baseUrl: e.GITHUB_API_BASE, fetch: ports.fetch, sleep: ports.sleep, budget: config.maxApiCalls + 60 });
    const started = Date.now();
    const sweeper = new Sweeper({
      config,
      github: githubPort(gh, e.CONTENT_REPO),
      loadMain: async () => {
        const sha = await gh.getBranchSha(branch); // BaseBranchMissingError until main exists (ADR 5062)
        return Effect.runPromise(loadMainArchive(gh, sha, ports.scratchDir));
      },
      state: {
        getObject: async () => (await ports.store.get(e.CHECKPOINT_BUCKET, config.checkpointKey))?.toString("utf8"),
        putObject: (b) => ports.store.put(e.CHECKPOINT_BUCKET, config.checkpointKey, b, { contentType: "application/json" }),
      },
      postEvent: async (ev) => void (await api.postEvent(ev, `sweeper-${String(ev.type).replace(/[^a-z]/g, "")}-${String(ev.pr)}-${now().toISOString().slice(0, 10)}`)),
      timeLeftMs: () => context?.getRemainingTimeInMillis?.() ?? Math.max(0, 840_000 - (Date.now() - started)),
      now,
      log: (m, d) => log.info(m, d),
    });
    let r: SweepResult;
    try {
      r = await sweeper.run();
    } catch (e) {
      if (!(e instanceof BaseBranchMissingError)) throw e;
      // Expected before main is first pushed: nothing to derive from, and PRs can only target an existing base.
      // The day's state stays at its phase, so the next hourly run starts over once main exists.
      log.warn("sweeper.base-missing", { branch: e.branch, status: e.status, github_calls: gh.used });
      return { phase: "discussions", done: false, relabelled: 0, warned: [], closed: [], calls: gh.used, skipped: "base-missing" } satisfies SweepResult;
    }
    log.info("sweeper.done", { ...r, github_calls: gh.used });
    return r;
  };
}

let cached: ReturnType<typeof makeSweeperHandler> | undefined;

export async function handler(event: unknown, context?: LambdaContext) {
  cached ??= makeSweeperHandler(process.env, { secrets: new CachedSecretStore(), invoker: new LambdaInvoker(), store: new S3ObjectStore() });
  return cached(event, context);
}
