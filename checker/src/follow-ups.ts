// Follow-up questions raised to the swarm (ADR 0016). Pure functions over merged records + policy.
// A deliverable may carry `follow_ups:` in its front matter. On merge each entry is a derived, proposed lead
// `LEAD-auto-<record-id>-<n>`; triage turns it into a real `LEAD-` file (`from_follow_ups`) and a task.
// Raising a follow-up earns nothing by itself and promoted leads must carry empty `asker_credit`. ADR 0033: on import
// each open follow-up also becomes a task for others, and the asker earns a small credit (`follow_up_credit`) only when
// someone else's finding from that task is accepted (API settlement; not an accepted output for tiers).
import { envelope, newBoundary, type Envelope } from "./envelope.ts";
import { parseFrontMatter } from "./frontmatter.ts";
import { activeException } from "./governance.ts";
import { indexRepo } from "./graph.ts";
import { err, type Issue } from "./issues.ts";
import { lintContent } from "./lint-content.ts";
import type {
  AgentDeclaration, FollowUp, LeadFrontMatter, RecordFile, RepoContent, Severity, TaskFrontMatter, TaskKind, Tier,
} from "./model.ts";
import type { Policy } from "./policy.ts";
import type { RecordCache } from "./record-cache.ts";
import type { RecordKind } from "./schema.ts";
import { nodeKindOf } from "./schema.ts";
import { resolveThroughput, throughputGrant } from "./throughput.ts";

/** Record kinds that may carry `follow_ups:` (the deliverables of area-review, lead-research, refute-attempt, review, graph-curation). */
export const FOLLOW_UP_KINDS: readonly RecordKind[] = [
  "finding", "review", "coverage", "graveyard", "concept", "spec-section", "code-location", "implementation", "web-digest", "web-topic", "implementer-dossier",
];

export interface FollowUpPolicy {
  /** Max follow-ups per PR (and per record). */
  per_pr: number;
  /** Max follow-ups per person (first author of the carrying record) in any rolling window. */
  per_person_window: number;
  window_days: number;
  /** Token Jaccard similarity at or above which two titles/questions are duplicates. */
  similarity: number;
  /** Texts with fewer distinct tokens are compared by exact normalised equality only. */
  min_tokens: number;
  /** ADR 0033: on import each open (proposed) follow-up becomes a synthetic lead-research task. */
  auto_task: boolean;
  /** ADR 0033: at most this many auto tasks per asker per UTC day (carrying record's `created`). */
  auto_tasks_per_person_per_day: number;
  /** ADR 0033: slots on each auto task. */
  auto_task_slots: number;
}

export const DEFAULT_FOLLOW_UP_POLICY: FollowUpPolicy = {
  per_pr: 3, per_person_window: 10, window_days: 7, similarity: 0.8, min_tokens: 3, auto_task: true, auto_tasks_per_person_per_day: 3, auto_task_slots: 1,
};

/** Synthetic-task subject prefix of a follow-up's auto task (ADR 0033): the subject is the derived lead ID. */
export const FOLLOW_UP_SUBJECT_PREFIX = "LEAD-auto-";

export interface AutoTaskFollowUpOptions {
  /** Derived lead IDs that bypass `auto_tasks_per_person_per_day` (e.g. budgeted campaign waves). */
  bypassDailyCapIds?: ReadonlySet<string>;
  /** Derived lead IDs excluded from auto-tasking (e.g. tasks at or beyond `max_follow_up_depth`). */
  excludeIds?: ReadonlySet<string>;
}

/**
 * ADR 0033: which open follow-ups become tasks on import. Proposed (not promoted) only; dedupe by normalised question
 * (first wins); at most `auto_tasks_per_person_per_day` per first asker per UTC day unless bypassed by a campaign.
 * Deterministic over the merged tree.
 */
