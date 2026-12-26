// WS1: incremental base ArchiveCheckout advance (COW forkWithDelta, compare/GraphQL advance, fail-closed fallbacks).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import { ArchiveCheckout, needsBytes } from "../hygiene/archive-checkout.ts";
import {
  BASE_ADVANCE_CALL_RESERVE,
  BASE_ADVANCE_MAX_COMPARES,
  BASE_ADVANCE_MAX_COMMITS,
  BASE_ADVANCE_MAX_FILES,
  GITHUB_COMPARE_FILES_CAP,
  advanceBaseCheckoutEffect,
  type AdvanceBaseResult,
} from "../hygiene/base-archive-advance.ts";
import { isGitHubRateLimitError, shouldKeepValidationPath } from "../hygiene/adapters.ts";
import { BudgetExhaustedError, GitHubError, RateLimitedError, type GitHubClient } from "../lib/github.ts";
import { DEFAULT_TAR_LIMITS } from "../lib/tar.ts";

const REPO = "shrincsnet/shrincs.review";
const CACHED = "a".repeat(40);
const TARGET = "b".repeat(40);

const scratchDirs: string[] = [];
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hygiene-base-advance-"));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (scratchDirs.length) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

function buildCheckout(name: string, files: Record<string, string | Buffer>): { root: string; checkout: ArchiveCheckout } {
  const root = join(makeScratch(), name);
  const checkout = new ArchiveCheckout(root);
  for (const [rel, content] of Object.entries(files)) {
    checkout.add(join(root, rel), Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
  }
  return { root, checkout };
}

function treeView(checkout: ArchiveCheckout) {
  const files = checkout.walk(checkout.root, () => true).map((abs) => relative(checkout.root, abs)).sort();
  const dirs: string[] = [];
  const collect = (absDir: string, relDir: string) => {
    for (const name of checkout.list(absDir).sort()) {
      const childAbs = join(absDir, name);
      const childRel = relDir ? `${relDir}/${name}` : name;
      if (checkout.isDirectory(childAbs)) {
        dirs.push(childRel);
        collect(childAbs, childRel);
      }
    }
  };
  collect(checkout.root, "");
  dirs.sort();
  const exists: Record<string, boolean> = {};
  const isDirectory: Record<string, boolean> = {};
  const lists: Record<string, string[]> = {};
  const texts: Record<string, string> = {};
  const bytes: Record<string, string> = {};
  for (const rel of ["", ...dirs, ...files].sort()) {
    const abs = rel ? join(checkout.root, rel) : checkout.root;
    exists[rel] = checkout.exists(abs);
    isDirectory[rel] = checkout.isDirectory(abs);
    lists[rel] = checkout.isDirectory(abs) ? checkout.list(abs).sort() : [];
    if (files.includes(rel)) {
      texts[rel] = checkout.read(abs);
      bytes[rel] = checkout.readBytes(abs).toString("base64");
    }
  }
  return { files, dirs, exists, isDirectory, lists, texts, bytes, walk: checkout.walk(checkout.root, () => true).map((abs) => relative(checkout.root, abs)) };
}

describe("needsBytes", () => {
  it("retains witness.json but drops other evidence and binary blobs", () => {
    expect(needsBytes("findings/FND-000001/evidence/witness.json")).toBe(true);
    expect(needsBytes("/tmp/base/findings/FND-000001/evidence/witness.json")).toBe(true);
    expect(needsBytes("findings/FND-000001/evidence/repro.py")).toBe(false);
    expect(needsBytes("findings/FND-000001/evidence/repro.bin")).toBe(false);
    expect(needsBytes("findings/FND-000001/evidence/witness.json.bak")).toBe(false);
    expect(needsBytes("tasks/TASK-000001.md")).toBe(true);
    expect(needsBytes("governance/exceptions.yaml")).toBe(true);
    expect(needsBytes("/repo/baseline/CURRENT")).toBe(true);
    expect(needsBytes("site/index.html")).toBe(false);
    expect(needsBytes("findings/FND-000001/evidence/witness.json".replaceAll("/", "\\"))).toBe(true);
  });
});

describe("ArchiveCheckout.forkWithDelta", () => {
  it("applies additions, modifications and deletions with COW sharing and exact fresh-checkout parity", () => {
    const { root, checkout: base } = buildCheckout("base", {
      "keep/a.md": "A",
      "mod/b.md": "old-b",
      "gone/sub/c.md": "c",
      "gone/top.yaml": "top",
      "solo/only.md": "only",
      "binary.bin": Buffer.from([0, 1, 2]),
    });
    const frozenBase = treeView(base);
    const added = new Map<string, Buffer>([
      [join(root, "mod/b.md"), Buffer.from("old-b-new", "utf8")],
      [join(root, "new/deep/d.md"), Buffer.from("d", "utf8")],
      [join(root, "new/top.md"), Buffer.from("top", "utf8")],
      [join(root, "findings/FND-000001/evidence/repro.py"), Buffer.from("print(1)\n", "utf8")],
      [join(root, "findings/FND-000001/evidence/witness.json"), Buffer.from("{\"ok\":true}", "utf8")],
    ]);
    const deleted = new Set<string>([
      join(root, "solo/only.md"),
      join(root, "gone/sub/c.md"),
      join(root, "gone/top.yaml"),
      join(root, "does/not/exist.md"),
    ]);
    const fork = base.forkWithDelta(added, deleted);
    expect(fork).toBeDefined();
    expect(fork!.root).toBe(root);

    // Base is sealed, unchanged, and shares unchanged Buffer identity.
    expect(() => base.add(join(root, "late.md"), Buffer.from("x"))).toThrow("archive checkout: sealed");
    expect(treeView(base)).toEqual(frozenBase);
    expect(fork!.readBytes(join(root, "keep/a.md"))).toBe(base.readBytes(join(root, "keep/a.md")));

    // Empty directories are pruned.
    expect(fork!.exists(join(root, "solo"))).toBe(false);
    expect(fork!.isDirectory(join(root, "solo"))).toBe(false);
    expect(fork!.exists(join(root, "gone"))).toBe(false);
    expect(fork!.exists(join(root, "gone/sub/c.md"))).toBe(false);

    // Non-needsBytes paths store EMPTY; witness.json retains bytes.
    expect(fork!.readBytes(join(root, "findings/FND-000001/evidence/repro.py")).length).toBe(0);
    expect(fork!.read(join(root, "findings/FND-000001/evidence/repro.py"))).toBe("");
    expect(fork!.read(join(root, "findings/FND-000001/evidence/witness.json"))).toBe("{\"ok\":true}");

    const expected: Record<string, string | Buffer> = {
      "keep/a.md": "A",
      "mod/b.md": "old-b-new",
      "new/deep/d.md": "d",
      "new/top.md": "top",
      "binary.bin": Buffer.from([0, 1, 2]),
      "findings/FND-000001/evidence/repro.py": "print(1)\n",
      "findings/FND-000001/evidence/witness.json": "{\"ok\":true}",
    };
    const fresh = buildCheckout("fresh", expected).checkout;
    expect(treeView(fork!)).toEqual(treeView(fresh));
  });

  it("handles file-to-directory and directory-to-file replacements and rejects collisions", () => {
    const { root, checkout: base } = buildCheckout("typechange", {
      a: "old-file-a",
      "d.md/old.md": "old-in-dir",
      "nested/deep/leaf.md": "leaf",
      "stay.md": "stay",
    });
    // Delete all children of d.md, then add d.md as a file; delete file a and add children under it.
    const fork = base.forkWithDelta(
      new Map<string, Buffer>([
        [join(root, "d.md"), Buffer.from("now-a-file", "utf8")],
        [join(root, "a/b.md"), Buffer.from("new-child", "utf8")],
        [join(root, "nested/deep/x.md"), Buffer.from("x", "utf8")],
      ]),
      new Set<string>([join(root, "d.md/old.md"), join(root, "a"), join(root, "stay.md")]),
    );
    expect(fork).toBeDefined();
    expect(fork!.isDirectory(join(root, "d.md"))).toBe(false);
    expect(fork!.read(join(root, "d.md"))).toBe("now-a-file");
    expect(fork!.exists(join(root, "d.md/old.md"))).toBe(false);
    expect(() => fork!.list(join(root, "d.md"))).toThrow("expected directory");
    expect(fork!.isDirectory(join(root, "a"))).toBe(true);
    expect(fork!.read(join(root, "a/b.md"))).toBe("new-child");
    expect(() => fork!.read(join(root, "a"))).toThrow("expected file");
    expect(fork!.exists(join(root, "stay.md"))).toBe(false);

    const fresh = buildCheckout("typechange-fresh", {
      "d.md": "now-a-file",
      "a/b.md": "new-child",
      "nested/deep/leaf.md": "leaf",
      "nested/deep/x.md": "x",
    }).checkout;
    expect(treeView(fork!)).toEqual(treeView(fresh));

    // File replaces a non-empty directory: rejected.
    const base2 = buildCheckout("collide-dir", { "d/x.md": "x" });
    expect(base2.checkout.forkWithDelta(new Map([[join(base2.root, "d"), Buffer.from("f")]]), new Set())).toBeUndefined();
    // Parent is a file: rejected.
    const base3 = buildCheckout("collide-file", { a: "file" });
    expect(base3.checkout.forkWithDelta(new Map([[join(base3.root, "a/b.md"), Buffer.from("b")]]), new Set())).toBeUndefined();
    // Directory deletion entry: rejected.
    const base4 = buildCheckout("collide-del-dir", { "d/x.md": "x" });
    expect(base4.checkout.forkWithDelta(new Map(), new Set([join(base4.root, "d")]))).toBeUndefined();
    // Same-path conflict within an addition does not happen in a Map; nested file/dir additions reject.
    const base5 = buildCheckout("collide-added-both", {});
    expect(base5.checkout.forkWithDelta(
      new Map<string, Buffer>([
        [join(base5.root, "x"), Buffer.from("file")],
        [join(base5.root, "x/y.md"), Buffer.from("child")],
      ]),
      new Set(),
    )).toBeUndefined();
  });

  it("rejects paths that are unnormalized, outside root, or over 512 characters", () => {
    const { root, checkout: base } = buildCheckout("paths", { "a.md": "a" });
    expect(base.forkWithDelta(new Map([[`${root}/a/../b.md`, Buffer.from("b")]]), new Set())).toBeUndefined();
    expect(base.forkWithDelta(new Map([[join(root, "..", "outside.md"), Buffer.from("b")]]), new Set())).toBeUndefined();
    expect(base.forkWithDelta(new Map([["/other/root/file.md", Buffer.from("b")]]), new Set())).toBeUndefined();
    expect(base.forkWithDelta(new Map(), new Set([join(root, "x".repeat(600))]))).toBeUndefined();
    expect(base.forkWithDelta(new Map([[join(root, "x".repeat(600)), Buffer.from("x")]]), new Set())).toBeUndefined();
    expect(base.forkWithDelta(new Map([[root, Buffer.from("x")]]), new Set())).toBeUndefined();
    expect(base.forkWithDelta(new Map([[`${root}/a.md/`, Buffer.from("x")]]), new Set())).toBeUndefined();
    expect(base.forkWithDelta(new Map(), new Set([`${root}/a.md/`]))).toBeUndefined();
  });

  it("rejects byte and entry limit excess without spilling, and rejects a spilled base", () => {
    const root = join(makeScratch(), "limits");
    const small = new ArchiveCheckout(root, 10);
    small.add(join(root, "a.md"), Buffer.from("12345", "utf8"));
    expect(small.source).toBeDefined();
    // Existing 5 bytes + 6 new bytes = 11 > 10.
    expect(small.forkWithDelta(new Map([[join(root, "b.md"), Buffer.from("123456", "utf8")]]), new Set())).toBeUndefined();
    expect(small.source).toBeDefined();
    expect(small.exists(join(root, "b.md"))).toBe(false);

    const entryRoot = join(makeScratch(), "entries");
    const out = new ArchiveCheckout(entryRoot, 1024 * 1024, 4);
    out.add(join(entryRoot, "a.md"), Buffer.from("a", "utf8"));
    // Exactly at entryLimit (1 dir + 3 files = 4) succeeds, matching ArchiveCheckout.add.
    expect(out.forkWithDelta(
      new Map([
        [join(entryRoot, "b.md"), Buffer.from("b")],
        [join(entryRoot, "c.md"), Buffer.from("c")],
      ]),
      new Set(),
    )).toBeDefined();
    // Exceeding entryLimit (1 dir + 4 files = 5 > 4) fails closed without spilling.
    expect(out.forkWithDelta(
      new Map([
        [join(entryRoot, "b.md"), Buffer.from("b")],
        [join(entryRoot, "c.md"), Buffer.from("c")],
        [join(entryRoot, "d.md"), Buffer.from("d")],
      ]),
      new Set(),
    )).toBeUndefined();
    expect(out.source).toBeDefined();

    const spilledRoot = join(makeScratch(), "spilled");
    const spilled = new ArchiveCheckout(spilledRoot, 2);
    spilled.add(join(spilledRoot, "big.md"), Buffer.from("abc", "utf8"));
    expect(spilled.source).toBeUndefined();
    expect(spilled.forkWithDelta(new Map(), new Set())).toBeUndefined();
  });

  it("keeps concurrent forks from the same base isolated and old snapshots unaffected", () => {
    const { root, checkout: base } = buildCheckout("concurrent", {
      "a.md": "a",
      "dir/b.md": "b",
      "dir/c.md": "c",
    });
    const before = treeView(base);
    const fork1 = base.forkWithDelta(
      new Map([[join(root, "dir/d.md"), Buffer.from("d")]]),
      new Set([join(root, "a.md")]),
    );
    const fork2 = base.forkWithDelta(
      new Map([[join(root, "dir/b.md"), Buffer.from("b2")], [join(root, "e.md"), Buffer.from("e")]]),
      new Set([join(root, "dir/c.md")]),
    );
    expect(fork1).toBeDefined();
    expect(fork2).toBeDefined();
    expect(treeView(base)).toEqual(before);
    expect(fork1!.exists(join(root, "a.md"))).toBe(false);
    expect(fork1!.exists(join(root, "dir/d.md"))).toBe(true);
    expect(fork1!.exists(join(root, "e.md"))).toBe(false);
    expect(fork1!.read(join(root, "dir/b.md"))).toBe("b");
    expect(fork2!.exists(join(root, "a.md"))).toBe(true);
    expect(fork2!.exists(join(root, "dir/c.md"))).toBe(false);
    expect(fork2!.exists(join(root, "dir/d.md"))).toBe(false);
    expect(fork2!.read(join(root, "dir/b.md"))).toBe("b2");
  });
});

// ---------------------------------------------------------------- advanceBaseCheckoutEffect

type Entry = {
  mode?: number;
  object?: {
    __typename?: string;
    byteSize?: number;
    isBinary?: boolean | null;
    isTruncated?: boolean;
    text?: string | null;
  } | null;
} | null;

function blob(text: string, mode = 0o100644): Entry {
  return {
    mode,
    object: { __typename: "Blob", byteSize: Buffer.byteLength(text, "utf8"), isBinary: false, isTruncated: false, text },
  };
}

function meta(mode = 0o100644, byteSize = 128): Entry {
  return { mode, object: { __typename: "Blob", byteSize } };
}

interface GhOpts {
  compare: (base: string, head: string, callIndex: number) => unknown;
  entries?: (oid: string, path: string) => Entry | undefined;
  graphqlFail?: (oid: string, paths: string[]) => Effect.Effect<never, unknown> | undefined;
}

function makeAdvanceGithub(opts: GhOpts) {
  const compareCalls: { base: string; head: string }[] = [];
  const graphqlCalls: { oid: string; paths: string[]; query: string; variables: Record<string, unknown> }[] = [];
  const gh = {
    repo: REPO,
    async compareCommits(base: string, head: string) {
      const callIndex = compareCalls.length;
      compareCalls.push({ base, head });
      return await opts.compare(base, head, callIndex);
    },
    graphqlEffect(query: string, variables: Record<string, unknown> = {}) {
      const oid = String(variables.oid);
      const paths: string[] = [];
      for (let i = 0; ; i++) {
        const p = variables[`p${i}`];
        if (typeof p !== "string") break;
        paths.push(p);
      }
      graphqlCalls.push({ oid, paths: [...paths], query, variables });
      const failed = opts.graphqlFail?.(oid, paths);
      if (failed) return failed;
      const object: Record<string, Entry> = {};
      paths.forEach((p, i) => {
        object[`f${i}`] = opts.entries?.(oid, p) ?? null;
      });
      return Effect.succeed({ repository: { object } });
    },
  };
  return { gh: gh as unknown as GitHubClient, compareCalls, graphqlCalls };
}

/** Compare-page commits for a first-parent line (each a merge whose first parent is the previous entry). */
function linearCommits(line: readonly string[]) {
  return line.slice(1).map((sha, i) => ({ sha, commit: { message: "m" }, parents: [{ sha: line[i]! }, { sha: "f".repeat(40) }] }));
}

/** A file list at GitHub's listing limit (may be cut, so it can never be used as-is). */
function manyFiles300() {
  return Array.from({ length: GITHUB_COMPARE_FILES_CAP }, (_, i) => ({ filename: `site/page-${i}.html`, status: "modified" }));
}

function baseFixture() {
  return buildCheckout("advance-base", {
    "tasks/TASK-000001.md": "task1",
    "tasks/TASK-000003.md": "task3",
    "tasks/TASK-000004.md": "task4",
    "tasks/TASK-000005.md": "task5",
    "findings/FND-000001/finding.md": "finding1",
    "findings/FND-000001/evidence/repro.bin": Buffer.from([0, 1, 2]),
    "findings/FND-000001/evidence/witness.json": "{\"old\":true}",
    "site/moved.html": "<html>moved",
    "site/index.html": "<html>",
    "scripts/run.sh": "echo hi",
  });
}

function advance(
  gh: GitHubClient,
  checkout: ArchiveCheckout,
  target = TARGET,
  cached = CACHED,
): Effect.Effect<AdvanceBaseResult | undefined, unknown> {
  return advanceBaseCheckoutEffect(gh, cached, checkout, target, {
    shouldKeepPath: shouldKeepValidationPath,
    isRateLimitError: isGitHubRateLimitError,
  });
}

describe("advanceBaseCheckoutEffect", () => {
  it("returns the same checkout for identical commits with zero GraphQL calls", async () => {
    const base = baseFixture();
    const { gh, compareCalls, graphqlCalls } = makeAdvanceGithub({
      compare: () => ({ status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0, truncated: false, commits: [] }),
    });
    const res = await Effect.runPromise(advance(gh, base.checkout));
    expect(res).toBeDefined();
    expect(res!.checkout).toBe(base.checkout);
    expect(res!.commitAsBase).toBe(true);
    expect(res!.delta.addedOrModified.size).toBe(0);
    expect(res!.delta.deleted.size).toBe(0);
    expect(compareCalls).toEqual([{ base: CACHED, head: TARGET }]);
    expect(graphqlCalls).toHaveLength(0);
  });

  it("advances ahead with added/modified/removed/renamed/copied/cross-boundary entries and metadata-only evidence", async () => {
    const base = baseFixture();
    const compareFiles = [
      { filename: "tasks/TASK-000002.md", status: "added" },
      { filename: "findings/FND-000001/finding.md", status: "modified" },
      { filename: "tasks/TASK-000001.md", status: "removed" },
      { filename: "tasks/TASK-000003.md", status: "renamed", previous_filename: "tasks/TASK-000004.md" },
      { filename: "findings/FND-000009/finding.md", status: "copied" },
      { filename: "findings/FND-000002/finding.md", status: "renamed", previous_filename: "site/moved.html" },
      { filename: "site/old-task.md", status: "renamed", previous_filename: "tasks/TASK-000005.md" },
      { filename: "findings/FND-000001/evidence/witness.json", status: "modified" },
      { filename: "findings/FND-000001/evidence/screenshot.bin", status: "added" },
      // Non-validation paths are validated for shape but ignored.
      { filename: "site/index.html", status: "modified" },
      { filename: "site/new.html", status: "added" },
      { filename: "scripts/run.sh", status: "removed" },
    ];
    const entries = new Map<string, Entry>([
      ["tasks/TASK-000002.md", blob("task2")],
      ["findings/FND-000001/finding.md", blob("finding1-mod")],
      ["tasks/TASK-000003.md", blob("task3-moved")],
      ["findings/FND-000009/finding.md", blob("copy")],
      ["findings/FND-000002/finding.md", blob("cross-in")],
      ["findings/FND-000001/evidence/witness.json", blob("{\"new\":true}")],
      // Metadata-only query still tolerates binary-looking blobs and stores EMPTY.
      ["findings/FND-000001/evidence/screenshot.bin", {
        mode: 0o100644,
        object: { __typename: "Blob", byteSize: 9999, isBinary: true, isTruncated: false, text: null },
      }],
    ]);
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 3,
        behind_by: 0,
        total_commits: 3,
        truncated: false,
        commits: [],
        files: compareFiles,
      }),
      entries: (oid, path) => (oid === TARGET ? entries.get(path) : undefined),
    });
    const res = await Effect.runPromise(advance(gh, base.checkout));
    expect(res).toBeDefined();
    expect(res!.commitAsBase).toBe(true);
    expect(res!.checkout).not.toBe(base.checkout);
    expect(res!.checkout.root).toBe(base.root);

    const present = [
      "tasks/TASK-000002.md",
      "findings/FND-000001/finding.md",
      "tasks/TASK-000003.md",
      "findings/FND-000009/finding.md",
      "findings/FND-000002/finding.md",
      "findings/FND-000001/evidence/witness.json",
      "findings/FND-000001/evidence/screenshot.bin",
    ].sort();
    const absent = ["tasks/TASK-000001.md", "tasks/TASK-000004.md", "tasks/TASK-000005.md"].sort();
    expect([...res!.delta.addedOrModified.keys()].sort()).toEqual(present);
    expect([...res!.delta.deleted].sort()).toEqual(absent);
    expect(res!.delta.addedOrModified.get("findings/FND-000001/evidence/screenshot.bin")!.length).toBe(0);

    expect(graphqlCalls).toHaveLength(1);
    expect(graphqlCalls[0]!.oid).toBe(TARGET);
    expect([...graphqlCalls[0]!.paths].sort()).toEqual(present);
    expect(graphqlCalls[0]!.query).toContain("byteSize isBinary isTruncated text");
    expect(graphqlCalls[0]!.query).toContain("object { __typename ... on Blob { byteSize } }");

    // Checkout has exact target validation paths; base is sealed and unchanged.
    const target = res!.checkout;
    expect(target.read(join(base.root, "tasks/TASK-000002.md"))).toBe("task2");
    expect(target.read(join(base.root, "findings/FND-000001/finding.md"))).toBe("finding1-mod");
    expect(target.read(join(base.root, "tasks/TASK-000003.md"))).toBe("task3-moved");
    expect(target.read(join(base.root, "findings/FND-000009/finding.md"))).toBe("copy");
    expect(target.read(join(base.root, "findings/FND-000002/finding.md"))).toBe("cross-in");
    expect(target.read(join(base.root, "findings/FND-000001/evidence/witness.json"))).toBe("{\"new\":true}");
    expect(target.exists(join(base.root, "findings/FND-000001/evidence/screenshot.bin"))).toBe(true);
    expect(target.readBytes(join(base.root, "findings/FND-000001/evidence/screenshot.bin")).length).toBe(0);
    expect(target.exists(join(base.root, "tasks/TASK-000001.md"))).toBe(false);
    expect(target.exists(join(base.root, "tasks/TASK-000005.md"))).toBe(false);
    expect(() => base.checkout.add(join(base.root, "sealed-check.md"), Buffer.from("x"))).toThrow("sealed");
    expect(base.checkout.read(join(base.root, "findings/FND-000001/finding.md"))).toBe("finding1");
    expect(base.checkout.exists(join(base.root, "tasks/TASK-000001.md"))).toBe(true);

    // Ignored non-validation changes keep the old base files (non-needsBytes content is EMPTY in both).
    for (const rel of ["site/index.html", "site/moved.html", "scripts/run.sh"]) {
      expect(target.exists(join(base.root, rel)), rel).toBe(true);
      expect(target.readBytes(join(base.root, rel)).equals(base.checkout.readBytes(join(base.root, rel))), rel).toBe(true);
    }

    // Parity against a fresh checkout for every validation path.
    const expectedFiles: Record<string, string | Buffer> = {
      "tasks/TASK-000002.md": "task2",
      "tasks/TASK-000003.md": "task3-moved",
      "findings/FND-000001/finding.md": "finding1-mod",
      "findings/FND-000001/evidence/repro.bin": Buffer.from([0, 1, 2]),
      "findings/FND-000001/evidence/witness.json": "{\"new\":true}",
      "findings/FND-000001/evidence/screenshot.bin": "",
      "findings/FND-000009/finding.md": "copy",
      "findings/FND-000002/finding.md": "cross-in",
      "site/moved.html": "<html>moved",
      "site/index.html": "<html>",
      "scripts/run.sh": "echo hi",
    };
    const fresh = buildCheckout("advance-fresh", expectedFiles).checkout;
    const freshView = treeView(fresh);
    expect(target.walk(base.root, () => true).map((abs) => relative(base.root, abs)).sort()).toEqual(freshView.files);
    for (const rel of freshView.files) {
      const absTarget = join(base.root, rel);
      const absFresh = join(fresh.root, rel);
      expect(target.exists(absTarget), rel).toBe(fresh.exists(absFresh));
      expect(target.isDirectory(absTarget), rel).toBe(fresh.isDirectory(absFresh));
      expect(target.read(absTarget), rel).toBe(fresh.read(absFresh));
      expect(target.readBytes(absTarget).equals(fresh.readBytes(absFresh)), rel).toBe(true);
    }
    const targetAbs = (p: string) => join(base.root, p);
    const freshAbs = (p: string) => join(fresh.root, p);
    for (const rel of ["", "tasks", "findings", "findings/FND-000001", "findings/FND-000001/evidence", "site", "scripts"]) {
      expect(target.exists(targetAbs(rel)), rel).toBe(fresh.exists(freshAbs(rel)));
      expect(target.isDirectory(targetAbs(rel)), rel).toBe(fresh.isDirectory(freshAbs(rel)));
      if (fresh.isDirectory(freshAbs(rel))) {
        expect(target.list(targetAbs(rel)).sort(), rel).toEqual(fresh.list(freshAbs(rel)).sort());
      }
    }
    expect(target.walk(base.root, () => true).map((abs) => relative(base.root, abs)).sort())
      .toEqual(fresh.walk(fresh.root, () => true).map((abs) => relative(fresh.root, abs)).sort());
  });

  it("issues a metadata-only GraphQL query for non-byte validation paths", async () => {
    const base = baseFixture();
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [{ filename: "findings/FND-000001/evidence/repro.bin", status: "modified" }],
      }),
      entries: () => meta(),
    });
    const res = await Effect.runPromise(advance(gh, base.checkout));
    expect(res).toBeDefined();
    expect(graphqlCalls).toHaveLength(1);
    expect(graphqlCalls[0]!.query).not.toContain("isBinary");
    expect(graphqlCalls[0]!.query).not.toContain("text");
    expect(graphqlCalls[0]!.query).toContain("object { __typename ... on Blob { byteSize } }");
    expect(res!.checkout.readBytes(join(base.root, "findings/FND-000001/evidence/repro.bin")).length).toBe(0);
  });

  it("handles ahead with no validation-prefix changes without GraphQL or forking", async () => {
    const base = baseFixture();
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [{ filename: "site/index.html", status: "modified" }],
      }),
    });
    const res = await Effect.runPromise(advance(gh, base.checkout));
    expect(res).toBeDefined();
    expect(res!.checkout).toBe(base.checkout);
    expect(res!.commitAsBase).toBe(true);
    expect(res!.delta.addedOrModified.size).toBe(0);
    expect(res!.delta.deleted.size).toBe(0);
    expect(graphqlCalls).toHaveLength(0);
  });

  it("advances deletion-only ahead commits without making any GraphQL call", async () => {
    const base = baseFixture();
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [{ filename: "tasks/TASK-000004.md", status: "removed" }],
      }),
    });
    const res = await Effect.runPromise(advance(gh, base.checkout));
    expect(res).toBeDefined();
    expect(res!.commitAsBase).toBe(true);
    expect(res!.delta.addedOrModified.size).toBe(0);
    expect([...res!.delta.deleted]).toEqual(["tasks/TASK-000004.md"]);
    expect(res!.checkout.exists(join(base.root, "tasks/TASK-000004.md"))).toBe(false);
    expect(base.checkout.exists(join(base.root, "tasks/TASK-000004.md"))).toBe(true);
    expect(graphqlCalls).toHaveLength(0);
  });

  it("fails closed when behind swapped compare mismatches behind_by or exceeds commit cap", async () => {
    const base = baseFixture();
    const swappedCases: [string, unknown][] = [
      ["ahead_by mismatch", { status: "ahead", ahead_by: 3, behind_by: 0, commits: [], files: [{ filename: "tasks/TASK-000001.md", status: "modified" }] }],
      ["total_commits over cap", { status: "ahead", ahead_by: 2, behind_by: 0, total_commits: BASE_ADVANCE_MAX_COMMITS + 1, commits: [], files: [{ filename: "tasks/TASK-000001.md", status: "modified" }] }],
    ];
    for (const [what, swapped] of swappedCases) {
      const { gh, graphqlCalls } = makeAdvanceGithub({
        compare: (_b, _h, idx) => idx === 0
          ? { status: "behind", ahead_by: 0, behind_by: 2, commits: [] }
          : swapped,
      });
      expect(await Effect.runPromise(advance(gh, base.checkout)), what).toBeUndefined();
      expect(graphqlCalls, what).toHaveLength(0);
    }
  });

  it("handles behind via swapped compare, commitAsBase false, reconstructing target without mutating warm base", async () => {
    const base = buildCheckout("behind-base", {
      "tasks/TASK-000001.md": "task1-newer",
      "tasks/TASK-000002.md": "task2-new",
      "findings/FND-000001/finding.md": "finding-new",
      "findings/FND-000001/evidence/witness.json": "{\"new\":true}",
      "keep/keep.md": "keep",
      "site/index.html": "<html>",
    });
    const entries = new Map<string, Entry | null>([
      ["findings/FND-000001/finding.md", blob("finding-old")],
      ["tasks/TASK-000001.md", null],
      ["tasks/TASK-000002.md", null],
      ["tasks/TASK-000003.md", blob("task3-old")],
      ["findings/FND-000001/evidence/witness.json", null],
    ]);
    const mocked = makeAdvanceGithub({
      compare: (_base, _head, callIndex) => {
        if (callIndex === 0) return { status: "behind", ahead_by: 0, behind_by: 2, commits: [] };
        return {
          status: "ahead",
          ahead_by: 2,
          behind_by: 0,
          truncated: false,
          commits: [],
          files: [
            { filename: "tasks/TASK-000001.md", status: "added" },
            { filename: "findings/FND-000001/finding.md", status: "modified" },
            { filename: "tasks/TASK-000002.md", status: "renamed", previous_filename: "tasks/TASK-000003.md" },
            { filename: "site/index.html", status: "modified" },
            { filename: "findings/FND-000001/evidence/witness.json", status: "modified" },
          ],
        };
      },
      entries: (oid, path) => {
        if (oid !== TARGET) return undefined;
        return entries.get(path);
      },
    });
    const res = await Effect.runPromise(advance(mocked.gh, base.checkout));
    expect(res).toBeDefined();
    expect(res!.commitAsBase).toBe(false);
    expect(res!.checkout).not.toBe(base.checkout);
    expect(mocked.compareCalls).toEqual([
      { base: CACHED, head: TARGET },
      { base: TARGET, head: CACHED },
    ]);
    expect(mocked.graphqlCalls).toHaveLength(1);
    expect(mocked.graphqlCalls[0]!.oid).toBe(TARGET);
    expect([...mocked.graphqlCalls[0]!.paths].sort()).toEqual([
      "findings/FND-000001/evidence/witness.json",
      "findings/FND-000001/finding.md",
      "tasks/TASK-000001.md",
      "tasks/TASK-000002.md",
      "tasks/TASK-000003.md",
    ]);
    // At target (older): TASK-000001/TASK-000002/witness gone, TASK-000003 present, finding old.
    expect([...res!.delta.addedOrModified.keys()].sort()).toEqual([
      "findings/FND-000001/finding.md",
      "tasks/TASK-000003.md",
    ]);
    expect([...res!.delta.deleted].sort()).toEqual([
      "findings/FND-000001/evidence/witness.json",
      "tasks/TASK-000001.md",
      "tasks/TASK-000002.md",
    ]);
    expect(res!.checkout.read(join(base.root, "findings/FND-000001/finding.md"))).toBe("finding-old");
    expect(res!.checkout.read(join(base.root, "tasks/TASK-000003.md"))).toBe("task3-old");
    expect(res!.checkout.exists(join(base.root, "tasks/TASK-000001.md"))).toBe(false);
    expect(res!.checkout.exists(join(base.root, "tasks/TASK-000002.md"))).toBe(false);
    expect(res!.checkout.exists(join(base.root, "findings/FND-000001/evidence/witness.json"))).toBe(false);
    expect(res!.checkout.read(join(base.root, "keep/keep.md"))).toBe("keep");
    // Warm base kept newer state untouched and sealed.
    expect(base.checkout.read(join(base.root, "findings/FND-000001/finding.md"))).toBe("finding-new");
    expect(base.checkout.read(join(base.root, "tasks/TASK-000002.md"))).toBe("task2-new");
    expect(base.checkout.exists(join(base.root, "tasks/TASK-000003.md"))).toBe(false);
    expect(() => base.checkout.add(join(base.root, "late.md"), Buffer.from("x"))).toThrow("sealed");
  });

  it("returns commitAsBase false with empty delta for behind when no validation path is touched", async () => {
    const base = baseFixture();
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: (_base, _head, callIndex) => callIndex === 0
        ? { status: "behind", ahead_by: 0, behind_by: 1, commits: [] }
        : { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: [{ filename: "site/index.html", status: "modified" }] },
    });
    const res = await Effect.runPromise(advance(gh, base.checkout));
    expect(res).toBeDefined();
    expect(res!.checkout).toBe(base.checkout);
    expect(res!.commitAsBase).toBe(false);
    expect(res!.delta.addedOrModified.size).toBe(0);
    expect(res!.delta.deleted.size).toBe(0);
    expect(graphqlCalls).toHaveLength(0);
  });

  it("fails closed on diverged, oversized, truncated and malformed compare results", async () => {
    const base = baseFixture();
    const manyFiles = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ filename: `tasks/TASK-${String(i + 100).padStart(6, "0")}.md`, status: "added" }));
    const cases: [string, unknown][] = [
      ["diverged", { status: "diverged", ahead_by: 1, behind_by: 1, commits: [] }],
      ["300-cap files, no commits to hop through", { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: manyFiles(GITHUB_COMPARE_FILES_CAP) }],
      ["truncated compare", { status: "ahead", ahead_by: 1, behind_by: 0, truncated: true, commits: [], files: manyFiles(1) }],
      ["too many commits", { status: "ahead", ahead_by: 1, behind_by: 0, total_commits: BASE_ADVANCE_MAX_COMMITS + 1, commits: [], files: manyFiles(1) }],
      ["missing files", { status: "ahead", ahead_by: 1, behind_by: 0, commits: [] }],
      ["ahead behind_by nonzero", { status: "ahead", ahead_by: 1, behind_by: 1, commits: [], files: manyFiles(1) }],
      ["behind too far", { status: "behind", ahead_by: 0, behind_by: BASE_ADVANCE_MAX_COMMITS + 1, commits: [] }],
      ["behind string count", { status: "behind", ahead_by: 0, behind_by: "1", commits: [] }],
      ["unknown status", { status: "sideways", ahead_by: 0, behind_by: 0, commits: [] }],
      ["malformed null", null],
    ];
    for (const [what, reply] of cases) {
      const { gh, graphqlCalls } = makeAdvanceGithub({ compare: () => reply });
      const res = await Effect.runPromise(advance(gh, base.checkout));
      expect(res, what).toBeUndefined();
      expect(graphqlCalls, what).toHaveLength(0);
    }
    expect(BASE_ADVANCE_MAX_FILES).toBe(2000);
    expect(BASE_ADVANCE_MAX_COMMITS).toBe(4000);
    expect(GITHUB_COMPARE_FILES_CAP).toBe(300);
  });

  it("rejects malformed compare file entries, unsafe paths and conflicting operations", async () => {
    const base = baseFixture();
    const cases: [string, unknown[]][] = [
      ["unchanged status", [{ filename: "tasks/TASK-000002.md", status: "unchanged" }]],
      ["unknown status", [{ filename: "tasks/TASK-000002.md", status: "weird" }]],
      ["missing filename", [{ status: "added" }]],
      ["unsafe parent path", [{ filename: "tasks/../evil.md", status: "added" }]],
      ["backslash path", [{ filename: "tasks\\evil.md", status: "added" }]],
      ["absolute path", [{ filename: "/tasks/TASK-000002.md", status: "added" }]],
      ["overlong path", [{ filename: `tasks/${"a".repeat(520)}.md`, status: "added" }]],
      ["renamed missing previous", [{ filename: "tasks/TASK-000002.md", status: "renamed" }]],
      ["renamed identical paths", [{ filename: "tasks/TASK-000002.md", status: "renamed", previous_filename: "tasks/TASK-000002.md" }]],
      ["renamed unsafe previous", [{ filename: "tasks/TASK-000002.md", status: "renamed", previous_filename: "../old.md" }]],
      ["conflicting present/absent", [
        { filename: "tasks/TASK-000002.md", status: "added" },
        { filename: "tasks/TASK-000002.md", status: "removed" },
      ]],
      ["conflicting rename", [
        { filename: "tasks/TASK-000002.md", status: "added" },
        { filename: "tasks/TASK-000003.md", status: "renamed", previous_filename: "tasks/TASK-000002.md" },
      ]],
    ];
    for (const [what, files] of cases) {
      const { gh, graphqlCalls } = makeAdvanceGithub({
        compare: () => ({ status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files }),
      });
      const res = await Effect.runPromise(advance(gh, base.checkout));
      expect(res, what).toBeUndefined();
      expect(graphqlCalls, what).toHaveLength(0);
    }
  });

  it("falls back on compare HTTP errors (404/409/422/500) and network errors", async () => {
    const base = baseFixture();
    for (const status of [404, 409, 422, 500]) {
      const { gh } = makeAdvanceGithub({
        compare: () => {
          throw new GitHubError(status, "GET", "/compare", "boom");
        },
      });
      const res = await Effect.runPromise(advance(gh, base.checkout));
      expect(res, `status ${status}`).toBeUndefined();
    }
    const { gh } = makeAdvanceGithub({
      compare: () => {
        throw new TypeError("network down");
      },
    });
    expect(await Effect.runPromise(advance(gh, base.checkout))).toBeUndefined();
  });

  it.each([
    ["binary text", { mode: 0o100644, object: { __typename: "Blob", byteSize: 3, isBinary: true, isTruncated: false, text: null } }],
    ["truncated text", { mode: 0o100644, object: { __typename: "Blob", byteSize: 3, isBinary: false, isTruncated: true, text: "abc" } }],
    ["replacement character", blob("bad \uFFFD")],
    ["byteSize mismatch", { mode: 0o100644, object: { __typename: "Blob", byteSize: 4, isBinary: false, isTruncated: false, text: "abc" } }],
    ["symlink on markdown", blob("target", 0o120000)],
    ["submodule on markdown", blob("target", 0o160000)],
    ["missing object", { mode: 0o100644, object: null }],
  ] as [string, Entry][])("falls back on byte-path GraphQL %s", async (_what, entry) => {
    const base = baseFixture();
    const { gh } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [{ filename: "tasks/TASK-000002.md", status: "added" }],
      }),
      entries: () => entry,
    });
    expect(await Effect.runPromise(advance(gh, base.checkout))).toBeUndefined();
  });

  it.each([
    ["symlink on evidence", { mode: 0o120000, object: { __typename: "Blob", byteSize: 10 } }],
    ["submodule on evidence", { mode: 0o160000, object: { __typename: "Blob", byteSize: 10 } }],
    ["non-blob Tree on evidence", { mode: 0o100644, object: { __typename: "Tree", byteSize: 10 } }],
    ["oversized evidence over tar maxFileBytes", { mode: 0o100644, object: { __typename: "Blob", byteSize: DEFAULT_TAR_LIMITS.maxFileBytes + 1 } }],
    ["missing byteSize on evidence", { mode: 0o100644, object: { __typename: "Blob" } }],
    ["null object on evidence", { mode: 0o100644, object: null }],
  ] as [string, Entry][])("falls back on metadata-path GraphQL %s", async (_what, entry) => {
    const base = baseFixture();
    const { gh } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [{ filename: "findings/FND-000001/evidence/repro.bin", status: "modified" }],
      }),
      entries: () => entry,
    });
    expect(await Effect.runPromise(advance(gh, base.checkout))).toBeUndefined();
  });

  it("falls back on presence mismatch and missing GraphQL fields", async () => {
    const base = baseFixture();
    const compare = () => ({
      status: "ahead",
      ahead_by: 1,
      behind_by: 0,
      commits: [],
      files: [{ filename: "tasks/TASK-000002.md", status: "added" }],
    });
    const { gh } = makeAdvanceGithub({ compare, entries: () => null });
    expect(await Effect.runPromise(advance(gh, base.checkout))).toBeUndefined();

    const { gh: gh2 } = makeAdvanceGithub({ compare, entries: () => undefined });
    expect(await Effect.runPromise(advance(gh2, base.checkout))).toBeUndefined();

    const ghMissing = {
      repo: REPO,
      compareCommits: async () => compare(),
      graphqlEffect: () => Effect.succeed({ repository: { object: {} } }),
    } as unknown as GitHubClient;
    expect(await Effect.runPromise(advance(ghMissing, base.checkout))).toBeUndefined();

    const ghNoCommit = {
      repo: REPO,
      compareCommits: async () => compare(),
      graphqlEffect: () => Effect.succeed({ repository: { object: null } }),
    } as unknown as GitHubClient;
    expect(await Effect.runPromise(advance(ghNoCommit, base.checkout))).toBeUndefined();
  });

  it("falls back on behind swapped malformed or truncated compares and oversized touched sets", async () => {
    const base = baseFixture();
    const behind = { status: "behind", ahead_by: 0, behind_by: 1, commits: [] };
    const badSwapped: [string, unknown][] = [
      ["swapped diverged", { status: "diverged", ahead_by: 0, behind_by: 0, commits: [] }],
      ["swapped truncated", { status: "ahead", ahead_by: 1, behind_by: 0, truncated: true, commits: [], files: [] }],
      ["swapped 300-cap files, no commits to hop through", { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: Array.from({ length: GITHUB_COMPARE_FILES_CAP }, (_, i) => ({ filename: `tasks/TASK-${String(i + 100).padStart(6, "0")}.md`, status: "modified" })) }],
      ["swapped behind_by nonzero", { status: "ahead", ahead_by: 1, behind_by: 1, commits: [], files: [] }],
      ["swapped unchanged entry", { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: [{ filename: "tasks/TASK-000002.md", status: "unchanged" }] }],
    ];
    for (const [what, swapped] of badSwapped) {
      const { gh, graphqlCalls } = makeAdvanceGithub({
        compare: (_base, _head, callIndex) => (callIndex === 0 ? behind : swapped),
      });
      expect(await Effect.runPromise(advance(gh, base.checkout)), what).toBeUndefined();
      expect(graphqlCalls, what).toHaveLength(0);
    }
    // Four hops of renames (each under the 300-file listing) touch more unique validation paths than
    // BASE_ADVANCE_MAX_FILES -> fallback, no reads.
    const hopShas = ["c", "d", "e"].map((c) => c.repeat(40));
    const line = [TARGET, ...hopShas, CACHED];
    const perHop = Math.ceil((BASE_ADVANCE_MAX_FILES + 1) / 8);
    expect(perHop).toBeLessThan(GITHUB_COMPARE_FILES_CAP);
    const renames = (hop: number) => Array.from({ length: perHop }, (_, i) => ({
      filename: `tasks/TASK-${String(hop * 1000 + i).padStart(6, "0")}.md`,
      status: "renamed",
      previous_filename: `findings/FND-${String(hop * 1000 + i).padStart(6, "0")}/finding.md`,
    }));
    const reasons: string[] = [];
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: (b, hd) => {
        if (b === CACHED && hd === TARGET) return { status: "behind", ahead_by: 0, behind_by: 4, commits: [] };
        const from = line.indexOf(b);
        const to = line.indexOf(hd);
        if (to - from === 1) return { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: renames(from) };
        return { status: "ahead", ahead_by: to - from, behind_by: 0, commits: linearCommits(line.slice(from, to + 1)), files: manyFiles300() };
      },
    });
    expect(await Effect.runPromise(advanceBaseCheckoutEffect(gh, CACHED, base.checkout, TARGET, {
      shouldKeepPath: shouldKeepValidationPath,
      isRateLimitError: isGitHubRateLimitError,
      onFallback: (r) => reasons.push(r),
    }))).toBeUndefined();
    expect(reasons).toEqual(["behind:too-many-files"]);
    expect(graphqlCalls).toHaveLength(0);
  });

  it("falls back on GraphQL non-rate-limit errors", async () => {
    const base = baseFixture();
    const { gh } = makeAdvanceGithub({
      compare: () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [{ filename: "tasks/TASK-000002.md", status: "added" }],
      }),
      graphqlFail: () => Effect.fail(new GitHubError(500, "POST", "/graphql", "boom")),
    });
    expect(await Effect.runPromise(advance(gh, base.checkout))).toBeUndefined();
  });

  it("propagates rate-limit and budget errors from compareCommits", async () => {
    const base = baseFixture();
    const rate = new RateLimitedError(60_000);
    const { gh: rateGh } = makeAdvanceGithub({
      compare: () => {
        throw rate;
      },
    });
    expect(await Effect.runPromise(Effect.flip(advance(rateGh, base.checkout)))).toBe(rate);

    const budget = new BudgetExhaustedError(200);
    const { gh: budgetGh } = makeAdvanceGithub({
      compare: () => {
        throw budget;
      },
    });
    expect(await Effect.runPromise(Effect.flip(advance(budgetGh, base.checkout)))).toBe(budget);

    const http429 = new GitHubError(429, "GET", "/compare", "rate limited");
    const { gh: httpGh } = makeAdvanceGithub({
      compare: () => {
        throw http429;
      },
    });
    expect(await Effect.runPromise(Effect.flip(advance(httpGh, base.checkout)))).toBe(http429);

    // Custom isRateLimitError predicate also propagates.
    const custom = new Error("custom-rate");
    const { gh: customGh } = makeAdvanceGithub({
      compare: () => {
        throw custom;
      },
    });
    const flipped = await Effect.runPromise(Effect.flip(advanceBaseCheckoutEffect(customGh, CACHED, base.checkout, TARGET, {
      shouldKeepPath: shouldKeepValidationPath,
      isRateLimitError: (e) => e === custom,
    })));
    expect(flipped).toBe(custom);
  });

  it("propagates RateLimitedError/BudgetExhaustedError/GraphQL RATE_LIMITED from GraphQL", async () => {
    const base = baseFixture();
    const compare = () => ({
      status: "ahead",
      ahead_by: 1,
      behind_by: 0,
      commits: [],
      files: [{ filename: "tasks/TASK-000002.md", status: "added" }],
    });
    const rate = new RateLimitedError(60_000);
    const { gh: g1 } = makeAdvanceGithub({ compare, graphqlFail: () => Effect.fail(rate) });
    expect(await Effect.runPromise(Effect.flip(advance(g1, base.checkout)))).toBe(rate);

    const budget = new BudgetExhaustedError(200);
    const { gh: g2 } = makeAdvanceGithub({ compare, graphqlFail: () => Effect.fail(budget) });
    expect(await Effect.runPromise(Effect.flip(advance(g2, base.checkout)))).toBe(budget);

    const gqlRl = new GitHubError(200, "POST", "/graphql", "RATE_LIMITED", "RATE_LIMITED");
    const { gh: g3 } = makeAdvanceGithub({ compare, graphqlFail: () => Effect.fail(gqlRl) });
    expect(await Effect.runPromise(Effect.flip(advance(g3, base.checkout)))).toBe(gqlRl);
  });

  it("propagates rate-limit errors from swapped behind compare", async () => {
    const base = baseFixture();
    const rate = new RateLimitedError(60_000);
    const { gh } = makeAdvanceGithub({
      compare: (_base, _head, callIndex) => {
        if (callIndex === 0) return { status: "behind", ahead_by: 0, behind_by: 1, commits: [] };
        throw rate;
      },
    });
    expect(await Effect.runPromise(Effect.flip(advance(gh, base.checkout)))).toBe(rate);
  });

  it("fails closed on invalid preconditions", async () => {
    const base = baseFixture();
    const { gh, compareCalls } = makeAdvanceGithub({
      compare: () => ({ status: "identical", ahead_by: 0, behind_by: 0, commits: [] }),
    });
    expect(await Effect.runPromise(advance(gh, base.checkout, TARGET, "not-a-sha"))).toBeUndefined();
    expect(await Effect.runPromise(advance(gh, base.checkout, "xyz"))).toBeUndefined();
    expect(compareCalls).toHaveLength(0);

    const spilledRoot = join(makeScratch(), "spilled-advance");
    const spilledCheckout = new ArchiveCheckout(spilledRoot, 2);
    spilledCheckout.add(join(spilledRoot, "big.md"), Buffer.from("abc", "utf8"));
    expect(spilledCheckout.source).toBeUndefined();
    expect(await Effect.runPromise(advance(gh, spilledCheckout))).toBeUndefined();
    expect(compareCalls).toHaveLength(0);

    const ghNoCompare = {
      repo: REPO,
      graphqlEffect: () => Effect.succeed({ repository: { object: {} } }),
    } as unknown as GitHubClient;
    expect(await Effect.runPromise(advance(ghNoCompare, base.checkout))).toBeUndefined();
    const ghNoGraphql = {
      repo: REPO,
      compareCommits: async () => ({ status: "identical", ahead_by: 0, behind_by: 0, commits: [] }),
    } as unknown as GitHubClient;
    expect(await Effect.runPromise(advance(ghNoGraphql, base.checkout))).toBeUndefined();
  });
});

