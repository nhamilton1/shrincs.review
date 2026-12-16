// Batch building (ADR 5098): one `--no-ff` merge commit per PR on the running tip, second parent = the PR's gated
// head, so GitHub closes each PR as merged when the batch reaches main. A PR that conflicts, adds a path an earlier
// PR in the batch added, or whose net change is not record-only is dropped alone: the rest of the batch is unaffected.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TrainGit, type Identity } from "./git.ts";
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

/** The trailer paragraph of the PR head's commit (`Agent:`, `Task:`, `Signed-off-by:`), or "" when it has none. */
export const headTrailers = Effect.fn("TrainBatch.headTrailers")(function* (head: string) {
  const git = yield* TrainGit.Service;
  const body = (yield* git.run(["log", "-1", "--format=%B", head])).stdout.trim();
  const last = body.split(/\n\s*\n/).at(-1)?.trim() ?? "";
  return /^Agent:/m.test(last) && /^Task:/m.test(last) ? last : "";
});

/** git's `crud()` set (ident.c): characters stripped from both ends of an identity. */
// eslint-disable-next-line no-control-regex
const GIT_CRUD_ENDS = /^[\x00-\x20.,:;<>"\\']+|[\x00-\x20.,:;<>"\\']+$/g;

/** Author of the PR's head commit, or undefined when it has no usable name and email (the train is then the author). */
export const headAuthor = Effect.fn("TrainBatch.headAuthor")(function* (head: string) {
  const git = yield* TrainGit.Service;
  const [name, email] = (yield* git.run(["log", "-1", "--format=%an%x00%ae", head])).stdout.replace(/\n$/, "").split("\0");
  // git refuses angle brackets and newlines in identities; an empty or odd one falls back to the train.
  if (!name || !email || /[<>\n\r]/.test(name + email) || name.length > 200 || email.length > 200) return undefined;
  // git strips these "crud" characters from both ends and refuses an identity that is nothing else (`.`, `;`, ...),
  // and controls anywhere: such a name would fail commit-tree and stop every train cycle.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name + email) || name.replace(GIT_CRUD_ENDS, "") === "" || email.replace(GIT_CRUD_ENDS, "") === "") return undefined;
  return { name, email };
});

export function mergeMessage(c: Pick<Candidate, "number" | "title">, trailers: string): string {
  const title = c.title.replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  return trailers ? `${title} (#${c.number})\n\n${trailers}\n` : `${title} (#${c.number})\n`;
}

/** The commit the mirror holds for `refs/pull/<n>/head`, or `Option.none()` when it was not fetched. */
const pullHead = Effect.fnUntraced(function* (n: number) {
  return yield* TrainGit.revParse(`refs/pull/${n}/head`).pipe(
    Effect.map(Option.some),
    Effect.catchTag(["TrainGit.CommandError", "TrainGit.ParseError"], () => Effect.succeed(Option.none<string>())),
  );
});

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

export const buildBatch = Effect.fn("TrainBatch.buildBatch")(function* (
  base: string,
  candidates: readonly Candidate[],
  who: Identity,
) {
  const git = yield* TrainGit.Service;
  let tip = base;
  const entries: BatchEntry[] = [];
  const dropped: DroppedEntry[] = [];

  for (const c of candidates) {
    const fetched = yield* pullHead(c.number);
    if (Option.isSome(fetched)) {
      // The mirror's ref moved past the gated head: the PR was pushed to. Never merge a head the gate did not see.
      if (fetched.value !== c.headOid) {
        dropped.push({ number: c.number, reason: "head-moved", detail: fetched.value });
        continue;
      }
    } else {
      const verified = yield* pullMergeHead(c.number, c.headOid);
      if (Option.isNone(verified)) {
        dropped.push({ number: c.number, reason: "head-missing" });
        continue;
      }
    }
    const treeOpt = yield* TrainGit.mergeTree(tip, c.headOid);
    if (Option.isNone(treeOpt)) {
      dropped.push({ number: c.number, reason: "conflict" });
      continue;
    }
    const tree = treeOpt.value;
    const tipTree = (yield* git.run(["rev-parse", `${tip}^{tree}`])).stdout.trim();
    if (tree === tipTree) {
      dropped.push({ number: c.number, reason: "empty" });
      continue;
    }
    const diffOut = (yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", tipTree, tree])).stdout;
    const scope = classify(yield* Effect.fromResult(parseRawZ(diffOut)));
    if (!scope.records) {
      dropped.push({ number: c.number, reason: "not-record-only", ...(scope.reason ? { detail: scope.reason } : {}) });
      continue;
    }
    const offence = yield* historyOffence(tip, c.headOid);
    if (Option.isSome(offence)) {
      dropped.push({ number: c.number, reason: "history", detail: offence.value });
      continue;
    }
    // The contributor stays the author on main's first-parent history, as with the queue's squash commits; the train
    // is the committer.
    const trailers = yield* headTrailers(c.headOid);
    const author = yield* headAuthor(c.headOid);
    // If git still refuses the contributor's identity, fall back to the train's rather than failing the cycle.
    const commit = yield* TrainGit.commitTree(tree, [tip, c.headOid], mergeMessage(c, trailers), who, author).pipe(
      Effect.catchTag("TrainGit.CommandError", (e) =>
        author ? TrainGit.commitTree(tree, [tip, c.headOid], mergeMessage(c, trailers), who, undefined) : Effect.fail(e)),
    );
    entries.push({ number: c.number, headOid: c.headOid, commit, scope });
    tip = commit;
  }

  const batchScope: Scope = entries.length > 0
    ? classify(yield* Effect.fromResult(parseRawZ(yield* TrainGit.diffRaw(base, tip))))
    : { records: false, graph: false, reason: "empty diff" };

  return { base, tip, entries, dropped, scope: batchScope } satisfies Batch;
});

export * as TrainBatch from "./batch.ts";
