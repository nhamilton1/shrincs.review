import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const CACHE_FORMAT_VERSION = "v2";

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
  "scripts/test/real-repo-cache-key.ts",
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

export interface ReadyRealRepoCache {
  cacheDir: string;
  jsonPath: string;
  sqlitePath: string;
  manifestPath: string;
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

export function touchCacheDir(cacheDir: string): void {
  const now = new Date();
  try {
    utimesSync(cacheDir, now, now);
  } catch {
    // Best-effort LRU timestamp update.
  }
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
