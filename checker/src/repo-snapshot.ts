// Incremental repo snapshots: build the exact `loadRepo` result once per base tree, then patch it in O(delta)
// for PR overlays and base advances while preserving DFS bucket ordering and parse-issue ordering byte for byte.
import { basename, join } from "node:path";
import { loadCampaignsSync } from "./campaigns.ts";
import { PIN_FILE } from "./ids.ts";
import { err, type Issue } from "./issues.ts";
import {
  isAdapterRecord,
  loadFindings,
  loadGovernance,
  loadSingleFindingBundle,
  nameMatches,
  readRecord,
  repoPath,
  type RecordCheckout,
} from "./loader.ts";
import type {
  CommonFrontMatter,
  DecisionFrontMatter,
  FindingBundle,
  GovernanceRoster,
  GraveyardFrontMatter,
  LeadFrontMatter,
  PersonFile,
  PinFrontMatter,
  RecordFile,
  RepoContent,
  ReviewFrontMatter,
  TaskFrontMatter,
} from "./model.ts";
import type { RecordCache } from "./record-cache.ts";

/** Exact lexicographic segment-by-segment comparator matching `safeWalk` and `ArchiveCheckout.walk` DFS order. */
export function compareWalkPath(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  for (;;) {
    const ea = a.indexOf("/", ia);
    const eb = b.indexOf("/", ib);
    const sa = a.slice(ia, ea < 0 ? a.length : ea);
    const sb = b.slice(ib, eb < 0 ? b.length : eb);
    if (sa < sb) return -1;
    if (sa > sb) return 1;
    if (ea < 0 && eb < 0) return 0;
    if (ea < 0) return -1;
    if (eb < 0) return 1;
    ia = ea + 1;
    ib = eb + 1;
  }
}

interface GraphBucket {
  rank: number;
  sub: number;
  dir?: string;
}

function graphBucketOf(path: string): GraphBucket {
  if (path.startsWith("baseline/")) return { rank: 0, sub: 0 };
  if (path.startsWith("tasks/")) return { rank: 1, sub: 0 };
  if (path.startsWith("findings/FND-")) {
    const parts = path.split("/");
    const dir = `${parts[0]}/${parts[1]}`;
    let sub = 4;
    if (path.endsWith("/finding.md")) sub = 0;
    else if (parts.length >= 4 && parts[2] === "reviews") sub = 1;
    else if (parts.length >= 4 && parts[2] === "decisions") sub = 2;
    else if (path.endsWith("/withdrawal.md")) sub = 3;
    return { rank: 2, sub, dir };
  }
  if (path.startsWith("reviews/")) return { rank: 3, sub: 0 };
  if (path.startsWith("decisions/")) return { rank: 4, sub: 0 };
  if (path.startsWith("leads/")) return { rank: 5, sub: 0 };
  if (path.startsWith("graveyard/")) return { rank: 6, sub: 0 };
  if (path.startsWith("graph/")) return { rank: 7, sub: 0 };
  if (path.startsWith("web/digests/")) return { rank: 7, sub: 1 };
  if (path.startsWith("web/topics/")) return { rank: 7, sub: 2 };
  if (path.startsWith("web/dossiers/")) return { rank: 7, sub: 3 };
  if (path.startsWith("explainer/modules/")) return { rank: 7, sub: 4 };
  if (path.startsWith("proofs/registry/")) return { rank: 7, sub: 5 };
  if (path.startsWith("crosstest/vectors/")) return { rank: 7, sub: 6 };
  if (path.startsWith("crosstest/adapters/")) return { rank: 7, sub: 7 };
  if (path.startsWith("findings/coverage/")) return { rank: 8, sub: 0 };
  return { rank: 9, sub: 0 };
}

/** Exact order of `nodeRecords` / `indexRepo` / `graph.ts:69-81`. */
export function compareGraphOrder(pathA: string, pathB: string): number {
  const a = graphBucketOf(pathA);
  const b = graphBucketOf(pathB);
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === 2 && a.dir !== b.dir) return compareWalkPath(a.dir ?? "", b.dir ?? "");
  if (a.sub !== b.sub) return a.sub - b.sub;
  return compareWalkPath(pathA, pathB);
}

