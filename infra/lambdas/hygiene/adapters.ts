// Maps the hygiene handler's ports (handler.ts) onto lib/github.ts and lib/task-api.ts (ADR 5025).
// - Policy and the maintainer roster come from the DEFAULT BRANCH (trusted), never from the PR head.
// - The PR head tree is fetched once as a tarball and extracted to /tmp; file reads and sizes use it. `validate`
//   runs on the merge result (GitHub's test merge commit, or the merge group's commit), a second tarball. The per-PR
//   GitHub cost stays at roughly thirteen calls (01 REQ-762 hygiene share).
// - Labels are differential and never touch `triage:` or `gate:` (01 §7.4); no PR comments are ever posted.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import type { Designation } from "../../../checker/src/auto-review.ts";
import { loadGovernance, loadRepo, type RecordCheckout } from "../../../checker/src/loader.ts";
import { loadPolicy, type Policy } from "../../../checker/src/policy.ts";
import { validateContent } from "../../../checker/src/validate.ts";
import { FOLLOW_UP_TREE_RULES, followUpPolicyKeyFor } from "../../../checker/src/follow-ups.ts";
import { LeanRecordCache, type LeanRecordTable } from "../../../checker/src/lean-records.ts";
import type { RecordCache } from "../../../checker/src/record-cache.ts";
import { buildRepoSnapshot, patchRepoSnapshot, type RepoSnapshot } from "../../../checker/src/repo-snapshot.ts";
import {
  advanceBaseValidationIndex,
  buildBaseValidationIndex,
  linkTypesKey,
  type BaseValidationIndex,
} from "../../../checker/src/base-validation-index.ts";
import { err, type Issue } from "../../../checker/src/issues.ts";
import type { GovernanceRoster, Tier } from "../../../checker/src/model.ts";
import type { CommitInput, PrFile } from "../../../checker/src/pr.ts";
import { makeLogger, type Logger } from "../lib/env.ts";
import { BudgetExhaustedError, GitHubClient, GitHubError, RateLimitedError, effectivePrAuthor, type Download, type GhPull } from "../lib/github.ts";
import { TaskApiError, type TaskApiClient } from "../lib/task-api.ts";
import { HttpAttemptTimeout, retryDelay, runHttpClient } from "../lib/http-attempt.ts";
import type { Sleep } from "../lib/ports.ts";
import { DEFAULT_TAR_LIMITS, extractTarGz, safeRelative, type TarLimits, type TarPathFilter, type TarResult } from "../lib/tar.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import type { GithubPort, PrDetails, TaskApiPort } from "./handler.ts";
import { ArchiveCheckout, DEFAULT_ARCHIVE_ENTRY_LIMIT, OverlayArchiveCheckout } from "./archive-checkout.ts";
import { advanceBaseCheckoutEffect, type AdvanceBaseResult } from "./base-archive-advance.ts";
import { snapshotFailureReason, WRITER_LIMITS, type BaseSnapshotKeyParts, type BaseSnapshots } from "./base-snapshots.ts";
import { queuedHead } from "./queue-head.ts";
import { teeToFile, type SharedArchives } from "./shared-archives.ts";

/** Label namespaces the App may add or remove (01 §7.4). `triage:` is the orchestrator's, `gate:` maintainers'. */
export const APP_LABEL_NAMESPACES = ["kind:", "state:", "sev:", "hygiene:"];
const appLabel = (l: string) => APP_LABEL_NAMESPACES.some((p) => l.startsWith(p));
/** A GitHub login, including an App's (`name[bot]`); anything else is never sent as a query value. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

function port<A>(call: () => Promise<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: call, catch: (error) => error });
}

// ---------------------------------------------------------------- trusted config from the default branch

export interface TrustedConfig {
  sha: string;
  policy: Policy;
  governance: GovernanceRoster;
}

/** Policy + governance YAML from the default branch, cached for `ttlMs` per warm Lambda. */
export class TrustedConfigLoader {
  private cached: { value: TrustedConfig; at: number; blobs: Map<string, string> } | undefined;
  private readonly runLoad = Effect.fn("hygiene.trustedConfig.load")(
    function* (loader: TrustedConfigLoader, gh: GitHubClient): Effect.fn.Return<TrustedConfig, unknown, Scope.Scope> {
      const c = loader.cached;
      if (c && loader.now() - c.at < loader.ttlMs) return c.value;
      const sha = yield* port(() => gh.getBranchSha(loader.branch)); // BaseBranchMissingError until main exists (ADR 5062)
      if (c && c.value.sha === sha) {
        c.at = loader.now();
        return c.value;
      }
      // A record-only merge advances main without changing any trusted YAML.
      const blobs = new Map<string, string>();
      const dirs = ["policy", "governance"] as const;
      const listings = yield* Effect.forEach(
        dirs,
        (dir) => port(() => gh.listDir(sha, dir)).pipe(Effect.map((entries) => [dir, entries] as const)),
        { concurrency: dirs.length },
      );
      for (const [dir, entries] of listings) {
        // Contents API listings at the 1,000-entry limit may be truncated.
        const files = entries.filter((e) => /^[a-z0-9-]+\.ya?ml$/.test(e.name));
        if (!files.length || entries.length >= 1000) {
          return yield* Effect.fail(new Error(`incomplete trusted directory listing: ${dir}`));
        }
        for (const e of files) {
          if (e.type !== "file" || e.path !== `${dir}/${e.name}` || blobs.has(e.path)) {
            return yield* Effect.fail(new Error(`invalid trusted entry: ${dir}`));
          }
          blobs.set(e.path, typeof e.sha === "string" && /^[a-f0-9]{40}$/.test(e.sha) ? e.sha : "");
        }
      }
      if (c && c.blobs.size === blobs.size && [...blobs].every(([path, id]) => id && c.blobs.get(path) === id)) {
        const value = { ...c.value, sha };
        loader.cached = { value, at: loader.now(), blobs };
        return value;
      }
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => join(loader.scratch, `trusted-${randomUUID()}`)),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      yield* Effect.try({
        try: () => {
          for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
        },
        catch: (e) => e,
      });
      const loaded = yield* Effect.forEach(
        [...blobs.keys()],
        (path) => port(async () => {
          const text = await gh.getFileContent(sha, path);
          if (text === undefined) throw new Error(`missing trusted file: ${path}`);
          return [path, text] as const;
        }),
        { concurrency: 6 },
      );
      const value = yield* Effect.try({
        try: (): TrustedConfig => {
          for (const [path, text] of loaded) writeFileSync(join(root, path), text);
          return { sha, policy: loadPolicy(root), governance: loadGovernance(root) };
        },
        catch: (e) => e,
      });
      loader.cached = { value, at: loader.now(), blobs };
      return value;
    },
    Effect.scoped,
  );
  constructor(
    private readonly branch = "main",
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly scratch = tmpdir(),
  ) {}

  /** Effect workflow that loads and caches trusted policy and governance YAML with scoped temp-dir cleanup. */
  loadEffect(gh: GitHubClient): Effect.Effect<TrustedConfig, unknown> {
    return this.runLoad(this, gh);
  }

  async load(gh: GitHubClient): Promise<TrustedConfig> {
    return Effect.runPromise(this.loadEffect(gh));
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
  private readonly notes = new Map<string, string[]>();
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
  /** Times an Effect step and always records its elapsed duration on success, failure, or interruption. */
  timeEffect<A, E, R>(step: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const t = this.now();
      return Effect.ensuring(effect, Effect.sync(() => this.add(step, this.now() - t)));
    });
  }
  async time<T>(step: string, fn: () => Promise<T>): Promise<T> {
    return Effect.runPromise(this.timeEffect(step, port(fn)));
  }
  timeSync<T>(step: string, fn: () => T): T {
    const t = this.now();
    try {
      return fn();
    } finally {
      this.add(step, this.now() - t);
    }
  }
  /**
   * Records a short string fact for the `hygiene.done` line (`base_sha`, `advance_outcome`). Distinct values are kept
   * in order, at most 8 per key, for runs that load more than one base.
   */
  note(key: string, value: string): void {
    const values = this.notes.get(key) ?? [];
    if (!values.includes(value) && values.length < 8) values.push(value);
    this.notes.set(key, values);
  }
  /** The values noted for `key`, comma-joined, or undefined when none were. */
  noted(key: string): string | undefined {
    const values = this.notes.get(key);
    return values && values.length > 0 ? values.join(",") : undefined;
  }
  /** Milliseconds (or count) recorded for `step` so far, unrounded; 0 when none. */
  stepMs(step: string): number {
    return this.ms[step] ?? 0;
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
  private readonly entries = new Map<string, { bytes: Buffer; executable: boolean }>();
  private readonly key = (sha: string, path: string) => `${sha}:${path}`;

  get(sha: string, path: string): Buffer | undefined {
    const k = this.key(sha, path);
    const file = this.entries.get(k);
    if (!file) return undefined;
    this.entries.delete(k); // refresh LRU recency on hit
    this.entries.set(k, file);
    return file.bytes;
  }

  getEntry(sha: string, path: string): { bytes: Buffer; executable: boolean } | undefined {
    const k = this.key(sha, path);
    const file = this.entries.get(k);
    if (!file) return undefined;
    this.entries.delete(k); // refresh LRU recency on hit
    this.entries.set(k, file);
    return { bytes: file.bytes, executable: file.executable };
  }

  remember(sha: string, path: string, abs: string, executable = false): void {
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (!st.isFile() || st.size > 64 * 1024) return;
    this.rememberBytes(sha, path, readFileSync(abs), executable);
  }

  rememberBytes(sha: string, path: string, bytes: Buffer, executable = false): void {
    if (bytes.length > 64 * 1024) return;
    const k = this.key(sha, path);
    this.entries.delete(k); // re-insert to mark most recently used
    this.entries.set(k, { bytes, executable });
    if (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!);
  }
}

// Tarball downloads go straight to a redirect (codeload) after GitHub's API answers; that hop lives outside the
// GitHubClient retry schedule. Under a burst of closed-PR events re-evaluating the same head (2026-12-17 21:32Z:
// 52 codeload 429s on tarball b7efb8c7 in one minute) every invocation failed immediately, then Lambda retried the
// whole event.
// Retry here with bounded exponential backoff and equal jitter so concurrent failures spread out instead of
// retrying in lockstep. Rate/budget errors are not transient and keep their identity.
export const DOWNLOAD_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000];

export interface DownloadRetryOptions {
  readonly sleep?: Sleep;
  readonly random?: () => number;
  readonly delays?: readonly number[];
}

export function isTransientDownloadError(error: unknown): boolean {
  if (error instanceof RateLimitedError || error instanceof BudgetExhaustedError) return false;
  if (error instanceof GitHubError) return error.status === 403 || error.status === 408 || error.status === 429 || error.status >= 500;
  if (error && typeof error === "object") {
    const name = (error as { name?: unknown }).name;
    return name === "TimeoutError" || name === "TypeError";
  }
  return false;
}

/** Effect workflow for `GitHubClient.downloadArchive` with jittered retries on transient redirect-hop failures. */
export function downloadArchiveWithRetryEffect(
  gh: Pick<GitHubClient, "downloadArchive">,
  sha: string,
  o: DownloadRetryOptions = {},
): Effect.Effect<Download, unknown> {
  const delays = o.delays ?? DOWNLOAD_RETRY_DELAYS_MS;
  const random = o.random ?? Math.random;
  return Effect.gen(function* () {
    for (let attempt = 0; ; attempt++) {
      const result = yield* Effect.result(Effect.tryPromise({ try: () => gh.downloadArchive(sha), catch: (error) => error }));
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      if (attempt >= delays.length || !isTransientDownloadError(error)) return yield* Effect.fail(error);
      const base = delays[attempt]!;
      const unit = Math.max(0, Math.min(1, random()));
      // 50%..100% of the base delay: exponential backoff with equal jitter.
      const wait = Math.round(base * (0.5 + unit / 2));
      yield* retryDelay(wait, o.sleep);
    }
  });
}

/**
 * In-memory delta byte cap for `ArchiveCheckout` during merged-tree validation.
 * Full tarball file texts stream into `ArchiveCheckout`'s block-compressed unlinked `/tmp` spool (`ArchiveByteSpool`),
 * keeping V8 heap free of raw file buffers and eliminating ~400k-file loose `/tmp` spills.
 */
export const VALIDATION_ARCHIVE_BYTE_LIMIT = 3 * 1024 * 1024 * 1024;

/**
 * Tarball limits for spool-backed (`ArchiveCheckout`) and changed-path (`paths`) extractions in `hygiene`.
 * Because `ArchiveCheckout` compresses kept record texts ~4.5x into a single unlinked spool file (zero loose `/tmp`
 * files or 4 KiB block slack), 16 GiB of kept source text uses ~3.5 GiB of `hygiene`'s 10 GiB `/tmp` disk.
 */
export const HYGIENE_SPOOL_TAR_LIMITS: TarLimits = {
  ...DEFAULT_TAR_LIMITS,
  maxTotalBytes: 16 * 1024 * 1024 * 1024,
};

/**
 * Remove leaked `/tmp/validation-*`, `/tmp/tree-*`, and `/tmp/base-*` directories left behind if a previous Lambda
 * invocation was SIGKILLed on timeout (skipping `Effect.acquireRelease` cleanup). Preserves any paths in `keep`.
 * Best-effort; returns count of removed dirs.
 */
export function cleanupLeakedHygieneScratchDirs(scratchRoot = tmpdir(), keep?: ReadonlySet<string>): number {
  let entries;
  try {
    entries = readdirSync(scratchRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!ent.name.startsWith("validation-") && !ent.name.startsWith("tree-") && !ent.name.startsWith("base-")) continue;
    const full = join(scratchRoot, ent.name);
    if (keep?.has(full)) continue;
    try {
      rmSync(full, { recursive: true, force: true });
      removed++;
    } catch {
      // best effort
    }
  }
  return removed;
}

const VALIDATION_ROOT_PREFIXES: ReadonlySet<string> = new Set([
  "baseline/",
  "tasks/",
  "findings/",
  "reviews/",
  "decisions/",
  "leads/",
  "graveyard/",
  "graph/",
  "web/",
  "explainer/",
  "proofs/",
  "crosstest/",
  "people/",
  "governance/",
  "campaigns/",
]);

/** Repository paths `loadRepo` / `validateContent` inspect; skips platform/site/rust-api/infra/docs/tests/scripts. */
export function shouldKeepValidationPath(relPath: string): boolean {
  const slash = relPath.indexOf("/");
  return slash > 0 && VALIDATION_ROOT_PREFIXES.has(relPath.slice(0, slash + 1));
}

const defaultGetHeadFile = GitHubClient.prototype.getHeadFile;
const defaultGetHeadFileMode = GitHubClient.prototype.getHeadFileMode;
const HEAD_FILE_MISS = Symbol("HeadFileMiss");

