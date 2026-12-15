import { resolve } from "node:path";
import { isRealRepoCacheReady, touchCacheDir } from "./real-repo-cache-key.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

export default async function setup(): Promise<void> {
  const existing = process.env.SHRINCS_VITEST_CACHE_DIR;
  if (existing && isRealRepoCacheReady(existing)) {
    touchCacheDir(existing);
    return;
  }
  const { ensureRealRepoCache } = await import("./real-repo-cache.ts");
  const result = await ensureRealRepoCache({ repoRoot: REPO_ROOT });
  process.env.SHRINCS_VITEST_CACHE_DIR = result.cacheDir;
}