describe("advanceBaseCheckoutEffect across deltas over GitHub's 300-file listing", () => {
  const C1 = "c".repeat(40);
  const C2 = "d".repeat(40);
  const PR = "e".repeat(40);
  // CACHED -> C1 -> C2 -> TARGET on main's first-parent line; PR is a PR-branch commit off CACHED (not a merge).
  const LINE = [CACHED, C1, C2, TARGET];
  const hopFiles: Record<string, { filename: string; status: string; previous_filename?: string }[]> = {
    // Hop 1: add TASK-000002, modify the finding.
    [`${CACHED}..${C1}`]: [
      { filename: "tasks/TASK-000002.md", status: "added" },
      { filename: "findings/FND-000001/finding.md", status: "modified" },
    ],
    // Hop 2: remove TASK-000002 again, rename TASK-000003 -> TASK-000006.
    [`${C1}..${C2}`]: [
      { filename: "tasks/TASK-000002.md", status: "removed" },
      { filename: "tasks/TASK-000006.md", status: "renamed", previous_filename: "tasks/TASK-000003.md" },
    ],
    // Hop 3: re-add TASK-000002, remove TASK-000001.
    [`${C2}..${TARGET}`]: [
      { filename: "tasks/TASK-000002.md", status: "added" },
      { filename: "tasks/TASK-000001.md", status: "removed" },
    ],
  };
  const atTarget = new Map<string, Entry>([
    ["tasks/TASK-000002.md", blob("task2-final")],
    ["findings/FND-000001/finding.md", blob("finding1-final")],
    ["tasks/TASK-000006.md", blob("task3")],
  ]);

  /** Linear-line compare: one-commit ranges list their hop's files; longer ones hit the 300-file limit. */
  function lineCompare(opts: { pageOf?: (from: number, to: number) => unknown[]; override?: (b: string, h: string) => unknown } = {}) {
    return (b: string, h: string) => {
      const o = opts.override?.(b, h);
      if (o !== undefined) return o;
      const from = LINE.indexOf(b);
      const to = LINE.indexOf(h);
      if (from < 0 || to < 0) return { status: "diverged", ahead_by: 1, behind_by: 1, commits: [] };
      if (to < from) return { status: "behind", ahead_by: 0, behind_by: from - to, commits: [] };
      const ahead = to - from;
      const commits = opts.pageOf ? opts.pageOf(from, to) : linearCommits(LINE.slice(from, to + 1));
      if (ahead === 1) return { status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1, commits, files: hopFiles[`${b}..${h}`] };
      return { status: "ahead", ahead_by: ahead, behind_by: 0, total_commits: ahead, commits, files: manyFiles300() };
    };
  }

  function run(gh: GitHubClient, checkout: ArchiveCheckout, reasons: string[] = [], target = TARGET, cached = CACHED) {
    return Effect.runPromise(advanceBaseCheckoutEffect(gh, cached, checkout, target, {
      shouldKeepPath: shouldKeepValidationPath,
      isRateLimitError: isGitHubRateLimitError,
      onFallback: (r) => reasons.push(r),
    }));
  }

  it("composes three hops in order (last operation wins) and reads every composed path at the target", async () => {
    const base = baseFixture();
    const { gh, compareCalls, graphqlCalls } = makeAdvanceGithub({
      compare: lineCompare(),
      entries: (oid, path) => (oid === TARGET ? atTarget.get(path) : undefined),
    });
    const reasons: string[] = [];
    const res = await run(gh, base.checkout, reasons);
    expect(reasons).toEqual([]);
    expect(res).toBeDefined();
    expect(res!.hops).toBe(3);
    expect(res!.commitAsBase).toBe(true);
    // Back from the head: the farthest first-parent commit first (C1: cut list), halved to C2; then the range left
    // (CACHED..C2), whose hop is C1..C2; then the rest lists completely.
    expect(compareCalls).toEqual([
      { base: CACHED, head: TARGET },
      { base: C1, head: TARGET },
      { base: C2, head: TARGET },
      { base: CACHED, head: C2 },
      { base: C1, head: C2 },
      { base: CACHED, head: C1 },
    ]);
    expect([...res!.delta.addedOrModified.keys()].sort()).toEqual([
      "findings/FND-000001/finding.md",
      "tasks/TASK-000002.md",
      "tasks/TASK-000006.md",
    ]);
    expect([...res!.delta.deleted].sort()).toEqual(["tasks/TASK-000001.md", "tasks/TASK-000003.md"]);
    // Removed paths are read too after a walk, and must be absent at the target.
    expect(graphqlCalls.every((c) => c.oid === TARGET)).toBe(true);
    expect(graphqlCalls.flatMap((c) => c.paths).sort()).toEqual([
      "findings/FND-000001/finding.md",
      "tasks/TASK-000001.md",
      "tasks/TASK-000002.md",
      "tasks/TASK-000003.md",
      "tasks/TASK-000006.md",
    ]);
    expect(res!.checkout.read(join(base.root, "tasks/TASK-000002.md"))).toBe("task2-final");
    expect(res!.checkout.read(join(base.root, "tasks/TASK-000006.md"))).toBe("task3");
    expect(res!.checkout.exists(join(base.root, "tasks/TASK-000003.md"))).toBe(false);
    expect(res!.checkout.exists(join(base.root, "tasks/TASK-000001.md"))).toBe(false);
    expect(base.checkout.read(join(base.root, "tasks/TASK-000001.md"))).toBe("task1");
  });

  it("follows the merges' first parents, never a PR commit on the page", async () => {
    const base = baseFixture();
    // PR is the second parent of every merge here, and branched from CACHED.
    const pageOf = (from: number, to: number) => [
      ...(from === 0 ? [{ sha: PR, commit: { message: "pr" }, parents: [{ sha: CACHED }] }] : []),
      ...linearCommits(LINE.slice(from, to + 1)).map((c) => ({ ...c, parents: [c.parents[0]!, { sha: PR }] })),
    ];
    const { gh, compareCalls } = makeAdvanceGithub({
      compare: lineCompare({ pageOf }),
      entries: (oid, path) => (oid === TARGET ? atTarget.get(path) : undefined),
    });
    const res = await run(gh, base.checkout);
    expect(res?.hops).toBe(3);
    expect(compareCalls.some((c) => c.head === PR)).toBe(false);
  });

  it("fails closed, with no reads, on every hop inconsistency", async () => {
    const base = baseFixture();
    const cases: [string, Parameters<typeof lineCompare>[0], string][] = [
      ["remaining range compare fails", { override: (b, h) => (b === CACHED && h === C1 ? null : undefined) }, "hop-gap"],
      ["hop diverged", { override: (b, h) => (b === C1 && h === C2 ? { status: "diverged", ahead_by: 1, behind_by: 1, commits: [] } : undefined) }, "hop-gap"],
      ["remaining range diverged", { override: (b, h) => (b === CACHED && h === C2 ? { status: "diverged", ahead_by: 2, behind_by: 1, commits: [] } : undefined) }, "hop-gap"],
      ["hop as long as the range", { override: (b, h) => (b === C1 && h === TARGET ? { status: "ahead", ahead_by: 3, behind_by: 0, commits: [], files: manyFiles300() } : undefined) }, "hop-gap"],
      // Commit counts that do not partition the range: a gap between hops.
      ["hop counts do not add up", { override: (b, h) => (b === CACHED && h === C2 ? { status: "ahead", ahead_by: 1, behind_by: 0, commits: linearCommits([CACHED, C1, C2]), files: manyFiles300() } : undefined) }, "hop-gap"],
      // A remaining range that claims more commits than it can hold and lists only part of them: without the count
      // check the walk would compose hops 1 and 3, skip hop 2's rename, and pass every read at the target.
      ["remaining range overlaps the hop", { override: (b, h) => (b === CACHED && h === C2 ? { status: "ahead", ahead_by: 3, behind_by: 0, total_commits: 3, commits: linearCommits([CACHED, C1, C2]), files: hopFiles[`${CACHED}..${C1}`] } : undefined) }, "hop-gap"],
      ["hop truncated even at one commit", { override: (b, h) => (b === C2 && h === TARGET ? { status: "ahead", ahead_by: 1, behind_by: 0, truncated: true, commits: [], files: [] } : undefined) }, "hop-too-large"],
      ["head not on the page", { pageOf: (from, to) => linearCommits(LINE.slice(from, to)) }, "hop-no-chain"],
      ["no first-parent commits on the page", { pageOf: () => [] }, "hop-no-chain"],
      ["malformed commit on the page", { pageOf: () => [{ sha: "nope", parents: [] }] }, "hop-no-chain"],
      ["unexpected file status in a hop", { override: (b, h) => (b === C2 && h === TARGET ? { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: [{ filename: "tasks/TASK-000002.md", status: "unchanged" }] } : undefined) }, "bad-file-entry"],
    ];
    for (const [what, opts, reason] of cases) {
      const { gh, graphqlCalls } = makeAdvanceGithub({ compare: lineCompare(opts), entries: (oid, path) => (oid === TARGET ? atTarget.get(path) : undefined) });
      const reasons: string[] = [];
      expect(await run(gh, base.checkout, reasons), what).toBeUndefined();
      expect(reasons, what).toEqual([reason]);
      expect(graphqlCalls, what).toHaveLength(0);
    }
  });

  it("fails closed when the target disagrees with the composition", async () => {
    const base = baseFixture();
    // TASK-000003 was renamed away in hop 2, but the target still has it.
    const disagree = new Map(atTarget);
    disagree.set("tasks/TASK-000003.md", blob("still-here"));
    const { gh } = makeAdvanceGithub({ compare: lineCompare(), entries: (oid, path) => (oid === TARGET ? disagree.get(path) : undefined) });
    const reasons: string[] = [];
    expect(await run(gh, base.checkout, reasons)).toBeUndefined();
    expect(reasons).toEqual(["presence-mismatch"]);
  });

  it("keeps the invocation's GitHub call reserve: walks only while it lasts", async () => {
    const base = baseFixture();
    const { gh, compareCalls, graphqlCalls } = makeAdvanceGithub({ compare: lineCompare(), entries: (oid, path) => (oid === TARGET ? atTarget.get(path) : undefined) });
    Object.defineProperty(gh, "remaining", { get: () => BASE_ADVANCE_CALL_RESERVE + 1 - (compareCalls.length - 1) });
    const reasons: string[] = [];
    expect(await run(gh, base.checkout, reasons)).toBeUndefined();
    expect(reasons).toEqual(["hop-call-budget"]);
    expect(graphqlCalls).toHaveLength(0);
  });

  it("serves a base behind by more than one compare lists as an ephemeral overlay (commitAsBase false)", async () => {
    // The warm checkout holds TARGET's tree; the request is for CACHED, three hops behind.
    const warm = buildCheckout("behind-hops", {
      "tasks/TASK-000002.md": "task2-final",
      "tasks/TASK-000006.md": "task3",
      "findings/FND-000001/finding.md": "finding1-final",
      "keep/keep.md": "keep",
    });
    const atCached = new Map<string, Entry>([
      ["tasks/TASK-000001.md", blob("task1")],
      ["tasks/TASK-000003.md", blob("task3")],
      ["findings/FND-000001/finding.md", blob("finding1")],
    ]);
    const { gh, graphqlCalls } = makeAdvanceGithub({
      compare: lineCompare(),
      entries: (oid, path) => (oid === CACHED ? atCached.get(path) : undefined),
    });
    const reasons: string[] = [];
    const res = await run(gh, warm.checkout, reasons, CACHED, TARGET);
    expect(reasons).toEqual([]);
    expect(res).toBeDefined();
    expect(res!.commitAsBase).toBe(false);
    expect(res!.hops).toBe(3);
    expect(graphqlCalls.every((c) => c.oid === CACHED)).toBe(true);
    expect([...res!.delta.addedOrModified.keys()].sort()).toEqual([
      "findings/FND-000001/finding.md",
      "tasks/TASK-000001.md",
      "tasks/TASK-000003.md",
    ]);
    expect([...res!.delta.deleted].sort()).toEqual(["tasks/TASK-000002.md", "tasks/TASK-000006.md"]);
    expect(res!.checkout.read(join(warm.root, "findings/FND-000001/finding.md"))).toBe("finding1");
    expect(res!.checkout.read(join(warm.root, "keep/keep.md"))).toBe("keep");
    // The warm checkout is untouched.
    expect(warm.checkout.read(join(warm.root, "tasks/TASK-000002.md"))).toBe("task2-final");
    expect(warm.checkout.exists(join(warm.root, "tasks/TASK-000001.md"))).toBe(false);
  });
});

