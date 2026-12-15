import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Duration, Effect, Fiber } from "effect";

export const CACHE_FORMAT_VERSION = "v2";
const DEFAULT_BUILD_TIMEOUT_MS = 180_000;
const DEFAULT_WAIT_TIMEOUT_MS = 180_000;
const DEFAULT_STALE_LOCK_MS = 180_000;
const DEFAULT_MAX_CACHE_ENTRIES = 4;
const UNWRITTEN_LOCK_GRACE_MS = 5_000;

const CONTENT_DIRS = [
  "baseline",
  "crosstest",
  "explainer",
  "findings",
  "governance",
  "graph",
  "graveyard",
  "policy",
  "proofs",
  "protocol",
  "reviews",
  "tasks",
  "web",
] as const;

const BUILDER_INPUT_FILES = [
  "scripts/test/build-real-repo-cache.ts",
  "scripts/test/real-repo-cache.ts",
  "checker/src/loader.ts",
  "api/src/db.ts",
  "api/src/tasks.ts",
  "api/src/app.ts",
] as const;

export interface CacheManifest {
  version: string;
  cacheKey: string;
  fullMode: boolean;
  createdAt: string;
}

export interface LockOwner {
  pid: number;
  startedAt: number;
  host: string;
}

export interface ReadyRealRepoCache {
  cacheDir: string;
  jsonPath: string;
  sqlitePath: string;
  manifestPath: string;
}

export interface EnsureRealRepoCacheOptions {
  repoRoot: string;
  cacheRoot?: string;
  fullMode?: boolean;
  buildTimeoutMs?: number;
  waitTimeoutMs?: number;
  staleLockMs?: number;
  maxEntries?: number;
  builderScript?: string;
  bunBin?: string;
}

export interface EnsureRealRepoCacheResult extends ReadyRealRepoCache {
  cacheKey: string;
  built: boolean;
}

export function resolveSharedCacheRoot(): string {
  const override = process.env.SHRINCS_VITEST_CACHE_ROOT?.trim();
  if (override) return resolve(override);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(tmpdir(), `shrincs-vitest-cache-${CACHE_FORMAT_VERSION}-${uid}`);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function isRealRepoCacheReady(cacheDir: string): boolean {
  return (
    existsSync(join(cacheDir, "manifest.json")) &&
    existsSync(join(cacheDir, "real-repo.json")) &&
    existsSync(join(cacheDir, "real-repo.sqlite"))
  );
}

export function readReadyRealRepoCache(cacheDir: string | undefined): ReadyRealRepoCache {
  if (!cacheDir) {
    throw new Error(
      "SHRINCS_VITEST_CACHE_DIR is not set. Run tests through the root Vitest configuration " +
        "(e.g. `bun run test` from the repo root, or `bunx vitest run` from `api/` with `api/vitest.config.ts`). " +
        "To intentionally bypass the cache and load the full repository in-process, set SHRINCS_ALLOW_UNCACHED_REAL_REPO=1.",
    );
  }
  const jsonPath = join(cacheDir, "real-repo.json");
  const sqlitePath = join(cacheDir, "real-repo.sqlite");
  const manifestPath = join(cacheDir, "manifest.json");
  if (!isRealRepoCacheReady(cacheDir)) {
    throw new Error(
      `Real-repo Vitest cache is not ready at ${cacheDir}. ` +
        "Ensure any test suite calling `makeEnv({ root: REAL_ROOT })` is listed in `REAL_REPO_SUITES` in `vitest.config.ts` " +
        "so `scripts/test/vitest-real-repo-setup.ts` builds the shared cache before workers start. " +
        "To intentionally bypass the cache, set SHRINCS_ALLOW_UNCACHED_REAL_REPO=1.",
    );
  }
  return { cacheDir, jsonPath, sqlitePath, manifestPath };
}

function hashFileIfExists(hash: ReturnType<typeof createHash>, absPath: string, label: string): void {
  hash.update(`file:${label}\0`);
  if (!existsSync(absPath)) {
    hash.update("missing\0");
    return;
  }
  try {
    const st = statSync(absPath);
    if (st.isFile()) {
      hash.update(readFileSync(absPath));
      hash.update("\0");
    } else {
      hash.update(`nonfile:${st.mode}\0`);
    }
  } catch {
    hash.update("unreadable\0");
  }
}

export function computeRealRepoCacheKey(repoRoot: string, fullMode: boolean): string {
  const hash = createHash("sha256");
  hash.update(`version:${CACHE_FORMAT_VERSION}\0mode:${fullMode ? "full" : "sliced"}\0`);

  for (const rel of BUILDER_INPUT_FILES) {
    hashFileIfExists(hash, join(repoRoot, rel), rel);
  }

  const treeRes = spawnSync("git", ["ls-tree", "HEAD", ...CONTENT_DIRS], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-z", "--", ...CONTENT_DIRS], {
    cwd: repoRoot,
    encoding: "utf8",
  });

  if (treeRes.status === 0 && statusRes.status === 0) {
    hash.update("git-trees:\0");
    hash.update(treeRes.stdout);
    hash.update("\0git-status:\0");
    hash.update(statusRes.stdout);
    hash.update("\0");
    // Hash any dirty/untracked files under CONTENT_DIRS so local edits invalidate the cache.
    const tokens = statusRes.stdout.split("\0").filter((t) => t.length > 0);
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3);
      if (xy.includes("R") || xy.includes("C")) i++; // skip original path token
      if (rel) hashFileIfExists(hash, join(repoRoot, rel), `dirty:${rel}`);
    }
  } else {
    // Deterministic fallback when git metadata is unavailable (e.g., exported tarball).
    hash.update("fallback-stat:\0");
    for (const dir of CONTENT_DIRS) {
      const abs = join(repoRoot, dir);
      if (!existsSync(abs)) {
        hash.update(`${dir}:missing\0`);
        continue;
      }
      const st = statSync(abs);
      hash.update(`${dir}:${st.mtimeMs}:${st.size}\0`);
    }
  }

  return hash.digest("hex").slice(0, 24);
}

