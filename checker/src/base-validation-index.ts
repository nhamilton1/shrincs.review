// Base-tree validation index: precomputed graph/link/prior/follow-up structures with an exact,
// read-only delta overlay for scoped `validateContent` and an incremental `advanceBaseValidationIndex`.
import type { IndexedNode } from "./graph.ts";
import { CONTENT_TYPES, linkAllowed, type SemanticLink } from "./links.ts";
import { isUrl, typeOfId } from "./ids.ts";
import { err, type Issue } from "./issues.ts";
import type { Link, NodeType, PinRef, RecordFile, RepoContent } from "./model.ts";
import type { LinkTypeRule, Policy } from "./policy.ts";
import {
  advanceFollowUpBaseIndex, buildFollowUpBaseIndex, followUpPolicyKeyFor, type FollowUpBaseIndex,
} from "./follow-ups.ts";

export interface PriorAnchorEntry {
  id: string;
  prefix: string;
  kind: "finding" | "graveyard" | "coverage";
  date: string;
  seq: number;
  lease: string | null;
  leaseSeq: number | undefined;
  path: string;
}

export function linkTypesKey(policy: Policy): string {
  return JSON.stringify(policy.linkTypes.types);
}

/** Exact lexicographic segment-by-segment comparator matching DFS walk order. */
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

type GraphBucket = { rank: number; sub: number; dir?: string };

