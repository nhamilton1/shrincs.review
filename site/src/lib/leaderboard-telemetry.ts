// Pure ledger telemetry helpers for leaderboard Joined date, Points Velocity, and Findings / Reviews / Nulls split.
// Kept separate from data.ts so unit tests can verify edge cases without loading the full content repo.
import { isReversalEvent, type SnapshotLedgerEntry } from "@shrincs/checker";

/** Qualification floor so a single lucky hour cannot top velocity: 24h elapsed since first credit OR 10 credited items. */
export const VELOCITY_MIN_HOURS = 24;
export const VELOCITY_MIN_ITEMS = 10;
/** Minimum effective denominator (6 hours = 0.25 days) once qualified by >= 10 items, so 12h sprints stand out sharply without minute-scale division spikes. */
export const VELOCITY_FLOOR_DAYS_BY_ITEMS = 0.25;

/** Regular leaderboard tracks and the ledger events that belong to each. */
export const TRACKS = {
  findings: { label: "Findings", events: ["finding-accepted", "finding-refuted", "finding-duplicate-spam", "lead-produced-finding"] },
  reviews: {
    label: "Reviews and refutations",
    events: ["review-matched", "review-mismatched", "object-review-matched", "object-review-mismatched", "refutation-correct", "failed-refutation-accepted"],
  },
  proofs: { label: "Proofs", events: ["proof-accepted", "proof-recheck-accepted"] },
  crosstest: { label: "Cross-testing", events: ["vectors-accepted", "adapter-accepted", "model-accepted"] },
  knowledge: {
    label: "Knowledge and explainer",
    events: ["graph-accepted", "explainer-approved", "web-digest-accepted", "web-topic-accepted", "breadth-bonus", "null-result-accepted", "guardrail-release"],
  },
  // ADRs 0033 and 0039 give the asker credit. Its ledger subject is the resulting finding.
  questions: { label: "Questions", events: ["answer-accepted", "question-promoted", "question-batch", "follow-up-credit"] },
} as const;
export type TrackKey = keyof typeof TRACKS;

/** The regular Overall track for a ledger event, or null when it sits outside every track (shown as Other). */
export function classifyTrackEvent(event: string, subject: string): TrackKey | null {
  if (isReversalEvent(event)) return null;
  if (event === "object-rejected") return /^(TVS|ADP)-/.test(subject) ? "crosstest" : "knowledge";
  for (const [k, v] of Object.entries(TRACKS)) if ((v.events as readonly string[]).includes(event)) return k as TrackKey;
  return subject.startsWith("FND-") ? "findings" : null;
}

/** Start of the rolling leaderboard window ending at nowMs; all time has no lower bound. */
export function rollingWindowSinceMs(nowMs: number, days: number | null): number {
  return days === null ? -Infinity : nowMs - days * 86_400_000;
}

/** Whether a ledger timestamp falls inside the inclusive rolling window [sinceMs, nowMs]. */
export function isInRollingWindow(atMs: number, nowMs: number, days: number | null): boolean {
  return atMs >= rollingWindowSinceMs(nowMs, days) && atMs <= nowMs;
}

/** Whether a ledger timestamp falls inside the fixed half-open prize week [startMs, endMs). */
export function isInPrizeWindow(atMs: number, startMs: number, endMs: number): boolean {
  return atMs >= startMs && atMs < endMs;
}

export interface WorkSplit {
  totalCp: number;
  findingsCp: number;
  reviewsCp: number;
  nullsCp: number;
  otherCp: number;
  /** Net points excluding null-result events (findings + reviews + proofs/vectors/knowledge/questions/breadth). */
  substantiveCp: number;
}

export interface ComputedVelocity {
  joinedAt: string | null;
  joinedDate: string | null;
  activeHours: number;
  activeSpanLabel: string;
  creditedItems: number;
  velocityQualified: boolean;
  velocityCpPerDay: number | null;
}

const FINDING_SPLIT_EVENTS = new Set([
  "finding-accepted",
  "finding-refuted",
  "finding-duplicate-spam",
  "lead-produced-finding",
  "misalignment-promoted",
  "misalignment-finding-origin-credit",
]);
const REVIEW_SPLIT_EVENTS = new Set([
  "review-matched",
  "review-mismatched",
  "object-review-matched",
  "object-review-mismatched",
  "refutation-correct",
  "failed-refutation-accepted",
  "graveyard-mission-check",
]);
const NULL_SPLIT_EVENTS = new Set([
  "null-result-accepted",
  "guardrail-release",
  "misalignment-origin-bonus",
]);