/**
 * A main history shaped like shrincsnet/shrincs.review's on 2026-12-26: each PR lands as a merge whose parents are
 * [previous main, PR head]; the PR head was branched from an older main commit and most were written long before
 * they merged. PR i adds `tasks/TASK-<i>.md`; every tenth PR also removes the task added five PRs earlier.
 */
function realisticMain(merges: number) {
  const mergeSha = (i: number) => `a${i.toString(16).padStart(39, "0")}`;
  const headSha = (i: number) => `c${i.toString(16).padStart(39, "0")}`;
  const t0 = Date.UTC(2026, 11, 25, 18, 0, 0);
  // Two in three PRs were written 600 merges before they landed, the rest just before.
  const lag = (i: number) => (i % 3 === 0 ? 10 : 600);
  const at = (minute: number) => new Date(t0 + minute * 60_000).toISOString();
  const task = (i: number) => `tasks/TASK-${String(i).padStart(6, "0")}.md`;
  const addedAt = new Map<string, number>();
  const removedAt = new Map<string, number>();
  const changesOf: string[][] = [[]];
  for (let i = 1; i <= merges; i++) {
    const changed = [task(i)];
    addedAt.set(task(i), i);
    if (i % 10 === 0) {
      removedAt.set(task(i - 5), i);
      changed.push(task(i - 5));
    }
    changesOf.push(changed);
  }
  const exists = (path: string, k: number) => {
    const a = addedAt.get(path);
    const r = removedAt.get(path);
    return a !== undefined && a <= k && (r === undefined || r > k);
  };
  const indexOf = new Map<string, number>();
  for (let i = 0; i <= merges; i++) indexOf.set(mergeSha(i), i);
  const commit = (sha: string, minute: number, parents: string[]) => ({
    sha,
    commit: { message: "m", committer: { date: at(minute) } },
    parents: parents.map((p) => ({ sha: p })),
  });
  /** Commits in (a, b], ordered by commit date like GitHub's compare (oldest first). */
  const range = (a: number, b: number) => {
    const out: { minute: number; c: ReturnType<typeof commit> }[] = [];
    for (let i = a + 1; i <= b; i++) {
      const written = i - lag(i);
      out.push({ minute: written, c: commit(headSha(i), written, [mergeSha(Math.max(0, written - 1))]) });
      out.push({ minute: i, c: commit(mergeSha(i), i, [mergeSha(i - 1), headSha(i)]) });
    }
    return out.sort((x, y) => x.minute - y.minute).map((x) => x.c);
  };
  const filesOf = (a: number, b: number) => {
    const paths = new Set<string>();
    for (let i = a + 1; i <= b; i++) for (const p of changesOf[i]!) paths.add(p);
    const files: { filename: string; status: string }[] = [];
    for (const p of [...paths].sort()) {
      const before = exists(p, a);
      const after = exists(p, b);
      if (before && after) files.push({ filename: p, status: "modified" });
      else if (after) files.push({ filename: p, status: "added" });
      else if (before) files.push({ filename: p, status: "removed" });
    }
    return files;
  };
  /**
   * GitHub's compare: unpaged it lists the NEWEST 250 commits, oldest first; with per_page/page it lists the OLDEST
   * first, and only page 1 carries the files. Files stop at 300 for the whole comparison; `total_commits` at 10,000.
   */
  const compare = (base: string, head: string, paging?: { perPage: number; page: number }) => {
    const a = indexOf.get(base);
    const b = indexOf.get(head);
    if (a === undefined || b === undefined) throw new GitHubError(404, "GET", "/compare", "Not Found");
    if (a === b) return { status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0, commits: [], files: [] };
    if (b < a) {
      return { status: "behind", ahead_by: 0, behind_by: 2 * (a - b), total_commits: 0, commits: [], files: filesOf(b, a).slice(0, 300) };
    }
    const all = range(a, b);
    const commits = paging
      ? all.slice((paging.page - 1) * paging.perPage, paging.page * paging.perPage)
      : all.slice(-250);
    const files = !paging || paging.page === 1 ? filesOf(a, b).slice(0, GITHUB_COMPARE_FILES_CAP) : undefined;
    return { status: "ahead", ahead_by: all.length, behind_by: 0, total_commits: Math.min(all.length, 10_000), commits, files };
  };
  /** The tree's validation entries at main commit `k`. */
  const entryAt = (path: string, k: number): Entry | undefined => (exists(path, k) ? blob(`body of ${path}`) : undefined);
  const treeAt = (k: number) => {
    const files: Record<string, string> = { "keep/keep.md": "keep" };
    for (const p of addedAt.keys()) if (exists(p, k)) files[p] = `body of ${p}`;
    return files;
  };
  return { mergeSha, headSha, indexOf, compare, filesOf, entryAt, treeAt };
}

