// Effect-level tests for hygiene/adapters.ts Effect.fn workflows: scoped cleanup, TestClock schedules,
// bounded concurrency, interruption safety, and exact error identity preservation.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import type { Designation } from "../../../checker/src/auto-review.ts";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { ArchiveCheckout } from "../hygiene/archive-checkout.ts";
import {
  BaseArchiveCache,
  DesignationsCache,
  DOWNLOAD_RETRY_DELAYS_MS,
  HeadTrees,
  LEASE_RETRY_WAITS_MS,
  downloadArchiveWithRetryEffect,
  MergeResultPendingError,
  POST_NETWORK_RETRIES,
  PeopleCache,
  PersonNotFoundError,
  StepTimes,
  TreeValidation,
  TrustedConfigLoader,
  VALIDATION_ARCHIVE_BYTE_LIMIT,
  cleanupLeakedHygieneScratchDirs,
  designationsKey,
  makeGithubPort,
  makeTaskApiPort,
  postCheckRunEffect,
  resolveMergeResultEffect,
  shouldKeepValidationPath,
  validateHeadTreeEffect,
  validateMergeTreeEffect,
  type TrustedConfig,
} from "../hygiene/adapters.ts";
import { makeLogger } from "../lib/env.ts";
import { BudgetExhaustedError, GitHubError, RateLimitedError, type GitHubClient } from "../lib/github.ts";
import { TaskApiError, type TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const FIXTURE = join(ROOT, "tests", "fixtures", "content");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGE = "c".repeat(40);
const GROUP = "d".repeat(40);

const scratchDirs: string[] = [];
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hygiene-adapters-effect-"));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (scratchDirs.length) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTrusted(): TrustedConfig {
  return { sha: "f".repeat(40), policy: loadPolicy(ROOT), governance: loadGovernance(ROOT) };
}

/** Builds a minimal valid tar.gz archive in memory for HeadTrees tests. */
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

describe("TrustedConfigLoader.loadEffect", () => {
  function fakeRepoGithub(options: { failOnPath?: string; failError?: Error; blockOnFile?: () => Promise<void> } = {}) {
    let active = 0;
    let maxActive = 0;
    const gh = {
      async getBranchSha() { return HEAD; },
      async listDir(_ref: string, dir: string) {
        return readdirSync(join(ROOT, dir), { withFileTypes: true })
          .filter((e) => e.isFile() && /^[a-z0-9-]+\.ya?ml$/.test(e.name))
          .map((e) => ({
            name: e.name,
            path: `${dir}/${e.name}`,
            type: "file",
            size: 1,
            sha: `${dir}/${e.name}`.length.toString(16).padStart(40, "0"),
          }));
      },
      async getFileContent(_ref: string, path: string) {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (options.blockOnFile) await options.blockOnFile();
          if (options.failOnPath && path === options.failOnPath) {
            if (options.failError) throw options.failError;
            return undefined;
          }
          return readFileSync(join(ROOT, path), "utf8");
        } finally {
          active--;
        }
      },
    } as unknown as GitHubClient;
    return { gh, maxActive: () => maxActive };
  }

  it("bounds file-read concurrency to 6 and removes its scratch directory on success", async () => {
    const scratch = makeScratch();
    const fake = fakeRepoGithub({
      blockOnFile: () => new Promise((resolve) => setTimeout(resolve, 2)),
    });
    const loader = new TrustedConfigLoader("main", 60_000, Date.now, scratch);

    const cfg = await Effect.runPromise(loader.loadEffect(fake.gh));
    expect(cfg.sha).toBe(HEAD);
    expect(fake.maxActive()).toBeGreaterThan(1);
    expect(fake.maxActive()).toBeLessThanOrEqual(6);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("cleans up its scratch directory on failure and preserves exact error identity", async () => {
    const scratch = makeScratch();
    const boom = new Error("trusted file read exploded");
    const fake = fakeRepoGithub({ failOnPath: "governance/maintainers.yaml", failError: boom });
    const loader = new TrustedConfigLoader("main", 60_000, Date.now, scratch);

    const exit = await Effect.runPromise(Effect.exit(loader.loadEffect(fake.gh)));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBe(boom);
    }
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("cleans up its scratch directory when interrupted mid-download", async () => {
    const scratch = makeScratch();
    let releaseBlocked!: () => void;
    let started!: () => void;
    const fileStarted = new Promise<void>((resolve) => { started = resolve; });
    const fileGate = new Promise<void>((resolve) => { releaseBlocked = resolve; });
    const fake = fakeRepoGithub({
      blockOnFile: async () => {
        started();
        await fileGate;
      },
    });
    const loader = new TrustedConfigLoader("main", 60_000, Date.now, scratch);

    await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(loader.loadEffect(fake.gh));
      yield* Effect.promise(() => fileStarted);
      expect(readdirSync(scratch).length).toBe(1);
      yield* Fiber.interrupt(fiber);
      expect(readdirSync(scratch)).toEqual([]);
    }));
    releaseBlocked();
  });
});

describe("StepTimes.timeEffect", () => {
  it.effect("records elapsed duration on success, typed failure, and interruption", () => Effect.gen(function* () {
    let now = 100;
    const times = new StepTimes(() => now);

    const ok = yield* times.timeEffect("ok", Effect.sync(() => {
      now += 15;
      return "done";
    }));
    expect(ok).toBe("done");

    const boom = new Error("step failed");
    const failExit = yield* Effect.exit(times.timeEffect("fail", Effect.suspend(() => {
      now += 25;
      return Effect.fail(boom);
    })));
    expect(Exit.isFailure(failExit)).toBe(true);
    if (Exit.isFailure(failExit)) expect(Cause.squash(failExit.cause)).toBe(boom);

    const fiber = yield* Effect.forkChild(times.timeEffect("interrupted", Effect.sleep(5_000)));
    yield* Effect.yieldNow;
    now += 30;
    yield* Fiber.interrupt(fiber);

    expect(times.report()).toEqual({ ok: 15, fail: 25, interrupted: 30, total: 70 });
  }));
});

