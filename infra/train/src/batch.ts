// Batch building (ADR 5098): one `--no-ff` merge commit per PR on the running tip, second parent = the PR's gated
// head, so GitHub closes each PR as merged when the batch reaches main. A PR that conflicts, adds a path an earlier
// PR in the batch added, or whose net change is not record-only is dropped alone: the rest of the batch is unaffected.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { OID, TrainGit, type Identity } from "./git.ts";
import { ADDED_REGULAR, classify, EVIDENCE_PATH, GRAPH_PATH, parseRawZ, RECORD_PATH, TASK_PATH, type RawChange, type Scope } from "./scope.ts";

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

/** `:100644 100644 <old> <new> M`: regular non-executable in-place fixup of a record created earlier in the same PR. */
const MODIFIED_REGULAR = /^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/;

/**
 * A `--no-ff` merge brings every commit of the PR into main's history, not only its final tree (a squash did not).
 * So every commit the PR adds must itself touch record paths only, and none may be a merge commit: a file added and
 * later removed in the PR (a stray binary, a secret) would otherwise stay in main's history for good.
 * Trailer-signed fixup commits (1..5 commits per REQ-541) that edit a regular `100644` record file added earlier in
 * the same PR are permitted, while executables, symlinks, deletions, and edits to pre-existing base files stay refused.
 * Returns `Option.some(offence)` on the first offence, or `Option.none()`.
 */