export interface RepoSnapshot {
  readonly root: string;
  readonly repo: RepoContent;
  /** Sub-bucketed node arrays (0..7) so node patching preserves exact loadRepoWith sub-bucket order. */
  readonly nodeSubBuckets: readonly (readonly RecordFile<CommonFrontMatter>[])[];
  /** Loader parse issues grouped by bucket key (0..18) -> sorted entries, for exact issue ordering. */
  readonly bucketIssues: ReadonlyMap<number, readonly Issue[]>;
  /** Flattened loader issues in exact loadRepoWith order. */
  readonly issues: readonly Issue[];
}

export interface RepoPatchDelta {
  readonly addedOrModified: ReadonlySet<string>; // repo-relative paths
  readonly deleted: ReadonlySet<string>; // repo-relative paths
}

const NODE_BUCKET_PATTERNS: readonly { bucket: number; dir: string; re: RegExp }[] = [
  { bucket: 0, dir: "graph", re: /^(CON|SPC|COD|IMP|QST)-.+\.md$/ },
  { bucket: 1, dir: "web/digests", re: /^DIG-.+\.md$/ },
  { bucket: 2, dir: "web/topics", re: /^TOP-.+\.md$/ },
  { bucket: 3, dir: "web/dossiers", re: /^DOS-.+\.md$/ },
  { bucket: 4, dir: "explainer/modules", re: /^EXP-.+\.md$/ },
  { bucket: 5, dir: "proofs/registry", re: /^PRF-.+\.md$/ },
  { bucket: 6, dir: "crosstest/vectors", re: /^TVS-.+\.md$/ },
];

const RECORD_BUCKET_PATTERNS: readonly { bucket: number; dir: string; re: RegExp }[] = [
  { bucket: 8, dir: "baseline", re: PIN_FILE },
  { bucket: 9, dir: "tasks", re: /^TASK-\d+\.md$/ },
  { bucket: 11, dir: "reviews", re: /^REV-\d+\.md$/ },
  { bucket: 12, dir: "decisions", re: /^DEC-\d+\.md$/ },
  { bucket: 13, dir: "leads", re: /^LEAD-\d+\.md$/ },
  { bucket: 14, dir: "graveyard", re: /^GRV-\d+\.md$/ },
  { bucket: 15, dir: "findings/coverage", re: /^COV-.+\.md$/ },
  { bucket: 16, dir: "people", re: /^u\d+\.md$/ },
];

const GOVERNANCE_FILES = new Set([
  "maintainers.yaml",
  "badges.yaml",
  "exceptions.yaml",
  "conflicts.yaml",
  "throughput.yaml",
  "implementers.yaml",
  "org-admins.yaml",
  "bug-credits.yaml",
  "trusted-reporters.yaml",
  "unranked.yaml",
]);

type DeltaPathClass =
  | { kind: "record"; bucket: number }
  | { kind: "finding"; bundle: string }
  | { kind: "baselineCurrent" }
  | { kind: "governance" }
  | { kind: "campaigns" }
  | { kind: "ignored" };

function classifyDeltaPath(rel: string): DeltaPathClass {
  if (rel === "baseline/CURRENT") return { kind: "baselineCurrent" };
  if (rel.startsWith("crosstest/adapters/") && isAdapterRecord(`/${rel}`)) return { kind: "record", bucket: 7 };
  for (const p of NODE_BUCKET_PATTERNS) {
    if (rel.startsWith(`${p.dir}/`) && p.re.test(basename(rel))) return { kind: "record", bucket: p.bucket };
  }
  for (const p of RECORD_BUCKET_PATTERNS) {
    if (rel.startsWith(`${p.dir}/`) && p.re.test(basename(rel))) return { kind: "record", bucket: p.bucket };
  }
  const fnd = /^findings\/(FND-\d{6,})\//.exec(rel);
  if (fnd) return { kind: "finding", bundle: fnd[1]! };
  if (rel.startsWith("governance/")) {
    const rest = rel.slice("governance/".length);
    if (!rest.includes("/") && GOVERNANCE_FILES.has(rest)) return { kind: "governance" };
  }
  if (rel.startsWith("campaigns/") && basename(rel) === "campaign.yaml") return { kind: "campaigns" };
  return { kind: "ignored" };
}

