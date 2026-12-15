import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duration, Effect, Fiber } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  CACHE_FORMAT_VERSION,
  computeRealRepoCacheKey,
  ensureRealRepoCacheEffect,
  isProcessAlive,
  isRealRepoCacheReady,
  pruneOldCacheEntries,
  readReadyRealRepoCache,
  reclaimStaleLockIfNeeded,
} from "./real-repo-cache.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("real-repo-cache", () => {
  it("fails fast with an actionable error when SHRINCS_VITEST_CACHE_DIR is unset or incomplete", () => {
    expect(() => readReadyRealRepoCache(undefined)).toThrow(/SHRINCS_VITEST_CACHE_DIR is not set/);
    const emptyDir = makeTempDir("shrincs-cache-empty-");
    expect(() => readReadyRealRepoCache(emptyDir)).toThrow(/Real-repo Vitest cache is not ready/);
  });

  it("reclaims locks owned by a dead PID or expired timestamp while preserving live locks", () => {
    const root = makeTempDir("shrincs-lock-test-");

    const deadLock = join(root, "dead.lock");
    mkdirSync(deadLock);
    writeFileSync(join(deadLock, "owner.json"), JSON.stringify({ pid: 99_999_999, startedAt: Date.now(), host: "local" }));
    expect(reclaimStaleLockIfNeeded(deadLock, 60_000)).toBe(true);
    expect(existsSync(deadLock)).toBe(false);

    const expiredLock = join(root, "expired.lock");
    mkdirSync(expiredLock);
    writeFileSync(join(expiredLock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() - 120_000, host: "local" }));
    expect(reclaimStaleLockIfNeeded(expiredLock, 60_000)).toBe(true);
    expect(existsSync(expiredLock)).toBe(false);

    const liveLock = join(root, "live.lock");
    mkdirSync(liveLock);
    writeFileSync(join(liveLock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), host: "local" }));
    expect(reclaimStaleLockIfNeeded(liveLock, 60_000)).toBe(false);
    expect(existsSync(liveLock)).toBe(true);
  });

  it("coordinates concurrent builds, publishes atomically, and prunes old cache entries", async () => {
    const fakeRepo = makeTempDir("shrincs-fake-repo-");
    const cacheRoot = makeTempDir("shrincs-cache-root-");
    const counterFile = join(cacheRoot, "build-count.txt");
    const stubBuilder = join(cacheRoot, "stub-builder.ts");

    writeFileSync(
      stubBuilder,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const out = process.argv[2]!;",
        `appendFileSync(${JSON.stringify(counterFile)}, "1\\n");`,
        "await Bun.sleep(150);",
        'writeFileSync(join(out, "real-repo.json"), "{}");',
        'writeFileSync(join(out, "real-repo.sqlite"), "sqlite");',
        `writeFileSync(join(out, "manifest.json"), JSON.stringify({ version: ${JSON.stringify(CACHE_FORMAT_VERSION)}, cacheKey: "test", fullMode: false, createdAt: new Date().toISOString() }));`,
      ].join("\n"),
    );

    // Seed old cache dirs to verify LRU pruning.
    for (const oldKey of ["000000000000000000000001", "000000000000000000000002", "000000000000000000000003"]) {
      mkdirSync(join(cacheRoot, oldKey));
    }

    const opts = {
      repoRoot: fakeRepo,
      cacheRoot,
      fullMode: false,
      builderScript: stubBuilder,
      maxEntries: 2,
    };

    const [a, b] = await Promise.all([
      Effect.runPromise(ensureRealRepoCacheEffect(opts)),
      Effect.runPromise(ensureRealRepoCacheEffect(opts)),
    ]);

    expect(a.cacheKey).toBe(b.cacheKey);
    expect(a.cacheDir).toBe(b.cacheDir);
    expect(isRealRepoCacheReady(a.cacheDir)).toBe(true);
    expect([a.built, b.built].filter(Boolean)).toHaveLength(1);
    const buildCount = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean).length;
    expect(buildCount).toBe(1);

    const remainingKeys = readdirSync(cacheRoot).filter((n) => /^[a-f0-9]{24}$/.test(n));
    expect(remainingKeys).toContain(a.cacheKey);
    expect(remainingKeys.length).toBeLessThanOrEqual(2);
  });

  it("terminates the cache builder child and releases lock/staging on interruption (no orphans)", async () => {
    const fakeRepo = makeTempDir("shrincs-cancel-repo-");
    const cacheRoot = makeTempDir("shrincs-cancel-root-");
    const pidFile = join(cacheRoot, "child.pid");
    const slowBuilder = join(cacheRoot, "slow-builder.ts");

    writeFileSync(
      slowBuilder,
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "await Bun.sleep(60_000);",
      ].join("\n"),
    );

    const key = computeRealRepoCacheKey(fakeRepo, false);
    const fiber = Effect.runFork(
      ensureRealRepoCacheEffect({
        repoRoot: fakeRepo,
        cacheRoot,
        fullMode: false,
        builderScript: slowBuilder,
      }),
    );

    // Wait for child to start and record its PID.
    const startDeadline = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < startDeadline) {
      await Effect.runPromise(Effect.sleep(Duration.millis(25)));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(isProcessAlive(childPid)).toBe(true);

    // Interrupt the build fiber: acquireRelease finalizers must kill child, delete staging, and remove lock.
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(isProcessAlive(childPid)).toBe(false);
    expect(existsSync(join(cacheRoot, `${key}.lock`))).toBe(false);
    const leftovers = readdirSync(cacheRoot).filter((n) => n.startsWith(".staging-"));
    expect(leftovers).toEqual([]);
  });

  it("prunes only old 24-hex cache directories", () => {
    const root = makeTempDir("shrincs-prune-");
    const keep = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const old1 = "bbbbbbbbbbbbbbbbbbbbbbbb";
    const old2 = "cccccccccccccccccccccccc";
    const unrelated = "keep-me-dir";
    for (const d of [keep, old1, old2, unrelated]) mkdirSync(join(root, d));

    pruneOldCacheEntries(root, keep, 2);
    expect(existsSync(join(root, keep))).toBe(true);
    expect(existsSync(join(root, unrelated))).toBe(true);
    const hexDirs = readdirSync(root).filter((n) => /^[a-f0-9]{24}$/.test(n));
    expect(hexDirs.length).toBe(2);
  });
});
