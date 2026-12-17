// Refilling the question pool (ADR 0040; owner direction 2026-12-13). When few questions are left to hand out, the
// Task API offers "question sourcing" work: one person lists new security questions about one part of SHRINCS that
// has little work recorded on it. This file holds the pure parts: the policy block, how many sourcing tasks are
// needed, which part is chosen, the plain-language check on a sourced question and the pay for a batch. The Task API
// (rust-api/src/replenish.rs) does the rest.
import { excludedCampaignPinKeys } from "./campaigns.ts";
import { pinKeyOf } from "./ids.ts";
import { classifyCuratedNode, classifyTargetIdStratum, strataPolicy } from "./knowledge-web.ts";
import { STRATA, type RepoContent, type Stratum } from "./model.ts";
import type { Policy } from "./policy.ts";

/** `policy/dispatch.yaml` `replenish`. Off unless the policy turns it on. */
export interface ReplenishPolicy {
  enabled: boolean;
  /** Sourcing work is put on offer when fewer question tasks than this can be issued. */
  low_water: number;
  /** Enough sourcing work is offered to bring the pool back to this many; at or above it, none is offered. */
  target: number;
  /** New questions one sourcing task asks for. */
  questions_per_task: number;
  max_open_sourcing_tasks: number;
  /** Sourcing leases one person may hold at once. */
  per_person_concurrent: number;
  /** Sourcing leases one person may take per UTC day. */
  per_person_tasks_per_day: number;
  /** Hours after a completed or already-reported sourcing lease before the same contributor may take that part again on the same baseline. 0 turns it off. */
  per_person_area_cooldown_hours: number;
  /** Claim-order priority of a sourcing task. */
  priority: number;
  /** The part is chosen at random among this many of the least explored (ties with the last one included). */
  area_pool: number;
  /** Graph node kinds (ID prefixes) a part can be: spec sections and code regions by default. */
  area_kinds: string[];
  /** A part whose pinned line range is shorter than this is skipped (a copyright line, a changelog). A pin of a whole file always counts. */
  min_area_lines: number;
  /** A sourcing task is closed, and its part not chosen again, once this many people released it with nothing accepted because there was nothing to ask. */
  close_after_declined: number;
  /** The pool is counted at most this often. */
  check_interval_seconds: number;
  /** When true, areas closed after yielding >=1 accepted question remain eligible for later rounds, and starved pools recycle. */
  recycle_productive_areas: boolean;
  /** Optional mission-aligned target weights across the 4 strata when selecting areas for new sourcing tasks. */
  stratum_weights?: Partial<Record<Stratum, number>>;
  /** Optional baseline pin keys (e.g. "impl-rue", "net-explorer") excluded from question-sourcing area selection. */
  excluded_pin_keys?: string[];
  /** Optional source path prefixes (e.g. "src/qt/", "src/wallet/") excluded from question-sourcing area selection. */
  excluded_path_prefixes?: string[];
}

export const DEFAULT_REPLENISH_POLICY: ReplenishPolicy = {
  enabled: false, low_water: 300, target: 1000, questions_per_task: 50, max_open_sourcing_tasks: 20, per_person_concurrent: 1,
  per_person_tasks_per_day: 5, per_person_area_cooldown_hours: 24, priority: 96, area_pool: 12, area_kinds: ["SPC", "COD"], min_area_lines: 20, close_after_declined: 2, check_interval_seconds: 60,
  recycle_productive_areas: false,
};

