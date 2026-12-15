// Pre-loads a deterministic O(1) representative slice of REAL_ROOT under Bun (using native Bun.YAML.parse)
// and seeds a template SQLite database once per Vitest run (set SHRINCS_FULL_REAL_REPO_TESTS=1 for an unsliced load).
// Keeps unit-test runtime constant as live repository records scale past 60k+ files while `bun run validate`
// continues validating 100% of live records.
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRepo, type RecordCheckout } from "../../checker/src/loader.ts";
import { createApp } from "../../api/src/app.ts";
import { defaultConfig } from "../../api/src/context.ts";
import { openDb } from "../../api/src/db.ts";
import { FakeClock, FakeGitHub, POLICY, REAL_ROOT } from "../../api/test/helpers.ts";
import { CACHE_FORMAT_VERSION, isProcessAlive, type CacheManifest } from "./real-repo-cache-key.ts";

const cacheDir = process.argv[2];
if (!cacheDir) {
  console.error("usage: bun scripts/test/build-real-repo-cache.ts <cacheDir>");
  process.exit(2);
}

const rawParentPid = process.env.SHRINCS_CACHE_PARENT_PID;
const parentPid = rawParentPid ? Number(rawParentPid) : NaN;
const hasParentWatchdog = Number.isInteger(parentPid) && parentPid > 0;

function exitIfParentDead(): void {
  if (!hasParentWatchdog) return;
  if (process.ppid === 1 || !isProcessAlive(parentPid)) {
    process.exit(143);
  }
}

let watchdog: ReturnType<typeof setInterval> | undefined;
if (hasParentWatchdog) {
  process.stdin.resume();
  process.stdin.unref();
  process.stdin.once("end", () => process.exit(143));
  process.stdin.once("close", () => process.exit(143));
  watchdog = setInterval(exitIfParentDead, 500);
  watchdog.unref();
}