function readRecordPaths<F>(
  root: string,
  absPaths: readonly string[],
  files: RecordCheckout,
  issues: Issue[],
  cache?: RecordCache,
): RecordFile<F>[] {
  const out: RecordFile<F>[] = [];
  for (const abs of absPaths) {
    const rel = repoPath(root, abs);
    try {
      out.push(readRecord<F>(root, abs, cache, files));
    } catch (e) {
      issues.push(err(rel, "schema.front-matter", (e as Error).message.replace(`${rel}: `, "")));
    }
  }
  return out;
}

function readBucket<F>(
  root: string,
  bucket: number,
  files: RecordCheckout,
  dir: string,
  pred: (p: string) => boolean,
  bucketIssues: Map<number, readonly Issue[]>,
  cache?: RecordCache,
): RecordFile<F>[] {
  const issues: Issue[] = [];
  const records = readRecordPaths<F>(root, files.walk(join(root, dir), pred), files, issues, cache);
  bucketIssues.set(bucket, issues);
  return records;
}

function flattenIssues(bucketIssues: ReadonlyMap<number, readonly Issue[]>): Issue[] {
  const issues: Issue[] = [];
  for (let bucket = 0; bucket <= 18; bucket++) {
    const list = bucketIssues.get(bucket);
    if (!list) continue;
    for (const issue of list) issues.push(issue);
  }
  return issues;
}

export function buildRepoSnapshot(root: string, files: RecordCheckout, cache?: RecordCache): RepoSnapshot {
  if (!cache) return buildRepoSnapshotWith(root, files, undefined);
  cache.beginLoad();
  try {
    return buildRepoSnapshotWith(root, files, cache);
  } finally {
    cache.endLoad();
  }
}

function buildRepoSnapshotWith(root: string, files: RecordCheckout, cache: RecordCache | undefined): RepoSnapshot {
  const bucketIssues = new Map<number, readonly Issue[]>();
  const nodes0 = readBucket<CommonFrontMatter>(root, 0, files, "graph", nameMatches(/^(CON|SPC|COD|IMP|QST)-.+\.md$/), bucketIssues, cache);
  const nodes1 = readBucket<CommonFrontMatter>(root, 1, files, "web/digests", nameMatches(/^DIG-.+\.md$/), bucketIssues, cache);
  const nodes2 = readBucket<CommonFrontMatter>(root, 2, files, "web/topics", nameMatches(/^TOP-.+\.md$/), bucketIssues, cache);
  const nodes3 = readBucket<CommonFrontMatter>(root, 3, files, "web/dossiers", nameMatches(/^DOS-.+\.md$/), bucketIssues, cache);
  const nodes4 = readBucket<CommonFrontMatter>(root, 4, files, "explainer/modules", nameMatches(/^EXP-.+\.md$/), bucketIssues, cache);
  const nodes5 = readBucket<CommonFrontMatter>(root, 5, files, "proofs/registry", nameMatches(/^PRF-.+\.md$/), bucketIssues, cache);
  const nodes6 = readBucket<CommonFrontMatter>(root, 6, files, "crosstest/vectors", nameMatches(/^TVS-.+\.md$/), bucketIssues, cache);
  const adaptersIssues: Issue[] = [];
  const nodes7 = readRecordPaths<CommonFrontMatter>(
    root, files.walk(join(root, "crosstest/adapters"), isAdapterRecord), files, adaptersIssues, cache,
  );
  bucketIssues.set(7, adaptersIssues);

  const currentPath = join(root, "baseline", "CURRENT");
  const baselineCurrent = files.exists(currentPath) ? files.read(currentPath).trim() : "R0";
  const pins = readBucket<PinFrontMatter>(root, 8, files, "baseline", nameMatches(PIN_FILE), bucketIssues, cache);
  const tasks = readBucket<TaskFrontMatter>(root, 9, files, "tasks", nameMatches(/^TASK-\d+\.md$/), bucketIssues, cache);
  const findingsIssues: Issue[] = [];
  const findings = loadFindings(root, findingsIssues, cache, undefined, files);
  bucketIssues.set(10, findingsIssues);
  const reviews = readBucket<ReviewFrontMatter>(root, 11, files, "reviews", nameMatches(/^REV-\d+\.md$/), bucketIssues, cache);
  const decisions = readBucket<DecisionFrontMatter>(root, 12, files, "decisions", nameMatches(/^DEC-\d+\.md$/), bucketIssues, cache);
  const leads = readBucket<LeadFrontMatter>(root, 13, files, "leads", nameMatches(/^LEAD-\d+\.md$/), bucketIssues, cache);
  const graveyard = readBucket<GraveyardFrontMatter>(root, 14, files, "graveyard", nameMatches(/^GRV-\d+\.md$/), bucketIssues, cache);
  const coverage = readBucket<Record<string, unknown>>(root, 15, files, "findings/coverage", nameMatches(/^COV-.+\.md$/), bucketIssues, cache);
  const people = readBucket<PersonFile>(root, 16, files, "people", nameMatches(/^u\d+\.md$/), bucketIssues, cache);
  const govIssues: Issue[] = [];
  const governance = loadGovernance(root, govIssues, files);
  bucketIssues.set(17, govIssues);
  const campIssues: Issue[] = [];
  const campaigns = loadCampaignsSync(root, files, repoPath, campIssues);
  bucketIssues.set(18, campIssues);

  const nodeSubBuckets: readonly (readonly RecordFile<CommonFrontMatter>[])[] = [
    nodes0, nodes1, nodes2, nodes3, nodes4, nodes5, nodes6, nodes7,
  ];
  const nodes: RecordFile<CommonFrontMatter>[] = [];
  for (const sub of nodeSubBuckets) for (const r of sub) nodes.push(r);
  const repo: RepoContent = {
    root,
    baselineCurrent,
    pins,
    tasks,
    findings,
    reviews,
    decisions,
    leads,
    graveyard,
    nodes,
    coverage,
    people,
    governance,
    campaigns,
  };
  return { root, repo, nodeSubBuckets, bucketIssues, issues: flattenIssues(bucketIssues) };
}

