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
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRepo } from "../../checker/src/loader.ts";
import { computeAskMentionsIndex, writePreloadedRepo } from "../../site/src/lib/preload.ts";
import { trimSnapshotForSite } from "../../site/src/lib/snapshot-trim.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SITE_DIR = join(REPO_ROOT, "site");
const ASTRO_BIN = join(SITE_DIR, "node_modules", ".bin", "astro");

/** Output subdirectories merged back from shards 1..N-1 into shard 0 (must cover every `partitionShardedRoute` page). */
export const SHARD_MERGE_DIRS = ["node", "findings", "questions", "leads", "people", join("activity", "page")] as const;

/** Exact sharded pages copied into worker shards (k >= 1), avoiding atlas/export/graph-data imports in workers. */
export const SHARD_WORKER_PAGES = [
  "node/[id].astro",
  "findings/[id].astro",
  "questions/[id].astro",
  "leads/[id].astro",
  "people/[key].astro",
  "activity/page/[page].astro",
] as const;

const SHARD_COPY_ENTRIES = [
  "astro.config.mjs",
  "package.json",
  "tsconfig.json",
  "brand",
  "public",
  "reading-notes",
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
  // Copy `src/` without `src/pages/`, then copy ONLY the 6 sharded routes into `src/pages/` so workers never
  // import/evaluate non-sharded index, Atlas, Graph, or bulk-export modules.
  const srcDir = join(SITE_DIR, "src");
  const dstSrcDir = join(shardRoot, "src");
  mkdirSync(dstSrcDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    if (entry === "pages") continue;
    cpSync(join(srcDir, entry), join(dstSrcDir, entry), { recursive: true });
  }
  const srcPagesDir = join(srcDir, "pages");
  const dstPagesDir = join(dstSrcDir, "pages");
  for (const relPage of SHARD_WORKER_PAGES) {
    const srcPage = join(srcPagesDir, relPage);
    const dstPage = join(dstPagesDir, relPage);
    mkdirSync(resolve(dstPage, ".."), { recursive: true });
    copyFileSync(srcPage, dstPage);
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
  apiSnapshot?: string;
  children: Set<ChildProcess>;
}): Promise<void> {
  return new Promise((done, fail) => {
    const workerStart = performance.now();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SHRINCS_PRELOADED_REPO_JSON: opts.preloadedJson,
      SITE_SHARD_COUNT: String(opts.shardCount),
      SITE_SHARD_INDEX: String(opts.shardIndex),
      ...(opts.apiSnapshot ? { API_SNAPSHOT: opts.apiSnapshot } : {}),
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
      if (code === 0) {
        const elapsedSec = ((performance.now() - workerStart) / 1000).toFixed(2);
        console.log(`[site-build] shard ${opts.shardIndex}/${opts.shardCount} completed in ${elapsedSec}s`);
        done();
      } else {
        fail(new Error(`astro build shard ${opts.shardIndex}/${opts.shardCount} exited with code ${code ?? signal ?? 1}`));
      }
    });
  });
}

export const SSR_ASSETS_SCHEMA = "shrincs-ssr-assets/1";

export interface SsrAssetsManifest {
  schema: typeof SSR_ASSETS_SCHEMA;
  stylesheets: string[];
  fonts: string[];
}

function findFirstIndexHtml(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir).sort();
  for (const name of entries) {
    const candidate = join(dir, name, "index.html");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function parseLinkTagAttr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? null;
}

/**
 * Inspect built HTML (preferring `/node/<id>/index.html`, with fallback to `/findings/<id>/index.html` and `/_astro/`)
 * and emit `data/ssr-assets.json` so `rust-api` SSR pages load the exact hashed stylesheets and fonts (ADR 0050).
 */
export function extractNodeSsrAssets(outDir: string): SsrAssetsManifest {
  const stylesheets: string[] = [];
  const fonts: string[] = [];
  const sampleHtml =
    findFirstIndexHtml(join(outDir, "node")) ??
    findFirstIndexHtml(join(outDir, "findings")) ??
    (existsSync(join(outDir, "index.html")) ? join(outDir, "index.html") : null);

  if (sampleHtml) {
    const html = readFileSync(sampleHtml, "utf8");
    const headEnd = html.indexOf("</head>");
    const head = headEnd >= 0 ? html.slice(0, headEnd) : html;
    for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
      const tag = m[0];
      const rel = (parseLinkTagAttr(tag, "rel") ?? "").toLowerCase();
      const href = parseLinkTagAttr(tag, "href") ?? "";
      if (!href.startsWith("/_astro/") && !href.startsWith("/fonts/")) continue;
      if (rel === "stylesheet" && href.endsWith(".css")) {
        if (!stylesheets.includes(href)) stylesheets.push(href);
      } else if (rel === "preload" && (parseLinkTagAttr(tag, "as") ?? "").toLowerCase() === "font") {
        if (!fonts.includes(href)) fonts.push(href);
      }
    }
  }

  const astroDir = join(outDir, "_astro");
  if (existsSync(astroDir)) {
    const assets = readdirSync(astroDir).sort();
    if (stylesheets.length === 0) {
      for (const re of [/^Base\.[^/]+\.css$/, /^pages-b\.[^/]+\.css$/]) {
        const hit = assets.find((a) => re.test(a));
        if (hit) stylesheets.push(`/_astro/${hit}`);
      }
    }
    if (fonts.length === 0) {
      for (const prefix of [
        "ibm-plex-sans-latin-400-normal.",
        "ibm-plex-sans-latin-600-normal.",
        "ibm-plex-mono-latin-400-normal.",
      ]) {
        const hit = assets.find((a) => a.startsWith(prefix) && a.endsWith(".woff2"));
        if (hit) fonts.push(`/_astro/${hit}`);
      }
    }
  }

  return { schema: SSR_ASSETS_SCHEMA, stylesheets, fonts };
}

