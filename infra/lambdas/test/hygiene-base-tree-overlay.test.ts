// Base-tree overlay, GraphQL batching/merge files, warm base cache, and transient error/early-skip hygiene paths.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import { loadGovernance } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { OverlayArchiveCheckout, ArchiveCheckout } from "../hygiene/archive-checkout.ts";
import {
  BaseArchiveCache,
  GRAPHQL_HEAD_FILES_BATCH,
  GRAPHQL_HEAD_FILES_MAX,
  HeadTrees,
  MergeResultPendingError,
  StepTimes,
  TreeValidation,
  cleanupLeakedHygieneScratchDirs,
  fullGarbageCollection,
  graphqlHeadFiles,
  graphqlMergeFiles,
  validateMergeTreeEffect,
  type MergeFileOverlay,
  type TrustedConfig,
} from "../hygiene/adapters.ts";
import { makeHygieneHandler, transientHygieneSkipReason, type HygieneConfig } from "../hygiene/main.ts";
import { StaticTokenSource } from "../lib/broker-client.ts";
import { FakeInvoker, StaticSecrets, fakeFetch, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import { GitHubError, RateLimitedError, type GitHubClient } from "../lib/github.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const FIXTURE = join(ROOT, "tests", "fixtures", "content");
const REPO = "shrincsnet/shrincs.review";
const GH = "https://api.github.test";
const API = "https://api.shrincs.test";
const HMAC = "hmac-test";
const MAIN = "f".repeat(40);
const HEAD = "b".repeat(40);
const BASE = "9".repeat(40);
const MERGE1 = "c".repeat(40);
const MERGE2 = "d".repeat(40);

const scratchDirs: string[] = [];
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hygiene-overlay-"));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (scratchDirs.length) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

function walkFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walkFiles(p) : [p];
  });
}

function fixtureFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const abs of walkFiles(FIXTURE)) out[relative(FIXTURE, abs).replaceAll("\\", "/")] = readFileSync(abs, "utf8");
  return out;
}

function makeTarGz(files: Record<string, string>): ReadableStream<Uint8Array> {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512);
    header.write(`repo/${name}`, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  const gz = gzipSync(Buffer.concat(blocks));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(gz));
      controller.close();
    },
  });
}

