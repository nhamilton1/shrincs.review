// Advisory related-record ranking for duplicate_check. This is a retrieval aid only: it never decides a duplicate,
// rejects a question, or retires/withholds a task. It indexes record titles, summaries, identifiers and structured
// metadata (targets, links, pins); lazy contributor bodies (`text.body`) are never read.
import { normaliseText, tokens } from "@shrincs/checker";
import type { Entry } from "./corpus.ts";

export interface RelatedTextCandidate {
  entry: Entry;
  texts: { norm: string; toks: Set<string> }[];
}

export interface RelatedRecordIndex {
  candidates: RelatedCandidate[];
  /** Text token -> candidate indexes sharing it. */
  byToken: Map<string, number[]>;
  /** Structured metadata token -> candidate indexes sharing it. */
  byMetaToken: Map<string, number[]>;
  /** Explicit answer-task ID -> candidate indexes naming it. */
  byTaskId: Map<string, number[]>;
  /** Lease ID named by a candidate record -> candidate indexes. */
  byLease: Map<string, number[]>;
  /** Inverse document frequency of every indexed token. */
  idf: Map<string, number>;
  total: number;
}

export interface RelatedCandidate {
  entry: Entry;
  texts: { norm: string; toks: Set<string> }[];
  /** COD/IMP/SPC/... node IDs from targets and links; used for shared-target context. */
  nodeIds: string[];
  /** Pinned source paths; used for shared-file context. */
  pinPaths: string[];
  /** Task IDs this record explicitly answers (front-matter task/subject only). */
  taskIds: string[];
  /** Lease IDs named by the record, resolved to tasks by the caller when available. */
  leaseIds: string[];
}

export interface RelatedMatch {
  entry: Entry;
  score: number;
  reasons: string[];
}

export interface RelatedRankOptions {
  limit?: number;
  /** Lease IDs belonging to the seed tasks; records naming one answer a related task. */
  leasesForTasks?: (taskIds: readonly string[]) => ReadonlySet<string>;
}

const NODE_ID = /^(?:COD|IMP|SPC|CON|QST|EXP|PRF|TVS|ADP)-/;
const TASK_ID = /^TASK-\d+$/;

