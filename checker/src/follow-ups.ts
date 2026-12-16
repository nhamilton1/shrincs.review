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
  "finding", "review", "coverage", "graveyard", "concept", "spec-section", "code-location", "implementation", "web-digest", "web-topic",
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

/** Lowercase, Unicode-normalised, punctuation to spaces, collapsed. Fast ASCII path avoids NFKC + Unicode regex. */
export function normaliseText(s: string): string {
  const len = s.length;
  let allAscii = true;
  for (let i = 0; i < len; i++) {
    if (s.charCodeAt(i) >= 128) {
      allAscii = false;
      break;
    }
  }
  if (!allAscii) return s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  let out = "";
  let hasOutput = false;
  let needSpace = false;
  let runStart = -1;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    const isLower = c >= 97 && c <= 122;
    const isDigit = c >= 48 && c <= 57;
    const isUpper = c >= 65 && c <= 90;
    if (isLower || isDigit) {
      if (runStart < 0) {
        if (needSpace) {
          out += " ";
          needSpace = false;
        }
        runStart = i;
        hasOutput = true;
      }
    } else if (isUpper) {
      if (runStart >= 0) {
        out += s.slice(runStart, i);
        runStart = -1;
      } else if (needSpace) {
        out += " ";
        needSpace = false;
      }
      out += String.fromCharCode(c + 32);
      hasOutput = true;
    } else {
      if (runStart >= 0) {
        out += s.slice(runStart, i);
        runStart = -1;
      }
      if (hasOutput) needSpace = true;
    }
  }
  if (runStart >= 0) out += s.slice(runStart, len);
  return out;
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

/**
 * Finds, among the texts added so far, the ones `similar` to a given text, without comparing it to each of them.
 * Stores all texts' distinct token IDs in one flat array of interned word IDs instead of retaining tens of thousands
 * of `Set<string>` or typed-array objects.
 */
