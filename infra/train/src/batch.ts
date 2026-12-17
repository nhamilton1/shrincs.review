// Batch building (ADR 5098): one `--no-ff` merge commit per PR on the running tip, second parent = the PR's gated
// head, so GitHub closes each PR as merged when the batch reaches main. A PR that conflicts, adds a path an earlier
// PR in the batch added, or whose net change is not record-only is dropped alone: the rest of the batch is unaffected.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { OID, TrainGit, type Identity } from "./git.ts";
import { classify, EVIDENCE_PATH, GRAPH_PATH, parseRawZ, RECORD_PATH, type Scope } from "./scope.ts";

export interface Candidate {
  readonly number: number;
  /** The head the gate passed on. The batch uses exactly this commit or drops the PR. */
  readonly headOid: string;
  readonly title: string;
}

export type DropReason =
  | "head-missing"
  | "head-moved"
  | "conflict"
  | "empty"
  | "not-record-only"
  | "history"
  | "checks-failed"
  | "gate-failed";

export interface DroppedEntry {
  readonly number: number;
  readonly reason: DropReason;
  readonly detail?: string;
}

export interface BatchEntry {
  readonly number: number;
  readonly headOid: string;
  readonly commit: string;
  /** What this PR adds on top of the tip before it. */
  readonly scope: Scope;
  /** Paths changed by this PR on top of the tip before it (from `diff-tree` in `buildBatch`). */
  readonly paths: ReadonlyArray<string>;
}

export interface Batch {
  readonly base: string;
  readonly tip: string;
  readonly entries: ReadonlyArray<BatchEntry>;
  readonly dropped: ReadonlyArray<DroppedEntry>;
  /** The whole batch's diff from base, classified as ci.yml classifies a merge group. */
  readonly scope: Scope;
}

/**
 * The commits `head` adds to `tip`, as `rev-list --parents` lines; stops at 51. `rev-list tip..head` walks by commit
 * date and, when dates on main are out of order (they are: merged PR heads keep their own dates), can also list
 * commits that are already in `tip`. On 2026-12-15 that parked 351 one-commit PRs as touching platform paths. It
 * never leaves out an added commit, so a listing of one is right; otherwise walk it from `head` and stop at every
 * commit `merge-base --is-ancestor` finds in `tip`.
 */
const addedCommits = Effect.fn("TrainBatch.addedCommits")(function* (tip: string, head: string) {
  const git = yield* TrainGit.Service;
  const listed = (yield* git.run(["rev-list", "--parents", `${tip}..${head}`])).stdout.split("\n").filter(Boolean);
  if (listed.length <= 1) return listed;
  const lines = new Map(listed.map((l) => [l.split(" ", 1)[0]!, l]));
  const added: string[] = [];
  const queue = [head];
  const seen = new Set(queue);
  while (queue.length && added.length <= 50) {
    const c = queue.shift()!;
    const line = lines.get(c);
    if (line === undefined || (yield* TrainGit.isAncestor(c, tip))) continue;
    added.push(line);
    for (const p of line.split(" ").slice(1)) {
      if (!seen.has(p)) {
        seen.add(p);
        queue.push(p);
      }
    }
  }
  return added;
});

/**
 * A `--no-ff` merge brings every commit of the PR into main's history, not only its final tree (a squash did not).
 * So every commit the PR adds must itself touch record paths only, and none may be a merge commit: a file added and
 * later removed in the PR (a stray binary, a secret) would otherwise stay in main's history for good.
 * Returns `Option.some(offence)` on the first offence, or `Option.none()`.
 */
export const historyOffence = Effect.fn("TrainBatch.historyOffence")(function* (tip: string, head: string) {
  const git = yield* TrainGit.Service;
  const commits = yield* addedCommits(tip, head);
  if (commits.length > 50) return Option.some("more than 50 commits");
  for (const line of commits) {
    const [c, ...parents] = line.split(" ");
    if (parents.length > 1) return Option.some(`merge commit ${c!.slice(0, 12)}`);
    const raw = parents.length === 0
      ? yield* git.run(["diff-tree", "--root", "-r", "-z", "--raw", "--no-renames", "--no-commit-id", c!])
      : yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", parents[0]!, c!]);
    const changes = yield* Effect.fromResult(parseRawZ(raw.stdout));
    for (const ch of changes) {
      if (!RECORD_PATH.test(ch.path) && !EVIDENCE_PATH.test(ch.path) && !GRAPH_PATH.test(ch.path)) {
        return Option.some(`commit ${c!.slice(0, 12)} touches ${ch.path}`);
      }
    }
  }
  return Option.none<string>();
});

