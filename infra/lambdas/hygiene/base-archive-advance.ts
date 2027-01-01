// Exact incremental base-archive advance: move a warm `ArchiveCheckout` from one main commit to another using
// GitHub's compare API plus batched GraphQL file reads, without downloading a full tarball. Any uncertainty
// (dangerous/replaced path, non-regular blob, binary/truncated text, divergence, oversized delta) fails closed and
// returns undefined so the caller falls back to the full tarball.
//
// GitHub's compare API lists at most 300 changed files for a whole comparison, even paginated. A delta larger than
// that is walked in hops along main's first-parent chain: each hop is its own `ahead` compare under 300 files, the
// hops' file operations are composed in order, and the composed delta is read at the target. During the 2026-12-24
// PR flood main landed in bursts of about 300 one-file merges every 5-10 min (median warm-reload delta 300 files,
// p90 600), so one compare could not cover a typical delta and every warm instance reloaded the 10 GB base.
//
// Hop ends are found walking BACK from the range's head. An unpaged compare lists at most 250 commits and they are
// the NEWEST (checked against shrincsnet/shrincs.review 2026-12-26: 1,563 commits ahead, 250 listed, the head's
// first-parent line ran 234 merges back through them). A paged compare lists the OLDEST first, ordered by commit date,
// so PR-branch commits written hours before they merged come first: on that range the oldest 500 held no merge at
// all and the oldest 1,000 held 281. Walking forward from the base therefore found no chain once a range passed 250
// commits (`hop-no-chain`), while the newest 250 always end at the head.
import * as Effect from "effect/Effect";
import { BudgetExhaustedError, RateLimitedError, type GhPullFile, type GitHubClient } from "../lib/github.ts";
import { DEFAULT_TAR_LIMITS, safeRelative } from "../lib/tar.ts";
import { normalize, join } from "node:path";
import { ArchiveCheckout, needsBytes } from "./archive-checkout.ts";
import type { StepTimes } from "./adapters.ts";

/**
 * Most validation paths (kept by `shouldKeepPath`) one advance may read or delete, across all hops. About one path
 * per merge and two commits per merge, so this matches BASE_ADVANCE_MAX_COMMITS; reading it takes 50 GraphQL calls.
 */
export const BASE_ADVANCE_MAX_FILES = 2000;
/**
 * Most commits (GitHub's `ahead_by`/`behind_by`, merges and PR commits alike) one advance may span. Main moved up to
 * about 1,400 commits/h on 2026-12-26 and the warm bases that fell back were mostly 2,500-4,000 commits behind; a hop
 * covers about 470 commits, so this is about 9 hops (19 compares) plus the reads, inside the per-invocation budget.
 */
export const BASE_ADVANCE_MAX_COMMITS = 4000;
/** GitHub lists at most this many files per comparison; a list this long may be cut, so it fails closed. */
export const GITHUB_COMPARE_FILES_CAP = 300;
/** Most compares in a multi-hop walk (each hop plus its failed, halved tries and the remaining-range compares). */
export const BASE_ADVANCE_MAX_COMPARES = 30;
/** Most hops in one walk. */
export const BASE_ADVANCE_MAX_HOPS = 12;
/**
 * GitHub calls an advance leaves for the rest of the invocation (hygiene's per-invocation budget defaults to 120;
 * a gate run otherwise makes about 12). When the walk or the reads would cut into this, the advance falls back to the
 * full load (one tarball download) rather than starve the gate's own reads.
 */
export const BASE_ADVANCE_CALL_RESERVE = 40;
/** Most paths changed in all hops together, kept or not (bounds the composed operation map). */
const MAX_COMPOSED_PATHS = 3 * BASE_ADVANCE_MAX_FILES;

const GRAPHQL_ADVANCE_BATCH = 40;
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
  /** Compares whose file lists were composed into `delta`: 0 for `identical`, 1 for a single compare, more for a walk. */
  readonly hops: number;
}

