import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadCampaignsSync } from "./campaigns.ts";
import { frontMatterOnly, parseFrontMatter, parseFrontMatterBytes } from "./frontmatter.ts";
import { PIN_FILE } from "./ids.ts";
import { err, type Issue } from "./issues.ts";
import type { RecordCache } from "./record-cache.ts";
import { nodeKindOf, type RecordKind } from "./schema.ts";
import type {
  CommonFrontMatter, DecisionFrontMatter, FindingBundle, FindingFrontMatter, GovernanceRoster, GraveyardFrontMatter,
  LeadFrontMatter, PersonFile, PinFrontMatter, RecordFile, RepoContent, ReviewFrontMatter, TaskFrontMatter,
  WithdrawalFrontMatter,
} from "./model.ts";

/** True when `path` exists and its realpath stays within `rootReal`. */
export function isContainedPath(path: string, rootReal: string): boolean {
  if (!rootReal) return false;
  try {
    const real = realpathSync(path);
    return real === rootReal || real.startsWith(`${rootReal}${sep}`);
  } catch {
    return false;
  }
}

/** Resolve a symlink only when its real target exists and stays within `rootReal`. */
export function resolveContainedSymlink(path: string, rootReal: string): { real: string; isDir: boolean; dirKey?: string } | undefined {
  if (!rootReal) return undefined;
  try {
    const real = realpathSync(path);
    if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) return undefined;
    const st = statSync(real);
    return st.isDirectory() ? { real, isDir: true, dirKey: `${st.dev}:${st.ino}` } : { real, isDir: false };
  } catch {
    return undefined;
  }
}

export function safeWalk(dir: string, pred: (p: string) => boolean, root = dir, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  let rootReal: string | undefined;
  let visitedDirs: Set<string> | undefined;
  const getRootReal = () => {
    if (rootReal === undefined) {
      try {
        rootReal = realpathSync(root);
      } catch {
        rootReal = "";
      }
    }
    return rootReal;
  };
  if (!isContainedPath(dir, getRootReal())) return out;
  const visit = (cur: string) => {
    // Directory entries carry their type: zero stat calls for regular files/dirs (~23,000 per tree).
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const p = join(cur, ent.name);
      if (ent.isDirectory()) {
        if (visitedDirs) {
          try {
            const st = statSync(p);
            const key = `${st.dev}:${st.ino}`;
            if (visitedDirs.has(key)) continue;
            visitedDirs.add(key);
          } catch {
            continue;
          }
        }
        visit(p);
      } else if (ent.isFile()) {
        if (pred(p)) out.push(p);
      } else if (ent.isSymbolicLink()) {
        const rr = getRootReal();
        if (!rr) continue;
        const resolved = resolveContainedSymlink(p, rr);
        if (!resolved) continue;
        if (resolved.isDir) {
          if (!visitedDirs) {
            visitedDirs = new Set();
            try {
              const stRoot = statSync(rr);
              visitedDirs.add(`${stRoot.dev}:${stRoot.ino}`);
              const stCur = statSync(cur);
              visitedDirs.add(`${stCur.dev}:${stCur.ino}`);
            } catch {
              // ignore
            }
          }
          if (resolved.dirKey && visitedDirs.has(resolved.dirKey)) continue;
          if (resolved.dirKey) visitedDirs.add(resolved.dirKey);
          visit(p);
        } else if (pred(p)) {
          out.push(p);
        }
      }
    }
  };
  visit(dir);
  return out;
}