export function replenishPolicy(policy: Policy): ReplenishPolicy {
  const raw = (policy.dispatch as Record<string, unknown>).replenish as (Partial<ReplenishPolicy> & {
    stratum_weights?: unknown;
    excluded_pin_keys?: unknown;
    excluded_path_prefixes?: unknown;
  }) | undefined;
  const out: ReplenishPolicy = { ...DEFAULT_REPLENISH_POLICY, ...(raw ?? {}) };
  delete out.stratum_weights;
  delete out.excluded_pin_keys;
  delete out.excluded_path_prefixes;
  out.enabled = raw?.enabled === true;
  out.recycle_productive_areas = raw?.recycle_productive_areas === true;
  if (typeof out.per_person_area_cooldown_hours !== "number" || !Number.isFinite(out.per_person_area_cooldown_hours)) {
    out.per_person_area_cooldown_hours = DEFAULT_REPLENISH_POLICY.per_person_area_cooldown_hours;
  }
  if (!Array.isArray(out.area_kinds) || !out.area_kinds.every((k) => typeof k === "string")) out.area_kinds = DEFAULT_REPLENISH_POLICY.area_kinds;
  if (raw?.stratum_weights && typeof raw.stratum_weights === "object" && !Array.isArray(raw.stratum_weights)) {
    const clean: Partial<Record<Stratum, number>> = {};
    for (const s of STRATA) {
      const v = (raw.stratum_weights as Record<string, unknown>)[s];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) clean[s] = v;
    }
    if (Object.keys(clean).length > 0) out.stratum_weights = clean;
  }
  if (Array.isArray(raw?.excluded_pin_keys)) {
    const clean = raw.excluded_pin_keys.filter((k): k is string => typeof k === "string" && k.length > 0);
    if (clean.length > 0) out.excluded_pin_keys = clean;
  }
  if (Array.isArray(raw?.excluded_path_prefixes)) {
    const clean = raw.excluded_path_prefixes.filter((p): p is string => typeof p === "string" && p.length > 0);
    if (clean.length > 0) out.excluded_path_prefixes = clean;
  }
  return out;
}

/**
 * New sourcing tasks to open now. Nothing while the pool is at or above `low_water`. Below it: enough tasks that the
 * pool, plus the questions the open sourcing tasks can still bring (`openCapacity`), reaches `target`, and never more
 * than `max_open_sourcing_tasks` open at once.
 */
export function sourcingTasksNeeded(pol: ReplenishPolicy, pool: number, openTasks: number, openCapacity: number): number {
  if (!pol.enabled || pool >= pol.low_water || pol.questions_per_task < 1) return 0;
  const missing = pol.target - pool - openCapacity;
  if (missing <= 0) return 0;
  return Math.max(0, Math.min(Math.ceil(missing / pol.questions_per_task), pol.max_open_sourcing_tasks - openTasks));
}

/** Which nodes `rankAreas` takes as parts (`replenish.area_kinds`, `replenish.min_area_lines`). */
export interface AreaOptions {
  kinds?: readonly string[];
  minLines?: number;
  policy?: Partial<Policy>;
  excludedPinKeys?: readonly string[];
  excludedPathPrefixes?: readonly string[];
  /** Optional maintainer usefulness signals per pin key from clean mirror forks (boosts useful areas, cools down noisy ones). */
  mirrorUtilityByPin?: ReadonlyMap<string, { useful: number; not_useful: number }>;
}

/** Lines a pin's `lines` field covers ("16-25", "3,10-12"), or null when it names none (the whole file). */
function lineCount(lines: unknown): number | null {
  if (typeof lines !== "string" || !/^[0-9,-]{1,40}$/.test(lines)) return null;
  let n = 0;
  for (const part of lines.split(",")) {
    const [a, b] = part.split("-").map(Number) as [number, number | undefined];
    if (!Number.isFinite(a)) return null;
    n += b !== undefined && Number.isFinite(b) && b >= a ? b - a + 1 : 1;
  }
  return n;
}

/** A part of the subject a sourcing task can ask about. */
export interface Area {
  id: string;
  /** Architectural stratum of this part. */
  stratum?: Stratum;
  /** The node's title, reduced to plain characters; null when it cannot be shown safely. */
  label: string | null;
  /** File and lines of the first pinned source, e.g. "SHRINCS.md lines 16-25". */
  where: string;
  path: string;
  pins: string[];
  /** Records that name this part: findings, null results, coverage notes, question tasks, leads, questions. */
  existing: string[];
  /** Adjusted exploration score used for ranking and the draw cutoff. Internal: not enumerable or serialized. */
  score?: number;
}

/**
 * A node title for use inside task text the API writes. Titles are contributor text, so only a short title made of
 * letters, digits, spaces and `. , : ( ) + / _ -` is passed through; anything else gives null and the caller names
 * the part by its file and lines.
 */