function writeSingleHeadFile(targetDir: string, single: string, bytes: Buffer): Effect.Effect<void, unknown> {
  return Effect.try({
    try: () => {
      const abs = join(targetDir, single);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, bytes);
    },
    catch: (e) => e,
  });
}

/** At most this many changed paths of a head are read through GraphQL instead of the REST or tarball path. */
export const GRAPHQL_HEAD_FILES_MAX = 60;
/** Paths per GraphQL query: keeps each query small while batches stay under the per-invocation call budget. */
export const GRAPHQL_HEAD_FILES_BATCH = 20;

interface GqlHeadFileEntry {
  readonly mode?: number;
  readonly object?: {
    readonly byteSize?: number;
    readonly isBinary?: boolean | null;
    readonly isTruncated?: boolean;
    readonly text?: string | null;
  } | null;
}

type GqlFileEntry = GqlHeadFileEntry | null;

/** True when an error is a GitHub rate-limit refusal (REST 429, retry-exhausted rate-limit/reader-refused 403, or GraphQL RATE_LIMITED). */
export function isGitHubRateLimitError(e: unknown): boolean {
  if (e instanceof RateLimitedError) return true;
  if (e instanceof GitHubError) {
    return e.graphqlType === "RATE_LIMITED"
      || e.status === 429
      || (e.status === 403 && (e.detail === "rate limited" || e.detail === "reader refused"));
  }
  return false;
}

/**
 * Fetches `Commit.file(path)` entries for `paths` at `sha` in GraphQL batches of at most `GRAPHQL_HEAD_FILES_BATCH`.
 * Returns undefined when the repository/commit is unavailable or a field is absent; rate-limit and call-budget
 * errors propagate, as on the REST path; any other failure falls back.
 */
function graphqlFileEntries(
  gh: Pick<GitHubClient, "graphqlEffect" | "repo">,
  sha: string,
  paths: readonly string[],
): Effect.Effect<Map<string, GqlFileEntry> | undefined, unknown> {
  const [owner, name] = gh.repo.split("/");
  if (!owner || !name || paths.length === 0 || paths.length > GRAPHQL_HEAD_FILES_MAX) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const all = new Map<string, GqlFileEntry>();
    for (let offset = 0; offset < paths.length; offset += GRAPHQL_HEAD_FILES_BATCH) {
      const batch = paths.slice(offset, offset + GRAPHQL_HEAD_FILES_BATCH);
      const vars = batch.map((_, i) => `$p${i}: String!`).join(", ");
      const fields = batch
        .map((_, i) => `f${i}: file(path: $p${i}) { mode object { ... on Blob { byteSize isBinary isTruncated text } } }`)
        .join(" ");
      const query = `query($owner: String!, $name: String!, $oid: GitObjectID!, ${vars}) { repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit { ${fields} } } } }`;
      const variables: Record<string, unknown> = { owner, name, oid: sha };
      batch.forEach((p, i) => { variables[`p${i}`] = p; });
      const data = yield* gh.graphqlEffect<{ repository?: { object?: Record<string, GqlFileEntry> | null } | null }>(
        query,
        variables,
        { allowNotFoundNulls: true },
      );
      const commit = data?.repository?.object;
      if (!commit) return undefined;
      for (let i = 0; i < batch.length; i++) {
        const key = `f${i}`;
        if (!(key in commit)) return undefined;
        all.set(batch[i]!, commit[key] ?? null);
      }
    }
    return all;
  }).pipe(
    Effect.catchIf(
      (e) => !(isGitHubRateLimitError(e) || e instanceof BudgetExhaustedError),
      () => Effect.succeed(undefined),
    ),
  );
}

/**
 * Contents and modes of `paths` at commit `sha` in GraphQL queries (`Commit.file`), with no tree listing and no
 * tarball. A record directory holds tens of thousands of entries, so the REST mode lookup lists megabytes per file,
 * and a multi-file PR downloaded and decompressed the whole repository.
 *
 * Returns undefined, so the caller takes its REST or tarball path, unless every file is shown to be exact: present,
 * a regular `100644`/`100755` blob, not binary or truncated, and text whose UTF-8 encoding is exactly `byteSize` bytes
 * with no U+FFFD (what GitHub substitutes for invalid UTF-8). Rate-limit and call-budget errors propagate, as on the
 * REST path; any other failure falls back.
 */
export function graphqlHeadFiles(
  gh: Pick<GitHubClient, "graphqlEffect" | "repo">,
  sha: string,
  paths: readonly string[],
): Effect.Effect<Map<string, { bytes: Buffer; executable: boolean }> | undefined, unknown> {
  return graphqlFileEntries(gh, sha, paths).pipe(
    Effect.map((entries) => {
      if (!entries) return undefined;
      const out = new Map<string, { bytes: Buffer; executable: boolean }>();
      for (const path of paths) {
        const entry = entries.get(path);
        const blob = entry?.object;
        if (!entry || !blob || (entry.mode !== 0o100644 && entry.mode !== 0o100755)) return undefined;
        if (blob.isBinary !== false || blob.isTruncated !== false || typeof blob.text !== "string") return undefined;
        if (typeof blob.byteSize !== "number" || blob.text.includes("\uFFFD")) return undefined;
        const bytes = Buffer.from(blob.text, "utf8");
        if (bytes.length !== blob.byteSize) return undefined;
        out.set(path, { bytes, executable: entry.mode === 0o100755 });
      }
      return out;
    }),
  );
}

/** Files added/modified (exact bytes) and deleted between the base and the test merge commit. */
export interface MergeFileOverlay {
  readonly addedOrModified: Map<string, Buffer>;
  readonly deleted: Set<string>;
}

/**
 * Post-merge changed paths at `merge.sha`: `entry === null` means the path is absent from the merge commit (deleted),
 * and every present file must be an exact regular UTF-8 blob, as in `graphqlHeadFiles`. Any binary, truncated,
 * non-regular, size-mismatched or U+FFFD entry returns undefined so the caller falls back to the merge tarball.
 */
export function graphqlMergeFiles(
  gh: Pick<GitHubClient, "graphqlEffect" | "repo">,
  sha: string,
  paths: readonly string[],
): Effect.Effect<MergeFileOverlay | undefined, unknown> {
  return graphqlFileEntries(gh, sha, paths).pipe(
    Effect.map((entries) => {
      if (!entries || paths.length === 0) return undefined;
      const addedOrModified = new Map<string, Buffer>();
      const deleted = new Set<string>();
      for (const path of paths) {
        if (!entries.has(path)) return undefined;
        const entry = entries.get(path);
        if (entry === null) {
          deleted.add(path);
          continue;
        }
        if (entry === undefined) return undefined;
        const blob = entry.object;
        if (!blob || (entry.mode !== 0o100644 && entry.mode !== 0o100755)) return undefined;
        if (blob.isBinary !== false || blob.isTruncated !== false || typeof blob.text !== "string") return undefined;
        if (typeof blob.byteSize !== "number" || blob.text.includes("\uFFFD")) return undefined;
        const bytes = Buffer.from(blob.text, "utf8");
        if (bytes.length !== blob.byteSize) return undefined;
        addedOrModified.set(path, bytes);
      }
      return { addedOrModified, deleted };
    }),
  );
}

export class HeadTrees {
  private readonly roots = new Map<string, Promise<string>>();
  private readonly heads = new Map<string, { paths: ReadonlySet<string>; root: Promise<string> }>();
  private readonly conflictCheckouts = new Map<string, Promise<ArchiveCheckout>>();
  /** Per validation SHA: one in-flight load shared by concurrent callers, cleared on settle. */
  private readonly validationLoads = new Map<string, Promise<{ repo: ReturnType<typeof loadRepo>; issues: Issue[] }>>();
  /** Per head SHA: paths the tarball held as symlinks, hard links or other non-regular entries (never extracted). */
  private readonly specials = new Map<string, Set<string>>();
  /** Per head SHA: regular file paths carrying executable mode bits (`0o111`) in the archive. */
  private readonly executables = new Map<string, Set<string>>();
  private readonly runExtract = Effect.fn("hygiene.headTrees.extract")(
    { self: this },
    function* (
      this: HeadTrees,
      sha: string,
      paths?: ReadonlySet<string>,
      dir?: string,
      checkout?: ArchiveCheckout,
      shared = false,
    ): Effect.fn.Return<string, unknown> {
      const targetDir = dir ?? join(this.scratch, `tree-${sha}-${randomUUID()}`);
      return yield* Effect.gen({ self: this }, function* () {
        yield* Effect.try({ try: () => mkdirSync(targetDir, { recursive: true }), catch: (e) => e });
        const t = this.times;
        const single = paths?.size === 1 ? paths.values().next().value : undefined;
        const eligibleSingle = single && single.length <= 512 && /^[a-f0-9]{40}$/.test(sha)
          && safeRelative(`repo/${single}`) === single;
        if (eligibleSingle && this.headFiles) {
          const cached = this.headFiles.getEntry(sha, single);
          if (cached) {
            yield* writeSingleHeadFile(targetDir, single, cached.bytes);
            this.specials.set(sha, new Set());
            this.executables.set(sha, cached.executable ? new Set([single]) : new Set());
            t?.count("head_file_cached");
            return targetDir;
          }
        }
        const apiPaths = paths && paths.size > 0 && paths.size <= GRAPHQL_HEAD_FILES_MAX && /^[a-f0-9]{40}$/.test(sha)
            && [...paths].every((p) => p.length <= 512 && safeRelative(`repo/${p}`) === p)
          ? [...paths]
          : undefined;
        if (apiPaths && typeof this.gh.graphqlEffect === "function") {
          const lookup = graphqlHeadFiles(this.gh, sha, apiPaths);
          const got = yield* (t ? t.timeEffect("head_files_graphql", lookup) : lookup);
          if (got) {
            const executable = new Set<string>();
            for (const [path, f] of got) {
              yield* writeSingleHeadFile(targetDir, path, f.bytes);
              if (f.executable) executable.add(path);
              this.headFiles?.rememberBytes(sha, path, f.bytes, f.executable);
            }
            this.specials.set(sha, new Set());
            this.executables.set(sha, executable);
            t?.count("head_files_graphql");
            return targetDir;
          }
        }
        if (eligibleSingle && typeof this.gh.getHeadFile === "function" && typeof this.gh.getHeadFileMode === "function") {
          const isTransient = (error: unknown) =>
            error !== HEAD_FILE_MISS && !(error instanceof RateLimitedError || error instanceof BudgetExhaustedError);
          const fetchHeadFile = this.gh.getHeadFile === defaultGetHeadFile && typeof this.gh.getHeadFileEffect === "function"
            ? this.gh.getHeadFileEffect(sha, single)
            : port(() => this.gh.getHeadFile(sha, single));
          const fetchHeadFileMode = this.gh.getHeadFileMode === defaultGetHeadFileMode && typeof this.gh.getHeadFileModeEffect === "function"
            ? this.gh.getHeadFileModeEffect(sha, single)
            : port(() => this.gh.getHeadFileMode(sha, single));
          const headFileStep = fetchHeadFile.pipe(
            Effect.catchIf(isTransient, () => Effect.succeed(undefined)),
            Effect.filterOrFail((b): b is Buffer => b !== undefined, () => HEAD_FILE_MISS),
          );
          const headModeStep = fetchHeadFileMode.pipe(
            Effect.catchIf(isTransient, () => Effect.succeed(undefined)),
            Effect.filterOrFail((m): m is "100644" | "100755" => m !== undefined, () => HEAD_FILE_MISS),
          );
          const combined = Effect.all([headFileStep, headModeStep], { concurrency: 2 });
          const pair = yield* (t ? t.timeEffect("head_file", combined) : combined).pipe(
            Effect.catchIf((e) => e === HEAD_FILE_MISS, () => Effect.succeed(undefined)),
          );
          if (pair) {
            const [bytes, mode] = pair;
            const executable = mode === "100755";
            yield* writeSingleHeadFile(targetDir, single, bytes);
            this.specials.set(sha, new Set());
            this.executables.set(sha, executable ? new Set([single]) : new Set());
            this.headFiles?.rememberBytes(sha, single, bytes, executable);
            t?.count("head_file_api");
            return targetDir;
          }
        }
        // Includes streamed transfer and decompression even when we only write changed files.
        const filter: TarPathFilter | undefined = paths ?? (checkout ? shouldKeepValidationPath : undefined);
        const effectiveLimits = this.limits ?? (checkout || paths ? HYGIENE_SPOOL_TAR_LIMITS : DEFAULT_TAR_LIMITS);
        const unpackFrom = (body: Download["body"] | AsyncIterable<Uint8Array>) =>
          port(() => extractTarGz(body, targetDir, effectiveLimits, filter, checkout?.add.bind(checkout)));
        // A base checkout reads the copy another instance uploaded, and uploads its own when there is none.
        const store = shared && checkout && !paths && /^[a-f0-9]{40}$/.test(sha) ? this.sharedArchives : undefined;
        let r: TarResult | undefined;
        if (store) {
          const lookup = store.get(sha).pipe(Effect.catch(() => Effect.succeed(undefined)));
          let hit = yield* lookup;
          let counted = "archive_shared_hit";
          if (!hit) {
            t?.count("archive_shared_miss");
            // One instance downloads it; the others wait for its copy, and download it themselves if none comes.
            const mine = yield* store.claim(sha).pipe(Effect.catch(() => Effect.succeed(true)));
            if (!mine) {
              const waitFor = Effect.gen(function* () {
                const until = (yield* Clock.currentTimeMillis) + store.waitMs;
                for (;;) {
                  yield* Effect.sleep(store.pollMs);
                  const got = yield* lookup;
                  if (got || (yield* Clock.currentTimeMillis) >= until) return got;
                }
              });
              hit = yield* (t ? t.timeEffect("archive_shared_wait", waitFor) : waitFor);
              counted = hit ? "archive_shared_waited" : "archive_shared_wait_timeout";
              if (!hit) t?.count(counted);
            } else t?.count("archive_shared_claimed");
          }
          if (hit) {
            const fromShared = unpackFrom(hit);
            r = yield* (t ? t.timeEffect("extract_shared", fromShared) : fromShared).pipe(
              Effect.tap(() => Effect.sync(() => t?.count(counted))),
              // A copy that does not unpack is read from GitHub instead, into an emptied checkout.
              Effect.catch(() => Effect.sync(() => {
                t?.count("archive_shared_bad");
                checkout!.reset();
                return undefined;
              })),
            );
          }
        }
        if (!r) {
          t?.count("archives");
          const download = downloadArchiveWithRetryEffect(this.gh, sha, this.downloadRetry);
          const a = yield* (t ? t.timeEffect("archive", download) : download);
          const file = store ? join(this.scratch, `archive-${sha}-${randomUUID()}.tar.gz`) : undefined;
          const unpack = unpackFrom(file ? teeToFile(a.body, file) : a.body);
          r = yield* (t ? t.timeEffect(paths ? "extract_head" : "extract", unpack) : unpack).pipe(
            Effect.onError(() => Effect.sync(() => file && rmSync(file, { force: true }))),
          );
          if (store && file) {
            const put = store.put(sha, file);
            yield* (t ? t.timeEffect("archive_shared_put", put) : put).pipe(
              Effect.tap((how) => Effect.sync(() => t?.count(how === "stored" ? "archive_shared_stored" : "archive_shared_present"))),
              // The checkout is complete; the next instance will download it from GitHub as well.
              Effect.catch(() => Effect.sync(() => t?.count("archive_shared_put_failed"))),
              Effect.ensuring(Effect.sync(() => rmSync(file, { force: true }))),
            );
          }
        }
        this.specials.set(sha, new Set(r.special));
        this.executables.set(sha, new Set(r.executable ?? []));
        if (eligibleSingle && this.headFiles && r.files === 1 && !r.special.includes(single)) {
          const executable = r.executable?.includes(single) ?? false;
          yield* Effect.try({
            try: () => this.headFiles!.remember(sha, single, join(targetDir, single), executable),
            catch: (e) => e,
          });
        }
        return targetDir;
      }).pipe(
        Effect.onError(() => Effect.sync(() => rmSync(targetDir, { recursive: true, force: true }))),
      );
    },
  );