export const historyOffence = Effect.fn("TrainBatch.historyOffence")(function* (tip: string, head: string) {
  const git = yield* TrainGit.Service;
  const commits = yield* addedCommits(tip, head);
  if (commits.length > 50) return Option.some("more than 50 commits");
  for (const line of commits) {
    const [c, ...parents] = line.split(" ");
    if (parents.length > 1) return Option.some(`merge commit ${c!.slice(0, 12)}`);
  }
  // Every commit has at most one parent, so reversing walks the PR's linear chain strictly oldest-to-newest.
  const createdInPr = new Set<string>();
  for (const line of [...commits].reverse()) {
    const [c, ...parents] = line.split(" ");
    const raw = parents.length === 0
      ? yield* git.run(["diff-tree", "--root", "-r", "-z", "--raw", "--no-renames", "--no-commit-id", c!])
      : yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", parents[0]!, c!]);
    const changes = yield* Effect.fromResult(parseRawZ(raw.stdout));
    for (const ch of changes) {
      if (!RECORD_PATH.test(ch.path) && !EVIDENCE_PATH.test(ch.path) && !GRAPH_PATH.test(ch.path) && !TASK_PATH.test(ch.path)) {
        return Option.some(`commit ${c!.slice(0, 12)} touches ${ch.path}`);
      }
      if (ADDED_REGULAR.test(ch.meta)) {
        createdInPr.add(ch.path);
      } else if (!(MODIFIED_REGULAR.test(ch.meta) && createdInPr.has(ch.path))) {
        return Option.some(`commit ${c!.slice(0, 12)} non-regular-addition ${ch.path}`);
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

interface SingleCommitCheck {
  readonly offence: Option.Option<string>;
  readonly changes: ReadonlyArray<RawChange>;
}

/**
 * Determine which commit OIDs in `targets` are ancestors of `base` in one `git rev-list <base>` walk instead of up to
 * `2N` `git merge-base --is-ancestor` subprocesses. On 2026-12-25, per-OID `merge-base` forks on a graph-less mirror
 * drove `buildBatch` to 2,012 s (33.5 min) in one cycle. A pure positive `rev-list <base>` has no negative tips, so it
 * is immune to out-of-order commit dates on `main` (unlike `^base`). Falls back to per-OID `isAncestor` if `rev-list`
 * fails (e.g. stdout exceeds `maxBuffer`) or returns malformed output.
 */
const ancestorsOfBase = Effect.fnUntraced(function* (base: string, targets: ReadonlyArray<string>) {
  const out = new Map<string, boolean>();
  if (targets.length === 0) return out;
  const wanted = new Set(targets);
  const git = yield* TrainGit.Service;
  const revList = yield* git.run(["rev-list", base]).pipe(
    Effect.map(Option.some),
    Effect.catchTag("TrainGit.CommandError", () => Effect.succeed(Option.none<{ readonly stdout: string }>())),
  );
  if (Option.isSome(revList)) {
    const stdout = revList.value.stdout;
    const firstEnd = stdout.indexOf("\n");
    const firstLine = (firstEnd === -1 ? stdout : stdout.slice(0, firstEnd)).replace(/\r$/, "");
    // A valid `rev-list <base>` always emits `base` itself on line 1 (matching `base` literally when `base` is an OID).
    if (OID.test(firstLine) && (!OID.test(base) || firstLine === base)) {
      const found = new Set<string>();
      let pos = 0;
      while (pos < stdout.length && found.size < wanted.size) {
        let end = stdout.indexOf("\n", pos);
        if (end === -1) end = stdout.length;
        const lineEnd = end > pos && stdout.charCodeAt(end - 1) === 13 ? end - 1 : end;
        if (lineEnd - pos === 40) {
          const oid = stdout.slice(pos, lineEnd);
          if (wanted.has(oid)) found.add(oid);
        }
        pos = end + 1;
      }
      for (const oid of wanted) out.set(oid, found.has(oid));
      return out;
    }
  }
  yield* Effect.forEach(
    [...wanted],
    (oid) =>
      TrainGit.isAncestor(oid, base).pipe(
        Effect.tap((ok) => Effect.sync(() => { out.set(oid, ok); })),
      ),
    { concurrency: 16, discard: true },
  );
  return out;
});

function checkSingleCommitChanges(head: string, changes: ReadonlyArray<RawChange>): SingleCommitCheck {
  for (const ch of changes) {
    if (!RECORD_PATH.test(ch.path) && !EVIDENCE_PATH.test(ch.path) && !GRAPH_PATH.test(ch.path) && !TASK_PATH.test(ch.path)) {
      return { offence: Option.some(`commit ${head.slice(0, 12)} touches ${ch.path}`), changes };
    }
    if (!ADDED_REGULAR.test(ch.meta)) {
      return { offence: Option.some(`commit ${head.slice(0, 12)} non-regular-addition ${ch.path}`), changes };
    }
  }
  return { offence: Option.none<string>(), changes };
}

/** Single-commit history check when `parent` is already verified as an ancestor of `base`; retains parsed changes. */
const singleCommitHistoryCheck = Effect.fnUntraced(function* (parent: string, head: string) {
  const git = yield* TrainGit.Service;
  const raw = yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", parent, head]);
  const changes = yield* Effect.fromResult(parseRawZ(raw.stdout));
  return checkSingleCommitChanges(head, changes);
});

/**
 * Parse `git diff-tree --stdin -r -z --raw --no-renames --always` output: each commit starts with its 40-hex OID
 * followed by zero or more `:<meta>\0<path>\0` pairs. Because raw metadata always starts with `:` and OIDs never do,
 * paths starting with `:` or shaped like OIDs are always consumed as the second token of a pair.
 */
function parseBatchDiffTreeZ(stdout: string): Map<string, RawChange[]> | undefined {
  const parts = stdout.split("\0");
  if (parts.at(-1) === "") parts.pop();
  const out = new Map<string, RawChange[]>();
  let current: RawChange[] | undefined;
  let i = 0;
  while (i < parts.length) {
    const token = parts[i]!;
    if (token.startsWith(":")) {
      if (current === undefined || i + 1 >= parts.length) return undefined;
      current.push({ meta: token, path: parts[i + 1]! });
      i += 2;
      continue;
    }
    if (!OID.test(token) || out.has(token)) return undefined;
    current = [];
    out.set(token, current);
    i += 1;
  }
  return out;
}

/**
 * Batch `singleCommitHistoryCheck` across all 1-commit PRs whose parent is in `base` and whose head is not, using one
 * `git diff-tree --stdin` subprocess instead of `N` per-PR forks. Falls back to per-commit `diff-tree` on any git or
 * parse mismatch.
 */
const batchSingleCommitHistoryChecks = Effect.fnUntraced(function* (
  specs: ReadonlyArray<{ readonly head: string; readonly parent: string }>,
) {
  const out = new Map<string, SingleCommitCheck>();
  if (specs.length === 0) return out;
  const unique = new Map<string, string>();
  for (const s of specs) {
    if (!unique.has(s.head)) unique.set(s.head, s.parent);
  }
  const git = yield* TrainGit.Service;
  const input = `${[...unique.entries()].map(([head, parent]) => `${head} ${parent}`).join("\n")}\n`;
  const res = yield* git.run(["diff-tree", "--stdin", "-r", "-z", "--raw", "--no-renames", "--always"], { input }).pipe(
    Effect.map(Option.some),
    Effect.catchTag("TrainGit.CommandError", () => Effect.succeed(Option.none<{ readonly stdout: string }>())),
  );
  if (Option.isSome(res)) {
    const parsed = parseBatchDiffTreeZ(res.value.stdout);
    if (parsed !== undefined && parsed.size === unique.size && [...unique.keys()].every((oid) => parsed.has(oid))) {
      for (const [head, changes] of parsed) out.set(head, checkSingleCommitChanges(head, changes));
      return out;
    }
  }
  yield* Effect.forEach(
    [...unique.entries()],
    ([head, parent]) =>
      singleCommitHistoryCheck(parent, head).pipe(
        Effect.tap((chk) => Effect.sync(() => { out.set(head, chk); })),
      ),
    { concurrency: 16, discard: true },
  );
  return out;
});

function ancestorPrefixes(path: string): string[] {
  const out: string[] = [];
  let idx = path.indexOf("/");
  while (idx >= 0) {
    out.push(path.slice(0, idx));
    idx = path.indexOf("/", idx + 1);
  }
  return out;
}

/**
 * Check which `<base>:<path>` entries (and ancestor prefixes) already exist in `base` via one
 * `git cat-file --batch-check` call:
 * - `existing`: any path that exists as any object type (blob, tree, commit) — collides if a PR adds a file at that path.
 * - `nonTree`: any path that exists as a non-tree (e.g. blob) — collides if a PR adds a descendant under that prefix.
 */
const existingBasePaths = Effect.fnUntraced(function* (base: string, paths: ReadonlyArray<string>) {
  const existing = new Set<string>();
  const nonTree = new Set<string>();
  if (paths.length === 0) return { existing, nonTree };
  const git = yield* TrainGit.Service;
  const all = new Set<string>();
  for (const p of paths) {
    all.add(p);
    for (const anc of ancestorPrefixes(p)) all.add(anc);
  }
  const unique = [...all];
  const input = `${unique.map((p) => `${base}:${p}`).join("\n")}\n`;
  const res = yield* git.run(["cat-file", "--batch-check=%(objecttype)"], { input }).pipe(
    Effect.catchTag("TrainGit.CommandError", () => Effect.succeed({ stdout: "" })),
  );
  const lines = res.stdout.split("\n");
  for (let i = 0; i < unique.length; i++) {
    const line = lines[i]?.trim() ?? "";
    // Any non-missing output (blob, tree, commit, or empty on parse mismatch) conservatively marks the path as existing.
    if (!line.endsWith(" missing")) {
      existing.add(unique[i]!);
      if (line !== "tree") nonTree.add(unique[i]!);
    }
  }
  return { existing, nonTree };
});

interface FastImportSpec {
  readonly candidate: Candidate;
  readonly scope: Scope;
  readonly files: ReadonlyArray<{ readonly blobOid: string; readonly path: string }>;
  readonly message: string;
  readonly author: { readonly name: string; readonly email: string };
}

function extractAddedFiles(changes: ReadonlyArray<RawChange>): ReadonlyArray<{ readonly blobOid: string; readonly path: string }> | undefined {
  const out: { readonly blobOid: string; readonly path: string }[] = [];
  for (const ch of changes) {
    if (!ADDED_REGULAR.test(ch.meta)) return undefined;
    const parts = ch.meta.split(" ");
    const blobOid = parts[3];
    if (!blobOid || !OID.test(blobOid)) return undefined;
    // Reject paths needing fast-import quoting (`"`, `\n`, leading whitespace) so they fall back cleanly to merge-tree.
    if (/["\n\r]/.test(ch.path) || ch.path.startsWith(" ")) return undefined;
    out.push({ blobOid, path: ch.path });
  }
  return out;
}

function isCleanFastImportIdent(a: { readonly name: string; readonly email: string }): boolean {
  return (
    a.name === a.name.replace(GIT_CRUD_ENDS, "") &&
    a.email === a.email.replace(GIT_CRUD_ENDS, "") &&
    !/[<>\n\r]/.test(a.name + a.email)
  );
}

/**
 * Emit a contiguous run of disjoint 1-commit record-addition PRs in one `git fast-import` process.
 * Produces commit trees, parents, authors, and commit messages bit-for-bit identical to `mergeTree` + `commitTree`.
 */
const applyFastImportRun = Effect.fn("TrainBatch.applyFastImportRun")(function* (
  startTip: string,
  specs: ReadonlyArray<FastImportSpec>,
  who: Identity,
) {
  const git = yield* TrainGit.Service;
  const scratchRef = `refs/shrincs-train/batch-${who.when}-${Math.random().toString(36).slice(2, 10)}`;
  const date = `${who.when} +0000`;
  const lines: string[] = [];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i]!;
    const msgBytes = Buffer.byteLength(s.message, "utf8");
    lines.push(`commit ${scratchRef}`);
    lines.push(`author ${s.author.name} <${s.author.email}> ${date}`);
    lines.push(`committer ${who.name} <${who.email}> ${date}`);
    lines.push(`data ${msgBytes}`);
    lines.push(s.message);
    if (i === 0) lines.push(`from ${startTip}`);
    lines.push(`merge ${s.candidate.headOid}`);
    for (const f of s.files) lines.push(`M 100644 ${f.blobOid} ${f.path}`);
    lines.push("");
  }
  lines.push("done\n");
  const input = lines.join("\n");

  const cleanup = git.run(["update-ref", "-d", scratchRef]).pipe(Effect.ignore);
  return yield* Effect.gen(function* () {
    yield* git.run(["fast-import", "--quiet", "--done"], { input });
    const [commitsRes, treeRes] = yield* Effect.all([
      git.run(["rev-list", "--first-parent", "--reverse", `${startTip}..${scratchRef}`]),
      git.run(["rev-parse", `${scratchRef}^{tree}`]),
    ]);
    const commits = commitsRes.stdout.split("\n").filter((x) => OID.test(x));
    const tipTree = treeRes.stdout.trim();
    if (commits.length !== specs.length || !OID.test(tipTree)) {
      return Option.none<{ readonly commits: ReadonlyArray<string>; readonly tipTree: string }>();
    }
    return Option.some({ commits, tipTree });
  }).pipe(
    Effect.catchTag("TrainGit.CommandError", () => Effect.succeed(Option.none())),
    Effect.ensuring(cleanup),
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

  // Resolve `isAncestor(oid, base)` in one `rev-list <base>` walk across both unique single parents and their heads so
  // we exclude any head already reachable from `base` (e.g. whose added file was later deleted on `main`) and let
  // `mergeSingle` drop it as `empty`.
  const singleParentHeads = verifiedOids.filter((oid) => {
    const p = commitMeta.get(oid)?.parents;
    return p !== undefined && p.length === 1;
  });
  const ancestorTargets = [...new Set([
    ...singleParentHeads.map((oid) => commitMeta.get(oid)!.parents[0]!),
    ...singleParentHeads,
  ])];
  const ancestorOfBase = yield* ancestorsOfBase(base, ancestorTargets);

  // Pre-check history in one `diff-tree --stdin` call for 1-commit PRs whose parent is in `base` and head is not.
  const singleCommitHeads = singleParentHeads.filter((oid) => {
    const parent = commitMeta.get(oid)!.parents[0]!;
    return ancestorOfBase.get(parent) === true && ancestorOfBase.get(oid) === false;
  });
  const singleChecks = yield* batchSingleCommitHistoryChecks(
    singleCommitHeads.map((head) => ({ head, parent: commitMeta.get(head)!.parents[0]! })),
  );

  // Batch-check which paths added by clean 1-commit record PRs already exist in `base` (one `git cat-file` call).
  const candidateFastPaths: string[] = [];
  for (const oid of singleCommitHeads) {
    const chk = singleChecks.get(oid);
    if (!chk || Option.isSome(chk.offence)) continue;
    const files = extractAddedFiles(chk.changes);
    if (files && classify(chk.changes).records) {
      for (const f of files) candidateFastPaths.push(f.path);
    }
  }
  const basePaths = yield* existingBasePaths(base, candidateFastPaths);
  const canFastImportWho = isCleanFastImportIdent(who);

  const seenPaths = new Set<string>();
  const seenDirs = new Set<string>();
  const recordSeenPath = (p: string) => {
    seenPaths.add(p);
    for (const anc of ancestorPrefixes(p)) seenDirs.add(anc);
  };
  const collidesWithBaseOrSeen = (p: string): boolean => {
    if (basePaths.existing.has(p) || seenPaths.has(p) || seenDirs.has(p)) return true;
    for (const anc of ancestorPrefixes(p)) {
      if (basePaths.nonTree.has(anc) || seenPaths.has(anc)) return true;
    }
    return false;
  };

  const mergeSingle = Effect.fnUntraced(function* (c: Candidate) {
    const treeOpt = yield* TrainGit.mergeTree(tip, c.headOid);
    if (Option.isNone(treeOpt)) {
      dropped.push({ number: c.number, reason: "conflict" });
      return;
    }
    const tree = treeOpt.value;
    if (tree === tipTree) {
      dropped.push({ number: c.number, reason: "empty" });
      return;
    }
    const diffOut = (yield* git.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", tipTree, tree])).stdout;
    const changes = yield* Effect.fromResult(parseRawZ(diffOut));
    const scope = classify(changes);
    if (!scope.records) {
      dropped.push({ number: c.number, reason: "not-record-only", ...(scope.reason ? { detail: scope.reason } : {}) });
      return;
    }
    // When `head` has one parent in `base` (hence in `tip`) and `tree !== tipTree` (so `head` is not already in `tip`),
    // `addedCommits(tip, head)` is strictly `[head]` and its precomputed `diff-tree` is exact.
    const preCheck = singleChecks.get(c.headOid);
    const offence = preCheck !== undefined ? preCheck.offence : yield* historyOffence(tip, c.headOid);
    if (Option.isSome(offence)) {
      dropped.push({ number: c.number, reason: "history", detail: offence.value });
      return;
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
    const paths = changes.map((ch) => ch.path);
    for (const p of paths) recordSeenPath(p);
    entries.push({ number: c.number, headOid: c.headOid, commit, scope, paths });
    tip = commit;
    tipTree = tree;
  });

  let pendingFast: FastImportSpec[] = [];
  const flushFast = Effect.fnUntraced(function* () {
    if (pendingFast.length === 0) return;
    const run = pendingFast;
    pendingFast = [];
    const imported = yield* applyFastImportRun(tip, run, who);
    if (Option.isSome(imported)) {
      for (let i = 0; i < run.length; i++) {
        const s = run[i]!;
        const commit = imported.value.commits[i]!;
        entries.push({
          number: s.candidate.number,
          headOid: s.candidate.headOid,
          commit,
          scope: s.scope,
          paths: s.files.map((f) => f.path),
        });
      }
      tip = imported.value.commits[imported.value.commits.length - 1]!;
      tipTree = imported.value.tipTree;
      return;
    }
    // Conservative fallback: if fast-import failed for any reason, replay through mergeTree + commitTree.
    for (const s of run) yield* mergeSingle(s.candidate);
  });

  for (const c of candidates) {
    const status = precheck.get(c.number);
    if (status && status !== "ok") {
      dropped.push(status);
      continue;
    }
    const chk = singleChecks.get(c.headOid);
    const meta = commitMeta.get(c.headOid);
    if (canFastImportWho && chk && Option.isNone(chk.offence) && meta) {
      const files = extractAddedFiles(chk.changes);
      const scope = files ? classify(chk.changes) : undefined;
      const author = meta.author ?? { name: who.name, email: who.email };
      if (
        files &&
        files.length > 0 &&
        scope?.records &&
        isCleanFastImportIdent(author) &&
        files.every((f) => !collidesWithBaseOrSeen(f.path))
      ) {
        for (const f of files) recordSeenPath(f.path);
        pendingFast.push({
          candidate: c,
          scope,
          files,
          message: mergeMessage(c, meta.trailers),
          author,
        });
        continue;
      }
    }
    yield* flushFast();
    yield* mergeSingle(c);
  }
  yield* flushFast();

  const batchScope: Scope = entries.length > 0
    ? classify(yield* Effect.fromResult(parseRawZ(yield* TrainGit.diffRaw(base, tip))))
    : { records: false, graph: false, reason: "empty diff" };

  return { base, tip, entries, dropped, scope: batchScope } satisfies Batch;
});

export * as TrainBatch from "./batch.ts";
