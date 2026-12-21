// Fast static site builder:
// 1. Pre-parses CONTENT_ROOT once under Bun (using native Bun.YAML.parse) into a temporary JSON file so Node
//    Astro workers load 60k+ records via JSON.parse in <1s instead of 50s+ of single-threaded JS YAML parsing.
// 2. For full production builds, shards heavy O(N) static routes (/node/[id]/, /findings/[id]/, /questions/[id]/, /leads/[id]/, /people/[key]/, /activity/page/[page]/)
//    across isolated parallel Astro workspace roots (each with its own private .astro/ and .vite-cache/ directories
//    so concurrent ContentLayer and Vite dependency optimizers never race on atomic renames), then merges outputs.
// 3. Honors SITE_SAMPLE_ROUTES=1 (single-worker stratified live-corpus verification build for merge-group CI).
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRepo } from "../../checker/src/loader.ts";
import { writePreloadedRepo } from "../../site/src/lib/preload.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SITE_DIR = join(REPO_ROOT, "site");
const ASTRO_BIN = join(SITE_DIR, "node_modules", ".bin", "astro");

/** Output subdirectories merged back from shards 1..N-1 into shard 0 (must cover every `partitionShardedRoute` page). */
export const SHARD_MERGE_DIRS = ["node", "findings", "questions", "leads", "people", join("activity", "page")] as const;

const SHARD_COPY_ENTRIES = [
  "astro.config.mjs",
  "package.json",
  "tsconfig.json",
  "brand",
  "public",
  "reading-notes",
  "src",
];

function resolveFromCwd(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

export function parseOutDirArg(
  argv: string[],
  envOutDir: string | undefined = process.env.SITE_OUT_DIR,
): { outDir: string; passthrough: string[] } {
  const passthrough: string[] = [];
  let outDir = envOutDir || "dist";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--outDir") {
      if (i + 1 >= argv.length) throw new Error("--outDir requires a value");
      outDir = argv[++i]!;
    } else if (arg.startsWith("--outDir=")) {
      outDir = arg.slice("--outDir=".length);
    } else {
      passthrough.push(arg);
    }
  }
  return { outDir, passthrough };
}

export function resolveSafeOutDir(
  outDir: string,
  siteDir: string = SITE_DIR,
  repoRoot: string = REPO_ROOT,
): string {
  if (!outDir || outDir.trim().length === 0) {
    throw new Error("Refusing empty --outDir / SITE_OUT_DIR");
  }
  const normSite = resolve(siteDir);
  const normRepo = resolve(repoRoot);
  const primaryOutAbs = resolve(normSite, outDir);
  const fsRoot = parse(primaryOutAbs).root;
  if (
    primaryOutAbs === normSite ||
    primaryOutAbs === normRepo ||
    primaryOutAbs === fsRoot ||
    normSite.startsWith(primaryOutAbs + sep) ||
    normRepo.startsWith(primaryOutAbs + sep)
  ) {
    throw new Error(`Refusing to clean dangerous outDir "${outDir}" (resolved to ${primaryOutAbs})`);
  }
  return primaryOutAbs;
}

function prepareShardRoot(shardIndex: number): string {
  const shardRoot = join(REPO_ROOT, `.site-shard-${shardIndex}`);
  rmSync(shardRoot, { recursive: true, force: true });
  mkdirSync(shardRoot, { recursive: true });
  for (const entry of SHARD_COPY_ENTRIES) {
    const src = join(SITE_DIR, entry);
    if (existsSync(src)) {
      cpSync(src, join(shardRoot, entry), { recursive: true });
    }
  }
  symlinkSync(join(SITE_DIR, "node_modules"), join(shardRoot, "node_modules"), "dir");
  return shardRoot;
}

function runAstroWorker(opts: {
  workDir: string;
  outDir: string;
  passthrough: string[];
  shardIndex: number;
  shardCount: number;
  heapMb: number;
  preloadedJson: string;
  children: Set<ChildProcess>;
}): Promise<void> {
  return new Promise((done, fail) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SHRINCS_PRELOADED_REPO_JSON: opts.preloadedJson,
      SITE_SHARD_COUNT: String(opts.shardCount),
      SITE_SHARD_INDEX: String(opts.shardIndex),
    };
    // Prevent an outer NODE_OPTIONS=--max-old-space-size=12288 from multiplying across N parallel workers on 16 GB runners.
    delete env.NODE_OPTIONS;
    const args = [
      `--max-old-space-size=${opts.heapMb}`,
      ASTRO_BIN,
      "build",
      "--outDir",
      opts.outDir,
      ...opts.passthrough,
    ];
    const stdio: ("ignore" | "inherit")[] = opts.shardIndex === 0 ? ["ignore", "inherit", "inherit"] : ["ignore", "ignore", "inherit"];
    const child = spawn("node", args, { cwd: opts.workDir, env, stdio });
    opts.children.add(child);
    child.on("error", (err) => {
      opts.children.delete(child);
      fail(err);
    });
    child.on("close", (code, signal) => {
      opts.children.delete(child);
      if (code === 0) done();
      else fail(new Error(`astro build shard ${opts.shardIndex}/${opts.shardCount} exited with code ${code ?? signal ?? 1}`));
    });
  });
}