  private async loadValidationFresh(sha: string, cache?: RecordCache): Promise<{ repo: ReturnType<typeof loadRepo>; issues: Issue[] }> {
    const targetDir = join(this.scratch, `validation-${randomUUID()}`);
    const checkout = new ArchiveCheckout(
      targetDir,
      this.validationByteLimit,
      DEFAULT_ARCHIVE_ENTRY_LIMIT,
      this.validationByteLimit >= 64 * 1024 * 1024 ? this.scratch : null,
    );
    const localIssues: Issue[] = [];
    try {
      await Effect.runPromise(this.extractEffect(sha, undefined, targetDir, checkout));
      checkout.seal();
      this.times?.count(checkout.source ? "tree_memory" : "tree_spill");
      const load = () => loadRepo(targetDir, localIssues, cache, undefined, checkout.source);
      const repo = this.times ? this.times.timeSync("load", load) : load();
      return { repo, issues: localIssues };
    } finally {
      checkout.close();
      rmSync(targetDir, { recursive: true, force: true });
    }
  }

  private readonly runLoadValidationRepo = Effect.fn("hygiene.headTrees.loadValidationRepo")(
    { self: this },
    function* (
      this: HeadTrees,
      sha: string,
      issues: Issue[],
      cache?: RecordCache,
    ): Effect.fn.Return<ReturnType<typeof loadRepo>, unknown> {
      const preparedConflict = this.conflictCheckouts.get(sha);
      if (preparedConflict) {
        const checkout = yield* port(() => preparedConflict);
        this.times?.count(checkout.source ? "tree_memory" : "tree_spill");
        const load = () => loadRepo(checkout.root, issues, cache, undefined, checkout.source);
        return yield* Effect.try({
          try: () => (this.times ? this.times.timeSync("load", load) : load()),
          catch: (e) => e,
        });
      }
      const existing = this.roots.get(sha);
      if (existing) {
        const dir = yield* port(() => existing);
        const load = () => loadRepo(dir, issues, cache, undefined, undefined);
        return yield* Effect.try({
          try: () => (this.times ? this.times.timeSync("load", load) : load()),
          catch: (e) => e,
        });
      }
      let pending = this.validationLoads.get(sha);
      if (!pending) {
        pending = this.loadValidationFresh(sha, cache);
        this.validationLoads.set(sha, pending);
        const clear = () => {
          if (this.validationLoads.get(sha) === pending) this.validationLoads.delete(sha);
        };
        void pending.then(clear, clear);
      }
      const loaded = yield* Effect.tryPromise({ try: () => pending!, catch: (e) => e });
      issues.push(...loaded.issues);
      return loaded.repo;
    },
  );

  private readonly runLoadBaseCheckout = Effect.fn("hygiene.headTrees.loadBaseCheckout")(
    { self: this },
    function* (this: HeadTrees, sha: string): Effect.fn.Return<ArchiveCheckout, unknown> {
      const targetDir = join(this.scratch, `base-${sha.slice(0, 12)}-${randomUUID()}`);
      const checkout = new ArchiveCheckout(
        targetDir,
        this.validationByteLimit,
        DEFAULT_ARCHIVE_ENTRY_LIMIT,
        this.validationByteLimit >= 64 * 1024 * 1024 ? this.scratch : null,
      );
      yield* this.runExtract(sha, undefined, targetDir, checkout, true).pipe(
        Effect.onError(() => Effect.sync(() => checkout.close())),
      );
      this.times?.count(checkout.source ? "tree_memory" : "tree_spill");
      // An unspilled ArchiveCheckout writes no loose files under targetDir; remove the empty scratch dir immediately.
      if (checkout.source) rmSync(targetDir, { recursive: true, force: true });
      return checkout;
    },
  );

  constructor(
    private readonly gh: GitHubClient,
    private readonly scratch = tmpdir(),
    private readonly limits?: TarLimits,
    readonly times?: StepTimes,
    private readonly headFiles?: HeadFileCache,
    private readonly validationByteLimit = VALIDATION_ARCHIVE_BYTE_LIMIT,
    private readonly downloadRetry?: DownloadRetryOptions,
    private readonly sharedArchives?: SharedArchives,
  ) {}

  private extractEffect(sha: string, paths?: ReadonlySet<string>, dir?: string, checkout?: ArchiveCheckout): Effect.Effect<string, unknown> {
    return this.runExtract(sha, paths, dir, checkout);
  }

  /** Effect workflow that loads a validation repo for `sha` with scoped scratch-directory cleanup. */
  loadValidationRepoEffect(sha: string, issues: Issue[], cache?: RecordCache): Effect.Effect<ReturnType<typeof loadRepo>, unknown> {
    return this.runLoadValidationRepo(sha, issues, cache);
  }

  /** Extracts `sha` into a reusable in-memory validation checkout; callers own cleanup of `checkout.root`. */
  loadBaseCheckoutEffect(sha: string): Effect.Effect<ArchiveCheckout, unknown> {
    return this.runLoadBaseCheckout(sha);
  }

  /** A complete head already on disk (e.g. a conflict) needs no second download. */
  async loadValidationRepo(sha: string, issues: Issue[], cache?: RecordCache) {
    return Effect.runPromise(this.loadValidationRepoEffect(sha, issues, cache));
  }

  /** Only full roots can serve merged-tree validation, even for an already inspected PR head. */
  root(sha: string): Promise<string> {
    let p = this.roots.get(sha);
    if (!p) {
      p = Effect.runPromise(this.extractEffect(sha));
      this.roots.set(sha, p);
      void p.catch(() => {
        if (this.roots.get(sha) === p) this.roots.delete(sha);
      });
    }
    return p;
  }

  /** PR metadata and contents only need the changed paths, not a second complete checkout. */
  async prepareHead(sha: string, paths: ReadonlySet<string>): Promise<void> {
    if (!paths.size || this.roots.has(sha) || this.heads.has(sha)) return;
    const root = Effect.runPromise(this.extractEffect(sha, paths));
    this.heads.set(sha, { paths, root });
    try {
      await root;
    } catch (e) {
      if (this.heads.get(sha)?.root === root) this.heads.delete(sha);
      throw e;
    }
  }

  /**
   * Known conflict PR (`mergeable === false`): a single streaming pass over the head tarball writes only `paths` to
   * `targetDir` for `file()`/`isBinary()` inspection while feeding `shouldKeepValidationPath` entries into a
   * spool-backed `ArchiveCheckout` reused by `loadValidationRepo`, avoiding both a second tarball download and a
   * 400k-file loose `/tmp` unpack.
   */
  async prepareConflictHead(sha: string, paths: ReadonlySet<string>): Promise<void> {
    if (this.roots.has(sha) || this.heads.has(sha) || this.conflictCheckouts.has(sha)) return;
    const targetDir = resolve(join(this.scratch, `tree-${sha}-${randomUUID()}`));
    const checkout = new ArchiveCheckout(
      targetDir,
      this.validationByteLimit,
      DEFAULT_ARCHIVE_ENTRY_LIMIT,
      this.validationByteLimit >= 64 * 1024 * 1024 ? this.scratch : null,
    );
    const effectiveLimits = this.limits ?? HYGIENE_SPOOL_TAR_LIMITS;
    const rootPrefix = targetDir + sep;
    const work = Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        yield* Effect.try({ try: () => mkdirSync(targetDir, { recursive: true }), catch: (e) => e });
        const t = this.times;
        t?.count("archives");
        const download = downloadArchiveWithRetryEffect(this.gh, sha, this.downloadRetry);
        const a = yield* (t ? t.timeEffect("archive", download) : download);
        const unpack = port(() =>
          extractTarGz(
            a.body,
            targetDir,
            effectiveLimits,
            (rel) => paths.has(rel) || shouldKeepValidationPath(rel),
            (abs, data) => {
              const rel = abs.startsWith(rootPrefix) ? abs.slice(rootPrefix.length).replaceAll("\\", "/") : "";
              if (paths.has(rel)) {
                mkdirSync(dirname(abs), { recursive: true });
                writeFileSync(abs, data);
              }
              if (shouldKeepValidationPath(rel)) {
                checkout.add(abs, data);
              }
            },
          ),
        );
        const r = yield* (t ? t.timeEffect("extract", unpack) : unpack);
        checkout.seal();
        this.specials.set(sha, new Set(r.special));
        this.executables.set(sha, new Set(r.executable ?? []));
        return { targetDir, checkout };
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            checkout.close();
            rmSync(targetDir, { recursive: true, force: true });
          }),
        ),
      ),
    );
    const rootPromise = work.then((x) => x.targetDir);
    const checkoutPromise = work.then((x) => x.checkout);
    checkoutPromise.catch(() => {});
    if (paths.size > 0) this.heads.set(sha, { paths, root: rootPromise });
    this.conflictCheckouts.set(sha, checkoutPromise);
    try {
      await work;
    } catch (e) {
      if (this.heads.get(sha)?.root === rootPromise) this.heads.delete(sha);
      if (this.conflictCheckouts.get(sha) === checkoutPromise) this.conflictCheckouts.delete(sha);
      throw e;
    }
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

  /** Whether the head tree holds an executable regular file (`mode & 0o111`) at `path`. */
  async isExecutable(sha: string, path: string): Promise<boolean> {
    const head = this.heads.get(sha);
    await (head?.paths.has(path) ? head.root : this.root(sha));
    return this.executables.get(sha)?.has(path) ?? false;
  }

  cleanup(): void {
    const all = [...this.roots.values(), ...Array.from(this.heads.values(), (h) => h.root)];
    for (const p of all) void p.then((d) => rmSync(d, { recursive: true, force: true })).catch(() => {});
    for (const c of this.conflictCheckouts.values()) {
      void c.then((checkout) => {
        checkout.close();
        rmSync(checkout.root, { recursive: true, force: true });
      }).catch(() => {});
    }
    this.heads.clear();
    this.roots.clear();
    this.conflictCheckouts.clear();
    this.validationLoads.clear();
    this.specials.clear();
    this.executables.clear();
  }
}

const defaultLoadValidationRepo = HeadTrees.prototype.loadValidationRepo;

function isBinary(abs: string): boolean {
  const b = readFileSync(abs).subarray(0, 8000);
  return b.includes(0);
}

const STATUS: Record<string, PrFile["status"]> = { added: "added", removed: "removed", modified: "modified", renamed: "renamed", changed: "modified", copied: "added" };

/**
 * Validation work kept by a warm instance between invocations (one per handler, like TrustedConfigLoader).
 * - `records`: parsed front matter and per-record checks via `LeanRecordCache` (SHA-256 content digests and an
 *   unlinked body spool on disk instead of retaining raw file texts and Markdown bodies in V8 heap). Consecutive
 *   trees share almost every file, so a warm evaluation parses and checks only what changed while keeping heap
 *   usage bounded well inside `hygiene`'s 8 GiB RAM even as the repository grows past 700+ MiB.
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

/** Order-independent content key of a designation map. */
export function designationsKey(designations?: ReadonlyMap<string, Designation>): string {
  if (!designations?.size) return "-";
  return createHash("sha1")
    .update(
      [...designations]
        .sort((x, y) => x[0].localeCompare(y[0]))
        .map(([id, d]) => `${id}=${d.verdict}:${d.severity ?? ""}:${d.duplicate_of ?? ""}:${d.effect}:${d.confirmed ? 1 : 0}:${d.at}:${d.proof_related ? 1 : 0}:${d.prover_verified ? 1 : 0}:${d.confidence ?? ""}:${d.unverified_execution ? 1 : 0}`)
        .join(","),
    )
    .digest("base64");
}

/**
 * Warm-container cache of the extracted validation checkout for one base commit (`main`), bounded to a single
 * entry. Concurrent requests for the same SHA share one extraction; a rejected load is evicted immediately so the
 * next invocation retries. Replacing the entry or closing removes any scratch root and prevents late in-flight
 * loads from repopulating the closed cache.
 */
export interface BaseArchiveView {
  readonly checkout: ArchiveCheckout;
  readonly snapshot?: RepoSnapshot;
  readonly baseIndex?: BaseValidationIndex;
  /**
   * Paths that differ between `baseIndex`'s tree and `checkout`/`snapshot` (set on ephemeral `behind` views so the
   * warm `baseIndex` is reused read-only without mutating its append-only follow-up arrays).
   */
  readonly baseIndexDeltaPaths?: ReadonlySet<string>;
}

export interface BaseArchiveLoadOptions {
  /** Trusted policy used to lazily build and incrementally advance `BaseValidationIndex` on the base tree. */
  readonly policy?: Policy;
  /** Parsed-record cache used only for base-tree loads/advances (serialized under the write mutex). */
  readonly records?: RecordCache;
}

interface BaseArchiveEntry {
  sha: string;
  checkout: ArchiveCheckout;
  snapshot?: RepoSnapshot;
  baseIndex?: BaseValidationIndex;
}

/** A base just built in full, to be stored as a snapshot once the run's gate result is posted. */
interface PendingSnapshotWrite {
  entry: BaseArchiveEntry;
  /** The record cache's entries right after the build (the run's head trees change the cache afterwards). */
  table: LeanRecordTable;
}

let exposedGc: (() => void) | null | undefined;

/**
 * A full, synchronous V8 collection. Node exposes `gc` only behind `--expose-gc`; setting the flag at runtime and
 * reading `gc` from a fresh context gives the same function without changing the Lambda's launch flags.
 * Returns false when it is unavailable.
 */
export function fullGarbageCollection(): boolean {
  if (exposedGc === undefined) {
    try {
      setFlagsFromString("--expose-gc");
      const gc: unknown = runInNewContext("gc");
      exposedGc = typeof gc === "function" ? (gc as () => void) : null;
    } catch {
      exposedGc = null;
    }
  }
  if (!exposedGc) return false;
  exposedGc();
  return true;
}

