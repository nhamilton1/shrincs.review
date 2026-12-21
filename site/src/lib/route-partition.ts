// Build-time route partitioning and stratified sampling for static generation.
// - Full builds (default): shard heavy O(N) routes across parallel worker processes via SITE_SHARD_COUNT / SITE_SHARD_INDEX.
// - Sampled verification builds (SITE_SAMPLE_ROUTES=1 in merge-group CI): load and derive 100% of live records in data.ts,
//   then render a deterministic stratified subset covering every record kind, finding state, and template branch.
import type { AskedQuestionView, FindingRow, NodeEntry } from "./data.ts";

const shardCount = Math.max(1, Number.parseInt(process.env.SITE_SHARD_COUNT ?? "1", 10) || 1);
const shardIndex = Math.max(0, Number.parseInt(process.env.SITE_SHARD_INDEX ?? "0", 10) || 0);
export const isSampledBuild = process.env.SITE_SAMPLE_ROUTES === "1";

export const NODE_PRIMARY_SHARD_SHARE = 0.14;

export interface PartitionOptions {
  /** Share of items assigned to shard 0 when `shardCount >= 3` (interleaved across the full array); workers split the rest evenly. */
  primaryShare?: number;
}

export function isPrimaryShard(): boolean {
  return shardIndex === 0;
}

/** Deterministic total mapping from item index to a single shard in `0..totalShards-1`. */
export function shardForIndex(index: number, totalShards: number, primaryShare?: number): number {
  if (totalShards <= 1) return 0;
  if (primaryShare === undefined || totalShards < 3) return index % totalShards;
  const primarySlots = Math.max(1, Math.min(99, Math.round(primaryShare * 100)));
  const cur = Math.floor(((index + 1) * primarySlots) / 100);
  const prev = Math.floor((index * primarySlots) / 100);
  if (cur > prev) return 0;
  const workerOrdinal = index - cur;
  return 1 + (workerOrdinal % (totalShards - 1));
}

export function partitionItemsForShard<T>(
  items: T[],
  targetShard: number,
  totalShards: number,
  primaryShare?: number,
): T[] {
  if (totalShards <= 1) return targetShard === 0 ? items : [];
  return items.filter((_, idx) => shardForIndex(idx, totalShards, primaryShare) === targetShard);
}

export function partitionShardedRoute<T>(
  items: T[],
  sample?: (all: T[]) => T[],
  opts?: PartitionOptions,
): T[] {
  if (isSampledBuild && sample) return sample(items);
  return partitionItemsForShard(items, shardIndex, shardCount, opts?.primaryShare);
}

export function sampleNodeEntries(nodes: NodeEntry[]): NodeEntry[] {
  if (nodes.length <= 240) return nodes;
  const byType = new Map<string, NodeEntry[]>();
  for (const n of nodes) {
    let bucket = byType.get(n.type);
    if (!bucket) {
      bucket = [];
      byType.set(n.type, bucket);
    }
    bucket.push(n);
  }
  const picked = new Map<string, NodeEntry>();
  const sizeOf = (n: NodeEntry) => n.bodyBytes ?? Buffer.byteLength(n.body);
  for (const list of byType.values()) {
    for (const n of list.slice(0, 6)) picked.set(n.id, n);
    for (const n of list.slice(-4)) picked.set(n.id, n);
    let longest = list[0]!;
    let longestSize = sizeOf(longest);
    for (const n of list) {
      const sz = sizeOf(n);
      if (sz > longestSize) {
        longest = n;
        longestSize = sz;
      }
    }
    picked.set(longest.id, longest);
  }
  return [...picked.values()];
}

export function sampleFindingRows(rows: FindingRow[]): FindingRow[] {
  if (rows.length <= 120) return rows;
  const byState = new Map<string, FindingRow[]>();
  for (const r of rows) {
    const key = `${r.source}:${r.state}`;
    let bucket = byState.get(key);
    if (!bucket) {
      bucket = [];
      byState.set(key, bucket);
    }
    bucket.push(r);
  }
  const picked = new Map<string, FindingRow>();
  for (const list of byState.values()) {
    for (const r of list.slice(0, 4)) picked.set(r.id, r);
    for (const r of list.slice(-2)) picked.set(r.id, r);
  }
  // Ensure records with reviews, decisions, and withdrawals are represented if present.
  for (const r of rows) {
    if (picked.size >= 140) break;
    if ((r.bundle?.decisions.length ?? 0) > 0 || r.bundle?.withdrawal || (r.bundle?.reviews.length ?? 0) >= 3) {
      picked.set(r.id, r);
    }
  }
  return [...picked.values()];
}

export function samplePages<T>(pages: T[]): T[] {
  if (pages.length <= 6) return pages;
  return [...pages.slice(0, 4), ...pages.slice(-2)];
}

export function sampleAskedQuestions(items: AskedQuestionView[]): AskedQuestionView[] {
  if (items.length <= 40) return items;
  const byState = new Map<string, AskedQuestionView[]>();
  for (const x of items) {
    const key = x.q.task_state ?? x.q.state;
    let bucket = byState.get(key);
    if (!bucket) {
      bucket = [];
      byState.set(key, bucket);
    }
    bucket.push(x);
  }
  const picked = new Map<string, AskedQuestionView>();
  for (const list of byState.values()) {
    for (const x of list.slice(0, 4)) picked.set(x.q.id, x);
    for (const x of list.slice(-2)) picked.set(x.q.id, x);
  }
  return [...picked.values()].slice(0, 40);
}
