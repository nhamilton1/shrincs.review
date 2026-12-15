import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeRealRepoCacheKey, resolveSharedCacheRoot } from "./real-repo-cache-key.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

export default function setup(): () => void {
  const fullMode = process.env.SHRINCS_FULL_REAL_REPO_TESTS === "1";
  const cacheRoot = resolveSharedCacheRoot();
  const cacheKey = computeRealRepoCacheKey(REPO_ROOT, fullMode);
  const runTmpDir = mkdtempSync(join(tmpdir(), "shrincs-vitest-run-"));

  process.env.SHRINCS_VITEST_CACHE_DIR = join(cacheRoot, cacheKey);
  process.env.SHRINCS_VITEST_RUN_TMP_DIR = runTmpDir;

  return () => {
    rmSync(runTmpDir, { recursive: true, force: true });
  };
}