export class BaseArchiveCache {
  private entry: BaseArchiveEntry | undefined;
  private readonly inFlight = new Map<string, Promise<BaseArchiveView>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private closed = false;
  private snapshots: BaseSnapshots | undefined;
  private requestWriter: ((sha: string, requestedBy: string) => Promise<void>) | undefined;
  private pendingWrite: PendingSnapshotWrite | undefined;

  /**
   * `collectGarbage` runs a full collection and returns whether it could. `log` gets the `hygiene.base-reload-*`
   * progress lines (same JSON lines and `fn` as `hygiene.done`).
   */
  constructor(
    private readonly collectGarbage: () => boolean = fullGarbageCollection,
    private readonly log: Logger = makeLogger({ fn: "hygiene" }),
  ) {}

  /**
   * Prebuilt base snapshots (base-snapshots.ts), per HYGIENE_BASE_SNAPSHOT_MODE / _WRITE. Undefined (the default):
   * every full load builds, as before. With `requestWriter` (production: an async invoke of this function), a base a
   * PR run built is stored by a dedicated writer (`buildAndWriteSnapshot`) instead of by the PR run itself.
   */
  useSnapshots(snapshots: BaseSnapshots | undefined, requestWriter?: (sha: string, requestedBy: string) => Promise<void>): void {
    this.snapshots = snapshots;
    this.requestWriter = requestWriter;
  }

  /** The cached base checkout SHA, when one is loaded. */
  get sha(): string | undefined {
    return this.entry?.sha;
  }

  /** Active cached root path (when present), so scratch-dir cleanup never removes a live entry. */
  get activeRoot(): string | undefined {
    return this.entry?.checkout.root;
  }

  /** Read-only view of the warm base entry for ephemeral advance paths (e.g. merge groups). Never mutates the cache. */
  current(): { sha: string; checkout: ArchiveCheckout; snapshot?: RepoSnapshot; baseIndex?: BaseValidationIndex } | undefined {
    const e = this.entry;
    return e ? { sha: e.sha, checkout: e.checkout, snapshot: e.snapshot, baseIndex: e.baseIndex } : undefined;
  }

  /** Serialize all cache mutations (`advance` / full load) while exact hits stay lock-free. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private view(entry: BaseArchiveEntry): BaseArchiveView {
    return { checkout: entry.checkout, snapshot: entry.snapshot, baseIndex: entry.baseIndex };
  }

  private matchesPolicy(index: BaseValidationIndex, policy: Policy): boolean {
    return index.linkTypesKey === linkTypesKey(policy) && index.followUpPolicyKey === followUpPolicyKeyFor(policy);
  }

  /**
   * Builds the snapshot and index the entry lacks. On a full reload this is most of the time: a median of about 286 s
   * of `full-reload:cold` (2026-12-28), recorded as the `base_snapshot` and `base_index` steps when `times` is given.
   */
  private ensurePrepared(entry: BaseArchiveEntry, opts: BaseArchiveLoadOptions, times?: StepTimes): void {
    const policy = opts.policy;
    if (!policy) return;
    if (!entry.snapshot) {
      const build = () => buildRepoSnapshot(entry.checkout.root, entry.checkout, opts.records);
      entry.snapshot = times ? times.timeSync("base_snapshot", build) : build();
    }
    const snapshot = entry.snapshot;
    if (!entry.baseIndex || !this.matchesPolicy(entry.baseIndex, policy)) {
      const build = () => buildBaseValidationIndex(snapshot.repo, policy);
      entry.baseIndex = times ? times.timeSync("base_index", build) : build();
    }
  }

  loadEffect(
    trees: HeadTrees,
    sha: string,
    gh?: GitHubClient,
    opts: BaseArchiveLoadOptions = {},
  ): Effect.Effect<BaseArchiveView, unknown> {
    trees.times?.note("base_sha", sha);
    const hit = this.entry;
    if (
      hit?.sha === sha
      && (!opts.policy || (hit.snapshot !== undefined && hit.baseIndex !== undefined && this.matchesPolicy(hit.baseIndex, opts.policy)))
    ) {
      trees.times?.note("advance_outcome", "hit");
      return Effect.succeed(this.view(hit));
    }
    const existing = this.inFlight.get(sha);
    if (existing) {
      return Effect.tryPromise({
        try: async () => {
          const view = await existing;
          if (!opts.policy) return view;
          if (view.snapshot && view.baseIndex && this.matchesPolicy(view.baseIndex, opts.policy)) return view;
          return this.load(trees, sha, gh, opts);
        },
        catch: (e) => e,
      });
    }
    const promise = this.load(trees, sha, gh, opts);
    this.inFlight.set(sha, promise);
    const clear = () => {
      if (this.inFlight.get(sha) === promise) this.inFlight.delete(sha);
    };
    void promise.then(clear, clear);
    return Effect.tryPromise({ try: () => promise, catch: (e) => e });
  }

  private async load(
    trees: HeadTrees,
    sha: string,
    gh: GitHubClient | undefined,
    opts: BaseArchiveLoadOptions,
  ): Promise<BaseArchiveView> {
    return this.serialize(async () => {
      const times = trees.times;
      // No local may keep the old entry past the full-reload drop below, or it stays reachable while the new base
      // is built (two full trees again).
      if (this.entry?.sha === sha) {
        if (opts.policy) this.ensurePrepared(this.entry, opts, times);
        times?.note("advance_outcome", "hit");
        return this.view(this.entry);
      }
      let previous = this.entry;
      let reloadReason = !previous ? "cold" : !previous.checkout.source ? "spilled" : !gh ? "no-client" : "unknown";
      if (gh && previous && previous.checkout.source) {
        if (opts.policy) this.ensurePrepared(previous, opts, times);
        // Enforce: a long walk forward (many hops, mostly GitHub waits) loses to restoring the target's snapshot.
        const preferReload = this.snapshotPreferReload(sha, opts);
        const advanced = await Effect.runPromise(advanceBaseCheckoutEffect(gh, previous.sha, previous.checkout, sha, {
          shouldKeepPath: shouldKeepValidationPath,
          isRateLimitError: isGitHubRateLimitError,
          times: trees.times,
          onFallback: (reason) => {
            reloadReason = reason;
          },
          ...(preferReload ? { preferReload } : {}),
        }));
        if (advanced) {
          const advanceAdded = new Set(advanced.delta.addedOrModified.keys());
          const advanceDeleted = advanced.delta.deleted;
          const emptyDelta = advanceAdded.size === 0 && advanceDeleted.size === 0;
          times?.note("advance_outcome", advanceOutcome(advanced));
          if (!advanced.commitAsBase) times?.count("base_archive_behind");
          else if (advanced.checkout === previous.checkout && emptyDelta) times?.count("base_archive_identical");
          else times?.count("base_archive_advance");
          if (!advanced.commitAsBase) {
            // Ephemeral behind-base view: never pass `opts.records` (prevents spool/cache pollution) and never call
            // `advanceBaseValidationIndex` (prevents mutating warm follow-up arrays). Reuse `previous.baseIndex`
            // read-only by carrying `baseIndexDeltaPaths` into scoped validation.
            const nextSnapshot = previous.snapshot
              ? (emptyDelta
                ? previous.snapshot
                : patchRepoSnapshot(previous.snapshot, advanced.checkout, {
                    addedOrModified: advanceAdded,
                    deleted: advanceDeleted,
                  }))
              : undefined;
            const reusableIndex = previous.baseIndex && (!opts.policy || this.matchesPolicy(previous.baseIndex, opts.policy))
              ? previous.baseIndex
              : undefined;
            return {
              checkout: advanced.checkout,
              snapshot: nextSnapshot,
              baseIndex: reusableIndex,
              ...(reusableIndex && !emptyDelta ? { baseIndexDeltaPaths: new Set<string>([...advanceAdded, ...advanceDeleted]) } : {}),
            };
          }
          const nextSnapshot = previous.snapshot
            ? (emptyDelta
              ? previous.snapshot
              : patchRepoSnapshot(previous.snapshot, advanced.checkout, {
                  addedOrModified: advanceAdded,
                  deleted: advanceDeleted,
                }, {
                  cache: opts.records,
                  evictDeletedFromCache: true,
                }))
            : undefined;
          let nextIndex: BaseValidationIndex | undefined;
          if (emptyDelta && previous.baseIndex && (!opts.policy || this.matchesPolicy(previous.baseIndex, opts.policy))) {
            nextIndex = previous.baseIndex;
          } else if (previous.baseIndex && previous.snapshot && nextSnapshot && opts.policy) {
            nextIndex = advanceBaseValidationIndex(
              previous.baseIndex,
              previous.snapshot.repo,
              nextSnapshot.repo,
              { addedOrModified: advanceAdded, deleted: advanceDeleted },
              opts.policy,
            );
          }
          if (!this.closed) {
            const nextEntry: BaseArchiveEntry = { sha, checkout: advanced.checkout, snapshot: nextSnapshot, baseIndex: nextIndex };
            if (opts.policy) this.ensurePrepared(nextEntry, opts, times);
            if (previous.checkout !== advanced.checkout && this.inFlight.size <= 1) {
              previous.checkout.close();
            }
            this.entry = nextEntry;
            this.pendingWrite = undefined;
            return this.view(nextEntry);
          }
          return { checkout: advanced.checkout, snapshot: nextSnapshot, baseIndex: nextIndex };
        }
        if (this.closed) return this.view(previous);
      }
      times?.note("advance_outcome", `full-reload:${reloadReason}`);
      // Full reload: let go of the old base (checkout, snapshot and index) before building the new one. Holding it
      // until the new one was ready kept two full trees live at peak; on 2026-12-24/25 hygiene (10 GB) hit
      // 41 Runtime.OutOfMemory in 6 h, p50 max memory 10,218 MB. If this load fails, the next one starts cold.
      // This holds for a base BEHIND the warm one too (`full-reload:behind:<reason>`): a behind base within the
      // advance limits is served above as an ephemeral overlay on the warm entry, but a full ephemeral load beside the
      // warm entry would be two full trees again (about 5 GB each: checkout bytes, parsed records, index), so the warm
      // entry moves back. The next request for current main walks it forward again in hops, without a tarball.
      if (previous) {
        this.entry = undefined;
        this.pendingWrite = undefined;
        if (this.inFlight.size <= 1) previous.checkout.close();
        rmSync(previous.checkout.root, { recursive: true, force: true });
        previous = undefined;
        this.reclaimMemory(times);
      }
      const checkout = await Effect.runPromise(trees.loadBaseCheckoutEffect(sha));
      if (!checkout.source || this.closed) {
        if (this.closed) checkout.close();
        rmSync(checkout.root, { recursive: true, force: true });
        return { checkout };
      }
      checkout.seal();
      const entry: BaseArchiveEntry = { sha, checkout };
      let built = false;
      try {
        if (opts.policy) {
          // A 600 s timeout never reaches `hygiene.done`, so this line is the only record of how the reload got here.
          // It is written synchronously before the build blocks the event loop. Numbers and short notes only.
          const reloadOutcome = `full-reload:${reloadReason}`;
          const before = times ? { snapshot: times.stepMs("base_snapshot"), index: times.stepMs("base_index") } : undefined;
          this.progress("hygiene.base-reload-prepare", () => ({
            base_sha: sha,
            advance_outcome: reloadOutcome,
            reload_reason: reloadReason,
            ...(times ? baseReloadProgress(times) : {}),
            rss_mb: Math.round(process.memoryUsage.rss() / 2 ** 20),
          }));
          if (!(await this.prepareFromSnapshot(entry, opts, times))) {
            this.ensurePrepared(entry, opts, times);
            built = true;
          }
          this.progress("hygiene.base-reload-prepared", () => ({
            base_sha: sha,
            advance_outcome: reloadOutcome,
            ...(times && before
              ? {
                  base_snapshot_ms: Math.round(times.stepMs("base_snapshot") - before.snapshot),
                  base_index_ms: Math.round(times.stepMs("base_index") - before.index),
                  elapsed_ms: times.report().total,
                }
              : {}),
            rss_mb: Math.round(process.memoryUsage.rss() / 2 ** 20),
            // How the build read the checkout's spool: misses vs blocks shows re-decoding, peak_array_buffers_mb the
            // decoded blocks alive at once (sampled).
            ...(checkout.spoolStats ? { spool: checkout.spoolStats } : {}),
          }));
        }
      } catch (e) {
        checkout.close();
        rmSync(checkout.root, { recursive: true, force: true });
        throw e;
      }
      if (this.closed) {
        checkout.close();
        rmSync(checkout.root, { recursive: true, force: true });
        return { checkout: entry.checkout, snapshot: entry.snapshot, baseIndex: entry.baseIndex };
      }
      this.entry = entry;
      if (built && this.snapshots?.settings.write && opts.records instanceof LeanRecordCache && entry.snapshot && entry.baseIndex) {
        this.pendingWrite = { entry, table: opts.records.exportTable() };
      }
      return this.view(entry);
    });
  }

  /** Key of the snapshot a full load of `sha` with `opts` would use, when snapshots are on and the cache is lean. */
  private snapshotParts(sha: string, opts: BaseArchiveLoadOptions): BaseSnapshotKeyParts | undefined {
    const s = this.snapshots;
    if (!s || !opts.policy || !(opts.records instanceof LeanRecordCache)) return undefined;
    return s.keyParts(sha, linkTypesKey(opts.policy), followUpPolicyKeyFor(opts.policy));
  }

  /**
   * Enforce only: whether a warm hop walk `aheadBy` commits long should give way to restoring the stored snapshot of
   * `sha`. The store is asked (one HEAD, bounded by EXISTS_TIMEOUT_MS) only for walks longer than `walkMaxCommits`.
   */
  private snapshotPreferReload(sha: string, opts: BaseArchiveLoadOptions): ((aheadBy: number) => Promise<boolean>) | undefined {
    const s = this.snapshots;
    if (s?.mode !== "enforce" || s.settings.walkMaxCommits <= 0) return undefined;
    const parts = this.snapshotParts(sha, opts);
    if (!parts) return undefined;
    const walkMax = s.settings.walkMaxCommits;
    return async (aheadBy) => aheadBy > walkMax && (await s.exists(parts));
  }

