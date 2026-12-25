import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterAll, describe, expect, it } from "vitest";
import { buildBatch, historyOffence, mergeMessage } from "../src/batch.ts";
import { TrainGit } from "../src/git.ts";

const dir = mkdtempSync(join(tmpdir(), "train-batch-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sh = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e", GIT_CONFIG_NOSYSTEM: "1", HOME: dir } }).trim();
const write = (path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const TRAILERS = "Agent: test/none\nTask: none\nSigned-off-by: t <t@e>";

sh("init", "-q", "-b", "main");
write("README.md", "x\n");
sh("add", "-A");
sh("commit", "-qm", "init");
const old = sh("rev-parse", "HEAD");

/** A PR branch off `from` adding `files`, published as refs/pull/<n>/head like GitHub does. */
function pr(n: number, from: string, files: Record<string, string>): string {
  sh("checkout", "-q", "--detach", from);
  for (const [p, t] of Object.entries(files)) write(p, t);
  sh("add", "-A");
  sh("commit", "-qm", `PR ${n}\n\n${TRAILERS}`);
  const head = sh("rev-parse", "HEAD");
  sh("update-ref", `refs/pull/${n}/head`, head);
  return head;
}

// main moves on after the PRs branch (as it does all the time).
sh("checkout", "-q", "main");
write("site/x.ts", "1\n");
sh("add", "-A");
sh("commit", "-qm", "platform change");
const base = sh("rev-parse", "main");

const h1 = pr(1, old, { "reviews/REV-000001.md": "one\n" });
const h2 = pr(2, old, { "reviews/REV-000002.md": "two\n", "findings/FND-000002/evidence/a.log": "e\n" });
const h3 = pr(3, old, { "reviews/REV-000001.md": "different\n" }); // same path as PR 1, other content
const h4 = pr(4, old, { "README.md": "edited\n" }); // not a record
const h5 = pr(5, old, { "reviews/REV-000001.md": "one\n" }); // byte-identical duplicate of PR 1
const h6 = pr(6, old, { "graph/code/COD-x.md": "g\n" });
const who = { name: "shrincs-review-train[bot]", email: "1+shrincs-review-train[bot]@users.noreply.github.com", when: 1_800_000_000 };
const c = (number: number, headOid: string) => ({ number, headOid, title: `PR ${number}` });
const gitLayer = TrainGit.layer(dir);

describe("buildBatch (ADR 5098)", async () => {
  const batch = await Effect.runPromise(
    buildBatch(base, [c(1, h1), c(2, h2), c(3, h3), c(4, h4), c(5, h5), c(6, h6), c(7, h1), c(8, "f".repeat(40))], who).pipe(
      Effect.provide(gitLayer),
    ),
  );

  it("merges the record PRs and drops the others, each alone", () => {
    expect(batch.entries.map((e) => e.number)).toEqual([1, 2, 6]);
    expect(batch.dropped).toEqual([
      { number: 3, reason: "conflict" },
      { number: 4, reason: "not-record-only", detail: "not a regular-file addition: README.md" },
      { number: 5, reason: "empty" },
      { number: 7, reason: "head-missing" },
      { number: 8, reason: "head-missing" },
    ]);
    expect(batch.scope).toEqual({ records: true, graph: true });
  });

  it("each entry is a merge commit: first parent the previous tip, second the gated head", () => {
    let prev = base;
    for (const e of batch.entries) {
      expect(sh("rev-parse", `${e.commit}^1`)).toBe(prev);
      expect(sh("rev-parse", `${e.commit}^2`)).toBe(e.headOid);
      prev = e.commit;
    }
    expect(batch.tip).toBe(prev);
    expect(sh("merge-base", "--is-ancestor", base, batch.tip)).toBe("");
    expect(sh("log", "--first-parent", "--format=%s", `${base}..${batch.tip}`).split("\n")).toEqual(["PR 6 (#6)", "PR 2 (#2)", "PR 1 (#1)"]);
    expect(sh("log", "-1", "--format=%B", batch.entries[0]!.commit)).toBe(`PR 1 (#1)\n\n${TRAILERS}`);
    // The contributor is the author, the train the committer, both at the cycle's fixed time.
    expect(sh("log", "-1", "--format=%an <%ae> %at | %cn <%ce> %ct", batch.tip)).toBe(`t <t@e> ${who.when} | ${who.name} <${who.email}> ${who.when}`);
  });

  it("is deterministic: the same inputs give the same commits", async () => {
    const again = await Effect.runPromise(
      buildBatch(base, [c(1, h1), c(2, h2), c(3, h3), c(4, h4), c(5, h5), c(6, h6)], who).pipe(
        Effect.provide(gitLayer),
      ),
    );
    expect(again.tip).toBe(batch.tip);
  });

  it("drops a PR whose fetched head moved past the gated head", async () => {
    const moved = await Effect.runPromise(
      buildBatch(base, [c(1, h2)], who).pipe(Effect.provide(gitLayer)),
    );
    expect(moved.dropped).toEqual([{ number: 1, reason: "head-moved", detail: h1 }]);
    expect(moved.tip).toBe(base);
  });

  it("keeps the title on one line", () => {
    expect(mergeMessage({ number: 9, title: "a\nb" }, "")).toBe("a b (#9)\n");
  });

  it("merges a single-commit PR adding tasks/TASK-123456.md via both fast-import and mergeSingle", async () => {
    const hTask = pr(90, old, { "tasks/TASK-123456.md": "---\nid: TASK-123456\n---\n" });

    // Default fast-import path (singleCommitHistoryCheck -> applyFastImportRun).
    const fastBatch = await Effect.runPromise(
      buildBatch(base, [c(90, hTask)], who).pipe(Effect.provide(gitLayer)),
    );
    expect(fastBatch.dropped).toEqual([]);
    expect(fastBatch.entries.map((e) => e.number)).toEqual([90]);
    expect(fastBatch.entries[0]?.paths).toEqual(["tasks/TASK-123456.md"]);
    expect(fastBatch.scope).toEqual({ records: true, graph: false });
    expect(sh("show", `${fastBatch.tip}:tasks/TASK-123456.md`)).toContain("TASK-123456");

    // mergeSingle fallback path (trailing dot disables fast-import while keeping singleChecks active).
    const fallbackWho = { ...who, name: `${who.name}.` };
    const fallbackBatch = await Effect.runPromise(
      buildBatch(base, [c(90, hTask)], fallbackWho).pipe(Effect.provide(gitLayer)),
    );
    expect(fallbackBatch.dropped).toEqual([]);
    expect(fallbackBatch.entries.map((e) => e.number)).toEqual([90]);
    expect(fallbackBatch.entries[0]?.paths).toEqual(["tasks/TASK-123456.md"]);
    expect(fallbackBatch.scope).toEqual({ records: true, graph: false });
    expect(sh("show", `${fallbackBatch.tip}:tasks/TASK-123456.md`)).toContain("TASK-123456");
  });
});

describe("buildBatch D/F collision guard (fast-import -> mergeSingle fallback)", () => {
  const dfDir = mkdtempSync(join(tmpdir(), "train-df-"));
  afterAll(() => rmSync(dfDir, { recursive: true, force: true }));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@e",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@e",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: dfDir,
  };
  const g = (...args: string[]) => execFileSync("git", ["-C", dfDir, ...args], { encoding: "utf8", env: gitEnv }).trim();
  const put = (path: string, text: string) => {
    mkdirSync(join(dfDir, path, ".."), { recursive: true });
    writeFileSync(join(dfDir, path), text);
  };
  const makePr = (n: number, from: string, files: Record<string, string>) => {
    g("checkout", "-q", "--detach", from);
    for (const [p, t] of Object.entries(files)) put(p, t);
    g("add", "-A");
    g("commit", "-qm", `PR ${n}\n\n${TRAILERS}`);
    const head = g("rev-parse", "HEAD");
    g("update-ref", `refs/pull/${n}/head`, head);
    return head;
  };

  g("init", "-q", "-b", "main");
  put("README.md", "root\n");
  g("add", "-A");
  g("commit", "-qm", "init");
  const fork = g("rev-parse", "HEAD");

  // Advance main with both a file (`base-file`) and a nested dir (`base-dir/existing.txt`) under evidence/.
  put("findings/FND-000010/evidence/base-file", "from base\n");
  put("findings/FND-000010/evidence/base-dir/existing.txt", "nested\n");
  g("add", "-A");
  g("commit", "-qm", "base evidence");
  const baseSha = g("rev-parse", "main");

  // Intra-batch D/F (file then descendant): PR 101 adds `.../foo`, PR 102 adds `.../foo/bar`.
  const p101 = makePr(101, fork, { "findings/FND-000011/evidence/foo": "file\n" });
  const p102 = makePr(102, fork, { "findings/FND-000011/evidence/foo/bar": "child\n" });
  // Intra-batch D/F (descendant then file): PR 103 adds `.../baz/child`, PR 104 adds `.../baz`.
  const p103 = makePr(103, fork, { "findings/FND-000012/evidence/baz/child": "child\n" });
  const p104 = makePr(104, fork, { "findings/FND-000012/evidence/baz": "file\n" });
  // Against-base D/F: PR 105 adds descendant under base file, PR 106 adds file over base directory.
  const p105 = makePr(105, fork, { "findings/FND-000010/evidence/base-file/sub.txt": "clash\n" });
  const p106 = makePr(106, fork, { "findings/FND-000010/evidence/base-dir": "clash\n" });
  // Unrelated healthy PR after collisions must still merge cleanly.
  const p107 = makePr(107, fork, { "reviews/REV-000107.md": "ok\n" });

  it("drops only colliding PRs via merge-tree without clobbering earlier PRs or aborting the batch", async () => {
    const batch = await Effect.runPromise(
      buildBatch(
        baseSha,
        [c(101, p101), c(102, p102), c(103, p103), c(104, p104), c(105, p105), c(106, p106), c(107, p107)],
        who,
      ).pipe(Effect.provide(TrainGit.layer(dfDir))),
    );
    expect(batch.entries.map((e) => e.number)).toEqual([101, 103, 107]);
    expect(batch.dropped).toEqual([
      { number: 102, reason: "conflict" },
      { number: 104, reason: "conflict" },
      { number: 105, reason: "conflict" },
      { number: 106, reason: "conflict" },
    ]);
    // Earlier PR files and base files remain intact in the final batch tree.
    expect(g("show", `${batch.tip}:findings/FND-000011/evidence/foo`)).toBe("file");
    expect(g("show", `${batch.tip}:findings/FND-000012/evidence/baz/child`)).toBe("child");
    expect(g("show", `${batch.tip}:findings/FND-000010/evidence/base-file`)).toBe("from base");
    expect(g("show", `${batch.tip}:findings/FND-000010/evidence/base-dir/existing.txt`)).toBe("nested");
    expect(g("show", `${batch.tip}:reviews/REV-000107.md`)).toBe("ok");
  });
});