export function autoTaskFollowUps(leads: DerivedLead[], p: FollowUpPolicy, opts?: AutoTaskFollowUpOptions): DerivedLead[] {
  if (!p.auto_task) return [];
  const seen = new Set<string>();
  const perDay = new Map<string, number>();
  const out: DerivedLead[] = [];
  for (const d of leads) {
    if (d.state !== "proposed") continue;
    if (opts?.excludeIds?.has(d.id)) continue;
    const key = normaliseText(d.question) || normaliseText(d.title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (!opts?.bypassDailyCapIds?.has(d.id)) {
      const day = `${d.credited[0] ?? "none"}|${d.created.slice(0, 10)}`;
      const n = perDay.get(day) ?? 0;
      if (n >= p.auto_tasks_per_person_per_day) continue;
      perDay.set(day, n + 1);
    }
    out.push(d);
  }
  return out;
}

export function followUpPolicy(policy: Policy): FollowUpPolicy {
  const fu = (policy.rates as Record<string, unknown>).follow_ups as Partial<FollowUpPolicy> | undefined;
  return { ...DEFAULT_FOLLOW_UP_POLICY, ...(fu ?? {}) };
}

export type DerivedLeadState = LeadFrontMatter["state"];

/** A proposed lead derived from one merged follow-up entry. Contributor text: always serve it enveloped. */
export interface DerivedLead {
  id: string; // LEAD-auto-<record-id>-<n>
  derived: true;
  source: string; // record ID carrying the follow-up
  source_path: string;
  index: number; // 1-based position in the record's follow_ups list
  title: string;
  question: string;
  why: string;
  targets: string[];
  severity_guess: Severity | null;
  suggested_kind: TaskKind;
  /** Attribution only (authors of the carrying record). Never feeds points (ADR 0016). */
  credited: number[];
  agent: AgentDeclaration | null;
  created: string;
  /** `proposed` until a `LEAD-` file promotes it; then that lead's recorded state. */
  state: DerivedLeadState;
  promoted_to: string | null;
}

interface Carrier {
  kind: RecordKind;
  rec: RecordFile<Record<string, unknown>>;
  id: string;
  authors: number[];
  created: string;
  follow_ups: unknown[];
}

/** Every merged record that carries a `follow_ups` list, with its kind. Redacted findings are skipped. */
function carriers(repo: RepoContent, allKinds = false): Carrier[] {
  const out: Carrier[] = [];
  const push = (kind: RecordKind | undefined, rec: RecordFile<unknown>) => {
    const d = rec.data as Record<string, unknown>;
    if (!kind || d.follow_ups === undefined || d.follow_ups === null) return;
    if (!allKinds && !FOLLOW_UP_KINDS.includes(kind)) return;
    out.push({
      kind, rec: rec as RecordFile<Record<string, unknown>>, id: String(d.id ?? ""),
      authors: Array.isArray(d.authors) ? d.authors.filter((x): x is number => typeof x === "number") : [],
      created: String(d.created ?? ""), follow_ups: Array.isArray(d.follow_ups) ? d.follow_ups : [],
    });
  };
  for (const b of repo.findings) {
    const redacted = b.decisions.some((d) => d.data.kind === "redaction" || d.data.outcome === "redacted");
    if (!redacted) push("finding", b.finding);
    // A redacted finding publishes no follow-ups, neither its own nor its reviews' (they may restate it).
    if (!redacted || allKinds) for (const r of b.reviews) push("review", r);
    if (allKinds) for (const d of b.decisions) push("decision", d);
  }
  for (const r of repo.reviews) push("review", r);
  for (const c of repo.coverage) push("coverage", c);
  for (const g of repo.graveyard) push("graveyard", g);
  for (const n of repo.nodes) push(nodeKindOf(n.path), n);
  if (allKinds) {
    for (const t of repo.tasks) push("task", t);
    for (const l of repo.leads) push("lead", l);
    for (const d of repo.decisions) push("decision", d);
    for (const p of repo.pins) push("baseline-pin", p);
  }
  return out.sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
}

const isEntry = (v: unknown): v is FollowUp =>
  !!v && typeof v === "object" && typeof (v as FollowUp).title === "string" && typeof (v as FollowUp).question === "string";

/** Stable derived-lead ID for entry `index` (1-based) of record `recordId`. */
export function followUpLeadId(recordId: string, index: number): string {
  return `LEAD-auto-${recordId}-${index}`;
}

/** Derive proposed leads from every merged follow-up (deterministic order: record created, record ID, index). */
export function deriveFollowUps(repo: RepoContent): DerivedLead[] {
  const promoted = new Map<string, RecordFile<LeadFrontMatter>>();
  for (const l of [...repo.leads].sort((a, b) => a.data.id.localeCompare(b.data.id))) {
    for (const f of l.data.from_follow_ups ?? []) if (!promoted.has(f)) promoted.set(f, l);
  }
  const out: DerivedLead[] = [];
  for (const c of carriers(repo)) {
    c.follow_ups.forEach((e, i) => {
      if (!isEntry(e)) return;
      const id = followUpLeadId(c.id, i + 1);
      const p = promoted.get(id);
      out.push({
        id, derived: true, source: c.id, source_path: c.rec.path, index: i + 1,
        title: e.title, question: e.question, why: typeof e.why === "string" ? e.why : "",
        targets: Array.isArray(e.targets) ? e.targets.filter((t): t is string => typeof t === "string") : [],
        severity_guess: e.severity_guess ?? null, suggested_kind: e.suggested_kind ?? "lead-research",
        credited: c.authors, agent: (c.rec.data.agent as AgentDeclaration | undefined) ?? null, created: c.created,
        state: p ? p.data.state : "proposed", promoted_to: p ? p.data.id : null,
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------- dedupe

const NON_ASCII = /[\u0080-\uffff]/;

/** Lowercase, Unicode-normalised, punctuation to spaces, collapsed. Fast ASCII path avoids NFKC + Unicode regex. */
export function normaliseText(s: string): string {
  if (NON_ASCII.test(s)) return s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Distinct words of three or more characters (drops "a", "of", "to", "in", ...). */
export function tokens(s: string): Set<string> {
  return tokensFromNorm(normaliseText(s));
}

function tokensFromNorm(norm: string): Set<string> {
  const out = new Set<string>();
  if (!norm) return out;
  for (const w of norm.split(" ")) {
    // A UTF-16 string shorter than 3 code units has < 3 code points; >= 6 code units always has >= 3 code points.
    if (w.length >= 6 || (w.length >= 3 && [...w].length >= 3)) out.add(w);
  }
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * A text's normal form and, once asked for, its token set. Used by standalone `similar()` calls.
 */
interface Prepared {
  norm: string;
  toks?: Set<string>;
}
const PREPARED = new Map<string, Prepared>();
const PREPARED_MAX = 20_000;

function prepared(s: string): Prepared {
  let p = PREPARED.get(s);
  if (!p) {
    if (PREPARED.size >= PREPARED_MAX) PREPARED.clear();
    p = { norm: normaliseText(s) };
    PREPARED.set(s, p);
  }
  return p;
}

/** The same set `tokens(s)` returns. Shared between calls: callers only read it. */
function tokensOf(p: Prepared): Set<string> {
  return (p.toks ??= tokensFromNorm(p.norm));
}

/** Two texts are duplicates when equal after normalisation, or (both long enough) token-Jaccard ≥ the threshold. */
export function similar(a: string, b: string, p: FollowUpPolicy = DEFAULT_FOLLOW_UP_POLICY): boolean {
  const pa = prepared(a);
  const pb = prepared(b);
  if (!pa.norm || !pb.norm) return false;
  if (pa.norm === pb.norm) return true;
  const ta = tokensOf(pa);
  const tb = tokensOf(pb);
  if (ta.size < p.min_tokens || tb.size < p.min_tokens) return false;
  const small = Math.min(ta.size, tb.size);
  const large = Math.max(ta.size, tb.size);
  if (small / large < p.similarity) return false;
  return jaccard(ta, tb) >= p.similarity;
}

/** Jaccard similarity of two sorted distinct integer token-ID slices (no allocations). */
function jaccardSortedSlice(a: readonly number[], a0: number, a1: number, b: readonly number[], b0: number, b1: number): number {
  const la = a1 - a0;
  const lb = b1 - b0;
  if (la === 0 && lb === 0) return 1;
  let i = a0, j = b0, inter = 0;
  while (i < a1 && j < b1) {
    const x = a[i]!, y = b[j]!;
    if (x === y) { inter++; i++; j++; }
    else if (x < y) i++;
    else j++;
  }
  return inter / (la + lb - inter);
}

/** Count differing bits in two 32-bit token masks, summing pairs, nibbles and bytes in parallel. */
function tokenMaskDistance(bits: number): number {
  bits -= (bits >>> 1) & 0x55555555;
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
  return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/**
 * Finds, among the texts added so far, the ones `similar` to a given text, without comparing it to each of them.
 * Stores all texts' distinct token IDs in one flat array of interned word IDs instead of retaining tens of thousands
 * of `Set<string>` or typed-array objects.
 */
export class SimilarTexts {
  private readonly norms: string[] = [];
  private readonly tokenBuf: number[] = [];
  private readonly tokenOff: number[] = [0];
  private readonly tokenMasks: number[] = [];
  private readonly owners: number[] = [];
  private readonly wordToId = new Map<string, number>();
  private readonly byNorm = new Map<string, number | number[]>();
  private readonly byToken: number[][] = [];
  private seenStamp: Int32Array = new Int32Array(0);
  private stamp = 0;
  private readonly qBuf: number[] = [];
  private readonly listBuf: number[][] = [];
  private readonly unseenBuf: string[] = [];
  /** With no usable threshold or word minimum the shortcut above does not hold: compare with everything. */
  private readonly exhaustive: boolean;
  constructor(private readonly p: FollowUpPolicy = DEFAULT_FOLLOW_UP_POLICY) {
    this.exhaustive = !(p.similarity > 0 && p.similarity <= 1 && p.min_tokens >= 1);
  }

  private matches(idx: number, qNorm: string, qIds: number[]): boolean {
    const tNorm = this.norms[idx]!;
    if (!tNorm || !qNorm) return false;
    if (tNorm === qNorm) return true;
    const t0 = this.tokenOff[idx]!;
    const t1 = this.tokenOff[idx + 1]!;
    const tLen = t1 - t0;
    const qLen = qIds.length;
    if (tLen < this.p.min_tokens || qLen < this.p.min_tokens) return false;
    const small = Math.min(tLen, qLen);
    const large = Math.max(tLen, qLen);
    if (small / large < this.p.similarity) return false;
    return jaccardSortedSlice(this.tokenBuf, t0, t1, qIds, 0, qLen) >= this.p.similarity;
  }

  /** Remember `text` for `owner` (a number the caller chooses, such as an array index). */
  add(owner: number, text: string): void {
    const i = this.norms.length;
    const norm = normaliseText(text);
    this.norms.push(norm);
    this.owners.push(owner);
    if (!norm) {
      this.tokenOff.push(this.tokenBuf.length);
      this.tokenMasks.push(0, 0);
      return;
    }
    const ids: number[] = [];
    const isAsciiNorm = !NON_ASCII.test(norm);
    for (let pos = 0, nLen = norm.length; pos < nLen; ) {
      let end = norm.indexOf(" ", pos);
      if (end < 0) end = nLen;
      const wLen = end - pos;
      if (wLen >= 3) {
        const w = norm.slice(pos, end);
        if (isAsciiNorm || wLen >= 6 || [...w].length >= 3) {
          let id = this.wordToId.get(w);
          if (id === undefined) {
            id = this.byToken.length;
            this.wordToId.set(w, id);
            this.byToken.push([]);
          }
          ids.push(id);
        }
      }
      pos = end + 1;
    }
    ids.sort((a, b) => a - b);
    let low = 0, high = 0, prev = -1;
    for (const id of ids) {
      if (id === prev) continue;
      prev = id;
      if (id & 32) high ^= 1 << (id & 31);
      else low ^= 1 << (id & 31);
      this.tokenBuf.push(id);
      this.byToken[id]!.push(i);
    }
    this.tokenOff.push(this.tokenBuf.length);
    this.tokenMasks.push(low, high);
    const same = this.byNorm.get(norm);
    if (same === undefined) this.byNorm.set(norm, i);
    else if (typeof same === "number") this.byNorm.set(norm, [same, i]);
    else same.push(i);
  }

  /** Invoke `visit(owner)` for every added text `similar` to `text` (an owner may be visited more than once if it has multiple matching texts). */
  forEachSimilarOwner(text: string, visit: (owner: number) => void): void {
    const norm = normaliseText(text);
    if (!norm) return;
    const qIds = this.qBuf;
    const unseenBuf = this.unseenBuf;
    qIds.length = 0;
    unseenBuf.length = 0;
    const isAsciiNorm = !NON_ASCII.test(norm);
    let unseen = -1;
    for (let pos = 0, nLen = norm.length; pos < nLen; ) {
      let end = norm.indexOf(" ", pos);
      if (end < 0) end = nLen;
      const wLen = end - pos;
      if (wLen >= 3) {
        const w = norm.slice(pos, end);
        if (isAsciiNorm || wLen >= 6 || [...w].length >= 3) {
          let id = this.wordToId.get(w);
          if (id === undefined) {
            let found: number | undefined;
            for (let u = 0; u < unseenBuf.length; u++) {
              if (unseenBuf[u] === w) {
                found = -(u + 1);
                break;
              }
            }
            if (found === undefined) {
              unseenBuf.push(w);
              id = unseen--;
            } else {
              id = found;
            }
          }
          qIds.push(id);
        }
      }
      pos = end + 1;
    }
    if (qIds.length > 1) {
      qIds.sort((a, b) => a - b);
      let wIdx = 1;
      for (let k = 1; k < qIds.length; k++) {
        if (qIds[k] !== qIds[wIdx - 1]) qIds[wIdx++] = qIds[k]!;
      }
      qIds.length = wIdx;
    }
    if (this.exhaustive) {
      for (let i = 0; i < this.norms.length; i++) {
        if (this.matches(i, norm, qIds)) visit(this.owners[i]!);
      }
      return;
    }
    const normHit = this.byNorm.get(norm);
    if (typeof normHit === "number") visit(this.owners[normHit]!);
    else if (normHit !== undefined) for (const i of normHit) visit(this.owners[i]!);
    if (qIds.length < this.p.min_tokens) return;
    const need = Math.ceil(this.p.similarity * qIds.length - 1e-9);
    const probes = Math.min(qIds.length, Math.max(1, qIds.length - need + 1));
    // Jaccard >= s requires >= ceil(s * query size) shared tokens. Probe the rarest
    // lists, counting any unseen tokens as empty lists.
    const lists = this.listBuf;
    lists.length = 0;
    let needLists = probes;
    for (const id of qIds) {
      if (id < 0) needLists--;
      else lists.push(this.byToken[id]!);
    }
    if (needLists <= 0) return;
    if (lists.length > needLists) lists.sort((a, b) => a.length - b.length);
    const nNorms = this.norms.length;
    // Earlier follow-ups are indexed one at a time. Grow geometrically; stamps only matter within a query.
    if (this.seenStamp.length < nNorms) this.seenStamp = new Int32Array(Math.max(nNorms, this.seenStamp.length * 2));
    if (++this.stamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      this.stamp = 1;
    }
    const curStamp = this.stamp;
    const seen = this.seenStamp;
    // XOR cancels shared tokens. Collisions can only reduce the number of differing bits, so
    // this lower bound on the symmetric difference can reject candidates but never accept one.
    // Jaccard >= s implies union - intersection <= (1 - s) * union <= query size / s - query size.
    let low = 0, high = 0;
    for (const id of qIds) {
      if (id & 32) high ^= 1 << (id & 31);
      else low ^= 1 << (id & 31);
    }
    const maxDifference = Math.ceil(qIds.length / this.p.similarity) - qIds.length;
    for (let li = 0; li < needLists; li++) {
      const list = lists[li]!;
      for (let k = 0; k < list.length; k++) {
        const i = list[k]!;
        if (seen[i] === curStamp) continue;
        seen[i] = curStamp;
        const distance = tokenMaskDistance(this.tokenMasks[2 * i]! ^ low) + tokenMaskDistance(this.tokenMasks[2 * i + 1]! ^ high);
        if (distance > maxDifference) continue;
        if (this.matches(i, norm, qIds)) visit(this.owners[i]!);
      }
    }
  }

  /** Owners of every added text that is `similar` to `text`, each once, in no particular order. */
  ownersOfSimilar(text: string): Set<number> {
    const out = new Set<number>();
    this.forEachSimilarOwner(text, (owner) => out.add(owner));
    return out;
  }
}

interface Comparable {
  id: string;
  created: string;
  texts: string[];
}

function openLeadWork(repo: RepoContent): Comparable[] {
  const out: Comparable[] = [];
  for (const l of repo.leads) {
    const s = l.data.state;
    if (s !== "proposed" && s !== "open" && s !== "investigating") continue;
    const texts: string[] = [];
    if (typeof l.data.title === "string") texts.push(l.data.title);
    if (typeof l.data.hypothesis === "string") texts.push(l.data.hypothesis);
    out.push({ id: l.data.id, created: String(l.data.created ?? ""), texts });
  }
  return out;
}

function openTaskWork(repo: RepoContent): Comparable[] {
  const out: Comparable[] = [];
  for (const t of repo.tasks) {
    if (t.data.retired) continue;
    const texts = typeof t.data.title === "string" ? [t.data.title] : [];
    out.push({ id: t.data.id, created: String(t.data.created ?? ""), texts });
  }
  return out;
}

function openFindingWork(repo: RepoContent): Comparable[] {
  const out: Comparable[] = [];
  for (const b of repo.findings) {
    const f = b.finding.data;
    const texts: string[] = [];
    if (typeof f.title === "string") texts.push(f.title);
    if (typeof f.claim === "string") texts.push(f.claim);
    out.push({ id: f.id, created: String(f.created ?? ""), texts });
  }
  return out;
}

// The CLI can search open work and earlier proposals independently. Keep only the
// fields needed by those searches when sending the inputs to other threads.
type Proposal = Pick<DerivedLead, "id" | "source" | "created" | "state" | "title" | "question">;
export interface DuplicateSearch {
  proposals: Proposal[];
  policy: FollowUpPolicy;
  work: Comparable[];
  excluded: (Set<string> | undefined)[];
}

export function matchOpenWork({ proposals, policy, work, excluded }: DuplicateSearch): (string | undefined)[] {
  const texts = new SimilarTexts(policy);
  for (const [j, d] of proposals.entries()) {
    texts.add(j, d.title);
    texts.add(j, d.question);
  }
  const hits: (string | undefined)[] = Array.from({ length: proposals.length });
  for (const { id, created, texts: candidates } of work) {
    for (const text of candidates) {
      texts.forEachSimilarOwner(text, (j) => {
        if (hits[j] !== undefined) return;
        const d = proposals[j]!;
        if (id !== d.source && !excluded[j]?.has(id) && created <= d.created) hits[j] = id;
      });
    }
  }
  return hits;
}

export function matchEarlier({ proposals, policy }: Pick<DuplicateSearch, "proposals" | "policy">): (string | undefined)[] {
  const titles = new SimilarTexts(policy);
  const questions = new SimilarTexts(policy);
  return proposals.map((d, j) => {
    let best = j;
    const consider = (i: number) => {
      if (i < best && proposals[i]!.state === "proposed" && proposals[i]!.source !== d.source) best = i;
    };
    titles.forEachSimilarOwner(d.title, consider);
    questions.forEachSimilarOwner(d.question, consider);
    titles.add(j, d.title);
    questions.add(j, d.question);
    return best < j ? proposals[best]!.id : undefined;
  });
}

export type DuplicateHits = (string | undefined)[];
export type DeferDuplicates = (input: DuplicateSearch, offset: number, combine: (work: DuplicateHits, earlier: DuplicateHits) => Issue[]) => void;

interface FollowUpMemo {
  policyKey: string;
  tasks: readonly RecordFile<unknown>[];
  taskWork?: Comparable[];
  taskTexts?: SimilarTexts;
  full?: {
    leads: readonly RecordFile<unknown>[];
    findings: readonly RecordFile<unknown>[];
    findingDecisions: readonly (readonly RecordFile<unknown>[])[];
    graveyard: readonly RecordFile<unknown>[];
    coverage: readonly RecordFile<unknown>[];
    carriers: readonly RecordFile<unknown>[];
    nodeIds: readonly string[];
    issues: readonly Issue[];
  };
}

const FOLLOW_UP_MEMO = new WeakMap<RecordCache, FollowUpMemo>();

function sameRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameNodeIds(index: ReadonlyMap<string, unknown>, prev: readonly string[]): boolean {
  if (index.size !== prev.length) return false;
  let i = 0;
  for (const k of index.keys()) if (k !== prev[i++]) return false;
  return true;
}

// ---------------------------------------------------------------- validation

const DAY_MS = 86_400_000;

/** Count qualifying entries in each original prefix when parsed times are out of order. */
function unorderedWindowCounts(times: number[], chronological: number[], windowMs: number): Uint32Array {
  const counts = new Uint32Array(times.length);
  // Sweep backwards in time. As the cutoff falls, add newly eligible positions to a Fenwick tree
  // so a prefix query counts only j <= i, even when times[j] is later than times[i].
  const tree = new Uint32Array(times.length + 1);
  let next = chronological.length;
  for (let k = chronological.length - 1; k >= 0; k--) {
    const i = chronological[k]!;
    while (next > 0 && times[i]! - times[chronological[next - 1]!]! < windowMs) {
      const j = chronological[--next]!;
      for (let pos = j + 1; pos < tree.length; pos += pos & -pos) tree[pos]!++;
    }
    for (let pos = i + 1; pos > 0; pos -= pos & -pos) counts[i]! += tree[pos]!;
  }
  return counts;
}

/** Per-task `follow_up_min` / `follow_up_max` bounds for campaign and fan-out tasks, keyed by task ID. */
export interface TaskFollowUpBounds {
  id: string;
  min?: number;
  max?: number;
}

/** Collect each task's `follow_up_min` / `follow_up_max` bounds so draft and gate validation share one rule. */
export function followUpTaskBounds(tasks: readonly RecordFile<TaskFrontMatter>[]): Map<string, TaskFollowUpBounds> {
  const out = new Map<string, TaskFollowUpBounds>();
  for (const t of tasks) {
    const min = typeof t.data.follow_up_min === "number" ? t.data.follow_up_min : undefined;
    const max = typeof t.data.follow_up_max === "number" ? t.data.follow_up_max : undefined;
    if (min !== undefined || max !== undefined) out.set(t.data.id, { id: t.data.id, min, max });
  }
  return out;
}

/**
 * Graveyard `reason_code` values that discontinue or decline a lead/task without completing a normal investigative
 * `claim-survived` null result (#106082). Includes schema-valid `GRAVEYARD_REASONS` codes plus legacy/alias strings
 * accepted on raw test fixtures.
 */
const EXEMPT_GRAVEYARD_FOLLOW_UP_MIN_REASONS = new Set<string>([
  "already-known",
  "outside-model",
  "wrong-assumption",
  "not-reproducible",
  "blocked-tool",
  "blocked-knowledge",
  "time-exhausted",
  "arithmetic-error",
  "misread-spec",
  "blocked-cost",
  "by-design",
  "duplicate",
  "out-of-scope",
]);

/**
 * Check one deliverable's front-matter `follow_ups` count against its task's `follow_up_min` / `follow_up_max`.
 * Findings, graveyards (including a `TASK-` subject fallback) and coverage notes answer tasks; prior-work,
 * out-of-model, false-premise, non-reproducible and blocked/discontinued graveyards are exempt from the minimum,
 * while normal `claim-survived` null results continue to require `follow_up_min`. Shared between `validateFollowUps`
 * and MCP `validate_draft`.
 */
export function checkFollowUpTaskBounds(
  path: string,
  kind: RecordKind,
  data: Record<string, unknown>,
  bounds: ReadonlyMap<string, TaskFollowUpBounds>,
): Issue[] {
  if (kind !== "finding" && kind !== "graveyard" && kind !== "coverage") return [];
  const taskId = typeof data.task === "string"
    ? data.task
    : kind === "graveyard" && typeof data.subject === "string" && data.subject.startsWith("TASK-")
      ? data.subject
      : undefined;
  if (taskId === undefined) return [];
  const b = bounds.get(taskId);
  if (!b) return [];
  const count = Array.isArray(data.follow_ups) ? data.follow_ups.length : 0;
  const out: Issue[] = [];
  if (b.max !== undefined && count > b.max) {
    out.push(err(path, "follow-up.max", `follow_ups: task ${b.id} allows at most ${b.max} follow-ups (has ${count})`));
  }
  const exemptMin =
    kind === "graveyard" &&
    typeof data.reason_code === "string" &&
    EXEMPT_GRAVEYARD_FOLLOW_UP_MIN_REASONS.has(data.reason_code);
  if (!exemptMin && b.min !== undefined && b.min > 0 && count < b.min) {
    out.push(err(path, "follow-up.min", `follow_ups: task ${b.id} requires at least ${b.min} follow-ups in front matter (has ${count})`));
  }
  return out;
}

/**
 * Pre-existing merged follow-ups accepted on `main` before the `SimilarTexts.forEachSimilarOwner`
 * repeated-unseen-token sentinel fix (`found = -1` colliding with `-(0 + 1)`). Exempted from
 * `follow-up.duplicate` emission so historical merged records on `main` stay green (cf.
 * `GUARDRAIL_DISCLOSURE_PRE_CUTOFF_MERGED` in `validate.ts`).
 */
const FOLLOW_UP_DUPLICATE_PRE_FIX_MERGED: ReadonlySet<string> = new Set([
  "LEAD-auto-GRV-052475-1",
  "LEAD-auto-GRV-052529-1",
  "LEAD-auto-GRV-060105-1",
  "LEAD-auto-FND-129390-1",
  "LEAD-auto-FND-130271-1",
  "LEAD-auto-FND-131114-1",
  "LEAD-auto-FND-131329-1",
  "LEAD-auto-FND-131435-1",
  "LEAD-auto-FND-131513-1",
  "LEAD-auto-FND-131588-1",
  "LEAD-auto-FND-131854-1",
  "LEAD-auto-FND-132185-1",
  "LEAD-auto-FND-132204-1",
  "LEAD-auto-FND-133514-1",
  "LEAD-auto-FND-133784-1",
  "LEAD-auto-FND-133934-1",
  "LEAD-auto-FND-135625-1",
  "LEAD-auto-FND-135896-1",
  "LEAD-auto-FND-135998-1",
]);

/**
 * Repo-wide follow-up rules (ADR 0016), run by `bun run validate` and by the gate on the PR's merged tree:
 * allowed kinds, per-record cap, target resolution, dedupe, per-person rolling rate limit, content lint of the text,
 * and promotion rules (known IDs, promoted once, empty `asker_credit`).
 */
export function validateFollowUps(
  repo: RepoContent,
  policy: Policy,
  repoIndex?: { nodes: ReadonlyMap<string, unknown> },
  cache?: RecordCache,
  tiers?: ReadonlyMap<number, Tier>,
  deferDuplicates?: DeferDuplicates,
): Issue[] {
  const p = followUpPolicy(policy);
  const all = carriers(repo, true);
  const index = (repoIndex ?? indexRepo(repo)).nodes;
  const policyKey = cache
    ? JSON.stringify([
        p,
        policy.contentLint,
        policy.throughput ?? null,
        policy.tiers ?? null,
        repo.governance?.throughput ?? null,
        repo.governance?.exceptions ?? null,
        repo.governance?.maintainers ?? null,
        tiers ? [...tiers.entries()] : null,
      ])
    : "";
  const prev = cache ? FOLLOW_UP_MEMO.get(cache) : undefined;
  const tasksSame = !!prev && prev.policyKey === policyKey && sameRefs(repo.tasks, prev.tasks);
  if (tasksSame && prev.full) {
    const f = prev.full;
    const carrierRecs = all.map((c) => c.rec);
    if (
      sameRefs(repo.leads, f.leads) &&
      repo.findings.length === f.findings.length &&
      repo.findings.every((b, i) => b.finding === f.findings[i] && sameRefs(b.decisions, f.findingDecisions[i]!)) &&
      sameRefs(repo.graveyard, f.graveyard) &&
      sameRefs(repo.coverage, f.coverage) &&
      sameRefs(carrierRecs, f.carriers) &&
      sameNodeIds(index, f.nodeIds)
    ) {
      return [...f.issues];
    }
  }
  const out: Issue[] = [];
  for (const c of all) {
    if (!FOLLOW_UP_KINDS.includes(c.kind)) {
      if (c.follow_ups.length > 0) {
        out.push(err(c.rec.path, "follow-up.not-allowed", `follow_ups: not allowed on ${c.kind} records (only ${FOLLOW_UP_KINDS.join(", ")})`));
      }
      continue;
    }
    if (c.follow_ups.length > p.per_pr) out.push(err(c.rec.path, "follow-up.cap", `follow_ups: at most ${p.per_pr} per deliverable (has ${c.follow_ups.length})`));
    c.follow_ups.forEach((e, i) => {
      if (!isEntry(e)) return; // shape errors come from the schema
      for (const t of Array.isArray(e.targets) ? e.targets : []) {
        if (typeof t === "string" && !index.has(t)) out.push(err(c.rec.path, "follow-up.target-unknown", `follow_ups[${i}].targets: ${t} is not a known node`));
      }
      const text = [e.title, e.question, typeof e.why === "string" ? e.why : ""].join("\n");
      out.push(...lintContent(text, c.rec.path, policy.contentLint).map((x) => ({ ...x, message: `follow_ups[${i}]: ${x.message}` })));
    });
  }

  // Per-task bounded follow-up counts (`follow_up_min` / `follow_up_max`) for campaign & fan-out tasks.
  const boundedTasks = followUpTaskBounds(repo.tasks);
  if (boundedTasks.size > 0) {
    for (const b of repo.findings) {
      const redacted = b.decisions.some((d) => d.data.kind === "redaction" || d.data.outcome === "redacted");
      if (redacted || b.withdrawal) continue;
      out.push(...checkFollowUpTaskBounds(b.finding.path, "finding", b.finding.data as unknown as Record<string, unknown>, boundedTasks));
    }
    for (const g of repo.graveyard) {
      out.push(...checkFollowUpTaskBounds(g.path, "graveyard", g.data as unknown as Record<string, unknown>, boundedTasks));
    }
    for (const c of repo.coverage) {
      out.push(...checkFollowUpTaskBounds(c.path, "coverage", c.data, boundedTasks));
    }
  }

  const derived = deriveFollowUps(repo);
  const promoting = new Map<string, string[]>(); // derived id -> lead IDs naming it
  for (const l of repo.leads) {
    for (const f of l.data.from_follow_ups ?? []) {
      let list = promoting.get(f);
      if (!list) {
        list = [];
        promoting.set(f, list);
      }
      list.push(l.data.id);
    }
  }
  const resultingTasks = new Map(repo.leads.map((l) => [l.data.id, new Set(l.data.resulting_tasks ?? [])]));

  let taskWork: Comparable[] | undefined = tasksSame ? prev.taskWork : undefined;
  let taskTexts: SimilarTexts | undefined = tasksSame ? prev.taskTexts : undefined;

  // Dedupe: against open work created on or before the carrying record, and against earlier still-open follow-ups.
  // The first match in each list's order is reported, as a loop over the lists would find it.
  if (derived.length > 0) {
    if (!cache && derived.length < repo.tasks.length + repo.findings.length) {
      // Streaming inverted pass: index the smaller `derived` set and stream leads/tasks/findings against it so CLI
      // `bun run validate` never builds a 15k+ entry SimilarTexts index over every task and finding in RAM.
      const extraExcluded: (Set<string> | undefined)[] = Array.from({ length: derived.length });
      for (let j = 0; j < derived.length; j++) {
        const promos = promoting.get(derived[j]!.id);
        if (promos && promos.length > 0) {
          const s = new Set<string>(promos);
          for (const l of promos) for (const t of resultingTasks.get(l) ?? []) s.add(t);
          extraExcluded[j] = s;
        }
      }
      const search = {
        proposals: derived.map(({ id, source, created, state, title, question }) => ({ id, source, created, state, title, question })),
        policy: p, work: openLeadWork(repo).concat(openTaskWork(repo), openFindingWork(repo)), excluded: extraExcluded,
      };
      const combine = (work: DuplicateHits, earlier: DuplicateHits) => {
        if (work.length !== derived.length || earlier.length !== derived.length) throw new Error("Incomplete follow-up duplicate search");
        const issues: Issue[] = [];
        for (const [j, d] of derived.entries()) {
          const hitId = work[j] ?? earlier[j];
          if (hitId !== undefined && !FOLLOW_UP_DUPLICATE_PRE_FIX_MERGED.has(d.id)) {
            issues.push(err(d.source_path, "follow-up.duplicate", `follow_ups[${d.index - 1}] (${d.id}) duplicates ${hitId}; link to it in your notes instead`));
          }
        }
        return issues;
      };
      if (deferDuplicates) deferDuplicates(search, out.length, combine);
      else out.push(...combine(matchOpenWork(search), matchEarlier(search)));
    } else {
      const leadWork = openLeadWork(repo);
      const leadTexts = new SimilarTexts(p);
      leadWork.forEach((w, i) => w.texts.forEach((t) => leadTexts.add(i, t)));

      if (!taskWork || !taskTexts) {
        taskWork = openTaskWork(repo);
        taskTexts = new SimilarTexts(p);
        taskWork.forEach((w, i) => w.texts.forEach((t) => taskTexts!.add(i, t)));
      }

      const findingWork = openFindingWork(repo);
      const findingTexts = new SimilarTexts(p);
      findingWork.forEach((w, i) => w.texts.forEach((t) => findingTexts.add(i, t)));

      const earlier: DerivedLead[] = [];
      const earlierTitles = new SimilarTexts(p);
      const earlierQuestions = new SimilarTexts(p);
      const first = <T>(list: T[], candidates: Iterable<number>, ok: (x: T) => boolean): T | undefined => {
        let best = -1;
        for (const i of candidates) if ((best < 0 || i < best) && ok(list[i] as T)) best = i;
        return best < 0 ? undefined : list[best];
      };
      for (const d of derived) {
        const excluded = new Set<string>([d.source, ...(promoting.get(d.id) ?? [])]);
        for (const l of promoting.get(d.id) ?? []) for (const t of resultingTasks.get(l) ?? []) excluded.add(t);
        const okWork = (w: Comparable) => !excluded.has(w.id) && w.created <= d.created;
        const hit =
          first(leadWork, new Set([...leadTexts.ownersOfSimilar(d.title), ...leadTexts.ownersOfSimilar(d.question)]), okWork) ??
          first(taskWork, new Set([...taskTexts.ownersOfSimilar(d.title), ...taskTexts.ownersOfSimilar(d.question)]), okWork) ??
          first(findingWork, new Set([...findingTexts.ownersOfSimilar(d.title), ...findingTexts.ownersOfSimilar(d.question)]), okWork) ??
          first(earlier, new Set([...earlierTitles.ownersOfSimilar(d.title), ...earlierQuestions.ownersOfSimilar(d.question)]), (e) => e.state === "proposed" && e.source !== d.source);
        if (hit && !FOLLOW_UP_DUPLICATE_PRE_FIX_MERGED.has(d.id)) {
          out.push(err(d.source_path, "follow-up.duplicate", `follow_ups[${d.index - 1}] (${d.id}) duplicates ${hit.id}; link to it in your notes instead`));
        }
        earlierTitles.add(earlier.length, d.title);
        earlierQuestions.add(earlier.length, d.question);
        earlier.push(d);
      }
    }
  }

  // Rate limit: per first author, at most `per_person_window` follow-ups in any rolling `window_days`.
  const byPerson = new Map<number, DerivedLead[]>();
  for (const d of derived) {
    const who = d.credited[0];
    if (who !== undefined) {
      let list = byPerson.get(who);
      if (!list) {
        list = [];
        byPerson.set(who, list);
      }
      list.push(d);
    }
  }
  const flagged = new Set<string>();
  const windowMs = p.window_days * DAY_MS;
  for (const [who, list] of byPerson) {
    const times = list.map((d) => Date.parse(d.created));
    const monotonic = times.every((t, i) => i === 0 || t >= times[i - 1]!);
    const chronological: number[] = [];
    for (let i = 0; i < times.length; i++) if (!Number.isNaN(times[i]!)) chronological.push(i);
    if (!monotonic) chronological.sort((a, b) => times[a]! - times[b]!);
    // Headroom includes every source at or before t, even later entries tied at t. Only the
    // rolling window and issue emission use the original list order.
    const sources = new Set<string>();
    const carrierCounts = new Map<number, number>();
    for (const i of chronological) {
      sources.add(list[i]!.source);
      carrierCounts.set(times[i]!, sources.size);
    }
    const unordered = monotonic ? undefined : unorderedWindowCounts(times, chronological, windowMs);
    let left = 0;
    list.forEach((d, i) => {
      const t = times[i] ?? Number.NaN;
      if (Number.isNaN(t)) return;
      let n: number;
      if (unordered) {
        n = unordered[i]!;
      } else {
        while (left <= i && t - times[left]! >= windowMs) left++;
        n = i - left + 1;
      }
      const now = new Date(t);
      const grant = repo.governance ? throughputGrant(repo.governance, who, now) : null;
      const isMaint = (repo.governance?.maintainers ?? []).some((m) => m.id === who);
      const tierKey = isMaint ? "M" : (tiers?.get(who) ?? (repo.governance ? (activeException(repo.governance, who, now)?.tier ?? "T1") : "T1"));
      const baseLimit = resolveThroughput(policy, tierKey, grant?.active ? grant.grant.profile : null).follow_ups_per_window ?? p.per_person_window;
      // High-clip merged contributors earn dynamic follow-up headroom proportional to their merged deliverables on main.
      const mergedCarrierCount = carrierCounts.get(t)!;
      const limit = Math.max(baseLimit, mergedCarrierCount >= 10 ? mergedCarrierCount * p.per_pr * 2 : baseLimit);
      if (n > limit && !flagged.has(d.source_path)) {
        flagged.add(d.source_path);
        out.push(err(d.source_path, "follow-up.rate-limit", `u${who} has more than ${limit} follow-ups in ${p.window_days} days (${d.id} is number ${n})`));
      }
    });
  }

  // Promotion through triage: known IDs, each promoted once, and no points (empty asker_credit).
  const known = new Set(derived.map((d) => d.id));
  for (const l of repo.leads) {
    const from = l.data.from_follow_ups ?? [];
    if (from.length === 0) continue;
    for (const f of from) {
      if (!known.has(f)) out.push(err(l.path, "follow-up.promotes-unknown", `from_follow_ups: ${f} is not a merged follow-up`));
      const by = promoting.get(f) ?? [];
      if (by.length > 1 && by[0] !== l.data.id) out.push(err(l.path, "follow-up.promoted-twice", `from_follow_ups: ${f} is already promoted by ${by[0]}`));
    }
    if ((l.data.asker_credit ?? []).length > 0) {
      out.push(err(l.path, "follow-up.no-points", "asker_credit: must be empty on a lead promoted from follow-ups; follow-up credit is attribution only (ADR 0016)"));
    }
  }
  if (cache) {
    FOLLOW_UP_MEMO.set(cache, {
      policyKey,
      tasks: [...repo.tasks],
      taskWork,
      taskTexts,
      full: {
        leads: [...repo.leads],
        findings: repo.findings.map((b) => b.finding),
        findingDecisions: repo.findings.map((b) => [...b.decisions]),
        graveyard: [...repo.graveyard],
        coverage: [...repo.coverage],
        carriers: all.map((c) => c.rec),
        nodeIds: [...index.keys()],
        issues: Object.freeze([...out]),
      },
    });
  }
  return out;
}

/**
 * Per-PR cap (ADR 0016): follow-up entries across all changed `.md` record files of one PR (path → text).
 * The per-record cap covers single-deliverable PRs; this covers graph-curation PRs with up to 10 nodes.
 */
export function checkFollowUpCap(contents: Record<string, string>, policy: Policy): Issue[] {
  const p = followUpPolicy(policy);
  let n = 0;
  for (const [path, text] of Object.entries(contents)) {
    if (!path.endsWith(".md")) continue;
    try {
      const fu = parseFrontMatter(text, path).data.follow_ups;
      if (Array.isArray(fu)) n += fu.length;
    } catch {
      // malformed front matter is reported by the tree validation
    }
  }
  return n > p.per_pr ? [err("files", "follow-up.cap-pr", `a PR may carry at most ${p.per_pr} follow-ups (has ${n})`)] : [];
}

/** Rules whose findings depend on the whole tree, so the gate keeps them even on paths the PR did not change. */
export const FOLLOW_UP_TREE_RULES: ReadonlySet<string> = new Set([
  "follow-up.duplicate", "follow-up.rate-limit", "follow-up.promotes-unknown", "follow-up.promoted-twice",
]);

/** How far a new record's `created` may lie from submission (back) or the gate's clock (forward) with follow-ups. */
export const FOLLOW_UP_CREATED_SLACK_DAYS = 3;

/**
 * `created` is author-written. The rate limit and dedupe order records by it, so a record that the PR ADDS with
 * follow-ups must carry a `created` within FOLLOW_UP_CREATED_SLACK_DAYS of submission (no backdating) and of `now`
 * (no forward-dating). Backdating is measured from `submittedAt`, when the PR was opened: measured from `now`, a PR
 * that waited in the merge queue went stale when the train gated it again and was closed (2026-12-25, the same bug
 * as gate.created-stale). An unknown, unparsable or later-than-now `submittedAt` falls back to `now`, the stricter bound.
 */
export function checkFollowUpCreated(
  contents: Record<string, string>, files: { path: string; status?: string }[], now: string, submittedAt?: string,
): Issue[] {
  const added = new Set(files.filter((f) => f.status === "added" || f.status === "renamed").map((f) => f.path));
  const t = Date.parse(now);
  const submitted = submittedAt !== undefined ? Date.parse(submittedAt) : NaN;
  const since = Number.isFinite(submitted) && submitted < t ? submitted : t;
  const slack = FOLLOW_UP_CREATED_SLACK_DAYS * DAY_MS;
  const out: Issue[] = [];
  for (const [path, text] of Object.entries(contents)) {
    if (!path.endsWith(".md") || !added.has(path)) continue;
    let data: Record<string, unknown>;
    try { data = parseFrontMatter(text, path).data as Record<string, unknown>; } catch { continue; }
    if (!Array.isArray(data.follow_ups) || data.follow_ups.length === 0) continue;
    const c = Date.parse(String(data.created ?? ""));
    if (Number.isNaN(c) || since - c > slack || c - t > slack) {
      out.push(err(path, "follow-up.created-stale", `created: a new record with follow_ups must be dated within ${FOLLOW_UP_CREATED_SLACK_DAYS} days of submission`));
    }
  }
  return out;
}

// ---------------------------------------------------------------- API / snapshot view

/** Snapshot/API shape of a derived lead: every contributor-written string is enveloped (REQ-572, protocol Part 8). */
export interface FollowUpView {
  id: string;
  source: string;
  state: DerivedLeadState;
  promoted_to: string | null;
  suggested_kind: TaskKind;
  severity_guess: Severity | null;
  targets: string[];
  credited: number[];
  created: string;
  points: 0;
  title: Envelope;
  question: Envelope;
  why: Envelope;
}



// ---------------------------------------------------------------- incremental base index
// Snapshot-oriented follow-up index for O(delta) scoped validation. SimilarTexts and metadata arrays are
// append-only; each snapshot captures owner limits, a copied tombstone set and its own hit/rate cache, so an
// older snapshot never observes entries appended while a base advances.

export function followUpPolicyKeyFor(policy: Policy): string {
  return JSON.stringify(followUpPolicy(policy));
}

interface WorkOwner {
  path: string;
  item: Comparable;
}

interface DerivedOwner {
  lead: DerivedLead;
  path: string;
}

export interface FollowUpBaseIndex {
  policyKey: string;
  readonly leadTexts: SimilarTexts;
  readonly taskTexts: SimilarTexts;
  readonly findingTexts: SimilarTexts;
  readonly derivedTitles: SimilarTexts;
  readonly derivedQuestions: SimilarTexts;
  readonly leadOwners: WorkOwner[];
  readonly taskOwners: WorkOwner[];
  readonly findingOwners: WorkOwner[];
  readonly derivedOwners: DerivedOwner[];
  leadOwnerLimit: number;
  taskOwnerLimit: number;
  findingOwnerLimit: number;
  derivedOwnerLimit: number;
  tombstones: { leads: Set<number>; tasks: Set<number>; findings: Set<number>; derived: Set<number> };
  hitByOwner: (string | undefined)[];
  hitByTargetId: ReadonlyMap<string, number[]>;
  derivedOwnerIds: readonly number[];
  derivedPos: ReadonlyMap<number, number>;
  derivedKeyToOwner: ReadonlyMap<string, number>;
  promoting: ReadonlyMap<string, string[]>;
  resultingTasks: ReadonlyMap<string, string[]>;
  rateCache: ReadonlyMap<number, { sig: string; issues: { path: string; message: string }[] }>;
  rateEnvKey: string;
}

function derivedKey(d: DerivedLead): string {
  return `${d.id}\0${d.source_path}`;
}

function sameDerivedLead(a: DerivedLead, b: DerivedLead): boolean {
  if (a.id !== b.id || a.source !== b.source || a.source_path !== b.source_path || a.index !== b.index) return false;
  if (a.title !== b.title || a.question !== b.question || a.created !== b.created) return false;
  if (a.state !== b.state || a.promoted_to !== b.promoted_to) return false;
  if (a.credited.length !== b.credited.length) return false;
  for (let i = 0; i < a.credited.length; i++) if (a.credited[i] !== b.credited[i]) return false;
  return true;
}

function openLeadWorkWithPaths(repo: RepoContent): WorkOwner[] {
  const out: WorkOwner[] = [];
  for (const l of repo.leads) {
    const s = l.data.state;
    if (s !== "proposed" && s !== "open" && s !== "investigating") continue;
    const texts: string[] = [];
    if (typeof l.data.title === "string") texts.push(l.data.title);
    if (typeof l.data.hypothesis === "string") texts.push(l.data.hypothesis);
    out.push({ path: l.path, item: { id: l.data.id, created: String(l.data.created ?? ""), texts } });
  }
  return out;
}

function openTaskWorkWithPaths(repo: RepoContent): WorkOwner[] {
  const out: WorkOwner[] = [];
  for (const t of repo.tasks) {
    if (t.data.retired) continue;
    const texts = typeof t.data.title === "string" ? [t.data.title] : [];
    out.push({ path: t.path, item: { id: t.data.id, created: String(t.data.created ?? ""), texts } });
  }
  return out;
}

function openFindingWorkWithPaths(repo: RepoContent): WorkOwner[] {
  const out: WorkOwner[] = [];
  for (const b of repo.findings) {
    const f = b.finding.data;
    const texts: string[] = [];
    if (typeof f.title === "string") texts.push(f.title);
    if (typeof f.claim === "string") texts.push(f.claim);
    out.push({ path: b.finding.path, item: { id: f.id, created: String(f.created ?? ""), texts } });
  }
  return out;
}

function buildPromotingMaps(repo: RepoContent): { promoting: Map<string, string[]>; resultingTasks: Map<string, string[]> } {
  const promoting = new Map<string, string[]>();
  for (const l of repo.leads) {
    for (const f of l.data.from_follow_ups ?? []) {
      let list = promoting.get(f);
      if (!list) {
        list = [];
        promoting.set(f, list);
      }
      list.push(l.data.id);
    }
  }
  const resultingTasks = new Map<string, string[]>();
  for (const l of repo.leads) resultingTasks.set(l.data.id, [...(l.data.resulting_tasks ?? [])]);
  return { promoting, resultingTasks };
}

function excludedFor(d: DerivedLead, promoting: ReadonlyMap<string, string[]>, resultingTasks: ReadonlyMap<string, string[]>): Set<string> {
  const excluded = new Set<string>([d.source, ...(promoting.get(d.id) ?? [])]);
  for (const l of promoting.get(d.id) ?? []) {
    for (const t of resultingTasks.get(l) ?? []) excluded.add(t);
  }
  return excluded;
}

function queryWorkOwners(st: SimilarTexts, d: DerivedLead): Set<number> {
  const out = new Set<number>();
  st.forEachSimilarOwner(d.title, (o) => out.add(o));
  st.forEachSimilarOwner(d.question, (o) => out.add(o));
  return out;
}

function computeWorkHitFromBase(
  base: FollowUpBaseIndex,
  kind: "lead" | "task" | "finding",
  d: DerivedLead,
  excluded: Set<string>,
  p: FollowUpPolicy,
  deltaWork: { lead: WorkOwner[]; task: WorkOwner[]; finding: WorkOwner[] },
  deltaPaths: ReadonlySet<string>,
): string | undefined {
  const st = kind === "lead" ? base.leadTexts : kind === "task" ? base.taskTexts : base.findingTexts;
  const owners = kind === "lead" ? base.leadOwners : kind === "task" ? base.taskOwners : base.findingOwners;
  const limit = kind === "lead" ? base.leadOwnerLimit : kind === "task" ? base.taskOwnerLimit : base.findingOwnerLimit;
  const tombstones = kind === "lead" ? base.tombstones.leads : kind === "task" ? base.tombstones.tasks : base.tombstones.findings;
  let bestPath: string | undefined;
  let bestId: string | undefined;
  const consider = (path: string, id: string) => {
    if (bestPath === undefined || compareWalkPath129(path, bestPath) < 0) {
      bestPath = path;
      bestId = id;
    }
  };
  for (const o of queryWorkOwners(st, d)) {
    if (o >= limit || tombstones.has(o)) continue;
    const meta = owners[o];
    if (!meta || deltaPaths.has(meta.path)) continue;
    const item = meta.item;
    if (excluded.has(item.id) || item.created > d.created) continue;
    consider(meta.path, item.id);
  }
  for (const meta of deltaWork[kind]) {
    const item = meta.item;
    if (excluded.has(item.id) || item.created > d.created) continue;
    let matched = false;
    for (const text of item.texts) {
      if (similar(text, d.title, p) || similar(text, d.question, p)) {
        matched = true;
        break;
      }
    }
    if (matched) consider(meta.path, item.id);
  }
  return bestId;
}

// Local tiny path comparator (identical to compareWalkPath in base-validation-index; avoids a cycle).
function compareWalkPath129(a: string, b: string): number {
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

function rateEnvKey(repo: RepoContent, policy: Policy, p: FollowUpPolicy, tiers?: ReadonlyMap<number, Tier>): string {
  return JSON.stringify([
    p.per_person_window,
    p.per_pr,
    p.window_days,
    policy.throughput ?? null,
    policy.tiers ?? null,
    repo.governance?.throughput ?? null,
    repo.governance?.exceptions ?? null,
    repo.governance?.maintainers ?? null,
    tiers ? [...tiers.entries()].sort((a, b) => a[0] - b[0]) : null,
  ]);
}

function authorListSig(list: DerivedLead[]): string {
  return JSON.stringify(list.map((d) => [d.id, d.source, d.source_path, d.created, d.credited[0] ?? null]));
}

function buildByPerson(derived: DerivedLead[]): Map<number, DerivedLead[]> {
  const byPerson = new Map<number, DerivedLead[]>();
  for (const d of derived) {
    const who = d.credited[0];
    if (who !== undefined) {
      let list = byPerson.get(who);
      if (!list) {
        list = [];
        byPerson.set(who, list);
      }
      list.push(d);
    }
  }
  return byPerson;
}

function computeAuthorRateIssues(
  who: number,
  list: DerivedLead[],
  repo: RepoContent,
  policy: Policy,
  p: FollowUpPolicy,
  tiers?: ReadonlyMap<number, Tier>,
): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const flagged = new Set<string>();
  const windowMs = p.window_days * DAY_MS;
  const times = list.map((d) => Date.parse(d.created));
  const monotonic = times.every((t, i) => i === 0 || t >= times[i - 1]!);
  const chronological: number[] = [];
  for (let i = 0; i < times.length; i++) if (!Number.isNaN(times[i]!)) chronological.push(i);
  if (!monotonic) chronological.sort((a, b) => times[a]! - times[b]!);
  const sources = new Set<string>();
  const carrierCounts = new Map<number, number>();
  for (const i of chronological) {
    sources.add(list[i]!.source);
    carrierCounts.set(times[i]!, sources.size);
  }
  const unordered = monotonic ? undefined : unorderedWindowCounts(times, chronological, windowMs);
  let left = 0;
  list.forEach((d, i) => {
    const t = times[i] ?? Number.NaN;
    if (Number.isNaN(t)) return;
    let n: number;
    if (unordered) {
      n = unordered[i]!;
    } else {
      while (left <= i && t - times[left]! >= windowMs) left++;
      n = i - left + 1;
    }
    const now = new Date(t);
    const grant = repo.governance ? throughputGrant(repo.governance, who, now) : null;
    const isMaint = (repo.governance?.maintainers ?? []).some((m) => m.id === who);
    const tierKey = isMaintKey(isMaint, tiers, repo, who, now);
    const baseLimit = resolveThroughput(policy, tierKey, grant?.active ? grant.grant.profile : null).follow_ups_per_window ?? p.per_person_window;
    const mergedCarrierCount = carrierCounts.get(t)!;
    const limit = Math.max(baseLimit, mergedCarrierCount >= 10 ? mergedCarrierCount * p.per_pr * 2 : baseLimit);
    if (n > limit && !flagged.has(d.source_path)) {
      flagged.add(d.source_path);
      out.push({
        path: d.source_path,
        message: `u${who} has more than ${limit} follow-ups in ${p.window_days} days (${d.id} is number ${n})`,
      });
    }
  });
  return out;
}

function isMaintKey(isMaint: boolean, tiers: ReadonlyMap<number, Tier> | undefined, repo: RepoContent, who: number, now: Date): string {
  return isMaint ? "M" : (tiers?.get(who) ?? (repo.governance ? (activeException(repo.governance, who, now)?.tier ?? "T1") : "T1"));
}

function computeAllRateCache(
  repo: RepoContent, policy: Policy, p: FollowUpPolicy, derived: DerivedLead[], tiers?: ReadonlyMap<number, Tier>,
): { envKey: string; cache: Map<number, { sig: string; issues: { path: string; message: string }[] }> } {
  const envKey = rateEnvKey(repo, policy, p, tiers);
  const cache = new Map<number, { sig: string; issues: { path: string; message: string }[] }>();
  for (const [who, list] of buildByPerson(derived)) {
    cache.set(who, { sig: authorListSig(list), issues: computeAuthorRateIssues(who, list, repo, policy, p, tiers) });
  }
  return { envKey, cache };
}

function computeInitialHits(
  snap: FollowUpBaseIndex,
  derived: DerivedLead[],
  p: FollowUpPolicy,
  promoting: ReadonlyMap<string, string[]>,
  resultingTasks: ReadonlyMap<string, string[]>,
): (string | undefined)[] {
  const hits: (string | undefined)[] = [];
  const emptyWork = { lead: [], task: [], finding: [] };
  const noDelta = new Set<string>();
  for (let j = 0; j < derived.length; j++) {
    const d = derived[j]!;
    const excluded = excludedFor(d, promoting, resultingTasks);
    let hit: string | undefined;
    const leadHit = computeWorkHitFromBase(snap, "lead", d, excluded, p, emptyWork, noDelta);
    if (leadHit !== undefined) hit = leadHit;
    else {
      const taskHit = computeWorkHitFromBase(snap, "task", d, excluded, p, emptyWork, noDelta);
      if (taskHit !== undefined) hit = taskHit;
      else {
        const findingHit = computeWorkHitFromBase(snap, "finding", d, excluded, p, emptyWork, noDelta);
        if (findingHit !== undefined) hit = findingHit;
        else {
          const candidates = new Set<number>();
          snap.derivedTitles.forEachSimilarOwner(d.title, (o) => candidates.add(o));
          snap.derivedQuestions.forEachSimilarOwner(d.question, (o) => candidates.add(o));
          let bestPos = -1;
          for (const o of candidates) {
            const pos = snap.derivedPos.get(o);
            if (pos === undefined || pos >= j) continue;
            const lead = snap.derivedOwners[o]!.lead;
            if (lead.state !== "proposed" || lead.source === d.source) continue;
            if (!(similar(lead.title, d.title, p) || similar(lead.question, d.question, p))) continue;
            if (bestPos < 0 || pos < bestPos) bestPos = pos;
          }
          if (bestPos >= 0) hit = derived[bestPos]!.id;
        }
      }
    }
    hits.push(hit);
  }
  return hits;
}

export function buildFollowUpBaseIndex(repo: RepoContent, policy: Policy): FollowUpBaseIndex {
  const p = followUpPolicy(policy);
  const derived = deriveFollowUps(repo);
  const leadOwners = openLeadWorkWithPaths(repo);
  const taskOwners = openTaskWorkWithPaths(repo);
  const findingOwners = openFindingWorkWithPaths(repo);
  const leadTexts = new SimilarTexts(p);
  const taskTexts = new SimilarTexts(p);
  const findingTexts = new SimilarTexts(p);
  leadOwners.forEach((w, i) => w.item.texts.forEach((t) => leadTexts.add(i, t)));
  taskOwners.forEach((w, i) => w.item.texts.forEach((t) => taskTexts.add(i, t)));
  findingOwners.forEach((w, i) => w.item.texts.forEach((t) => findingTexts.add(i, t)));
  const derivedTitles = new SimilarTexts(p);
  const derivedQuestions = new SimilarTexts(p);
  const derivedOwners: DerivedOwner[] = [];
  derived.forEach((d, i) => {
    derivedOwners.push({ lead: d, path: d.source_path });
    derivedTitles.add(i, d.title);
    derivedQuestions.add(i, d.question);
  });
  const derivedOwnerIds = derived.map((_, i) => i);
  const derivedPos = new Map<number, number>();
  derivedOwnerIds.forEach((o, i) => derivedPos.set(o, i));
  const derivedKeyToOwner = new Map<string, number>();
  derived.forEach((d, i) => derivedKeyToOwner.set(derivedKey(d), i));
  const { promoting, resultingTasks } = buildPromotingMaps(repo);
  const snap: FollowUpBaseIndex = {
    policyKey: followUpPolicyKeyFor(policy),
    leadTexts,
    taskTexts,
    findingTexts,
    derivedTitles,
    derivedQuestions,
    leadOwners,
    taskOwners,
    findingOwners,
    derivedOwners,
    leadOwnerLimit: leadOwners.length,
    taskOwnerLimit: taskOwners.length,
    findingOwnerLimit: findingOwners.length,
    derivedOwnerLimit: derivedOwners.length,
    tombstones: { leads: new Set(), tasks: new Set(), findings: new Set(), derived: new Set() },
    hitByOwner: [],
    hitByTargetId: new Map(),
    derivedOwnerIds,
    derivedPos,
    derivedKeyToOwner,
    promoting,
    resultingTasks,
    rateCache: new Map(),
    rateEnvKey: "",
  };
  const hits = computeInitialHits(snap, derived, p, promoting, resultingTasks);
  snap.hitByOwner = hits.slice();
  const hitByTargetId = new Map<string, number[]>();
  hits.forEach((hit, i) => {
    if (hit === undefined) return;
    let arr = hitByTargetId.get(hit);
    if (!arr) {
      arr = [];
      hitByTargetId.set(hit, arr);
    }
    arr.push(i);
  });
  snap.hitByTargetId = hitByTargetId;
  const rate = computeAllRateCache(repo, policy, p, derived, undefined);
  snap.rateEnvKey = rate.envKey;
  snap.rateCache = rate.cache;
  return snap;
}

interface HeadDerivedEntry {
  lead: DerivedLead;
  pos: number;
  key: string;
  baseOwner: number | undefined;
  same: boolean;
}

interface HeadFollowUpState {
  headDerived: DerivedLead[];
  entries: HeadDerivedEntry[];
  hits: (string | undefined)[];
  deltaWork: { lead: WorkOwner[]; task: WorkOwner[]; finding: WorkOwner[] };
  changedTargetIds: Set<string>;
  dirty: Set<number>;
}

function collectDeltaWork(repo: RepoContent, deltaPaths: ReadonlySet<string>): { lead: WorkOwner[]; task: WorkOwner[]; finding: WorkOwner[] } {
  const lead: WorkOwner[] = [];
  for (const l of repo.leads) {
    if (!deltaPaths.has(l.path)) continue;
    const s = l.data.state;
    if (s !== "proposed" && s !== "open" && s !== "investigating") continue;
    const texts: string[] = [];
    if (typeof l.data.title === "string") texts.push(l.data.title);
    if (typeof l.data.hypothesis === "string") texts.push(l.data.hypothesis);
    lead.push({ path: l.path, item: { id: l.data.id, created: String(l.data.created ?? ""), texts } });
  }
  const task: WorkOwner[] = [];
  for (const t of repo.tasks) {
    if (!deltaPaths.has(t.path) || t.data.retired) continue;
    task.push({ path: t.path, item: { id: t.data.id, created: String(t.data.created ?? ""), texts: typeof t.data.title === "string" ? [t.data.title] : [] } });
  }
  const finding: WorkOwner[] = [];
  for (const b of repo.findings) {
    if (!deltaPaths.has(b.finding.path)) continue;
    const f = b.finding.data;
    const texts: string[] = [];
    if (typeof f.title === "string") texts.push(f.title);
    if (typeof f.claim === "string") texts.push(f.claim);
    finding.push({ path: b.finding.path, item: { id: f.id, created: String(f.created ?? ""), texts } });
  }
  return { lead, task, finding };
}

function duplicateHitsFull(repo: RepoContent, p: FollowUpPolicy, derived: DerivedLead[]): (string | undefined)[] {
  const hits: (string | undefined)[] = [];
  if (derived.length === 0) return hits;
  const { promoting, resultingTasks } = buildPromotingMaps(repo);
  const leadWork = openLeadWork(repo);
  const taskWork = openTaskWork(repo);
  const findingWork = openFindingWork(repo);
  const leadTexts = new SimilarTexts(p);
  leadWork.forEach((w, i) => w.texts.forEach((t) => leadTexts.add(i, t)));
  const taskTexts = new SimilarTexts(p);
  taskWork.forEach((w, i) => w.texts.forEach((t) => taskTexts.add(i, t)));
  const findingTexts = new SimilarTexts(p);
  findingWork.forEach((w, i) => w.texts.forEach((t) => findingTexts.add(i, t)));
  const earlier: DerivedLead[] = [];
  const earlierTitles = new SimilarTexts(p);
  const earlierQuestions = new SimilarTexts(p);
  const first = <T>(list: T[], candidates: Iterable<number>, ok: (x: T) => boolean): T | undefined => {
    let best = -1;
    for (const i of candidates) if ((best < 0 || i < best) && ok(list[i] as T)) best = i;
    return best < 0 ? undefined : list[best];
  };
  for (const d of derived) {
    const excluded = excludedFor(d, promoting, resultingTasks);
    const okWork = (w: Comparable) => !excluded.has(w.id) && w.created <= d.created;
    const hit =
      first(leadWork, new Set([...leadTexts.ownersOfSimilar(d.title), ...leadTexts.ownersOfSimilar(d.question)]), okWork) ??
      first(taskWork, new Set([...taskTexts.ownersOfSimilar(d.title), ...taskTexts.ownersOfSimilar(d.question)]), okWork) ??
      first(findingWork, new Set([...findingTexts.ownersOfSimilar(d.title), ...findingTexts.ownersOfSimilar(d.question)]), okWork) ??
      first(earlier, new Set([...earlierTitles.ownersOfSimilar(d.title), ...earlierQuestions.ownersOfSimilar(d.question)]), (e) => e.state === "proposed" && e.source !== d.source);
    hits.push(hit?.id);
    earlierTitles.add(earlier.length, d.title);
    earlierQuestions.add(earlier.length, d.question);
    earlier.push(d);
  }
  return hits;
}

function computeHeadFollowUpState(
  base: FollowUpBaseIndex,
  repo: RepoContent,
  deltaPaths: ReadonlySet<string>,
  policy: Policy,
  _tiers?: ReadonlyMap<number, Tier>,
): HeadFollowUpState & { promoting: ReadonlyMap<string, string[]>; resultingTasks: ReadonlyMap<string, string[]> } {
  const p = followUpPolicy(policy);
  const headDerived = deriveFollowUps(repo);
  const entries: HeadDerivedEntry[] = headDerived.map((lead, pos) => {
    const key = derivedKey(lead);
    const bo = base.derivedKeyToOwner.get(key);
    const baseOwner = bo !== undefined && base.derivedPos.has(bo) ? bo : undefined;
    const baseLead = baseOwner !== undefined ? base.derivedOwners[baseOwner]!.lead : undefined;
    const same = baseLead !== undefined && sameDerivedLead(baseLead, lead);
    return { lead, pos, key, baseOwner, same };
  });
  const leadChanged = [...deltaPaths].some((x) => x.startsWith("leads/"));
  const fallbackDuplicate = base.policyKey !== followUpPolicyKeyFor(policy) || deltaPaths.size > 120 || leadChanged;
  const deltaWork = collectDeltaWork(repo, deltaPaths);
  let promoting = base.promoting;
  let resultingTasks = base.resultingTasks;
  if (leadChanged) {
    const maps = buildPromotingMaps(repo);
    promoting = maps.promoting;
    resultingTasks = maps.resultingTasks;
  }
  const headByBaseOwner = new Map<number, HeadDerivedEntry>();
  for (const e of entries) if (e.baseOwner !== undefined) headByBaseOwner.set(e.baseOwner, e);

  const changedTargetIds = new Set<string>();
  const dirty = new Set<number>();
  const touchedDirs = new Set<string>();
  for (const path of deltaPaths) {
    const m = /^findings\/(FND-\d{6,})\/decisions\//.exec(path);
    if (m) touchedDirs.add(m[1]!);
  }
  const touchedByDerived = (path: string): boolean => {
    if (deltaPaths.has(path)) return true;
    const m = /^findings\/(FND-\d{6,})\//.exec(path);
    return !!m && touchedDirs.has(m[1]!);
  };
  // Iterate live base work owners.
  const scanWork = (kind: "lead" | "task" | "finding") => {
    const owners = kind === "lead" ? base.leadOwners : kind === "task" ? base.taskOwners : base.findingOwners;
    const limit = kind === "lead" ? base.leadOwnerLimit : kind === "task" ? base.taskOwnerLimit : base.findingOwnerLimit;
    const tomb = kind === "lead" ? base.tombstones.leads : kind === "task" ? base.tombstones.tasks : base.tombstones.findings;
    for (let o = 0; o < limit; o++) {
      if (tomb.has(o)) continue;
      const meta = owners[o];
      if (!meta) continue;
      if (deltaPaths.has(meta.path)) changedTargetIds.add(meta.item.id);
    }
  };
  scanWork("lead");
  scanWork("task");
  scanWork("finding");
  for (const w of deltaWork.lead) changedTargetIds.add(w.item.id);
  for (const w of deltaWork.task) changedTargetIds.add(w.item.id);
  for (const w of deltaWork.finding) changedTargetIds.add(w.item.id);
  for (const o of base.derivedOwnerIds) {
    const meta = base.derivedOwners[o];
    if (!meta) continue;
    if (touchedByDerived(meta.path)) {
      dirty.add(o);
      changedTargetIds.add(meta.lead.id);
    }
  }
  for (const e of entries) {
    if (e.baseOwner !== undefined && !e.same) dirty.add(e.baseOwner);
    if (!e.same) changedTargetIds.add(e.lead.id);
  }
  // (B) reverse query from new/modified open work.
  const reverseFromText = (text: string) => {
    base.derivedTitles.forEachSimilarOwner(text, (o) => {
      if (base.derivedPos.has(o)) dirty.add(o);
    });
    base.derivedQuestions.forEachSimilarOwner(text, (o) => {
      if (base.derivedPos.has(o)) dirty.add(o);
    });
  };
  for (const kind of ["lead", "task", "finding"] as const) {
    for (const w of deltaWork[kind]) for (const t of w.item.texts) reverseFromText(t);
  }
  // (C) reverse query from changed/new proposed derived follow-ups.
  for (const e of entries) {
    if (!e.same && e.lead.state === "proposed") {
      reverseFromText(e.lead.title);
      reverseFromText(e.lead.question);
    }
  }
  // (D) target invalidation.
  for (const id of changedTargetIds) {
    for (const o of base.hitByTargetId.get(id) ?? []) dirty.add(o);
  }

  let hits: (string | undefined)[];
  if (fallbackDuplicate) {
    hits = duplicateHitsFull(repo, p, headDerived);
  } else {
    hits = [];
    for (const e of entries) {
      if (e.baseOwner !== undefined && !dirty.has(e.baseOwner) && e.same) {
        hits.push(base.hitByOwner[e.baseOwner]);
        continue;
      }
      const d = e.lead;
      const excluded = excludedFor(d, promoting, resultingTasks);
      let hit: string | undefined;
      const leadHit = computeWorkHitFromBase(base, "lead", d, excluded, p, deltaWork, deltaPaths);
      if (leadHit !== undefined) hit = leadHit;
      else {
        const taskHit = computeWorkHitFromBase(base, "task", d, excluded, p, deltaWork, deltaPaths);
        if (taskHit !== undefined) hit = taskHit;
        else {
          const findingHit = computeWorkHitFromBase(base, "finding", d, excluded, p, deltaWork, deltaPaths);
          if (findingHit !== undefined) hit = findingHit;
          else {
            let bestPos = -1;
            const considerOwner = (o: number) => {
              if (!base.derivedPos.has(o)) return;
              const he = headByBaseOwner.get(o);
              if (!he || he.pos >= e.pos) return;
              if (he.lead.state !== "proposed" || he.lead.source === d.source) return;
              if (!(similar(he.lead.title, d.title, p) || similar(he.lead.question, d.question, p))) return;
              if (bestPos < 0 || he.pos < bestPos) bestPos = he.pos;
            };
            base.derivedTitles.forEachSimilarOwner(d.title, (o) => considerOwner(o));
            base.derivedQuestions.forEachSimilarOwner(d.question, (o) => considerOwner(o));
            for (const other of entries) {
              if (other.pos >= e.pos) continue;
              if (other.same) continue;
              if (other.lead.state !== "proposed" || other.lead.source === d.source) continue;
              if (similar(other.lead.title, d.title, p) || similar(other.lead.question, d.question, p)) {
                if (bestPos < 0 || other.pos < bestPos) bestPos = other.pos;
              }
            }
            if (bestPos >= 0) hit = headDerived[bestPos]!.id;
          }
        }
      }
      hits.push(hit);
    }
  }
  return { headDerived, entries, hits, deltaWork, changedTargetIds, dirty, promoting, resultingTasks };
}

export function advanceFollowUpBaseIndex(
  base: FollowUpBaseIndex,
  nextRepo: RepoContent,
  deltaPaths: ReadonlySet<string>,
  policy: Policy,
): FollowUpBaseIndex {
  if (base.policyKey !== followUpPolicyKeyFor(policy)) return buildFollowUpBaseIndex(nextRepo, policy);
  const state = computeHeadFollowUpState(base, nextRepo, deltaPaths, policy, undefined);
  const p = followUpPolicy(policy);

  // Tombstone obsolete base derived/work owners and track new appends before mutating shared arrays.
  const reusedDerived = new Set<number>();
  for (const e of state.entries) {
    if (e.baseOwner !== undefined && e.same && base.derivedPos.has(e.baseOwner)) reusedDerived.add(e.baseOwner);
  }
  const obsoleteDerived = new Set<number>();
  for (const o of base.derivedOwnerIds) if (!reusedDerived.has(o)) obsoleteDerived.add(o);
  const ownerForEntry = new Map<HeadDerivedEntry, number>();
  for (const e of state.entries) {
    if (e.baseOwner !== undefined && e.same && base.derivedPos.has(e.baseOwner)) ownerForEntry.set(e, e.baseOwner);
  }
  const derivedTomb = new Set(base.tombstones.derived);
  for (const o of obsoleteDerived) derivedTomb.add(o);
  // If a sibling branch already appended to the shared append-only arrays beyond this snapshot's high-water mark,
  // tombstone those sibling indices so this branch never treats them as live.
  for (let o = base.derivedOwnerLimit; o < base.derivedOwners.length; o++) derivedTomb.add(o);

  const newLeadTomb = new Set(base.tombstones.leads);
  const newTaskTomb = new Set(base.tombstones.tasks);
  const newFindingTomb = new Set(base.tombstones.findings);
  const obsoleteWork = (kind: "lead" | "task" | "finding") => {
    const owners = kind === "lead" ? base.leadOwners : kind === "task" ? base.taskOwners : base.findingOwners;
    const limit = kind === "lead" ? base.leadOwnerLimit : kind === "task" ? base.taskOwnerLimit : base.findingOwnerLimit;
    const tomb = kind === "lead" ? base.tombstones.leads : kind === "task" ? base.tombstones.tasks : base.tombstones.findings;
    const nextTomb = kind === "lead" ? newLeadTomb : kind === "task" ? newTaskTomb : newFindingTomb;
    for (let o = 0; o < limit; o++) {
      if (tomb.has(o)) continue;
      const meta = owners[o];
      if (meta && deltaPaths.has(meta.path)) nextTomb.add(o);
    }
    for (let o = limit; o < owners.length; o++) nextTomb.add(o);
  };
  obsoleteWork("lead");
  obsoleteWork("task");
  obsoleteWork("finding");

  // Append new derived owners.
  for (const e of state.entries) {
    if (ownerForEntry.has(e)) continue;
    const owner = base.derivedOwners.length;
    base.derivedOwners.push({ lead: e.lead, path: e.lead.source_path });
    base.derivedTitles.add(owner, e.lead.title);
    base.derivedQuestions.add(owner, e.lead.question);
    ownerForEntry.set(e, owner);
  }
  // Append new work owners.
  const appendWork = (kind: "lead" | "task" | "finding", items: WorkOwner[]) => {
    const owners = kind === "lead" ? base.leadOwners : kind === "task" ? base.taskOwners : base.findingOwners;
    const texts = kind === "lead" ? base.leadTexts : kind === "task" ? base.taskTexts : base.findingTexts;
    for (const w of items) {
      const owner = owners.length;
      owners.push(w);
      for (const t of w.item.texts) texts.add(owner, t);
    }
  };
  appendWork("lead", state.deltaWork.lead);
  appendWork("task", state.deltaWork.task);
  appendWork("finding", state.deltaWork.finding);

  const derivedOwnerIds = state.entries.map((e) => ownerForEntry.get(e)!);
  const derivedPos = new Map<number, number>();
  derivedOwnerIds.forEach((o, i) => derivedPos.set(o, i));
  const derivedKeyToOwner = new Map<string, number>();
  state.entries.forEach((e, i) => derivedKeyToOwner.set(e.key, derivedOwnerIds[i]!));

  const hitByOwner = base.hitByOwner.slice(0, base.derivedOwnerLimit);
  while (hitByOwner.length < base.derivedOwners.length) hitByOwner.push(undefined);
  const hitByTargetId = new Map<string, number[]>();
  state.entries.forEach((e, i) => {
    const owner = derivedOwnerIds[i]!;
    const hit = state.hits[i];
    hitByOwner[owner] = hit;
    if (hit === undefined) return;
    let arr = hitByTargetId.get(hit);
    if (!arr) {
      arr = [];
      hitByTargetId.set(hit, arr);
    }
    arr.push(owner);
  });
  const maps = buildPromotingMaps(nextRepo);
  const rate = computeAllRateCache(nextRepo, policy, p, state.headDerived, undefined);

  const totalTombstones =
    derivedTomb.size + newLeadTomb.size + newTaskTomb.size + newFindingTomb.size;
  if (totalTombstones > 2000) return buildFollowUpBaseIndex(nextRepo, policy);

  return {
    policyKey: base.policyKey,
    leadTexts: base.leadTexts,
    taskTexts: base.taskTexts,
    findingTexts: base.findingTexts,
    derivedTitles: base.derivedTitles,
    derivedQuestions: base.derivedQuestions,
    leadOwners: base.leadOwners,
    taskOwners: base.taskOwners,
    findingOwners: base.findingOwners,
    derivedOwners: base.derivedOwners,
    leadOwnerLimit: base.leadOwners.length,
    taskOwnerLimit: base.taskOwners.length,
    findingOwnerLimit: base.findingOwners.length,
    derivedOwnerLimit: base.derivedOwners.length,
    tombstones: { leads: newLeadTomb, tasks: newTaskTomb, findings: newFindingTomb, derived: derivedTomb },
    hitByOwner,
    hitByTargetId,
    derivedOwnerIds,
    derivedPos,
    derivedKeyToOwner,
    promoting: maps.promoting,
    resultingTasks: maps.resultingTasks,
    rateCache: rate.cache,
    rateEnvKey: rate.envKey,
  };
}

export function validateFollowUpsIncremental(
  repo: RepoContent,
  policy: Policy,
  repoIndex: { nodes: { has(id: string): boolean } } | undefined,
  onlyPaths: ReadonlySet<string>,
  baseIndex: FollowUpBaseIndex,
  deltaPaths: ReadonlySet<string>,
  tiers?: ReadonlyMap<number, Tier>,
): Issue[] {
  const p = followUpPolicy(policy);
  const all = carriers(repo, true);
  const index = (repoIndex ?? indexRepo(repo)).nodes;
  const out: Issue[] = [];
  for (const c of all) {
    if (!onlyPaths.has(c.rec.path)) continue;
    if (!FOLLOW_UP_KINDS.includes(c.kind)) {
      if (c.follow_ups.length > 0) {
        out.push(err(c.rec.path, "follow-up.not-allowed", `follow_ups: not allowed on ${c.kind} records (only ${FOLLOW_UP_KINDS.join(", ")})`));
      }
      continue;
    }
    if (c.follow_ups.length > p.per_pr) out.push(err(c.rec.path, "follow-up.cap", `follow_ups: at most ${p.per_pr} per deliverable (has ${c.follow_ups.length})`));
    c.follow_ups.forEach((e, i) => {
      if (!isEntry(e)) return;
      for (const t of Array.isArray(e.targets) ? e.targets : []) {
        if (typeof t === "string" && !index.has(t)) out.push(err(c.rec.path, "follow-up.target-unknown", `follow_ups[${i}].targets: ${t} is not a known node`));
      }
      const text = [e.title, e.question, typeof e.why === "string" ? e.why : ""].join("\n");
      out.push(...lintContent(text, c.rec.path, policy.contentLint).map((x) => ({ ...x, message: `follow_ups[${i}]: ${x.message}` })));
    });
  }

  const boundedTasks = followUpTaskBounds(repo.tasks);
  if (boundedTasks.size > 0) {
    for (const b of repo.findings) {
      if (!onlyPaths.has(b.finding.path)) continue;
      const redacted = b.decisions.some((d) => d.data.kind === "redaction" || d.data.outcome === "redacted");
      if (redacted || b.withdrawal) continue;
      out.push(...checkFollowUpTaskBounds(b.finding.path, "finding", b.finding.data as unknown as Record<string, unknown>, boundedTasks));
    }
    for (const g of repo.graveyard) {
      if (!onlyPaths.has(g.path)) continue;
      out.push(...checkFollowUpTaskBounds(g.path, "graveyard", g.data as unknown as Record<string, unknown>, boundedTasks));
    }
    for (const c of repo.coverage) {
      if (!onlyPaths.has(c.path)) continue;
      out.push(...checkFollowUpTaskBounds(c.path, "coverage", c.data, boundedTasks));
    }
  }

  const state = computeHeadFollowUpState(baseIndex, repo, deltaPaths, policy, tiers);
  for (const [j, d] of state.headDerived.entries()) {
    const hitId = state.hits[j];
    if (hitId !== undefined && !FOLLOW_UP_DUPLICATE_PRE_FIX_MERGED.has(d.id)) {
      out.push(err(d.source_path, "follow-up.duplicate", `follow_ups[${d.index - 1}] (${d.id}) duplicates ${hitId}; link to it in your notes instead`));
    }
  }

  const byPerson = buildByPerson(state.headDerived);
  const envKey = rateEnvKey(repo, policy, p, tiers);
  const useCache = envKey === baseIndex.rateEnvKey;
  for (const [who, list] of byPerson) {
    const sig = authorListSig(list);
    const cached = useCache ? baseIndex.rateCache.get(who) : undefined;
    const issues = cached && cached.sig === sig ? cached.issues : computeAuthorRateIssues(who, list, repo, policy, p, tiers);
    for (const iss of issues) out.push(err(iss.path, "follow-up.rate-limit", iss.message));
  }

  const known = new Set(state.headDerived.map((d) => d.id));
  const maps = buildPromotingMaps(repo);
  for (const l of repo.leads) {
    const from = l.data.from_follow_ups ?? [];
    if (from.length === 0) continue;
    for (const f of from) {
      if (!known.has(f)) out.push(err(l.path, "follow-up.promotes-unknown", `from_follow_ups: ${f} is not a merged follow-up`));
      const by = maps.promoting.get(f) ?? [];
      if (by.length > 1 && by[0] !== l.data.id) out.push(err(l.path, "follow-up.promoted-twice", `from_follow_ups: ${f} is already promoted by ${by[0]}`));
    }
    if ((l.data.asker_credit ?? []).length > 0 && onlyPaths.has(l.path)) {
      out.push(err(l.path, "follow-up.no-points", "asker_credit: must be empty on a lead promoted from follow-ups; follow-up credit is attribution only (ADR 0016)"));
    }
  }
  return out;
}

export function followUpViews(leads: DerivedLead[], boundary = newBoundary()): FollowUpView[] {
  return leads.map((d) => {
    const author = d.credited[0] ?? null;
    return {
      id: d.id, source: d.source, state: d.state, promoted_to: d.promoted_to, suggested_kind: d.suggested_kind,
      severity_guess: d.severity_guess, targets: d.targets, credited: d.credited, created: d.created, points: 0,
      title: envelope(d.title, d.id, author, boundary),
      question: envelope(d.question, d.id, author, boundary),
      why: envelope(d.why, d.id, author, boundary),
    };
  });
}