  /**
   * On a full load, after the previous base was let go and the checkout is unpacked (the restore needs its root):
   * - shadow (sampled): restore the stored snapshot, compare its digest, drop it and collect garbage, so the build
   *   that follows never runs beside a restored graph. Returns false.
   * - enforce: restore it into `entry` and the record cache instead of building. Returns true when it did; on any
   *   failure nothing of the restore is kept, the reason is logged and the caller builds.
   */
  private async prepareFromSnapshot(entry: BaseArchiveEntry, opts: BaseArchiveLoadOptions, times?: StepTimes): Promise<boolean> {
    const s = this.snapshots;
    if (!s || s.mode === "off") return false;
    const parts = this.snapshotParts(entry.sha, opts);
    if (!parts) {
      s.emit("skip", "skipped", { reason: "no-lean-cache", base_sha: entry.sha });
      return false;
    }
    const records = opts.records as LeanRecordCache;
    if (s.mode === "shadow") {
      if (!s.sampleShadow()) return false;
      // A warm record cache holds the previous base's records, most of a graph: a restore beside it would hold
      // nearly two. Shadow only observes, so it runs on true cold loads only and never clears the cache.
      if (records.size > 0) {
        s.emit("skip", "skipped", { reason: "shadow-warm-cache", base_sha: entry.sha, cached: records.size });
        return false;
      }
      await s.shadow(parts, entry.checkout.root, records);
      times?.note("base_snapshot", "shadow");
      this.reclaimMemory(times);
      return false;
    }
    const t0 = performance.now();
    try {
      if (records.size > 0) {
        // A warm reload: the record cache still holds the previous base's records (the build would reuse them; a
        // restore replaces them all). Restoring beside them would hold nearly two graphs, so let them go first, but
        // only when there is a snapshot to restore: without one the build keeps its cache hits.
        if (!(await s.exists(parts))) {
          s.emit("restore", "miss", { reason: "not-found", base_sha: entry.sha, ms: Math.round(performance.now() - t0) });
          times?.note("base_snapshot", "miss");
          return false;
        }
        const cached = records.size;
        records.clear();
        this.reclaimMemory(times);
        s.emit("restore", "cache-cleared", { base_sha: entry.sha, cached });
      }
      const r = await s.restore(parts, entry.checkout.root, records);
      if (!r) {
        s.emit("restore", "miss", { reason: "not-found", base_sha: entry.sha, ms: Math.round(performance.now() - t0) });
        times?.note("base_snapshot", "miss");
        return false;
      }
      if (this.closed) {
        r.restored.spool.close();
        return false;
      }
      try {
        records.adopt(r.restored.table, r.restored.spool);
      } catch (e) {
        r.restored.spool.close();
        throw e;
      }
      entry.snapshot = r.restored.snapshot;
      entry.baseIndex = r.restored.baseIndex;
      const ms = performance.now() - t0;
      times?.add("base_snapshot_restore", ms);
      times?.note("base_snapshot", "restored");
      s.emit("restore", "restored", {
        base_sha: entry.sha,
        ms: Math.round(ms),
        bytes: r.bytes,
        download_ms: Math.round(r.downloadMs),
        deserialize_ms: Math.round(r.restored.deserializeMs),
        fixup_ms: Math.round(r.restored.fixupMs),
        records: r.restored.table.paths.length,
      });
      return true;
    } catch (e) {
      s.emit("restore", "fallback", { reason: snapshotFailureReason(e), base_sha: entry.sha, ms: Math.round(performance.now() - t0) });
      times?.note("base_snapshot", "fallback");
      // Whatever the failed restore decoded is unreachable now: collect it before the build allocates.
      this.reclaimMemory(times);
      return false;
    }
  }

  /**
   * Stores the snapshot of the base this instance just built in full, if there is one to store. Called once the run's
   * gate result is posted, so it never delays a check. Waits for any load in progress and holds loads back while it
   * runs (it reads the graph). Never rejects: every outcome is a `hygiene.base-snapshot` line.
   */
  writePendingSnapshot(ctx: { writer: string; elapsedMs: number }): Promise<void> {
    if (!this.pendingWrite || !this.snapshots) return Promise.resolve();
    return this.serialize(async () => {
      const pending = this.pendingWrite;
      const s = this.snapshots;
      this.pendingWrite = undefined;
      if (!pending || !s || this.closed) return;
      const e = pending.entry;
      if (this.entry !== e || !e.snapshot || !e.baseIndex) {
        s.emit("skip", "skipped", { reason: "entry-changed", base_sha: e.sha });
        return;
      }
      const requestWriter = this.requestWriter;
      if (requestWriter) {
        const parts = s.keyParts(e.sha, e.baseIndex.linkTypesKey, e.baseIndex.followUpPolicyKey);
        await s.requestWrite(parts, () => requestWriter(e.sha, ctx.writer));
        return;
      }
      await s.write({ sha: e.sha, snapshot: e.snapshot, baseIndex: e.baseIndex }, pending.table, {
        writer: ctx.writer,
        elapsedMs: ctx.elapsedMs,
        collectGarbage: this.collectGarbage,
      });
    }).catch(() => undefined);
  }

  /**
   * The dedicated writer (a `hygiene.base-snapshot-write` invocation, main.ts): builds `sha` in full and stores its
   * snapshot under WRITER_LIMITS. It starts from nothing: a warm base would be walked forward rather than built (and a
   * walked base is never written), and the previous base's records would share the memory the write needs. It drops
   * the built base's checkout before the write and its snapshot and index after it, so the instance ends like one after
   * `release` (no base; the record cache keeps its records for the next build). Returns the outcome
   * for the invocation's log line; the store's own lines say why.
   */
  async buildAndWriteSnapshot(
    trees: HeadTrees,
    sha: string,
    opts: BaseArchiveLoadOptions & { policy: Policy; records: RecordCache },
    ctx: { writer: string },
  ): Promise<string> {
    const s = this.snapshots;
    if (!s || !s.settings.write) return "write-off";
    const parts = this.snapshotParts(sha, opts);
    if (!parts) return "no-lean-cache";
    if (await s.exists(parts)) {
      s.emit("skip", "skipped", { reason: "present", base_sha: sha });
      return "present";
    }
    await this.release(trees.times);
    const records = opts.records as LeanRecordCache;
    if (records.size > 0) {
      await this.serialize(async () => {
        records.clear();
        this.reclaimMemory(trees.times);
      });
    }
    await Effect.runPromise(this.loadEffect(trees, sha, undefined, opts));
    const outcome = await this.serialize(async () => {
      let pending = this.pendingWrite;
      this.pendingWrite = undefined;
      let e = pending?.entry;
      if (!pending || !e || this.closed || this.entry !== e || e.sha !== sha || !e.snapshot || !e.baseIndex) {
        s.emit("skip", "skipped", { reason: "not-built", base_sha: sha });
        return "not-built";
      }
      const base = { sha: e.sha, snapshot: e.snapshot, baseIndex: e.baseIndex };
      const table = pending.table;
      // The graph holds the checkout root as a string only, never the checkout: let go of its spool/buffers
      // before the write allocates. The instance is cold afterwards, like any instance after a release.
      this.entry = undefined;
      e.checkout.close();
      rmSync(e.checkout.root, { recursive: true, force: true });
      e = undefined;
      pending = undefined;
      return s.write(base, table, {
        writer: ctx.writer,
        elapsedMs: 0,
        collectGarbage: this.collectGarbage,
        limits: WRITER_LIMITS,
      });
    });
    // The snapshot, index and checkout are unreachable now (the record cache keeps its records, as after `release`):
    // collect them before this instance's next event loads a base beside them.
    this.reclaimMemory(trees.times);
    return outcome;
  }

  /** Writes a progress line; a logging failure never changes the load. */
  private progress(msg: string, fields: () => Record<string, unknown>): void {
    try {
      this.log.info(msg, fields());
    } catch {
      // Diagnostics only.
    }
  }

  /**
   * Let go of the warm base (checkout, snapshot and index) without closing the cache, after any load in progress.
   * Resolves true when an entry was dropped. The next load starts cold.
   */
  release(times?: StepTimes): Promise<boolean> {
    return this.serialize(async () => {
      const current = this.entry;
      if (current === undefined) return false;
      this.entry = undefined;
      this.pendingWrite = undefined;
      if (this.inFlight.size === 0) current.checkout.close();
      rmSync(current.checkout.root, { recursive: true, force: true });
      this.reclaimMemory(times);
      return true;
    });
  }

  /**
   * Collect the dropped base now, before the next full load allocates. Unreachable is not freed: on 2026-12-26 warm
   * containers that dropped their base and then loaded a full tree peaked at 10,003-10,060 MB RSS and many died with
   * Runtime.OutOfMemory, where the same load in a fresh process peaks at 8.0-8.2 GB.
   */
  private reclaimMemory(times?: StepTimes): void {
    const before = process.memoryUsage.rss();
    if (!this.collectGarbage()) return;
    times?.note("base_reclaim_rss_mb", `${Math.round(before / 2 ** 20)}->${Math.round(process.memoryUsage.rss() / 2 ** 20)}`);
  }

  close(): void {
    this.closed = true;
    this.inFlight.clear();
    this.pendingWrite = undefined;
    if (this.entry) {
      this.entry.checkout.close();
      rmSync(this.entry.checkout.root, { recursive: true, force: true });
    }
    this.entry = undefined;
  }
}

/** Steps of the base download that `hygiene.base-reload-prepare` reports (ms). */
const BASE_RELOAD_STEPS = ["archive", "extract", "extract_shared", "archive_shared_wait", "archive_shared_put"] as const;
/** Shared-archive counters that `hygiene.base-reload-prepare` reports, by their `archive_shared_` suffix. */
const BASE_RELOAD_SHARED = ["hit", "miss", "claimed", "waited", "wait_timeout"] as const;

/** Elapsed time, download step times and shared-archive path of this invocation so far: numbers only. */
function baseReloadProgress(times: StepTimes): Record<string, unknown> {
  const report = times.report();
  const stepMs: Record<string, number> = {};
  for (const step of BASE_RELOAD_STEPS) if (report[step] !== undefined) stepMs[step] = report[step];
  const shared: Record<string, number> = {};
  for (const key of BASE_RELOAD_SHARED) {
    const n = report[`archive_shared_${key}`];
    if (n !== undefined) shared[key] = n;
  }
  return { elapsed_ms: report.total, step_ms: stepMs, shared_archive: shared };
}

/** `advance_outcome` for the `hygiene.done` line: `identical`, `advanced:hops=N` or `behind-ephemeral:hops=N`. */
function advanceOutcome(advanced: AdvanceBaseResult): string {
  if (!advanced.commitAsBase) return `behind-ephemeral:hops=${advanced.hops}`;
  return advanced.hops === 0 ? "identical" : `advanced:hops=${advanced.hops}`;
}

/** Cache scope key for a PR's changed paths: SHA-1 of the JSON-encoded sorted unique paths. */
export function scopeKeyFor(paths: readonly string[]): string {
  const unique = [...new Set(paths)].sort();
  return createHash("sha1").update(JSON.stringify(unique)).digest("base64");
}

export class TreeValidation {
  readonly records: RecordCache;
  readonly baseArchives = new BaseArchiveCache();
  private readonly results = new Map<string, { policy: Policy; governance: GovernanceRoster; issues: readonly Issue[] }>();
  constructor(
    private readonly maxResults = 32,
    private readonly today: () => string = () => new Date().toISOString().slice(0, 10),
    spoolDir = tmpdir(),
  ) {
    this.records = new LeanRecordCache(spoolDir);
  }

  /** Release the underlying body spool and cached base checkout when this cache is no longer needed. */
  close(): void {
    this.baseArchives.close();
    if (this.records instanceof LeanRecordCache) this.records.close();
  }

  /** UTC date (`YYYY-MM-DD`) used for both cache keying and submission-mode prior-work citation checks (#55940). */
  currentDay(): string {
    return this.today();
  }

  get(
    sha: string,
    trusted: TrustedConfig,
    tiers?: ReadonlyMap<number, Tier>,
    designations?: ReadonlyMap<string, Designation>,
    scopeKey = "",
  ): readonly Issue[] | undefined {
    const base = `${sha}:${this.today()}:${tiersKey(tiers)}:${designationsKey(designations)}`;
    const full = this.results.get(base);
    if (full) {
      if (full.policy !== trusted.policy || full.governance !== trusted.governance) return undefined;
      this.results.delete(base); // most recently used last
      this.results.set(base, full);
      return full.issues;
    }
    if (scopeKey === "") return undefined;
    const k = `${base}:scope=${scopeKey}`;
    const r = this.results.get(k);
    if (!r || r.policy !== trusted.policy || r.governance !== trusted.governance) return undefined;
    this.results.delete(k);
    this.results.set(k, r);
    return r.issues;
  }

  set(
    sha: string,
    trusted: TrustedConfig,
    issues: Issue[],
    tiers?: ReadonlyMap<number, Tier>,
    designations?: ReadonlyMap<string, Designation>,
    scopeKey = "",
  ): void {
    const base = `${sha}:${this.today()}:${tiersKey(tiers)}:${designationsKey(designations)}`;
    const k = scopeKey === "" ? base : `${base}:scope=${scopeKey}`;
    this.results.delete(k);
    this.results.set(k, { policy: trusted.policy, governance: trusted.governance, issues: Object.freeze([...issues]) });
    while (this.results.size > this.maxResults) this.results.delete(this.results.keys().next().value!);
  }
}

/** Effect workflow for `validateHeadTree`: validates the tree at `sha` with the trusted policy and roster. */
export const validateHeadTreeEffect = Effect.fn("hygiene.validateHeadTree")(function* (
  trees: HeadTrees,
  trusted: TrustedConfig,
  sha: string,
  paths: string[],
  o: { tiers?: ReadonlyMap<number, Tier>; designations?: ReadonlyMap<string, Designation>; memo?: TreeValidation } = {},
): Effect.fn.Return<Issue[], unknown> {
  const t = trees.times;
  const memo = o.memo;
  const known = memo?.get(sha, trusted, o.tiers, o.designations);
  if (known) {
    t?.count("tree_cached");
    return keepTreeIssues([...known], paths);
  }
  const issues: Issue[] = [];
  const cache = memo?.records;
  const repo = yield* (
    trees.loadValidationRepo === defaultLoadValidationRepo
      ? trees.loadValidationRepoEffect(sha, issues, cache)
      : port(() => trees.loadValidationRepo(sha, issues, cache))
  );
  repo.governance = trusted.governance;
  const submissionDate = memo ? memo.currentDay() : new Date().toISOString().slice(0, 10);
  const now = new Date(`${submissionDate}T00:00:00Z`);
  const check = () =>
    validateContent(repo, trusted.policy, {
      tiers: o.tiers,
      designations: o.designations,
      cache,
      // When `memo` caches full-tree issues per SHA+day across PRs in a merge group, keep submissionDate active on the
      // whole tree (keepTreeIssues filters strictly to `paths`); without `memo`, restrict submission mode to `paths`.
      ...(memo ? {} : { citationSubmissionPaths: new Set(paths) }),
      submissionDate,
      now,
    });
  const validated = yield* Effect.try({
    try: () => (t ? t.timeSync("validate", check) : check()),
    catch: (e) => e,
  });
  issues.push(...validated);
  memo?.set(sha, trusted, issues, o.tiers, o.designations);
  return keepTreeIssues(issues, paths);
});

