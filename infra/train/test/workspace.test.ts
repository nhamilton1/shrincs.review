import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterAll, describe, expect, it } from "vitest";
import { materialize, materializeFromBase, materializeIncremental, parseRawIncrementalDiff, sweepOrphanedTrees, syncBaseTree } from "../src/workspace.ts";

const root = mkdtempSync(join(tmpdir(), "train-workspace-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "repo");
const deps = join(root, "deps");
mkdirSync(repo);
mkdirSync(join(deps, "node_modules/left"), { recursive: true });
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e", GIT_CONFIG_NOSYSTEM: "1", HOME: root };
const sh = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env }).trim();

sh("init", "-q", "-b", "main");
// Larger than the pipe buffers, so both processes run at the same time.
const big = Buffer.alloc(8 * 1024 * 1024, "0123456789abcde\n");
writeFileSync(join(repo, "package.json"), "{}\n");
writeFileSync(join(repo, "big.txt"), big);
sh("add", "-A");
sh("commit", "-qm", "init");
const tip = sh("rev-parse", "HEAD");

const run = (commit: string, dir: string, childEnv: Record<string, string | undefined> = env, stagingRoot?: string) =>
  Effect.runPromise(
    materialize(repo, commit, dir, { dir: deps }, ["package.json"], childEnv, stagingRoot).pipe(
      Effect.flip,
      Effect.catch(() => Effect.succeed(undefined)),
    ),
  );

