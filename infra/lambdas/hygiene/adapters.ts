// Maps the hygiene handler's ports (handler.ts) onto lib/github.ts and lib/task-api.ts (ADR 5025).
// - Policy and the maintainer roster come from the DEFAULT BRANCH (trusted), never from the PR head.
// - The PR head tree is fetched once as a tarball and extracted to /tmp; file reads and sizes use it. `validate`
//   runs on the merge result (GitHub's test merge commit, or the merge group's commit), a second tarball. The per-PR
//   GitHub cost stays at roughly thirteen calls (01 REQ-762 hygiene share).
// - Labels are differential and never touch `triage:` or `gate:` (01 §7.4); no PR comments are ever posted.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy, type Policy } from "../../../checker/src/policy.ts";
import { validateContent } from "../../../checker/src/validate.ts";
import { FOLLOW_UP_TREE_RULES } from "../../../checker/src/follow-ups.ts";
import { RecordCache } from "../../../checker/src/record-cache.ts";
import { err, type Issue } from "../../../checker/src/issues.ts";
import type { GovernanceRoster, Tier } from "../../../checker/src/model.ts";
import type { CommitInput, PrFile } from "../../../checker/src/pr.ts";
import { BudgetExhaustedError, RateLimitedError, effectivePrAuthor, type GitHubClient, type GhPull } from "../lib/github.ts";
import { TaskApiError, type TaskApiClient } from "../lib/task-api.ts";
import { retryDelay, runHttpClient } from "../lib/http-attempt.ts";
import type { Sleep } from "../lib/ports.ts";
import { extractTarGz, safeRelative, type TarLimits } from "../lib/tar.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import type { GithubPort, PrDetails, TaskApiPort } from "./handler.ts";
import { ArchiveCheckout } from "./archive-checkout.ts";
import { queuedHead } from "./queue-head.ts";

/** Label namespaces the App may add or remove (01 §7.4). `triage:` is the orchestrator's, `gate:` maintainers'. */
export const APP_LABEL_NAMESPACES = ["kind:", "state:", "sev:", "hygiene:"];
const appLabel = (l: string) => APP_LABEL_NAMESPACES.some((p) => l.startsWith(p));
/** A GitHub login, including an App's (`name[bot]`); anything else is never sent as a query value. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

// ---------------------------------------------------------------- trusted config from the default branch

export interface TrustedConfig {
  sha: string;
  policy: Policy;
  governance: GovernanceRoster;
}

/** Policy + governance YAML from the default branch, cached for `ttlMs` per warm Lambda. */
export class TrustedConfigLoader {
  private cached: { value: TrustedConfig; at: number; blobs: Map<string, string> } | undefined;
  constructor(
    private readonly branch = "main",
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly scratch = tmpdir(),
  ) {}