function walk(dir: string, pred: (p: string) => boolean, root = dir): string[] {
  return safeWalk(dir, pred, root);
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

/** Synchronous checkout operations. Walks must match the disk loader's sorted depth-first order. */
export interface RecordCheckout {
  walk(dir: string, pred: (path: string) => boolean): string[];
  list(dir: string): string[];
  exists(path: string): boolean;
  read(path: string): string;
  /** Raw bytes when available (avoids decoding bodies in byte-oriented caches). */
  readBytes?(path: string): Uint8Array;
}

/** A cache that can key records by raw file bytes instead of a decoded text string. */
interface ByteRecordCache {
  recordBytes<F>(path: string, bytes: Uint8Array, parse: () => { data: F; body: Uint8Array }): RecordFile<F>;
}

function isByteRecordCache(cache: RecordCache): cache is RecordCache & ByteRecordCache {
  return typeof (cache as Partial<ByteRecordCache>).recordBytes === "function";
}

const diskCheckout: RecordCheckout = {
  walk, list: (dir) => readdirSync(dir), exists: existsSync, read: (p) => readFileSync(p, "utf8"), readBytes: (p) => readFileSync(p),
};

function diskCheckoutFor(root: string): RecordCheckout {
  let rootReal: string | undefined;
  const getRootReal = () => {
    if (rootReal === undefined) {
      try {
        rootReal = realpathSync(root);
      } catch {
        rootReal = "";
      }
    }
    return rootReal;
  };
  // Paths returned by safeWalk are already realpath-contained regular files; remember them for this checkout so
  // reading the ~130k walked records does not repeat a realpath syscall per file.
  const walked = new Set<string>();
  return {
    walk: (dir, pred) => {
      const out = safeWalk(dir, pred, root);
      for (const p of out) walked.add(p);
      return out;
    },
    list: (dir) => isContainedPath(dir, getRootReal()) ? readdirSync(dir) : [],
    exists: (p) => existsSync(p) && isContainedPath(p, getRootReal()),
    read: (p) => {
      if (!walked.has(p) && !isContainedPath(p, getRootReal())) throw Object.assign(new Error(`ENOENT: path escapes checkout root: ${p}`), { code: "ENOENT" });
      return readFileSync(p, "utf8");
    },
    readBytes: (p) => {
      if (!walked.has(p) && !isContainedPath(p, getRootReal())) throw Object.assign(new Error(`ENOENT: path escapes checkout root: ${p}`), { code: "ENOENT" });
      return readFileSync(p);
    },
  };
}

/**
 * A disk checkout of `root` whose `.md` reads stop at the end of the front matter, so loaded records have empty
 * bodies. For callers that only use `data` and paths (the sweeper's `deriveFinding` over every finding at main).
 */
export function frontMatterCheckout(root: string): RecordCheckout {
  const disk = diskCheckoutFor(root);
  return {
    walk: disk.walk,
    list: disk.list,
    exists: disk.exists,
    read: (p) => (p.endsWith(".md") ? frontMatterOnly(disk.read(p)) : disk.read(p)),
  };
}

export function readRecord<F>(root: string, abs: string, cache?: RecordCache, files = diskCheckout): RecordFile<F> {
  const rel = repoPath(root, abs);
  if (cache && files.readBytes && isByteRecordCache(cache)) {
    const bytes = files.readBytes(abs);
    return cache.recordBytes<F>(rel, bytes, () => {
      const { data, body } = parseFrontMatterBytes(bytes, rel);
      return { data: data as F, body };
    });
  }
  const text = files.read(abs);
  const parse = (): RecordFile<F> => {
    const { data, body } = parseFrontMatter(text, rel);
    return { path: rel, data: data as F, body };
  };
  return cache ? cache.record(rel, text, parse) : parse();
}

export type OnRecordHook = (rec: RecordFile<unknown>, kind: RecordKind | undefined) => void;

/** Read only the front matter of baseline pin files, skipping malformed ones (reported by loadRepo). */
export function loadPinDataSync(root: string): PinFrontMatter[] {
  const out: PinFrontMatter[] = [];
  for (const abs of walk(join(root, "baseline"), nameMatches(PIN_FILE), root)) {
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
  files = diskCheckout,
): RecordFile<F>[] {
  let rec: RecordFile<F>;
  if (!issues) {
    rec = readRecord<F>(root, abs, cache, files);
  } else {
    try {
      rec = readRecord<F>(root, abs, cache, files);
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
 * do not stall HTTP request handling on a single-threaded server. With a `cache`, unchanged files are not parsed again
 * and the records returned are shared and frozen, as in `loadRepo`.
 */
export async function loadRepoAsync(root: string, issues?: Issue[], yieldEvery = 25, cache?: RecordCache): Promise<RepoContent> {
  // Keep the Effect runtime off the synchronous checker and Lambda import path.
  const { runRepoLoad } = await import("./repo-load.ts");
  return runRepoLoad(root, issues, yieldEvery, cache);
}

function recordReader(root: string, files: RecordCheckout, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook) {
  return <F>(dir: string, re: RegExp, kindOf?: RecordKind | ((path: string) => RecordKind | undefined)): RecordFile<F>[] =>
    files.walk(join(root, dir), nameMatches(re)).flatMap((p) => tryRead<F>(root, p, issues, cache, onRecord, kindOf, files));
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
    bug_credits: join(g, "bug-credits.yaml"),
    trusted_reporters: join(g, "trusted-reporters.yaml"),
    unranked: join(g, "unranked.yaml"),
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
      const data = text === undefined ? undefined : parseYaml(text, { schema: "core", uniqueKeys: true, maxAliasCount: 0 }) as GovernanceRoster;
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
export function loadGovernance(root: string, issues?: Issue[], files = diskCheckout): GovernanceRoster {
  const effectiveFiles = files === diskCheckout ? diskCheckoutFor(root) : files;
  return parseGovernance(governancePaths(root), (path) => effectiveFiles.exists(path) ? effectiveFiles.read(path) : undefined, issues);
}

/** Optional base-bundle reuse for ephemeral overlays: unchanged files come from the base snapshot, only changed files are parsed. */
export interface FindingBundleReuse {
  base?: FindingBundle;
  /** Repo-relative paths added, modified, or deleted in this delta. */
  changed: ReadonlySet<string>;
}

/** Load one finding bundle (`findings/<findingDirName>`); used by `loadFindings` and incremental `RepoSnapshot` patches. */
export function loadSingleFindingBundle(
  root: string,
  findingDirName: string,
  files: RecordCheckout,
  issues?: Issue[],
  cache?: RecordCache,
  onRecord?: OnRecordHook,
  reuse?: FindingBundleReuse,
): FindingBundle | undefined {
  const dir = join(root, "findings", findingDirName);
  const dirRel = repoPath(root, dir);
  const findingPath = join(dir, "finding.md");
  if (!files.exists(findingPath)) return undefined;
  const findingRel = `${dirRel}/finding.md`;
  let findingRec: RecordFile<FindingFrontMatter> | undefined;
  if (reuse?.base && !reuse.changed.has(findingRel)) findingRec = reuse.base.finding;
  else findingRec = tryRead<FindingFrontMatter>(root, findingPath, issues, cache, onRecord, "finding", files)[0];
  if (!findingRec) return undefined;
  const indexByPath = <F>(list: readonly RecordFile<F>[]) => {
    const m = new Map<string, RecordFile<F>>();
    for (const r of list) m.set(r.path, r);
    return m;
  };
  const baseReviews = reuse?.base ? indexByPath(reuse.base.reviews) : undefined;
  const baseDecisions = reuse?.base ? indexByPath(reuse.base.decisions) : undefined;
  const readSub = <F>(sub: string, re: RegExp, kind: RecordKind, baseMap?: Map<string, RecordFile<F>>): RecordFile<F>[] => {
    const out: RecordFile<F>[] = [];
    for (const abs of files.walk(join(dir, sub), nameMatches(re))) {
      const rel = repoPath(root, abs);
      if (baseMap && reuse && !reuse.changed.has(rel)) {
        const kept = baseMap.get(rel);
        if (kept) {
          out.push(kept);
          continue;
        }
      }
      out.push(...tryRead<F>(root, abs, issues, cache, onRecord, kind, files));
    }
    return out;
  };
  const reviews = readSub<ReviewFrontMatter>("reviews", /^REV-\d+\.md$/, "review", baseReviews);
  const decisions = readSub<DecisionFrontMatter>("decisions", /^DEC-\d+\.md$/, "decision", baseDecisions);
  const withdrawalPath = join(dir, "withdrawal.md");
  let withdrawal: RecordFile<WithdrawalFrontMatter> | undefined;
  if (files.exists(withdrawalPath)) {
    const withdrawalRel = `${dirRel}/withdrawal.md`;
    if (reuse?.base && !reuse.changed.has(withdrawalRel) && reuse.base.withdrawal) withdrawal = reuse.base.withdrawal;
    else withdrawal = tryRead<WithdrawalFrontMatter>(root, withdrawalPath, issues, cache, onRecord, "withdrawal", files)[0];
  }
  const evidence = files.walk(join(dir, "evidence"), () => true).map((p) => repoPath(root, p));
  let witnessRaw: string | undefined;
  let witnessReadError: string | undefined;
  const witnessRel = `${dirRel}/evidence/witness.json`;
  if (evidence.includes(witnessRel)) {
    const absWitness = join(root, witnessRel);
    if (files.exists(absWitness)) {
      try {
        witnessRaw = files.read(absWitness);
      } catch (e) {
        witnessReadError = (e as Error).message;
      }
    }
  }
  const bundle: FindingBundle = {
    dir: dirRel,
    finding: findingRec,
    reviews,
    decisions,
    withdrawal,
    evidence,
  };
  // Keep witness payload non-enumerable so JSON.stringify(bundle) stays byte-identical
  // to rust-api/src/checker's FindingBundle serialization (rust-api/tests/rules/content.ts).
  if (witnessRaw !== undefined) {
    Object.defineProperty(bundle, "witnessRaw", { value: witnessRaw, enumerable: false, configurable: true });
  }
  if (witnessReadError !== undefined) {
    Object.defineProperty(bundle, "witnessReadError", { value: witnessReadError, enumerable: false, configurable: true });
  }
  return bundle;
}

export function loadFindings(root: string, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook, files = diskCheckout): FindingBundle[] {
  const effectiveFiles = files === diskCheckout ? diskCheckoutFor(root) : files;
  const base = join(root, "findings");
  if (!effectiveFiles.exists(base)) return [];
  const out: FindingBundle[] = [];
  for (const name of effectiveFiles.list(base).sort()) {
    if (!/^FND-\d{6,}$/.test(name)) continue;
    const bundle = loadSingleFindingBundle(root, name, effectiveFiles, issues, cache, onRecord);
    if (bundle) out.push(bundle);
  }
  return out;
}

/**
 * Load every record in a repo checkout. Throws on malformed front matter (CI rejects those, REQ-1101),
 * unless `issues` is given, in which case malformed files are reported there and skipped. With a `cache`, files
 * whose text was parsed before (by this cache) are not parsed again, and the records returned are shared and frozen.
 */
export function loadRepo(root: string, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook, files = diskCheckout): RepoContent {
  const effectiveFiles = files === diskCheckout ? diskCheckoutFor(root) : files;
  if (!cache) return loadRepoWith(root, effectiveFiles, issues, undefined, onRecord);
  cache.beginLoad();
  try {
    return loadRepoWith(root, effectiveFiles, issues, cache, onRecord);
  } finally {
    cache.endLoad();
  }
}

function loadRepoWith(root: string, files: RecordCheckout, issues?: Issue[], cache?: RecordCache, onRecord?: OnRecordHook): RepoContent {
  const records = recordReader(root, files, issues, cache, onRecord);
  const currentPath = join(root, "baseline", "CURRENT");
  const baselineCurrent = files.exists(currentPath) ? files.read(currentPath).trim() : "R0";
  const nodes = [
    ...records<CommonFrontMatter>("graph", /^(CON|SPC|COD|IMP|QST)-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("web/digests", /^DIG-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("web/topics", /^TOP-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("web/dossiers", /^DOS-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("explainer/modules", /^EXP-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("proofs/registry", /^PRF-.+\.md$/, nodeKindOf),
    ...records<CommonFrontMatter>("crosstest/vectors", /^TVS-.+\.md$/, nodeKindOf),
    ...files.walk(join(root, "crosstest/adapters"), isAdapterRecord).flatMap((p) =>
      tryRead<CommonFrontMatter>(root, p, issues, cache, onRecord, nodeKindOf, files),
    ),
  ];
  return {
    root,
    baselineCurrent,
    pins: records<PinFrontMatter>("baseline", PIN_FILE, "baseline-pin"),
    tasks: records<TaskFrontMatter>("tasks", /^TASK-\d+\.md$/, "task"),
    findings: loadFindings(root, issues, cache, onRecord, files),
    reviews: records<ReviewFrontMatter>("reviews", /^REV-\d+\.md$/, "review"),
    decisions: records<DecisionFrontMatter>("decisions", /^DEC-\d+\.md$/, "decision"),
    leads: records<LeadFrontMatter>("leads", /^LEAD-\d+\.md$/, "lead"),
    graveyard: records<GraveyardFrontMatter>("graveyard", /^GRV-\d+\.md$/, "graveyard"),
    nodes,
    coverage: records<Record<string, unknown>>("findings/coverage", /^COV-.+\.md$/, "coverage"),
    people: records<PersonFile>("people", /^u\d+\.md$/, "person"),
    governance: loadGovernance(root, issues, files),
    campaigns: loadCampaignsSync(root, files, repoPath, issues),
  };
}
