// Lambda entrypoint for `sweeper` (Node 22, ESM; daily, re-invoked hourly until the day's sweep is done).
// GitHub calls use BROKER_FUNCTION_NAME (a broker with pull_requests/issues/discussions write, checks/contents
// read; ADR 5036). Records at main come from the tarball, unpacked to /tmp with the lib's bounded extractor.
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { frontMatterCheckout, loadFindings, loadGovernance } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { DEFAULT_REPO, makeLogger, readEnv, type Logger } from "../lib/env.ts";
import { BaseBranchMissingError, GitHubClient } from "../lib/github.ts";
import { runHttpClient } from "../lib/http-attempt.ts";
import type { FetchLike, FunctionInvoker, ObjectStore, SecretStore, TokenSource } from "../lib/ports.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { extractTarGzEffect } from "../lib/tar.ts";
import { Sweeper, type SweepPullMetadata, type SweepResult } from "./handler.ts";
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
export const DEFAULT_LAMBDA_DEADLINE_MS = 600_000;
export const GITHUB_BUDGET_HEADROOM = 60;

const SWEEPER_ARCHIVE_PREFIXES = [
  "findings/",
  "policy/",
  "governance/",
] as const;

/**
 * Repository paths `sweeper` needs to derive finding outcomes (`loadFindings` + `loadGovernance` + `loadPolicy`).
 * Skips `graveyard/` (~100k files, ~1 GB), `tasks/` (~65k files, ~333 MiB) and every directory the discussions
 * sweep never reads, so extraction stays well within `sweeper`'s `/tmp` disk.
 */
export function shouldKeepSweeperPath(relPath: string): boolean {
  return SWEEPER_ARCHIVE_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

export function configFromEnv(env: Record<string, string | undefined>): SweeperConfig & { checkpointKey: string } {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`sweeper: missing env ${missing.join(", ")}`);
  const int = (k: string, d: number) => {
    const n = Number(env[k] ?? d);
    if (!Number.isInteger(n) || n < 1) throw new Error(`sweeper: ${k} must be a positive integer`);
    return n;
  };
  const pos = (k: string, d: number) => {
    const n = Number(env[k] ?? d);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`sweeper: ${k} must be a positive number`);
    return n;
  };
  return {
    gateCheckName: env.GATE_CHECK_NAME ?? "shrincs-gate",
    gateAppSlug: env.GATE_APP_SLUG ?? "shrincs-review-bot",
    findingsCategory: env.FINDINGS_CATEGORY ?? "findings",
    staleWarnDays: pos("STALE_WARN_DAYS", 3),
    staleCloseDays: pos("STALE_CLOSE_DAYS", 7),
    conflictCloseDays: pos("CONFLICT_CLOSE_DAYS", 3),
    pageSize: int("PAGE_SIZE", 50),
    maxApiCalls: int("MAX_API_CALLS_PER_RUN", 400),
    ...(env.RESWEEP_INTERVAL_MINUTES ? { resweepIntervalMinutes: pos("RESWEEP_INTERVAL_MINUTES", 45) } : {}),
    checkpointKey: env.CHECKPOINT_KEY ?? "sweeper/state.json",
  };
}