describe("advanceBaseCheckoutEffect against GitHub's compare ordering (newest 250 unpaged, oldest first paged)", () => {
  /** A GitHub double over `realisticMain` that records every compare and spends the invocation's call budget. */
  function realisticGithub(main: ReturnType<typeof realisticMain>, budget?: number, fail?: (base: string, head: string) => unknown) {
    const compareCalls: { base: string; head: string; extra: number }[] = [];
    let calls = 0;
    const mocked = makeAdvanceGithub({
      compare: (base, head) => {
        calls++;
        const err = fail?.(base, head);
        if (err) throw err;
        return main.compare(base, head);
      },
      entries: (oid, path) => {
        const k = main.indexOf.get(oid);
        return k === undefined ? undefined : main.entryAt(path, k);
      },
    });
    const gh = mocked.gh as unknown as Record<string, unknown>;
    const inner = gh.compareCommits as (b: string, h: string) => Promise<unknown>;
    // Any extra argument would be a paging request: the walk must never send one.
    gh.compareCommits = (b: string, h: string, ...extra: unknown[]) => {
      compareCalls.push({ base: b, head: h, extra: extra.length });
      return inner(b, h);
    };
    if (budget !== undefined) {
      Object.defineProperty(gh, "remaining", { get: () => budget - calls - mocked.graphqlCalls.length });
    }
    return { gh: mocked.gh, compareCalls, graphqlCalls: mocked.graphqlCalls };
  }

  function runAdvance(gh: GitHubClient, checkout: ArchiveCheckout, cached: string, target: string, reasons: string[]) {
    return Effect.runPromise(advanceBaseCheckoutEffect(gh, cached, checkout, target, {
      shouldKeepPath: shouldKeepValidationPath,
      isRateLimitError: isGitHubRateLimitError,
      onFallback: (r) => reasons.push(r),
    }));
  }

  /** The advanced checkout holds exactly main's tree at `k`. */
  function expectTreeAt(main: ReturnType<typeof realisticMain>, res: AdvanceBaseResult, root: string, k: number) {
    const want = main.treeAt(k);
    const got = res.checkout.walk(res.checkout.root, () => true).map((abs) => relative(root, abs)).sort();
    expect(got).toEqual(Object.keys(want).sort());
    for (const [rel, body] of Object.entries(want)) expect(res.checkout.read(join(root, rel))).toBe(body);
  }

  it("is a faithful double: unpaged lists the newest 250 ending at the head, paged lists old PR commits first", () => {
    const main = realisticMain(800);
    const unpaged = main.compare(main.mergeSha(0), main.mergeSha(800)) as { ahead_by: number; commits: { sha: string; parents: { sha: string }[] }[]; files: unknown[] };
    expect(unpaged.ahead_by).toBe(1600);
    expect(unpaged.commits).toHaveLength(250);
    expect(unpaged.commits.at(-1)!.sha).toBe(main.mergeSha(800));
    expect(unpaged.files).toHaveLength(GITHUB_COMPARE_FILES_CAP);
    // The oldest 400 commits of the range are all PR commits written before their merges: no main commit at all, so
    // a walk forward from the base finds nothing to hop to (live, the oldest 500 of a 1,563-commit range held none).
    const paged = main.compare(main.mergeSha(0), main.mergeSha(800), { perPage: 400, page: 1 }) as typeof unpaged;
    expect(paged.commits).toHaveLength(400);
    expect(paged.commits.filter((c) => c.parents.length > 1)).toHaveLength(0);
    expect(paged.files).toHaveLength(GITHUB_COMPARE_FILES_CAP);
    expect((main.compare(main.mergeSha(0), main.mergeSha(800), { perPage: 400, page: 2 }) as typeof unpaged).files).toBeUndefined();
  });

  for (const [what, merges] of [["over 250 commits (800)", 400], ["over 2000 commits (2400)", 1200], ["near the commit cap (3990)", 1995]] as const) {
    it(`advances ${what} in hops within hygiene's 120-call budget, with the exact target tree`, async () => {
      const main = realisticMain(merges);
      const base = buildCheckout(`realistic-${merges}`, main.treeAt(0));
      base.checkout.seal();
      // Hygiene's per-invocation budget is 120; about 10 calls are spent before the base loads.
      const { gh, compareCalls, graphqlCalls } = realisticGithub(main, 110);
      const reasons: string[] = [];
      const res = await runAdvance(gh, base.checkout, main.mergeSha(0), main.mergeSha(merges), reasons);
      expect(reasons).toEqual([]);
      expect(res).toBeDefined();
      expect(res!.commitAsBase).toBe(true);
      expect(res!.hops).toBeGreaterThan(1);
      expect(compareCalls.every((c) => c.extra === 0)).toBe(true);
      expect(compareCalls.length).toBeLessThanOrEqual(BASE_ADVANCE_MAX_COMPARES);
      // Each hop is one try and one remaining-range compare: the farthest commit on the newest 250 lists in full.
      expect(compareCalls).toHaveLength(2 * res!.hops - 1);
      expect(110 - compareCalls.length - graphqlCalls.length).toBeGreaterThanOrEqual(BASE_ADVANCE_CALL_RESERVE);
      expectTreeAt(main, res!, base.root, merges);
      expect(base.checkout.exists(join(base.root, "tasks/TASK-000001.md"))).toBe(false);
    });
  }

  it("advances from a mid-line warm base, and serves a base 800 commits behind as an ephemeral overlay", async () => {
    const main = realisticMain(1000);
    const warm = buildCheckout("realistic-behind", main.treeAt(600));
    warm.checkout.seal();
    const ahead = realisticGithub(main, 110);
    const reasons: string[] = [];
    const res = await runAdvance(ahead.gh, warm.checkout, main.mergeSha(600), main.mergeSha(1000), reasons);
    expect(reasons).toEqual([]);
    expectTreeAt(main, res!, warm.root, 1000);

    const behind = realisticGithub(main, 110);
    const back = await runAdvance(behind.gh, warm.checkout, main.mergeSha(600), main.mergeSha(200), reasons);
    expect(reasons).toEqual([]);
    expect(back!.commitAsBase).toBe(false);
    expect(back!.hops).toBeGreaterThan(1);
    expect(behind.compareCalls.every((c) => c.extra === 0)).toBe(true);
    // The forward compare that found the base behind counts toward the cap too.
    expect(behind.compareCalls.length).toBeLessThanOrEqual(BASE_ADVANCE_MAX_COMPARES);
    expectTreeAt(main, back!, warm.root, 200);
    // The warm checkout still holds main at 600.
    expect(warm.checkout.exists(join(warm.root, "tasks/TASK-000600.md"))).toBe(true);
    expect(warm.checkout.exists(join(warm.root, "tasks/TASK-000201.md"))).toBe(true);
  });

  it("falls back, with no reads, past the commit cap and whenever a compare fails mid-walk", async () => {
    const main = realisticMain(2100);
    const base = buildCheckout("realistic-fail", main.treeAt(0));
    const cases: [string, number, ((b: string, h: string) => unknown) | undefined, string][] = [
      ["past BASE_ADVANCE_MAX_COMMITS", 2100, undefined, "too-many-commits"],
      ["a hop compare errors", 1000, (b, h) => (h === main.mergeSha(1000) && b !== main.mergeSha(0) ? new GitHubError(500, "GET", "/compare", "boom") : undefined), "hop-gap"],
      ["a remaining-range compare errors", 1000, (b, h) => (b === main.mergeSha(0) && h !== main.mergeSha(1000) ? new GitHubError(502, "GET", "/compare", "bad gateway") : undefined), "hop-gap"],
    ];
    expect(2 * 2100).toBeGreaterThan(BASE_ADVANCE_MAX_COMMITS);
    for (const [what, target, fail, reason] of cases) {
      const { gh, graphqlCalls } = realisticGithub(main, 110, fail);
      const reasons: string[] = [];
      expect(await runAdvance(gh, base.checkout, main.mergeSha(0), main.mergeSha(target), reasons), what).toBeUndefined();
      expect(reasons, what).toEqual([reason]);
      expect(graphqlCalls, what).toHaveLength(0);
    }
  });

  it("falls back when the invocation's call budget cannot pay for the reads", async () => {
    const main = realisticMain(1995);
    const base = buildCheckout("realistic-budget", main.treeAt(0));
    // 60 calls left: the hops fit, the 2000-odd reads (40 per call) would cut into the reserve.
    const { gh, graphqlCalls } = realisticGithub(main, 60);
    const reasons: string[] = [];
    expect(await runAdvance(gh, base.checkout, main.mergeSha(0), main.mergeSha(1995), reasons)).toBeUndefined();
    expect(reasons).toEqual(["call-budget"]);
    expect(graphqlCalls).toHaveLength(0);
  });
});