function lowerBoundBy<T>(arr: readonly T[], key: string, keyOf: (item: T) => string, cmp: (a: string, b: string) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(keyOf(arr[mid]!), key) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function removeByKey<T>(arr: T[], key: string, keyOf: (item: T) => string, cmp: (a: string, b: string) => number): void {
  for (;;) {
    const idx = lowerBoundBy(arr, key, keyOf, cmp);
    if (idx >= arr.length || cmp(keyOf(arr[idx]!), key) !== 0) return;
    arr.splice(idx, 1);
  }
}

function insertSorted<T>(arr: T[], item: T, compare: (a: T, b: T) => number): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(arr[mid]!, item) < 0) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, item);
}

function compareFindingIssue(a: Issue, b: Issue): number {
  const ma = /^findings\/(FND-\d{6,})\//.exec(a.path);
  const mb = /^findings\/(FND-\d{6,})\//.exec(b.path);
  const na = ma?.[1] ?? "";
  const nb = mb?.[1] ?? "";
  if (na !== nb) return na < nb ? -1 : 1;
  if (!ma || !mb) return compareWalkPath(a.path, b.path);
  const ra = ma[0].length;
  const rb = mb[0].length;
  const restA = a.path.slice(ra);
  const restB = b.path.slice(rb);
  const rank = (rest: string) => rest === "finding.md" ? 0 : rest.startsWith("reviews/") ? 1 : rest.startsWith("decisions/") ? 2 : rest === "withdrawal.md" ? 3 : 4;
  const da = rank(restA);
  const db = rank(restB);
  if (da !== db) return da - db;
  return compareWalkPath(a.path, b.path);
}

function patchRecordBucket<F>(
  root: string,
  baseRecords: readonly RecordFile<F>[],
  baseIssues: readonly Issue[],
  touchedPaths: ReadonlySet<string>,
  presentPaths: ReadonlySet<string>,
  checkout: RecordCheckout,
  cache: RecordCache | undefined,
): { records: RecordFile<F>[]; issues: Issue[] } {
  const records = baseRecords.slice();
  const issues = baseIssues.slice();
  for (const rel of touchedPaths) {
    removeByKey(records, rel, (r) => r.path, compareWalkPath);
    removeByKey(issues, rel, (i) => i.path, compareWalkPath);
  }
  const present = [...touchedPaths].filter((rel) => presentPaths.has(rel)).sort(compareWalkPath);
  for (const rel of present) {
    try {
      const rec = readRecord<F>(root, join(root, rel), cache, checkout);
      insertSorted(records, rec, (a, b) => compareWalkPath(a.path, b.path));
    } catch (e) {
      const abs = join(root, rel);
      const actualRel = repoPath(root, abs);
      const message = (e as Error).message.replace(`${actualRel}: `, "");
      insertSorted(issues, err(actualRel, "schema.front-matter", message), (a, b) => compareWalkPath(a.path, b.path));
    }
  }
  return { records, issues };
}