  async load(gh: GitHubClient): Promise<TrustedConfig> {
    const c = this.cached;
    if (c && this.now() - c.at < this.ttlMs) return c.value;
    const sha = await gh.getBranchSha(this.branch); // BaseBranchMissingError until main exists (ADR 5062)
    if (c && c.value.sha === sha) {
      c.at = this.now();
      return c.value;
    }
    // A record-only merge advances main without changing any trusted YAML.
    const blobs = new Map<string, string>();
    const dirs = ["policy", "governance"] as const;
    const listings = await Promise.all(dirs.map(async (dir) => [dir, await gh.listDir(sha, dir)] as const));
    for (const [dir, entries] of listings) {
      // Contents API listings at the 1,000-entry limit may be truncated.
      const files = entries.filter((e) => /^[a-z0-9-]+\.ya?ml$/.test(e.name));
      if (!files.length || entries.length >= 1000) throw new Error(`incomplete trusted directory listing: ${dir}`);
      for (const e of files) {
        if (e.type !== "file" || e.path !== `${dir}/${e.name}` || blobs.has(e.path)) throw new Error(`invalid trusted entry: ${dir}`);
        blobs.set(e.path, typeof e.sha === "string" && /^[a-f0-9]{40}$/.test(e.sha) ? e.sha : "");
      }
    }
    if (c && c.blobs.size === blobs.size && [...blobs].every(([path, id]) => id && c.blobs.get(path) === id)) {
      const value = { ...c.value, sha };
      this.cached = { value, at: this.now(), blobs };
      return value;
    }
    const root = join(this.scratch, `trusted-${randomUUID()}`);
    try {
      for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
      const loaded = await Effect.runPromise(Effect.forEach([...blobs.keys()], (path) =>
        Effect.tryPromise({
          try: async () => {
            const text = await gh.getFileContent(sha, path);
            if (text === undefined) throw new Error(`missing trusted file: ${path}`);
            return [path, text] as const;
          },
          catch: (e) => e,
        }), { concurrency: 6 }));
      for (const [path, text] of loaded) writeFileSync(join(root, path), text);
      const value: TrustedConfig = { sha, policy: loadPolicy(root), governance: loadGovernance(root) };
      this.cached = { value, at: this.now(), blobs };
      return value;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------- step times

/**
 * Wall-clock milliseconds per step of one invocation, for the `hygiene.done` log line. On 2026-12-13 a gate run took
 * a median of 64 s with 12 GitHub calls, and nothing recorded where the time went. Times of one step are summed, so
 * steps that run at the same moment can add up to more than `total`. Only numbers are kept.
 */
export class StepTimes {
  private readonly ms: Record<string, number> = {};
  private readonly started: number;
  constructor(private readonly now: () => number = () => performance.now()) {
    this.started = now();
  }
  add(step: string, ms: number): void {
    this.ms[step] = (this.ms[step] ?? 0) + ms;
  }
  count(step: string): void {
    this.add(step, 1);
  }
  async time<T>(step: string, fn: () => Promise<T>): Promise<T> {
    const t = this.now();
    try {
      return await fn();
    } finally {
      this.add(step, this.now() - t);
    }
  }
  timeSync<T>(step: string, fn: () => T): T {
    const t = this.now();
    try {
      return fn();
    } finally {
      this.add(step, this.now() - t);
    }
  }
  report(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(this.ms)) out[k] = Math.round(v);
    out.total = Math.round(this.now() - this.started);
    return out;
  }
}

// ---------------------------------------------------------------- PR head tree (tarball → /tmp)

/** Per handler, at most 128 × 64 KiB. Only complete, single regular-file selections from immutable PR heads. */
export class HeadFileCache {
  private readonly entries = new Map<string, { path: string; bytes: Buffer }>();

  get(sha: string, path: string): Buffer | undefined {
    const file = this.entries.get(sha);
    return file?.path === path ? file.bytes : undefined;
  }

  remember(sha: string, path: string, abs: string): void {
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (!st.isFile() || st.size > 64 * 1024) return;
    this.rememberBytes(sha, path, readFileSync(abs));
  }

  rememberBytes(sha: string, path: string, bytes: Buffer): void {
    if (bytes.length > 64 * 1024) return;
    this.entries.set(sha, { path, bytes });
    if (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!);
  }
}

export class HeadTrees {
  private readonly roots = new Map<string, Promise<string>>();
  private readonly heads = new Map<string, { paths: ReadonlySet<string>; root: Promise<string> }>();
  /** Per head SHA: paths the tarball held as symlinks, hard links or other non-regular entries (never extracted). */
  private readonly specials = new Map<string, Set<string>>();
  constructor(
    private readonly gh: GitHubClient,
    private readonly scratch = tmpdir(),
    private readonly limits?: TarLimits,
    readonly times?: StepTimes,
    private readonly headFiles?: HeadFileCache,
  ) {}

  private async extract(sha: string, paths?: ReadonlySet<string>, dir = join(this.scratch, `tree-${sha}-${randomUUID()}`), checkout?: ArchiveCheckout): Promise<string> {
    mkdirSync(dir, { recursive: true });
    try {
      const t = this.times;
      const single = paths?.size === 1 ? paths.values().next().value : undefined;
      const eligibleSingle = single && single.length <= 512 && /^[a-f0-9]{40}$/.test(sha)
        && safeRelative(`repo/${single}`) === single;
      if (eligibleSingle && this.headFiles) {
        const bytes = this.headFiles.get(sha, single);
        if (bytes) {
          const abs = join(dir, single);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, bytes);
          t?.count("head_file_cached");
          return dir;
        }
      }
      if (eligibleSingle && typeof this.gh.getHeadFile === "function") {
        let bytes: Buffer | undefined;
        try {
          bytes = t ? await t.time("head_file", () => this.gh.getHeadFile(sha, single)) : await this.gh.getHeadFile(sha, single);
        } catch (error) {
          if (error instanceof RateLimitedError || error instanceof BudgetExhaustedError) throw error;
        }
        if (bytes) {
          const abs = join(dir, single);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, bytes);
          this.specials.set(sha, new Set());
          this.headFiles?.rememberBytes(sha, single, bytes);
          t?.count("head_file_api");
          return dir;
        }
      }
      t?.count("archives");
      const a = t ? await t.time("archive", () => this.gh.downloadArchive(sha)) : await this.gh.downloadArchive(sha);
      // Includes streamed transfer and decompression even when we only write changed files.
      const unpack = () => extractTarGz(a.body, dir, this.limits, paths, checkout?.add.bind(checkout));
      const r = t ? await t.time(paths ? "extract_head" : "extract", unpack) : await unpack();
      this.specials.set(sha, new Set(r.special));
      if (eligibleSingle && this.headFiles && r.files === 1 && !r.special.includes(single)) {
        this.headFiles.remember(sha, single, join(dir, single));
      }
      return dir;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** A complete head already on disk (e.g. a conflict) needs no second download. */
  async loadValidationRepo(sha: string, issues: Issue[], cache?: RecordCache) {
    const existing = this.roots.get(sha);
    const dir = existing ? await existing : join(this.scratch, `validation-${randomUUID()}`);
    const checkout = existing ? undefined : new ArchiveCheckout(dir);
    try {
      if (checkout) {
        await this.extract(sha, undefined, dir, checkout);
        this.times?.count(checkout.source ? "tree_memory" : "tree_spill");
      }
      const load = () => loadRepo(dir, issues, cache, undefined, checkout?.source);
      return this.times ? this.times.timeSync("load", load) : load();
    } finally {
      if (checkout) rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Only full roots can serve merged-tree validation, even for an already inspected PR head. */
  root(sha: string): Promise<string> {
    let p = this.roots.get(sha);
    if (!p) this.roots.set(sha, (p = this.extract(sha)));
    return p;
  }

  /** PR metadata and contents only need the changed paths, not a second complete checkout. */
  async prepareHead(sha: string, paths: ReadonlySet<string>): Promise<void> {
    if (!paths.size || this.roots.has(sha) || this.heads.has(sha)) return;
    const root = this.extract(sha, paths);
    this.heads.set(sha, { paths, root });
    await root;
  }

  async file(sha: string, path: string): Promise<{ abs: string; size: number } | undefined> {
    const head = this.heads.get(sha);
    const root = normalize(await (head?.paths.has(path) ? head.root : this.root(sha)));
    const abs = normalize(join(root, path));
    if (!abs.startsWith(root + sep) || !existsSync(abs)) return undefined;
    const st = statSync(abs);
    return st.isFile() ? { abs, size: st.size } : undefined;
  }

  /** Whether the head tree holds a symlink or other non-regular entry at `path`. */
  async isSpecial(sha: string, path: string): Promise<boolean> {
    const head = this.heads.get(sha);
    await (head?.paths.has(path) ? head.root : this.root(sha));
    return this.specials.get(sha)?.has(path) ?? false;
  }

  cleanup(): void {
    const all = [...this.roots.values(), ...Array.from(this.heads.values(), (h) => h.root)];
    for (const p of all) void p.then((d) => rmSync(d, { recursive: true, force: true })).catch(() => {});
    this.heads.clear();
    this.roots.clear();
    this.specials.clear();
  }
}

function isBinary(abs: string): boolean {
  const b = readFileSync(abs).subarray(0, 8000);
  return b.includes(0);
}

const STATUS: Record<string, PrFile["status"]> = { added: "added", removed: "removed", modified: "modified", renamed: "renamed", changed: "modified", copied: "added" };

/**
 * Validation work kept by a warm instance between invocations (one per handler, like TrustedConfigLoader).
 * - `records`: parsed front matter and per-record checks by file text. Consecutive trees share almost every file, so
 *   a warm evaluation parses and checks only what changed (2026-12-13, Node 22, one core: 19.3 s to 1.2 s per tree,
 *   byte-identical issues, ~360 MB kept; peak memory over two trees fell from 2.8 to 1.8 GB).
 * - `results`: the full issue list of a tree already validated, by commit SHA, trusted policy and roster (by
 *   identity: TrustedConfigLoader keeps both objects while their files are unchanged), the live tiers (by content)
 *   and UTC day (eligibility exceptions expire by date). A retried or re-requested evaluation of the same tree skips
 *   download and validation.
 */
/** Order-independent content key of a tier map (a few thousand entries: well under a millisecond). */
function tiersKey(tiers?: ReadonlyMap<number, Tier>): string {
  if (!tiers?.size) return "-";
  return createHash("sha1").update([...tiers].sort((x, y) => x[0] - y[0]).map(([id, t]) => `${id}=${t}`).join(",")).digest("base64");
}

export class TreeValidation {
  readonly records = new RecordCache();
  private readonly results = new Map<string, { policy: Policy; governance: GovernanceRoster; issues: readonly Issue[] }>();
  constructor(private readonly maxResults = 32, private readonly today: () => string = () => new Date().toISOString().slice(0, 10)) {}

  get(sha: string, trusted: TrustedConfig, tiers?: ReadonlyMap<number, Tier>): readonly Issue[] | undefined {
    const k = `${sha}:${this.today()}:${tiersKey(tiers)}`;
    const r = this.results.get(k);
    if (!r || r.policy !== trusted.policy || r.governance !== trusted.governance) return undefined;
    this.results.delete(k); // most recently used last
    this.results.set(k, r);
    return r.issues;
  }

  set(sha: string, trusted: TrustedConfig, issues: Issue[], tiers?: ReadonlyMap<number, Tier>): void {
    const k = `${sha}:${this.today()}:${tiersKey(tiers)}`;
    this.results.delete(k);
    this.results.set(k, { policy: trusted.policy, governance: trusted.governance, issues: Object.freeze([...issues]) });
    while (this.results.size > this.maxResults) this.results.delete(this.results.keys().next().value!);
  }
}

/** `validate` on the tree at `sha` with the TRUSTED policy and roster; issues restricted to changed paths. */
export async function validateHeadTree(
  trees: HeadTrees, trusted: TrustedConfig, sha: string, paths: string[], o: { tiers?: ReadonlyMap<number, Tier>; memo?: TreeValidation } = {},
): Promise<Issue[]> {
  const t = trees.times;
  const memo = o.memo;
  const known = memo?.get(sha, trusted, o.tiers);
  if (known) {
    t?.count("tree_cached");
    return keepTreeIssues([...known], paths);
  }
  const issues: Issue[] = [];
  const cache = memo?.records;
  const repo = await trees.loadValidationRepo(sha, issues, cache);
  repo.governance = trusted.governance;
  const check = () => validateContent(repo, trusted.policy, { tiers: o.tiers, cache });
  issues.push(...(t ? t.timeSync("validate", check) : check()));
  memo?.set(sha, trusted, issues, o.tiers);
  return keepTreeIssues(issues, paths);
}

/** What merging the PR into its base gives: GitHub's test merge commit, a conflict, or a PR that is no longer open. */
export type MergeResult = { state: "merged"; sha: string } | { state: "conflict" } | { state: "closed" };

export interface MergeResultOptions {
  /** Reads of the PR before giving up (GitHub computes the test merge in the background). */
  attempts?: number;
  delayMs?: number;
  sleep?: Sleep;
}

/** Thrown when GitHub has no current test merge yet. The invocation fails, so Lambda retries it; nothing is posted. */
export class MergeResultPendingError extends Error {
  constructor(readonly pr: number) {
    super(`hygiene: merge result of PR ${pr} not yet available`);
    this.name = "MergeResultPendingError";
  }
}

/**
 * The commit GitHub built by merging the PR head into its base (`merge_commit_sha`, the tip of
 * `refs/pull/<n>/merge`): the tree CI's `check` job runs on. It is used only when it is a merge of this head: two
 * parents, the second being `headSha`. The first parent is the base commit GitHub merged into. GitHub builds the test
 * merge when the PR is opened or pushed and does not rebuild it each time the base moves, so that commit can be older
 * than the base tip; the gate then judges the same tree as `check` did. `mergeable: false` is a conflict. While
 * GitHub has not computed it (`mergeable: null`) or it is of another head, the PR is read again; after `attempts`
 * reads this throws MergeResultPendingError. It never falls back to the bare head tree.
 */
export async function resolveMergeResult(gh: GitHubClient, number: number, headSha: string, o: MergeResultOptions = {}): Promise<MergeResult> {
  const attempts = Math.ceil(o.attempts ?? 8);
  if (!(attempts > 0)) throw new MergeResultPendingError(number);
  const read = Effect.gen(function* (): Effect.gen.Return<MergeResult | undefined, unknown> {
    const p = yield* Effect.tryPromise({ try: () => gh.getPr(number), catch: (e) => e });
    if (p.state !== "open") return { state: "closed" };
    if (p.head.sha !== headSha) return yield* Effect.fail(new Error("hygiene: PR head changed during evaluation"));
    if (p.mergeable === false) return { state: "conflict" };
    const sha = p.merge_commit_sha;
    if (p.mergeable !== true || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return undefined;
    const parents = yield* Effect.tryPromise({ try: () => gh.getCommitParents(sha), catch: (e) => e });
    if (parents.length === 2 && parents[1] === headSha) return { state: "merged", sha };
    return undefined;
  });
  const poll = Schedule.recurs(attempts - 1).pipe(
    Schedule.while(({ input }) => input === undefined),
    Schedule.tap(() => retryDelay(o.delayMs ?? 3000, o.sleep)),
  );
  const result = await runHttpClient(Effect.repeat(read, { schedule: poll }));
  if (!result) throw new MergeResultPendingError(number);
  return result;
}

/**
 * `validate` on the MERGED tree (ADR 0016: tree-wide rules such as `follow-up.rate-limit` and duplicates apply to
 * what `main` would hold after the merge, which is also what CI's `check` validates).
 * - Merge group: the group's own commit (`groupSha`) is the merge result.
 * - Pull request: GitHub's test merge commit, when current (resolveMergeResult). Not yet available: throws, so the
 *   event is retried and no check is posted. Conflict: the head tree is still validated, and `tree.merge-conflict`
 *   is added, so the gate fails until the branch is brought up to date.
 */
export async function validateMergeTree(
  gh: GitHubClient, trees: HeadTrees, trusted: TrustedConfig, pr: { number: number; head_sha: string }, paths: string[],
  o: MergeResultOptions & { groupSha?: string; tiers?: ReadonlyMap<number, Tier>; memo?: TreeValidation } = {},
): Promise<Issue[]> {
  const v = { tiers: o.tiers, memo: o.memo };
  if (o.groupSha) return validateHeadTree(trees, trusted, o.groupSha, paths, v);
  const merge = await resolveMergeResult(gh, pr.number, pr.head_sha, o);
  if (merge.state === "merged") return validateHeadTree(trees, trusted, merge.sha, paths, v);
  const issues = await validateHeadTree(trees, trusted, pr.head_sha, paths, v);
  if (merge.state === "conflict") issues.push(err("merge", "tree.merge-conflict", "the PR conflicts with its base, so the merged tree cannot be validated; update the branch"));
  return issues;
}

/**
 * Tree issues the gate acts on: those on paths the PR changed, plus follow-up dedupe/rate-limit/promotion errors,
 * which can land on a record the PR did not touch (ADR 0016; e.g. a back-dated record sorts before older ones).
 */
export function keepTreeIssues(issues: Issue[], paths: string[]): Issue[] {
  const changed = new Set(paths);
  return issues.filter((i) => changed.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
}

// ---------------------------------------------------------------- GithubPort

/** Extra attempts for a check-run post that failed without an HTTP response. */
export const POST_NETWORK_RETRIES = 3;

export function makeGithubPort(gh: GitHubClient, trees: HeadTrees, trusted: TrustedConfig, event: NormalizedEvent): GithubPort {
  const pulls = new Map<number, Promise<GhPull>>();
  const pull = (n: number) => {
    let p = pulls.get(n);
    if (!p) pulls.set(n, (p = gh.getPr(n)));
    return p;
  };
  const maintainers = new Set(trusted.governance.maintainers.map((m) => m.id));
  return {
    async getPr(n): Promise<PrDetails> {
      const p = await pull(n);
      const sameRepository = p.head.repo?.full_name?.toLowerCase() === gh.repo.toLowerCase();
      const { author_id, author_login } = effectivePrAuthor({
        targetRepo: gh.repo,
        user: p.user,
        headRepoFullName: p.head.repo?.full_name,
        headRepoOwner: p.head.repo?.owner,
      });
      return { number: p.number, head_sha: p.head.sha, head_ref: p.head.ref, sameRepository, title: p.title, body: p.body, author_id, author_login, state: p.state, changed_files: p.changed_files };
    },
    async listCommits(n): Promise<CommitInput[]> {
      return (await gh.listPrCommits(n)).map((c) => ({ sha: c.sha, message: c.commit.message }));
    },
    async listFiles(n): Promise<PrFile[]> {
      const p = await pull(n);
      const files = await gh.listPrFiles(n);
      // Only a known conflict needs the complete head tree for validation; unresolved PRs
      // usually resolve to a test merge, and fall back to loadValidationRepo if they conflict.
      if (event.merge_group || p.mergeable !== false) {
        await trees.prepareHead(p.head.sha, new Set(files.filter((f) => f.status !== "removed").map((f) => f.filename)));
      }
      const out: PrFile[] = [];
      for (const f of files) {
        const status = STATUS[f.status] ?? "modified";
        const entry: PrFile = { path: f.filename, status };
        if (status === "renamed" && f.previous_filename) entry.previous = f.previous_filename;
        if (status !== "removed") {
          const local = await trees.file(p.head.sha, f.filename);
          if (local) {
            entry.bytes = local.size;
            entry.binary = isBinary(local.abs);
          } else entry.tree = (await trees.isSpecial(p.head.sha, f.filename)) ? "special" : "missing";
        }
        out.push(entry);
      }
      return out;
    },
    async readFile(sha, path) {
      const local = await trees.file(sha, path);
      if (!local || isBinary(local.abs)) return undefined;
      return readFileSync(local.abs, "utf8");
    },
    async listApprovals(n) {
      const p = await pull(n);
      // Latest decisive review per user; only approvals of the current head commit count.
      const last = new Map<number, { state: string; commit_id: string }>();
      for (const r of await gh.listReviews(n)) {
        if (!r.user || r.state === "COMMENTED" || r.state === "PENDING") continue;
        last.set(r.user.id, { state: r.state, commit_id: r.commit_id });
      }
      return [...last.entries()].filter(([, r]) => r.state === "APPROVED" && r.commit_id === p.head.sha).map(([user_id]) => ({ user_id }));
    },
    async prsForMergeGroup(headSha) {
      const mg = event.merge_group;
      const nums = new Set<number>();
      const m = /\/pr-(\d+)-[0-9a-f]+$/.exec(mg?.head_ref ?? "");
      if (m) nums.add(Number(m[1]));
      if (mg?.base_sha) {
        const cmp = await gh.compareCommits(mg.base_sha, headSha);
        for (const c of cmp.commits) {
          const t = /\(#(\d+)\)\s*$/.exec(c.commit.message.split("\n")[0] ?? "");
          if (t) nums.add(Number(t[1]));
        }
      }
      return [...nums].sort((a, b) => a - b);
    },
    async queueHeadChanged(n, groupSha) {
      // Only the group's own pull request: the pull requests ahead of it in a batch are judged by their own groups.
      const own = /(?:^|\/)pr-([1-9]\d*)-[0-9a-f]{40}$/.exec(event.merge_group?.head_ref ?? event.workflow_run?.head_branch ?? "");
      if (!own || Number(own[1]) !== n) return false;
      try {
        const p = await pull(n);
        const files = await gh.listPrFiles(n);
        if (p.changed_files === undefined || files.length < p.changed_files) return false;
        return await queuedHead(gh, groupSha, files) === "changed";
      } catch (e) {
        if (e instanceof BudgetExhaustedError) throw e;
        // Any other failed read leaves the question open. The gate's other rules still decide; this one never
        // blocks the queue on its own failure.
        return false;
      }
    },
    async isMaintainer(userId) {
      return maintainers.has(userId);
    },
    async postCheckRun(run) {
      const body = { ...run, status: "completed" as const, completed_at: new Date().toISOString() };
      // A connection-level failure ("fetch failed": no HTTP response) is retried. Without this, one dropped connection
      // lost a merge group's result and the queue waited out check_response_timeout (2026-12-13). A duplicate completed
      // run is harmless: GitHub reads the newest run of a name. HTTP errors (rate limits, 4xx, 5xx) are not retried here.
      const post = Effect.tryPromise({ try: () => gh.createCheckRun(body, { noRetry: true }), catch: (e) => e });
      await Effect.runPromise(Effect.retry(post, {
        schedule: Schedule.exponential(250),
        times: POST_NETWORK_RETRIES,
        while: (e) => e instanceof TypeError,
      }));
    },
    async setLabels(n, change) {
      const p = await pull(n);
      const current = new Set((p.labels ?? []).map((l) => l.name));
      const add = change.add.filter((l) => appLabel(l) && !current.has(l));
      await gh.addLabels(n, add);
      for (const l of change.remove) if (appLabel(l) && current.has(l)) await gh.removeLabel(n, l);
    },
    async close(n) {
      // The reason code is in the shrincs-gate check-run output (REQ-742); no comment is posted (REQ-762).
      await gh.closePr(n);
    },
    async listOpenPrsByAuthor(login, label) {
      return appLabel(label) && LOGIN.test(login) ? gh.listOpenPrNumbers(login, label) : [];
    },
  };
}

// ---------------------------------------------------------------- TaskApiPort

export interface SnapshotPerson {
  id: number;
  login: string;
  tier: Tier;
  maintainer?: boolean;
  /** Throughput profile in force (ADR 0020); `limits.open_prs` raises the gate's open-PR limit. */
  throughput?: { profile: string; expires: string; limits: { open_prs?: number | null } } | null;
}

/** People from the public API snapshot, cached for `ttlMs` (the API has no per-person internal route yet). */
export class PeopleCache {
  private cached: { at: number; people: Map<number, SnapshotPerson> } | undefined;
  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  async get(api: TaskApiClient, sleep?: Sleep, waits: readonly number[] = LEASE_RETRY_WAITS_MS): Promise<Map<number, SnapshotPerson>> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.people;
    const snap = await verifyLeasePatiently(() => api.publicGet<{ people?: SnapshotPerson[] }>("/api/v1/snapshot"), sleep, waits);
    const people = new Map((snap.people ?? []).map((p) => [p.id, p]));
    this.cached = { at: this.now(), people };
    return people;
  }
}

const NOREPLY = /^(?:(\d+)\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i;

/**
 * GitHub user IDs of `Co-authored-by:` trailers that can be resolved: the numeric ID in a GitHub noreply address
 * (`<id>+<login>@users.noreply.github.com`), else a login (old-style noreply local part, or the trailer name)
 * found in the people snapshot. Unresolvable co-authors are skipped (they cannot be matched to an approver ID).
 */
export function coAuthorIds(commits: CommitInput[], people: Map<number, SnapshotPerson>): number[] {
  const byLogin = new Map([...people.values()].map((p) => [p.login.toLowerCase(), p.id]));
  const out = new Set<number>();
  for (const c of commits) {
    for (const m of c.message.matchAll(/^co-authored-by:\s*(.*?)\s*<([^>\s]+)>\s*$/gim)) {
      const name = (m[1] ?? "").trim().toLowerCase();
      const nr = NOREPLY.exec(m[2] ?? "");
      const id = nr?.[1] ? Number(nr[1]) : (byLogin.get((nr?.[2] ?? "").toLowerCase()) ?? byLogin.get(name));
      if (id && Number.isSafeInteger(id) && id > 0) out.add(id);
    }
  }
  return [...out].slice(0, 50);
}

export class PersonNotFoundError extends Error {
  constructor(id: number) {
    super(`person ${id} not in snapshot`);
    this.name = "PersonNotFoundError";
  }
}

/**
 * Waits between further lease lookups when the Task API gives no answer. The client's own retries are over in
 * under a second (250 ms, 500 ms), and the API's stalls last longer: on 2026-12-13 it answered 504 for up to a
 * minute at a time and took 5 to 20 s at others, and 180 of 634 gate evaluations between 08:00 and 08:35 UTC
 * ended `lease-unverified` although the lease was fine. A gate evaluation already takes 25 to 40 s of a 180 s
 * invocation, so 17 s more in the worst case is affordable.
 */
export const LEASE_RETRY_WAITS_MS: readonly number[] = [2_000, 5_000, 10_000];

function isRetryableLeaseLookupError(error: unknown): boolean {
  return !(error instanceof TaskApiError && error.status < 500 && error.status !== 429);
}

/**
 * Effect workflow for `verifyLeasePatiently`: retries transient Task API lease lookup stalls using
 * the `waits` retry delay schedule (Effect Clock by default, or injected `sleep`), preserving error identity.
 */
export function verifyLeasePatientlyEffect<T>(
  lookup: () => Promise<T>,
  sleep?: Sleep,
  waits: readonly number[] = LEASE_RETRY_WAITS_MS,
): Effect.Effect<T, unknown> {
  const policy = Schedule.recurs(waits.length).pipe(
    Schedule.while(({ input, output }) => waits[output] !== undefined && isRetryableLeaseLookupError(input)),
    Schedule.tap(({ output }) => retryDelay(waits[output]!, sleep)),
  );
  return Effect.retry(Effect.tryPromise({ try: () => lookup(), catch: (e) => e }), policy);
}

/**
 * A lease lookup that outlasts a short Task API stall. An answer from the API is final, whatever it says: only a
 * failure without one (network error, timeout, 5xx, 429) is tried again. After the last wait the error is thrown
 * as before and the gate reports `lease-unverified`.
 */
export async function verifyLeasePatiently<T>(lookup: () => Promise<T>, sleep?: Sleep, waits: readonly number[] = LEASE_RETRY_WAITS_MS): Promise<T> {
  return runHttpClient(verifyLeasePatientlyEffect(lookup, sleep, waits));
}

export function makeTaskApiPort(api: TaskApiClient, gh: GitHubClient, people: PeopleCache, trusted: TrustedConfig, event: NormalizedEvent, sleep?: Sleep): TaskApiPort {
  const maintainers = new Set(trusted.governance.maintainers.map((m) => m.id));
  return {
    async verifyLease(q) {
      return verifyLeasePatiently(() => api.verifyLease(q), sleep);
    },
    async postEvent(ev) {
      // Same webhook delivery → same internal delivery, so redeliveries are no-ops at the API.
      const delivery = `${event.delivery}-hyg`.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 100);
      await api.postEvent(ev, delivery);
    },
    async person(id) {
      const p = (await people.get(api, sleep)).get(id);
      if (!p) throw new PersonNotFoundError(id);
      // The open-PR cap applies only at admission. Queue reconciliation must not depend on Search.
      // After a closed PR (the re-run for the author's waiting PRs) the count is read from the issues listing:
      // the search index may still count the PR that closed a moment ago, and the waiting PR would fail again.
      const open_prs = event.merge_group || event.workflow_run?.event === "merge_group" ? 0
        : event.kind === "pull_request.closed" && LOGIN.test(p.login) ? (await gh.listOpenPrNumbers(p.login)).length
        : await gh.searchIssuesCount(`repo:${gh.repo} is:pr is:open author:${p.login}`).catch(async () => {
          if (LOGIN.test(p.login)) return (await gh.listOpenPrNumbers(p.login)).length;
          throw new Error("open-pr count unavailable");
        });
      const tp = p.throughput;
      const tpActive = tp && (!tp.expires || Date.parse(tp.expires) > Date.now());
      const open_prs_limit = tpActive ? tp.limits.open_prs : undefined;
      return typeof open_prs_limit === "number" ? { tier: p.tier, open_prs, open_prs_limit } : { tier: p.tier, open_prs };
    },
    async approvers(pr, ids, subject) {
      if (!subject) {
        // No author context: fail closed for non-maintainers (only maintainer approvals can count).
        const all = await people.get(api, sleep);
        return ids.map((id) => ({ user_id: id, tier: all.get(id)?.tier ?? "T0", involved: !maintainers.has(id) }));
      }
      const co = coAuthorIds(subject.commits, await people.get(api, sleep).catch(() => new Map<number, SnapshotPerson>()));
      // REQ-813 / ADR 5014: tier + involvement from the Task API. Errors propagate; the handler then counts nothing.
      const r = await api.approverInvolvement({ pr, author: subject.author, approvers: ids, co_authors: co.filter((id) => id !== subject.author) });
      const byId = new Map(r.approvers.map((a) => [a.user_id, a]));
      return ids.map((id) => {
        const a = byId.get(id);
        return { user_id: id, tier: (a?.tier ?? "T0") as Tier, involved: a ? a.involved : true };
      });
    },
  };
}