function defaultWalk(dir: string, pred: (p: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink() ? statSync(p).isDirectory() : ent.isDirectory()) defaultWalk(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

function buildSlicedCheckout(root: string): RecordCheckout {
  const findingsRoot = join(root, "findings");
  const coverageRoot = join(root, "findings", "coverage");
  const graveyardRoot = join(root, "graveyard");
  const reviewsRoot = join(root, "reviews");
  const tasksRoot = join(root, "tasks");

  // 1. Select representative FND-* directories: early seed/R0-R1 findings + newest R4 findings + stratum/witness anchors.
  const allFindingDirs = existsSync(findingsRoot)
    ? readdirSync(findingsRoot).filter((n) => /^FND-\d{6,}$/.test(n) && existsSync(join(findingsRoot, n, "finding.md"))).sort()
    : [];
  const selectedFindings = new Set<string>([
    ...allFindingDirs.slice(0, 180),
    ...allFindingDirs.slice(-60),
  ]);
  let witnessFindings = 0;
  for (const name of allFindingDirs) {
    if (selectedFindings.has(name)) continue;
    const raw = readFileSync(join(findingsRoot, name, "finding.md"), "utf8");
    if (raw.includes("COD-net-node-p2mr-witness") || raw.includes("auxiliary-apps") || raw.includes("core-node")) {
      selectedFindings.add(name);
      if (++witnessFindings >= 25) break;
    }
  }
  const keptFindingList = [...selectedFindings].sort();

  // 2. Select representative coverage, graveyard, and top-level review files.
  function pickHeadTailAndMatches(dir: string, re: RegExp, head: number, tail: number, needles: string[], maxMatches: number): string[] {
    if (!existsSync(dir)) return [];
    const names = readdirSync(dir).filter((n) => re.test(n)).sort();
    const chosen = new Set<string>([...names.slice(0, head), ...names.slice(-tail)]);
    let matched = 0;
    if (needles.length > 0) {
      for (const n of names) {
        if (chosen.has(n)) continue;
        const raw = readFileSync(join(dir, n), "utf8");
        if (needles.some((needle) => raw.includes(needle))) {
          chosen.add(n);
          if (++matched >= maxMatches) break;
        }
      }
    }
    return [...chosen].sort().map((n) => join(dir, n));
  }

  const keptCoverage = pickHeadTailAndMatches(coverageRoot, /^COV-.+\.md$/, 140, 40, ["PIN-R4-", "PIN-R1-"], 30);
  const keptGraveyard = pickHeadTailAndMatches(
    graveyardRoot,
    /^GRV-\d+\.md$/,
    140,
    50,
    ["COD-net-node-p2mr-witness", "IMP-net-wallet", "IMP-net-explorer", "IMP-net-node"],
    35,
  );
  const keptReviews = pickHeadTailAndMatches(reviewsRoot, /^REV-\d+\.md$/, 140, 40, [], 0);

  // Collect any TASK-* IDs referenced inside our selected records so lineage & task joins stay complete.
  const referencedTasks = new Set<string>(["TASK-000007", "TASK-000301", "TASK-000302", "TASK-000303", "TASK-000304", "TASK-000305"]);
  const TASK_REF_RE = /TASK-\d{6,}/g;
  const harvestTaskRefs = (raw: string) => {
    for (const m of raw.matchAll(TASK_REF_RE)) referencedTasks.add(m[0]);
  };
  for (const fnd of keptFindingList) harvestTaskRefs(readFileSync(join(findingsRoot, fnd, "finding.md"), "utf8"));
  for (const p of keptGraveyard) harvestTaskRefs(readFileSync(p, "utf8"));
  for (const p of keptCoverage) harvestTaskRefs(readFileSync(p, "utf8"));
  for (const p of keptReviews) harvestTaskRefs(readFileSync(p, "utf8"));

  // 3. Select representative TASK-* files: Day-1 seed pack + R1/R3/R4 seeds + maintainer-directed lead-research + open finding-reviews + referenced tasks.
  const allTaskNames = existsSync(tasksRoot)
    ? readdirSync(tasksRoot).filter((n) => /^TASK-\d+\.md$/.test(n)).sort()
    : [];
  const chosenTasks = new Set<string>([
    ...allTaskNames.slice(0, 360),
    ...allTaskNames.slice(-40),
  ]);
  for (const id of referencedTasks) {
    const fname = `${id}.md`;
    if (existsSync(join(tasksRoot, fname))) chosenTasks.add(fname);
  }
  // Maintainer GitHub user IDs from governance/maintainers.yaml (Rob1Ham, portlandhodl, nhamilton1)
  let directedCount = 0;
  let findingReviewCount = 0;
  for (const fname of allTaskNames) {
    if (chosenTasks.has(fname)) continue;
    if (directedCount >= 40 && findingReviewCount >= 40) break;
    const raw = readFileSync(join(tasksRoot, fname), "utf8");
    const end = raw.indexOf("\n---", 4);
    const fm = end > 0 ? raw.slice(0, end) : raw;
    if (
      directedCount < 40 &&
      fm.includes("kind: lead-research") &&
      (fm.includes("6456095") || fm.includes("3104223") || fm.includes("86306035"))
    ) {
      chosenTasks.add(fname);
      directedCount++;
    } else if (findingReviewCount < 40 && fm.includes("kind: finding-review")) {
      chosenTasks.add(fname);
      findingReviewCount++;
    }
  }
  const keptTasks = [...chosenTasks].sort().map((n) => join(tasksRoot, n));

  return {
    exists: existsSync,
    read: (p: string) => readFileSync(p, "utf8"),
    list(dir: string): string[] {
      if (dir === findingsRoot) return keptFindingList;
      return readdirSync(dir);
    },
    walk(dir: string, pred: (p: string) => boolean): string[] {
      if (dir === tasksRoot) return keptTasks.filter(pred);
      if (dir === coverageRoot) return keptCoverage.filter(pred);
      if (dir === graveyardRoot) return keptGraveyard.filter(pred);
      if (dir === reviewsRoot) return keptReviews.filter(pred);
      return defaultWalk(dir, pred);
    },
  };
}

exitIfParentDead();
const fullMode = process.env.SHRINCS_FULL_REAL_REPO_TESTS === "1";
const repo = fullMode
  ? loadRepo(REAL_ROOT)
  : loadRepo(REAL_ROOT, undefined, undefined, undefined, buildSlicedCheckout(REAL_ROOT));

exitIfParentDead();
const jsonTmp = join(cacheDir, "real-repo.json.tmp");
writeFileSync(jsonTmp, JSON.stringify(repo));
renameSync(jsonTmp, join(cacheDir, "real-repo.json"));

exitIfParentDead();
const sqliteTmp = join(cacheDir, "real-repo.sqlite.tmp");
const db = openDb(sqliteTmp);
const app = createApp({
  db,
  clock: new FakeClock(),
  github: new FakeGitHub(),
  repoRoot: REAL_ROOT,
  config: defaultConfig({ adminHttpControls: true }),
  secrets: { internalHmacKey: "0".repeat(64), addressHashKey: "0".repeat(32), botRequestKey: "0".repeat(32) },
  random: () => 0,
  policy: POLICY,
  repo,
});
await app.app.dispose();
db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
db.close();
renameSync(sqliteTmp, join(cacheDir, "real-repo.sqlite"));

exitIfParentDead();
const manifest: CacheManifest = {
  version: CACHE_FORMAT_VERSION,
  cacheKey: process.env.SHRINCS_CACHE_KEY ?? "standalone",
  fullMode,
  createdAt: new Date().toISOString(),
};
const manifestTmp = join(cacheDir, "manifest.json.tmp");
writeFileSync(manifestTmp, JSON.stringify(manifest));
renameSync(manifestTmp, join(cacheDir, "manifest.json"));

if (watchdog) clearInterval(watchdog);
if (hasParentWatchdog) process.stdin.pause();
