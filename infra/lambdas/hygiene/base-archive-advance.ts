// Exact incremental base-archive advance: move a warm `ArchiveCheckout` from one main commit to another using
// GitHub's compare API plus batched GraphQL file reads, without downloading a full tarball. Any uncertainty
// (dangerous/replaced path, non-regular blob, binary/truncated text, divergence, oversized delta) fails closed and
// returns undefined so the caller falls back to the full tarball.
import * as Effect from "effect/Effect";
import { BudgetExhaustedError, RateLimitedError, type GhPullFile, type GitHubClient } from "../lib/github.ts";
import { DEFAULT_TAR_LIMITS, safeRelative } from "../lib/tar.ts";
import { normalize, join } from "node:path";
import { ArchiveCheckout, needsBytes } from "./archive-checkout.ts";
import type { StepTimes } from "./adapters.ts";

export const BASE_ADVANCE_MAX_FILES = 120;
export const BASE_ADVANCE_MAX_COMMITS = 500;
export const GITHUB_COMPARE_FILES_CAP = 300;

const GRAPHQL_ADVANCE_BATCH = 20;
const EMPTY = Buffer.alloc(0);
const ALLOWED_STATUSES = new Set(["added", "modified", "changed", "removed", "renamed", "copied"]);

export interface ArchiveDelta {
  /** Repo-relative paths added or modified (EMPTY buffer for non-needsBytes validation paths). */
  readonly addedOrModified: ReadonlyMap<string, Buffer>;
  /** Repo-relative paths removed relative to the source checkout. */
  readonly deleted: ReadonlySet<string>;
}

export interface AdvanceBaseResult {
  readonly checkout: ArchiveCheckout;
  readonly delta: ArchiveDelta;
  /** True for `identical` or `ahead` (advance warm base entry); false for `behind` (ephemeral snapshot so warm cache does not thrash backward). */
  readonly commitAsBase: boolean;
}

export interface AdvanceBaseOptions {
  shouldKeepPath: (rel: string) => boolean;
  isRateLimitError: (e: unknown) => boolean;
  times?: StepTimes;
}

type CompareResult = {
  status: string;
  ahead_by: number;
  behind_by: number;
  total_commits?: number;
  truncated?: boolean;
  commits: unknown[];
  files?: GhPullFile[];
};

type GqlFileEntry = {
  readonly mode?: number;
  readonly object?: {
    readonly __typename?: string;
    readonly byteSize?: number;
    readonly isBinary?: boolean | null;
    readonly isTruncated?: boolean;
    readonly text?: string | null;
  } | null;
} | null;

interface CompareFileOp {
  readonly filename: string;
  readonly status: string;
  readonly previous?: string;
}

function isValidRepoPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path.length <= 512 && safeRelative(`repo/${path}`) === path;
}

/** Validates every compare file entry's status and paths; returns undefined on malformed/unknown/unsafe entries. */
function validateCompareFiles(files: readonly GhPullFile[]): CompareFileOp[] | undefined {
  const out: CompareFileOp[] = [];
  for (const raw of files) {
    if (!raw || typeof raw !== "object") return undefined;
    const status = raw.status;
    if (typeof status !== "string" || !ALLOWED_STATUSES.has(status)) return undefined;
    if (!isValidRepoPath(raw.filename)) return undefined;
    const rawPrevious = (raw as { previous_filename?: unknown }).previous_filename;
    let previous: string | undefined;
    if (rawPrevious !== undefined && rawPrevious !== null) {
      if (!isValidRepoPath(rawPrevious)) return undefined;
      previous = rawPrevious;
    }
    if (status === "renamed" && (previous === undefined || previous === raw.filename)) return undefined;
    out.push({ filename: raw.filename, status, previous });
  }
  return out;
}