function parseTrailers(body: string): string {
  const last = body.trim().split(/\n\s*\n/).at(-1)?.trim() ?? "";
  return /^Agent:/m.test(last) && /^Task:/m.test(last) ? last : "";
}

/** The trailer paragraph of the PR head's commit (`Agent:`, `Task:`, `Signed-off-by:`), or "" when it has none. */
export const headTrailers = Effect.fn("TrainBatch.headTrailers")(function* (head: string) {
  const git = yield* TrainGit.Service;
  const body = (yield* git.run(["log", "-1", "--format=%B", head])).stdout;
  return parseTrailers(body);
});

/** git's `crud()` set (ident.c): characters stripped from both ends of an identity. */
// eslint-disable-next-line no-control-regex
const GIT_CRUD_ENDS = /^[\x00-\x20.,:;<>"\\']+|[\x00-\x20.,:;<>"\\']+$/g;

function validateAuthor(name: string | undefined, email: string | undefined): { name: string; email: string } | undefined {
  // git refuses angle brackets and newlines in identities; an empty or odd one falls back to the train.
  if (!name || !email || /[<>\n\r]/.test(name + email) || name.length > 200 || email.length > 200) return undefined;
  // git strips these "crud" characters from both ends and refuses an identity that is nothing else (`.`, `;`, ...),
  // and controls anywhere: such a name would fail commit-tree and stop every train cycle.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name + email) || name.replace(GIT_CRUD_ENDS, "") === "" || email.replace(GIT_CRUD_ENDS, "") === "") return undefined;
  return { name, email };
}

/** Author of the PR's head commit, or undefined when it has no usable name and email (the train is then the author). */
export const headAuthor = Effect.fn("TrainBatch.headAuthor")(function* (head: string) {
  const git = yield* TrainGit.Service;
  const [name, email] = (yield* git.run(["log", "-1", "--format=%an%x00%ae", head])).stdout.replace(/\n$/, "").split("\0");
  return validateAuthor(name, email);
});

export function mergeMessage(c: Pick<Candidate, "number" | "title">, trailers: string): string {
  const title = c.title.replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  return trailers ? `${title} (#${c.number})\n\n${trailers}\n` : `${title} (#${c.number})\n`;
}

/**
 * The approved head from GitHub's test merge ref, but only when it is verifiably that exact commit: the ref must be a
 * two-parent merge commit whose second parent is `approved`, and that parent must resolve to the same commit in the
 * mirror. GitHub sometimes omits `refs/pull/<n>/head` while still serving `refs/pull/<n>/merge`; its first parent or
 * any other parent is never used as the PR head.
 */
const pullMergeHead = Effect.fnUntraced(function* (n: number, approved: string) {
  const git = yield* TrainGit.Service;
  const merge = yield* TrainGit.revParse(`refs/pull/${n}/merge`).pipe(
    Effect.map(Option.some),
    Effect.catchTag(["TrainGit.CommandError", "TrainGit.ParseError"], () => Effect.succeed(Option.none<string>())),
  );
  if (Option.isNone(merge)) return Option.none<string>();
  const parents = yield* git.run(["show", "-s", "--format=%P", merge.value]).pipe(
    Effect.map((r) => r.stdout.trim().split(/\s+/).filter(Boolean)),
    Effect.catchTag("TrainGit.CommandError", () => Effect.succeed([] as string[])),
  );
  if (parents.length !== 2 || parents[1] !== approved) return Option.none<string>();
  const head = yield* TrainGit.revParse(approved).pipe(
    Effect.map(Option.some),
    Effect.catchTag(["TrainGit.CommandError", "TrainGit.ParseError"], () => Effect.succeed(Option.none<string>())),
  );
  return Option.isSome(head) && head.value === approved ? Option.some(approved) : Option.none<string>();
});

interface CommitMeta {
  readonly parents: ReadonlyArray<string>;
  readonly trailers: string;
  readonly author: { name: string; email: string } | undefined;
}

/** Resolve all `refs/pull/<n>/head` commit OIDs in one `git for-each-ref` call. */
const resolvePullHeads = Effect.fnUntraced(function* (numbers: ReadonlyArray<number>) {
  const out = new Map<number, string>();
  if (numbers.length === 0) return out;
  const git = yield* TrainGit.Service;
  const refs = [...new Set(numbers)].map((n) => `refs/pull/${n}/head`);
  const res = yield* git.run([
    "for-each-ref",
    "--format=%(refname)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)",
    ...refs,
  ]).pipe(Effect.catchTag("TrainGit.CommandError", () => Effect.succeed({ stdout: "" })));
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const [refname, objType, objName, peeledType, peeledName] = line.split("\0");
    const m = /^refs\/pull\/(\d+)\/head$/.exec(refname ?? "");
    if (!m) continue;
    const oid = objType === "commit" ? objName : objType === "tag" && peeledType === "commit" ? peeledName : undefined;
    if (oid && OID.test(oid)) out.set(Number(m[1]), oid);
  }
  return out;
});