export function reclaimStaleLockIfNeeded(lockDir: string, staleLockMs: number, now = Date.now()): boolean {
  if (!existsSync(lockDir)) return false;
  const ownerPath = join(lockDir, "owner.json");
  let stale = false;

  if (existsSync(ownerPath)) {
    try {
      const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as Partial<LockOwner>;
      const pidAlive = typeof owner.pid === "number" && isProcessAlive(owner.pid);
      const expired = typeof owner.startedAt === "number" && now - owner.startedAt > staleLockMs;
      if (!pidAlive || expired) stale = true;
    } catch {
      // Corrupt owner.json: check directory age before reclaiming.
      try {
        if (now - statSync(lockDir).mtimeMs > UNWRITTEN_LOCK_GRACE_MS) stale = true;
      } catch {
        return false;
      }
    }
  } else {
    try {
      if (now - statSync(lockDir).mtimeMs > UNWRITTEN_LOCK_GRACE_MS) stale = true;
    } catch {
      return false;
    }
  }

  if (!stale) return false;
  const trashPath = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lockDir, trashPath);
    rmSync(trashPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function touchCacheDir(cacheDir: string): void {
  const now = new Date();
  try {
    utimesSync(cacheDir, now, now);
  } catch {
    // Best-effort LRU timestamp update.
  }
}

export function pruneOldCacheEntries(cacheRoot: string, keepKey: string, maxEntries = DEFAULT_MAX_CACHE_ENTRIES): void {
  if (!existsSync(cacheRoot)) return;
  const entries: { name: string; mtimeMs: number }[] = [];
  for (const ent of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (ent.name === keepKey || ent.name.startsWith(".") || ent.name.endsWith(".lock")) continue;
    if (!/^[a-f0-9]{24}$/.test(ent.name)) continue;
    try {
      const st = statSync(join(cacheRoot, ent.name));
      entries.push({ name: ent.name, mtimeMs: st.mtimeMs });
    } catch {
      // ignore concurrent deletion
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const toDelete = entries.slice(Math.max(0, maxEntries - 1));
  for (const item of toDelete) {
    rmSync(join(cacheRoot, item.name), { recursive: true, force: true });
  }
}

function tryAcquireLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir);
    const owner: LockOwner = { pid: process.pid, startedAt: Date.now(), host: hostname() };
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify(owner));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    throw err;
  }
}

function describeLock(lockDir: string): string {
  const ownerPath = join(lockDir, "owner.json");
  if (!existsSync(ownerPath)) return `${lockDir} (no owner metadata)`;
  try {
    const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as Partial<LockOwner>;
    const ageSec = typeof owner.startedAt === "number" ? Math.round((Date.now() - owner.startedAt) / 1000) : -1;
    return `${lockDir} (pid=${owner.pid ?? "unknown"}, age=${ageSec}s)`;
  } catch {
    return `${lockDir} (unreadable owner metadata)`;
  }
}

function runBuilderSubprocessEffect(opts: {
  bunBin: string;
  builderScript: string;
  stagingDir: string;
  repoRoot: string;
  cacheKey: string;
  fullMode: boolean;
  buildTimeoutMs: number;
}): Effect.Effect<void, Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawn(opts.bunBin, [opts.builderScript, opts.stagingDir], {
            cwd: opts.repoRoot,
            stdio: ["pipe", "inherit", "inherit"],
            env: {
              ...process.env,
              SHRINCS_CACHE_PARENT_PID: String(process.pid),
              SHRINCS_CACHE_KEY: opts.cacheKey,
              SHRINCS_FULL_REAL_REPO_TESTS: opts.fullMode ? "1" : "0",
            },
          }),
        ),
        (proc) =>
          Effect.promise(async () => {
            if (proc.exitCode !== null || proc.signalCode !== null) return;
            try {
              proc.stdin?.end();
            } catch {
              // ignore
            }
            try {
              proc.kill("SIGTERM");
            } catch {
              return;
            }
            await new Promise<void>((resolveDone) => {
              const killTimer = setTimeout(() => {
                try {
                  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
                } catch {
                  // ignore
                }
                resolveDone();
              }, 1_000);
              killTimer.unref();
              proc.once("exit", () => {
                clearTimeout(killTimer);
                resolveDone();
              });
            });
          }),
      );

      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (err) => {
          resume(Effect.fail(new Error(`Failed to spawn real-repo cache builder (${opts.bunBin}): ${err.message}`)));
        });
        child.once("exit", (code, signal) => {
          if (code === 0) {
            resume(Effect.void);
          } else {
            resume(
              Effect.fail(
                new Error(
                  `Real-repo cache builder exited abnormally (code=${String(code)}, signal=${String(signal)}).`,
                ),
              ),
            );
          }
        });
      });
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(opts.buildTimeoutMs),
      orElse: () =>
        Effect.fail(
          new Error(`Real-repo cache builder timed out after ${Math.round(opts.buildTimeoutMs / 1000)}s.`),
        ),
    }),
  );
}