function mergeDirectoryChildren(srcDir: string, dstDir: string): void {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true });
  for (const name of readdirSync(srcDir)) {
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    if (!existsSync(dst)) {
      renameSync(src, dst);
    } else if (statSync(src).isDirectory() && statSync(dst).isDirectory()) {
      mergeDirectoryChildren(src, dst);
    }
  }
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const { outDir, passthrough } = parseOutDirArg(process.argv.slice(2));
  const primaryOutAbs = resolveSafeOutDir(outDir);
  const contentRoot = resolveFromCwd(process.env.CONTENT_ROOT, REPO_ROOT);
  const tmpDir = mkdtempSync(join(tmpdir(), "shrincs-site-preload-"));
  const preloadedJson = join(tmpDir, "repo.jsonl");
  const shardRoots: string[] = [];

  try {
    const repo = loadRepo(contentRoot);
    writePreloadedRepo(preloadedJson, repo);
    const preloadSec = ((performance.now() - t0) / 1000).toFixed(2);

    const totalRecords =
      repo.tasks.length +
      repo.graveyard.length +
      repo.findings.length +
      repo.coverage.length +
      repo.reviews.length +
      repo.nodes.length;

    const isSampled = process.env.SITE_SAMPLE_ROUTES === "1";
    const totalMemMb = Math.floor(totalmem() / (1024 * 1024));
    const maxShardsByMem = Math.max(1, Math.floor((totalMemMb - 2048) / 4800));
    const requestedShards = process.env.SITE_SHARDS ? Number.parseInt(process.env.SITE_SHARDS, 10) : 0;
    const shardCount = isSampled || totalRecords < 2000
      ? 1
      : Math.max(1, requestedShards || Math.min(availableParallelism(), maxShardsByMem, 8));

    const workerHeapMb = shardCount === 1
      ? Math.min(16384, Math.max(4096, Math.floor(totalMemMb * 0.75)))
      : Math.min(10240, Math.max(3072, Math.floor((totalMemMb - 2048) / shardCount)));
    // Shard 0 renders all non-sharded index/aggregate pages (/graveyard/, /findings/, /atlas/, /results.txt) in
    // addition to its sharded slice; give it extra V8 headroom on >=32 GiB runners so 180k+ records never OOM it.
    const primaryHeapMb = shardCount === 1
      ? workerHeapMb
      : totalMemMb >= 32768
        ? Math.min(14336, Math.max(workerHeapMb, Math.floor(totalMemMb * 0.25)))
        : workerHeapMb;

    rmSync(primaryOutAbs, { recursive: true, force: true });

    for (let k = 1; k < shardCount; k++) {
      shardRoots.push(prepareShardRoot(k));
    }

    console.log(`[site-build] preloaded ${totalRecords} records under Bun in ${preloadSec}s (shards=${shardCount}, sampled=${isSampled}, heap=${primaryHeapMb}MB/${workerHeapMb}MB)`);

    const children = new Set<ChildProcess>();
    const workerPromises = Array.from({ length: shardCount }, (_, k) =>
      runAstroWorker({
        workDir: k === 0 ? SITE_DIR : shardRoots[k - 1]!,
        outDir: k === 0 ? primaryOutAbs : join(shardRoots[k - 1]!, "dist"),
        passthrough,
        shardIndex: k,
        shardCount,
        heapMb: k === 0 ? primaryHeapMb : workerHeapMb,
        preloadedJson,
        children,
      }),
    );
    try {
      await Promise.all(workerPromises);
    } catch (err) {
      // Stop and await surviving shard workers before `finally` deletes their `.site-shard-*` working directories.
      for (const child of children) {
        try { child.kill("SIGTERM"); } catch { /* best effort */ }
      }
      const killTimer = setTimeout(() => {
        for (const child of children) {
          try { child.kill("SIGKILL"); } catch { /* best effort */ }
        }
      }, 5_000);
      killTimer.unref();
      await Promise.allSettled(workerPromises);
      clearTimeout(killTimer);
      throw err;
    }

    for (let k = 1; k < shardCount; k++) {
      const shardDist = join(shardRoots[k - 1]!, "dist");
      const shardAstro = join(shardDist, "_astro");
      const primaryAstro = join(primaryOutAbs, "_astro");
      if (existsSync(shardAstro)) {
        mkdirSync(primaryAstro, { recursive: true });
        for (const asset of readdirSync(shardAstro)) {
          const dst = join(primaryAstro, asset);
          if (!existsSync(dst)) copyFileSync(join(shardAstro, asset), dst);
        }
      }
      for (const rel of SHARD_MERGE_DIRS) {
        mergeDirectoryChildren(join(shardDist, rel), join(primaryOutAbs, rel));
      }
    }

    const totalSec = ((performance.now() - t0) / 1000).toFixed(2);
    console.log(`[site-build] completed in ${totalSec}s`);
  } finally {
    for (const root of shardRoots) {
      rmSync(root, { recursive: true, force: true });
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`[site-build] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