/** SweeperGithubPort over the shared GitHubClient (REST + GraphQL for Discussions). */
export function githubPort(gh: GitHubClient, repo: string): SweeperGithubPort {
  const [owner, name] = repo.split("/") as [string, string];
  let categories: Map<string, string> | undefined;
  const labelIds = new Map<string, string>();
  const repoId = { value: undefined as string | undefined };

  const categoryId = Effect.fnUntraced(function* (slug: string) {
    if (!categories) {
      const d = yield* Effect.tryPromise({
        try: () => gh.graphql<{ repository: { id: string; discussionCategories: { nodes: { id: string; slug: string }[] } } }>(
          "query($o: String!, $n: String!) { repository(owner: $o, name: $n) { id discussionCategories(first: 50) { nodes { id slug } } } }",
          { o: owner, n: name },
        ),
        catch: (error) => error,
      });
      repoId.value = d.repository.id;
      categories = new Map(d.repository.discussionCategories.nodes.map((c) => [c.slug, c.id]));
    }
    return categories.get(slug);
  });

  const resolveLabelIds = Effect.fnUntraced(function* (names: string[]) {
    const out: string[] = [];
    for (const l of names) {
      let id = labelIds.get(l);
      if (!id) {
        const d = yield* Effect.tryPromise({
          try: () => gh.graphql<{ repository: { label: { id: string } | null } }>(
            "query($o: String!, $n: String!, $l: String!) { repository(owner: $o, name: $n) { label(name: $l) { id } } }",
            { o: owner, n: name, l },
          ),
          catch: (error) => error,
        });
        id = d.repository.label?.id;
        if (id) labelIds.set(l, id);
      }
      if (id) out.push(id); // a label missing from the repo is skipped, never created
    }
    return out;
  });

  return {
    listPulls: (q) => runHttpClient(Effect.tryPromise({
      try: () => gh.request<(SweepPull & SweepPullMetadata)[]>("GET", `/repos/${repo}/pulls`, {
        query: { state: q.state, per_page: q.per_page, page: q.page, sort: "created", direction: "asc" },
      }),
      catch: (error) => error,
    }).pipe(
      Effect.map((res) => res.data.map((p) => ({
        number: p.number,
        draft: p.draft === true,
        // `isTrustedMaintainerPull` needs the author and both repositories: without them every m/* PR looks untrusted
        // and is closed as stale or conflicting.
        user: p.user ? { id: p.user.id, login: p.user.login } : null,
        head: { sha: p.head.sha, ref: p.head.ref, repo: p.head.repo ? { full_name: p.head.repo.full_name } : null },
        base: { repo: p.base?.repo ? { full_name: p.base.repo.full_name } : null },
        labels: (p.labels ?? []).map((l) => ({ name: l.name })),
      }))),
    )),
    getPull: (n) => runHttpClient(Effect.tryPromise({
      try: () => gh.getPr(n),
      catch: (error) => error,
    }).pipe(
      Effect.map((raw) => {
        const p = raw as unknown as { mergeable?: boolean | null; mergeable_state?: string };
        return { mergeable: p.mergeable ?? null, mergeable_state: p.mergeable_state ?? "unknown" };
      }),
    )),
    listCheckRunsForRef: (ref, q) => runHttpClient(Effect.tryPromise({
      try: () => gh.request<{ check_runs: SweepCheckRun[] }>(
        "GET",
        `/repos/${repo}/commits/${ref}/check-runs`,
        // `all`, not `latest`: hygiene posts a new gate run on every re-evaluation (labels, edits, reviews), and the
        // stale age counts from the first run on this head. The sweeper pages and bounds the listing itself.
        { query: { check_name: q.check_name, filter: "all", per_page: q.per_page, page: q.page } },
      ),
      catch: (error) => error,
    }).pipe(Effect.map((res) => res.data.check_runs ?? []))),
    addLabels: (n, ls) => runHttpClient(Effect.tryPromise({ try: () => gh.addLabels(n, ls), catch: (error) => error })),
    removeLabel: (n, l) => runHttpClient(Effect.tryPromise({ try: () => gh.removeLabel(n, l), catch: (error) => error })),
    closePull: (n) => runHttpClient(Effect.tryPromise({ try: () => gh.closePr(n), catch: (error) => error })),
    listDiscussions: (q) => runHttpClient(Effect.gen(function* () {
      const cat = yield* categoryId(q.category);
      if (!cat) return { nodes: [], hasNextPage: false };
      const d = yield* Effect.tryPromise({
        try: () => gh.graphql<{ repository: { discussions: { nodes: { id: string; number: number; title: string; labels: { nodes: { name: string }[] } }[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } } } }>(
          "query($o: String!, $n: String!, $c: ID!, $f: Int!, $a: String) { repository(owner: $o, name: $n) { discussions(categoryId: $c, first: $f, after: $a) { nodes { id number title labels(first: 50) { nodes { name } } } pageInfo { endCursor hasNextPage } } } }",
          { o: owner, n: name, c: cat, f: q.first, a: q.after ?? null },
        ),
        catch: (error) => error,
      });
      const ds = d.repository.discussions;
      const nodes: SweepDiscussion[] = ds.nodes.map((x) => ({ id: x.id, number: x.number, title: x.title, labels: x.labels.nodes.map((l) => l.name) }));
      return { nodes, hasNextPage: ds.pageInfo.hasNextPage, ...(ds.pageInfo.endCursor ? { endCursor: ds.pageInfo.endCursor } : {}) };
    })),
    addLabelsToLabelable: (id, names) => runHttpClient(Effect.gen(function* () {
      const l = yield* resolveLabelIds(names);
      if (l.length) {
        yield* Effect.tryPromise({
          try: () => gh.graphql("mutation($id: ID!, $l: [ID!]!) { addLabelsToLabelable(input: {labelableId: $id, labelIds: $l}) { clientMutationId } }", { id, l }),
          catch: (error) => error,
        });
      }
    })),
    removeLabelsFromLabelable: (id, names) => runHttpClient(Effect.gen(function* () {
      const l = yield* resolveLabelIds(names);
      if (l.length) {
        yield* Effect.tryPromise({
          try: () => gh.graphql("mutation($id: ID!, $l: [ID!]!) { removeLabelsFromLabelable(input: {labelableId: $id, labelIds: $l}) { clientMutationId } }", { id, l }),
          catch: (error) => error,
        });
      }
    })),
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
  /** Creates and removes the scratch tree; defaults to node:fs. */
  fs?: ScratchFs;
}

/** The node:fs calls the archive loader makes on its scratch directory. */
export interface ScratchFs {
  mkdirSync(path: string, options: { recursive: true }): unknown;
  rmSync(path: string, options: { recursive: true; force: true }): void;
  readdirSync(path: string, options: { withFileTypes: true }): ReadonlyArray<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  lstatSync(path: string): { size: number };
}

export interface LambdaContext {
  getRemainingTimeInMillis?: () => number;
}

export interface ScratchCleanup {
  /** Stale `sweeper-*` directories removed. */
  dirs: number;
  /** Total file bytes they held (best-effort; symlinks and unreadable entries count 0). */
  bytes: number;
  /** Stale directories that could not be removed (errors other than ENOENT). */
  failed: number;
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Best-effort size of a tree before removal; unreadable parts count 0 and never fail cleanup. */
function treeBytes(path: string, fs: ScratchFs): number {
  let entries: ReturnType<ScratchFs["readdirSync"]>;
  try {
    entries = fs.readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const ent of entries) {
    const p = join(path, ent.name);
    if (ent.isDirectory()) total += treeBytes(p, fs);
    else if (ent.isFile()) {
      try {
        total += fs.lstatSync(p).size;
      } catch {
        // best-effort only
      }
    }
  }
  return total;
}

/**
 * Remove `/tmp/sweeper-*` trees left by earlier invocations that were SIGKILLed at the Lambda timeout: the kill skips
 * `Effect.acquireRelease`, and on 2026-12-17 the leaked trees filled `/tmp` (ENOSPC). Runs before a new scratch tree is
 * created. Best-effort: a missing scratch root or an entry that is already gone (ENOENT) is ignored.
 */
export function cleanupLeakedScratchDirs(scratchRoot: string, fs: ScratchFs = nodeFs): ScratchCleanup {
  let entries: ReturnType<ScratchFs["readdirSync"]>;
  try {
    entries = fs.readdirSync(scratchRoot, { withFileTypes: true });
  } catch (error) {
    return { dirs: 0, bytes: 0, failed: isEnoent(error) ? 0 : 1 };
  }
  const cleaned: ScratchCleanup = { dirs: 0, bytes: 0, failed: 0 };
  for (const ent of entries) {
    if (!ent.name.startsWith("sweeper-") || !ent.isDirectory()) continue;
    const p = join(scratchRoot, ent.name);
    const bytes = treeBytes(p, fs);
    try {
      fs.rmSync(p, { recursive: true, force: true });
      cleaned.dirs++;
      cleaned.bytes += bytes;
    } catch (error) {
      if (!isEnoent(error)) cleaned.failed++;
    }
  }
  return cleaned;
}

/**
 * Findings, governance and policy from an unpacked main. Records keep only their front matter: `deriveFinding` never
 * reads bodies. On main of 2026-12-25 (~9.6k findings, ~29.5k reviews, ~290 MB of Markdown) bodies were 58% of the
 * loaded records' live heap (631 MB, 268 MB without them), and the record count grows daily.
 */
export function loadMainRecords(dir: string, issues: Issue[] = []) {
  // Malformed records are skipped, not fatal (CI rejects them at PR time).
  const files = frontMatterCheckout(dir);
  return {
    findings: loadFindings(dir, issues, undefined, undefined, files),
    governance: loadGovernance(dir, issues, files),
    policy: loadPolicy(dir),
  };
}

/**
 * Download, extract, and load records + policy for `sha` inside a scoped scratch directory.
 * Uses `Effect.acquireRelease` + `Effect.scoped` for deterministic temp-dir removal and archive
 * stream cancellation on failure or interruption; a cleanup error takes precedence as in JS `finally`.
 * First removes any `sweeper-*` trees a previous SIGKILLed invocation leaked into the scratch root.
 */
export const loadMainArchiveEffect = Effect.fn("sweeper.loadMainArchive")(
  function* (
    gh: GitHubClient,
    sha: string,
    scratchDir?: string,
    fs: ScratchFs = nodeFs,
    log?: (msg: string, data?: Record<string, unknown>) => void,
  ) {
    const root = scratchDir ?? tmpdir();
    const cleaned = cleanupLeakedScratchDirs(root, fs);
    if (cleaned.dirs > 0 || cleaned.failed > 0) log?.("sweeper.scratch_cleanup", { ...cleaned });
    const dir = join(root, `sweeper-${sha}-${randomUUID()}`);
    let cleanupFailure: { readonly error: unknown } | undefined;
    const readExit = yield* Effect.scoped(
      Effect.gen(function* () {
        const acquiredDir = yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              fs.mkdirSync(dir, { recursive: true });
              return dir;
            },
            catch: (error) => error,
          }),
          (path) => Effect.sync(() => {
            try {
              fs.rmSync(path, { recursive: true, force: true });
            } catch (error) {
              cleanupFailure = { error };
            }
          }),
        );
        const readArchive = Effect.scoped(
          Effect.gen(function* () {
            const downloadArchive = typeof gh.downloadArchiveEffect === "function"
              ? gh.downloadArchiveEffect(sha)
              : Effect.tryPromise({
                  try: () => gh.downloadArchive(sha),
                  catch: (error) => error,
                });
            const archive = yield* Effect.acquireRelease(
              downloadArchive,
              (downloaded, exit) => Effect.sync(() => {
                if (Exit.isFailure(exit)) {
                  void downloaded.body.cancel().catch(() => {});
                }
              }),
              { interruptible: true },
            );
            yield* extractTarGzEffect(archive.body, acquiredDir, undefined, shouldKeepSweeperPath);
            return yield* Effect.try({
              try: () => ({ sha, ...loadMainRecords(acquiredDir) }),
              catch: (error) => error,
            });
          }),
        );
        // Propagate the read's Exit only after removal succeeds: a cleanup error wins as in JS finally.
        return yield* Effect.exit(readArchive);
      }),
    );
    if (cleanupFailure !== undefined) {
      return yield* Effect.fail(cleanupFailure.error);
    }
    return yield* readExit;
  },
);

