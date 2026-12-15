import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { Duration, Effect, Fiber } from "effect";
import {
  CACHE_FORMAT_VERSION,
  computeRealRepoCacheKey,
  isProcessAlive,
  isRealRepoCacheReady,
  readReadyRealRepoCache,
  resolveSharedCacheRoot,
  touchCacheDir,
  type CacheManifest,
  type ReadyRealRepoCache,
} from "./real-repo-cache-key.ts";

export {
  CACHE_FORMAT_VERSION,
  computeRealRepoCacheKey,
  isProcessAlive,
  isRealRepoCacheReady,
  readReadyRealRepoCache,
  resolveSharedCacheRoot,
  touchCacheDir,
  type CacheManifest,
  type ReadyRealRepoCache,
};

const DEFAULT_BUILD_TIMEOUT_MS = 180_000;
const DEFAULT_WAIT_TIMEOUT_MS = 180_000;
const DEFAULT_STALE_LOCK_MS = 180_000;
const DEFAULT_MAX_CACHE_ENTRIES = 4;
const UNWRITTEN_LOCK_GRACE_MS = 5_000;

export interface LockOwner {
  pid: number;
  startedAt: number;
  host: string;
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
          spawn(opts.bunBin, ["--smol", opts.builderScript, opts.stagingDir], {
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
