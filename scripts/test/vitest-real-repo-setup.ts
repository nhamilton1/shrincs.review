import { resolve } from "node:path";
import { ensureRealRepoCache } from "./real-repo-cache.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

export default async function setup(): Promise<void> {
  const result = await ensureRealRepoCache({ repoRoot: REPO_ROOT });
  process.env.SHRINCS_VITEST_CACHE_DIR = result.cacheDir;
}