/** `validate` on the tree at `sha` with the TRUSTED policy and roster; issues restricted to changed paths. */
export async function validateHeadTree(
  trees: HeadTrees, trusted: TrustedConfig, sha: string, paths: string[],
  o: { tiers?: ReadonlyMap<number, Tier>; designations?: ReadonlyMap<string, Designation>; memo?: TreeValidation } = {},
): Promise<Issue[]> {
  return Effect.runPromise(validateHeadTreeEffect(trees, trusted, sha, paths, o));
}

/** What merging the PR into its base gives: GitHub's test merge commit, a conflict, or a PR that is no longer open. */
export type MergeResult = { state: "merged"; sha: string; baseSha?: string } | { state: "conflict" } | { state: "closed" };

export interface MergeResultOptions {
  /** Reads of the PR before giving up (GitHub computes the test merge in the background). */
  attempts?: number;
  delayMs?: number;
  sleep?: Sleep;
}

/** Default waits before the first re-reads of a pending test merge; later waits are 3 s. */
const DEFAULT_MERGE_RESULT_DELAYS_MS: readonly number[] = [1000, 2000];

/** Thrown when GitHub has no current test merge yet. The invocation fails, so Lambda retries it; nothing is posted. */
export class MergeResultPendingError extends Error {
  constructor(readonly pr: number) {
    super(`hygiene: merge result of PR ${pr} not yet available`);
    this.name = "MergeResultPendingError";
  }
}

/** Effect workflow for `resolveMergeResult`: polls GitHub's test merge commit using `Schedule` until ready or exhausted. */
export const resolveMergeResultEffect = Effect.fn("hygiene.resolveMergeResult")(function* (
  gh: GitHubClient,
  number: number,
  headSha: string,
  o: MergeResultOptions = {},
): Effect.fn.Return<MergeResult, unknown> {
  const attempts = Math.ceil(o.attempts ?? 9);
  if (!(attempts > 0)) return yield* Effect.fail(new MergeResultPendingError(number));
  // GitHub usually has the test merge within a second or two, so the default waits ramp 1 s, 2 s, then 3 s (21 s over
  // 9 reads, as the flat 3 s over 8 reads did) instead of always sleeping 3 s. An explicit delayMs stays flat.
  const delays = o.delayMs === undefined ? DEFAULT_MERGE_RESULT_DELAYS_MS : [];
  const flatDelayMs = o.delayMs ?? 3000;
  let waits = 0;
  const read = Effect.gen(function* (): Effect.gen.Return<MergeResult | undefined, unknown> {
    const p = yield* port(() => gh.getPr(number));
    if (p.state !== "open") return { state: "closed" };
    if (p.head.sha !== headSha) return yield* Effect.fail(new Error("hygiene: PR head changed during evaluation"));
    if (p.mergeable === false) return { state: "conflict" };
    const sha = p.merge_commit_sha;
    if (p.mergeable !== true || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return undefined;
    const parents = yield* port(() => gh.getCommitParents(sha));
    if (parents.length === 2 && parents[1] === headSha) return { state: "merged", sha, baseSha: parents[0] };
    return undefined;
  });
  const poll = Schedule.recurs(attempts - 1).pipe(
    Schedule.while(({ input }) => input === undefined),
    Schedule.tap(() => retryDelay(delays[waits++] ?? flatDelayMs, o.sleep)),
  );
  const result = yield* Effect.repeat(read, { schedule: poll });
  if (!result) return yield* Effect.fail(new MergeResultPendingError(number));
  return result;
});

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
  return runHttpClient(resolveMergeResultEffect(gh, number, headSha, o));
}