/** Fetch parents, trailers, and validated author for unique commit OIDs in one `git log -z --no-walk` call. */
const loadCommitMeta = Effect.fnUntraced(function* (oids: ReadonlyArray<string>) {
  const out = new Map<string, CommitMeta>();
  if (oids.length === 0) return out;
  const git = yield* TrainGit.Service;
  const res = yield* git.run([
    "log",
    "-z",
    "--no-walk=unsorted",
    "--format=%H%x00%P%x00%an%x00%ae%x00%B",
    ...oids,
  ]);
  const parts = res.stdout.split("\0");
  for (let i = 0; i + 4 < parts.length; i += 5) {
    const oid = parts[i]!;
    if (!OID.test(oid)) continue;
    const parents = parts[i + 1]!.trim().split(/\s+/).filter(Boolean);
    const author = validateAuthor(parts[i + 2], parts[i + 3]);
    const trailers = parseTrailers(parts[i + 4]!);
    out.set(oid, { parents, trailers, author });
  }
  return out;
});

/** Single-commit history check when `parent` is already verified as an ancestor of `base`. */
const singleCommitHistoryOffence = Effect.fnUntraced(function* (parent: string, head: string) {
  const git = yield* TrainGit.Service;
  const raw = yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", parent, head]);
  const changes = yield* Effect.fromResult(parseRawZ(raw.stdout));
  for (const ch of changes) {
    if (!RECORD_PATH.test(ch.path) && !EVIDENCE_PATH.test(ch.path) && !GRAPH_PATH.test(ch.path)) {
      return Option.some(`commit ${head.slice(0, 12)} touches ${ch.path}`);
    }
  }
  return Option.none<string>();
});