export function writeSsrAssetsManifest(outDir: string): SsrAssetsManifest {
  const manifest = extractNodeSsrAssets(outDir);
  const dataDir = join(outDir, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "ssr-assets.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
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
    const askMentionsIndex = computeAskMentionsIndex(repo);
    writePreloadedRepo(preloadedJson, repo, { askMentionsIndex });
    const preloadSec = ((performance.now() - t0) / 1000).toFixed(2);

    // Trim API_SNAPSHOT once under Bun (which handles >512 MiB strings cleanly) so Node 22 Astro worker
    // shards never hit V8's 512 MiB string limit, without modifying the original snapshot file.
    let workerApiSnapshot: string | undefined;
    const rawSnapshotEnv = process.env.API_SNAPSHOT?.trim();
    if (rawSnapshotEnv) {
      const fromCwd = resolveFromCwd(rawSnapshotEnv, "");
      const snapshotSrcPath = existsSync(fromCwd)
        ? fromCwd
        : !isAbsolute(rawSnapshotEnv) && existsSync(resolve(SITE_DIR, rawSnapshotEnv))
          ? resolve(SITE_DIR, rawSnapshotEnv)
          : fromCwd;
      if (existsSync(snapshotSrcPath)) {
        const rawText = readFileSync(snapshotSrcPath, "utf8");
        const rawBytes = Buffer.byteLength(rawText, "utf8");
        const trimmed = trimSnapshotForSite(JSON.parse(rawText) as unknown);
        const trimmedText = JSON.stringify(trimmed);
        const trimmedBytes = Buffer.byteLength(trimmedText, "utf8");
        const trimmedPath = join(tmpDir, "api-snapshot-site.json");
        writeFileSync(trimmedPath, trimmedText);
        workerApiSnapshot = trimmedPath;
        const MiB = 1024 * 1024;
        console.log(
          `[site-build] trimmed snapshot ${(rawBytes / MiB).toFixed(1)} MiB -> ${(trimmedBytes / MiB).toFixed(1)} MiB`,
        );
      }
    }

    const totalRecords =
      repo.tasks.length +
      repo.graveyard.length +
      repo.findings.length +
      repo.coverage.length +
      repo.reviews.length +
      repo.nodes.length;

    const isSampled = process.env.SITE_SAMPLE_ROUTES === "1";
    const totalMemMb = Math.floor(totalmem() / (1024 * 1024));
    const maxShardsByMem = Math.max(1, Math.floor((totalMemMb - 2048) / 2800));
    const requestedShards = process.env.SITE_SHARDS ? Number.parseInt(process.env.SITE_SHARDS, 10) : 0;
    const shardCount = isSampled
      ? 1
      : requestedShards > 0
        ? Math.max(1, requestedShards)
        : totalRecords < 2000
          ? 1
          : Math.max(1, Math.min(availableParallelism(), maxShardsByMem, 8));

    // Budget V8 heaps from runner RAM. With lazy bodies.bin + shard-only worker pages, 16 GiB ubuntu-24.04 runs
    // 4 shards cleanly (primary=4400 MB, 3 workers=2800 MB each => 12.8 GB ceiling, leaving ~3.2 GB for OS/page cache).
    // On >=24 GiB / 64 GiB runners, scale proportionally with clean caps (primary<=14336 MB, workers<=8192 MB).
    const primaryHeapMb = shardCount === 1
      ? Math.min(16384, Math.max(4096, Math.floor(totalMemMb * 0.75)))
      : totalMemMb < 24576
        ? 4400
        : Math.min(14336, Math.max(4400, Math.floor(totalMemMb * 0.25)));
    const workerHeapMb = shardCount === 1
      ? primaryHeapMb
      : totalMemMb < 24576
        ? Math.max(2048, Math.min(2800, Math.floor((totalMemMb - 2048 - primaryHeapMb) / (shardCount - 1))))
        : Math.min(8192, Math.max(2800, Math.floor((totalMemMb - 2048 - primaryHeapMb) / (shardCount - 1))));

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
        apiSnapshot: workerApiSnapshot,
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

    const ssrAssets = writeSsrAssetsManifest(primaryOutAbs);
    const totalSec = ((performance.now() - t0) / 1000).toFixed(2);
    console.log(`[site-build] wrote data/ssr-assets.json (${ssrAssets.stylesheets.length} stylesheets, ${ssrAssets.fonts.length} fonts); completed in ${totalSec}s`);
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
