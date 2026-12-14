// Fast O(tokens) semantic duplicate lookup over task and deliverable titles using an inverted token index with
// Jaccard prefix filtering. Only titles with at least `follow_ups.min_tokens` distinct tokens (default 3) are indexed
// or matched, so short or generic titles (such as synthetic test stubs like "t" or "Question") never trigger false
// positives.
import { followUpPolicy, tokens, type FollowUpPolicy, type Policy } from "@shrincs/checker";

export interface IndexedTitle<T = undefined> {
  id: string;
  title: string;
  meta: T;
}

interface StoredEntry<T> extends IndexedTitle<T> {
  toks: ReadonlySet<string>;
}

export class TitleIndex<T = undefined> {
  private readonly pol: FollowUpPolicy;
  private readonly entries: StoredEntry<T>[] = [];
  private readonly postings = new Map<string, number[]>();

  constructor(policy: Policy) {
    this.pol = followUpPolicy(policy);
  }

  get minTokens(): number {
    return this.pol.min_tokens;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Add a title to the index if it has at least `min_tokens` distinct tokens. Returns true when indexed. */
  add(id: string, title: string, meta?: T): boolean {
    if (!title) return false;
    const toks = tokens(title);
    if (toks.size < this.pol.min_tokens) return false;
    const idx = this.entries.length;
    this.entries.push({ id, title, meta: meta as T, toks });
    for (const tok of toks) {
      let list = this.postings.get(tok);
      if (!list) {
        list = [];
        this.postings.set(tok, list);
      }
      list.push(idx);
    }
    return true;
  }

  /**
   * Return the first indexed entry whose title is `similar()` to `title` (excluding `excludeId`), or null.
   * Titles with fewer than `min_tokens` distinct tokens never match anything.
   *
   * Prefix-filtering bound (Pigeonhole Principle): for sets A, B with |A|, |B| >= min_tokens, Jaccard(A, B) >= s
   * requires |A ∩ B| >= minShared = ceil(s * |B|). Therefore B can miss at most `|B| - minShared` tokens in A, so
   * every true match MUST appear in at least one of the `prefixLen = |B| - minShared + 1` rarest posting lists of B.
   * Scanning only those rarest lists avoids high-frequency domain tokens while preserving zero false negatives.
   */
  match(title: string, excludeId?: string): IndexedTitle<T> | null {
    if (this.entries.length === 0 || !title) return null;
    const toks = tokens(title);
    const bSize = toks.size;
    if (bSize < this.pol.min_tokens) return null;
    const s = this.pol.similarity;
    const minShared = Math.max(1, Math.ceil(s * bSize - 1e-12));
    const maxASize = Math.floor(bSize / s + 1e-12);
    const prefixLen = Math.min(bSize, bSize - minShared + 1);
    // Collect posting lists sorted by ascending length so we only touch the `prefixLen` rarest tokens.
    const lists: number[][] = [];
    for (const tok of toks) lists.push(this.postings.get(tok) ?? []);
    lists.sort((a, b) => a.length - b.length);
    const seen = new Set<number>();
    for (let i = 0; i < prefixLen; i++) {
      const list = lists[i]!;
      for (let j = 0; j < list.length; j++) seen.add(list[j]!);
    }
    if (seen.size === 0) return null;
    const candidates = [...seen];
    if (candidates.length > 1) candidates.sort((a, b) => a - b);
    for (const idx of candidates) {
      const entry = this.entries[idx]!;
      if (excludeId !== undefined && entry.id === excludeId) continue;
      const aToks = entry.toks;
      const aSize = aToks.size;
      if (aSize < minShared || aSize > maxASize) continue;
      let shared = 0;
      if (bSize <= aSize) {
        for (const tok of toks) if (aToks.has(tok)) shared++;
      } else {
        for (const tok of aToks) if (toks.has(tok)) shared++;
      }
      if (shared >= minShared && shared / (aSize + bSize - shared) >= s) return entry;
    }
    return null;
  }
}