export const buildBatch = Effect.fn("TrainBatch.buildBatch")(function* (
  base: string,
  candidates: readonly Candidate[],
  who: Identity,
) {
  const git = yield* TrainGit.Service;
  let tip = base;
  const entries: BatchEntry[] = [];
  const dropped: DroppedEntry[] = [];
  if (candidates.length === 0) {
    return { base, tip, entries, dropped, scope: { records: false, graph: false, reason: "empty diff" } } satisfies Batch;
  }

  // 1. Resolve all `refs/pull/<n>/head` refs in one git call; fall back to `pullMergeHead` only for missing refs.
  const fetchedHeads = yield* resolvePullHeads(candidates.map((c) => c.number));
  const precheck = new Map<number, "ok" | DroppedEntry>();
  const verifiedOids: string[] = [];
  const seenVerified = new Set<string>();
  for (const c of candidates) {
    const fetched = fetchedHeads.get(c.number);
    if (fetched !== undefined) {
      // The mirror's ref moved past the gated head: the PR was pushed to. Never merge a head the gate did not see.
      if (fetched !== c.headOid) {
        precheck.set(c.number, { number: c.number, reason: "head-moved", detail: fetched });
        continue;
      }
    } else {
      const verified = yield* pullMergeHead(c.number, c.headOid);
      if (Option.isNone(verified)) {
        precheck.set(c.number, { number: c.number, reason: "head-missing" });
        continue;
      }
    }
    precheck.set(c.number, "ok");
    if (!seenVerified.has(c.headOid)) {
      seenVerified.add(c.headOid);
      verifiedOids.push(c.headOid);
    }
  }

  // 2. Load parents, trailers, and authors for all verified heads in one `git log` call, and resolve `base^{tree}` once.
  const [commitMeta, baseTreeRes] = yield* Effect.all([
    loadCommitMeta(verifiedOids),
    git.run(["rev-parse", `${base}^{tree}`]),
  ]);
  let tipTree = baseTreeRes.stdout.trim();

  // Memoize `isAncestor(parent, base)` across unique parents (most PRs branch off a handful of recent `main` commits).
  const parentInBase = new Map<string, boolean>();
  const uniqueSingleParents = [...new Set(
    verifiedOids
      .map((oid) => commitMeta.get(oid)?.parents)
      .filter((p): p is ReadonlyArray<string> => p !== undefined && p.length === 1)
      .map((p) => p[0]!),
  )];
  yield* Effect.forEach(
    uniqueSingleParents,
    (parent) =>
      TrainGit.isAncestor(parent, base).pipe(
        Effect.tap((ok) => Effect.sync(() => { parentInBase.set(parent, ok); })),
      ),
    { concurrency: 16, discard: true },
  );

  // Pre-check history in parallel for 1-commit PRs whose parent is already in `base` (skips per-PR `rev-list tip..head`).
  const singleHistory = new Map<string, Option.Option<string>>();
  const singleCommitHeads = verifiedOids.filter((oid) => {
    const p = commitMeta.get(oid)?.parents;
    return p !== undefined && p.length === 1 && parentInBase.get(p[0]!) === true;
  });
  yield* Effect.forEach(
    singleCommitHeads,
    (oid) =>
      singleCommitHistoryOffence(commitMeta.get(oid)!.parents[0]!, oid).pipe(
        Effect.tap((off) => Effect.sync(() => { singleHistory.set(oid, off); })),
      ),
    { concurrency: 16, discard: true },
  );

  for (const c of candidates) {
    const status = precheck.get(c.number);
    if (status && status !== "ok") {
      dropped.push(status);
      continue;
    }
    const treeOpt = yield* TrainGit.mergeTree(tip, c.headOid);
    if (Option.isNone(treeOpt)) {
      dropped.push({ number: c.number, reason: "conflict" });
      continue;
    }
    const tree = treeOpt.value;
    if (tree === tipTree) {
      dropped.push({ number: c.number, reason: "empty" });
      continue;
    }
    const diffOut = (yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", tipTree, tree])).stdout;
    const changes = yield* Effect.fromResult(parseRawZ(diffOut));
    const scope = classify(changes);
    if (!scope.records) {
      dropped.push({ number: c.number, reason: "not-record-only", ...(scope.reason ? { detail: scope.reason } : {}) });
      continue;
    }
    // When `head` has one parent in `base` (hence in `tip`) and `tree !== tipTree` (so `head` is not already in `tip`),
    // `addedCommits(tip, head)` is strictly `[head]` and its precomputed `diff-tree` is exact.
    const preOffence = singleHistory.get(c.headOid);
    const offence = preOffence !== undefined ? preOffence : yield* historyOffence(tip, c.headOid);
    if (Option.isSome(offence)) {
      dropped.push({ number: c.number, reason: "history", detail: offence.value });
      continue;
    }
    // The contributor stays the author on main's first-parent history, as with the queue's squash commits; the train
    // is the committer.
    const meta = commitMeta.get(c.headOid);
    const trailers = meta ? meta.trailers : yield* headTrailers(c.headOid);
    const author = meta ? meta.author : yield* headAuthor(c.headOid);
    // If git still refuses the contributor's identity, fall back to the train's rather than failing the cycle.
    const commit = yield* TrainGit.commitTree(tree, [tip, c.headOid], mergeMessage(c, trailers), who, author).pipe(
      Effect.catchTag("TrainGit.CommandError", (e) =>
        author ? TrainGit.commitTree(tree, [tip, c.headOid], mergeMessage(c, trailers), who, undefined) : Effect.fail(e)),
    );
    entries.push({ number: c.number, headOid: c.headOid, commit, scope, paths: changes.map((ch) => ch.path) });
    tip = commit;
    tipTree = tree;
  }

  const batchScope: Scope = entries.length > 0
    ? classify(yield* Effect.fromResult(parseRawZ(yield* TrainGit.diffRaw(base, tip))))
    : { records: false, graph: false, reason: "empty diff" };

  return { base, tip, entries, dropped, scope: batchScope } satisfies Batch;
});

export * as TrainBatch from "./batch.ts";