describe("BaseArchiveCache full-reload timing", () => {
  it("times the snapshot and index builds of a cold load and logs before and after them; a hit builds and logs nothing", async () => {
    // 2026-12-28: ensurePrepared was about 89% of full-reload:cold time (median ~286 s) and recorded no step, and the
    // 600 s timeouts never print hygiene.done, so nothing showed where a timed-out reload was.
    const scratch = makeScratch();
    const lines: Record<string, unknown>[] = [];
    const log = makeLogger({ fn: "hygiene" }, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const cache = new BaseArchiveCache(() => false, log);
    const policy = makeTrusted().policy;
    const secret = "SECRET-RECORD-BODY";
    const files: Record<string, string> = {
      "baseline/CURRENT": "R4\n",
      "tasks/TASK-000001.md": `---\nid: TASK-000001\nkind: lead-research\ntitle: ${secret}\n---\n${secret}\n`,
    };
    let now = 0;
    const times = new StepTimes(() => (now += 10));
    // The base came through the shared-archive miss path: a claimed GitHub download.
    times.add("archive", 89_000);
    times.add("extract", 40_000);
    times.count("archive_shared_miss");
    times.count("archive_shared_claimed");
    let loads = 0;
    const trees = (t: StepTimes) => ({
      times: t,
      loadBaseCheckoutEffect: (sha: string) => Effect.sync(() => {
        loads++;
        const root = join(scratch, `base-${sha.slice(0, 4)}`);
        const checkout = new ArchiveCheckout(root);
        for (const [path, text] of Object.entries(files)) checkout.add(join(root, path), Buffer.from(text));
        return checkout;
      }),
    }) as unknown as HeadTrees;
    try {
      const view = await Effect.runPromise(cache.loadEffect(trees(times), BASE, undefined, { policy }));
      expect(view.snapshot).toBeDefined();
      expect(view.baseIndex).toBeDefined();
      expect(loads).toBe(1);
      const report = times.report();
      expect(report.base_snapshot).toBeGreaterThan(0);
      expect(report.base_index).toBeGreaterThan(0);
      expect(lines.map((l) => l.msg)).toEqual(["hygiene.base-reload-prepare", "hygiene.base-reload-prepared"]);
      const [prepare, prepared] = lines as [Record<string, unknown>, Record<string, unknown>];
      expect(prepare).toMatchObject({
        fn: "hygiene",
        base_sha: BASE,
        advance_outcome: "full-reload:cold",
        reload_reason: "cold",
        step_ms: { archive: 89_000, extract: 40_000 },
        shared_archive: { miss: 1, claimed: 1 },
      });
      expect(prepare.elapsed_ms).toEqual(expect.any(Number));
      expect(prepare.rss_mb).toEqual(expect.any(Number));
      expect(prepare).not.toHaveProperty("base_snapshot_ms");
      expect(prepared).toMatchObject({ base_sha: BASE, advance_outcome: "full-reload:cold", base_snapshot_ms: report.base_snapshot, base_index_ms: report.base_index });
      expect(prepared.elapsed_ms).toEqual(expect.any(Number));
      // Record contents never reach the log.
      expect(JSON.stringify(lines)).not.toContain(secret);

      // The warm SHA with the same policy is a hit: no build, no step, no line.
      const hitTimes = new StepTimes(() => (now += 10));
      await Effect.runPromise(cache.loadEffect(trees(hitTimes), BASE, undefined, { policy }));
      expect(loads).toBe(1);
      expect(hitTimes.report()).not.toHaveProperty("base_snapshot");
      expect(hitTimes.report()).not.toHaveProperty("base_index");
      expect(hitTimes.noted("advance_outcome")).toBe("hit");
      expect(lines).toHaveLength(2);
    } finally {
      cache.close();
    }
  });

  it("logs nothing and builds nothing on a full reload without a policy", async () => {
    const scratch = makeScratch();
    const lines: string[] = [];
    const cache = new BaseArchiveCache(() => false, makeLogger({}, (line) => lines.push(line)));
    const times = new StepTimes(() => 0);
    const trees = {
      times,
      loadBaseCheckoutEffect: (sha: string) => Effect.sync(() => new ArchiveCheckout(join(scratch, `base-${sha.slice(0, 4)}`))),
    } as unknown as HeadTrees;
    try {
      const view = await Effect.runPromise(cache.loadEffect(trees, BASE));
      expect(view.snapshot).toBeUndefined();
      expect(times.report()).not.toHaveProperty("base_snapshot");
      expect(lines).toEqual([]);
    } finally {
      cache.close();
    }
  });
});

describe("HeadTrees & validateHeadTreeEffect", () => {
  it("loadValidationRepoEffect removes its scratch dir on success and failure, and reuses existing root without deleting it", async () => {
    const scratch = makeScratch();
    const gh = {
      downloadArchive: vi.fn(async () => ({ body: makeTarGz({ "README.md": "hello\n" }) })),
    } as unknown as GitHubClient;
    const trees = new HeadTrees(gh, scratch);

    const repo = await Effect.runPromise(trees.loadValidationRepoEffect(HEAD, []));
    expect(repo).toBeDefined();
    expect(readdirSync(scratch)).toEqual([]);

    // Failure during archive download cleans up scratch dir and preserves error identity.
    const dlError = new Error("archive download failed");
    const failingTrees = new HeadTrees({
      downloadArchive: async () => { throw dlError; },
    } as unknown as GitHubClient, scratch);
    const failExit = await Effect.runPromise(Effect.exit(failingTrees.loadValidationRepoEffect(HEAD, [])));
    expect(Exit.isFailure(failExit)).toBe(true);
    if (Exit.isFailure(failExit)) expect(Cause.squash(failExit.cause)).toBe(dlError);
    expect(readdirSync(scratch)).toEqual([]);

    // Existing root is reused and NOT deleted by loadValidationRepoEffect.
    const existingRoot = await trees.root(BASE);
    expect(readdirSync(scratch).length).toBe(1);
    await Effect.runPromise(trees.loadValidationRepoEffect(BASE, []));
    expect(readdirSync(scratch).length).toBe(1);
    expect(existingRoot.startsWith(scratch)).toBe(true);
    trees.cleanup();
  });

  it("extract propagates RateLimitedError and BudgetExhaustedError from getHeadFile while falling back on other errors", async () => {
    const scratch = makeScratch();
    const rateLimited = new RateLimitedError(Date.now() + 1000);
    const budgetExhausted = new BudgetExhaustedError(10);

    for (const fatal of [rateLimited, budgetExhausted]) {
      const downloadArchive = vi.fn();
      const trees = new HeadTrees({
        getHeadFile: async () => { throw fatal; },
        getHeadFileMode: async () => "100644" as const,
        downloadArchive,
      } as unknown as GitHubClient, scratch);
      await expect(trees.prepareHead(HEAD, new Set(["findings/FND-000001/finding.md"]))).rejects.toBe(fatal);
      expect(downloadArchive).not.toHaveBeenCalled();
      expect(readdirSync(scratch)).toEqual([]);
    }

    const downloadArchive = vi.fn(async () => ({ body: makeTarGz({ "findings/FND-000001/finding.md": "ok\n" }) }));
    const fallbackTrees = new HeadTrees({
      getHeadFile: async () => { throw new Error("transient 404"); },
      getHeadFileMode: async () => "100644" as const,
      downloadArchive,
    } as unknown as GitHubClient, scratch);
    await fallbackTrees.prepareHead(HEAD, new Set(["findings/FND-000001/finding.md"]));
    expect(downloadArchive).toHaveBeenCalledTimes(1);
    fallbackTrees.cleanup();
  });

  it("retries transient tarball download 429s with jittered backoff and wires it through HeadTrees", async () => {
    const sha = "c".repeat(40);
    const path = `/repos/shrincsnet/shrincs.review/tarball/${sha}`;
    const transient = () => new GitHubError(429, "GET", path, "download failed");
    const okBody = () => ({ body: makeTarGz({ "findings/FND-000001/finding.md": "ok\n" }) });

    const sleeps: number[] = [];
    const downloadArchive = vi.fn()
      .mockRejectedValueOnce(transient())
      .mockRejectedValueOnce(new GitHubError(503, "GET", path, "download failed"))
      .mockResolvedValue(okBody());
    const gh = { downloadArchive } as unknown as GitHubClient;
    const d = await Effect.runPromise(downloadArchiveWithRetryEffect(gh, sha, { sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 }));
    expect(d.body).toBeDefined();
    expect(downloadArchive).toHaveBeenCalledTimes(3);
    // Equal jitter at random 0.5 => 75% of each base delay.
    expect(sleeps).toEqual([DOWNLOAD_RETRY_DELAYS_MS[0]! * 0.75, DOWNLOAD_RETRY_DELAYS_MS[1]! * 0.75]);

    // Jitter spans 50%..100% of the base delay.
    for (const [unit, want] of [[0, 0.5], [1, 1]] as const) {
      const s: number[] = [];
      const ghOne = { downloadArchive: vi.fn().mockRejectedValueOnce(transient()).mockResolvedValue(okBody()) } as unknown as GitHubClient;
      await Effect.runPromise(downloadArchiveWithRetryEffect(ghOne, sha, { sleep: async (ms) => void s.push(ms), random: () => unit }));
      expect(s).toEqual([Math.round(DOWNLOAD_RETRY_DELAYS_MS[0]! * want)]);
    }

    // Non-transient errors are not retried and keep their identity.
    for (const fatal of [new GitHubError(404, "GET", path, "not found"), new RateLimitedError(60_000), new BudgetExhaustedError(120), new Error("archive download failed")]) {
      const failing = vi.fn().mockRejectedValue(fatal);
      await expect(Effect.runPromise(downloadArchiveWithRetryEffect({ downloadArchive: failing } as unknown as GitHubClient, sha, { sleep: async () => {}, random: () => 0.5 })))
        .rejects.toBe(fatal);
      expect(failing).toHaveBeenCalledTimes(1);
    }

    // HeadTrees uses the retry wrapper: one 429 then success needs no second download after extraction succeeds.
    const flakyDownload = vi.fn().mockRejectedValueOnce(transient()).mockResolvedValue(okBody());
    const trees = new HeadTrees({ downloadArchive: flakyDownload } as unknown as GitHubClient, makeScratch(), undefined, undefined, undefined, undefined, { sleep: async () => {}, random: () => 1 });
    try {
      const repo = await Effect.runPromise(trees.loadValidationRepoEffect(HEAD, []));
      expect(repo).toBeDefined();
      expect(flakyDownload).toHaveBeenCalledTimes(2);
    } finally {
      trees.cleanup();
    }
  });

  it("validateHeadTreeEffect memoizes results and respects HeadTrees.prototype.loadValidationRepo spies", async () => {
    const cfg = makeTrusted();
    const memo = new TreeValidation();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees({} as GitHubClient, undefined, undefined, times);
    const spy = vi.spyOn(HeadTrees.prototype, "loadValidationRepo").mockImplementation(async (_, issues, cache) =>
      loadRepo(FIXTURE, issues, cache),
    );
    try {
      const paths = ["tasks/TASK-000001.md"];
      const first = await Effect.runPromise(validateHeadTreeEffect(trees, cfg, HEAD, paths, { memo }));
      const second = await Effect.runPromise(validateHeadTreeEffect(trees, cfg, HEAD, paths, { memo }));
      expect(second).toEqual(first);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(times.report().tree_cached).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("resolveMergeResultEffect & validateMergeTreeEffect (TestClock)", () => {
  it.effect("polls with exact TestClock cadence and cancels cleanly on fiber interruption", () => Effect.gen(function* () {
    let calls = 0;
    const gh = {
      getPr: async () => {
        calls++;
        if (calls < 3) return { state: "open", head: { sha: HEAD }, base: { ref: "main" }, mergeable: null, merge_commit_sha: null };
        return { state: "open", head: { sha: HEAD }, base: { ref: "main" }, mergeable: true, merge_commit_sha: MERGE };
      },
      getCommitParents: async () => [BASE, HEAD],
    } as unknown as GitHubClient;

    const fiber = yield* Effect.forkChild(resolveMergeResultEffect(gh, 12, HEAD, { delayMs: 2500 }));
    yield* Effect.yieldNow;
    expect(calls).toBe(1);

    yield* TestClock.adjust(2499);
    expect(calls).toBe(1);
    yield* TestClock.adjust(1);
    expect(calls).toBe(2);

    yield* TestClock.adjust(2500);
    const res = yield* Fiber.join(fiber);
    expect(res).toEqual({ state: "merged", sha: MERGE, baseSha: BASE });
    expect(calls).toBe(3);

    // Interruption during poll wait stops further getPr calls.
    let interruptedCalls = 0;
    const pendingGh = {
      getPr: async () => {
        interruptedCalls++;
        return { state: "open", head: { sha: HEAD }, base: { ref: "main" }, mergeable: null, merge_commit_sha: null };
      },
      getCommitParents: async () => [BASE, HEAD],
    } as unknown as GitHubClient;

    const pendingFiber = yield* Effect.forkChild(resolveMergeResultEffect(pendingGh, 12, HEAD, { attempts: 5, delayMs: 3000 }));
    yield* Effect.yieldNow;
    expect(interruptedCalls).toBe(1);
    yield* TestClock.adjust(1000);
    yield* Fiber.interrupt(pendingFiber);
    yield* TestClock.adjust(30_000);
    expect(interruptedCalls).toBe(1);
  }));

  it.effect("validateMergeTreeEffect handles groupSha, merged PR, conflict, and pending exhaustion", () => Effect.gen(function* () {
    const cfg = makeTrusted();
    const seenShas: string[] = [];
    const trees = new HeadTrees({} as GitHubClient);
    trees.loadValidationRepo = vi.fn(async (sha, issues, cache) => {
      seenShas.push(sha);
      return loadRepo(FIXTURE, issues, cache);
    });

    // 1. Merge group validates groupSha directly without calling getPr.
    const unusedGh = {
      getPr: vi.fn(),
      getCommitParents: vi.fn(),
    } as unknown as GitHubClient;
    yield* validateMergeTreeEffect(unusedGh, trees, cfg, { number: 7, head_sha: HEAD }, [], { groupSha: GROUP });
    expect(seenShas).toEqual([GROUP]);
    expect(unusedGh.getPr).not.toHaveBeenCalled();

    // 2. Merged PR validates merge.sha.
    const mergedGh = {
      getPr: async () => ({ state: "open", head: { sha: HEAD }, base: { ref: "main" }, mergeable: true, merge_commit_sha: MERGE }),
      getCommitParents: async () => [BASE, HEAD],
    } as unknown as GitHubClient;
    yield* validateMergeTreeEffect(mergedGh, trees, cfg, { number: 7, head_sha: HEAD }, []);
    expect(seenShas).toEqual([GROUP, MERGE]);

    // 3. Conflict validates head_sha and appends tree.merge-conflict.
    const conflictGh = {
      getPr: async () => ({ state: "open", head: { sha: HEAD }, base: { ref: "main" }, mergeable: false, merge_commit_sha: null }),
      getCommitParents: async () => [],
    } as unknown as GitHubClient;
    const conflictIssues = yield* validateMergeTreeEffect(conflictGh, trees, cfg, { number: 7, head_sha: HEAD }, []);
    expect(seenShas).toEqual([GROUP, MERGE, HEAD]);
    expect(conflictIssues.some((i) => i.rule === "tree.merge-conflict" && i.path === "merge")).toBe(true);

    // 4. Pending exhaustion fails with MergeResultPendingError.
    const pendingGh = {
      getPr: async () => ({ state: "open", head: { sha: HEAD }, base: { ref: "main" }, mergeable: null, merge_commit_sha: null }),
      getCommitParents: async () => [],
    } as unknown as GitHubClient;
    const fiber = yield* Effect.forkChild(Effect.exit(
      validateMergeTreeEffect(pendingGh, trees, cfg, { number: 7, head_sha: HEAD }, [], { attempts: 2, delayMs: 1000 }),
    ));
    yield* Effect.yieldNow;
    yield* TestClock.adjust(1000);
    const exit = yield* Fiber.join(fiber);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause);
      expect(err).toBeInstanceOf(MergeResultPendingError);
      expect((err as MergeResultPendingError).pr).toBe(7);
    }
  }));
});

describe("postCheckRunEffect (TestClock)", () => {
  it.effect("stamps completed_at from TestClock and retries TypeError with exponential 250ms backoff", () => Effect.gen(function* () {
    const fixedTime = Date.parse("2026-12-14T15:00:00.000Z");
    const bodies: unknown[] = [];
    let calls = 0;
    const gh = {
      createCheckRun: async (body: unknown) => {
        calls++;
        bodies.push(body);
        if (calls <= 3) throw new TypeError("fetch failed");
        return { id: 99 };
      },
    };

    yield* TestClock.setTime(fixedTime);
    const fiber = yield* Effect.forkChild(postCheckRunEffect(gh, {
      name: "shrincs-gate",
      head_sha: HEAD,
      external_id: "ext-1",
      conclusion: "success",
      output: { title: "ok", summary: "ok" },
    }));
    yield* Effect.yieldNow;
    expect(calls).toBe(1);

    // Exponential delays: 250ms, 500ms, 1000ms
    yield* TestClock.adjust(249);
    expect(calls).toBe(1);
    yield* TestClock.adjust(1);
    expect(calls).toBe(2);

    yield* TestClock.adjust(499);
    expect(calls).toBe(2);
    yield* TestClock.adjust(1);
    expect(calls).toBe(3);

    yield* TestClock.adjust(999);
    expect(calls).toBe(3);
    yield* TestClock.adjust(1);
    expect(calls).toBe(4);

    yield* Fiber.join(fiber);

    expect(calls).toBe(POST_NETWORK_RETRIES + 1);
    expect(bodies).toHaveLength(4);
    for (const b of bodies) {
      expect(b).toMatchObject({ status: "completed", completed_at: "2026-12-14T15:00:00.000Z" });
    }
  }));

  it.effect("does not retry non-TypeError failures and preserves exact error identity", () => Effect.gen(function* () {
    const httpError = new Error("HTTP 422");
    let calls = 0;
    const gh = {
      createCheckRun: async () => {
        calls++;
        throw httpError;
      },
    };

    const exit = yield* Effect.exit(postCheckRunEffect(gh, {
      name: "shrincs-gate",
      head_sha: HEAD,
      external_id: "ext-2",
      conclusion: "failure",
      output: { title: "fail", summary: "fail" },
    }));
    expect(calls).toBe(1);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(httpError);
  }));

  it.effect("derives validated PR checks details_url from gh.repo and pr:<n> external_id while preserving explicit details_url (#80657)", () => Effect.gen(function* () {
    const bodies: unknown[] = [];
    const gh = {
      repo: "shrincsnet/shrincs.review",
      createCheckRun: async (body: unknown) => {
        bodies.push(body);
        return { id: 100 };
      },
    };
    yield* postCheckRunEffect(gh, {
      name: "shrincs-gate",
      head_sha: HEAD,
      external_id: "pr:80657",
      conclusion: "failure",
      output: { title: "shrincs-gate: failure (lease-unverified)", summary: "summary" },
    });
    yield* postCheckRunEffect(gh, {
      name: "shrincs-gate",
      head_sha: HEAD,
      external_id: "merge-group",
      conclusion: "success",
      output: { title: "shrincs-gate: merge group", summary: "summary" },
    });
    yield* postCheckRunEffect(
      { ...gh, repo: "invalid/repo/extra" },
      {
        name: "shrincs-gate",
        head_sha: HEAD,
        external_id: "pr:80657",
        conclusion: "success",
        output: { title: "shrincs-gate: success", summary: "summary" },
      },
    );

    expect(bodies[0]).toMatchObject({ details_url: "https://github.com/shrincsnet/shrincs.review/pull/80657/checks" });
    expect((bodies[1] as Record<string, unknown>).details_url).toBeUndefined();
    expect((bodies[2] as Record<string, unknown>).details_url).toBeUndefined();
  }));
});

describe("PeopleCache.getEffect & port adapters", () => {
  it.effect("PeopleCache.getEffect retries transient snapshot failures on TestClock and caches the result", () => Effect.gen(function* () {
    let calls = 0;
    const api = {
      publicGet: async () => {
        calls++;
        if (calls < 3) throw new TaskApiError(504, "/api/v1/snapshot", "http", "");
        return { people: [{ id: 42, login: "alice", tier: "T2" as const }] };
      },
    } as unknown as TaskApiClient;
    const cache = new PeopleCache();

    const fiber = yield* Effect.forkChild(cache.getEffect(api));
    yield* Effect.yieldNow;
    expect(calls).toBe(1);
    yield* TestClock.adjust(LEASE_RETRY_WAITS_MS[0]!);
    expect(calls).toBe(2);
    yield* TestClock.adjust(LEASE_RETRY_WAITS_MS[1]!);
    const map = yield* Fiber.join(fiber);
    expect(map.get(42)).toEqual({ id: 42, login: "alice", tier: "T2" });
    expect(calls).toBe(3);

    // Cached read makes no additional API call.
    const cached = yield* cache.getEffect(api);
    expect(cached).toBe(map);
    expect(calls).toBe(3);
  }));

  it("makeGithubPort preserves label filtering/ordering and queueHeadChanged error classification", async () => {
    const ops: string[] = [];
    const budgetErr = new BudgetExhaustedError(10);
    const trusted = { governance: { maintainers: [] } } as unknown as TrustedConfig;
    const ev = {
      delivery: "d-1",
      kind: "merge_group.checks_requested",
      repo: "shrincsnet/shrincs.review",
      sender: { id: null, login: null },
      merge_group: { head_sha: GROUP, head_ref: `refs/heads/gh-readonly-queue/main/pr-5-${BASE}` },
    } as NormalizedEvent;

    const gh = {
      repo: "shrincsnet/shrincs.review",
      getPr: async () => ({
        number: 5, state: "open", title: "t", body: "", changed_files: 1,
        user: { id: 1, login: "alice" },
        head: { sha: HEAD, ref: "branch" },
        base: { sha: BASE, ref: "main" },
        labels: [{ name: "kind:finding" }, { name: "state:open" }, { name: "triage:keep" }, { name: "gate:keep" }],
      }),
      addLabels: async (_n: number, labels: string[]) => { ops.push(`add:${labels.join(",")}`); },
      removeLabel: async (_n: number, label: string) => { ops.push(`remove:${label}`); },
      listPrFiles: async () => { throw budgetErr; },
    } as unknown as GitHubClient;

    const port = makeGithubPort(gh, {} as HeadTrees, trusted, ev);
    await port.setLabels(5, {
      add: ["sev:high", "kind:finding", "triage:blocked", "gate:manual"],
      remove: ["state:open", "triage:keep", "gate:keep", "hygiene:missing"],
    });
    expect(ops).toEqual(["add:sev:high", "remove:state:open"]);

    // BudgetExhaustedError propagates from queueHeadChanged.
    await expect(port.queueHeadChanged!(5, GROUP)).rejects.toBe(budgetErr);

    // Non-budget errors fail open to false.
    const nonBudgetGh = {
      ...gh,
      listPrFiles: async () => { throw new Error("network blip"); },
    } as unknown as GitHubClient;
    const port2 = makeGithubPort(nonBudgetGh, {} as HeadTrees, trusted, ev);
    await expect(port2.queueHeadChanged!(5, GROUP)).resolves.toBe(false);
  });

  it("prsForMergeGroup fails closed when the unpaged compare lists fewer commits than ahead_by", async () => {
    const trusted = { governance: { maintainers: [] } } as unknown as TrustedConfig;
    const ev = {
      delivery: "d-2",
      kind: "merge_group.checks_requested",
      repo: "shrincsnet/shrincs.review",
      sender: { id: null, login: null },
      merge_group: { head_sha: GROUP, base_sha: BASE, head_ref: `refs/heads/gh-readonly-queue/main/pr-5-${BASE}` },
    } as NormalizedEvent;
    const mk = (n: number, ahead: number, extra: object = {}) => ({
      compareCommits: async () => ({
        status: "ahead", ahead_by: ahead, behind_by: 0,
        commits: Array.from({ length: n }, (_, i) => ({ commit: { message: `PR ${i} (#${1000 + i})` } })),
        ...extra,
      }),
    }) as unknown as GitHubClient;
    const run = (gh: GitHubClient) => makeGithubPort(gh, {} as HeadTrees, trusted, ev).prsForMergeGroup(GROUP);

    // Complete list: every PR number is read.
    expect(await run(mk(3, 3))).toEqual([5, 1000, 1001, 1002]);
    // 250 listed of 300 ahead: unresolved, not the newest 250.
    expect(await run(mk(250, 300))).toEqual([]);
    expect(await run(mk(250, 250, { total_commits: 300 }))).toEqual([]);
    expect(await run(mk(3, 3, { truncated: true }))).toEqual([]);
  });

  it("makeTaskApiPort.person falls back to listOpenPrNumbers and throws PersonNotFoundError for unknown IDs", async () => {
    const trusted = { governance: { maintainers: [] } } as unknown as TrustedConfig;
    const ev = { delivery: "d-1", kind: "pull_request.opened", repo: "shrincsnet/shrincs.review", sender: { id: null, login: null } } as NormalizedEvent;
    const api = {
      publicGet: async () => ({
        people: [
          { id: 1, login: "alice", tier: "T2" as const, throughput: { profile: "fast", expires: "2099-01-01T00:00:00Z", limits: { open_prs: 5 } } },
          { id: 2, login: "bad login!", tier: "T1" as const },
        ],
      }),
    } as unknown as TaskApiClient;
    const gh = {
      repo: "shrincsnet/shrincs.review",
      searchIssuesCount: async () => { throw new Error("search rate limited"); },
      listOpenPrNumbers: async () => [10, 11],
    } as unknown as GitHubClient;

    const taskPort = makeTaskApiPort(api, gh, new PeopleCache(), trusted, ev, async () => {});
    await expect(taskPort.person(1)).resolves.toEqual({ tier: "T2", open_prs: 2, open_prs_limit: 5 });
    await expect(taskPort.person(2)).rejects.toThrow("open-pr count unavailable");
    await expect(taskPort.person(999)).rejects.toBeInstanceOf(PersonNotFoundError);
  });

  it("makeTaskApiPort.person computes cached 1-based FIFO open_pr_rank only when over limit", async () => {
    const trusted = {
      governance: { maintainers: [] },
      policy: { tiers: { tiers: { T1: { open_prs: 2 } } } },
    } as unknown as TrustedConfig;
    const ev = { delivery: "d-2", kind: "pull_request.edited", repo: "shrincsnet/shrincs.review", sender: { id: null, login: null } } as NormalizedEvent;
    const api = {
      publicGet: async () => ({
        people: [{ id: 1, login: "alice", tier: "T1" as const }],
      }),
    } as unknown as TaskApiClient;
    let searchCount = 2;
    let listCalls = 0;
    let listShouldFail = false;
    const gh = {
      repo: "shrincsnet/shrincs.review",
      searchIssuesCount: async () => searchCount,
      listOpenPrNumbers: async () => {
        listCalls += 1;
        if (listShouldFail) throw new Error("listing failed");
        return [101, 102, 103, 104];
      },
    } as unknown as GitHubClient;

    // At or below limit: skips listOpenPrNumbers completely.
    const underPort = makeTaskApiPort(api, gh, new PeopleCache(), trusted, ev, async () => {});
    await expect(underPort.person(1, 101)).resolves.toEqual({ tier: "T1", open_prs: 2 });
    expect(listCalls).toBe(0);

    // Over limit: computes 1-based FIFO rank and caches listing across calls in the same invocation.
    searchCount = 4;
    const overPort = makeTaskApiPort(api, gh, new PeopleCache(), trusted, ev, async () => {});
    await expect(overPort.person(1, 101)).resolves.toEqual({ tier: "T1", open_prs: 4, open_pr_rank: 1 });
    await expect(overPort.person(1, 103)).resolves.toEqual({ tier: "T1", open_prs: 4, open_pr_rank: 3 });
    await expect(overPort.person(1, 999)).resolves.toEqual({ tier: "T1", open_prs: 4 }); // outside oldest listing -> fail closed
    expect(listCalls).toBe(1);

    // Listing error while over limit: fails closed (omits open_pr_rank instead of throwing).
    listShouldFail = true;
    const failPort = makeTaskApiPort(api, gh, new PeopleCache(), trusted, ev, async () => {});
    await expect(failPort.person(1, 101)).resolves.toEqual({ tier: "T1", open_prs: 4 });

    // Throughput profiles above 1,000 open PRs request enough pages (up to 25 = 2,500) to rank PRs past 1,000.
    const requestedPages: number[] = [];
    const highLimitApi = {
      publicGet: async () => ({
        people: [{ id: 1, login: "alice", tier: "T2" as const, throughput: { limits: { open_prs: 1500 } } }],
      }),
    } as unknown as TaskApiClient;
    const highLimitGh = {
      repo: "shrincsnet/shrincs.review",
      searchIssuesCount: async () => 1600,
      listOpenPrNumbers: async (_login: string, _label?: string, maxPages?: number) => {
        requestedPages.push(maxPages ?? 0);
        return Array.from({ length: 1500 }, (_, i) => 1000 + i);
      },
    } as unknown as GitHubClient;
    const highPort = makeTaskApiPort(highLimitApi, highLimitGh, new PeopleCache(), trusted, ev, async () => {});
    await expect(highPort.person(1, 2200)).resolves.toEqual({
      tier: "T2",
      open_prs: 1600,
      open_prs_limit: 1500,
      open_pr_rank: 1201,
    });
    expect(requestedPages).toEqual([16]);
  });
});

describe("DesignationsCache.getEffect & TreeValidation designationsKey", () => {
  const des1: Designation = {
    object: "FND-000010",
    verdict: "invalid",
    severity: null,
    duplicate_of: null,
    effect: "decides",
    confirmed: true,
    at: "2026-12-15T00:00:00Z",
  };
  const des2: Designation = {
    object: "FND-000011",
    verdict: "valid",
    severity: "medium",
    duplicate_of: null,
    effect: "decides",
    confirmed: false,
    at: "2026-12-15T01:00:00Z",
  };

  it.effect("DesignationsCache.getEffect retries transient failures on TestClock, caches within TTL, and deduplicates concurrent callers", () => Effect.gen(function* () {
    let calls = 0;
    const api = {
      designations: async () => {
        calls++;
        if (calls < 2) throw new TaskApiError(504, "/internal/designations", "http", "");
        return { designations: [des1] };
      },
    } as unknown as TaskApiClient;
    const cache = new DesignationsCache();

    const f1 = yield* Effect.forkChild(cache.getEffect(api));
    const f2 = yield* Effect.forkChild(cache.getEffect(api));
    yield* Effect.yieldNow;
    expect(calls).toBe(1);
    yield* TestClock.adjust(LEASE_RETRY_WAITS_MS[0]!);
    const [m1, m2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
    expect(m1.get("FND-000010")).toEqual(des1);
    expect(m2).toBe(m1);
    expect(calls).toBe(2);

    const cached = yield* cache.getEffect(api);
    expect(cached).toBe(m1);
    expect(calls).toBe(2);
  }));

  it.effect("DesignationsCache.getEffect treats HTTP 404 as an empty map so Lambda deploys safely before API", () => Effect.gen(function* () {
    let calls = 0;
    const api = {
      designations: async () => {
        calls++;
        throw new TaskApiError(404, "/internal/designations", "not_found", "");
      },
    } as unknown as TaskApiClient;
    const cache = new DesignationsCache();
    const map = yield* cache.getEffect(api, undefined, []);
    expect(map.size).toBe(0);
    expect(calls).toBe(1);
  }));

  it("TreeValidation keys cache entries by designationsKey (order-independent)", () => {
    const trusted = makeTrusted();
    const memo = new TreeValidation();
    const mapAB = new Map([["FND-000010", des1], ["FND-000011", des2]]);
    const mapBA = new Map([["FND-000011", des2], ["FND-000010", des1]]);
    const mapAOnly = new Map([["FND-000010", des1]]);

    expect(designationsKey(mapAB)).toBe(designationsKey(mapBA));
    expect(designationsKey(mapAB)).not.toBe(designationsKey(mapAOnly));
    expect(designationsKey(undefined)).toBe("-");

    const issue = { path: "web/topics/TOP-1.md", rule: "web.stale-merkle", message: "stale", level: "flag" as const };
    memo.set(HEAD, trusted, [issue], undefined, mapAB);
    expect(memo.get(HEAD, trusted, undefined, mapBA)).toEqual([issue]);
    expect(memo.get(HEAD, trusted, undefined, mapAOnly)).toBeUndefined();
    expect(memo.get(HEAD, trusted, undefined, undefined)).toBeUndefined();
  });

  it("raises ArchiveCheckout byte limit above 512 MiB, filters non-record dirs, and avoids /tmp spill", async () => {
    expect(VALIDATION_ARCHIVE_BYTE_LIMIT).toBe(3 * 1024 * 1024 * 1024);
    expect(shouldKeepValidationPath("findings/FND-000001/finding.md")).toBe(true);
    expect(shouldKeepValidationPath("tasks/TASK-000001.md")).toBe(true);
    expect(shouldKeepValidationPath("graveyard/GRV-000001.md")).toBe(true);
    expect(shouldKeepValidationPath("baseline/CURRENT")).toBe(true);
    expect(shouldKeepValidationPath("governance/maintainers.yaml")).toBe(true);
    expect(shouldKeepValidationPath("campaigns/demo/campaign.yaml")).toBe(true);
    expect(shouldKeepValidationPath("site/src/pages/index.astro")).toBe(false);
    expect(shouldKeepValidationPath("rust-api/src/main.rs")).toBe(false);
    expect(shouldKeepValidationPath("infra/lambdas/lib/tar.ts")).toBe(false);
    expect(shouldKeepValidationPath("docs/README.md")).toBe(false);

    const scratch = makeScratch();
    const files = {
      "baseline/CURRENT": "R4\n",
      "tasks/TASK-000001.md": "---\nid: TASK-000001\nkind: lead-research\ntitle: Demo\n---\nbody\n",
      "site/huge.md": "x".repeat(4096),
      "rust-api/src/main.rs": "fn main() {}\n",
    };

    // With default 2 GiB cap (and non-record dirs filtered out), stays in memory (no spill).
    const memTimes = new StepTimes(() => 0);
    const memTrees = new HeadTrees(
      { downloadArchive: async () => ({ body: makeTarGz(files) }) } as unknown as GitHubClient,
      scratch,
      undefined,
      memTimes,
    );
    const memRepo = await Effect.runPromise(memTrees.loadValidationRepoEffect(HEAD, []));
    expect(memRepo.baselineCurrent).toBe("R4");
    expect(memRepo.tasks.map((t) => t.data.id)).toEqual(["TASK-000001"]);
    expect(memTimes.report().tree_memory).toBe(1);
    expect(memTimes.report().tree_spill).toBeUndefined();
    expect(readdirSync(scratch)).toEqual([]);

    // With an explicit tiny cap below the record payload, spills cleanly to /tmp and still loads identically.
    const spillTimes = new StepTimes(() => 0);
    const spillTrees = new HeadTrees(
      { downloadArchive: async () => ({ body: makeTarGz(files) }) } as unknown as GitHubClient,
      scratch,
      undefined,
      spillTimes,
      undefined,
      16,
    );
    const spillRepo = await Effect.runPromise(spillTrees.loadValidationRepoEffect(HEAD, []));
    expect(spillRepo.baselineCurrent).toBe("R4");
    expect(spillRepo.tasks.map((t) => t.data.id)).toEqual(["TASK-000001"]);
    expect(spillTimes.report().tree_spill).toBe(1);
    expect(spillTimes.report().tree_memory).toBeUndefined();
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("sweeps leaked validation-* and tree-* scratch directories while preserving unrelated files", () => {
    const scratch = makeScratch();
    mkdirSync(join(scratch, "validation-leaked-1"), { recursive: true });
    mkdirSync(join(scratch, "tree-leaked-2"), { recursive: true });
    mkdirSync(join(scratch, "keep-other-dir"), { recursive: true });

    const removed = cleanupLeakedHygieneScratchDirs(scratch);
    expect(removed).toBe(2);
    expect(readdirSync(scratch)).toEqual(["keep-other-dir"]);
  });

  it("makeGithubPort captures updated_at, bypasses pulls cache in getPrFresh (#172441), and filters upstream commits in listCommits (#136958)", async () => {
    const trusted = makeTrusted();
    const trees = new HeadTrees({} as unknown as GitHubClient, makeScratch());
    let getPrCalls = 0;
    let compareCalls = 0;
    const prCommit = "1".repeat(40);
    const upstreamCommit = "2".repeat(40);
    const gh = {
      repo: "shrincsnet/shrincs.review",
      getPr: async () => {
        getPrCalls++;
        return {
          number: 5,
          title: getPrCalls === 1 ? "old title" : "new title",
          body: "body",
          state: "open",
          draft: false,
          changed_files: 1,
          created_at: "2026-12-27T00:00:00Z",
          updated_at: getPrCalls === 1 ? "2026-12-27T00:01:00Z" : "2026-12-27T00:02:00Z",
          user: { id: 42, login: "alice" },
          base: { ref: "main", sha: BASE },
          head: { ref: "t/TASK-000001/7", sha: getPrCalls === 1 ? HEAD : prCommit, repo: { full_name: "alice/shrincs.review", owner: { id: 42, login: "alice" } } },
        };
      },
      listPrCommits: async () => [
        { sha: upstreamCommit, commit: { message: "upstream main merge commit" } },
        { sha: prCommit, commit: { message: "TASK-000001 lead-research: my commit\n\nAgent: a/b\nTask: TASK-000001\nSigned-off-by: A <a@b>" } },
      ],
      compareCommits: async (_base: string, _head: string) => {
        compareCalls++;
        return {
          status: "ahead",
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          truncated: false,
          commits: [{ sha: prCommit, commit: { message: "TASK-000001 lead-research: my commit" } }],
        };
      },
    } as unknown as GitHubClient;
    const event: NormalizedEvent = { kind: "pull_request.opened", delivery: "d1", repo: "shrincsnet/shrincs.review", sender: { id: 42, login: "alice" } };
    const port = makeGithubPort(gh, trees, trusted, event);

    const first = await port.getPr(5);
    expect(first.updated_at).toBe("2026-12-27T00:01:00Z");
    // Cached getPr reuses first fetch; getPrFresh bypasses the pulls cache.
    const cached = await port.getPr(5);
    expect(cached.title).toBe("old title");
    expect(getPrCalls).toBe(1);
    const fresh = await port.getPrFresh!(5);
    expect(getPrCalls).toBe(2);
    expect(fresh.title).toBe("new title");
    expect(fresh.head_sha).toBe(prCommit);
    expect(fresh.updated_at).toBe("2026-12-27T00:02:00Z");

    // listCommits filters out upstreamCommit when compareCommits reports only prCommit ahead of main.
    const filtered = await port.listCommits(5);
    expect(compareCalls).toBe(1);
    expect(filtered.map((c) => c.sha)).toEqual([prCommit]);

    // When listPrCommits returns a single commit, compareCommits is not called at all.
    gh.listPrCommits = async () => [{ sha: prCommit, commit: { message: "single" } }] as never;
    const single = await port.listCommits(5);
    expect(compareCalls).toBe(1);
    expect(single.map((c) => c.sha)).toEqual([prCommit]);
  });
});