export function areaLabel(title: unknown): string | null {
  if (typeof title !== "string") return null;
  const t = title.trim().replace(/\s+/g, " ");
  return t.length >= 3 && t.length <= 90 && /^[A-Za-z0-9 .,:()+/_-]+$/.test(t) ? t : null;
}

/** A record that names parts of the subject in `targets`, for the count of what exists on each part. */
export interface AreaMention {
  id: string;
  targets: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * The parts of the subject, least explored first. A part is a current graph node of one of `opts.kinds` (spec sections
 * and code regions by default) that pins a source file (so there is text or code to read), whose pinned line range
 * is at least `opts.minLines` long, and that no other node is `part-of` (a whole document is covered through its
 * sections). What exists on a part is every record
 * that names it in `targets`: findings (not withdrawn), null results and other graveyard records, coverage notes,
 * question tasks in `tasks/`, leads, plus `extra` (questions held by the Task API). Order: fewest such records, then ID.
 */
export function rankAreas(repo: RepoContent, extra: AreaMention[] = [], opts: AreaOptions = {}): Area[] {
  const kinds = opts.kinds ?? DEFAULT_REPLENISH_POLICY.area_kinds;
  const minLines = opts.minLines ?? 0;
  const parents = new Set<string>();
  for (const n of repo.nodes) for (const l of n.data.links ?? []) if (l.type === "part-of") parents.add(l.target);
  const mentions: AreaMention[] = [
    ...repo.findings.filter((b) => !b.withdrawal).map((b) => ({ id: b.finding.data.id, targets: strings(b.finding.data.targets) })),
    ...repo.graveyard.map((g) => ({ id: g.data.id, targets: [...strings((g.data as { targets?: unknown }).targets), String(g.data.subject ?? "")] })),
    ...repo.coverage.map((c) => ({ id: String(c.data.id), targets: strings(c.data.targets) })),
    ...repo.tasks.filter((t) => t.data.kind === "lead-research" && !t.data.retired).map((t) => ({ id: t.data.id, targets: strings(t.data.targets) })),
    ...repo.leads.map((l) => ({ id: l.data.id, targets: strings(l.data.targets) })),
    ...extra,
  ];
  const by = new Map<string, Set<string>>();
  for (const m of mentions) {
    for (const t of m.targets) {
      const s = by.get(t) ?? new Set<string>();
      s.add(m.id);
      by.set(t, s);
    }
  }
  const sp = strataPolicy(opts.policy);
  const repPol = opts.policy?.dispatch ? replenishPolicy(opts.policy as Policy) : undefined;
  const excludedPinSet = new Set([
    ...(opts.excludedPinKeys ?? repPol?.excluded_pin_keys ?? []),
    ...excludedCampaignPinKeys(repo.campaigns),
  ]);
  const excludedPrefixes = (opts.excludedPathPrefixes ?? repPol?.excluded_path_prefixes ?? [])
    .map((p) => p.replace(/^\.?\/+/, "").toLowerCase())
    .filter(Boolean);
  const currentPins = repo.pins.filter((p) => p.data.baseline === repo.baselineCurrent);
  const hasCurrentPins = currentPins.length > 0;
  const utilityScore = (a: Area): number => {
    if (!opts.mirrorUtilityByPin || opts.mirrorUtilityByPin.size === 0) return a.existing.length;
    let useful = 0;
    let notUseful = 0;
    for (const pinId of a.pins) {
      const s = opts.mirrorUtilityByPin.get(pinKeyOf(pinId));
      if (!s) continue;
      useful += s.useful;
      notUseful += s.not_useful;
    }
    if (useful === 0 && notUseful === 0) return a.existing.length;
    // Bounded adjustment: boost areas with confirmed useful findings (lower rank score), cool down noisy areas (higher score).
    const delta = Math.max(-3, Math.min(3, notUseful - useful));
    return a.existing.length + delta;
  };
  const out: Area[] = [];
  for (const n of repo.nodes) {
    const id = n.data.id;
    if (typeof id !== "string" || !kinds.includes(id.split("-")[0] as string) || n.data.deprecated || parents.has(id)) continue;
    // Only current-baseline parts: an older node's line span and text describe an earlier baseline.
    if (typeof n.data.baseline === "string" && n.data.baseline !== repo.baselineCurrent) continue;
    // When the checkout carries pins for the current baseline, reject a node that still cites an earlier baseline's pin.
    if (hasCurrentPins && (n.data.pins ?? []).some((p) => {
      const pin = typeof p?.pin === "string" ? /^PIN-(R\d+|EXT)-/.exec(p.pin) : null;
      return pin !== null && pin[1] !== "EXT" && pin[1] !== repo.baselineCurrent;
    })) continue;
    if (excludedPinSet.size > 0) {
      if (id.startsWith("IMP-") && excludedPinSet.has(id.slice(4))) continue;
      if ((n.data.pins ?? []).some((p) => typeof p?.pin === "string" && excludedPinSet.has(pinKeyOf(p.pin)))) continue;
      if (id.startsWith("COD-") && [...excludedPinSet].some((k) => id === `COD-${k}` || id.startsWith(`COD-${k}-`))) continue;
    }
    const pin = (n.data.pins ?? [])[0];
    if (excludedPrefixes.length > 0 && typeof pin?.path === "string") {
      const firstPath = pin.path.replace(/^\.?\/+/, "").toLowerCase();
      if (excludedPrefixes.some((pre) => firstPath.startsWith(pre))) continue;
    }
    const where = pin && typeof pin.path === "string" && /^[A-Za-z0-9 ._/-]{1,200}$/.test(pin.path) ? `${pin.path}${typeof pin.lines === "string" && /^[0-9,-]{1,40}$/.test(pin.lines) ? ` lines ${pin.lines}` : ""}` : null;
    if (where === null) continue; // no pinned text or code to read: not a part one can ask security questions about
    const span = lineCount(pin?.lines);
    if (span !== null && span < minLines) continue; // a few lines (a copyright notice, a changelog entry)
    const area: Area = {
      id, stratum: classifyCuratedNode(n, sp), label: areaLabel(n.data.title), path: n.path,
      pins: [...new Set((n.data.pins ?? []).map((p) => p.pin).filter((p): p is string => typeof p === "string"))],
      where, existing: [...(by.get(id) ?? [])].sort(),
    };
    // Keep the adjusted score for pickArea without changing the serialized Area shape.
    Object.defineProperty(area, "score", { value: utilityScore(area), enumerable: false });
    out.push(area);
  }
  return out.sort((a, b) => areaScore(a) - areaScore(b) || a.existing.length - b.existing.length || a.id.localeCompare(b.id));
}

/** The adjusted score recorded by rankAreas; older hand-built Area values fall back to the raw count. */
function areaScore(a: Area): number {
  return a.score ?? a.existing.length;
}

/**
 * One part for a new sourcing task: at random among the `poolSize` least explored parts not in `exclude` (every part
 * that ties with the last of them is in the draw too), so tasks opened together land on different parts.
 * When `stratumWeights` is configured, selects an available stratum proportionally to its mission weight first and draws
 * among the `poolSize` least explored parts within that stratum (gracefully falling back when a stratum is exhausted).
 */
export function pickArea(
  ranked: Area[],
  exclude: ReadonlySet<string>,
  poolSize: number,
  random: () => number,
  stratumWeights?: Partial<Record<Stratum, number>>,
): Area | null {
  const cands = ranked.filter((a) => !exclude.has(a.id));
  if (cands.length === 0) return null;
  let scoped = cands;
  let u = Math.min(0.999999999, Math.max(0, random()));
  if (stratumWeights && Object.keys(stratumWeights).length > 0) {
    const byStratum = new Map<Stratum, Area[]>();
    for (const a of cands) {
      const s = a.stratum ?? classifyTargetIdStratum(a.id);
      const list = byStratum.get(s);
      if (list) list.push(a);
      else byStratum.set(s, [a]);
    }
    const weighted = STRATA
      .map((s) => ({ stratum: s, weight: stratumWeights[s] ?? 0, areas: byStratum.get(s) ?? [] }))
      .filter((x) => x.weight > 0 && x.areas.length > 0);
    if (weighted.length > 0) {
      const totalWeight = weighted.reduce((acc, x) => acc + x.weight, 0);
      const target = u * totalWeight;
      let acc = 0;
      for (const w of weighted) {
        const next = acc + w.weight;
        if (target < next || w === weighted[weighted.length - 1]) {
          scoped = w.areas;
          u = w.weight > 0 ? Math.min(0.999999999, Math.max(0, (target - acc) / w.weight)) : 0;
          break;
        }
        acc = next;
      }
    }
  }
  const cutoff = areaScore(scoped[Math.min(Math.max(1, poolSize), scoped.length) - 1] as Area);
  const pool = scoped.filter((a) => areaScore(a) <= cutoff);
  return pool[Math.min(pool.length - 1, Math.floor(u * pool.length))] as Area;
}

export const HOUR_MS = 3_600_000;

/** The end of one sourcing lease the per-person area cooldown looks at. */
export interface SourcingLeaseHistory {
  holder: number;
  subject: string;
  baseline: string;
  state: string;
  release_reason?: string | null;
  /** End time in milliseconds since the epoch, or null when unknown. */
  ended_at_ms?: number | null;
}

/**
 * Whether `lease` blocks `person` from the target `<area>#sourcing` scope on the same baseline at `nowMs`: a fulfilled
 * lease (batch complete or sourcing-done) or an already-reported release inside `per_person_area_cooldown_hours`.
 */
export function sourcingLeaseBlocksArea(
  pol: Pick<ReplenishPolicy, "per_person_area_cooldown_hours">,
  lease: SourcingLeaseHistory,
  person: number,
  targetSubject: string,
  targetBaseline: string,
  nowMs: number,
): boolean {
  const hours = pol.per_person_area_cooldown_hours;
  if (!Number.isFinite(hours) || hours <= 0) return false;
  if (lease.holder !== person || lease.subject !== targetSubject || lease.baseline !== targetBaseline) return false;
  const ended = lease.state === "fulfilled" || (lease.state === "released" && lease.release_reason === "already-reported");
  const at = lease.ended_at_ms;
  if (!ended || typeof at !== "number" || !Number.isFinite(at)) return false;
  return at + hours * HOUR_MS > nowMs;
}

/** Project identifiers a reader outside the project cannot resolve. They belong in `targets`, not in the sentence. */
const PROJECT_ID = /\b(?:FND|SPC|COD|CON|IMP|QST|PIN|PRF|TVS|ADP|TASK|LSE|REV|DEC|COV|LEAD|GRV|IMN|ASK|EXP)-[A-Za-z0-9][A-Za-z0-9-]*/;
const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;
export const SOURCED_TITLE_MIN_WORDS = 3;
export const SOURCED_QUESTION_MIN_WORDS = 8;

/**
 * What a program can check of the rule that a sourced question is a plain, self-contained sentence a SHRINCS
 * implementer can read with no knowledge of this project: no project identifiers in the title or the question, a
 * title of a few words, and a question of at least a short sentence that asks something. Returns the reason it
 * fails, or null. Whether the question is a good one is for the people who answer it.
 */
export function plainQuestionIssue(title: string, question: string): string | null {
  const id = PROJECT_ID.exec(title) ?? PROJECT_ID.exec(question);
  if (id) return `project identifier ${id[0]} in the text: name the document, file or function the way its reader would and put record IDs in targets`;
  if (words(title) < SOURCED_TITLE_MIN_WORDS) return `title: at least ${SOURCED_TITLE_MIN_WORDS} words that say what the question is about`;
  if (words(question) < SOURCED_QUESTION_MIN_WORDS) return `question: a full sentence of at least ${SOURCED_QUESTION_MIN_WORDS} words`;
  if (!question.includes("?")) return "question: ask one question, ending in a question mark";
  return null;
}

/**
 * Centipoints for the questions one lease brought under a sourcing task. `full` (`policy/points.yaml`
 * `question_batch_full`) is the amount for a whole batch of `perTask` questions accepted as new. Fewer are paid pro
 * rata, rounded down per question, never more than `full`. Duplicates and refused questions are not counted here.
 */
export function batchPay(full: number, perTask: number, accepted: number): number {
  if (!(full > 0) || !(perTask > 0) || !(accepted > 0)) return 0;
  if (accepted >= perTask) return Math.floor(full);
  return Math.min(Math.floor(full), accepted * Math.floor(full / perTask));
}