function graphBucketOf(path: string): GraphBucket {
  if (/^baseline\/.*\/?PIN-.*\.md$/.test(path) || path.startsWith("baseline/")) return { rank: 0, sub: 0 };
  if (path.startsWith("tasks/")) return { rank: 1, sub: 0 };
  if (path.startsWith("findings/FND-")) {
    const parts = path.split("/");
    const dir = `${parts[0]}/${parts[1]}`;
    let sub = 0;
    if (/\/finding\.md$/.test(path)) sub = 0;
    else if (parts.length >= 4 && parts[2] === "reviews") sub = 1;
    else if (parts.length >= 4 && parts[2] === "decisions") sub = 2;
    else if (/\/withdrawal\.md$/.test(path)) sub = 3;
    else sub = 4;
    return { rank: 2, sub, dir };
  }
  if (path.startsWith("reviews/")) return { rank: 3, sub: 0 };
  if (path.startsWith("decisions/")) return { rank: 4, sub: 0 };
  if (path.startsWith("leads/")) return { rank: 5, sub: 0 };
  if (path.startsWith("graveyard/")) return { rank: 6, sub: 0 };
  if (/^graph\/.*\/(?:CON|SPC|COD|IMP|QST)-[^/]+\.md$/.test(path) || /^graph\/(?:CON|SPC|COD|IMP|QST)-[^/]+\.md$/.test(path)) return { rank: 7, sub: 0 };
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

export function graphOrderPath(pathA: string, pathB: string): number {
  return compareGraphOrder(pathA, pathB);
}

const EMPTY_ARR: never[] = [];
function asArray<T>(v: unknown): T[] {
  if (!Array.isArray(v) || v.length === 0) return EMPTY_ARR;
  for (let i = 0; i < v.length; i++) {
    const x = v[i];
    if (!x || typeof x !== "object") return v.filter((el) => el && typeof el === "object") as T[];
  }
  return v as T[];
}

export function indexedNodeFromRecord(rec: RecordFile<unknown>): IndexedNode | undefined {
  const data = rec.data as Record<string, unknown>;
  const id = typeof data.id === "string" ? data.id : undefined;
  if (!id) return undefined;
  const type = typeOfId(id) ?? (data.type as NodeType);
  return {
    id,
    type,
    path: rec.path,
    links: asArray<Link>(data.links),
    pins: asArray<PinRef>(data.pins),
    data,
  };
}

function forEachNodeRecord(repo: RepoContent, visit: (rec: RecordFile<unknown>) => void): void {
  for (const r of repo.pins) visit(r);
  for (const r of repo.tasks) visit(r);
  for (const b of repo.findings) {
    visit(b.finding);
    for (const r of b.reviews) visit(r);
    for (const r of b.decisions) visit(r);
  }
  for (const r of repo.reviews) visit(r);
  for (const r of repo.decisions) visit(r);
  for (const r of repo.leads) visit(r);
  for (const r of repo.graveyard) visit(r);
  for (const r of repo.nodes) visit(r);
  for (const r of repo.coverage) visit(r);
}

export interface DeclarerEntry {
  path: string;
  linkIdx: number;
}

export interface AcyclicEdge {
  key: string;
  path: string;
  linkIdx: number;
  type: string;
  from: string;
  to: string;
}

export interface StringMembership {
  has(value: string): boolean;
}

export interface BaseValidationIndex {
  readonly linkTypesKey: string;
  readonly followUpPolicyKey: string;
  readonly nodesById: ReadonlyMap<string, IndexedNode>;
  readonly occurrences: ReadonlyMap<string, readonly IndexedNode[]>;
  readonly nodeIdByPath: ReadonlyMap<string, string>;
  readonly declarers: ReadonlyMap<string, readonly DeclarerEntry[]>;
  readonly incomingReqCounts: ReadonlyMap<string, number>;
  readonly acyclicEdges: readonly AcyclicEdge[];
  readonly targetPathByTargetId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly priorByAnchor: ReadonlyMap<string, readonly PriorAnchorEntry[]>;
  readonly priorAnchorsByPath: ReadonlyMap<string, readonly string[]>;
  readonly priorEntryByPath: ReadonlyMap<string, PriorAnchorEntry>;
  readonly fndIdCounts: ReadonlyMap<unknown, number>;
  readonly grvIdCounts: ReadonlyMap<unknown, number>;
  readonly findingIdsByDir: ReadonlyMap<string, unknown>;
  readonly findingBundlePaths: ReadonlyMap<string, readonly string[]>;
  readonly followUps: FollowUpBaseIndex;
}

function fromAllowed(rule: LinkTypeRule, t: NodeType): boolean {
  return rule.from.some((g) => g === "any" || (g === "any-content" ? CONTENT_TYPES.includes(t) : g === t));
}

interface LinkCandidate {
  key: string;
  semantic?: { type: string; from: string; to: string };
}

function linkCandidate(
  node: IndexedNode,
  l: Link,
  lookup: (id: string) => IndexedNode | undefined,
  types: Record<string, LinkTypeRule>,
): LinkCandidate | null {
  const type = l.type;
  const rule = typeof type === "string" && Object.hasOwn(types, type) ? types[type] : undefined;
  if (!rule) return null;
  const target = l.target;
  if (typeof target !== "string") return null;
  if (isUrl(target)) {
    if (!rule.to.includes("url")) return null;
    return { key: `url\0${node.id}\0${type}\0${target}` };
  }
  if (target === node.id) return null;
  if (type === "about" && /^IMN-\d{6,}$/.test(target)) {
    if (!fromAllowed(rule, node.type)) return null;
    return {
      key: `ext\0${type}\0${node.id}\0${target}`,
      semantic: { type, from: node.id, to: target },
    };
  }
  const targetNode = lookup(target);
  const targetType = targetNode?.type ?? typeOfId(target);
  if (!targetNode || !targetType) return null;
  const isTarget = rule.declared_on === "target";
  const from = isTarget ? targetNode.id : node.id;
  const to = isTarget ? node.id : targetNode.id;
  const fromT = isTarget ? targetType : node.type;
  const toT = isTarget ? node.type : targetType;
  if (!linkAllowed(rule, fromT, toT)) return null;
  return {
    key: `sem\0${type}\0${from}\0${to}`,
    semantic: { type, from, to },
  };
}

function parseEdgeKey(key: string): { type: string; from: string; to: string } | null {
  const parts = key.split("\0");
  if (parts[0] === "sem" && parts.length >= 4) return { type: parts[1]!, from: parts[2]!, to: parts[3]! };
  if (parts[0] === "ext" && parts.length >= 4) return { type: parts[1]!, from: parts[2]!, to: parts[3]! };
  return null;
}

interface PriorRecordShape {
  data: Record<string, unknown>;
  path: string;
  kind: "finding" | "graveyard" | "coverage";
}

const SPECIFIC_ANCHOR_RE = /^(?:SPC|COD|CON|PRF)-/;
const FALLBACK_ANCHOR_RE = /^(?:IMP|PIN)-/;

function prefixOfRecordId(id: string): string {
  const idx = id.indexOf("-");
  return idx > 0 ? id.slice(0, idx) : id;
}
function seqOfRecordId(id: string): number {
  const m = /-(\d+)$/.exec(id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}
function citationLeaseSequence(lease: string | null): number | undefined {
  if (!lease || !/^LSE-\d{6,}$/.test(lease)) return undefined;
  const seq = Number(lease.slice(4));
  return Number.isSafeInteger(seq) ? seq : undefined;
}

function allAnchorsForIndex(data: Record<string, unknown>): string[] {
  const out = new Set<string>();
  if (Array.isArray(data.targets)) for (const t of data.targets) if (typeof t === "string" && (SPECIFIC_ANCHOR_RE.test(t) || FALLBACK_ANCHOR_RE.test(t))) out.add(t);
  if (typeof data.subject === "string" && (SPECIFIC_ANCHOR_RE.test(data.subject) || FALLBACK_ANCHOR_RE.test(data.subject))) out.add(data.subject);
  if (Array.isArray(data.links)) {
    for (const l of data.links) {
      if (!l || typeof l !== "object") continue;
      const lt = (l as { type?: unknown }).type;
      const tgt = (l as { target?: unknown }).target;
      if (typeof tgt === "string" && (lt === "about" || lt === "refutes") && (SPECIFIC_ANCHOR_RE.test(tgt) || FALLBACK_ANCHOR_RE.test(tgt))) out.add(tgt);
    }
  }
  return [...out];
}

function priorStageOf(path: string): number {
  if (path.startsWith("findings/FND-")) return 0;
  if (path.startsWith("graveyard/")) return 1;
  if (path.startsWith("findings/coverage/")) return 2;
  return 3;
}

function comparePriorOrder(a: { path: string }, b: { path: string }): number {
  const sa = priorStageOf(a.path);
  const sb = priorStageOf(b.path);
  if (sa !== sb) return sa - sb;
  return compareWalkPath(a.path, b.path);
}

function makePriorEntry(rec: PriorRecordShape): PriorAnchorEntry {
  const data = rec.data;
  const id = typeof data.id === "string" ? data.id : "";
  const date = typeof data.created === "string" ? data.created.slice(0, 10) : "";
  const lease = typeof data.lease === "string" && data.lease ? data.lease : null;
  return {
    id,
    prefix: prefixOfRecordId(id),
    kind: rec.kind,
    date,
    seq: seqOfRecordId(id),
    lease,
    leaseSeq: citationLeaseSequence(lease),
    path: rec.path,
  };
}

function addPriorEntries(
  byAnchor: Map<string, PriorAnchorEntry[]>,
  rec: PriorRecordShape,
  anchorsByPath?: Map<string, string[]>,
  entryByPath?: Map<string, PriorAnchorEntry>,
): void {
  const data = rec.data;
  const id = typeof data.id === "string" ? data.id : "";
  if (!id) return;
  const entry = makePriorEntry(rec);
  const anchors = allAnchorsForIndex(data);
  for (const a of anchors) {
    let arr = byAnchor.get(a);
    if (!arr) {
      arr = [];
      byAnchor.set(a, arr);
    }
    arr.push(entry);
  }
  anchorsByPath?.set(rec.path, anchors);
  entryByPath?.set(rec.path, entry);
}

function incCount(map: Map<unknown, number>, id: unknown): void {
  map.set(id, (map.get(id) ?? 0) + 1);
}
function decCount(map: Map<unknown, number>, id: unknown): void {
  const n = (map.get(id) ?? 0) - 1;
  if (n > 0) map.set(id, n);
  else map.delete(id);
}
function addDelta(map: Map<unknown, number>, id: unknown, delta: number): void {
  const n = (map.get(id) ?? 0) + delta;
  if (n === 0) map.delete(id);
  else map.set(id, n);
}

function bundleRecordPaths(b: RepoContent["findings"][number]): string[] {
  const out = [b.finding.path];
  for (const r of b.reviews) out.push(r.path);
  for (const d of b.decisions) out.push(d.path);
  if (b.withdrawal) out.push(b.withdrawal.path);
  return out;
}

/**
 * Expand `deltaPaths` with sibling review/decision/withdrawal paths whenever a finding bundle's `finding.md`
 * changes, since a missing/malformed or restored `finding.md` collapses or restores the entire bundle in `loadRepo`.
 */
export function expandBundleDeltaPaths(
  base: BaseValidationIndex,
  repo: RepoContent,
  deltaPaths: ReadonlySet<string>,
): ReadonlySet<string> {
  let touchedFindingDirs: Set<string> | undefined;
  for (const p of deltaPaths) {
    const m = /^findings\/(FND-\d{6,})\/finding\.md$/.exec(p);
    if (m) (touchedFindingDirs ??= new Set()).add(m[1]!);
  }
  if (!touchedFindingDirs) return deltaPaths;
  const expanded = new Set<string>(deltaPaths);
  for (const dirName of touchedFindingDirs) {
    for (const p of base.findingBundlePaths.get(dirName) ?? []) expanded.add(p);
  }
  for (const b of repo.findings) {
    const dirName = b.dir.slice("findings/".length);
    if (!touchedFindingDirs.has(dirName)) continue;
    for (const p of bundleRecordPaths(b)) expanded.add(p);
  }
  return expanded;
}

export function buildBaseValidationIndex(repo: RepoContent, policy: Policy): BaseValidationIndex {
  const nodesById = new Map<string, IndexedNode>();
  const occurrences = new Map<string, IndexedNode[]>();
  const nodeIdByPath = new Map<string, string>();
  forEachNodeRecord(repo, (rec) => {
    const node = indexedNodeFromRecord(rec);
    if (!node) return;
    nodeIdByPath.set(rec.path, node.id);
    let occ = occurrences.get(node.id);
    if (!occ) {
      occ = [];
      occurrences.set(node.id, occ);
    }
    occ.push(node);
    if (!nodesById.has(node.id)) nodesById.set(node.id, node);
  });

  const types = policy.linkTypes.types;
  const declarers = new Map<string, DeclarerEntry[]>();
  const incomingReqCounts = new Map<string, number>();
  const acyclicEdges: AcyclicEdge[] = [];
  const lookup = (id: string) => nodesById.get(id);
  for (const node of nodesById.values()) {
    for (let i = 0; i < node.links.length; i++) {
      const cand = linkCandidate(node, node.links[i]!, lookup, types);
      if (!cand) continue;
      let arr = declarers.get(cand.key);
      if (!arr) {
        arr = [];
        declarers.set(cand.key, arr);
      }
      if (arr.length === 0 && cand.semantic) {
        const sem = cand.semantic;
        const rule = types[sem.type];
        if (rule?.acyclic) {
          acyclicEdges.push({ key: cand.key, path: node.path, linkIdx: i, type: sem.type, from: sem.from, to: sem.to });
        }
        if (sem.type === "proved-by" || sem.type === "tested-by") {
          const ck = `${sem.type}\0${sem.to}`;
          incomingReqCounts.set(ck, (incomingReqCounts.get(ck) ?? 0) + 1);
        }
      }
      arr.push({ path: node.path, linkIdx: i });
    }
  }

  const targetPathByTargetId = new Map<string, Set<string>>();
  for (const node of nodesById.values()) {
    for (const l of node.links) {
      if (typeof l.target !== "string") continue;
      let set = targetPathByTargetId.get(l.target);
      if (!set) {
        set = new Set();
        targetPathByTargetId.set(l.target, set);
      }
      set.add(node.path);
    }
  }

  const priorByAnchor = new Map<string, PriorAnchorEntry[]>();
  const priorAnchorsByPath = new Map<string, string[]>();
  const priorEntryByPath = new Map<string, PriorAnchorEntry>();
  for (const b of repo.findings) {
    if (b.withdrawal) continue;
    addPriorEntries(priorByAnchor, {
      data: b.finding.data as unknown as Record<string, unknown>,
      path: b.finding.path,
      kind: "finding",
    }, priorAnchorsByPath, priorEntryByPath);
  }
  for (const g of repo.graveyard) {
    addPriorEntries(priorByAnchor, {
      data: g.data as unknown as Record<string, unknown>,
      path: g.path,
      kind: "graveyard",
    }, priorAnchorsByPath, priorEntryByPath);
  }
  for (const c of repo.coverage) {
    addPriorEntries(priorByAnchor, {
      data: c.data as unknown as Record<string, unknown>,
      path: c.path,
      kind: "coverage",
    }, priorAnchorsByPath, priorEntryByPath);
  }
  for (const arr of priorByAnchor.values()) arr.sort(comparePriorOrder);

  const fndIdCounts = new Map<unknown, number>();
  const findingIdsByDir = new Map<string, unknown>();
  const findingBundlePaths = new Map<string, readonly string[]>();
  for (const b of repo.findings) {
    const dirName = b.dir.slice("findings/".length);
    incCount(fndIdCounts, b.finding.data.id);
    findingIdsByDir.set(dirName, b.finding.data.id);
    findingBundlePaths.set(dirName, bundleRecordPaths(b));
  }
  const grvIdCounts = new Map<unknown, number>();
  for (const g of repo.graveyard) incCount(grvIdCounts, g.data.id);

  const followUps = buildFollowUpBaseIndex(repo, policy);
  return {
    linkTypesKey: linkTypesKey(policy),
    followUpPolicyKey: followUpPolicyKeyFor(policy),
    nodesById,
    occurrences,
    nodeIdByPath,
    declarers,
    incomingReqCounts,
    acyclicEdges,
    targetPathByTargetId,
    priorByAnchor,
    priorAnchorsByPath,
    priorEntryByPath,
    fndIdCounts,
    grvIdCounts,
    findingIdsByDir,
    findingBundlePaths,
    followUps,
  };
}

// ------------------------------------------------------------------ overlay / advance patch

interface NodePatch {
  affectedIds: Set<string>;
  occurrences: Map<string, readonly IndexedNode[]>;
  effective: Map<string, IndexedNode | undefined>;
  changedOldPaths: Set<string>;
  changedNewPaths: Set<string>;
  newByPath: Map<string, IndexedNode>;
  targetPathByTargetId?: Map<string, Set<string>>;
}

interface LinkPatch {
  recomputePaths: Set<string>;
  declarerOverrides: Map<string, DeclarerEntry[]>;
  incomingOverrides: Map<string, number>;
  acyclicUpdates: Map<string, AcyclicEdge | null>;
  acyclicEdges?: AcyclicEdge[];
}

interface PriorOverlay {
  entriesForAnchor(anchor: string): readonly PriorAnchorEntry[];
  changedSourcePaths: Set<string>;
  newEntriesByPath: Map<string, { entry: PriorAnchorEntry; anchors: string[] }>;
  baseAnchorsByPath: ReadonlyMap<string, readonly string[]>;
  baseEntryByPath: ReadonlyMap<string, PriorAnchorEntry>;
}

export interface ValidationOverlay {
  readonly base: BaseValidationIndex;
  readonly headRepo: RepoContent;
  readonly deltaPaths: ReadonlySet<string>;
  readonly nodePatch: NodePatch;
  readonly linkPatch: LinkPatch;
  readonly priorOverlay: PriorOverlay;
  getNode(id: string): IndexedNode | undefined;
  hasNode(id: string): boolean;
  occurrencesForId(id: string): readonly IndexedNode[];
  effectiveNodeAtPath(path: string): IndexedNode | undefined;
  getDeclarers(key: string): readonly DeclarerEntry[];
  getIncomingCount(type: string, to: string): number;
  getAcyclicEdges(): readonly AcyclicEdge[];
  getFndIdsSet(): StringMembership;
  getGrvIdsSet(): StringMembership;
  getTargetPathByTargetId(): ReadonlyMap<string, ReadonlySet<string>>;
  getOccurrencesMap(): ReadonlyMap<string, readonly IndexedNode[]>;
}

function nodePatchFor(base: BaseValidationIndex, repo: RepoContent, deltaPaths: ReadonlySet<string>): NodePatch {
  const newByPath = new Map<string, IndexedNode>();
  forEachNodeRecord(repo, (rec) => {
    if (!deltaPaths.has(rec.path)) return;
    const node = indexedNodeFromRecord(rec);
    if (node) newByPath.set(rec.path, node);
  });
  const affectedIds = new Set<string>();
  for (const p of deltaPaths) {
    const id = base.nodeIdByPath.get(p);
    if (id !== undefined) affectedIds.add(id);
  }
  for (const node of newByPath.values()) affectedIds.add(node.id);
  const occOverrides = new Map<string, readonly IndexedNode[]>();
  const effective = new Map<string, IndexedNode | undefined>();
  const changedOldPaths = new Set<string>();
  const changedNewPaths = new Set<string>();
  for (const id of affectedIds) {
    const oldOcc = base.occurrences.get(id) ?? [];
    const merged: IndexedNode[] = [];
    for (const o of oldOcc) if (!deltaPaths.has(o.path)) merged.push(o);
    for (const n of newByPath.values()) if (n.id === id) merged.push(n);
    merged.sort((a, b) => compareGraphOrder(a.path, b.path));
    occOverrides.set(id, merged);
    const oldEff = base.nodesById.get(id);
    const newEff = merged[0];
    effective.set(id, newEff);
    if (oldEff && (!newEff || newEff.path !== oldEff.path || deltaPaths.has(oldEff.path) || newEff.data !== oldEff.data)) {
      changedOldPaths.add(oldEff.path);
    }
    if (newEff && (!oldEff || newEff.path !== oldEff.path || deltaPaths.has(newEff.path) || newEff.data !== oldEff.data)) {
      changedNewPaths.add(newEff.path);
    }
  }
  return { affectedIds, occurrences: occOverrides, effective, changedOldPaths, changedNewPaths, newByPath };
}

function makeOverlay(base: BaseValidationIndex, repo: RepoContent, rawDeltaPaths: ReadonlySet<string>, policy: Policy): ValidationOverlay {
  const deltaPaths = expandBundleDeltaPaths(base, repo, rawDeltaPaths);
  const nodePatch = nodePatchFor(base, repo, deltaPaths);
  const getNode = (id: string): IndexedNode | undefined =>
    nodePatch.effective.has(id) ? nodePatch.effective.get(id) : base.nodesById.get(id);
  // Base node lookup for removed/old contributions.
  const oldLookup = (id: string) => base.nodesById.get(id);
  const newLookup = (id: string) => getNode(id);
  const types = policy.linkTypes.types;

  const affectedTargetIds = new Set<string>();
  for (const id of nodePatch.affectedIds) {
    const oldEff = base.nodesById.get(id);
    const newEff = getNode(id);
    if (!!oldEff !== !!newEff || oldEff?.type !== newEff?.type) affectedTargetIds.add(id);
  }
  const recomputePaths = new Set<string>();
  for (const p of nodePatch.changedOldPaths) recomputePaths.add(p);
  for (const p of nodePatch.changedNewPaths) recomputePaths.add(p);
  for (const targetId of affectedTargetIds) {
    for (const p of base.targetPathByTargetId.get(targetId) ?? []) {
      if (recomputePaths.has(p)) continue;
      const id = base.nodeIdByPath.get(p);
      if (id === undefined) continue;
      const oldEff = base.nodesById.get(id);
      if (!oldEff || oldEff.path !== p) continue;
      // Unchanged effective node whose link targets a node whose existence/type changed.
      recomputePaths.add(p);
    }
  }

  const oldRecordAtPath = (path: string): IndexedNode | undefined => {
    const id = base.nodeIdByPath.get(path);
    if (id === undefined) return undefined;
    const occ = base.occurrences.get(id) ?? [];
    return occ.find((o) => o.path === path);
  };
  const newRecordAtPath = (path: string): IndexedNode | undefined => {
    if (nodePatch.newByPath.has(path)) return nodePatch.newByPath.get(path);
    const old = oldRecordAtPath(path);
    if (!old) return undefined;
    const eff = getNode(old.id);
    return eff && eff.path === path ? old : undefined;
  };

  interface NodeCand { key: string; linkIdx: number; semantic?: { type: string; from: string; to: string }; path: string; }
  const candsForOld = new Map<string, NodeCand[]>();
  const candsForNew = new Map<string, NodeCand[]>();
  const touchedKeys = new Set<string>();
  const newCandsByKey = new Map<string, NodeCand[]>();
  for (const path of recomputePaths) {
    const oldNode = oldRecordAtPath(path);
    const oldEff = oldNode && base.nodesById.get(oldNode.id)?.path === path ? oldNode : undefined;
    if (oldEff) {
      const list: NodeCand[] = [];
      for (let i = 0; i < oldEff.links.length; i++) {
        const cand = linkCandidate(oldEff, oldEff.links[i]!, oldLookup, types);
        if (!cand) continue;
        touchedKeys.add(cand.key);
        list.push({ key: cand.key, linkIdx: i, semantic: cand.semantic, path });
      }
      candsForOld.set(path, list);
    }
    const newNode = newRecordAtPath(path);
    if (newNode) {
      const eff = getNode(newNode.id);
      if (eff && eff.path === path) {
        const list: NodeCand[] = [];
        for (let i = 0; i < eff.links.length; i++) {
          const cand = linkCandidate(eff, eff.links[i]!, newLookup, types);
          if (!cand) continue;
          touchedKeys.add(cand.key);
          const entry: NodeCand = { key: cand.key, linkIdx: i, semantic: cand.semantic, path };
          list.push(entry);
          let byKey = newCandsByKey.get(cand.key);
          if (!byKey) {
            byKey = [];
            newCandsByKey.set(cand.key, byKey);
          }
          byKey.push(entry);
        }
        candsForNew.set(path, list);
      }
    }
  }

  const declarerOverrides = new Map<string, DeclarerEntry[]>();
  const incomingOverrides = new Map<string, number>();
  const incomingDelta = new Map<string, number>();
  const acyclicUpdates = new Map<string, AcyclicEdge | null>();
  for (const key of touchedKeys) {
    const baseList = base.declarers.get(key) ?? [];
    const filtered = baseList.filter((e) => !recomputePaths.has(e.path));
    const added = newCandsByKey.get(key) ?? [];
    const merged: DeclarerEntry[] = filtered.map((e) => ({ path: e.path, linkIdx: e.linkIdx }));
    for (const a of added) merged.push({ path: a.path, linkIdx: a.linkIdx });
    merged.sort((a, b) => compareGraphOrder(a.path, b.path) || a.linkIdx - b.linkIdx);
    declarerOverrides.set(key, merged);
    const oldFirst = baseList[0];
    const newFirst = merged[0];
    if (oldFirst && newFirst && oldFirst.path === newFirst.path && oldFirst.linkIdx === newFirst.linkIdx) continue;
    const edgeInfo = parseEdgeKey(key);
    const oldEdge = oldFirst && edgeInfo ? true : false;
    const newEdge = newFirst && edgeInfo ? true : false;
    if (edgeInfo && oldEdge !== newEdge && (edgeInfo.type === "proved-by" || edgeInfo.type === "tested-by")) {
      const ck = `${edgeInfo.type}\0${edgeInfo.to}`;
      incomingDelta.set(ck, (incomingDelta.get(ck) ?? 0) + (newEdge ? 1 : -1));
    }
    if (edgeInfo && types[edgeInfo.type]?.acyclic) {
      if (newFirst) {
        acyclicUpdates.set(key, {
          key,
          path: newFirst.path,
          linkIdx: newFirst.linkIdx,
          type: edgeInfo.type,
          from: edgeInfo.from,
          to: edgeInfo.to,
        });
      } else {
        acyclicUpdates.set(key, null);
      }
    }
  }
  for (const [k, v] of incomingDelta) incomingOverrides.set(k, v);

  const linkPatch: LinkPatch = { recomputePaths, declarerOverrides, incomingOverrides, acyclicUpdates };

  // Prior-work overlay.
  const changedFindingDirs = new Set<string>();
  const changedSourcePaths = new Set<string>();
  for (const p of deltaPaths) {
    const m = /^findings\/(FND-\d{6,})\//.exec(p);
    if (m) {
      changedFindingDirs.add(m[1]!);
      changedSourcePaths.add(`findings/${m[1]!}/finding.md`);
    }
    if (p.startsWith("graveyard/") || p.startsWith("findings/coverage/")) changedSourcePaths.add(p);
  }
  const newEntriesByPath = new Map<string, { entry: PriorAnchorEntry; anchors: string[] }>();
  for (const b of repo.findings) {
    const dirName = b.dir.slice("findings/".length);
    if (!changedFindingDirs.has(dirName)) continue;
    if (b.withdrawal) continue;
    const data = b.finding.data as unknown as Record<string, unknown>;
    const anchors = allAnchorsForIndex(data);
    if (typeof data.id !== "string" || !data.id) continue;
    newEntriesByPath.set(b.finding.path, { entry: makePriorEntry({ data, path: b.finding.path, kind: "finding" }), anchors });
  }
  for (const g of repo.graveyard) {
    if (!changedSourcePaths.has(g.path)) continue;
    const data = g.data as unknown as Record<string, unknown>;
    if (typeof data.id !== "string" || !data.id) continue;
    newEntriesByPath.set(g.path, { entry: makePriorEntry({ data, path: g.path, kind: "graveyard" }), anchors: allAnchorsForIndex(data) });
  }
  for (const c of repo.coverage) {
    if (!changedSourcePaths.has(c.path)) continue;
    const data = c.data;
    if (typeof data.id !== "string" || !data.id) continue;
    newEntriesByPath.set(c.path, { entry: makePriorEntry({ data, path: c.path, kind: "coverage" }), anchors: allAnchorsForIndex(data) });
  }
  const priorEntriesCache = new Map<string, PriorAnchorEntry[]>();
  const priorOverlay: PriorOverlay = {
    changedSourcePaths,
    newEntriesByPath,
    baseAnchorsByPath: base.priorAnchorsByPath,
    baseEntryByPath: base.priorEntryByPath,
    entriesForAnchor(anchor: string): readonly PriorAnchorEntry[] {
      const cached = priorEntriesCache.get(anchor);
      if (cached) return cached;
      const baseList = base.priorByAnchor.get(anchor) ?? [];
      const out: PriorAnchorEntry[] = [];
      for (const e of baseList) if (!changedSourcePaths.has(e.path)) out.push(e);
      for (const rec of newEntriesByPath.values()) {
        if (!rec.anchors.includes(anchor)) continue;
        out.push(rec.entry);
      }
      out.sort(comparePriorOrder);
      priorEntriesCache.set(anchor, out);
      return out;
    },
  };

  // Exact finding/graveyard id sets via targeted signed deltas of changed records.
  const fndDeltas = new Map<unknown, number>();
  for (const b of repo.findings) {
    const dirName = b.dir.slice("findings/".length);
    if (changedFindingDirs.has(dirName)) addDelta(fndDeltas, b.finding.data.id, 1);
  }
  for (const dir of changedFindingDirs) {
    if (base.findingIdsByDir.has(dir)) addDelta(fndDeltas, base.findingIdsByDir.get(dir), -1);
  }
  const grvDeltas = new Map<unknown, number>();
  for (const path of deltaPaths) {
    if (!path.startsWith("graveyard/")) continue;
    const oldId = base.priorEntryByPath.get(path)?.id;
    if (oldId !== undefined) addDelta(grvDeltas, oldId, -1);
  }
  for (const g of repo.graveyard) if (deltaPaths.has(g.path)) addDelta(grvDeltas, g.data.id, 1);
  const fndIdsView = patchedCountSetWithDelta(base.fndIdCounts, fndDeltas);
  const grvIdsView = patchedCountSetWithDelta(base.grvIdCounts, grvDeltas);

  // targetPathByTargetId overlay (needed only for advance materialization; expose getter building lazily).
  const getAcyclicEdges = (): readonly AcyclicEdge[] => {
    if (!acyclicUpdates.size) return base.acyclicEdges;
    const out: AcyclicEdge[] = [];
    for (const e of base.acyclicEdges) if (!acyclicUpdates.has(e.key)) out.push(e);
    for (const v of acyclicUpdates.values()) if (v) out.push(v);
    out.sort((a, b) => compareGraphOrder(a.path, b.path) || a.linkIdx - b.linkIdx);
    return out;
  };

  const getTargetPathByTargetId = (): ReadonlyMap<string, ReadonlySet<string>> => {
    const changedTargets = new Set<string>();
    for (const path of recomputePaths) {
      const oldNode = oldRecordAtPath(path);
      const oldEff = oldNode && base.nodesById.get(oldNode.id)?.path === path ? oldNode : undefined;
      if (oldEff) for (const l of oldEff.links) if (typeof l.target === "string") changedTargets.add(l.target);
      const newNode = newRecordAtPath(path);
      if (newNode) for (const l of newNode.links) if (typeof l.target === "string") changedTargets.add(l.target);
    }
    if (changedTargets.size === 0) return base.targetPathByTargetId as ReadonlyMap<string, ReadonlySet<string>>;
    const next = new Map<string, ReadonlySet<string>>();
    for (const [k, v] of base.targetPathByTargetId) next.set(k, v);
    for (const targetId of changedTargets) {
      const set = new Set(next.get(targetId) ?? []);
      for (const path of recomputePaths) {
        const oldNode = oldRecordAtPath(path);
        const oldEff = oldNode && base.nodesById.get(oldNode.id)?.path === path ? oldNode : undefined;
        if (oldEff && oldEff.links.some((l) => l.target === targetId)) set.delete(path);
        const newNode = newRecordAtPath(path);
        if (newNode && newNode.links.some((l) => l.target === targetId)) set.add(path);
      }
      if (set.size > 0) next.set(targetId, set);
      else next.delete(targetId);
    }
    return next;
  };

  return {
    base,
    headRepo: repo,
    deltaPaths,
    nodePatch,
    linkPatch,
    priorOverlay,
    getNode,
    hasNode: (id) => getNode(id) !== undefined,
    occurrencesForId: (id) => (nodePatch.occurrences.has(id) ? nodePatch.occurrences.get(id)! : base.occurrences.get(id) ?? EMPTY_ARR),
    effectiveNodeAtPath: (path) => {
      const id = nodePatch.newByPath.get(path)?.id ?? base.nodeIdByPath.get(path);
      if (id === undefined) return undefined;
      const node = getNode(id);
      return node && node.path === path ? node : undefined;
    },
    getDeclarers: (key) => linkPatch.declarerOverrides.get(key) ?? base.declarers.get(key) ?? EMPTY_ARR,
    getIncomingCount: (type, to) => {
      const ck = `${type}\0${to}`;
      const baseCount = base.incomingReqCounts.get(ck) ?? 0;
      return baseCount + (linkPatch.incomingOverrides.get(ck) ?? 0);
    },
    getAcyclicEdges,
    getFndIdsSet: () => fndIdsView,
    getGrvIdsSet: () => grvIdsView,
    getTargetPathByTargetId,
    getOccurrencesMap: () => {
      if (nodePatch.affectedIds.size === 0) return base.occurrences;
      const m = new Map(base.occurrences);
      for (const [id, arr] of nodePatch.occurrences) {
        if (arr.length === 0) m.delete(id);
        else m.set(id, arr);
      }
      return m;
    },
  };
}

function patchedCountSetWithDelta(baseCounts: ReadonlyMap<unknown, number>, delta: ReadonlyMap<unknown, number>): StringMembership {
  return {
    has(v: string): boolean {
      const n = (baseCounts.get(v) ?? 0) + (delta.get(v) ?? 0);
      return n > 0;
    },
  };
}

export interface PriorAnchorBaseIndex {
  readonly priorByAnchor: ReadonlyMap<string, readonly PriorAnchorEntry[]>;
  readonly priorAnchorsByPath: ReadonlyMap<string, readonly string[]>;
  readonly priorEntryByPath: ReadonlyMap<string, PriorAnchorEntry>;
}

export interface PriorOverlayView {
  entriesForAnchor(anchor: string): readonly PriorAnchorEntry[];
}

export function preparePriorOverlay(
  base: PriorAnchorBaseIndex,
  repo: RepoContent,
  deltaPaths: ReadonlySet<string>,
): PriorOverlayView {
  const changedFindingDirs = new Set<string>();
  const changedSourcePaths = new Set<string>();
  for (const p of deltaPaths) {
    const m = /^findings\/(FND-\d{6,})\//.exec(p);
    if (m) {
      changedFindingDirs.add(m[1]!);
      changedSourcePaths.add(`findings/${m[1]!}/finding.md`);
    }
    if (p.startsWith("graveyard/") || p.startsWith("findings/coverage/")) changedSourcePaths.add(p);
  }
  const newEntriesByPath = new Map<string, { entry: PriorAnchorEntry; anchors: string[] }>();
  for (const b of repo.findings) {
    const dirName = b.dir.slice("findings/".length);
    if (!changedFindingDirs.has(dirName) || b.withdrawal) continue;
    const data = b.finding.data as unknown as Record<string, unknown>;
    if (typeof data.id !== "string" || !data.id) continue;
    newEntriesByPath.set(b.finding.path, { entry: makePriorEntry({ data, path: b.finding.path, kind: "finding" }), anchors: allAnchorsForIndex(data) });
  }
  for (const g of repo.graveyard) {
    if (!changedSourcePaths.has(g.path)) continue;
    const data = g.data as unknown as Record<string, unknown>;
    if (typeof data.id !== "string" || !data.id) continue;
    newEntriesByPath.set(g.path, { entry: makePriorEntry({ data, path: g.path, kind: "graveyard" }), anchors: allAnchorsForIndex(data) });
  }
  for (const c of repo.coverage) {
    if (!changedSourcePaths.has(c.path)) continue;
    const data = c.data;
    if (typeof data.id !== "string" || !data.id) continue;
    newEntriesByPath.set(c.path, { entry: makePriorEntry({ data, path: c.path, kind: "coverage" }), anchors: allAnchorsForIndex(data) });
  }
  const cache = new Map<string, PriorAnchorEntry[]>();
  return {
    entriesForAnchor(anchor: string): readonly PriorAnchorEntry[] {
      const cached = cache.get(anchor);
      if (cached) return cached;
      const out: PriorAnchorEntry[] = [];
      for (const e of base.priorByAnchor.get(anchor) ?? []) {
        if (!changedSourcePaths.has(e.path)) out.push(e);
      }
      for (const rec of newEntriesByPath.values()) {
        if (rec.anchors.includes(anchor)) out.push(rec.entry);
      }
      out.sort(comparePriorOrder);
      cache.set(anchor, out);
      return out;
    },
  };
}

export function prepareValidationOverlay(
  base: BaseValidationIndex,
  repo: RepoContent,
  deltaPaths: ReadonlySet<string>,
  policy: Policy,
): ValidationOverlay {
  return makeOverlay(base, repo, deltaPaths, policy);
}

const REQ_IMP_PIN = 1 << 2;
const REQ_ABOUT = 1 << 3;
const REQ_PROVED_BY = 1 << 4;
const REQ_TESTED_BY = 1 << 5;
const REQ_IMPLEMENTS = 1 << 6;
const REQ_TASK_LINK = 1 << 7;
const REQ_DEC_ABOUT_SUBJ = 1 << 8;
const REQ_ASKS_ABOUT = 1 << 9;
const REQ_LEAD_DERIVED = 1 << 10;
const REQ_GRV_SUBJ = 1 << 11;
const REQ_EXPLAINS = 1 << 12;

/** Exact `checkRequiredLinks` for one node using overlay head semantics and incoming proved-by/tested-by counts. */
export function scopedRequiredIssues(node: IndexedNode, semantic: readonly SemanticLink[], overlay: ValidationOverlay): Issue[] {
  const issues: Issue[] = [];
  const need = (ok: boolean, what: string) => {
    if (!ok) issues.push(err(node.path, "link.required", `${node.type} ${node.id} must have ${what} (§11.4)`));
  };
  let mask = 0;
  let reviewCount = 0;
  let reviewTarget: string | undefined;
  const subject = typeof node.data.subject === "string" ? node.data.subject : undefined;
  if (overlay.getIncomingCount("proved-by", node.id) > 0) mask |= REQ_PROVED_BY;
  if (overlay.getIncomingCount("tested-by", node.id) > 0) mask |= REQ_TESTED_BY;
  for (const l of semantic) {
    if (l.from !== node.id) continue;
    const toNode = overlay.getNode(l.to);
    const toT = toNode?.type;
    if (toT === "baseline-pin") mask |= REQ_IMP_PIN;
    switch (l.type) {
      case "part-of":
        if (toT === "spec-section" || toT === "baseline-pin") mask |= 1 << 0;
        if (toT === "implementation" || toT === "code-location") mask |= 1 << 1;
        break;
      case "about":
        mask |= REQ_ABOUT | REQ_TASK_LINK;
        if (subject && l.to === subject) mask |= REQ_DEC_ABOUT_SUBJ;
        if (!subject || l.to === subject) mask |= REQ_GRV_SUBJ;
        break;
      case "refutes":
        if (!subject || l.to === subject) mask |= REQ_GRV_SUBJ;
        break;
      case "reviews":
        if (reviewCount < 255) reviewCount++;
        if (reviewCount === 1) reviewTarget = l.to;
        break;
      case "implements":
        if (toT === "implementation") mask |= REQ_IMPLEMENTS;
        break;
      case "derived-from":
        mask |= REQ_TASK_LINK;
        if (toT === "question" || toT === "finding") mask |= REQ_LEAD_DERIVED;
        break;
      case "asks-about":
        mask |= REQ_ASKS_ABOUT;
        break;
      case "explains":
        mask |= REQ_EXPLAINS;
        break;
      default:
        break;
    }
  }
  switch (node.type) {
    case "spec-section":
      need((mask & (1 << 0)) !== 0, "a part-of link to its spec root (another SPC- or its PIN-)");
      break;
    case "code-location":
      need((mask & (1 << 1)) !== 0, "a part-of link to an implementation");
      break;
    case "implementation":
      need(node.pins.length > 0 || (mask & REQ_IMP_PIN) !== 0, "a PIN- (pins entry or link)");
      break;
    case "finding":
      need((mask & REQ_ABOUT) !== 0, "an about link to at least one target");
      break;
    case "review":
      need(reviewCount === 1, "exactly one reviews link");
      if (reviewCount === 1 && subject && reviewTarget !== subject) {
        issues.push(err(node.path, "link.review-subject", `reviews link must point at the subject ${subject}`));
      }
      break;
    case "proof":
      need((mask & REQ_PROVED_BY) !== 0, "a proved-by declaration from a spec-section or concept");
      break;
    case "test-vector-set":
      need((mask & REQ_TESTED_BY) !== 0, "a tested-by declaration from at least one target");
      break;
    case "adapter":
      need((mask & REQ_IMPLEMENTS) !== 0, "an implements link to an IMP- node");
      break;
    case "task":
      need((mask & REQ_TASK_LINK) !== 0, "an about or derived-from link");
      break;
    case "decision":
      if ((mask & REQ_ABOUT) !== 0 && subject && (mask & REQ_DEC_ABOUT_SUBJ) === 0) {
        issues.push(err(node.path, "link.required", `decision ${node.id} must link about its subject ${subject}`));
      }
      break;
    case "question":
      need((mask & REQ_ASKS_ABOUT) !== 0, "an asks-about link to at least one node");
      break;
    case "lead":
      need(
        (mask & REQ_LEAD_DERIVED) !== 0 || (Array.isArray(node.data.from_follow_ups) && node.data.from_follow_ups.length > 0),
        "a derived-from link to a question or finding",
      );
      break;
    case "graveyard":
      need((mask & REQ_GRV_SUBJ) !== 0, "a refutes or about link to its subject");
      break;
    case "explainer":
      need((mask & REQ_EXPLAINS) !== 0, "an explains link to a concept or spec-section");
      break;
    default:
      break;
  }
  return issues;
}

/** Evaluate one effective node's declared links exactly as `checkLinks` would, using overlay duplicate state. */
export function evaluateNodeLinksForScoped(
  node: IndexedNode,
  overlay: ValidationOverlay,
  policy: Policy,
): { issues: Issue[]; semantic: SemanticLink[] } {
  const issues: Issue[] = [];
  const semantic: SemanticLink[] = [];
  const types = policy.linkTypes.types;
  const nLinks = node.links;
  for (let i = 0; i < nLinks.length; i++) {
    const l = nLinks[i]!;
    const where = () => `links[${i}] (${String(l.type)} → ${String(l.target)})`;
    const rule = typeof l.type === "string" && Object.hasOwn(types, l.type) ? types[l.type] : undefined;
    if (!rule) {
      issues.push(err(node.path, "link.unknown-type", `${where()}: unknown link type`));
      continue;
    }
    if (typeof l.target !== "string") {
      issues.push(err(node.path, "link.target", `${where()}: target must be a string`));
      continue;
    }
    if (isUrl(l.target)) {
      if (!rule.to.includes("url")) {
        issues.push(err(node.path, "link.url-target", `${where()}: only cites may point at an external URL`));
      } else {
        const key = `url\0${node.id}\0${l.type}\0${l.target}`;
        const list = overlay.getDeclarers(key);
        const first = list[0];
        if (!first || first.path !== node.path || first.linkIdx !== i) {
          issues.push(err(node.path, "link.duplicate", `${where()}: duplicate of link in ${first?.path ?? node.path}`));
        }
      }
      continue;
    }
    if (l.target === node.id) {
      issues.push(err(node.path, "link.self", `${where()}: a node cannot link to itself`));
      continue;
    }
    if (l.type === "about" && /^IMN-\d{6,}$/.test(l.target)) {
      if (!fromAllowed(rule, node.type)) {
        issues.push(err(node.path, "link.type-mismatch", `${where()}: ${l.type} does not allow ${node.type} → implementer-focus`));
        continue;
      }
      const key = `ext\0${l.type}\0${node.id}\0${l.target}`;
      const list = overlay.getDeclarers(key);
      const first = list[0];
      if (!first || first.path !== node.path || first.linkIdx !== i) {
        issues.push(err(node.path, "link.duplicate", `${where()}: link already declared in ${first?.path ?? node.path} (REQ-1103)`));
        continue;
      }
      semantic.push({ type: l.type, from: node.id, to: l.target, declaredOn: node.id, path: node.path });
      continue;
    }
    const target = overlay.getNode(l.target);
    const targetType = target?.type ?? typeOfId(l.target);
    if (!target || !targetType) {
      issues.push(err(node.path, "link.dangling", `${where()}: target does not exist`));
      continue;
    }
    const isTarget = rule.declared_on === "target";
    const from = isTarget ? target.id : node.id;
    const to = isTarget ? node.id : target.id;
    const fromT = isTarget ? targetType : node.type;
    const toT = isTarget ? node.type : targetType;
    if (!linkAllowed(rule, fromT, toT)) {
      const swapped = isTarget ? linkAllowed(rule, node.type, targetType) : linkAllowed(rule, targetType, node.type);
      if (swapped) {
        issues.push(err(node.path, "link.wrong-end", `${where()}: ${l.type} must be declared on the ${isTarget ? "target (the proof or vector set)" : "source"} node (REQ-1103)`));
      } else {
        issues.push(err(node.path, "link.type-mismatch", `${where()}: ${l.type} does not allow ${fromT} → ${toT}`));
      }
      continue;
    }
    const key = `sem\0${l.type}\0${from}\0${to}`;
    const list = overlay.getDeclarers(key);
    const first = list[0];
    if (!first || first.path !== node.path || first.linkIdx !== i) {
      issues.push(err(node.path, "link.duplicate", `${where()}: link already declared in ${first?.path ?? node.path} (REQ-1103)`));
      continue;
    }
    semantic.push({ type: l.type, from, to, declaredOn: node.id, path: node.path });
  }
  return { issues, semantic };
}

/** Collect effective head nodes whose paths are in `paths`, in exact graph order. */
export function effectiveNodesAtPaths(
  repo: RepoContent,
  overlay: ValidationOverlay,
  paths: ReadonlySet<string>,
): IndexedNode[] {
  const out: IndexedNode[] = [];
  const seen = new Set<string>();
  forEachNodeRecord(repo, (rec) => {
    if (!paths.has(rec.path)) return;
    const node = indexedNodeFromRecord(rec);
    if (!node) return;
    const eff = overlay.getNode(node.id);
    if (!eff || eff.path !== rec.path) return;
    if (seen.has(rec.path)) return;
    seen.add(rec.path);
    out.push(eff);
  });
  out.sort((a, b) => compareGraphOrder(a.path, b.path));
  return out;
}

/** All node records at `paths` in graph order (including duplicate-ID records). */
export function nodeRecordsAtPaths(
  repo: RepoContent,
  paths: ReadonlySet<string>,
): { path: string; id: string }[] {
  const out: { path: string; id: string }[] = [];
  forEachNodeRecord(repo, (rec) => {
    if (!paths.has(rec.path)) return;
    const node = indexedNodeFromRecord(rec);
    if (node) out.push({ path: rec.path, id: node.id });
  });
  out.sort((a, b) => compareGraphOrder(a.path, b.path));
  return out;
}

export { forEachNodeRecord };

export function advanceBaseValidationIndex(
  base: BaseValidationIndex,
  _prevRepo: RepoContent,
  nextRepo: RepoContent,
  delta: { addedOrModified: ReadonlySet<string>; deleted: ReadonlySet<string> },
  policy: Policy,
): BaseValidationIndex {
  const rawDeltaPaths = new Set<string>([...delta.addedOrModified, ...delta.deleted]);
  const policyKey = linkTypesKey(policy);
  const fuKey = followUpPolicyKeyFor(policy);
  if (base.linkTypesKey !== policyKey || base.followUpPolicyKey !== fuKey) {
    return buildBaseValidationIndex(nextRepo, policy);
  }
  const deltaPaths = expandBundleDeltaPaths(base, nextRepo, rawDeltaPaths);
  const overlay = makeOverlay(base, nextRepo, deltaPaths, policy);
  const next = new Map(base.nodesById);
  for (const [id, node] of overlay.nodePatch.effective) {
    if (node) next.set(id, node);
    else next.delete(id);
  }
  const nextOcc = new Map(base.occurrences);
  for (const [id, arr] of overlay.nodePatch.occurrences) {
    if (arr.length === 0) nextOcc.delete(id);
    else nextOcc.set(id, arr);
  }
  const nextNodeIdByPath = new Map(base.nodeIdByPath);
  for (const p of deltaPaths) {
    const id = base.nodeIdByPath.get(p);
    if (id !== undefined && overlay.nodePatch.newByPath.get(p)?.id !== id) nextNodeIdByPath.delete(p);
  }
  for (const [p, node] of overlay.nodePatch.newByPath) nextNodeIdByPath.set(p, node.id);

  const nextDeclarers = new Map(base.declarers);
  for (const [k, arr] of overlay.linkPatch.declarerOverrides) {
    if (arr.length === 0) nextDeclarers.delete(k);
    else nextDeclarers.set(k, arr);
  }
  const nextIncoming = new Map(base.incomingReqCounts);
  for (const [ck, d] of overlay.linkPatch.incomingOverrides) {
    const n = (nextIncoming.get(ck) ?? 0) + d;
    if (n > 0) nextIncoming.set(ck, n);
    else nextIncoming.delete(ck);
  }
  const nextAcyclic = overlay.getAcyclicEdges();

  const nextTargetPaths = overlay.getTargetPathByTargetId();
  const nextTargetPathByTargetId = new Map<string, ReadonlySet<string>>();
  for (const [k, v] of nextTargetPaths) nextTargetPathByTargetId.set(k, v);

  // Prior overlay materialization.
  const touchedAnchors = new Set<string>();
  for (const p of overlay.priorOverlay.changedSourcePaths) {
    for (const a of base.priorAnchorsByPath.get(p) ?? []) touchedAnchors.add(a);
    const rec = overlay.priorOverlay.newEntriesByPath.get(p);
    if (rec) for (const a of rec.anchors) touchedAnchors.add(a);
  }
  const nextPriorByAnchor = new Map(base.priorByAnchor);
  for (const anchor of touchedAnchors) {
    const entries = overlay.priorOverlay.entriesForAnchor(anchor);
    if (entries.length === 0) nextPriorByAnchor.delete(anchor);
    else nextPriorByAnchor.set(anchor, [...entries]);
  }
  const nextPriorAnchorsByPath = new Map(base.priorAnchorsByPath);
  const nextPriorEntryByPath = new Map(base.priorEntryByPath);
  for (const p of overlay.priorOverlay.changedSourcePaths) {
    nextPriorAnchorsByPath.delete(p);
    nextPriorEntryByPath.delete(p);
  }
  for (const [p, rec] of overlay.priorOverlay.newEntriesByPath) {
    nextPriorAnchorsByPath.set(p, rec.anchors);
    nextPriorEntryByPath.set(p, rec.entry);
  }

  // fnd/grv counts.
  const nextFndCounts = new Map(base.fndIdCounts);
  const changedFindingDirs = new Set<string>();
  for (const p of deltaPaths) {
    const m = /^findings\/(FND-\d{6,})\//.exec(p);
    if (m) changedFindingDirs.add(m[1]!);
  }
  const nextFindingIdsByDir = new Map(base.findingIdsByDir);
  const nextFindingBundlePaths = new Map(base.findingBundlePaths);
  if (changedFindingDirs.size > 0) {
    for (const dir of changedFindingDirs) {
      if (base.findingIdsByDir.has(dir)) decCount(nextFndCounts, base.findingIdsByDir.get(dir));
      nextFindingIdsByDir.delete(dir);
      nextFindingBundlePaths.delete(dir);
    }
    for (const b of nextRepo.findings) {
      const dirName = b.dir.slice("findings/".length);
      if (changedFindingDirs.has(dirName)) {
        incCount(nextFndCounts, b.finding.data.id);
        nextFindingIdsByDir.set(dirName, b.finding.data.id);
        nextFindingBundlePaths.set(dirName, bundleRecordPaths(b));
      }
    }
  }
  const nextGrvCounts = new Map(base.grvIdCounts);
  let grvChanged = false;
  for (const p of deltaPaths) {
    if (p.startsWith("graveyard/")) {
      grvChanged = true;
      const oldId = base.priorEntryByPath.get(p)?.id;
      if (oldId !== undefined) decCount(nextGrvCounts, oldId);
    }
  }
  if (grvChanged) for (const g of nextRepo.graveyard) if (deltaPaths.has(g.path)) incCount(nextGrvCounts, g.data.id);

  const followUps = advanceFollowUpBaseIndex(base.followUps, nextRepo, deltaPaths, policy);

  return {
    linkTypesKey: policyKey,
    followUpPolicyKey: fuKey,
    nodesById: next,
    occurrences: nextOcc,
    nodeIdByPath: nextNodeIdByPath,
    declarers: nextDeclarers,
    incomingReqCounts: nextIncoming,
    acyclicEdges: nextAcyclic,
    targetPathByTargetId: nextTargetPathByTargetId,
    priorByAnchor: nextPriorByAnchor,
    priorAnchorsByPath: nextPriorAnchorsByPath,
    priorEntryByPath: nextPriorEntryByPath,
    fndIdCounts: nextFndCounts,
    grvIdCounts: nextGrvCounts,
    findingIdsByDir: nextFindingIdsByDir,
    findingBundlePaths: nextFindingBundlePaths,
    followUps,
  };
}