describe("materialize", () => {
  it("extracts the whole tree without .git and links node_modules", async () => {
    const dir = join(root, "ok");
    expect(await run(tip, dir)).toBeUndefined();
    expect(readFileSync(join(dir, "big.txt")).equals(big)).toBe(true);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(lstatSync(join(dir, "node_modules/left")).isSymbolicLink()).toBe(true);
  });

  it("fails with git's own error when the commit does not exist", async () => {
    const err = await run("0".repeat(40), join(root, "missing"));
    expect(err).toMatchObject({ operation: "git-archive" });
    expect(err?.detail).toContain("git archive exited 128");
  });

  /** A PATH with the real git and a tar replaced by `script`. */
  const withTar = (name: string, script: string) => {
    const bin = join(root, name);
    mkdirSync(bin);
    writeFileSync(join(bin, "tar"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { ...env, PATH: `${bin}:${process.env.PATH}` };
  };

  it("reports tar, not git, when tar stops early", async () => {
    const err = await run(tip, join(root, "tar-fails"), withTar("bin-fail", "echo 'No space left on device' >&2; exit 2"));
    expect(err).toMatchObject({ operation: "tar" });
    expect(err?.detail).toContain("tar exited 2: No space left on device");
  });

  it("fails when git is cut off even though tar exits 0", async () => {
    const err = await run(tip, join(root, "cut-off"), withTar("bin-cut", "exit 0"));
    expect(err).toMatchObject({ operation: "git-archive" });
  });

  it("stages in a private 0700 directory, atomically publishes with 0750 root / 0770 node_modules, and cleans up on failure (SEC-03)", async () => {
    const staging = join(root, "staging");
    const work = join(root, "work");
    const okDir = join(work, "batch-0123456789ab");
    expect(await run(tip, okDir, env, staging)).toBeUndefined();
    expect(statSync(staging).mode & 0o777).toBe(0o700);
    expect(readdirSync(staging)).toEqual([]);
    expect(statSync(okDir).mode & 0o777).toBe(0o750);
    expect(statSync(join(okDir, "node_modules")).mode & 0o777).toBe(0o770);

    const failDir = join(work, "batch-fedcba987654");
    const err = await run("0".repeat(40), failDir, env, staging);
    expect(err).toMatchObject({ operation: "git-archive" });
    expect(existsSync(failDir)).toBe(false);
    expect(readdirSync(staging)).toEqual([]);
  });

  // The checker runs as another user: what it left in node_modules/ may be undeletable. Mode 0 stands in for that here.
  it.skipIf(process.getuid?.() === 0)("replaces a tree it cannot fully delete, and sweeps staging leftovers later", async () => {
    const staging = join(root, "staging-stuck");
    const dir = join(root, "work-stuck", "batch-current");
    expect(await run(tip, dir, env, staging)).toBeUndefined();
    const cache = join(dir, "node_modules/.vitest-cache");
    mkdirSync(cache);
    writeFileSync(join(cache, "x"), "x");
    chmodSync(cache, 0);

    expect(await run(tip, dir, env, staging)).toBeUndefined();
    expect(existsSync(cache)).toBe(false);
    expect(readFileSync(join(dir, "big.txt")).equals(big)).toBe(true);
    const [aside, ...rest] = readdirSync(staging);
    expect(aside).toMatch(/^\.old-/);
    expect(rest).toEqual([]);

    // Also what a killed run leaves behind.
    mkdirSync(join(staging, ".stage-killed"));
    writeFileSync(join(staging, "implementer-context.1.tmp"), "{}");
    chmodSync(join(staging, aside!, "tree/node_modules/.vitest-cache"), 0o700);
    expect(await run(tip, dir, env, staging)).toBeUndefined();
    expect(readdirSync(staging)).toEqual([]);
  });

  it("sweeps orphaned batch-* trees and staging temp trees while keeping batch-current and base/", () => {
    const work = join(root, "sweep-work");
    const staging = join(root, "sweep-staging");
    mkdirSync(join(work, "batch-current"), { recursive: true });
    mkdirSync(join(work, "batch-0123456789ab"), { recursive: true });
    writeFileSync(join(work, "batch-current.state.json"), "{}");
    writeFileSync(join(work, "batch-0123456789ab.state.json"), "{}");
    writeFileSync(join(work, "batch-current.state.json.tmp-1"), "{}");
    mkdirSync(join(work, "keep-unrelated"), { recursive: true });
    mkdirSync(join(staging, "base"), { recursive: true });
    writeFileSync(join(staging, "base.state.json"), "{}");
    writeFileSync(join(staging, "base.state.json.tmp-2"), "{}");
    mkdirSync(join(staging, ".stage-killed"), { recursive: true });
    mkdirSync(join(staging, ".old-killed"), { recursive: true });
    writeFileSync(join(staging, "implementer-context.1.tmp"), "{}");

    const removed = sweepOrphanedTrees(work, staging).sort();
    expect(removed).toEqual([
      join(staging, ".old-killed"),
      join(staging, ".stage-killed"),
      join(staging, "base.state.json.tmp-2"),
      join(staging, "implementer-context.1.tmp"),
      join(work, "batch-0123456789ab"),
      join(work, "batch-0123456789ab.state.json"),
      join(work, "batch-current.state.json.tmp-1"),
    ].sort());
    expect(existsSync(join(work, "batch-current"))).toBe(true);
    expect(existsSync(join(work, "batch-current.state.json"))).toBe(true);
    expect(existsSync(join(work, "keep-unrelated"))).toBe(true);
    expect(existsSync(join(staging, "base"))).toBe(true);
    expect(existsSync(join(staging, "base.state.json"))).toBe(true);
  });

  it("ignores a malicious HOME/.gitconfig during git archive (SEC-03)", async () => {
    const hostileHome = join(root, "hostile-home");
    mkdirSync(hostileHome, { recursive: true });
    const marker = join(hostileHome, "pwned");
    writeFileSync(
      join(hostileHome, ".gitconfig"),
      `[core]\n\tfsmonitor = touch ${marker}\n\thooksPath = ${hostileHome}\n[alias]\n\tarchive = !touch ${marker}\n`,
    );
    const outDir = join(root, "isolated-archive");
    expect(await run(tip, outDir, { ...env, HOME: hostileHome })).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });
});

describe("materializeIncremental", () => {
  it("updates added, modified, and deleted files in place while preserving unchanged inodes", async () => {
    const dir = join(root, "inc");
    const r1 = await Effect.runPromise(materializeIncremental(repo, tip, dir, { dir: deps }, ["package.json"], env));
    expect(r1.incremental).toBe(false);
    const bigInoBefore = lstatSync(join(dir, "big.txt")).ino;

    // Commit 2: add a file and modify package.json
    writeFileSync(join(repo, "graveyard.md"), "v1\n");
    writeFileSync(join(repo, "package.json"), "{\"v\":1}\n");
    sh("add", "-A");
    sh("commit", "-qm", "add");
    const tip2 = sh("rev-parse", "HEAD");

    const r2 = await Effect.runPromise(materializeIncremental(repo, tip2, dir, { dir: deps }, ["package.json"], env));
    expect(r2).toEqual({ incremental: true, changed: 2 });
    expect(readFileSync(join(dir, "graveyard.md"), "utf8")).toBe("v1\n");
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe("{\"v\":1}\n");
    expect(lstatSync(join(dir, "big.txt")).ino).toBe(bigInoBefore);

    // Same commit is a zero-work no-op
    const rSame = await Effect.runPromise(materializeIncremental(repo, tip2, dir, { dir: deps }, ["package.json"], env));
    expect(rSame).toEqual({ incremental: true, changed: 0 });

    // Commit 3: delete the added file
    rmSync(join(repo, "graveyard.md"));
    sh("add", "-A");
    sh("commit", "-qm", "del");
    const tip3 = sh("rev-parse", "HEAD");

    const r3 = await Effect.runPromise(materializeIncremental(repo, tip3, dir, { dir: deps }, ["package.json"], env));
    expect(r3).toEqual({ incremental: true, changed: 1 });
    expect(existsSync(join(dir, "graveyard.md"))).toBe(false);
    expect(lstatSync(join(dir, "big.txt")).ino).toBe(bigInoBefore);

    // Missing state file falls back cleanly to a full materialize
    rmSync(`${dir}.state.json`, { force: true });
    const r4 = await Effect.runPromise(materializeIncremental(repo, tip3, dir, { dir: deps }, ["package.json"], env));
    expect(r4.incremental).toBe(false);
    expect(existsSync(join(dir, "big.txt"))).toBe(true);
  });

  it("rebuilds a tree an older release left group-writable instead of updating it in place (SEC-03)", async () => {
    const dir = join(root, "old-layout");
    const go = () => Effect.runPromise(materializeIncremental(repo, tip, dir, { dir: deps }, ["package.json"], env));
    await go();
    chmodSync(dir, 0o2775);
    expect((await go()).incremental).toBe(false);
    expect(statSync(dir).mode & 0o7777).toBe(0o750);
    expect((await go()).incremental).toBe(true);
  });

  it("handles file-to-symlink type changes (status T) incrementally without falling back", async () => {
    const dir = join(root, "inc-type");
    writeFileSync(join(repo, "swap.txt"), "regular\n");
    sh("add", "-A");
    sh("commit", "-qm", "regular file");
    const tRegular = sh("rev-parse", "HEAD");

    await Effect.runPromise(materializeIncremental(repo, tRegular, dir, { dir: deps }, ["package.json"], env));
    const bigInoBefore = lstatSync(join(dir, "big.txt")).ino;
    expect(lstatSync(join(dir, "swap.txt")).isFile()).toBe(true);

    rmSync(join(repo, "swap.txt"));
    symlinkSync("package.json", join(repo, "swap.txt"));
    sh("add", "-A");
    sh("commit", "-qm", "symlink");
    const tSymlink = sh("rev-parse", "HEAD");

    const r = await Effect.runPromise(materializeIncremental(repo, tSymlink, dir, { dir: deps }, ["package.json"], env));
    expect(r).toEqual({ incremental: true, changed: 1 });
    expect(lstatSync(join(dir, "swap.txt")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dir, "swap.txt"))).toBe("package.json");
    expect(lstatSync(join(dir, "big.txt")).ino).toBe(bigInoBefore);
  });

  it("recreates a wiped or new-deps worktree from warm persistent base/ via CoW without a full git archive", async () => {
    const baseDir = join(root, "warm-base");
    const workDir = join(root, "warm-work");
    const baseTip = sh("rev-parse", "HEAD");

    // Batch commit adds a record on top of baseTip
    writeFileSync(join(repo, "batch-only.md"), "batch\n");
    sh("add", "-A");
    sh("commit", "-qm", "batch commit");
    const batchTip = sh("rev-parse", "HEAD");

    // Cold start populates base/ at baseTip and clones into workDir + delta
    const rCold = await Effect.runPromise(
      materializeIncremental(repo, batchTip, workDir, { dir: deps }, ["package.json"], env, { baseDir, baseSha: baseTip }),
    );
    expect(rCold.incremental).toBe(false);
    expect(existsSync(join(baseDir, "batch-only.md"))).toBe(false);
    expect(existsSync(join(baseDir, "node_modules"))).toBe(false);
    expect(readFileSync(join(workDir, "batch-only.md"), "utf8")).toBe("batch\n");
    expect(lstatSync(join(workDir, "node_modules/left")).isSymbolicLink()).toBe(true);

    // Wiping workDir (or switching deps) clones from warm base/ instead of a full git archive
    rmSync(workDir, { recursive: true, force: true });
    const deps2 = join(root, "deps2");
    mkdirSync(join(deps2, "node_modules/right"), { recursive: true });
    const rWarm = await Effect.runPromise(
      materializeIncremental(repo, batchTip, workDir, { dir: deps2 }, ["package.json"], env, { baseDir, baseSha: baseTip }),
    );
    expect(rWarm).toEqual({ incremental: true, changed: 1 });
    expect(readFileSync(join(workDir, "batch-only.md"), "utf8")).toBe("batch\n");
    expect(lstatSync(join(workDir, "node_modules/right")).isSymbolicLink()).toBe(true);
  });
});

describe("syncBaseTree and materializeFromBase", () => {
  it("clones base/ in the staging directory and publishes the same modes as a full extract (SEC-03)", async () => {
    const stagingRoot = join(root, "base-staging");
    const dir = join(root, "base-staged-work", "batch-current");
    const sha = sh("rev-parse", "HEAD");
    const opts = { stagingRoot, baseDir: join(stagingRoot, "base"), baseSha: sha };
    const go = () => Effect.runPromise(materializeIncremental(repo, sha, dir, { dir: deps }, ["package.json"], env, opts));
    await go();
    rmSync(`${dir}.state.json`);
    expect((await go()).incremental).toBe(true);
    expect(statSync(stagingRoot).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o750);
    expect(statSync(join(dir, "node_modules")).mode & 0o777).toBe(0o770);
    expect(readdirSync(stagingRoot).sort()).toEqual(["base", "base.state.json"]);
  });

  it("syncs persistent base/ incrementally via diff-tree --raw and falls back when state is missing or corrupt", async () => {
    const baseDir = join(root, "base-sync");
    const sha1 = sh("rev-parse", "HEAD");
    const r1 = await Effect.runPromise(syncBaseTree(repo, sha1, baseDir, env));
    expect(r1).toEqual({ incremental: false, changed: 0 });
    const bigIno = lstatSync(join(baseDir, "big.txt")).ino;

    // No-op on identical SHA
    const rNoop = await Effect.runPromise(syncBaseTree(repo, sha1, baseDir, env));
    expect(rNoop).toEqual({ incremental: true, changed: 0 });

    // Advance base by one file
    writeFileSync(join(repo, "base-new.md"), "hello\n");
    sh("add", "-A");
    sh("commit", "-qm", "base advance");
    const sha2 = sh("rev-parse", "HEAD");

    const r2 = await Effect.runPromise(syncBaseTree(repo, sha2, baseDir, env));
    expect(r2).toEqual({ incremental: true, changed: 1 });
    expect(readFileSync(join(baseDir, "base-new.md"), "utf8")).toBe("hello\n");
    expect(lstatSync(join(baseDir, "big.txt")).ino).toBe(bigIno);

    // Corrupt state triggers clean full fallback
    writeFileSync(`${baseDir}.state.json`, "{not json");
    const rFallback = await Effect.runPromise(syncBaseTree(repo, sha2, baseDir, env));
    expect(rFallback).toEqual({ incremental: false, changed: 0 });
    expect(readFileSync(join(baseDir, "base-new.md"), "utf8")).toBe("hello\n");
  });

  it("materializeFromBase falls back cleanly to full materialize if cp fails", async () => {
    const baseDir = join(root, "base-cp-fail");
    const outDir = join(root, "out-cp-fail");
    const shaCur = sh("rev-parse", "HEAD");
    const bin = join(root, "bin-bad-cp");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "cp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const badCpEnv = { ...env, PATH: `${bin}:${process.env.PATH}` };

    const r = await Effect.runPromise(
      materializeFromBase(repo, shaCur, shaCur, baseDir, outDir, { dir: deps }, ["package.json"], badCpEnv),
    );
    expect(r.fromBase).toBe(false);
    expect(existsSync(join(outDir, "big.txt"))).toBe(true);
    expect(lstatSync(join(outDir, "node_modules/left")).isSymbolicLink()).toBe(true);
  });

  it("parseRawIncrementalDiff parses A/M/D/T and rejects submodules, unsafe paths, and oversized diffs", () => {
    const z = "0".repeat(40);
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const ok = [
      `:000000 100644 ${z} ${a} A`, "reviews/REV-000001.md",
      `:100644 100644 ${a} ${b} M`, "package.json",
      `:100644 000000 ${a} ${z} D`, "old.md",
      `:100644 120000 ${a} ${b} T`, "link.md",
      "",
    ].join("\0");
    expect(parseRawIncrementalDiff(ok)).toEqual({
      write: ["reviews/REV-000001.md", "package.json", "link.md"],
      del: ["old.md"],
      delBeforeWrite: ["link.md"],
    });
    // Rejects gitlink/submodule, path traversal, leading slash, .git path
    expect(parseRawIncrementalDiff(`:000000 160000 ${z} ${a} A\0sub\0`)).toBeUndefined();
    expect(parseRawIncrementalDiff(`:000000 100644 ${z} ${a} A\0../escape\0`)).toBeUndefined();
    expect(parseRawIncrementalDiff(`:000000 100644 ${z} ${a} A\0/abs\0`)).toBeUndefined();
    expect(parseRawIncrementalDiff(`:000000 100644 ${z} ${a} A\0.git/config\0`)).toBeUndefined();
  });
});