/**
 * Patch a base snapshot by a repo-relative delta in O(delta), returning a new immutable snapshot. Untouched buckets are
 * reused by reference; base arrays and issue lists are never mutated.
 */
export function patchRepoSnapshot(
  base: RepoSnapshot,
  checkout: RecordCheckout,
  delta: RepoPatchDelta,
  opts: {
    /** Pass `LeanRecordCache` ONLY on base advances (serialized under mutex); omit for ephemeral PR overlays so overlays never pollute the base spool or race concurrent readers. */
    cache?: RecordCache;
    /** If true and `cache` is a `LeanRecordCache`, delete removed paths from `cache`. */
    evictDeletedFromCache?: boolean;
  } = {},
): RepoSnapshot {
  const root = base.root;
  const norm = (p: string) => (p.includes("\\") ? p.split("\\").join("/") : p);
  const deleted = new Set<string>();
  for (const p of delta.deleted) deleted.add(norm(p));
  const presentPaths = new Set<string>();
  for (const p of delta.addedOrModified) {
    const rel = norm(p);
    if (!deleted.has(rel)) presentPaths.add(rel);
  }
  const cache = opts.cache;
  if (cache && opts.evictDeletedFromCache) {
    const del = (cache as { delete?: (path: string) => void }).delete;
    if (typeof del === "function") for (const p of deleted) del.call(cache, p);
  }
  const touched = new Set<string>([...presentPaths, ...deleted]);
  if (touched.size === 0) return base;

  const bucketPaths = new Map<number, Set<string>>();
  const bundlePaths = new Map<string, Set<string>>();
  let touchBaseline = false;
  let touchGovernance = false;
  let touchCampaigns = false;
  for (const rel of touched) {
    const cls = classifyDeltaPath(rel);
    if (cls.kind === "record") {
      let set = bucketPaths.get(cls.bucket);
      if (!set) bucketPaths.set(cls.bucket, (set = new Set()));
      set.add(rel);
    } else if (cls.kind === "finding") {
      let set = bundlePaths.get(cls.bundle);
      if (!set) bundlePaths.set(cls.bundle, (set = new Set()));
      set.add(rel);
    } else if (cls.kind === "baselineCurrent") touchBaseline = true;
    else if (cls.kind === "governance") touchGovernance = true;
    else if (cls.kind === "campaigns") touchCampaigns = true;
  }
  if (bucketPaths.size === 0 && bundlePaths.size === 0 && !touchBaseline && !touchGovernance && !touchCampaigns) return base;

  const bucketIssues = new Map<number, readonly Issue[]>(base.bucketIssues);
  const patchedRecords = new Map<number, readonly RecordFile<unknown>[]>();
  const patchBucket = <F>(bucket: number, baseRecords: readonly RecordFile<F>[]) => {
    const res = patchRecordBucket<F>(
      root,
      baseRecords,
      base.bucketIssues.get(bucket) ?? [],
      bucketPaths.get(bucket)!,
      presentPaths,
      checkout,
      cache,
    );
    patchedRecords.set(bucket, res.records as RecordFile<unknown>[]);
    bucketIssues.set(bucket, res.issues);
  };

  let nodeSubBuckets = base.nodeSubBuckets;
  let nodesTouched = false;
  if (bucketPaths.has(0) || bucketPaths.has(1) || bucketPaths.has(2) || bucketPaths.has(3) ||
      bucketPaths.has(4) || bucketPaths.has(5) || bucketPaths.has(6) || bucketPaths.has(7)) {
    const subs = base.nodeSubBuckets.slice();
    for (let b = 0; b <= 7; b++) {
      if (!bucketPaths.has(b)) continue;
      patchBucket<CommonFrontMatter>(b, base.nodeSubBuckets[b] ?? []);
      subs[b] = patchedRecords.get(b) as readonly RecordFile<CommonFrontMatter>[];
      nodesTouched = true;
    }
    nodeSubBuckets = subs;
  }
  if (bucketPaths.has(8)) patchBucket<PinFrontMatter>(8, base.repo.pins);
  if (bucketPaths.has(9)) patchBucket<TaskFrontMatter>(9, base.repo.tasks);
  if (bucketPaths.has(11)) patchBucket<ReviewFrontMatter>(11, base.repo.reviews);
  if (bucketPaths.has(12)) patchBucket<DecisionFrontMatter>(12, base.repo.decisions);
  if (bucketPaths.has(13)) patchBucket<LeadFrontMatter>(13, base.repo.leads);
  if (bucketPaths.has(14)) patchBucket<GraveyardFrontMatter>(14, base.repo.graveyard);
  if (bucketPaths.has(15)) patchBucket<Record<string, unknown>>(15, base.repo.coverage);
  if (bucketPaths.has(16)) patchBucket<PersonFile>(16, base.repo.people);

  let nodes = base.repo.nodes;
  if (nodesTouched) {
    const flat: RecordFile<CommonFrontMatter>[] = [];
    for (const sub of nodeSubBuckets) for (const r of sub) flat.push(r);
    nodes = flat;
  }

  let findings = base.repo.findings;
  if (bundlePaths.size > 0) {
    const names = [...bundlePaths.keys()].sort();
    const findingsArr = base.repo.findings.slice();
    let issuesArr = (base.bucketIssues.get(10) ?? []).slice();
    const prefixes = names.map((name) => `findings/${name}/`);
    issuesArr = issuesArr.filter((issue) => !prefixes.some((prefix) => issue.path.startsWith(prefix)));
    for (const name of names) {
      const dirRel = `findings/${name}`;
      const existingIdx = lowerBoundBy(findingsArr, dirRel, (b) => b.dir, compareWalkPath);
      let baseBundle: FindingBundle | undefined;
      if (existingIdx < findingsArr.length && findingsArr[existingIdx]!.dir === dirRel) {
        baseBundle = findingsArr[existingIdx]!;
        findingsArr.splice(existingIdx, 1);
      }
      const bundleIssues: Issue[] = [];
      const bundle = loadSingleFindingBundle(root, name, checkout, bundleIssues, cache, undefined, {
        base: baseBundle,
        changed: bundlePaths.get(name)!,
      });
      if (bundle) insertSorted(findingsArr, bundle, (a, b) => compareWalkPath(a.dir, b.dir));
      for (const issue of bundleIssues) insertSorted(issuesArr, issue, compareFindingIssue);
    }
    findings = findingsArr;
    bucketIssues.set(10, issuesArr);
  }

  let baselineCurrent = base.repo.baselineCurrent;
  if (touchBaseline) {
    const currentPath = join(root, "baseline", "CURRENT");
    baselineCurrent = checkout.exists(currentPath) ? checkout.read(currentPath).trim() : "R0";
  }
  let governance: GovernanceRoster = base.repo.governance;
  if (touchGovernance) {
    const govIssues: Issue[] = [];
    governance = loadGovernance(root, govIssues, checkout);
    bucketIssues.set(17, govIssues);
  }
  let campaigns = base.repo.campaigns;
  if (touchCampaigns) {
    const campIssues: Issue[] = [];
    campaigns = loadCampaignsSync(root, checkout, repoPath, campIssues);
    bucketIssues.set(18, campIssues);
  }

  const repo: RepoContent = {
    root: base.repo.root,
    baselineCurrent,
    pins: (patchedRecords.get(8) as RecordFile<PinFrontMatter>[] | undefined) ?? base.repo.pins,
    tasks: (patchedRecords.get(9) as RecordFile<TaskFrontMatter>[] | undefined) ?? base.repo.tasks,
    findings,
    reviews: (patchedRecords.get(11) as RecordFile<ReviewFrontMatter>[] | undefined) ?? base.repo.reviews,
    decisions: (patchedRecords.get(12) as RecordFile<DecisionFrontMatter>[] | undefined) ?? base.repo.decisions,
    leads: (patchedRecords.get(13) as RecordFile<LeadFrontMatter>[] | undefined) ?? base.repo.leads,
    graveyard: (patchedRecords.get(14) as RecordFile<GraveyardFrontMatter>[] | undefined) ?? base.repo.graveyard,
    nodes,
    coverage: (patchedRecords.get(15) as RecordFile<Record<string, unknown>>[] | undefined) ?? base.repo.coverage,
    people: (patchedRecords.get(16) as RecordFile<PersonFile>[] | undefined) ?? base.repo.people,
    governance,
    campaigns,
  };
  return { root, repo, nodeSubBuckets, bucketIssues, issues: flattenIssues(bucketIssues) };
}