export interface AdvanceBaseOptions {
  shouldKeepPath: (rel: string) => boolean;
  isRateLimitError: (e: unknown) => boolean;
  times?: StepTimes;
  /** Called once with a short reason (`diverged`, `hop-gap`, `too-many-files`, `behind:...`) whenever the advance falls back. */
  onFallback?: (reason: string) => void;
  /**
   * Asked once with the first compare's `ahead_by` when the target is ahead: true falls back (`snapshot-preferred`)
   * before any further GitHub call, because the caller can restore the target faster than the walk would take
   * (a stored base snapshot, base-snapshots.ts). The caller checks the store only for a walk long enough to matter,
   * so a short advance makes no extra request. Never asked for a `behind` target, which stays an ephemeral view.
   */
  preferReload?: (aheadBy: number) => boolean | Promise<boolean>;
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

const SHA_RE = /^[0-9a-f]{40}$/;

type PathOp = "present" | "absent";

/** A composed walk: per-path final operation (ahead) and every path any hop listed, old names included (behind). */
interface Walk {
  readonly ops: ReadonlyMap<string, PathOp>;
  readonly touched: ReadonlySet<string>;
  readonly hops: number;
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0;
}

/** Why `r` is not an `ahead` compare from an ancestor (positive `ahead_by`, `behind_by` 0, counts within the cap). */
function aheadProblem(r: CompareResult | undefined): string | undefined {
  if (!r || typeof r !== "object" || r.status !== "ahead" || r.behind_by !== 0) return "unexpected-status";
  if (!isCount(r.ahead_by) || r.ahead_by === 0) return "unexpected-status";
  const total = r.total_commits ?? r.ahead_by;
  if (!isCount(total)) return "unexpected-status";
  if (r.ahead_by > BASE_ADVANCE_MAX_COMMITS || total > BASE_ADVANCE_MAX_COMMITS) return "too-many-commits";
  return undefined;
}

function isAhead(r: CompareResult | undefined): r is CompareResult {
  return aheadProblem(r) === undefined;
}

/** The compare's file list is complete: present, under GitHub's 300-file listing limit and not truncated. */
function filesListed(r: CompareResult): r is CompareResult & { files: GhPullFile[] } {
  return Array.isArray(r.files) && r.files.length < GITHUB_COMPARE_FILES_CAP && r.truncated !== true;
}

/**
 * `head`'s first-parent ancestors listed on a compare page, nearest first, stopping before `base` and at the first
 * parent the page does not list. An unpaged compare lists the range's newest commits (the head among them), so this
 * line runs from the head back as far as the page reaches. Main lands through the merge queue, so each main commit's
 * first parent is the previous main commit; PR-branch commits on the page are never on this line. Empty when the head
 * is not listed or any listed commit is malformed. The line only proposes hop ends: every hop is checked by its own
 * compare.
 */
function firstParentChain(head: string, base: string, commits: unknown): string[] {
  if (!Array.isArray(commits)) return [];
  const firstParent = new Map<string, string>();
  for (const c of commits) {
    if (!c || typeof c !== "object") return [];
    const sha = (c as { sha?: unknown }).sha;
    const parents = (c as { parents?: unknown }).parents;
    if (typeof sha !== "string" || !SHA_RE.test(sha) || !Array.isArray(parents) || parents.length === 0) return [];
    const first = (parents[0] as { sha?: unknown } | null | undefined)?.sha;
    if (typeof first !== "string" || !SHA_RE.test(first)) return [];
    firstParent.set(sha, first);
  }
  const chain: string[] = [];
  const seen = new Set<string>([head, base]);
  let current = head;
  for (;;) {
    const parent = firstParent.get(current);
    if (parent === undefined || seen.has(parent) || !firstParent.has(parent)) break;
    seen.add(parent);
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/**
 * Composes the tree delta `from` → `to` (`first` is the validated `ahead` compare of that range). When `first` lists
 * its files completely that is one hop. Otherwise the walk takes the first-parent line back from the range's head on
 * the range's compare page, tries the farthest commit on it as the hop's start and halves toward the head on a cut
 * list, then repeats on the range that is left (`from` to the hop's start), whose compare lists its own newest
 * commits. Each hop is checked: the hop and the remaining range must both be `ahead` and their `ahead_by` must add up
 * to the range's (a commit set that does not partition is a gap). Tree diffs of consecutive ancestor ranges compose
 * exactly; the hops are found newest first and composed oldest first, last operation per path winning.
 * Returns a reason string on any failure.
 */
function walkAhead(
  compare: (base: string, head: string) => Effect.Effect<CompareResult | undefined, unknown>,
  from: string,
  to: string,
  first: CompareResult,
  composeOps: boolean,
  callsLeft: () => number | undefined,
  /** Compares already made for this advance, `first` included (the behind path also made the forward one). */
  spent: number,
): Effect.Effect<Walk | string, unknown> {
  return Effect.gen(function* () {
    const problem = aheadProblem(first);
    if (problem) return problem;
    const touched = new Set<string>();
    // Per hop, newest first: its present/absent paths (only when composing).
    const found: { present: string[]; absent: string[] }[] = [];
    const take = (files: readonly GhPullFile[]): string | undefined => {
      const validated = validateCompareFiles(files);
      if (!validated) return "bad-file-entry";
      for (const entry of validated) {
        touched.add(entry.filename);
        if (entry.previous !== undefined) touched.add(entry.previous);
      }
      if (composeOps) {
        const hop = aheadOps(validated);
        if (!hop) return "conflicting-ops";
        found.push(hop);
      }
      if (touched.size > MAX_COMPOSED_PATHS) return "too-many-files";
      return undefined;
    };
    let compares = spent;
    const spend = (): boolean => {
      compares++;
      if (compares > BASE_ADVANCE_MAX_COMPARES) return false;
      const left = callsLeft();
      return left === undefined || left > BASE_ADVANCE_CALL_RESERVE;
    };
    let end = to;
    let current = first;
    let hops = 0;
    for (;;) {
      if (filesListed(current)) {
        const bad = take(current.files);
        if (bad) return bad;
        hops++;
        break;
      }
      if (hops + 1 >= BASE_ADVANCE_MAX_HOPS) return "too-many-hops";
      const chain = firstParentChain(end, from, current.commits);
      if (chain.length === 0) return "hop-no-chain";
      let idx = chain.length - 1;
      let hop: (CompareResult & { files: GhPullFile[] }) | undefined;
      for (;;) {
        if (!spend()) return "hop-call-budget";
        const tried = yield* compare(chain[idx]!, end);
        if (!isAhead(tried) || tried.ahead_by >= current.ahead_by) return "hop-gap";
        if (filesListed(tried)) {
          hop = tried;
          break;
        }
        if (idx === 0) return "hop-too-large";
        idx = Math.floor(idx / 2);
      }
      const bad = take(hop.files);
      if (bad) return bad;
      hops++;
      end = chain[idx]!;
      if (!spend()) return "hop-call-budget";
      const rest = yield* compare(from, end);
      if (!isAhead(rest) || hop.ahead_by + rest.ahead_by !== current.ahead_by) return "hop-gap";
      current = rest;
    }
    const ops = new Map<string, PathOp>();
    for (let i = found.length - 1; i >= 0; i--) {
      const hop = found[i]!;
      for (const path of hop.absent) {
        ops.delete(path);
        ops.set(path, "absent");
      }
      for (const path of hop.present) {
        ops.delete(path);
        ops.set(path, "present");
      }
    }
    return { ops, touched, hops };
  });
}

/**
 * Advances `baseCheckout` from `cachedSha` to `targetBaseSha`:
 * - `identical`: returns the same checkout with an empty delta (`commitAsBase: true`).
 * - `ahead`: applies the exact compare delta at `targetBaseSha` via `forkWithDelta` (`commitAsBase: true`). A delta
 *   GitHub cannot list in one compare is composed from hops (`walkAhead`); every composed path, removed ones included,
 *   is then read at the target and must agree with the composition.
 * - `behind`: compares the other way (walking hops the same way), reconstructs the target tree from `cachedSha` via
 *   `forkWithDelta` by reading every touched path at the target (`commitAsBase: false` so the warm cache keeps the
 *   newer commit).
 * At most BASE_ADVANCE_MAX_FILES validation paths are read. Any fallback condition calls `opts.onFallback` with a
 * reason and returns undefined. Rate-limit, budget and GraphQL rate-limit errors always propagate.
 */
export function advanceBaseCheckoutEffect(
  gh: Pick<GitHubClient, "compareCommits" | "graphqlEffect" | "repo"> & Partial<Pick<GitHubClient, "compareCommitsEffect" | "remaining">>,
  cachedSha: string,
  baseCheckout: ArchiveCheckout,
  targetBaseSha: string,
  opts: AdvanceBaseOptions,
): Effect.Effect<AdvanceBaseResult | undefined, unknown> {
  const fail = (reason: string): undefined => {
    opts.onFallback?.(reason);
    return undefined;
  };
  if (
    !baseCheckout.source
    || !SHA_RE.test(cachedSha)
    || !SHA_RE.test(targetBaseSha)
    || (typeof gh.compareCommitsEffect !== "function" && typeof gh.compareCommits !== "function")
    || typeof gh.graphqlEffect !== "function"
  ) {
    return Effect.succeed(fail("unsupported"));
  }
  const propagate = (e: unknown): boolean =>
    e instanceof RateLimitedError || e instanceof BudgetExhaustedError || opts.isRateLimitError(e);
  // Unpaged on purpose: the walk needs the range's NEWEST commits (see `firstParentChain`); a paged compare lists the
  // oldest and puts the file list on page 1 only.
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
  const callsLeft = (): number | undefined => {
    const left = (gh as { remaining?: unknown }).remaining;
    return typeof left === "number" && Number.isFinite(left) ? left : undefined;
  };
  // Multi-hop reads may take tens of GraphQL calls; keep the invocation's reserve or fall back to the tarball.
  const readsFit = (hops: number, paths: number): boolean => {
    if (hops <= 1) return true;
    const left = callsLeft();
    return left === undefined || left - Math.ceil(paths / GRAPHQL_ADVANCE_BATCH) >= BASE_ADVANCE_CALL_RESERVE;
  };
  const absPath = (p: string): string => normalize(join(baseCheckout.root, p));

  return Effect.gen(function* () {
    const first = yield* compare(cachedSha, targetBaseSha);
    if (!first || typeof first !== "object") return fail("compare-failed");

    if (first.status === "identical") {
      if (first.ahead_by !== 0 || first.behind_by !== 0 || first.truncated === true) return fail("unexpected-status");
      return { checkout: baseCheckout, delta: emptyDelta(), commitAsBase: true, hops: 0 };
    }

    if (first.status === "ahead") {
      const prefer = opts.preferReload;
      const aheadBy = first.ahead_by;
      if (prefer && isCount(aheadBy)) {
        // A failing check counts as "no": the walk goes ahead as without it.
        const preferred = yield* Effect.tryPromise({ try: async () => prefer(aheadBy), catch: (e) => e }).pipe(Effect.catch(() => Effect.succeed(false)));
        if (preferred) return fail("snapshot-preferred");
      }
      const walk = yield* walkAhead(compare, cachedSha, targetBaseSha, first, true, callsLeft, 1);
      if (typeof walk === "string") return fail(walk);
      const present: string[] = [];
      const absent: string[] = [];
      for (const [path, op] of walk.ops) {
        if (!opts.shouldKeepPath(path)) continue;
        if (op === "present") present.push(path);
        else absent.push(path);
      }
      if (present.length + absent.length > BASE_ADVANCE_MAX_FILES) return fail("too-many-files");
      if (present.length === 0 && absent.length === 0) {
        return { checkout: baseCheckout, delta: emptyDelta(), commitAsBase: true, hops: walk.hops };
      }
      // One compare: removals come straight from GitHub's list. Composed hops: read removed paths too, so a
      // composition that disagrees with the target tree fails closed.
      const toRead = walk.hops > 1 ? [...present, ...absent] : present;
      if (!readsFit(walk.hops, toRead.length)) return fail("call-budget");
      const lookup = toRead.length === 0
        ? new Map<string, Buffer | null>()
        : yield* graphqlAdvanceEntries(gh, targetBaseSha, baseCheckout.root, toRead, BASE_ADVANCE_MAX_FILES, opts.isRateLimitError);
      if (!lookup) return fail("graphql-failed");
      const absAdded = new Map<string, Buffer>();
      const relAdded = new Map<string, Buffer>();
      for (const path of present) {
        if (!lookup.has(path)) return fail("graphql-failed");
        const bytes = lookup.get(path);
        if (bytes === null || bytes === undefined) return fail("presence-mismatch"); // compare said present
        absAdded.set(absPath(path), bytes);
        relAdded.set(path, bytes);
      }
      const absDeleted = new Set<string>();
      const relDeleted = new Set<string>();
      for (const path of absent) {
        if (walk.hops > 1 && (!lookup.has(path) || lookup.get(path) !== null)) return fail("presence-mismatch");
        absDeleted.add(absPath(path));
        relDeleted.add(path);
      }
      const candidate = baseCheckout.forkWithDelta(absAdded, absDeleted);
      if (!candidate) return fail("fork-failed");
      return {
        checkout: candidate,
        delta: { addedOrModified: relAdded, deleted: relDeleted },
        commitAsBase: true,
        hops: walk.hops,
      };
    }

    if (first.status === "behind") {
      const failBehind = (reason: string): undefined => fail(`behind:${reason}`);
      if (first.ahead_by !== 0 || !isCount(first.behind_by) || first.behind_by === 0) return failBehind("unexpected-status");
      if (first.behind_by > BASE_ADVANCE_MAX_COMMITS) return failBehind("too-many-commits");
      const swapped = yield* compare(targetBaseSha, cachedSha);
      const problem = aheadProblem(swapped);
      if (problem) return failBehind(problem);
      if (swapped!.ahead_by !== first.behind_by) return failBehind("count-mismatch");
      const walk = yield* walkAhead(compare, targetBaseSha, cachedSha, swapped!, false, callsLeft, 2);
      if (typeof walk === "string") return failBehind(walk);
      const paths = [...walk.touched].filter(opts.shouldKeepPath);
      if (paths.length === 0) {
        return { checkout: baseCheckout, delta: emptyDelta(), commitAsBase: false, hops: walk.hops };
      }
      if (paths.length > BASE_ADVANCE_MAX_FILES) return failBehind("too-many-files");
      if (!readsFit(walk.hops, paths.length)) return failBehind("call-budget");
      const lookup = yield* graphqlAdvanceEntries(gh, targetBaseSha, baseCheckout.root, paths, BASE_ADVANCE_MAX_FILES, opts.isRateLimitError);
      if (!lookup) return failBehind("graphql-failed");
      const absAdded = new Map<string, Buffer>();
      const relAdded = new Map<string, Buffer>();
      const absDeleted = new Set<string>();
      const relDeleted = new Set<string>();
      for (const path of paths) {
        if (!lookup.has(path)) return failBehind("graphql-failed");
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
      if (!candidate) return failBehind("fork-failed");
      return {
        checkout: candidate,
        delta: { addedOrModified: relAdded, deleted: relDeleted },
        commitAsBase: false,
        hops: walk.hops,
      };
    }

    return fail(first.status === "diverged" ? "diverged" : "unexpected-status");
  });
}