function pushPosting(map: Map<string, number[]>, key: string, idx: number): void {
  const list = map.get(key);
  if (list) list.push(idx);
  else map.set(key, [idx]);
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * Build a compact index of prior records for advisory related-record ranking. Reuses the prepared short-text
 * candidates from duplicate_check's index and reads only structured metadata (targets, links, pin paths); it never
 * touches `text.body` or pin-symbol prose.
 */
export function buildRelatedRecordIndex(
  candidates: readonly RelatedTextCandidate[],
  textTokenIndex?: Map<string, number[]>,
): RelatedRecordIndex {
  const out: RelatedCandidate[] = [];
  const byToken = textTokenIndex ?? new Map<string, number[]>();
  const byMetaToken = new Map<string, number[]>();
  const byTaskId = new Map<string, number[]>();
  const byLease = new Map<string, number[]>();
  const df = new Map<string, number>();
  if (textTokenIndex) for (const [tok, list] of textTokenIndex) df.set(tok, list.length);

  for (const prepared of candidates) {
    const { entry } = prepared;
    const metaRaw = [
      ...entry.targets,
      ...entry.links.map((l) => l.target),
      ...entry.pins.flatMap((p) => [p.path ?? ""]),
    ].join(" ");
    const metaToks = tokens(metaRaw);
    const nodeIds = uniqueStrings([
      ...entry.targets,
      ...entry.links.map((l) => l.target),
    ].filter((id) => NODE_ID.test(id)));
    const pinPaths = uniqueStrings(entry.pins.map((p) => p.path));
    const task = typeof entry.facts.task === "string" && TASK_ID.test(entry.facts.task) ? entry.facts.task : null;
    const subject = typeof entry.facts.subject === "string" && TASK_ID.test(entry.facts.subject) ? entry.facts.subject : null;
    const taskIds = uniqueStrings([task, subject]);
    const leaseIds = uniqueStrings([typeof entry.facts.lease === "string" ? entry.facts.lease : null]);

    const idx = out.length;
    out.push({ entry, texts: prepared.texts, nodeIds, pinPaths, taskIds, leaseIds });
    if (!textTokenIndex) {
      const seen = new Set<string>();
      for (const text of prepared.texts) {
        for (const tok of text.toks) {
          if (seen.has(tok)) continue;
          seen.add(tok);
          df.set(tok, (df.get(tok) ?? 0) + 1);
          pushPosting(byToken, tok, idx);
        }
      }
    }
    for (const tok of metaToks) {
      if (!prepared.texts.some((t) => t.toks.has(tok))) df.set(tok, (df.get(tok) ?? 0) + 1);
      pushPosting(byMetaToken, tok, idx);
    }
    for (const taskId of taskIds) pushPosting(byTaskId, taskId, idx);
    for (const leaseId of leaseIds) pushPosting(byLease, leaseId, idx);
  }

  const total = out.length;
  const idf = new Map<string, number>();
  for (const [tok, count] of df) idf.set(tok, Math.log((total + 1) / (count + 1)));
  return { candidates: out, byToken, byMetaToken, byTaskId, byLease, idf, total };
}

interface ScoredCandidate {
  cand: RelatedCandidate;
  base: number;
  lexical: number;
  metaCoverage: number;
  exactMatch: boolean;
}

/**
 * Rank advisory related records for draft text. Uses IDF-weighted text overlap, identifier/metadata overlap,
 * shared target/pin context from the top lexical seeds, and explicit answer relations (task/subject or lease).
 * Returns at most `limit` matches sorted by score; exact normalised duplicates stay in duplicate_check's nearest list.
 */
export function rankRelatedRecords(
  index: RelatedRecordIndex,
  drafts: readonly string[],
  options: RelatedRankOptions = {},
): RelatedMatch[] {
  const draftNorms = new Set<string>();
  const queryTokenSet = new Set<string>();
  for (const draft of drafts) {
    const norm = normaliseText(draft);
    if (!norm) continue;
    draftNorms.add(norm);
    for (const tok of tokens(norm)) queryTokenSet.add(tok);
  }
  if (queryTokenSet.size === 0 || index.total === 0) return [];
  const unseenIdf = Math.log(index.total + 1);
  const weight = (tok: string): number => index.idf.get(tok) ?? unseenIdf;
  const weighted = [...queryTokenSet].map((tok) => ({ tok, weight: weight(tok) }));
  // On a full corpus drop near-universal words (e.g. "the"): their tiny IDF would make every record a candidate.
  // Small corpora (tests, fixtures) keep every token because a word shared by half the fixture still matters there.
  const selective = index.total >= 100 ? weighted.filter((x) => x.weight >= 0.75) : weighted;
  const queryTerms = (selective.length > 0 ? selective : weighted).sort((a, b) => b.weight - a.weight).slice(0, 24);
  const qWeight = queryTerms.reduce((sum, x) => sum + x.weight, 0);
  if (qWeight <= 0) return [];
  const termToks = queryTerms.map((x) => x.tok);
  const termWeights = queryTerms.map((x) => x.weight);

  const candidateIdxs = new Set<number>();
  const metaWeights = new Map<number, number>();
  for (let i = 0; i < termToks.length; i++) {
    const tok = termToks[i]!;
    const w = termWeights[i]!;
    for (const idx of index.byToken.get(tok) ?? []) candidateIdxs.add(idx);
    for (const idx of index.byMetaToken.get(tok) ?? []) {
      candidateIdxs.add(idx);
      metaWeights.set(idx, (metaWeights.get(idx) ?? 0) + w);
    }
  }

  const scored: ScoredCandidate[] = [];
  const scoredIdxs = new Set<number>();
  for (const idx of candidateIdxs) {
    const cand = index.candidates[idx];
    if (!cand) continue;
    let lexical = 0;
    for (const text of cand.texts) {
      let shared = 0;
      for (let i = 0; i < termToks.length; i++) if (text.toks.has(termToks[i]!)) shared += termWeights[i]!;
      const coverage = shared / qWeight;
      if (coverage > lexical) lexical = coverage;
    }
    const metaCoverage = (metaWeights.get(idx) ?? 0) / qWeight;
    const base = Math.max(lexical, 0.72 * metaCoverage);
    if (base <= 0) continue;
    scored.push({ cand, base, lexical, metaCoverage, exactMatch: cand.texts.some((t) => draftNorms.has(t.norm)) });
    scoredIdxs.add(idx);
  }
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.base - a.base || a.cand.entry.id.localeCompare(b.cand.entry.id));

  const seeds = scored.filter((s) => s.base >= 0.15).slice(0, 8);
  const seedList = seeds.length > 0 ? seeds : scored.slice(0, 3);
  const contextNodes = new Set<string>();
  const contextPaths = new Set<string>();
  const seedTaskIds = new Set<string>();
  for (const seed of seedList) {
    for (const id of seed.cand.nodeIds) contextNodes.add(id);
    for (const path of seed.cand.pinPaths) contextPaths.add(path);
    if (seed.cand.entry.kind === "task") seedTaskIds.add(seed.cand.entry.id);
  }
  const leaseIds = options.leasesForTasks && seedTaskIds.size > 0
    ? options.leasesForTasks([...seedTaskIds])
    : new Set<string>();

  // Direct answers to seed tasks are related even when their wording has no token overlap with the draft.
  const extraIdxs = new Set<number>();
  for (const taskId of seedTaskIds) for (const idx of index.byTaskId.get(taskId) ?? []) if (!scoredIdxs.has(idx)) extraIdxs.add(idx);
  for (const leaseId of leaseIds) for (const idx of index.byLease.get(leaseId) ?? []) if (!scoredIdxs.has(idx)) extraIdxs.add(idx);
  for (const idx of extraIdxs) {
    const cand = index.candidates[idx];
    if (!cand) continue;
    scored.push({ cand, base: 0, lexical: 0, metaCoverage: 0, exactMatch: cand.texts.some((t) => draftNorms.has(t.norm)) });
  }

  const matches: RelatedMatch[] = [];
  for (const item of scored) {
    if (item.exactMatch) continue;
    const { cand } = item;
    const sharedTargets = cand.nodeIds.filter((id) => contextNodes.has(id));
    const sharedPaths = cand.pinPaths.filter((path) => contextPaths.has(path));
    const targetRatio = cand.nodeIds.length > 0 ? sharedTargets.length / cand.nodeIds.length : 0;
    const pathRatio = cand.pinPaths.length > 0 ? sharedPaths.length / cand.pinPaths.length : 0;
    const answersTask = cand.taskIds.some((id) => seedTaskIds.has(id)) || cand.leaseIds.some((id) => leaseIds.has(id));
    const referencesTask = cand.entry.links.some((l) => seedTaskIds.has(l.target));
    const score = item.base + 0.18 * targetRatio + 0.12 * pathRatio + (answersTask ? 0.55 : 0) + (referencesTask ? 0.2 : 0);
    if (score <= 0) continue;
    const reasons: string[] = [];
    if (answersTask) reasons.push("answers related task");
    if (referencesTask) reasons.push("references related task");
    if (sharedTargets.length > 0) reasons.push("shared target");
    if (sharedPaths.length > 0) reasons.push("shared pin path");
    if (item.lexical > 0) reasons.push("text overlap");
    if (item.metaCoverage > 0) reasons.push("metadata overlap");
    matches.push({ entry: cand.entry, score, reasons });
  }
  matches.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  return matches.slice(0, limit);
}