/** Effect workflow for `makeSweeperHandler`, using Effect `Clock` for fallback deadline and time. */
export function makeSweeperHandlerEffect(env: Record<string, string | undefined>, ports: SweeperPorts) {
  const e = readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const config = configFromEnv({ ...env, CONTENT_REPO: e.CONTENT_REPO });
  const log = ports.logger ?? makeLogger({ fn: "sweeper" });
  const tokens = ports.tokens ?? new BrokerTokenSource(ports.invoker, e.BROKER_FUNCTION_NAME);
  const branch = e.DEFAULT_BRANCH ?? "main";

  const loadMainEffect = Effect.fn("sweeper.loadMain")(function* (gh: GitHubClient) {
    const sha = yield* (typeof gh.getBranchShaEffect === "function"
      ? gh.getBranchShaEffect(branch) // BaseBranchMissingError until main exists (ADR 5062)
      : Effect.tryPromise({
          try: () => gh.getBranchSha(branch),
          catch: (error) => error,
        }));
    return yield* loadMainArchiveEffect(gh, sha, ports.scratchDir, ports.fs, (msg, data) => log.info(msg, data));
  });

  return Effect.fn("sweeper.invoke")(function* (
    _event?: unknown,
    context?: LambdaContext,
  ): Effect.fn.Return<SweepResult, unknown> {
    return yield* Clock.clockWith((clock) => Effect.gen(function* () {
      const started = clock.currentTimeMillisUnsafe();
      const invocationNow = ports.now ?? (() => new Date(clock.currentTimeMillisUnsafe()));
      const api = new TaskApiClient({
        base: e.TASK_API_BASE,
        secret: () => ports.secrets.getString(e.INTERNAL_HMAC_SECRET_ARN),
        fetch: ports.fetch,
        sleep: ports.sleep,
        now: invocationNow,
      });
      // The sweeper counts its own calls; the client budget adds room for the main tarball and GraphQL lookups.
      const gh = new GitHubClient({
        tokens,
        repo: e.CONTENT_REPO,
        baseUrl: e.GITHUB_API_BASE,
        fetch: ports.fetch,
        sleep: ports.sleep,
        budget: config.maxApiCalls + GITHUB_BUDGET_HEADROOM,
      });
      const sweeper = new Sweeper({
        config,
        github: githubPort(gh, e.CONTENT_REPO),
        loadMain: () => runHttpClient(loadMainEffect(gh)),
        state: {
          getObject: () => runHttpClient(
            Effect.tryPromise({
              try: () => ports.store.get(e.CHECKPOINT_BUCKET, config.checkpointKey),
              catch: (error) => error,
            }).pipe(Effect.map((buf) => buf?.toString("utf8"))),
          ),
          putObject: (body) => runHttpClient(
            Effect.tryPromise({
              try: () => ports.store.put(e.CHECKPOINT_BUCKET, config.checkpointKey, body, { contentType: "application/json" }),
              catch: (error) => error,
            }),
          ),
        },
        postEvent: (ev) => runHttpClient(
          Effect.tryPromise({
            try: () => api.postEvent(
              ev,
              `sweeper-${String(ev.type).replace(/[^a-z]/g, "")}-${String(ev.pr)}-${invocationNow().toISOString().slice(0, 10)}`,
            ),
            catch: (error) => error,
          }).pipe(Effect.asVoid),
        ),
        timeLeftMs: () => context?.getRemainingTimeInMillis?.() ?? Math.max(0, DEFAULT_LAMBDA_DEADLINE_MS - (clock.currentTimeMillisUnsafe() - started)),
        now: invocationNow,
        log: (m, d) => log.info(m, d),
      });

      return yield* Effect.tryPromise({
        try: () => sweeper.run(),
        catch: (error) => error,
      }).pipe(
        Effect.tap((result) => Effect.sync(() => {
          log.info("sweeper.done", { ...result, github_calls: gh.used });
        })),
        Effect.catchIf(
          (error): error is BaseBranchMissingError => error instanceof BaseBranchMissingError,
          (error) => Effect.sync(() => {
            // Expected before main is first pushed: nothing to derive from, and PRs can only target an existing base.
            // The day's state stays at its phase, so the next hourly run starts over once main exists. Each such run
            // counts as a `loadMain` attempt; after MAX_LOAD_MAIN_ATTEMPTS the day goes on to open PRs (none without main).
            log.warn("sweeper.base-missing", { branch: error.branch, status: error.status, github_calls: gh.used });
            return {
              phase: "discussions",
              done: false,
              relabelled: 0,
              warned: [],
              closed: [],
              calls: gh.used,
              skipped: "base-missing",
            } satisfies SweepResult;
          }),
        ),
      );
    }));
  });
}

export function makeSweeperHandler(env: Record<string, string | undefined>, ports: SweeperPorts) {
  const handleEffect = makeSweeperHandlerEffect(env, ports);
  return (event?: unknown, context?: LambdaContext): Promise<SweepResult> => runHttpClient(handleEffect(event, context));
}

let cached: ReturnType<typeof makeSweeperHandler> | undefined;

export async function handler(event: unknown, context?: LambdaContext) {
  cached ??= makeSweeperHandler(process.env, { secrets: new CachedSecretStore(), invoker: new LambdaInvoker(), store: new S3ObjectStore() });
  return cached(event, context);
}
