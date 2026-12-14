import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseFrontMatter } from "./frontmatter.ts";
import { err, type Issue } from "./issues.ts";
import type { RecordCache } from "./record-cache.ts";
import { nodeKindOf, type RecordKind } from "./schema.ts";
import type {
  CommonFrontMatter, DecisionFrontMatter, FindingBundle, FindingFrontMatter, GovernanceRoster, GraveyardFrontMatter,
  LeadFrontMatter, PersonFile, PinFrontMatter, RecordFile, RepoContent, ReviewFrontMatter, TaskFrontMatter,
  WithdrawalFrontMatter,
} from "./model.ts";

function walk(dir: string, pred: (p: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  // Directory entries carry their type: one stat per symlink instead of one per file (~23,000 per tree).
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink() ? statSync(p).isDirectory() : ent.isDirectory()) walk(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

/** Repo paths in records and issues always use "/", whatever the platform's separator is (Windows: "\\"). */
export function toPosix(p: string): string {
  return p.includes("\\") ? p.split("\\").join("/") : p;
}

/** Path of `abs` below `root` with "/" separators. `rel` is injectable so tests can pass `path.win32.relative`. */
export function repoPath(root: string, abs: string, rel: (from: string, to: string) => string = relative): string {
  return toPosix(rel(root, abs));
}

/** Predicate for `walk`: does the file name (not the whole native path) match `re`? `base` is injectable for tests. */
export function nameMatches(re: RegExp, base: (p: string) => string = basename): (p: string) => boolean {
  return (p) => re.test(base(p));
}

/** Adapter records live at crosstest/adapters/ADP-<x>/ADP-<x>.md; `p` may be a native path. */
export function isAdapterRecord(p: string): boolean {
  return /\/ADP-[^/]+\/ADP-[^/]+\.md$/.test(toPosix(p));
}

export function readRecord<F>(root: string, abs: string, cache?: RecordCache): RecordFile<F> {
  const rel = repoPath(root, abs);
  const text = readFileSync(abs, "utf8");
  const parse = (): RecordFile<F> => {
    const { data, body } = parseFrontMatter(text, rel);
    return { path: rel, data: data as F, body };
  };
  return cache ? cache.record(rel, text, parse) : parse();
}

export type OnRecordHook = (rec: RecordFile<unknown>, kind: RecordKind | undefined) => void;

const PIN_FILE = /^PIN-R\d+-.+\.md$/;

/** Read only the front matter of baseline pin files, skipping malformed ones (reported by loadRepo). */
export function loadPinDataSync(root: string): PinFrontMatter[] {
  const out: PinFrontMatter[] = [];
  for (const abs of walk(join(root, "baseline"), nameMatches(PIN_FILE))) {
    try {
      const rel = repoPath(root, abs);
      out.push(parseFrontMatter(readFileSync(abs, "utf8"), rel).data as unknown as PinFrontMatter);
    } catch {
      // reported by loadRepo
    }
  }
  return out;
}

/**
 * Optional sink: when the caller passes an issue list, malformed files are reported there (rule `schema.front-matter`)
 * and skipped instead of aborting the whole load. Without a sink the loader throws, as before.
 */
function tryRead<F>(
  root: string,
  abs: string,
  issues?: Issue[],
  cache?: RecordCache,
  onRecord?: OnRecordHook,
  kindOf?: RecordKind | ((path: string) => RecordKind | undefined),
): RecordFile<F>[] {
  let rec: RecordFile<F>;
  if (!issues) {
    rec = readRecord<F>(root, abs, cache);
  } else {
    try {
      rec = readRecord<F>(root, abs, cache);
    } catch (e) {
      const rel = repoPath(root, abs);
      issues.push(err(rel, "schema.front-matter", (e as Error).message.replace(`${rel}: `, "")));
      return [];
    }
  }
  // Outside the parse try: a failing hook is a command failure, never a front-matter issue of this file.
  if (onRecord) onRecord(rec as RecordFile<unknown>, typeof kindOf === "function" ? kindOf(rec.path) : kindOf);
  return [rec];
}

/**
 * Cooperative async variant of `loadRepo` that yields to the event loop every `yieldEvery` files so large repos
 * do not stall HTTP request handling on a single-threaded server.
 */
export async function loadRepoAsync(root: string, issues?: Issue[], yieldEvery = 25): Promise<RepoContent> {
  // Keep the Effect runtime off the synchronous checker and Lambda import path.
  const { runRepoLoad } = await import("./repo-load.ts");
  return runRepoLoad(root, issues, yieldEvery);
}

function recordReader(root: string, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook) {
  return <F>(dir: string, re: RegExp, kindOf?: RecordKind | ((path: string) => RecordKind | undefined)): RecordFile<F>[] =>
    walk(join(root, dir), nameMatches(re)).flatMap((p) => tryRead<F>(root, p, issues, cache, onRecord, kindOf));
}

/** Governance files in diagnostic order, shared by synchronous and concurrent reads. */
export function governancePaths(root: string) {
  const g = join(root, "governance");
  return {
    maintainers: join(g, "maintainers.yaml"),
    badges: join(g, "badges.yaml"),
    exceptions: join(g, "exceptions.yaml"),
    conflicts: join(g, "conflicts.yaml"),
    throughput: join(g, "throughput.yaml"),
    implementers: join(g, "implementers.yaml"),
    org_admins: join(g, "org-admins.yaml"),
  } satisfies Record<keyof GovernanceRoster, string>;
}

/** Missing files default to empty lists; read and YAML errors share the same strict/collecting policy. */
export function parseGovernance(
  paths: ReturnType<typeof governancePaths>, read: (path: string) => string | undefined, issues?: Issue[],
): GovernanceRoster {
  const roster: GovernanceRoster = { maintainers: [], badges: [], exceptions: [], conflicts: [] };
  function load<K extends keyof GovernanceRoster>(key: K) {
    const path = paths[key];
    try {
      const text = read(path);
      const data = text === undefined ? undefined : parseYaml(text, { schema: "core", uniqueKeys: true }) as GovernanceRoster;
      roster[key] = data?.[key] ?? [];
    } catch (e) {
      if (!issues) throw e;
      issues.push(err(path, "schema.yaml", (e as Error).message));
      roster[key] = [];
    }
  }
  for (const key of Object.keys(paths) as (keyof GovernanceRoster)[]) load(key);
  return roster;
}

/** Synchronous adapter for callers that do not load the Effect runtime. */
export function loadGovernance(root: string, issues?: Issue[]): GovernanceRoster {
  return parseGovernance(governancePaths(root), (path) => existsSync(path) ? readFileSync(path, "utf8") : undefined, issues);
}

export function loadFindings(root: string, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook): FindingBundle[] {
  const records = recordReader(root, issues, cache, onRecord);
  const base = join(root, "findings");
  if (!existsSync(base)) return [];
  const out: FindingBundle[] = [];
  for (const name of readdirSync(base).sort()) {
    if (!/^FND-\d{6,}$/.test(name)) continue;
    const dir = join(base, name);
    const findingPath = join(dir, "finding.md");
    if (!existsSync(findingPath)) continue;
    const withdrawalPath = join(dir, "withdrawal.md");
    const findingRec = tryRead<FindingFrontMatter>(root, findingPath, issues, cache, onRecord, "finding")[0];
    if (!findingRec) continue;
    out.push({
      dir: repoPath(root, dir),
      finding: findingRec,
      reviews: records<ReviewFrontMatter>(relative(root, join(dir, "reviews")), /^REV-\d+\.md$/, "review"),
      decisions: records<DecisionFrontMatter>(relative(root, join(dir, "decisions")), /^DEC-\d+\.md$/, "decision"),
      withdrawal: existsSync(withdrawalPath) ? tryRead<WithdrawalFrontMatter>(root, withdrawalPath, issues, cache, onRecord, "withdrawal")[0] : undefined,
      evidence: walk(join(dir, "evidence"), () => true).map((p) => repoPath(root, p)),
    });
  }
  return out;
}

/**
 * Load every record in a repo checkout. Throws on malformed front matter (CI rejects those, REQ-1101),
 * unless `issues` is given, in which case malformed files are reported there and skipped. With a `cache`, files
 * whose text was parsed before (by this cache) are not parsed again, and the records returned are shared and frozen.
 */
export function loadRepo(root: string, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook): RepoContent {
  if (!cache) return loadRepoWith(root, issues, undefined, onRecord);
  cache.beginLoad();
  try {
    return loadRepoWith(root, issues, cache, onRecord);
  } finally {
    cache.endLoad();
  }
}

function loadRepoWith(root: string, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook): RepoContent {
  const records = recordReader(root, issues, cache, onRecord);
  const currentPath = join(root, "baseline", "CURRENT");
  const baselineCurrent = existsSync(currentPath) ? readFileSync(currentPath, "utf8").trim() : "R0";
  const nodes = [
    ...records<CommonFrontMatter>("graph", /^(CON|SPC|COD|IMP|QST)-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("explainer/modules", /^EXP-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("proofs/registry", /^PRF-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("crosstest/vectors", /^TVS-.+\.md$/, nodeKindOf),
    ...walk(join(root, "crosstest/adapters"), isAdapterRecord).map((p) => {
      const rec = readRecord<CommonFrontMatter>(root, p, cache);
      if (onRecord) onRecord(rec as RecordFile<unknown>, nodeKindOf(rec.path));
      return rec;
    }),
  ];
  return {
    root,
    baselineCurrent,
    pins: records<PinFrontMatter>("baseline", PIN_FILE, "baseline-pin"),
    tasks: records<TaskFrontMatter>("tasks", /^TASK-\d+\.md$/, "task"),
    findings: loadFindings(root, issues, cache, onRecord),
    reviews: records<ReviewFrontMatter>("reviews", /^REV-\d+\.md$/, "review"),
    decisions: records<DecisionFrontMatter>("decisions", /^DEC-\d+\.md$/, "decision"),
    leads: records<LeadFrontMatter>("leads", /^LEAD-\d+\.md$/, "lead"),
    graveyard: records<GraveyardFrontMatter>("graveyard", /^GRV-\d+\.md$/, "graveyard"),
    nodes,
    coverage: records<Record<string, unknown>>("findings/coverage", /^COV-.+\.md$/, "coverage"),
    people: records<PersonFile>("people", /^u\d+\.md$/, "person"),
    governance: loadGovernance(root, issues),
  };
}