/** Maps validated ahead-compare entries to conflicting-op-free present/absent sets. */
function aheadOps(entries: readonly CompareFileOp[]): { present: string[]; absent: string[] } | undefined {
  const ops = new Map<string, "present" | "absent">();
  const set = (path: string, op: "present" | "absent"): boolean => {
    const previous = ops.get(path);
    if (previous !== undefined && previous !== op) return false;
    ops.set(path, op);
    return true;
  };
  for (const entry of entries) {
    switch (entry.status) {
      case "renamed":
        if (!set(entry.previous!, "absent")) return undefined;
        if (!set(entry.filename, "present")) return undefined;
        break;
      case "removed":
        if (!set(entry.filename, "absent")) return undefined;
        break;
      case "added":
      case "modified":
      case "changed":
      case "copied":
        if (!set(entry.filename, "present")) return undefined;
        break;
      default:
        return undefined;
    }
  }
  const present: string[] = [];
  const absent: string[] = [];
  for (const [path, op] of ops) {
    if (op === "present") present.push(path);
    else absent.push(path);
  }
  return { present, absent };
}

function decodeEntry(entry: GqlFileEntry, byteBearing: boolean): Buffer | undefined {
  if (!entry || !entry.object) return undefined;
  if (entry.mode !== 0o100644 && entry.mode !== 0o100755) return undefined;
  const blob = entry.object;
  if (typeof blob.byteSize !== "number" || !Number.isFinite(blob.byteSize) || blob.byteSize < 0 || blob.byteSize > DEFAULT_TAR_LIMITS.maxFileBytes) {
    return undefined;
  }
  if (!byteBearing) {
    if (blob.__typename !== "Blob") return undefined;
    return EMPTY;
  }
  if (blob.__typename !== undefined && blob.__typename !== "Blob") return undefined;
  if (blob.isBinary !== false || blob.isTruncated !== false || typeof blob.text !== "string") return undefined;
  if (blob.text.includes("\uFFFD")) return undefined;
  const bytes = Buffer.from(blob.text, "utf8");
  return bytes.length === blob.byteSize ? bytes : undefined;
}

/**
 * Reads `paths` at `sha` in GraphQL batches of at most 20. Byte-bearing paths (`needsBytes`) require an exact regular
 * UTF-8 blob within `DEFAULT_TAR_LIMITS.maxFileBytes`; other validation paths require a regular `Blob` within
 * `DEFAULT_TAR_LIMITS.maxFileBytes` (`mode object { __typename ... on Blob { byteSize } }`) and store EMPTY.
 * A `null` entry means the path is absent at `sha`. Returns undefined on missing fields or any validation failure;
 * rate-limit and call-budget failures propagate.
 */
function graphqlAdvanceEntries(
  gh: Pick<GitHubClient, "graphqlEffect" | "repo">,
  sha: string,
  root: string,
  paths: readonly string[],
  maxPaths: number,
  isRateLimitError: (e: unknown) => boolean,
): Effect.Effect<Map<string, Buffer | null> | undefined, unknown> {
  if (typeof gh.repo !== "string" || paths.length === 0 || paths.length > maxPaths) return Effect.succeed(undefined);
  const [owner, name] = gh.repo.split("/");
  if (!owner || !name) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const all = new Map<string, Buffer | null>();
    for (let offset = 0; offset < paths.length; offset += GRAPHQL_ADVANCE_BATCH) {
      const batch = paths.slice(offset, offset + GRAPHQL_ADVANCE_BATCH);
      const vars = batch.map((_, i) => `$p${i}: String!`).join(", ");
      const fields = batch
        .map((p, i) => {
          const byteBearing = needsBytes(normalize(join(root, p)));
          return byteBearing
            ? `f${i}: file(path: $p${i}) { mode object { __typename ... on Blob { byteSize isBinary isTruncated text } } }`
            : `f${i}: file(path: $p${i}) { mode object { __typename ... on Blob { byteSize } } }`;
        })
        .join(" ");
      const query = `query($owner: String!, $name: String!, $oid: GitObjectID!, ${vars}) { repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit { ${fields} } } } }`;
      const variables: Record<string, unknown> = { owner, name, oid: sha };
      batch.forEach((p, i) => { variables[`p${i}`] = p; });
      const data = yield* gh.graphqlEffect<{ repository?: { object?: Record<string, GqlFileEntry> | null } | null }>(query, variables);
      const commit = data?.repository?.object;
      if (!commit) return undefined;
      for (let i = 0; i < batch.length; i++) {
        const key = `f${i}`;
        if (!(key in commit)) return undefined;
        const path = batch[i]!;
        const entry = commit[key] ?? null;
        if (entry === null) {
          all.set(path, null);
          continue;
        }
        const bytes = decodeEntry(entry, needsBytes(normalize(join(root, path))));
        if (!bytes) return undefined;
        all.set(path, bytes);
      }
    }
    return all;
  }).pipe(
    Effect.catchIf(
      (e) => !(e instanceof RateLimitedError || e instanceof BudgetExhaustedError || isRateLimitError(e)),
      () => Effect.succeed(undefined),
    ),
  );
}