/** Effect workflow for `validateMergeTree`: validates either the merge group commit or resolved PR merge tree. */
export const validateMergeTreeEffect = Effect.fn("hygiene.validateMergeTree")(function* (
  gh: GitHubClient,
  trees: HeadTrees,
  trusted: TrustedConfig,
  pr: { number: number; head_sha: string },
  paths: string[],
  o: MergeResultOptions & {
    groupSha?: string;
    tiers?: ReadonlyMap<number, Tier>;
    designations?: ReadonlyMap<string, Designation>;
    memo?: TreeValidation;
    overlayPaths?: readonly string[];
    filesIncomplete?: boolean;
  } = {},
): Effect.fn.Return<Issue[], unknown> {
  const v = { tiers: o.tiers, designations: o.designations, memo: o.memo };
  const t = trees.times;
  const memo = o.memo;
  const onlyPaths = new Set(paths);
  const scopeKey = scopeKeyFor(paths);
  // A full-tree validation loads a whole tarball (about 2.5 GB, then parsed records) beside the warm base (6-8 GB).
  // Together they pass hygiene's 10 GB: on 2026-12-26 a warm container's second request (a conflict, a closed PR,
  // or a PR past the overlay limits) died with Runtime.OutOfMemory about 66 s in, 108 times an hour, and the next
  // request paid a 280 s cold load anyway. Dropping the warm base first costs that same cold load without the crash.
  const releaseBaseBeforeFullTree = (sha: string): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      if (!memo || memo.get(sha, trusted, o.tiers, o.designations)) return;
      const released = yield* Effect.tryPromise({ try: () => memo.baseArchives.release(t), catch: (e) => e });
      if (released) t?.count("base_released");
    });
  const validatePatched = (
    targetSha: string,
    base: BaseArchiveView,
    overlay: RecordCheckout,
    deltaAdded: ReadonlySet<string>,
    deltaDeleted: ReadonlySet<string>,
  ): Effect.Effect<Issue[] | undefined, unknown> =>
    Effect.gen(function* () {
      // A spilled base checkout has no in-memory source view; fall back to the full tree tarball.
      if (!base.checkout.source) return undefined;
      const issues: Issue[] = [];
      const deltaPaths = base.baseIndexDeltaPaths
        ? new Set<string>([...base.baseIndexDeltaPaths, ...deltaAdded, ...deltaDeleted])
        : new Set<string>([...deltaAdded, ...deltaDeleted]);
      let repo: ReturnType<typeof loadRepo>;
      if (base.snapshot) {
        const snapshot = base.snapshot;
        const patch = () => patchRepoSnapshot(snapshot, overlay, { addedOrModified: deltaAdded, deleted: deltaDeleted });
        const patched = yield* Effect.try({ try: () => (t ? t.timeSync("load", patch) : patch()), catch: (e) => e });
        issues.push(...patched.issues);
        repo = { ...patched.repo, governance: trusted.governance };
      } else {
        const cache = memo?.records;
        const load = () => loadRepo(base.checkout.root, issues, cache, undefined, overlay);
        const loaded = yield* Effect.try({ try: () => (t ? t.timeSync("load", load) : load()), catch: (e) => e });
        loaded.governance = trusted.governance;
        repo = loaded;
      }
      const submissionDate = memo ? memo.currentDay() : new Date().toISOString().slice(0, 10);
      const now = new Date(`${submissionDate}T00:00:00Z`);
      const check = () =>
        validateContent(repo, trusted.policy, {
          tiers: o.tiers,
          designations: o.designations,
          cache: undefined,
          ...(memo ? {} : { citationSubmissionPaths: new Set(paths) }),
          submissionDate,
          now,
          onlyPaths,
          ...(base.baseIndex ? { baseIndex: base.baseIndex, deltaPaths } : {}),
        });
      const validated = yield* Effect.try({ try: () => (t ? t.timeSync("validate", check) : check()), catch: (e) => e });
      issues.push(...validated);
      memo?.set(targetSha, trusted, issues, o.tiers, o.designations, scopeKey);
      return keepTreeIssues(issues, paths);
    });
  if (o.groupSha) {
    const groupSha = o.groupSha;
    if (memo) {
      const known = memo.get(groupSha, trusted, o.tiers, o.designations, scopeKey);
      if (known) {
        t?.count("tree_cached");
        return keepTreeIssues([...known], paths);
      }
      const entry = memo.baseArchives.current();
      if (entry && entry.checkout.source && typeof gh.compareCommits === "function" && typeof gh.graphqlEffect === "function") {
        t?.note("base_sha", entry.sha);
        const advanced = yield* advanceBaseCheckoutEffect(gh, entry.sha, entry.checkout, groupSha, {
          shouldKeepPath: shouldKeepValidationPath,
          isRateLimitError: isGitHubRateLimitError,
          times: trees.times,
          onFallback: (reason) => t?.note("advance_outcome", `group-full-load:${reason}`),
        });
        if (advanced) {
          t?.note("advance_outcome", `group-${advanceOutcome(advanced)}`);
          if (!advanced.commitAsBase) t?.count("base_archive_behind");
          else if (advanced.checkout === entry.checkout && advanced.delta.addedOrModified.size === 0 && advanced.delta.deleted.size === 0) t?.count("base_archive_identical");
          else t?.count("base_archive_advance");
          const baseView: BaseArchiveView = { checkout: entry.checkout, snapshot: entry.snapshot, baseIndex: entry.baseIndex };
          const result = yield* validatePatched(
            groupSha,
            baseView,
            advanced.checkout,
            new Set(advanced.delta.addedOrModified.keys()),
            advanced.delta.deleted,
          );
          if (result) {
            t?.count("base_tree_overlay");
            return result;
          }
        }
      }
    }
    return yield* validateHeadTreeEffect(trees, trusted, groupSha, paths, v);
  }
  const merge = yield* resolveMergeResultEffect(gh, pr.number, pr.head_sha, o);
  if (merge.state === "merged") {
    const known = memo?.get(merge.sha, trusted, o.tiers, o.designations, scopeKey);
    if (known) {
      t?.count("tree_cached");
      return keepTreeIssues([...known], paths);
    }
    const baseSha = merge.baseSha;
    const deltaPaths = o.overlayPaths ?? paths;
    const overlayEligible = !o.filesIncomplete
      && typeof baseSha === "string" && /^[0-9a-f]{40}$/.test(baseSha)
      && deltaPaths.length > 0 && deltaPaths.length <= GRAPHQL_HEAD_FILES_MAX
      && typeof gh.graphqlEffect === "function"
      && deltaPaths.every((p) => p.length <= 512 && safeRelative(`repo/${p}`) === p);
    if (overlayEligible && typeof baseSha === "string") {
      const lookup = graphqlMergeFiles(gh, merge.sha, deltaPaths);
      const got = yield* (t ? t.timeEffect("merge_files_graphql", lookup) : lookup);
      if (got) {
        const validateOverlay = (base: BaseArchiveView): Effect.Effect<Issue[] | undefined, unknown> =>
          Effect.gen(function* () {
            if (!base.checkout.source) return undefined;
            const root = base.checkout.root;
            const addedOrModified = new Map<string, Buffer>();
            for (const [path, bytes] of got.addedOrModified) addedOrModified.set(normalize(join(root, path)), bytes);
            const deleted = new Set<string>();
            for (const path of got.deleted) deleted.add(normalize(join(root, path)));
            const overlay = new OverlayArchiveCheckout(base.checkout, addedOrModified, deleted);
            const result = yield* validatePatched(
              merge.sha,
              base,
              overlay,
              new Set(got.addedOrModified.keys()),
              got.deleted,
            );
            if (result) t?.count("base_tree_overlay");
            return result;
          });
        const result = memo
          ? yield* Effect.gen(function* () {
              const base = yield* memo.baseArchives.loadEffect(trees, baseSha, gh, { policy: trusted.policy, records: memo.records });
              return yield* validateOverlay(base);
            })
          : yield* Effect.gen(function* () {
              const cache = new BaseArchiveCache();
              return yield* Effect.gen(function* () {
                const base = yield* cache.loadEffect(trees, baseSha, gh, { policy: trusted.policy });
                return yield* validateOverlay(base);
              }).pipe(Effect.ensuring(Effect.sync(() => cache.close())));
            });
        if (result) return result;
      }
    }
    yield* releaseBaseBeforeFullTree(merge.sha);
    return yield* validateHeadTreeEffect(trees, trusted, merge.sha, paths, v);
  }
  yield* releaseBaseBeforeFullTree(pr.head_sha);
  const issues = yield* validateHeadTreeEffect(trees, trusted, pr.head_sha, paths, v);
  if (merge.state === "conflict") issues.push(err("merge", "tree.merge-conflict", "the PR conflicts with its base, so the merged tree cannot be validated; update the branch"));
  return issues;
});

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
  o: MergeResultOptions & {
    groupSha?: string;
    tiers?: ReadonlyMap<number, Tier>;
    designations?: ReadonlyMap<string, Designation>;
    memo?: TreeValidation;
    overlayPaths?: readonly string[];
    filesIncomplete?: boolean;
  } = {},
): Promise<Issue[]> {
  return runHttpClient(validateMergeTreeEffect(gh, trees, trusted, pr, paths, o));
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

const VALID_REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const PR_CHECK_EXTERNAL_ID_RE = /^pr:([1-9]\d{0,9})$/;

function prChecksDetailsUrlFromRepo(repo: string | undefined, externalId: string): string | undefined {
  if (!repo || !VALID_REPO_RE.test(repo)) return undefined;
  const m = PR_CHECK_EXTERNAL_ID_RE.exec(externalId);
  return m ? `https://github.com/${repo}/pull/${m[1]}/checks` : undefined;
}

/** Effect workflow that posts a completed check run with exponential retry on connection-level TypeError failures. */
export const postCheckRunEffect = Effect.fn("hygiene.github.postCheckRun")(function* (
  gh: Pick<GitHubClient, "createCheckRun"> & { readonly repo?: string },
  run: Parameters<GithubPort["postCheckRun"]>[0],
): Effect.fn.Return<void, unknown> {
  const completedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const detailsUrl = run.details_url ?? prChecksDetailsUrlFromRepo(gh.repo, run.external_id);
  const body = {
    ...run,
    ...(detailsUrl ? { details_url: detailsUrl } : {}),
    status: "completed" as const,
    completed_at: completedAt,
  };
  // A connection-level failure ("fetch failed": no HTTP response) is retried. Without this, one dropped connection
  // lost a merge group's result and the queue waited out check_response_timeout (2026-12-13). A duplicate completed
  // run is harmless: GitHub reads the newest run of a name. HTTP errors (rate limits, 4xx, 5xx) are not retried here.
  const post = port(() => gh.createCheckRun(body, { noRetry: true }));
  yield* Effect.retry(post, {
    schedule: Schedule.exponential(250),
    times: POST_NETWORK_RETRIES,
    while: (e) => e instanceof TypeError,
  });
});

export function makeGithubPort(
  gh: GitHubClient,
  trees: HeadTrees,
  trusted: TrustedConfig,
  event: NormalizedEvent,
  opts?: { prBrokerBotUserIds?: ReadonlySet<number> | readonly number[] },
): GithubPort {
  const pulls = new Map<number, Promise<GhPull>>();
  const pull = (n: number) => {
    let p = pulls.get(n);
    if (!p) {
      p = gh.getPr(n);
      pulls.set(n, p);
      void p.catch(() => {
        if (pulls.get(n) === p) pulls.delete(n);
      });
    }
    return p;
  };
  const pullEffect = (n: number) => port(() => pull(n));
  const maintainers = new Set(trusted.governance.maintainers.map((m) => m.id));

  const toPrDetails = (p: GhPull): PrDetails => {
    const sameRepository = p.head.repo?.full_name?.toLowerCase() === gh.repo.toLowerCase();
    const { author_id, author_login } = effectivePrAuthor({
      targetRepo: gh.repo,
      user: p.user,
      headRepoFullName: p.head.repo?.full_name,
      headRepoOwner: p.head.repo?.owner,
      ...(opts?.prBrokerBotUserIds !== undefined ? { prBrokerBotUserIds: opts.prBrokerBotUserIds } : {}),
    });
    const updatedAt = (p as GhPull & { updated_at?: string }).updated_at;
    return {
      number: p.number,
      head_sha: p.head.sha,
      head_ref: p.head.ref,
      sameRepository,
      title: p.title,
      body: p.body,
      author_id,
      author_login,
      state: p.state,
      draft: Boolean(p.draft),
      changed_files: p.changed_files,
      ...(p.created_at ? { created_at: p.created_at } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
    };
  };

  const getPrEffect = Effect.fn("hygiene.github.getPr")(function* (n: number): Effect.fn.Return<PrDetails, unknown> {
    const p = yield* pullEffect(n);
    return toPrDetails(p);
  });

  // Issue #172441: uncached PR metadata fetch used immediately before publishing labels/check-run/close/comment.
  const getPrFreshEffect = Effect.fn("hygiene.github.getPrFresh")(function* (n: number): Effect.fn.Return<PrDetails, unknown> {
    const p = yield* port(() => gh.getPr(n));
    return toPrDetails(p);
  });

  const listCommitsEffect = Effect.fn("hygiene.github.listCommits")(function* (n: number): Effect.fn.Return<CommitInput[], unknown> {
    const commits = yield* port(() => gh.listPrCommits(n));
    // Issue #136958: GitHub's `/pulls/{n}/commits` can transiently expose upstream base/main commits when the PR's
    // base pointer lags behind `main`. When >1 commit is returned, intersect against `compare(base...head)` so
    // upstream commits already on base/main do not trigger `pr.commit-count` / `pr.trailer-*` failures.
    if (commits.length > 1 && typeof gh.compareCommits === "function") {
      const p = yield* pullEffect(n);
      const headSha = p.head?.sha;
      const compareBase = (!p.base?.ref || p.base.ref === "main") && /^[0-9a-f]{40}$/.test(trusted.sha)
        ? trusted.sha
        : p.base?.ref;
      if (headSha && compareBase) {
        const cmp = yield* port(() => gh.compareCommits(compareBase, headSha)).pipe(
          Effect.catchIf(
            (error) => !(error instanceof RateLimitedError || error instanceof BudgetExhaustedError),
            () => Effect.succeed(undefined),
          ),
        );
        if (
          cmp &&
          cmp.truncated !== true &&
          cmp.ahead_by === cmp.commits.length &&
          cmp.commits.length > 0 &&
          cmp.commits.length < commits.length
        ) {
          const aheadShas = new Set(cmp.commits.map((c) => c.sha));
          const filtered = commits.filter((c) => aheadShas.has(c.sha));
          if (filtered.length > 0) return filtered.map((c) => ({ sha: c.sha, message: c.commit.message }));
        }
      }
    }
    return commits.map((c) => ({ sha: c.sha, message: c.commit.message }));
  });

  const listFilesEffect = Effect.fn("hygiene.github.listFiles")(function* (n: number): Effect.fn.Return<PrFile[], unknown> {
    const p = yield* pullEffect(n);
    const files = yield* port(() => gh.listPrFiles(n));
    // On known conflicts (`mergeable === false`), stream one head tarball that writes only changed files to disk and
    // spools validation records into `ArchiveCheckout` so full head validation needs neither a second download nor a
    // 400k-file loose `/tmp` unpack.
    const changedPaths = new Set(files.filter((f) => f.status !== "removed").map((f) => f.filename));
    if (!event.merge_group && p.mergeable === false) {
      yield* port(() => trees.prepareConflictHead(p.head.sha, changedPaths));
    } else {
      yield* port(() => trees.prepareHead(p.head.sha, changedPaths));
    }
    const out: PrFile[] = [];
    for (const f of files) {
      const status = STATUS[f.status] ?? "modified";
      const entry: PrFile = { path: f.filename, status };
      if (status === "renamed" && f.previous_filename) entry.previous = f.previous_filename;
      if (status !== "removed") {
        const local = yield* port(() => trees.file(p.head.sha, f.filename));
        if (local) {
          entry.bytes = local.size;
          entry.binary = yield* Effect.try({ try: () => isBinary(local.abs), catch: (e) => e });
          if (yield* port(() => trees.isExecutable(p.head.sha, f.filename))) entry.executable = true;
        } else {
          entry.tree = (yield* port(() => trees.isSpecial(p.head.sha, f.filename))) ? "special" : "missing";
        }
      }
      out.push(entry);
    }
    return out;
  });

  const readFileEffect = Effect.fn("hygiene.github.readFile")(function* (sha: string, path: string): Effect.fn.Return<string | undefined, unknown> {
    const local = yield* port(() => trees.file(sha, path));
    if (!local) return undefined;
    return yield* Effect.try({
      try: () => (isBinary(local.abs) ? undefined : readFileSync(local.abs, "utf8")),
      catch: (e) => e,
    });
  });

  const readBaseFileEffect = Effect.fn("hygiene.github.readBaseFile")(function* (n: number, path: string): Effect.fn.Return<string | undefined, unknown> {
    const p = yield* pullEffect(n);
    const baseSha = p.base?.sha;
    if (!baseSha) return undefined;
    if (typeof gh.getHeadFile === "function") {
      const fetchBase = gh.getHeadFile === defaultGetHeadFile && typeof gh.getHeadFileEffect === "function"
        ? gh.getHeadFileEffect(baseSha, path)
        : port(() => gh.getHeadFile(baseSha, path));
      const bytes = yield* fetchBase.pipe(
        Effect.catchIf(
          (error) => !(error instanceof RateLimitedError || error instanceof BudgetExhaustedError),
          () => Effect.succeed(undefined),
        ),
      );
      if (bytes) return bytes.includes(0) ? undefined : bytes.toString("utf8");
    }
    const enc = path.split("/").map(encodeURIComponent).join("/");
    const r = yield* port(() => gh.request<unknown>("GET", `/repos/${gh.repo}/contents/${enc}`, { query: { ref: baseSha }, allow: [404] }));
    if (r.status === 404) return undefined;
    const d = r.data as { type?: unknown; encoding?: unknown; content?: unknown } | null;
    if (!d || typeof d !== "object" || d.type !== "file" || d.encoding !== "base64" || typeof d.content !== "string") return undefined;
    const buf = Buffer.from(d.content, "base64");
    return buf.includes(0) ? undefined : buf.toString("utf8");
  });

  const listApprovalsEffect = Effect.fn("hygiene.github.listApprovals")(function* (n: number): Effect.fn.Return<{ user_id: number }[], unknown> {
    const p = yield* pullEffect(n);
    // Latest decisive review per user; only approvals of the current head commit count.
    const last = new Map<number, { state: string; commit_id: string }>();
    for (const r of yield* port(() => gh.listReviews(n))) {
      if (!r.user || r.state === "COMMENTED" || r.state === "PENDING") continue;
      last.set(r.user.id, { state: r.state, commit_id: r.commit_id });
    }
    return [...last.entries()].filter(([, r]) => r.state === "APPROVED" && r.commit_id === p.head.sha).map(([user_id]) => ({ user_id }));
  });

  const prsForMergeGroupEffect = Effect.fn("hygiene.github.prsForMergeGroup")(function* (headSha: string): Effect.fn.Return<number[], unknown> {
    const mg = event.merge_group;
    const nums = new Set<number>();
    const m = /\/pr-(\d+)-[0-9a-f]+$/.exec(mg?.head_ref ?? "");
    if (m) nums.add(Number(m[1]));
    const baseSha = mg?.base_sha;
    if (baseSha) {
      const cmp = yield* port(() => gh.compareCommits(baseSha, headSha));
      // An unpaged compare lists only the newest 250 commits. A short list would silently drop the older pull
      // requests from the batch, so report the group as unresolved: the caller posts a failing check.
      if (cmp.truncated === true || cmp.ahead_by > cmp.commits.length || (cmp.total_commits ?? 0) > cmp.commits.length) return [];
      for (const c of cmp.commits) {
        const t = /\(#(\d+)\)\s*$/.exec(c.commit.message.split("\n")[0] ?? "");
        if (t) nums.add(Number(t[1]));
      }
    }
    return [...nums].sort((a, b) => a - b);
  });

  const queueHeadChangedEffect = Effect.fn("hygiene.github.queueHeadChanged")(function* (n: number, groupSha: string): Effect.fn.Return<boolean, unknown> {
    // Only the group's own pull request: the pull requests ahead of it in a batch are judged by their own groups.
    const own = /(?:^|\/)pr-([1-9]\d*)-[0-9a-f]{40}$/.exec(event.merge_group?.head_ref ?? event.workflow_run?.head_branch ?? "");
    if (!own || Number(own[1]) !== n) return false;
    return yield* Effect.gen(function* () {
      const p = yield* pullEffect(n);
      const files = yield* port(() => gh.listPrFiles(n));
      if (p.changed_files === undefined || files.length < p.changed_files) return false;
      return (yield* port(() => queuedHead(gh, groupSha, files))) === "changed";
    }).pipe(
      // Any failed read other than BudgetExhaustedError leaves the question open. The gate's other rules still
      // decide; this one never blocks the queue on its own failure.
      Effect.catchIf((e) => !(e instanceof BudgetExhaustedError), () => Effect.succeed(false)),
    );
  });

  const setLabelsEffect = Effect.fn("hygiene.github.setLabels")(function* (
    n: number,
    change: { add: string[]; remove: string[] },
  ): Effect.fn.Return<void, unknown> {
    const p = yield* pullEffect(n);
    const current = new Set((p.labels ?? []).map((l) => l.name));
    const add = change.add.filter((l) => appLabel(l) && !current.has(l));
    yield* port(() => gh.addLabels(n, add));
    const removals = change.remove.filter((l) => appLabel(l) && current.has(l));
    yield* Effect.forEach(removals, (l) => port(() => gh.removeLabel(n, l)), { discard: true });
  });

  const closeEffect = Effect.fn("hygiene.github.close")(function* (n: number): Effect.fn.Return<void, unknown> {
    yield* port(() => gh.closePr(n));
  });

  const commentOnPrEffect = Effect.fn("hygiene.github.commentOnPr")(function* (n: number, body: string): Effect.fn.Return<void, unknown> {
    yield* port(() => gh.commentOnPr(n, body));
  });

  const listOpenPrsByAuthorEffect = Effect.fn("hygiene.github.listOpenPrsByAuthor")(function* (
    login: string,
    label: string,
  ): Effect.fn.Return<number[], unknown> {
    return appLabel(label) && LOGIN.test(login) ? yield* port(() => gh.listOpenPrNumbers(login, label)) : [];
  });

  /** Entry names of a directory on the PR's base commit; empty when it does not exist. */
  const listBaseDirEffect = Effect.fn("hygiene.github.listBaseDir")(function* (n: number, dir: string): Effect.fn.Return<string[], unknown> {
    const p = yield* pullEffect(n);
    const baseSha = p.base?.sha;
    if (!baseSha) return yield* Effect.fail(new Error("hygiene: pull request has no base sha"));
    const entries = yield* port(() => gh.listDir(baseSha, dir));
    return entries.map((e) => e.name);
  });

  return {
    getPr: (n) => Effect.runPromise(getPrEffect(n)),
    getPrFresh: (n) => Effect.runPromise(getPrFreshEffect(n)),
    listBaseDir: (n, dir) => Effect.runPromise(listBaseDirEffect(n, dir)),
    listCommits: (n) => Effect.runPromise(listCommitsEffect(n)),
    listFiles: (n) => Effect.runPromise(listFilesEffect(n)),
    readFile: (sha, path) => Effect.runPromise(readFileEffect(sha, path)),
    readBaseFile: (n, path) => Effect.runPromise(readBaseFileEffect(n, path)),
    listApprovals: (n) => Effect.runPromise(listApprovalsEffect(n)),
    prsForMergeGroup: (headSha) => Effect.runPromise(prsForMergeGroupEffect(headSha)),
    queueHeadChanged: (n, groupSha) => Effect.runPromise(queueHeadChangedEffect(n, groupSha)),
    async isMaintainer(userId) {
      return maintainers.has(userId);
    },
    postCheckRun: (run) => Effect.runPromise(postCheckRunEffect(gh, run)),
    setLabels: (n, change) => Effect.runPromise(setLabelsEffect(n, change)),
    close: (n) => Effect.runPromise(closeEffect(n)),
    commentOnPr: (n, body) => Effect.runPromise(commentOnPrEffect(n, body)),
    listOpenPrsByAuthor: (login, label) => Effect.runPromise(listOpenPrsByAuthorEffect(login, label)),
  };
}

// ---------------------------------------------------------------- TaskApiPort

export interface SnapshotPerson {
  id: number;
  login: string;
  tier: Tier;
  maintainer?: boolean;
  mergedCount?: number;
  merged_count?: number;
  tier_inputs?: {
    accepted_outputs?: number;
    matched_reviews?: number;
    findings_accepted?: number;
    [k: string]: unknown;
  };
  /** Throughput profile in force (ADR 0020); `limits.open_prs` raises the gate's open-PR limit. */
  throughput?: { profile: string; expires: string; limits: { open_prs?: number | null } } | null;
}

/**
 * People list from the Task API (`GET /internal/people`, falling back to `/api/v1/snapshot` on 404 before API deploy),
 * cached for `ttlMs` with singleflight in-flight deduplication so concurrent PR batches share one fetch.
 */
export class PeopleCache {
  private cached: { at: number; people: Map<number, SnapshotPerson> } | undefined;
  private inFlight: Promise<Map<number, SnapshotPerson>> | undefined;
  private readonly runGet = Effect.fn("hygiene.peopleCache.get")(function* (
    cache: PeopleCache,
    api: TaskApiClient,
    sleep?: Sleep,
    waits: readonly number[] = LEASE_RETRY_WAITS_MS,
  ): Effect.fn.Return<Map<number, SnapshotPerson>, unknown> {
    if (cache.cached && cache.now() - cache.cached.at < cache.ttlMs) return cache.cached.people;
    if (cache.inFlight) {
      const pending = cache.inFlight;
      return yield* Effect.tryPromise({ try: () => pending, catch: (error) => error });
    }
    let resolve!: (people: Map<number, SnapshotPerson>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Map<number, SnapshotPerson>>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => {});
    cache.inFlight = promise;
    const fetchPeople = async (): Promise<{ people?: SnapshotPerson[] }> => {
      if (typeof api.people === "function") {
        try {
          return await api.people<SnapshotPerson>();
        } catch (error) {
          if (!(error instanceof TaskApiError && error.status === 404)) throw error;
        }
      }
      return api.publicGet<{ people?: SnapshotPerson[] }>("/api/v1/snapshot");
    };
    let settled = false;
    return yield* verifyLeasePatientlyEffect(fetchPeople, sleep, waits, taskApiDeadlineAt(api)).pipe(
      Effect.map((snap) => {
        const people = new Map((snap.people ?? []).map((p) => [p.id, p]));
        cache.cached = { at: cache.now(), people };
        return people;
      }),
      Effect.tap((people) => Effect.sync(() => {
        settled = true;
        if (cache.inFlight === promise) cache.inFlight = undefined;
        resolve(people);
      })),
      Effect.tapError((error) => Effect.sync(() => {
        settled = true;
        if (cache.inFlight === promise) cache.inFlight = undefined;
        reject(error);
      })),
      Effect.ensuring(Effect.sync(() => {
        if (!settled) {
          if (cache.inFlight === promise) cache.inFlight = undefined;
          reject(new Error("people-cache-interrupted"));
        }
      })),
    );
  });
  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Effect workflow that reads and caches the public people snapshot with patient retry. */
  getEffect(api: TaskApiClient, sleep?: Sleep, waits: readonly number[] = LEASE_RETRY_WAITS_MS): Effect.Effect<Map<number, SnapshotPerson>, unknown> {
    return this.runGet(this, api, sleep, waits);
  }

  async get(api: TaskApiClient, sleep?: Sleep, waits: readonly number[] = LEASE_RETRY_WAITS_MS): Promise<Map<number, SnapshotPerson>> {
    return runHttpClient(this.getEffect(api, sleep, waits));
  }
}

/**
 * Live auto-review designations from the Task API (`GET /internal/designations`), cached for `ttlMs` with
 * singleflight in-flight deduplication. Treats HTTP 404 as an empty map so Lambda can deploy before the endpoint is live.
 */
export class DesignationsCache {
  private cached: { at: number; designations: Map<string, Designation> } | undefined;
  private inFlight: Promise<Map<string, Designation>> | undefined;
  private readonly runGet = Effect.fn("hygiene.designationsCache.get")(function* (
    cache: DesignationsCache,
    api: TaskApiClient,
    sleep?: Sleep,
    waits: readonly number[] = LEASE_RETRY_WAITS_MS,
  ): Effect.fn.Return<Map<string, Designation>, unknown> {
    if (cache.cached && cache.now() - cache.cached.at < cache.ttlMs) return cache.cached.designations;
    if (cache.inFlight) {
      const pending = cache.inFlight;
      return yield* Effect.tryPromise({ try: () => pending, catch: (error) => error });
    }
    let resolve!: (designations: Map<string, Designation>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Map<string, Designation>>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => {});
    cache.inFlight = promise;
    const fetchDesignations = async (): Promise<{ designations?: Designation[] }> => {
      if (typeof api.designations !== "function") return { designations: [] };
      try {
        return await api.designations<Designation>();
      } catch (error) {
        if (error instanceof TaskApiError && error.status === 404) return { designations: [] };
        throw error;
      }
    };
    let settled = false;
    return yield* verifyLeasePatientlyEffect(fetchDesignations, sleep, waits, taskApiDeadlineAt(api)).pipe(
      Effect.map((res) => {
        const designations = new Map<string, Designation>(
          (res.designations ?? [])
            .filter((d): d is Designation => !!d && typeof d.object === "string")
            .map((d) => [d.object, d]),
        );
        cache.cached = { at: cache.now(), designations };
        return designations;
      }),
      Effect.tap((designations) => Effect.sync(() => {
        settled = true;
        if (cache.inFlight === promise) cache.inFlight = undefined;
        resolve(designations);
      })),
      Effect.tapError((error) => Effect.sync(() => {
        settled = true;
        if (cache.inFlight === promise) cache.inFlight = undefined;
        reject(error);
      })),
      Effect.ensuring(Effect.sync(() => {
        if (!settled) {
          if (cache.inFlight === promise) cache.inFlight = undefined;
          reject(new Error("designations-cache-interrupted"));
        }
      })),
    );
  });
  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Effect workflow that reads and caches live designations with patient retry. */
  getEffect(api: TaskApiClient, sleep?: Sleep, waits: readonly number[] = LEASE_RETRY_WAITS_MS): Effect.Effect<Map<string, Designation>, unknown> {
    return this.runGet(this, api, sleep, waits);
  }

  async get(api: TaskApiClient, sleep?: Sleep, waits: readonly number[] = LEASE_RETRY_WAITS_MS): Promise<Map<string, Designation>> {
    return runHttpClient(this.getEffect(api, sleep, waits));
  }
}

const defaultPeopleCacheGet = PeopleCache.prototype.get;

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

/** Deadline getter of a TaskApiClient, or undefined for test doubles without a lookup budget. */
function taskApiDeadlineAt(api: TaskApiClient): (() => number | undefined) | undefined {
  return typeof api.deadlineAt === "function" ? () => api.deadlineAt() : undefined;
}

/**
 * Effect workflow for `verifyLeasePatiently`: retries transient Task API lease lookup stalls using
 * the `waits` retry delay schedule (Effect Clock by default, or injected `sleep`), preserving error identity.
 * A shared lookup deadline stops the retry schedule at exhaustion and never sleeps past the remaining budget.
 */
export function verifyLeasePatientlyEffect<T>(
  lookup: () => Promise<T>,
  sleep?: Sleep,
  waits: readonly number[] = LEASE_RETRY_WAITS_MS,
  deadlineAt?: () => number | undefined,
): Effect.Effect<T, unknown> {
  const attempt = Effect.tryPromise({ try: () => lookup(), catch: (e) => e });
  const remainingMs = Effect.map(Clock.currentTimeMillis, (now) => {
    const deadline = deadlineAt?.();
    return deadline === undefined ? undefined : deadline - now;
  });
  const loop = (index: number, lastError: unknown): Effect.Effect<T, unknown> =>
    Effect.gen(function* () {
      const remaining = yield* remainingMs;
      if (remaining !== undefined && remaining <= 0) return yield* Effect.fail(lastError ?? new HttpAttemptTimeout());
      return yield* attempt.pipe(
        Effect.catch((error) => {
          if (index >= waits.length || !isRetryableLeaseLookupError(error)) return Effect.fail(error);
          const wait = waits[index]!;
          return Effect.gen(function* () {
            const left = yield* remainingMs;
            if (left !== undefined) {
              if (left <= 0) return yield* Effect.fail(error);
              // A wait cut short by the deadline ends the retries (the deadline is reached, give or take timer rounding).
              const clipped = left <= wait;
              yield* retryDelay(Math.min(wait, left), sleep);
              const after = yield* remainingMs;
              if (clipped || (after !== undefined && after <= 0)) return yield* Effect.fail(error);
              return yield* loop(index + 1, error);
            }
            yield* retryDelay(wait, sleep);
            return yield* loop(index + 1, error);
          });
        }),
      );
    });
  return loop(0, undefined);
}

/**
 * A lease lookup that outlasts a short Task API stall. An answer from the API is final, whatever it says: only a
 * failure without one (network error, timeout, 5xx, 429) is tried again. After the last wait the error is thrown
 * as before and the gate reports `lease-unverified`.
 */
export async function verifyLeasePatiently<T>(
  lookup: () => Promise<T>,
  sleep?: Sleep,
  waits: readonly number[] = LEASE_RETRY_WAITS_MS,
  deadlineAt?: () => number | undefined,
): Promise<T> {
  return runHttpClient(verifyLeasePatientlyEffect(lookup, sleep, waits, deadlineAt));
}

/** Maps handler ports onto GitHub/Task API clients; `writeApi` carries the separate write budget for event posts. */
export function makeTaskApiPort(
  api: TaskApiClient,
  gh: GitHubClient,
  people: PeopleCache,
  trusted: TrustedConfig,
  event: NormalizedEvent,
  sleep?: Sleep,
  writeApi: TaskApiClient = api,
): TaskApiPort {
  const maintainers = new Set(trusted.governance.maintainers.map((m) => m.id));
  const readPeopleEffect = () => (
    people.get === defaultPeopleCacheGet
      ? people.getEffect(api, sleep)
      : port(() => people.get(api, sleep))
  );

  const postEventEffect = Effect.fn("hygiene.taskApi.postEvent")(function* (
    ev: Parameters<TaskApiPort["postEvent"]>[0],
  ): Effect.fn.Return<void, unknown> {
    // Same webhook delivery, event, PR and evaluated head → same internal delivery, so redeliveries are no-ops at the
    // API. One close webhook can evaluate several waiting PRs, so the source delivery alone is not unique. A digest
    // suffix keeps distinct events distinct even when the readable prefix is truncated to the 100-character limit.
    const base = `${event.delivery}-hyg`.replace(/[^A-Za-z0-9-]/g, "-");
    const digest = createHash("sha256")
      .update(JSON.stringify([event.delivery, ev.type ?? null, ev.pr ?? null, ev.head_sha ?? null]))
      .digest("hex")
      .slice(0, 16);
    const delivery = `${base.slice(0, 100 - 1 - digest.length)}-${digest}`;
    yield* port(() => writeApi.postEvent(ev, delivery));
  });

  const oldestPrsCache = new Map<string, number[]>();

  const personEffect = Effect.fn("hygiene.taskApi.person")(function* (
    id: number,
    prNumber?: number,
  ): Effect.fn.Return<{ tier: Tier; open_prs: number; open_prs_limit?: number; open_pr_rank?: number }, unknown> {
    const p = (yield* readPeopleEffect()).get(id);
    if (!p) return yield* Effect.fail(new PersonNotFoundError(id));
    const tp = p.throughput;
    const now = yield* Clock.currentTimeMillis;
    const tpActive = tp && (!tp.expires || Date.parse(tp.expires) > now);
    const open_prs_limit = tpActive ? tp.limits.open_prs : undefined;
    const tierLimit = trusted.policy?.tiers?.tiers?.[p.tier]?.open_prs ?? 0;
    const effectiveLimit = Math.max(tierLimit, open_prs_limit ?? 0);
    // Cover at least `effectiveLimit + 100` oldest open issues/PRs (min 3 pages = 300, max 25 pages = 2500).
    const maxPages = Math.max(3, Math.min(25, Math.ceil((effectiveLimit + 100) / 100)));
    const listOldest = () => {
      const cacheKey = `${p.login}:${maxPages}`;
      const hit = oldestPrsCache.get(cacheKey);
      if (hit) return Effect.succeed(hit);
      return port(() => gh.listOpenPrNumbers(p.login, undefined, maxPages)).pipe(
        Effect.tap((nums) => Effect.sync(() => { oldestPrsCache.set(cacheKey, nums); })),
      );
    };
    // The open-PR cap applies only at admission. Queue reconciliation must not depend on Search.
    // After a closed PR (the re-run for the author's waiting PRs) the count is read from the issues listing:
    // the search index may still count the PR that closed a moment ago, and the waiting PR would fail again.
    // The open-PR cap is admission-only. An unknown GitHub count is a retryable author-unverified hold, never a
    // fail-open zero that would admit a PR over the cap. For a valid login the issues listing is the fallback.
    let open_prs: number;
    let listedNums: number[] | undefined;
    if (event.merge_group || event.workflow_run?.event === "merge_group") {
      open_prs = 0;
    } else if (event.kind === "pull_request.closed" && LOGIN.test(p.login)) {
      listedNums = yield* listOldest();
      open_prs = listedNums.length;
    } else {
      const searched = yield* Effect.result(port(() => gh.searchIssuesCount(`repo:${gh.repo} is:pr is:open author:${p.login}`)));
      if (Result.isSuccess(searched)) {
        open_prs = searched.success;
      } else if (LOGIN.test(p.login)) {
        listedNums = yield* listOldest();
        open_prs = listedNums.length;
      } else {
        return yield* Effect.fail(new Error("open-pr count unavailable"));
      }
    }
    let open_pr_rank: number | undefined;
    if (prNumber !== undefined && open_prs > effectiveLimit && effectiveLimit > 0 && LOGIN.test(p.login)) {
      const nums = listedNums ?? (yield* Effect.result(listOldest()).pipe(
        Effect.map((r) => (Result.isSuccess(r) ? r.success : undefined)),
      ));
      if (nums) {
        const idx = nums.indexOf(prNumber);
        if (idx >= 0) open_pr_rank = idx + 1;
      }
    }
    return {
      tier: p.tier,
      open_prs,
      ...(typeof open_prs_limit === "number" ? { open_prs_limit } : {}),
      ...(open_pr_rank !== undefined ? { open_pr_rank } : {}),
    };
  });

  const approversEffect = Effect.fn("hygiene.taskApi.approvers")(function* (
    pr: number,
    ids: number[],
    subject?: { author: number; commits: CommitInput[] },
  ): Effect.fn.Return<{ user_id: number; tier: Tier; involved: boolean }[], unknown> {
    if (!subject) {
      // No author context: fail closed for non-maintainers (only maintainer approvals can count).
      const all = yield* readPeopleEffect();
      return ids.map((id) => ({ user_id: id, tier: all.get(id)?.tier ?? "T0", involved: !maintainers.has(id) }));
    }
    // No fallback to an empty snapshot: co-authors named only by login would go unresolved and an approver who
    // co-authored the PR would count as uninvolved. A failed read propagates and the handler counts nothing.
    const snapshot = yield* readPeopleEffect();
    const co = coAuthorIds(subject.commits, snapshot);
    // REQ-813 / ADR 5014: tier + involvement from the Task API. Errors propagate; the handler then counts nothing.
    const r = yield* port(() => api.approverInvolvement({ pr, author: subject.author, approvers: ids, co_authors: co.filter((id) => id !== subject.author) }));
    const byId = new Map(r.approvers.map((a) => [a.user_id, a]));
    return ids.map((id) => {
      const a = byId.get(id);
      // Fail closed: only an explicit `involved: false` lets an approval count (a missing or malformed field is involved).
      return { user_id: id, tier: (a?.tier ?? "T0") as Tier, involved: a?.involved !== false };
    });
  });

  const lookupDeadlineAt = taskApiDeadlineAt(api);
  return {
    async verifyLease(q) {
      return verifyLeasePatiently(() => api.verifyLease(q), sleep, LEASE_RETRY_WAITS_MS, lookupDeadlineAt);
    },
    async heldIds(holder) {
      return verifyLeasePatiently(() => api.heldIds(holder), sleep, LEASE_RETRY_WAITS_MS, lookupDeadlineAt);
    },
    postEvent: (ev) => Effect.runPromise(postEventEffect(ev)),
    person: (id, prNumber) => runHttpClient(personEffect(id, prNumber)),
    approvers: (pr, ids, subject) => runHttpClient(approversEffect(pr, ids, subject)),
  };
}