export class SimilarTexts {
  private readonly norms: string[] = [];
  private readonly tokenBuf: number[] = [];
  private readonly tokenOff: number[] = [0];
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
      return;
    }
    const ids: number[] = [];
    let isAsciiNorm = true;
    for (let k = 0; k < norm.length; k++) {
      if (norm.charCodeAt(k) >= 128) {
        isAsciiNorm = false;
        break;
      }
    }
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
    let prev = -1;
    for (let k = 0; k < ids.length; k++) {
      const id = ids[k]!;
      if (id !== prev) {
        this.tokenBuf.push(id);
        this.byToken[id]!.push(i);
        prev = id;
      }
    }
    this.tokenOff.push(this.tokenBuf.length);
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
    let isAsciiNorm = true;
    for (let k = 0; k < norm.length; k++) {
      if (norm.charCodeAt(k) >= 128) {
        isAsciiNorm = false;
        break;
      }
    }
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
            let found = -1;
            for (let u = 0; u < unseenBuf.length; u++) {
              if (unseenBuf[u] === w) {
                found = -(u + 1);
                break;
              }
            }
            if (found === -1) {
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
    // Count how many query tokens are unseen (absent from index -> empty posting list of length 0).
    let unseenCount = 0;
    for (let k = 0; k < qIds.length; k++) {
      if (qIds[k]! < 0) unseenCount++;
      else break;
    }
    if (unseenCount >= probes) return;
    const needLists = probes - unseenCount;
    const lists = this.listBuf;
    lists.length = 0;
    for (let k = unseenCount; k < qIds.length; k++) {
      const list = this.byToken[qIds[k]!];
      if (list) lists.push(list);
    }
    if (lists.length > needLists) lists.sort((a, b) => a.length - b.length);
    const nNorms = this.norms.length;
    if (this.seenStamp.length < nNorms) this.seenStamp = new Int32Array(nNorms);
    if (++this.stamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      this.stamp = 1;
    }
    const curStamp = this.stamp;
    const seen = this.seenStamp;
    const limit = Math.min(needLists, lists.length);
    for (let li = 0; li < limit; li++) {
      const list = lists[li]!;
      for (let k = 0; k < list.length; k++) {
        const i = list[k]!;
        if (seen[i] === curStamp) continue;
        seen[i] = curStamp;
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
 * Check one deliverable's front-matter `follow_ups` count against its task's `follow_up_min` / `follow_up_max`.
 * Findings, graveyards (including a `TASK-` subject fallback) and coverage notes answer tasks; duplicate and
 * out-of-scope graveyards are exempt from the minimum. Shared between `validateFollowUps` and MCP `validate_draft`.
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
  const exemptMin = kind === "graveyard" && (data.reason_code === "duplicate" || data.reason_code === "out-of-scope");
  if (!exemptMin && b.min !== undefined && b.min > 0 && count < b.min) {
    out.push(err(path, "follow-up.min", `follow_ups: task ${b.id} requires at least ${b.min} follow-ups in front matter (has ${count})`));
  }
  return out;
}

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
      const derivedTexts = new SimilarTexts(p);
      for (let j = 0; j < derived.length; j++) {
        const d = derived[j]!;
        derivedTexts.add(j, d.title);
        derivedTexts.add(j, d.question);
      }
      const extraExcluded: (Set<string> | undefined)[] = Array.from({ length: derived.length });
      for (let j = 0; j < derived.length; j++) {
        const promos = promoting.get(derived[j]!.id);
        if (promos && promos.length > 0) {
          const s = new Set<string>(promos);
          for (const l of promos) for (const t of resultingTasks.get(l) ?? []) s.add(t);
          extraExcluded[j] = s;
        }
      }
      const bestHitId: (string | undefined)[] = Array.from({ length: derived.length });
      const checkWork = (id: string, created: string, text: string) => {
        derivedTexts.forEachSimilarOwner(text, (j) => {
          if (bestHitId[j] !== undefined) return;
          const d = derived[j]!;
          if (id === d.source || extraExcluded[j]?.has(id)) return;
          if (created <= d.created) bestHitId[j] = id;
        });
      };
      for (const l of repo.leads) {
        const s = l.data.state;
        if (s !== "proposed" && s !== "open" && s !== "investigating") continue;
        const created = String(l.data.created ?? "");
        if (typeof l.data.title === "string") checkWork(l.data.id, created, l.data.title);
        if (typeof l.data.hypothesis === "string") checkWork(l.data.id, created, l.data.hypothesis);
      }
      for (const t of repo.tasks) {
        if (t.data.retired) continue;
        if (typeof t.data.title === "string") checkWork(t.data.id, String(t.data.created ?? ""), t.data.title);
      }
      for (const b of repo.findings) {
        const f = b.finding.data;
        const created = String(f.created ?? "");
        if (typeof f.title === "string") checkWork(f.id, created, f.title);
        if (typeof f.claim === "string") checkWork(f.id, created, f.claim);
      }
      const earlier: DerivedLead[] = [];
      const earlierTitles = new SimilarTexts(p);
      const earlierQuestions = new SimilarTexts(p);
      for (let j = 0; j < derived.length; j++) {
        const d = derived[j]!;
        let hitId = bestHitId[j];
        if (hitId === undefined) {
          let bestIdx = -1;
          const consider = (idx: number) => {
            if ((bestIdx < 0 || idx < bestIdx) && earlier[idx]!.state === "proposed" && earlier[idx]!.source !== d.source) {
              bestIdx = idx;
            }
          };
          earlierTitles.forEachSimilarOwner(d.title, consider);
          earlierQuestions.forEachSimilarOwner(d.question, consider);
          if (bestIdx >= 0) hitId = earlier[bestIdx]!.id;
        }
        if (hitId !== undefined) out.push(err(d.source_path, "follow-up.duplicate", `follow_ups[${d.index - 1}] (${d.id}) duplicates ${hitId}; link to it in your notes instead`));
        earlierTitles.add(earlier.length, d.title);
        earlierQuestions.add(earlier.length, d.question);
        earlier.push(d);
      }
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
        if (hit) out.push(err(d.source_path, "follow-up.duplicate", `follow_ups[${d.index - 1}] (${d.id}) duplicates ${hit.id}; link to it in your notes instead`));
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
    let monotonic = true;
    for (let i = 1; i < times.length; i++) {
      if (Number.isNaN(times[i]!) || Number.isNaN(times[i - 1]!) || times[i]! < times[i - 1]!) {
        monotonic = false;
        break;
      }
    }
    let left = 0;
    list.forEach((d, i) => {
      const t = times[i] ?? Number.NaN;
      if (Number.isNaN(t)) return;
      let n = 0;
      if (monotonic) {
        while (left <= i && t - times[left]! >= windowMs) left++;
        n = i - left + 1;
      } else {
        for (let j = 0; j <= i; j++) if (t - (times[j] ?? Number.NaN) < windowMs) n++;
      }
      const now = new Date(t);
      const grant = repo.governance ? throughputGrant(repo.governance, who, now) : null;
      const isMaint = (repo.governance?.maintainers ?? []).some((m) => m.id === who);
      const tierKey = isMaint ? "M" : (tiers?.get(who) ?? (repo.governance ? (activeException(repo.governance, who, now)?.tier ?? "T1") : "T1"));
      const baseLimit = resolveThroughput(policy, tierKey, grant?.active ? grant.grant.profile : null).follow_ups_per_window ?? p.per_person_window;
      // High-clip merged contributors earn dynamic follow-up headroom proportional to their merged deliverables on main.
      const mergedCarrierCount = new Set(list.filter((_, k) => (times[k] ?? Number.NaN) <= t).map((x) => x.source)).size;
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

/** How far a new record's `created` may lie from the gate's clock when it carries follow-ups. */
export const FOLLOW_UP_CREATED_SLACK_DAYS = 3;

/**
 * `created` is author-written. The rate limit and dedupe order records by it, so a record that the PR ADDS with
 * follow-ups must carry a `created` within FOLLOW_UP_CREATED_SLACK_DAYS of `now` (no back- or forward-dating).
 */
export function checkFollowUpCreated(
  contents: Record<string, string>, files: { path: string; status?: string }[], now: string,
): Issue[] {
  const added = new Set(files.filter((f) => f.status === "added" || f.status === "renamed").map((f) => f.path));
  const t = Date.parse(now);
  const out: Issue[] = [];
  for (const [path, text] of Object.entries(contents)) {
    if (!path.endsWith(".md") || !added.has(path)) continue;
    let data: Record<string, unknown>;
    try { data = parseFrontMatter(text, path).data as Record<string, unknown>; } catch { continue; }
    if (!Array.isArray(data.follow_ups) || data.follow_ups.length === 0) continue;
    const c = Date.parse(String(data.created ?? ""));
    if (Number.isNaN(c) || Math.abs(t - c) > FOLLOW_UP_CREATED_SLACK_DAYS * DAY_MS) {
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