describe("OverlayArchiveCheckout", () => {
  it("overlays additions, modifications and deletions without mutating the base", () => {
    const root = join(makeScratch(), "base");
    const base = new ArchiveCheckout(root);
    const addBase = (rel: string, text: string) => base.add(join(root, rel), Buffer.from(text, "utf8"));
    addBase("a.md", "a");
    addBase("dir/b.md", "b");
    addBase("dir/sub/c.md", "c");
    addBase("solo/only.md", "only");
    addBase("keep/file.md", "keep");

    const added = new Map<string, Buffer>([
      [join(root, "dir/b.md"), Buffer.from("b2", "utf8")],
      [join(root, "new/deep/d.md"), Buffer.from("d", "utf8")],
      [join(root, "new/top.md"), Buffer.from("top", "utf8")],
    ]);
    const deleted = new Set<string>([
      join(root, "a.md"),
      join(root, "solo/only.md"),
      join(root, "dir/sub/c.md"),
    ]);
    const overlay = new OverlayArchiveCheckout(base, added, deleted);

    expect(overlay.root).toBe(root);
    expect(overlay.exists(join(root, "new"))).toBe(true);
    expect(overlay.exists(join(root, "new/deep"))).toBe(true);
    expect(overlay.exists(join(root, "new/deep/d.md"))).toBe(true);
    expect(overlay.exists(join(root, "solo"))).toBe(false);
    expect(overlay.exists(join(root, "solo"))).toBe(false);
    expect(overlay.exists(join(root, "a.md"))).toBe(false);
    expect(overlay.exists(join(root, "dir/sub"))).toBe(false);
    expect(overlay.exists(join(root, "dir/sub/c.md"))).toBe(false);

    expect(overlay.read(join(root, "dir/b.md"))).toBe("b2");
    expect(overlay.readBytes(join(root, "new/deep/d.md")).toString("utf8")).toBe("d");
    expect(overlay.read(join(root, "keep/file.md"))).toBe("keep");
    expect(() => overlay.read(join(root, "a.md"))).toThrow("expected file");
    expect(() => overlay.readBytes(join(root, "solo/only.md"))).toThrow("expected file");

    expect(overlay.list(join(root, "new")).sort()).toEqual(["deep", "top.md"]);
    expect(overlay.list(join(root, "solo"))).toEqual([]);
    expect(overlay.list(join(root, "dir")).sort()).toEqual(["b.md"]);
    expect(overlay.walk(root, () => true)).toEqual([
      join(root, "dir/b.md"),
      join(root, "keep/file.md"),
      join(root, "new/deep/d.md"),
      join(root, "new/top.md"),
    ]);
    expect(overlay.walk(join(root, "new"), (p) => p.endsWith(".md"))).toEqual([
      join(root, "new/deep/d.md"),
      join(root, "new/top.md"),
    ]);

    // Base checkout is untouched and immutable.
    expect(base.root).toBe(root);
    expect(base.exists(join(root, "a.md"))).toBe(true);
    expect(base.read(join(root, "a.md"))).toBe("a");
    expect(base.exists(join(root, "solo"))).toBe(true);
    expect(base.walk(root, () => true)).toHaveLength(5);
  });

  it("handles file-to-directory replacement, directory-to-file replacement, and deleted directory trees", () => {
    const root = join(makeScratch(), "base-typechange");
    const base = new ArchiveCheckout(root);
    const addBase = (rel: string, text: string) => base.add(join(root, rel), Buffer.from(text, "utf8"));
    addBase("a", "old-file-a");
    addBase("d/old.md", "old-in-dir");
    addBase("gone/sub/leaf.md", "leaf");
    addBase("stay.md", "stay");

    const added = new Map<string, Buffer>([
      [join(root, "a/b.md"), Buffer.from("new-child", "utf8")],
      [join(root, "d"), Buffer.from("now-a-file", "utf8")],
    ]);
    const deleted = new Set<string>([
      join(root, "a"),
      join(root, "d/old.md"),
      join(root, "gone"),
    ]);
    const overlay = new OverlayArchiveCheckout(base, added, deleted);

    // File -> directory replacement
    expect(overlay.exists(join(root, "a"))).toBe(true);
    expect(overlay.exists(join(root, "a/b.md"))).toBe(true);
    expect(overlay.read(join(root, "a/b.md"))).toBe("new-child");
    expect(() => overlay.read(join(root, "a"))).toThrow("expected file");
    expect(overlay.list(join(root, "a"))).toEqual(["b.md"]);

    // Directory -> file replacement
    expect(overlay.exists(join(root, "d"))).toBe(true);
    expect(overlay.read(join(root, "d"))).toBe("now-a-file");
    expect(overlay.exists(join(root, "d/old.md"))).toBe(false);
    expect(() => overlay.read(join(root, "d/old.md"))).toThrow("expected file");
    expect(() => overlay.list(join(root, "d"))).toThrow("expected directory");

    // Deleted directory hides all descendants
    expect(overlay.exists(join(root, "gone"))).toBe(false);
    expect(overlay.exists(join(root, "gone/sub"))).toBe(false);
    expect(overlay.exists(join(root, "gone/sub/leaf.md"))).toBe(false);
    expect(() => overlay.read(join(root, "gone/sub/leaf.md"))).toThrow("expected file");
    expect(overlay.list(join(root, "gone"))).toEqual([]);

    expect(overlay.walk(root, () => true)).toEqual([
      join(root, "a/b.md"),
      join(root, "d"),
      join(root, "stay.md"),
    ]);
  });
});

type Entry = { mode: number; object: { byteSize: number; isBinary: boolean | null; isTruncated: boolean; text: string | null } | null } | null;
const blob = (text: string, mode = 0o100644): Entry => ({
  mode,
  object: { byteSize: Buffer.byteLength(text, "utf8"), isBinary: false, isTruncated: false, text },
});