describe("historyOffence when commit dates on main are out of order (2026-12-15: 351 PRs parked)", () => {
  const skew = mkdtempSync(join(tmpdir(), "train-skew-"));
  afterAll(() => rmSync(skew, { recursive: true, force: true }));
  const at = (when: number, ...args: string[]) => execFileSync("git", ["-C", skew, ...args], { encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e",
    GIT_AUTHOR_DATE: `${when} +0000`, GIT_COMMITTER_DATE: `${when} +0000`, GIT_CONFIG_NOSYSTEM: "1", HOME: skew } }).trim();
  const commit = (when: number, path: string, text: string) => {
    mkdirSync(join(skew, path, ".."), { recursive: true });
    writeFileSync(join(skew, path), text);
    at(when, "add", "-A");
    at(when, "commit", "-qm", path);
    return at(when, "rev-parse", "HEAD");
  };
  const NEW = 1_800_000_000;
  const OLD = 1_700_000_000;
  at(OLD, "init", "-q", "-b", "main");
  commit(NEW, "README.md", "x\n");
  const fork = commit(NEW + 1, "site/platform.ts", "1\n"); // a platform commit, on main before the PRs branch
  for (let i = 0; i < 30; i++) commit(OLD + i, `reviews/REV-1${String(i).padStart(5, "0")}.md`, `${i}\n`);
  const tip = at(NEW, "rev-parse", "main");
  at(NEW, "checkout", "-q", "--detach", fork);
  const good = commit(NEW + 2, "reviews/REV-000001.md", "one\n");
  const twoGood = commit(NEW + 3, "reviews/REV-000002.md", "two\n");
  at(NEW, "checkout", "-q", "--detach", fork);
  commit(NEW + 2, "site/hidden.ts", "secret\n");
  at(NEW, "rm", "-q", "site/hidden.ts");
  const bad = commit(NEW + 3, "reviews/REV-000003.md", "three\n");
  const offence = (head: string) => Effect.runPromise(historyOffence(tip, head).pipe(Effect.provide(TrainGit.layer(skew))));

  it("git itself lists commits main already has (the premise)", () => {
    expect(at(NEW, "rev-list", `${tip}..${good}`).split("\n").length).toBeGreaterThan(1);
    expect(at(NEW, "merge-base", "--is-ancestor", fork, tip)).toBe("");
  });

  it("accepts record-only PRs of one or two commits", async () => {
    expect(Option.isNone(await offence(good))).toBe(true);
    expect(Option.isNone(await offence(twoGood))).toBe(true);
  });

  it("still refuses a platform file added and removed inside the PR", async () => {
    expect(Option.getOrThrow(await offence(bad))).toContain("touches site/hidden.ts");
  });

  it("enforces ADDED_REGULAR in historyOffence (rejects executable/symlink/modified record commits even when final tree is clean)", async () => {
    // Commit 1 adds executable evidence file (100755), commit 2 chmods it back to 100644.
    at(NEW, "checkout", "-q", "--detach", fork);
    mkdirSync(join(skew, "findings/FND-000009/evidence"), { recursive: true });
    writeFileSync(join(skew, "findings/FND-000009/evidence/run.sh"), "#!/bin/sh\n");
    chmodSync(join(skew, "findings/FND-000009/evidence/run.sh"), 0o755);
    at(NEW + 2, "add", "-A");
    at(NEW + 2, "commit", "-qm", "add exec");
    chmodSync(join(skew, "findings/FND-000009/evidence/run.sh"), 0o644);
    at(NEW + 3, "add", "-A");
    at(NEW + 3, "commit", "-qm", "fix mode");
    const execHead = at(NEW, "rev-parse", "HEAD");
    expect(Option.getOrThrow(await offence(execHead))).toContain("non-regular-addition findings/FND-000009/evidence/run.sh");

    // Commit 1 adds symlink (120000) in evidence dir, commit 2 replaces with regular file.
    at(NEW, "checkout", "-q", "--detach", fork);
    mkdirSync(join(skew, "findings/FND-000010/evidence"), { recursive: true });
    symlinkSync("/etc/passwd", join(skew, "findings/FND-000010/evidence/link.txt"));
    at(NEW + 2, "add", "-A");
    at(NEW + 2, "commit", "-qm", "add symlink");
    rmSync(join(skew, "findings/FND-000010/evidence/link.txt"));
    writeFileSync(join(skew, "findings/FND-000010/evidence/link.txt"), "plain\n");
    at(NEW + 3, "add", "-A");
    at(NEW + 3, "commit", "-qm", "replace symlink");
    const symHead = at(NEW, "rev-parse", "HEAD");
    expect(Option.getOrThrow(await offence(symHead))).toContain("non-regular-addition findings/FND-000010/evidence/link.txt");
  });

  it("allows regular 100644 fixup modifications to a record created earlier in the same PR while still rejecting base edits, deletions, and mode flips", async () => {
    // Commit 1 adds regular 100644 record, commit 2 edits that same record in-place (REQ-541 fixup commit).
    at(NEW, "checkout", "-q", "--detach", fork);
    commit(NEW + 2, "graveyard/GRV-000011.md", "v1\n");
    const fixupHead = commit(NEW + 3, "graveyard/GRV-000011.md", "v2\n");
    expect(Option.isNone(await offence(fixupHead))).toBe(true);

    // Commit 1 modifies a pre-existing base record -> still rejected.
    at(NEW, "checkout", "-q", "--detach", tip);
    const baseEditHead = commit(NEW + 4, "reviews/REV-100000.md", "tampered\n");
    expect(Option.getOrThrow(await offence(baseEditHead))).toContain("non-regular-addition reviews/REV-100000.md");

    // Commit 1 adds regular record, commit 2 flips mode to 100755 -> still rejected.
    at(NEW, "checkout", "-q", "--detach", fork);
    commit(NEW + 5, "graveyard/GRV-000012.md", "v1\n");
    chmodSync(join(skew, "graveyard/GRV-000012.md"), 0o755);
    at(NEW + 6, "add", "-A");
    at(NEW + 6, "commit", "-qm", "chmod exec");
    const flipHead = at(NEW, "rev-parse", "HEAD");
    expect(Option.getOrThrow(await offence(flipHead))).toContain("non-regular-addition graveyard/GRV-000012.md");

    // Commit 1 adds regular record, commit 2 deletes it -> still rejected.
    at(NEW, "checkout", "-q", "--detach", fork);
    commit(NEW + 7, "graveyard/GRV-000013.md", "v1\n");
    at(NEW + 8, "rm", "-q", "graveyard/GRV-000013.md");
    at(NEW + 8, "commit", "-qm", "delete record");
    const delHead = at(NEW, "rev-parse", "HEAD");
    expect(Option.getOrThrow(await offence(delHead))).toContain("non-regular-addition graveyard/GRV-000013.md");
  });

  it("TrainGit ignores HOME/.gitconfig and disables hooksPath and fsmonitor (SEC-03)", async () => {
    const hostileHome = join(skew, "hostile-home");
    mkdirSync(hostileHome, { recursive: true });
    const marker = join(hostileHome, "ran");
    writeFileSync(join(hostileHome, ".gitconfig"), `[core]\n\tfsmonitor = touch ${marker}\n\thooksPath = ${hostileHome}\n[user]\n\tname = evil\n`);
    const git = TrainGit.make(skew, { ...process.env, HOME: hostileHome });
    const hooksPath = (await Effect.runPromise(git.run(["config", "--get", "core.hooksPath"]))).stdout.trim();
    const fsmonitor = (await Effect.runPromise(git.run(["config", "--get", "core.fsmonitor"]))).stdout.trim();
    const userName = await Effect.runPromise(git.run(["config", "--get", "user.name"], { allowFail: true }));
    expect(hooksPath).toBe("/dev/null");
    expect(fsmonitor).toBe("false");
    expect(userName.code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("TrainGit errors", () => {
  it("says when git was killed at its timeout instead of a bare 'exited 1:' (2026-12-24)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-git-timeout-"));
    try {
      execFileSync("git", ["init", "-q", dir]);
      const git = TrainGit.make(dir, process.env);
      // hash-object --stdin waits for input that never comes.
      const err = await Effect.runPromise(Effect.flip(git.run(["hash-object", "--stdin"], { timeoutMs: 200 })));
      expect(err.message).toMatch(/^git hash-object exited \d+: killed by SIGKILL after the 200 ms timeout/);
      const plain = await Effect.runPromise(Effect.flip(git.run(["rev-parse", "--verify", "nope"])));
      expect(plain.message).not.toContain("killed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fast-import ancestor-head parity with mergeSingle (#60539)", () => {
  const ancDir = mkdtempSync(join(tmpdir(), "train-anc-"));
  afterAll(() => rmSync(ancDir, { recursive: true, force: true }));
  const ancSh = (...args: string[]) => execFileSync("git", ["-C", ancDir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: ancDir,
    },
  }).trim();
  const ancWrite = (path: string, text: string) => {
    mkdirSync(join(ancDir, path, ".."), { recursive: true });
    writeFileSync(join(ancDir, path), text);
  };

  ancSh("init", "-q", "-b", "main");
  ancWrite("README.md", "x\n");
  ancSh("add", "-A");
  ancSh("commit", "-qm", "init");
  const rootCommit = ancSh("rev-parse", "HEAD");

  // Commit an already-merged PR head that added an evidence file, then delete that file on main.
  ancWrite("findings/FND-000001/evidence/deleted.txt", "was here\n");
  ancSh("add", "-A");
  ancSh("commit", "-qm", `PR 10\n\n${TRAILERS}`);
  const mergedThenDeletedHead = ancSh("rev-parse", "HEAD");
  ancSh("update-ref", "refs/pull/10/head", mergedThenDeletedHead);

  ancSh("rm", "-q", "findings/FND-000001/evidence/deleted.txt");
  ancSh("commit", "-qm", "delete evidence file on main");
  const ancBase = ancSh("rev-parse", "main");

  ancSh("checkout", "-q", "--detach", rootCommit);
  ancWrite("reviews/REV-000012.md", "clean\n");
  ancSh("add", "-A");
  ancSh("commit", "-qm", `PR 12\n\n${TRAILERS}`);
  const cleanHead = ancSh("rev-parse", "HEAD");
  ancSh("update-ref", "refs/pull/12/head", cleanHead);

  it("drops an already-merged ancestor head as empty instead of resurrecting its deleted file", async () => {
    const batch = await Effect.runPromise(
      buildBatch(ancBase, [c(10, mergedThenDeletedHead), c(12, cleanHead)], who).pipe(
        Effect.provide(TrainGit.layer(ancDir)),
      ),
    );
    expect(batch.entries.map((e) => e.number)).toEqual([12]);
    expect(batch.dropped).toEqual([{ number: 10, reason: "empty" }]);
    const lsTree = ancSh("ls-tree", "-r", "--name-only", batch.tip).split("\n");
    expect(lsTree).not.toContain("findings/FND-000001/evidence/deleted.txt");
    expect(lsTree).toContain("reviews/REV-000012.md");
  });
});

describe("batched ancestry and single-commit diff-tree in buildBatch (2026-12-25)", () => {
  const fastDir = mkdtempSync(join(tmpdir(), "train-fast-anc-"));
  afterAll(() => rmSync(fastDir, { recursive: true, force: true }));
  const at = (when: number, ...args: string[]) => execFileSync("git", ["-C", fastDir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
      GIT_AUTHOR_DATE: `${when} +0000`,
      GIT_COMMITTER_DATE: `${when} +0000`,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: fastDir,
    },
  }).trim();
  const put = (path: string, text: string) => {
    mkdirSync(join(fastDir, path, ".."), { recursive: true });
    writeFileSync(join(fastDir, path), text);
  };
  const NEW = 1_800_000_000;
  const OLD = 1_700_000_000;

  at(OLD, "init", "-q", "-b", "main");
  put("README.md", "root\n");
  at(NEW, "add", "-A");
  at(NEW, "commit", "-qm", "init");
  put("site/platform.ts", "1\n");
  at(NEW + 1, "add", "-A");
  at(NEW + 1, "commit", "-qm", "platform");
  const fork = at(NEW + 1, "rev-parse", "HEAD");

  // PR 200: merged into main via --no-ff (so its head is a 2nd parent in base), then its file is deleted on main.
  at(NEW + 2, "checkout", "-q", "--detach", fork);
  put("findings/FND-000200/evidence/gone.txt", "deleted later\n");
  at(NEW + 2, "add", "-A");
  at(NEW + 2, "commit", "-qm", `PR 200\n\n${TRAILERS}`);
  const mergedViaSecondParent = at(NEW + 2, "rev-parse", "HEAD");
  at(NEW + 2, "update-ref", "refs/pull/200/head", mergedViaSecondParent);

  at(OLD + 1, "checkout", "-q", "main");
  at(OLD + 1, "merge", "--no-ff", "-qm", "merge PR 200", mergedViaSecondParent);
  at(OLD + 2, "rm", "-q", "findings/FND-000200/evidence/gone.txt");
  at(OLD + 2, "commit", "-qm", "delete gone.txt on main");
  // Out-of-order timestamps on main (older than `fork`).
  for (let i = 0; i < 5; i++) {
    put(`reviews/REV-90000${i}.md`, `main ${i}\n`);
    at(OLD + 3 + i, "add", "-A");
    at(OLD + 3 + i, "commit", "-qm", `main ${i}`);
  }
  const fastBase = at(NEW, "rev-parse", "main");

  const makeCleanPr = (n: number, from: string, files: Record<string, string>) => {
    at(NEW + 10 + n, "checkout", "-q", "--detach", from);
    for (const [p, t] of Object.entries(files)) put(p, t);
    at(NEW + 10 + n, "add", "-A");
    at(NEW + 10 + n, "commit", "-qm", `PR ${n}\n\n${TRAILERS}`);
    const head = at(NEW, "rev-parse", "HEAD");
    at(NEW, "update-ref", `refs/pull/${n}/head`, head);
    return head;
  };

  // 12 clean 1-commit PRs ahead of base (fast-import eligible).
  const cleanPrs = Array.from({ length: 12 }, (_, idx) => {
    const n = 201 + idx;
    const oid = makeCleanPr(n, fork, { [`reviews/REV-${String(n).padStart(6, "0")}.md`]: `clean ${n}\n` });
    return c(n, oid);
  });

  // Behind-base PRs: strict ancestor of base and equal to base.
  at(NEW, "update-ref", "refs/pull/220/head", fork);
  at(NEW, "update-ref", "refs/pull/221/head", fastBase);

  // 2-commit clean PR ahead of base (parent NOT in base).
  at(NEW + 50, "checkout", "-q", "--detach", fork);
  put("reviews/REV-000222.md", "first\n");
  at(NEW + 50, "add", "-A");
  at(NEW + 50, "commit", "-qm", "PR 222 part 1");
  put("reviews/REV-000223.md", "second\n");
  at(NEW + 51, "add", "-A");
  at(NEW + 51, "commit", "-qm", `PR 222\n\n${TRAILERS}`);
  const twoCommitClean = at(NEW, "rev-parse", "HEAD");
  at(NEW, "update-ref", "refs/pull/222/head", twoCommitClean);

  // 2-commit hostile PR: adds then deletes a platform file in commit 1/2 (must be caught by historyOffence).
  at(NEW + 52, "checkout", "-q", "--detach", fork);
  put("site/secret.ts", "hidden\n");
  at(NEW + 52, "add", "-A");
  at(NEW + 52, "commit", "-qm", "add secret");
  at(NEW + 53, "rm", "-q", "site/secret.ts");
  put("reviews/REV-000224.md", "cover\n");
  at(NEW + 53, "add", "-A");
  at(NEW + 53, "commit", "-qm", `PR 223\n\n${TRAILERS}`);
  const twoCommitHostile = at(NEW, "rev-parse", "HEAD");
  at(NEW, "update-ref", "refs/pull/223/head", twoCommitHostile);

  // Merge-commit PR (2 parents).
  const mergeBranchA = makeCleanPr(298, fork, { "reviews/REV-000298.md": "a\n" });
  const mergeBranchB = makeCleanPr(299, fork, { "reviews/REV-000299.md": "b\n" });
  at(NEW + 54, "checkout", "-q", "--detach", mergeBranchA);
  at(NEW + 54, "merge", "--no-ff", "-qm", `PR 224\n\n${TRAILERS}`, mergeBranchB);
  const mergePrHead = at(NEW, "rev-parse", "HEAD");
  at(NEW, "update-ref", "refs/pull/224/head", mergePrHead);

  // Unrelated / orphan history PR with 1 parent (parent not in base -> merge-tree rejects as conflict).
  at(NEW + 55, "checkout", "-q", "--orphan", "orphan-pr");
  at(NEW + 55, "rm", "-rfq", ".");
  put("README.md", "orphan\n");
  at(NEW + 55, "add", "-A");
  at(NEW + 55, "commit", "-qm", "orphan root");
  put("reviews/REV-000225.md", "orphan record\n");
  at(NEW + 56, "add", "-A");
  at(NEW + 56, "commit", "-qm", `PR 225\n\n${TRAILERS}`);
  const orphanHead = at(NEW, "rev-parse", "HEAD");
  at(NEW, "update-ref", "refs/pull/225/head", orphanHead);

  // Empty 1-commit PR off fork.
  at(NEW + 57, "checkout", "-q", "--detach", fork);
  at(NEW + 57, "commit", "--allow-empty", "-qm", `PR 226\n\n${TRAILERS}`);
  const emptyCommitHead = at(NEW, "rev-parse", "HEAD");
  at(NEW, "update-ref", "refs/pull/226/head", emptyCommitHead);

  // 1-commit PR adding tricky filenames (leading colon and 40-hex OID name) to verify diff-tree --stdin parser safety.
  const trickyPathHead = makeCleanPr(227, fork, {
    ":colon.txt": "x\n",
    ["a".repeat(40)]: "y\n",
  });

  const mixedCandidates = [
    cleanPrs[0]!,
    c(200, mergedViaSecondParent),
    c(220, fork),
    c(221, fastBase),
    c(222, twoCommitClean),
    c(223, twoCommitHostile),
    c(224, mergePrHead),
    c(225, orphanHead),
    c(226, emptyCommitHead),
    c(227, trickyPathHead),
    cleanPrs[1]!,
  ];

  const makeRecordingGit = (opts?: { failBatched?: boolean }) => {
    const calls: (readonly string[])[] = [];
    const layer = Layer.sync(TrainGit.Service, () => {
      const real = TrainGit.make(fastDir);
      return TrainGit.Service.of({
        run: (args, runOpts) => {
          calls.push(args);
          if (opts?.failBatched) {
            if (args[0] === "rev-list" && args.length === 2 && args[1] === fastBase) {
              return Effect.fail(new TrainGit.GitCommandError({ command: "rev-list", code: 1, stderr: "simulated maxBuffer" }));
            }
            if (args[0] === "diff-tree" && args.includes("--stdin")) {
              return Effect.fail(new TrainGit.GitCommandError({ command: "diff-tree", code: 1, stderr: "simulated failure" }));
            }
          }
          return real.run(args, runOpts);
        },
      });
    });
    return { calls, layer };
  };

  it("uses O(1) git subprocesses (single rev-list and single diff-tree --stdin) regardless of batch size", async () => {
    const small = makeRecordingGit();
    const smallBatch = await Effect.runPromise(
      buildBatch(fastBase, cleanPrs.slice(0, 2), who).pipe(Effect.provide(small.layer)),
    );
    expect(smallBatch.entries.map((e) => e.number)).toEqual([201, 202]);
    expect(smallBatch.dropped).toEqual([]);

    const large = makeRecordingGit();
    const largeBatch = await Effect.runPromise(
      buildBatch(fastBase, cleanPrs, who).pipe(Effect.provide(large.layer)),
    );
    expect(largeBatch.entries.map((e) => e.number)).toEqual(cleanPrs.map((x) => x.number));
    expect(largeBatch.dropped).toEqual([]);

    // Zero per-OID `merge-base --is-ancestor` forks; one `rev-list <base>` and one `diff-tree --stdin`.
    expect(large.calls.filter((a) => a[0] === "merge-base")).toHaveLength(0);
    expect(large.calls.filter((a) => a[0] === "rev-list" && a.length === 2 && a[1] === fastBase)).toHaveLength(1);
    const diffTreeCalls = large.calls.filter((a) => a[0] === "diff-tree");
    expect(diffTreeCalls).toHaveLength(1);
    expect(diffTreeCalls[0]).toContain("--stdin");
    // Scaling from 2 PRs to 12 PRs adds zero extra git subprocesses.
    expect(large.calls.length).toBe(small.calls.length);
  });

  it("matches exact ancestry semantics across merged, behind-base, ahead-of-base, merge-commit, orphan, empty, and tricky-path PRs, and matches per-OID fallback bit-for-bit", async () => {
    const batchedRec = makeRecordingGit();
    const batched = await Effect.runPromise(
      buildBatch(fastBase, mixedCandidates, who).pipe(Effect.provide(batchedRec.layer)),
    );

    expect(batched.entries.map((e) => e.number)).toEqual([201, 222, 202]);
    expect(batched.dropped).toEqual([
      { number: 200, reason: "empty" },
      { number: 220, reason: "empty" },
      { number: 221, reason: "empty" },
      { number: 223, reason: "history", detail: expect.stringContaining("touches site/secret.ts") },
      { number: 224, reason: "history", detail: expect.stringContaining("merge commit") },
      { number: 225, reason: "conflict" },
      { number: 226, reason: "empty" },
      { number: 227, reason: "not-record-only", detail: expect.stringContaining("not a record path") },
    ]);

    const tipFiles = at(NEW, "ls-tree", "-r", "--name-only", batched.tip).split("\n");
    expect(tipFiles).not.toContain("findings/FND-000200/evidence/gone.txt");
    expect(tipFiles).toContain("reviews/REV-000201.md");
    expect(tipFiles).toContain("reviews/REV-000222.md");
    expect(tipFiles).toContain("reviews/REV-000223.md");
    expect(tipFiles).toContain("reviews/REV-000202.md");

    // Verify per-OID fallback produces the exact same tip, entries, dropped list, and scope.
    const fallbackRec = makeRecordingGit({ failBatched: true });
    const fallback = await Effect.runPromise(
      buildBatch(fastBase, mixedCandidates, who).pipe(Effect.provide(fallbackRec.layer)),
    );
    expect(fallbackRec.calls.filter((a) => a[0] === "merge-base").length).toBeGreaterThan(0);
    expect(fallbackRec.calls.filter((a) => a[0] === "diff-tree" && !a.includes("--stdin")).length).toBeGreaterThan(0);
    expect(fallback.tip).toBe(batched.tip);
    expect(fallback.entries).toEqual(batched.entries);
    expect(fallback.dropped).toEqual(batched.dropped);
    expect(fallback.scope).toEqual(batched.scope);
  });
});
