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
 * A `--no-ff` merge brings every commit of the PR into main's history, not only its final tree (a squash did not).
 * So every commit the PR adds must itself touch record paths only, and none may be a merge commit: a file added and
 * later removed in the PR (a stray binary, a secret) would otherwise stay in main's history for good.
 * Returns `Option.some(offence)` on the first offence, or `Option.none()`.
 */
export const historyOffence = Effect.fn("TrainBatch.historyOffence")(function* (tip: string, head: string) {
  const git = yield* TrainGit.Service;
  const commits = (yield* git.run(["rev-list", "--parents", `${tip}..${head}`])).stdout.split("\n").filter(Boolean);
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

/** Author of the PR's head commit, or undefined when it has no usable name and email (the train is then the author). */
export const headAuthor = Effect.fn("TrainBatch.headAuthor")(function* (head: string) {
  const git = yield* TrainGit.Service;
  const [name, email] = (yield* git.run(["log", "-1", "--format=%an%x00%ae", head])).stdout.replace(/\n$/, "").split("\0");
  // git refuses angle brackets and newlines in identities; an empty or odd one falls back to the train.
  if (!name || !email || /[<>\n\r]/.test(name + email) || name.length > 200 || email.length > 200) return undefined;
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
    if (Option.isNone(fetched)) {
      dropped.push({ number: c.number, reason: "head-missing" });
      continue;
    }
    // The mirror's ref moved past the gated head: the PR was pushed to. Never merge a head the gate did not see.
    if (fetched.value !== c.headOid) {
      dropped.push({ number: c.number, reason: "head-moved", detail: fetched.value });
      continue;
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
    const commit = yield* TrainGit.commitTree(tree, [tip, c.headOid], mergeMessage(c, trailers), who, author);
    entries.push({ number: c.number, headOid: c.headOid, commit, scope });
    tip = commit;
  }

  const batchScope: Scope = entries.length > 0
    ? classify(yield* Effect.fromResult(parseRawZ(yield* TrainGit.diffRaw(base, tip))))
    : { records: false, graph: false, reason: "empty diff" };

  return { base, tip, entries, dropped, scope: batchScope } satisfies Batch;
});

export * as TrainBatch from "./batch.ts";