describe("GraphQL file batching and merge files", () => {
  effectIt.effect("chunks >20 head paths into sequential batches of at most GRAPHQL_HEAD_FILES_BATCH", () =>
    Effect.gen(function* () {
      const calls: { query: string; variables: Record<string, unknown> }[] = [];
      const gh = {
        repo: REPO,
        graphqlEffect: (query: string, variables: Record<string, unknown> = {}) => {
          calls.push({ query, variables });
          const object: Record<string, Entry> = {};
          for (let i = 0; ; i++) {
            const p = variables[`p${i}`];
            if (typeof p !== "string") break;
            object[`f${i}`] = blob(`content:${p}`);
          }
          return Effect.succeed({ repository: { object } });
        },
      } as unknown as Pick<GitHubClient, "graphqlEffect" | "repo">;
      const paths = Array.from({ length: 25 }, (_, i) => `findings/FND-${String(i + 1).padStart(6, "0")}/finding.md`);
      const got = yield* graphqlHeadFiles(gh, HEAD, paths);
      expect(calls).toHaveLength(2);
      expect(GRAPHQL_HEAD_FILES_MAX).toBe(60);
      expect(GRAPHQL_HEAD_FILES_BATCH).toBe(20);
      expect(Object.keys(calls[0]!.variables).filter((k) => /^p\d+$/.test(k))).toHaveLength(20);
      expect(Object.keys(calls[1]!.variables).filter((k) => /^p\d+$/.test(k))).toHaveLength(5);
      expect(got?.size).toBe(25);
      expect(got?.get(paths[24]!)?.bytes.toString("utf8")).toBe(`content:${paths[24]}`);
    }));

  effectIt.effect("graphqlMergeFiles chunks batches and distinguishes deletions from exact blobs", () =>
    Effect.gen(function* () {
      const calls: { variables: Record<string, unknown> }[] = [];
      const entries = new Map<string, Entry>();
      const paths = Array.from({ length: 25 }, (_, i) => `tasks/TASK-${String(i + 1).padStart(6, "0")}.md`);
      for (const p of paths) entries.set(p, blob(`file:${p}`));
      entries.set(paths[3]!, null); // deleted in the merge commit
      const gh = {
        repo: REPO,
        graphqlEffect: (_query: string, variables: Record<string, unknown> = {}) => {
          calls.push({ variables });
          const object: Record<string, Entry> = {};
          for (let i = 0; ; i++) {
            const p = variables[`p${i}`];
            if (typeof p !== "string") break;
            object[`f${i}`] = entries.get(p) ?? null;
          }
          return Effect.succeed({ repository: { object } });
        },
      } as unknown as Pick<GitHubClient, "graphqlEffect" | "repo">;
      const got: MergeFileOverlay | undefined = yield* graphqlMergeFiles(gh, MERGE1, paths);
      expect(calls).toHaveLength(2);
      expect(got?.addedOrModified.size).toBe(24);
      expect(got?.deleted).toEqual(new Set([paths[3]!]));
      expect(got?.addedOrModified.get(paths[24]!)?.toString("utf8")).toBe(`file:${paths[24]}`);

      // Binary/truncated/non-regular/size-mismatched entries fall back (undefined).
      const rejects: [string, Entry][] = [
        ["a binary blob", { mode: 0o100644, object: { byteSize: 3, isBinary: true, isTruncated: false, text: null } }],
        ["a truncated blob", { mode: 0o100644, object: { byteSize: 3, isBinary: false, isTruncated: true, text: "abc" } }],
        ["a symlink", blob("target", 0o120000)],
        ["mismatched bytes", { mode: 0o100644, object: { byteSize: 4, isBinary: false, isTruncated: false, text: "abc" } }],
        ["a replacement character", blob("bad \uFFFD")],
      ];
      for (const [what, entry] of rejects) {
        const badGh = {
          repo: REPO,
          graphqlEffect: () => Effect.succeed({ repository: { object: { f0: entry } } }),
        } as unknown as Pick<GitHubClient, "graphqlEffect" | "repo">;
        expect(yield* graphqlMergeFiles(badGh, MERGE1, ["a.md"]), what).toBeUndefined();
      }
    }));

  effectIt.effect("graphqlMergeFiles lets rate limits (including GraphQL RATE_LIMITED) propagate", () =>
    Effect.gen(function* () {
      const gh = {
        repo: REPO,
        graphqlEffect: () => Effect.fail(new RateLimitedError(60_000)),
      } as unknown as Pick<GitHubClient, "graphqlEffect" | "repo">;
      const err = yield* Effect.flip(graphqlMergeFiles(gh, MERGE1, ["a.md"]));
      expect(err).toBeInstanceOf(RateLimitedError);

      const gqlRl = new GitHubError(200, "POST", "/graphql", "RATE_LIMITED", "RATE_LIMITED");
      const gh2 = {
        repo: REPO,
        graphqlEffect: () => Effect.fail(gqlRl),
      } as unknown as Pick<GitHubClient, "graphqlEffect" | "repo">;
      const err2 = yield* Effect.flip(graphqlMergeFiles(gh2, MERGE1, ["a.md"]));
      expect(err2).toBe(gqlRl);
    }));
});