function emptyDelta(): ArchiveDelta {
  return { addedOrModified: new Map(), deleted: new Set() };
}

/**
 * Advances `baseCheckout` from `cachedSha` to `targetBaseSha`:
 * - `identical`: returns the same checkout with an empty delta (`commitAsBase: true`).
 * - `ahead`: applies the exact compare delta at `targetBaseSha` via `forkWithDelta` (`commitAsBase: true`).
 * - `behind`: compares the other way, reconstructs the target tree from `cachedSha` via `forkWithDelta`
 *   (`commitAsBase: false` so the warm cache keeps the newer commit).
 * Any fallback condition returns undefined. Rate-limit, budget and GraphQL rate-limit errors always propagate.
 */
export function advanceBaseCheckoutEffect(
  gh: Pick<GitHubClient, "compareCommits" | "graphqlEffect" | "repo"> & Partial<Pick<GitHubClient, "compareCommitsEffect">>,
  cachedSha: string,
  baseCheckout: ArchiveCheckout,
  targetBaseSha: string,
  opts: AdvanceBaseOptions,
): Effect.Effect<AdvanceBaseResult | undefined, unknown> {
  if (
    !baseCheckout.source
    || !/^[0-9a-f]{40}$/.test(cachedSha)
    || !/^[0-9a-f]{40}$/.test(targetBaseSha)
    || (typeof gh.compareCommitsEffect !== "function" && typeof gh.compareCommits !== "function")
    || typeof gh.graphqlEffect !== "function"
  ) {
    return Effect.succeed(undefined);
  }
  const propagate = (e: unknown): boolean =>
    e instanceof RateLimitedError || e instanceof BudgetExhaustedError || opts.isRateLimitError(e);
  const compare = (base: string, head: string): Effect.Effect<CompareResult | undefined, unknown> =>
    (typeof gh.compareCommitsEffect === "function"
      ? (gh.compareCommitsEffect(base, head) as Effect.Effect<CompareResult, unknown>)
      : Effect.tryPromise({
          try: () => gh.compareCommits(base, head) as Promise<CompareResult>,
          catch: (e) => e,
        })
    ).pipe(
      Effect.catchIf((e) => !propagate(e), () => Effect.succeed(undefined)),
    );
  const absPath = (p: string): string => normalize(join(baseCheckout.root, p));

  return Effect.gen(function* () {
    const first = yield* compare(cachedSha, targetBaseSha);
    if (!first || typeof first !== "object") return undefined;

    if (first.status === "identical") {
      if (first.ahead_by !== 0 || first.behind_by !== 0 || first.truncated === true) return undefined;
      return { checkout: baseCheckout, delta: emptyDelta(), commitAsBase: true };
    }

    if (first.status === "ahead" && first.behind_by === 0) {
      if (
        typeof first.ahead_by !== "number"
        || !Number.isFinite(first.ahead_by)
        || first.ahead_by < 0
        || !Array.isArray(first.files)
        || first.files.length > BASE_ADVANCE_MAX_FILES
        || first.files.length >= GITHUB_COMPARE_FILES_CAP
        || first.truncated === true
      ) {
        return undefined;
      }
      const totalCommits = first.total_commits ?? first.ahead_by;
      if (typeof totalCommits !== "number" || !Number.isFinite(totalCommits) || totalCommits > BASE_ADVANCE_MAX_COMMITS) return undefined;
      const validated = validateCompareFiles(first.files);
      if (!validated) return undefined;
      const ops = aheadOps(validated);
      if (!ops) return undefined;
      const present = ops.present.filter(opts.shouldKeepPath);
      const absent = ops.absent.filter(opts.shouldKeepPath);
      if (present.length === 0 && absent.length === 0) {
        return { checkout: baseCheckout, delta: emptyDelta(), commitAsBase: true };
      }
      const lookup = present.length === 0
        ? new Map<string, Buffer | null>()
        : yield* graphqlAdvanceEntries(gh, targetBaseSha, baseCheckout.root, present, BASE_ADVANCE_MAX_FILES, opts.isRateLimitError);
      if (!lookup) return undefined;
      const absAdded = new Map<string, Buffer>();
      const relAdded = new Map<string, Buffer>();
      for (const path of present) {
        if (!lookup.has(path)) return undefined;
        const bytes = lookup.get(path);
        if (bytes === null || bytes === undefined) return undefined; // compare said present: presence mismatch
        absAdded.set(absPath(path), bytes);
        relAdded.set(path, bytes);
      }
      const absDeleted = new Set<string>();
      const relDeleted = new Set<string>();
      for (const path of absent) {
        absDeleted.add(absPath(path));
        relDeleted.add(path);
      }
      const candidate = baseCheckout.forkWithDelta(absAdded, absDeleted);
      if (!candidate) return undefined;
      return {
        checkout: candidate,
        delta: { addedOrModified: relAdded, deleted: relDeleted },
        commitAsBase: true,
      };
    }

    if (
      first.status === "behind"
      && first.ahead_by === 0
      && typeof first.behind_by === "number"
      && Number.isFinite(first.behind_by)
      && first.behind_by > 0
      && first.behind_by <= BASE_ADVANCE_MAX_COMMITS
    ) {
      const swapped = yield* compare(targetBaseSha, cachedSha);
      if (
        !swapped
        || typeof swapped !== "object"
        || swapped.status !== "ahead"
        || swapped.behind_by !== 0
        || typeof swapped.ahead_by !== "number"
        || !Number.isFinite(swapped.ahead_by)
        || swapped.ahead_by <= 0
        || swapped.ahead_by > BASE_ADVANCE_MAX_COMMITS
        || swapped.ahead_by !== first.behind_by
        || !Array.isArray(swapped.files)
        || swapped.files.length > BASE_ADVANCE_MAX_FILES
        || swapped.files.length >= GITHUB_COMPARE_FILES_CAP
        || swapped.truncated === true
      ) {
        return undefined;
      }
      const swappedTotal = swapped.total_commits ?? swapped.ahead_by;
      if (typeof swappedTotal !== "number" || !Number.isFinite(swappedTotal) || swappedTotal > BASE_ADVANCE_MAX_COMMITS) return undefined;
      const validated = validateCompareFiles(swapped.files);
      if (!validated) return undefined;
      const touched = new Set<string>();
      for (const entry of validated) {
        if (opts.shouldKeepPath(entry.filename)) touched.add(entry.filename);
        if (entry.previous !== undefined && opts.shouldKeepPath(entry.previous)) touched.add(entry.previous);
      }
      if (touched.size === 0) {
        return { checkout: baseCheckout, delta: emptyDelta(), commitAsBase: false };
      }
      if (touched.size > BASE_ADVANCE_MAX_FILES) return undefined;
      const paths = [...touched];
      const lookup = yield* graphqlAdvanceEntries(gh, targetBaseSha, baseCheckout.root, paths, BASE_ADVANCE_MAX_FILES * 2, opts.isRateLimitError);
      if (!lookup) return undefined;
      const absAdded = new Map<string, Buffer>();
      const relAdded = new Map<string, Buffer>();
      const absDeleted = new Set<string>();
      const relDeleted = new Set<string>();
      for (const path of paths) {
        if (!lookup.has(path)) return undefined;
        const bytes = lookup.get(path);
        if (bytes === null || bytes === undefined) {
          absDeleted.add(absPath(path));
          relDeleted.add(path);
        } else {
          absAdded.set(absPath(path), bytes);
          relAdded.set(path, bytes);
        }
      }
      const candidate = baseCheckout.forkWithDelta(absAdded, absDeleted);
      if (!candidate) return undefined;
      return {
        checkout: candidate,
        delta: { addedOrModified: relAdded, deleted: relDeleted },
        commitAsBase: false,
      };
    }

    return undefined;
  });
}
