// Issues 50332 and 50663: GitHub sometimes omits refs/pull/<n>/head while still serving refs/pull/<n>/merge.
// The train may recover the head only when that merge ref's second parent is the exact approved SHA.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterAll, describe, expect, it } from "vitest";
import { buildBatch, type Batch } from "../src/batch.ts";
import type { GqlPull } from "../src/candidates.ts";
import { TrainGit } from "../src/git.ts";
import { TrainGitHub } from "../src/github.ts";
import {
  CheckRunner,
  StateSink,
  Train,
  TrainConfigService,
  VerdictProvider,
  type TrainConfig,
} from "../src/train.ts";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@e",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@e",
  GIT_CONFIG_NOSYSTEM: "1",
};
const TRAILERS = "Agent: test/none\nTask: none\nSigned-off-by: t <t@e>";
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...ENV, HOME: dir } }).trim();
const write = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};

describe("buildBatch when refs/pull/<n>/head is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "train-missing-head-batch-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  git(dir, "init", "-q", "-b", "main");
  write(dir, "README.md", "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  const old = git(dir, "rev-parse", "HEAD");

  const prCommit = (n: number): string => {
    git(dir, "checkout", "-q", "--detach", old);
    write(dir, `reviews/REV-${String(n).padStart(6, "0")}.md`, `review ${n}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", `PR ${n}\n\n${TRAILERS}`);
    return git(dir, "rev-parse", "HEAD");
  };
  const treeOf = (commit: string) => git(dir, "rev-parse", `${commit}^{tree}`);
  const mergeCommit = (treeFrom: string, parents: readonly string[]) =>
    git(dir, "commit-tree", treeOf(treeFrom), ...parents.flatMap((p) => ["-p", p]), "-m", "test merge");

  const h1 = prCommit(1);
  const h10 = prCommit(10);
  const h11 = prCommit(11);
  const h12 = prCommit(12);
  const h13 = prCommit(13);
  const h13Moved = prCommit(14);
  const h14 = prCommit(15);
  const h15 = prCommit(16);
  git(dir, "update-ref", "refs/pull/1/head", h1);
  // PR 10: the valid case, a two-parent merge whose second parent is the approved head.
  git(dir, "update-ref", "refs/pull/10/merge", mergeCommit(h10, [old, h10]));
  // PR 11: the merge's second parent is some other commit, not PR 11's approved head.
  git(dir, "update-ref", "refs/pull/11/merge", mergeCommit(h12, [old, h12]));
  // PR 12: the exact approved second parent but an extra parent: not a two-parent merge.
  git(dir, "update-ref", "refs/pull/12/merge", mergeCommit(h12, [old, h12, h10]));
  // PR 13: the head ref exists and moved; the merge ref still names the old gated head. It must stay head-moved.
  git(dir, "update-ref", "refs/pull/13/head", h13Moved);
  git(dir, "update-ref", "refs/pull/13/merge", mergeCommit(h13, [old, h13]));
  // PR 14: the merge ref points directly at a non-merge commit.
  git(dir, "update-ref", "refs/pull/14/merge", h14);
  // PR 15: neither ref exists.
  git(dir, "checkout", "-q", "main");
  write(dir, "site/x.ts", "1\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "platform change");
  const base = git(dir, "rev-parse", "main");
  const who = { name: "shrincs-review-train[bot]", email: "1+shrincs-review-train[bot]@users.noreply.github.com", when: 1_800_000_000 };
  const candidate = (number: number, headOid: string) => ({ number, headOid, title: `PR ${number}` });

  it("uses only the exact approved second parent of a real two-parent merge ref and keeps all other drops", async () => {
    const batch = await Effect.runPromise(
      buildBatch(base, [candidate(1, h1), candidate(10, h10), candidate(11, h11), candidate(12, h12), candidate(13, h13), candidate(14, h14), candidate(15, h15)], who).pipe(
        Effect.provide(TrainGit.layer(dir)),
      ),
    );
    expect(batch.entries.map((e) => e.number)).toEqual([1, 10]);
    expect(batch.dropped).toEqual([
      { number: 11, reason: "head-missing" },
      { number: 12, reason: "head-missing" },
      { number: 13, reason: "head-moved", detail: h13Moved },
      { number: 14, reason: "head-missing" },
      { number: 15, reason: "head-missing" },
    ]);
    const pr10 = batch.entries[1]!;
    expect(pr10.headOid).toBe(h10);
    expect(git(dir, "rev-parse", `${pr10.commit}^1`)).toBe(batch.entries[0]!.commit);
    expect(git(dir, "rev-parse", `${pr10.commit}^2`)).toBe(h10);
    expect(git(dir, "log", "-1", "--format=%B", pr10.commit)).toBe(`PR 10 (#10)\n\n${TRAILERS}`);
    const files = git(dir, "ls-tree", "-r", "--name-only", batch.tip).split("\n");
    expect(files).toContain("reviews/REV-000010.md");
    expect(files).not.toContain("reviews/REV-000011.md");
    expect(files).not.toContain("reviews/REV-000012.md");
    expect(files).not.toContain("reviews/REV-000013.md");
    expect(files).not.toContain("reviews/REV-000015.md");
  });
});

describe("Train.cycle when refs/pull/<n>/head is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "train-missing-head-cycle-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("fetches the merge ref, merges its verified head, drops unverifiable ones, and still runs the checks", async () => {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const src = join(root, "src");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "init", "-q", "-b", "main", src);
    write(src, "README.md", "x\n");
    git(src, "add", "-A");
    git(src, "commit", "-qm", "init");
    const base = git(src, "rev-parse", "HEAD");
    const heads = new Map<number, string>();
    const prCommit = (n: number, path = `reviews/REV-${String(n).padStart(6, "0")}.md`): string => {
      git(src, "checkout", "-q", "--detach", base);
      write(src, path, `review ${n}\n`);
      git(src, "add", "-A");
      git(src, "commit", "-qm", `PR ${n}\n\n${TRAILERS}`);
      const head = git(src, "rev-parse", "HEAD");
      heads.set(n, head);
      return head;
    };
    const mergeCommit = (treeFrom: string, parents: readonly string[]) =>
      git(src, "commit-tree", git(src, "rev-parse", `${treeFrom}^{tree}`), ...parents.flatMap((p) => ["-p", p]), "-m", "test merge");
    const push = (oid: string, ref: string) => git(src, "push", "-q", remote, `${oid}:${ref}`);

    const h1 = prCommit(1);
    push(h1, "refs/pull/1/head");
    const h2 = prCommit(2);
    push(mergeCommit(h2, [base, h2]), "refs/pull/2/merge");
    prCommit(3); // no refs at all
    prCommit(4);
    const decoy = prCommit(40, "reviews/REV-000040.md"); // not PR 4's approved head
    push(mergeCommit(decoy, [base, decoy]), "refs/pull/4/merge");
    const h5 = prCommit(5);
    push(mergeCommit(h5, [base, h5, decoy]), "refs/pull/5/merge");
    push(base, "refs/heads/main");

    const pull = (p: number): GqlPull => {
      const head = heads.get(p)!;
      return {
        number: p, id: `PR_${p}`, isDraft: false, headRefName: `t/TASK-${p}/1`, headRefOid: head,
        baseRefName: "main", isCrossRepository: true, mergeable: "MERGEABLE", changedFiles: 1,
        isInMergeQueue: false, title: `PR ${p}`, updatedAt: "2026-12-14T10:00:00Z",
        labels: { nodes: [] }, files: null,
        commits: { nodes: [{ commit: { oid: head, checkSuites: { nodes: [
          { app: { slug: "shrincs-review-bot" }, checkRuns: { nodes: [{ databaseId: p * 10, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: `pr:${p}`, completedAt: `2026-12-14T10:00:${String(p).padStart(2, "0")}Z` }] } },
          { app: { slug: "github-actions" }, checkRuns: { nodes: [{ databaseId: p * 10 + 1, name: "record-pr", status: "COMPLETED", conclusion: "SUCCESS", externalId: null, completedAt: null }] } },
        ] } } }] },
      };
    };
    const pulls = () => [pull(1), pull(2), pull(3), pull(4), pull(5)];
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: <T>(query: string) =>
          Effect.sync(() => {
            if (query.includes("mergeQueue")) return { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } } as T;
            if (query.includes("pullRequests(states: OPEN")) {
              return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: pulls() } } } as T;
            }
            const repo: Record<string, GqlPull> = {};
            for (const p of pulls()) if (query.includes(`p${p.number}: pullRequest`)) repo[`p${p.number}`] = { ...p, state: "OPEN" };
            return { repository: repo } as T;
          }),
        rest: <T>() => Effect.succeed({} as T),
        gitEnv: () => Effect.succeed({}),
        stats: () => Effect.succeed({ spent: 0, lastRate: undefined, rateLimitWaits: 0, restCalls: 0 }),
      }),
    );
    const checked: number[][] = [];
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.sync(() => {
            checked.push(batch.entries.map((e) => e.number));
            return { ok: true as const, steps: [{ name: "validate" as const, ok: true, code: 0, ms: 1, tail: "" }] };
          }),
      }),
    );
    const sinkLayer = Layer.succeed(
      StateSink,
      StateSink.of({ report: () => Effect.void, prState: () => Effect.void }),
    );
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.succeed(new Map(prs.map((p) => [p.number, { conclusion: "success" as const, reasons: ["ok"] }]))),
      }),
    );
    const config: TrainConfig = {
      mode: "live",
      owner: "o",
      name: "r",
      base: "main",
      mirrorDir: join(work, "mirror.git"),
      workDir: work,
      maxBatch: 100,
      remoteUrl: remote,
      identity: { name: "train[bot]", email: "train@e" },
    };
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        TrainGit.layer(config.mirrorDir),
        ghLayer,
        checksLayer,
        sinkLayer,
        verdictLayer,
      )),
    );
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );

    expect(report.pushed).toMatchObject({ prs: [1, 2], dryRun: false });
    expect(report.batch?.dropped).toEqual([
      { number: 3, reason: "head-missing" },
      { number: 4, reason: "head-missing" },
      { number: 5, reason: "head-missing" },
    ]);
    expect(checked).toEqual([[1, 2]]);
    const tip = git(remote, "rev-parse", "main");
    expect(tip).toBe(report.pushed!.tip);
    expect(git(remote, "log", "--first-parent", "--format=%s", `${base}..main`).split("\n")).toEqual(["PR 2 (#2)", "PR 1 (#1)"]);
    expect(git(remote, "rev-parse", `${tip}^2`)).toBe(h2);
    const files = git(remote, "ls-tree", "-r", "--name-only", "main").split("\n");
    expect(files).toContain("reviews/REV-000002.md");
    for (const rejected of ["reviews/REV-000003.md", "reviews/REV-000004.md", "reviews/REV-000005.md", "reviews/REV-000040.md"]) {
      expect(files).not.toContain(rejected);
    }
  });

  it("does not reuse stale mirror refs across cycles when remote refs move or disappear", async () => {
    const remote = join(root, "remote-two.git");
    const work = join(root, "work-two");
    const src = join(root, "src-two");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "init", "-q", "-b", "main", src);
    write(src, "README.md", "x\n");
    git(src, "add", "-A");
    git(src, "commit", "-qm", "init");
    const base = git(src, "rev-parse", "HEAD");
    const prCommit = (n: number, text: string): string => {
      git(src, "checkout", "-q", "--detach", base);
      write(src, `reviews/REV-${String(n).padStart(6, "0")}.md`, text);
      git(src, "add", "-A");
      git(src, "commit", "-qm", `PR ${n} ${text}\n\n${TRAILERS}`);
      return git(src, "rev-parse", "HEAD");
    };
    const mergeCommit = (treeFrom: string, parents: readonly string[]) =>
      git(src, "commit-tree", git(src, "rev-parse", `${treeFrom}^{tree}`), ...parents.flatMap((p) => ["-p", p]), "-m", "test merge");
    const push = (oid: string, ref: string) => git(src, "push", "-q", remote, `${oid}:${ref}`);

    // Cycle 1: PR 1 fetches its head A; PR 2 has no head ref and fetches its merge ref.
    const h1a = prCommit(1, "old\n");
    push(h1a, "refs/pull/1/head");
    const h1b = prCommit(1, "new\n");
    const merge1b = mergeCommit(h1b, [base, h1b]);
    const h2 = prCommit(2, "two\n");
    push(mergeCommit(h2, [base, h2]), "refs/pull/2/merge");
    push(base, "refs/heads/main");

    let gate = new Map<number, string>([[1, "2026-12-14T10:00:01Z"], [2, "2026-12-14T10:00:02Z"]]);
    let approved = new Map<number, string>([[1, h1a], [2, h2]]);
    const pull = (p: number): GqlPull => {
      const head = approved.get(p)!;
      return {
        number: p, id: `PR_${p}`, isDraft: false, headRefName: `t/TASK-${p}/1`, headRefOid: head,
        baseRefName: "main", isCrossRepository: true, mergeable: "MERGEABLE", changedFiles: 1,
        isInMergeQueue: false, title: `PR ${p}`, updatedAt: "2026-12-14T10:00:00Z",
        labels: { nodes: [] }, files: null,
        commits: { nodes: [{ commit: { oid: head, checkSuites: { nodes: [
          { app: { slug: "shrincs-review-bot" }, checkRuns: { nodes: [{ databaseId: p * 10, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: `pr:${p}`, completedAt: gate.get(p)! }] } },
          { app: { slug: "github-actions" }, checkRuns: { nodes: [{ databaseId: p * 10 + 1, name: "record-pr", status: "COMPLETED", conclusion: "SUCCESS", externalId: null, completedAt: null }] } },
        ] } } }] },
      };
    };
    const pulls = () => [pull(1), pull(2)];
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: <T>(query: string) =>
          Effect.sync(() => {
            if (query.includes("mergeQueue")) return { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } } as T;
            if (query.includes("pullRequests(states: OPEN")) {
              return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: pulls() } } } as T;
            }
            const repo: Record<string, GqlPull> = {};
            for (const p of pulls()) if (query.includes(`p${p.number}: pullRequest`)) repo[`p${p.number}`] = { ...p, state: "OPEN" };
            return { repository: repo } as T;
          }),
        rest: <T>() => Effect.succeed({} as T),
        gitEnv: () => Effect.succeed({}),
        stats: () => Effect.succeed({ spent: 0, lastRate: undefined, rateLimitWaits: 0, restCalls: 0 }),
      }),
    );
    const checked: { number: number; headOid: string }[][] = [];
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.sync(() => {
            checked.push(batch.entries.map((e) => ({ number: e.number, headOid: e.headOid })));
            return { ok: true as const, steps: [{ name: "validate" as const, ok: true, code: 0, ms: 1, tail: "" }] };
          }),
      }),
    );
    const sinkLayer = Layer.succeed(StateSink, StateSink.of({ report: () => Effect.void, prState: () => Effect.void }));
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.succeed(new Map(prs.map((p) => [p.number, { conclusion: "success" as const, reasons: ["ok"] }]))),
      }),
    );
    const config: TrainConfig = {
      mode: "dry-run",
      owner: "o",
      name: "r",
      base: "main",
      mirrorDir: join(work, "mirror.git"),
      workDir: work,
      maxBatch: 100,
      remoteUrl: remote,
      identity: { name: "train[bot]", email: "train@e" },
    };
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        TrainGit.layer(config.mirrorDir),
        ghLayer,
        checksLayer,
        sinkLayer,
        verdictLayer,
      )),
    );
    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        // Cycle 2 on the same mirror: PR 1's head ref is gone and its merge now verifies against a new gated head B,
        // while PR 2 has lost both refs remotely though its merge from cycle 1 is still in the mirror.
        git(remote, "update-ref", "-d", "refs/pull/1/head");
        push(merge1b, "refs/pull/1/merge");
        git(remote, "update-ref", "-d", "refs/pull/2/merge");
        approved = new Map([[1, h1b], [2, h2]]);
        gate = new Map([[1, "2026-12-14T10:01:01Z"], [2, "2026-12-14T10:01:02Z"]]);
        const second = yield* t.cycle();
        return { first, second };
      }).pipe(Effect.provide(layer)),
    );

    expect(first.batch?.prs).toEqual([1, 2]);
    expect(checked[0]).toEqual([{ number: 1, headOid: h1a }, { number: 2, headOid: h2 }]);
    expect(second.batch?.prs).toEqual([1]);
    expect(second.batch?.dropped).toEqual([{ number: 2, reason: "head-missing" }]);
    expect(second.pushed).toMatchObject({ prs: [1], dryRun: true });
    expect(checked[1]).toEqual([{ number: 1, headOid: h1b }]);
  });
});