function makeTrusted(): TrustedConfig {
  return { sha: MAIN, policy: loadPolicy(ROOT), governance: loadGovernance(ROOT) };
}

function makeOverlayGithub(opts: {
  merges: Record<number, { mergeSha: string; headSha: string; baseSha: string }>;
  entriesFor: (oid: string, path: string) => Entry;
  archives: Record<string, Record<string, string>>;
}) {
  const downloads: string[] = [];
  const graphqlCalls: { oid: string; paths: string[] }[] = [];
  const gh = {
    repo: REPO,
    async getPr(number: number) {
      const m = opts.merges[number]!;
      return {
        number,
        state: "open",
        title: "t",
        body: "",
        changed_files: 1,
        user: { id: 42, login: "alice" },
        head: { sha: m.headSha, ref: "t/TASK-000001/5/FND-000005", repo: { full_name: REPO } },
        base: { sha: m.baseSha, ref: "main" },
        labels: [],
        mergeable: true,
        merge_commit_sha: m.mergeSha,
      };
    },
    async getCommitParents(sha: string) {
      const m = Object.values(opts.merges).find((x) => x.mergeSha === sha);
      return m ? [m.baseSha, m.headSha] : [];
    },
    async downloadArchive(sha: string) {
      downloads.push(sha);
      const files = opts.archives[sha];
      if (!files) throw new Error(`unexpected archive download ${sha}`);
      return { body: makeTarGz(files) };
    },
    graphqlEffect(_query: string, variables: Record<string, unknown> = {}) {
      const oid = String(variables.oid);
      const paths: string[] = [];
      for (let i = 0; ; i++) {
        const p = variables[`p${i}`];
        if (typeof p !== "string") break;
        paths.push(p);
      }
      graphqlCalls.push({ oid, paths });
      const object: Record<string, Entry> = {};
      paths.forEach((p, i) => { object[`f${i}`] = opts.entriesFor(oid, p); });
      return Effect.succeed({ repository: { object } });
    },
  } as unknown as GitHubClient;
  return { gh, downloads, graphqlCalls };
}