export function resolveRootEntry(
  seq: number,
  bySeq: ReadonlyMap<number, SnapshotLedgerEntry>,
): SnapshotLedgerEntry | undefined {
  let cur = bySeq.get(seq);
  const seen = new Set<number>();
  while (cur && isReversalEvent(cur.event) && cur.reverses !== null && cur.reverses !== undefined && !seen.has(cur.seq)) {
    seen.add(cur.seq);
    cur = bySeq.get(cur.reverses);
  }
  return cur;
}

export function classifySplitBucket(
  seq: number,
  bySeq: ReadonlyMap<number, SnapshotLedgerEntry>,
): "findings" | "reviews" | "nulls" | "other" {
  const orig = resolveRootEntry(seq, bySeq);
  if (!orig) return "other";
  if (FINDING_SPLIT_EVENTS.has(orig.event)) return "findings";
  if (REVIEW_SPLIT_EVENTS.has(orig.event)) return "reviews";
  if (NULL_SPLIT_EVENTS.has(orig.event)) return "nulls";
  if (orig.event === "object-rejected" && orig.subject.startsWith("GRV-")) return "nulls";
  return "other";
}

export function formatActiveSpan(hours: number): string {
  if (!Number.isFinite(hours) || hours < 1) return "<1h";
  if (hours < 48) return `${Math.max(1, Math.round(hours))}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

export function computePersonVelocity(
  entries: readonly SnapshotLedgerEntry[],
  bySeq: ReadonlyMap<number, SnapshotLedgerEntry>,
  nowMs: number,
): ComputedVelocity {
  let firstCreditAt: string | null = null;
  let firstAnyAt: string | null = null;
  let totalCp = 0;
  const itemNet = new Map<string, number>();

  for (const e of entries) {
    totalCp += e.centipoints;
    if (firstAnyAt === null || e.at < firstAnyAt) firstAnyAt = e.at;
    if (e.centipoints > 0 && !isReversalEvent(e.event)) {
      if (firstCreditAt === null || e.at < firstCreditAt) firstCreditAt = e.at;
    }
    const orig = resolveRootEntry(e.seq, bySeq) ?? e;
    const key = `${orig.event}|${orig.subject}`;
    itemNet.set(key, (itemNet.get(key) ?? 0) + e.centipoints);
  }

  const joinedAt = firstCreditAt ?? firstAnyAt;
  const joinedDate = joinedAt ? joinedAt.slice(0, 10) : null;
  const joinedMs = joinedAt ? Date.parse(joinedAt) : NaN;
  const activeHours = Number.isFinite(joinedMs) ? Math.max(0, (nowMs - joinedMs) / 3_600_000) : 0;
  let creditedItems = 0;
  for (const net of itemNet.values()) if (net > 0) creditedItems += 1;

  const velocityQualified = joinedAt !== null && (activeHours >= VELOCITY_MIN_HOURS || creditedItems >= VELOCITY_MIN_ITEMS);
  const effectiveDays = creditedItems >= VELOCITY_MIN_ITEMS
    ? Math.max(VELOCITY_FLOOR_DAYS_BY_ITEMS, activeHours / 24)
    : Math.max(1, activeHours / 24);
  const velocityCpPerDay = velocityQualified ? Math.round(totalCp / effectiveDays) : null;

  return {
    joinedAt,
    joinedDate,
    activeHours,
    activeSpanLabel: joinedAt ? formatActiveSpan(activeHours) : "—",
    creditedItems,
    velocityQualified,
    velocityCpPerDay,
  };
}

export function computeWorkSplit(
  entries: readonly SnapshotLedgerEntry[],
  bySeq: ReadonlyMap<number, SnapshotLedgerEntry>,
  sinceMs = -Infinity,
): WorkSplit {
  let totalCp = 0;
  let findingsCp = 0;
  let reviewsCp = 0;
  let nullsCp = 0;
  let otherCp = 0;
  for (const e of entries) {
    if (Date.parse(e.at) < sinceMs) continue;
    totalCp += e.centipoints;
    const b = classifySplitBucket(e.seq, bySeq);
    if (b === "findings") findingsCp += e.centipoints;
    else if (b === "reviews") reviewsCp += e.centipoints;
    else if (b === "nulls") nullsCp += e.centipoints;
    else otherCp += e.centipoints;
  }
  return {
    totalCp,
    findingsCp,
    reviewsCp,
    nullsCp,
    otherCp,
    substantiveCp: findingsCp + reviewsCp + otherCp,
  };
}