export function ensureRealRepoCacheEffect(
  opts: EnsureRealRepoCacheOptions,
): Effect.Effect<EnsureRealRepoCacheResult, Error> {
  return Effect.gen(function* () {
    const repoRoot = resolve(opts.repoRoot);
    const cacheRoot = resolve(opts.cacheRoot ?? resolveSharedCacheRoot());
    const fullMode = opts.fullMode ?? process.env.SHRINCS_FULL_REAL_REPO_TESTS === "1";
    const buildTimeoutMs = opts.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
    const waitTimeoutMs = opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    const maxEntries = opts.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    const builderScript = opts.builderScript ?? resolve(repoRoot, "scripts/test/build-real-repo-cache.ts");
    const bunBin = opts.bunBin ?? "bun";

    mkdirSync(cacheRoot, { recursive: true });
    const cacheKey = computeRealRepoCacheKey(repoRoot, fullMode);
    const finalDir = join(cacheRoot, cacheKey);
    const lockDir = join(cacheRoot, `${cacheKey}.lock`);

    if (isRealRepoCacheReady(finalDir)) {
      touchCacheDir(finalDir);
      return {
        ...readReadyRealRepoCache(finalDir),
        cacheKey,
        built: false,
      };
    }

    const deadline = Date.now() + waitTimeoutMs;
    while (true) {
      if (isRealRepoCacheReady(finalDir)) {
        touchCacheDir(finalDir);
        return {
          ...readReadyRealRepoCache(finalDir),
          cacheKey,
          built: false,
        };
      }

      if (tryAcquireLock(lockDir)) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(Effect.void, () =>
              Effect.sync(() => {
                rmSync(lockDir, { recursive: true, force: true });
              }),
            );

            if (isRealRepoCacheReady(finalDir)) {
              touchCacheDir(finalDir);
              return {
                ...readReadyRealRepoCache(finalDir),
                cacheKey,
                built: false,
              };
            }

            const stagingDir = join(cacheRoot, `.staging-${cacheKey}-${process.pid}-${randomUUID()}`);
            let published = false;
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                mkdirSync(stagingDir, { recursive: true });
              }),
              () =>
                Effect.sync(() => {
                  if (!published) rmSync(stagingDir, { recursive: true, force: true });
                }),
            );

            yield* runBuilderSubprocessEffect({
              bunBin,
              builderScript,
              stagingDir,
              repoRoot,
              cacheKey,
              fullMode,
              buildTimeoutMs,
            });

            if (!isRealRepoCacheReady(stagingDir)) {
              return yield* Effect.fail(
                new Error(`Real-repo cache builder finished without writing complete cache artifacts in ${stagingDir}.`),
              );
            }

            try {
              renameSync(stagingDir, finalDir);
              published = true;
            } catch (err) {
              if (isRealRepoCacheReady(finalDir)) {
                rmSync(stagingDir, { recursive: true, force: true });
                published = true;
              } else {
                return yield* Effect.fail(
                  new Error(`Failed to publish real-repo cache to ${finalDir}: ${(err as Error).message}`),
                );
              }
            }

            touchCacheDir(finalDir);
            pruneOldCacheEntries(cacheRoot, cacheKey, maxEntries);
            return {
              ...readReadyRealRepoCache(finalDir),
              cacheKey,
              built: true,
            };
          }),
        );
      }

      reclaimStaleLockIfNeeded(lockDir, staleLockMs);
      if (Date.now() >= deadline) {
        return yield* Effect.fail(
          new Error(
            `Timed out after ${Math.round(waitTimeoutMs / 1000)}s waiting for real-repo cache build lock ${describeLock(lockDir)}.`,
          ),
        );
      }
      yield* Effect.sleep(Duration.millis(100));
    }
  });
}

export async function ensureRealRepoCache(opts: EnsureRealRepoCacheOptions): Promise<EnsureRealRepoCacheResult> {
  const fiber = Effect.runFork(ensureRealRepoCacheEffect(opts));
  let interruptedBySignal: NodeJS.Signals | null = null;

  const onSignal = (sig: NodeJS.Signals) => {
    interruptedBySignal = sig;
    void Effect.runPromise(Fiber.interrupt(fiber));
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await Effect.runPromise(Fiber.join(fiber));
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (interruptedBySignal) {
      process.kill(process.pid, interruptedBySignal);
    }
  }
}