describe("validateMergeTreeEffect base-tree overlay", () => {
  it("reuses one warm base checkout across two PRs and validates changed files via GraphQL", async () => {
    const base = fixtureFiles();
    const brokenFinding = "this file has no front matter\n";
    const brokenTask = "not a task record\n";
    const trusted = makeTrusted();
    const { gh, downloads, graphqlCalls } = makeOverlayGithub({
      merges: {
        5: { mergeSha: MERGE1, headSha: HEAD, baseSha: BASE },
        6: { mergeSha: MERGE2, headSha: "e".repeat(40), baseSha: BASE },
      },
      entriesFor: (oid, path) => {
        if (oid === MERGE1 && path === "findings/FND-000005/finding.md") return blob(brokenFinding);
        if (oid === MERGE2 && path === "tasks/TASK-000001.md") return blob(brokenTask);
        return null;
      },
      // Only the base commit archive may be downloaded; any merge-commit download fails the test.
      archives: { [BASE]: base },
    });
    const scratch = makeScratch();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees(gh, scratch, undefined, times);
    const memo = new TreeValidation(32, () => "2026-12-20", scratch);
    try {
      const paths1 = ["findings/FND-000005/finding.md"];
      const issues1 = await Effect.runPromise(validateMergeTreeEffect(gh, trees, trusted, { number: 5, head_sha: HEAD }, paths1, { memo }));
      expect(issues1.some((i) => i.path === paths1[0] && i.rule === "schema.front-matter")).toBe(true);

      const paths2 = ["tasks/TASK-000001.md"];
      const issues2 = await Effect.runPromise(validateMergeTreeEffect(gh, trees, trusted, { number: 6, head_sha: "e".repeat(40) }, paths2, { memo }));
      expect(issues2.some((i) => i.path === paths2[0] && i.rule === "schema.front-matter")).toBe(true);

      expect(downloads).toEqual([BASE]);
      expect(graphqlCalls.map((c) => c.oid)).toEqual([MERGE1, MERGE2]);
      expect(times.report().base_tree_overlay).toBe(2);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it.each([
    ["binary", { mode: 0o100644, object: { byteSize: 3, isBinary: true, isTruncated: false, text: null } } as Entry],
    ["truncated", { mode: 0o100644, object: { byteSize: 3, isBinary: false, isTruncated: true, text: "abc" } } as Entry],
  ])("falls back to the merge tarball on a %s GraphQL entry", async (_what, entry) => {
    const base = fixtureFiles();
    const merged = { ...base, "findings/FND-000005/finding.md": "merge content without front matter\n" };
    const trusted = makeTrusted();
    const { gh, downloads } = makeOverlayGithub({
      merges: { 5: { mergeSha: MERGE1, headSha: HEAD, baseSha: BASE } },
      entriesFor: () => entry,
      archives: { [MERGE1]: merged },
    });
    const scratch = makeScratch();
    const trees = new HeadTrees(gh, scratch);
    const memo = new TreeValidation(32, () => "2026-12-20", scratch);
    try {
      const paths = ["findings/FND-000005/finding.md"];
      const issues = await Effect.runPromise(validateMergeTreeEffect(gh, trees, trusted, { number: 5, head_sha: HEAD }, paths, { memo }));
      expect(issues.some((i) => i.path === paths[0] && i.rule === "schema.front-matter")).toBe(true);
      expect(downloads).toEqual([MERGE1]);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("queries overlayPaths including deletions/renames and skips overlay when filesIncomplete is true", async () => {
    const base = fixtureFiles();
    const trusted = makeTrusted();
    const deletedPath = "tasks/TASK-000001.md";
    const addedPath = "findings/FND-000005/finding.md";
    const { gh, downloads, graphqlCalls } = makeOverlayGithub({
      merges: {
        5: { mergeSha: MERGE1, headSha: HEAD, baseSha: BASE },
        6: { mergeSha: MERGE2, headSha: "e".repeat(40), baseSha: BASE },
      },
      entriesFor: (oid, path) => {
        if (oid === MERGE1 && path === deletedPath) return null;
        if (oid === MERGE1 && path === addedPath) return blob("broken finding\n");
        return null;
      },
      archives: {
        [BASE]: base,
        [MERGE2]: { ...base, [addedPath]: "broken finding\n" },
      },
    });
    const scratch = makeScratch();
    const trees = new HeadTrees(gh, scratch);
    const memo = new TreeValidation(32, () => "2026-12-20", scratch);
    try {
      const issues = await Effect.runPromise(
        validateMergeTreeEffect(gh, trees, trusted, { number: 5, head_sha: HEAD }, [addedPath], {
          memo,
          overlayPaths: [addedPath, deletedPath],
          filesIncomplete: false,
        }),
      );
      expect(issues.some((i) => i.path === addedPath && i.rule === "schema.front-matter")).toBe(true);
      expect(graphqlCalls).toEqual([{ oid: MERGE1, paths: [addedPath, deletedPath] }]);
      expect(downloads).toEqual([BASE]);

      // When filesIncomplete is true, overlay must be bypassed in favor of the merge tarball.
      await Effect.runPromise(
        validateMergeTreeEffect(gh, trees, trusted, { number: 6, head_sha: "e".repeat(40) }, [addedPath], {
          memo,
          overlayPaths: [addedPath],
          filesIncomplete: true,
        }),
      );
      expect(downloads).toEqual([BASE, MERGE2]);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("drops the warm base before a full merge-tree tarball loads beside it", async () => {
    // 2026-12-26: a warm container (6-8 GB base) that then loaded a whole tree hit Runtime.OutOfMemory at 10 GB,
    // 108 times an hour.
    const base = fixtureFiles();
    const addedPath = "findings/FND-000005/finding.md";
    const trusted = makeTrusted();
    const { gh, downloads } = makeOverlayGithub({
      merges: {
        5: { mergeSha: MERGE1, headSha: HEAD, baseSha: BASE },
        6: { mergeSha: MERGE2, headSha: "e".repeat(40), baseSha: BASE },
      },
      entriesFor: (oid, path) => (oid === MERGE1 && path === addedPath ? blob("broken finding\n") : null),
      archives: { [BASE]: base, [MERGE2]: { ...base, [addedPath]: "broken finding\n" } },
    });
    const scratch = makeScratch();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees(gh, scratch, undefined, times);
    const memo = new TreeValidation(32, () => "2026-12-20", scratch);
    const warmAtDownload: (string | undefined)[] = [];
    const download = gh.downloadArchive.bind(gh);
    (gh as { downloadArchive: typeof gh.downloadArchive }).downloadArchive = (sha, ...rest) => {
      warmAtDownload.push(memo.baseArchives.sha);
      return download(sha, ...rest);
    };
    try {
      await Effect.runPromise(validateMergeTreeEffect(gh, trees, trusted, { number: 5, head_sha: HEAD }, [addedPath], { memo }));
      expect(memo.baseArchives.sha).toBe(BASE);
      const warmRoot = memo.baseArchives.activeRoot!;
      const issues = await Effect.runPromise(
        validateMergeTreeEffect(gh, trees, trusted, { number: 6, head_sha: "e".repeat(40) }, [addedPath], {
          memo,
          filesIncomplete: true,
        }),
      );
      expect(issues.some((i) => i.path === addedPath && i.rule === "schema.front-matter")).toBe(true);
      expect(downloads).toEqual([BASE, MERGE2]);
      expect(warmAtDownload).toEqual([undefined, undefined]);
      expect(existsSync(warmRoot)).toBe(false);
      expect(times.report().base_released).toBe(1);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("BaseArchiveCache does not repopulate after close and cleanupLeakedHygieneScratchDirs sweeps stale base-* dirs", async () => {
    const scratch = makeScratch();
    const cache = new BaseArchiveCache();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fakeRoot = join(scratch, "base-inflight-1");
    mkdirSync(fakeRoot, { recursive: true });
    const fakeTrees = {
      loadBaseCheckoutEffect: () => Effect.tryPromise({
        try: async () => {
          await gate;
          return new ArchiveCheckout(fakeRoot);
        },
        catch: (e) => e,
      }),
    } as unknown as HeadTrees;
    const pending = Effect.runPromise(cache.loadEffect(fakeTrees, BASE));
    cache.close();
    release();
    await pending;
    expect(cache.sha).toBeUndefined();
    expect(existsSync(fakeRoot)).toBe(false);

    const staleBase = join(scratch, "base-stale-1");
    const keepBase = join(scratch, "base-active-2");
    mkdirSync(staleBase, { recursive: true });
    mkdirSync(keepBase, { recursive: true });
    expect(cleanupLeakedHygieneScratchDirs(scratch, new Set([keepBase]))).toBe(1);
    expect(existsSync(staleBase)).toBe(false);
    expect(existsSync(keepBase)).toBe(true);
  });

  it("BaseArchiveCache collects the dropped base before a full reload or a release lets a new tree load", async () => {
    // 2026-12-26: warm containers that dropped their base still peaked at 10 GB on the next full load (8 GB fresh).
    const scratch = makeScratch();
    const order: string[] = [];
    const cache = new BaseArchiveCache(() => {
      order.push(`gc:cached=${cache.sha ?? "none"}`);
      return true;
    });
    const fakeTrees = {
      times: new StepTimes(() => 0),
      loadBaseCheckoutEffect: (sha: string) => Effect.sync(() => {
        order.push(`load:${sha.slice(0, 1)}`);
        const root = join(scratch, `base-${sha.slice(0, 4)}`);
        mkdirSync(root, { recursive: true });
        return new ArchiveCheckout(root);
      }),
    } as unknown as HeadTrees;
    try {
      await Effect.runPromise(cache.loadEffect(fakeTrees, BASE));
      await Effect.runPromise(cache.loadEffect(fakeTrees, MAIN));
      expect(order).toEqual([`load:${BASE[0]}`, "gc:cached=none", `load:${MAIN[0]}`]);
      const times = new StepTimes(() => 0);
      expect(await cache.release(times)).toBe(true);
      expect(order.at(-1)).toBe("gc:cached=none");
      expect(times.noted("base_reclaim_rss_mb")).toMatch(/^\d+->\d+$/);
      expect(await cache.release()).toBe(false);
      expect(order.filter((s) => s.startsWith("gc"))).toHaveLength(2);
    } finally {
      cache.close();
    }
  });

  it("fullGarbageCollection runs a real collection without launch flags", () => {
    expect(fullGarbageCollection()).toBe(true);
    expect(fullGarbageCollection()).toBe(true);
  });

  it("BaseArchiveCache releases the previous base before a full reload builds the next one", async () => {
    // Holding the old base until the new one was built kept two full trees live: 41 OOMs at 10 GB in 6 h (2026-12-24/25).
    const scratch = makeScratch();
    const cache = new BaseArchiveCache();
    const seen: { sha: string; cached: string | undefined; current: boolean; oldRootExists: boolean }[] = [];
    const roots: string[] = [];
    const fakeTrees = {
      loadBaseCheckoutEffect: (sha: string) => Effect.sync(() => {
        seen.push({ sha, cached: cache.sha, current: cache.current() !== undefined, oldRootExists: roots.some((r) => existsSync(r)) });
        const root = join(scratch, `base-${sha.slice(0, 4)}`);
        mkdirSync(root, { recursive: true });
        roots.push(root);
        return new ArchiveCheckout(root);
      }),
    } as unknown as HeadTrees;
    try {
      await Effect.runPromise(cache.loadEffect(fakeTrees, BASE));
      expect(cache.sha).toBe(BASE);
      await Effect.runPromise(cache.loadEffect(fakeTrees, MAIN));
      expect(seen).toEqual([
        { sha: BASE, cached: undefined, current: false, oldRootExists: false },
        { sha: MAIN, cached: undefined, current: false, oldRootExists: false },
      ]);
      expect(cache.sha).toBe(MAIN);
      expect(cache.activeRoot).toBe(roots[1]);
      // A repeat load of the warm SHA is still a hit and builds nothing.
      await Effect.runPromise(cache.loadEffect(fakeTrees, MAIN));
      expect(seen).toHaveLength(2);
    } finally {
      cache.close();
    }
  });
});

// ---------------------------------------------------------------- main.ts transient errors and early skips

const handlerEnv = {
  CONTENT_REPO: REPO,
  TASK_API_BASE: API,
  INTERNAL_HMAC_SECRET_ARN: "arn:hmac",
  BROKER_FUNCTION_NAME: "shrincs-review-broker-hygiene",
  AWS_REGION: "us-east-1",
  GITHUB_API_BASE: GH,
};
const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function trustedRoutes(r: FakeRequest): Response | undefined {
  if (r.url.origin !== GH) return undefined;
  if (r.headers.authorization !== "Bearer ghs_test") return jsonResponse({ message: "Bad credentials" }, 401);
  const p = r.url.pathname.replace(`/repos/${REPO}`, "");
  if (p === "/git/ref/heads/main") return jsonResponse({ object: { sha: MAIN } });
  const dir = /^\/contents\/(policy|governance)$/.exec(p);
  if (dir && r.url.searchParams.get("ref") === MAIN) {
    const files = readdirSync(join(ROOT, dir[1]!))
      .filter((name) => /^[a-z0-9-]+\.ya?ml$/.test(name))
      .map((name) => ({ name, path: `${dir[1]}/${name}`, type: "file", size: 1, sha: "a".repeat(40) }));
    return jsonResponse(files);
  }
  const file = /^\/contents\/((?:policy|governance)\/[a-z0-9-]+\.ya?ml)$/.exec(p);
  if (file) {
    return new Response(readFileSync(join(ROOT, file[1]!), "utf8"), {
      headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" },
    });
  }
  return undefined;
}

type PullMode = "merge-pending" | "rate-limited" | "503" | "422" | "401" | "500";

function makeTransientHandler(mode: PullMode) {
  const fetch = fakeFetch((r: FakeRequest): Response | undefined => {
    const trusted = trustedRoutes(r);
    if (trusted) return trusted;
    if (r.url.origin === API) {
      if (r.url.pathname === "/api/v1/snapshot" || r.url.pathname === "/internal/people") {
        return jsonResponse({ people: [{ id: 42, login: "alice", tier: "T1" }] });
      }
      if (r.url.pathname === "/internal/designations") return jsonResponse({ designations: [] });
      return undefined;
    }
    if (r.url.origin !== GH) return undefined;
    const p = r.url.pathname.replace(`/repos/${REPO}`, "");
    if (p === "/pulls/5" && r.method === "GET") {
      if (mode === "rate-limited") {
        return new Response(JSON.stringify({ message: "rate limited" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "3600" },
        });
      }
      if (mode === "503") return jsonResponse({ message: "unavailable" }, 503);
      if (mode === "422") return jsonResponse({ message: "Sorry, this diff is taking too long to generate." }, 422);
      if (mode === "401") return jsonResponse({ message: "Bad credentials" }, 401);
      if (mode === "500") return jsonResponse({ message: "boom" }, 500);
      return jsonResponse({
        number: 5, node_id: "PR_5", state: "open", title: "infra: x", body: "", changed_files: 0,
        user: { id: 42, login: "alice" },
        head: { sha: HEAD, ref: "m/fix-x", repo: { full_name: REPO } },
        base: { sha: MAIN, ref: "main" },
        labels: [], mergeable: null, merge_commit_sha: null,
      });
    }
    if (p === "/pulls/5/commits") return jsonResponse([]);
    if (p === "/pulls/5/files") return jsonResponse([]);
    if (p === "/pulls/5/reviews") return jsonResponse([]);
    return undefined;
  });
  const scratchDir = makeScratch();
  const h = makeHygieneHandler(handlerEnv as HygieneConfig, {
    secrets: new StaticSecrets({ "arn:hmac": HMAC }),
    invoker: new FakeInvoker(),
    tokens: new StaticTokenSource("ghs_test"),
    fetch,
    sleep: async () => {},
    scratchDir,
    logger: quiet,
  });
  return { h, fetch, scratchDir };
}

const prOpened = (): NormalizedEvent => ({
  kind: "pull_request.opened",
  delivery: "d-transient",
  repo: REPO,
  sender: { id: 42, login: "alice" },
  pr: {
    number: 5, head_sha: HEAD, base_ref: "main", head_ref: "m/fix-x", head_repo: REPO,
    title: "infra: x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null,
  },
});

describe("main transient error clean acks and early skips", () => {
  it.each([
    ["merge-pending", "merge-pending"],
    ["rate-limited", "rate-limited"],
    ["503", "github-5xx"],
    ["500", "github-5xx"],
    ["422", "diff-timeout"],
  ] as const)("cleanly acknowledges %s without retrying", async (mode, skipped) => {
    const { h } = makeTransientHandler(mode);
    await expect(h(prOpened())).resolves.toMatchObject({ evaluated: [], closed: [], intake: [], skipped });
  });

  it.each(["401"] as const)("still fails on non-transient %s", async (mode) => {
    const { h } = makeTransientHandler(mode);
    await expect(h(prOpened())).rejects.toBeInstanceOf(GitHubError);
  });

  it("classifies transient errors and preserves auth/unknown failures", () => {
    expect(transientHygieneSkipReason(new MergeResultPendingError(5))).toBe("merge-pending");
    expect(transientHygieneSkipReason(new Error("hygiene: PR head changed during evaluation"))).toBe("head-changed");
    expect(transientHygieneSkipReason(new RateLimitedError(60_000))).toBe("rate-limited");
    expect(transientHygieneSkipReason(new GitHubError(200, "POST", "/graphql", "RATE_LIMITED", "RATE_LIMITED"))).toBe("rate-limited");
    expect(transientHygieneSkipReason(new GitHubError(429, "GET", "/pulls/5", "rate limited"))).toBe("rate-limited");
    expect(transientHygieneSkipReason(new GitHubError(403, "GET", "/pulls/5", "reader refused"))).toBe("rate-limited");
    expect(transientHygieneSkipReason(new GitHubError(503, "GET", "/pulls/5", "unavailable"))).toBe("github-5xx");
    expect(transientHygieneSkipReason(new GitHubError(422, "GET", "/pulls/5/files", "Sorry, this diff is taking too long to generate."))).toBe("diff-timeout");
    expect(transientHygieneSkipReason(new GitHubError(401, "GET", "/pulls/5", "Bad credentials"))).toBeUndefined();
    // 2026-12-24/25: 123 x 500 on POST /check-runs in 6 h were dropped as hygiene.failed.
    expect(transientHygieneSkipReason(new GitHubError(500, "POST", "/check-runs", "boom"))).toBe("github-5xx");
    expect(transientHygieneSkipReason(new GitHubError(404, "POST", "/check-runs", "Not Found"))).toBeUndefined();
    expect(transientHygieneSkipReason(new GitHubError(501, "GET", "/pulls/5", "not implemented"))).toBeUndefined();
  });

  it("skips workflow_run without checkpoint before scratch cleanup or any GitHub call", async () => {
    const { h, fetch, scratchDir } = makeTransientHandler("merge-pending");
    // A leaked validation dir that runNormalizedEventEffect's cleanup would remove.
    const leaked = join(scratchDir, "tree-leaked-old");
    mkdirSync(leaked, { recursive: true });
    const event: NormalizedEvent = {
      kind: "workflow_run.completed",
      delivery: "d-workflow",
      repo: REPO,
      sender: { id: null, login: null },
      workflow_run: {
        id: 1, path: ".github/workflows/ci.yml", head_branch: "main", head_sha: HEAD,
        event: "push", status: "completed", conclusion: "success",
      },
    };
    await expect(h(event)).resolves.toEqual({ evaluated: [], closed: [], intake: [] });
    expect(existsSync(leaked)).toBe(true);
    expect(fetch.requests).toHaveLength(0);
  });
});
