// Points (01 §9.1–9.3, REQ-901–909, policy/points.yaml). Pure: outcomes in, ledger entry drafts out.
// All amounts are integer centipoints. The API assigns seq/time and appends; nothing is edited (REQ-903).
import { acceptanceInstant, classifyReviews, deriveFinding, deriveNodeStatus, isAmnestyPromotedGraveyard, nodeAcceptedAt, nodeDecisionOutcome, supersessions, type CountedReview, type DeriveContext, type FindingOutcome } from "./derive.ts";
import { activeTrustedReporter, bugCreditSubject } from "./governance.ts";
import {
  buildLocusIndex,
  classifyRecordMission,
  hasShrincsUpgradeNexus,
  strataPolicy,
  type LocusIndex,
  type MissionClassification,
} from "./knowledge-web.ts";
import {
  GHSA_ID_RE,
  SEVERITIES,
  STRATA,
  type BugCreditEntry,
  type CommonFrontMatter,
  type FindingBundle,
  type FindingFrontMatter,
  type Link,
  type MissionTier,
  type PinRef,
  type PointsPolicy,
  type RecordFile,
  type RepoContent,
  type DecisionFrontMatter,
  type ReviewFrontMatter,
  type Severity,
  type Stratum,
  type TrustedReporter,
} from "./model.ts";

export type { PointsPolicy } from "./model.ts";

export interface LedgerDraft {
  person: number;
  centipoints: number;
  event: string;
  subject: string;
  policy_version: string;
  note?: string;
}

/** Facts from the ledger history the pure rule needs (REQ-909, §9.2 duplicates and daily caps). */
export interface PointsHistory {
  /** Paid reviews by `reviewer` on `author`'s submissions in the last 30 days, before this computation. */
  pairPaid?: (reviewer: number, author: number) => number;
  /** Maintainer-recorded identity link or one-way review exclusion (REQ-593) between two people. */
  linked?: (a: number, b: number) => boolean;
  /** Prior non-corroborating duplicates by this person in the last 30 days. */
  duplicates30d?: (person: number) => number;
  /** Graph points already posted to this person on this UTC day. */
  graphPointsToday?: (person: number, day: string) => number;
  /** Answer points already posted to this person on this UTC day. */
  answerPointsToday?: (person: number, day: string) => number;
}

/** Round half to even (banker's rounding) to an integer. */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

/** Exact decimal remainders as integers, or null when inputs are outside the checked range. */
function decimalRemainders(total: number, weights: number[]): bigint[] | null {
  if (!Number.isSafeInteger(total)) return null;
  const decimals: { digits: bigint; places: number }[] = [];
  for (const weight of weights) {
    if (!Number.isFinite(weight) || weight < 0) return null;
    const [mantissa = "0", exp = "0"] = String(weight).split("e");
    const [whole = "0", fraction = ""] = mantissa.split(".");
    decimals.push({ digits: BigInt(whole + fraction), places: fraction.length - Number(exp) });
  }
  const scale = decimals.reduce((n, w) => (w.digits === 0n ? n : Math.max(n, w.places)), 0);
  if (decimals.some((w) => w.digits !== 0n && scale - w.places > 38)) return null;
  const max = (1n << 127n) - 1n;
  const units = decimals.map((w) => (w.digits === 0n ? 0n : w.digits * 10n ** BigInt(scale - w.places)));
  const denom = units.reduce((a, b) => a + b, 0n);
  const magnitude = BigInt(Math.abs(total));
  if (denom <= 0n || denom > max || units.some((unit) => unit < 0n || unit * magnitude > max)) return null;
  return units.map((unit) => (unit * magnitude) % denom);
}

/**
 * Split an integer total by weights. Each share is rounded half-even; any residue from rounding is then
 * assigned ±1 centipoint at a time by largest remainder (ties: earlier index), so the parts always sum
 * exactly to the total (REQ-906: a split never raises the total). ADR-1004. Zero-weight shares get 0, and
 * a non-negative total never gives a share a negative part.
 */
export function splitHalfEven(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0 || sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const parts = raw.map(roundHalfEven);
  let diff = total - parts.reduce((a, b) => a + b, 0);
  if (diff === 0) return parts.map((p) => (p === 0 ? 0 : p));
  // Compare written decimal remainders as integers. Equivalent decimal weights can
  // have unequal binary fractions after multiplication (e.g. 75 × 0.18 and 75 × 0.82).
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) }));
  const exact = decimalRemainders(total, weights);
  if (exact) {
    // Order residuals by the magnitude of the total so negative splits mirror positive ones, including
    // integral shares whose remainder is zero.
    const descending = (total >= 0 ? diff : -diff) > 0;
    order.sort((a, b) => {
      const ra = exact[a.i] ?? 0n;
      const rb = exact[b.i] ?? 0n;
      return ra === rb ? a.i - b.i : (ra < rb ? -1 : 1) * (descending ? -1 : 1);
    });
  } else {
    order.sort((a, b) => (diff > 0 ? b.rem - a.rem : a.rem - b.rem) || a.i - b.i);
  }
  for (let k = 0; diff !== 0 && k < order.length * 2; k++) {
    const idx = order[k % order.length]?.i ?? 0;
    if (!((weights[idx] ?? 0) > 0)) continue;
    if ((diff < 0 && total >= 0 && (parts[idx] ?? 0) <= 0)
      || (diff > 0 && total < 0 && (parts[idx] ?? 0) >= 0)) continue;
    const step = diff > 0 ? 1 : -1;
    parts[idx] = (parts[idx] ?? 0) + step;
    diff -= step;
  }
  return parts.map((p) => (p === 0 ? 0 : p));
}

const WINDOW_30D_MS = 30 * 86_400_000;

/** Finder shares from co_finder_shares (REQ-907) or equal. Falls back to equal shares if weights degenerate to <= 0. */
export function finderShares(bundle: FindingBundle): { person: number; weight: number }[] {
  const f = bundle.finding.data;
  const authors = f.authors ?? [];
  const shares = f.co_finder_shares;
  if (!shares) return authors.map((a) => ({ person: a, weight: 1 }));
  const weighted = authors.map((a) => {
    const w = shares[String(a)];
    return { person: a, weight: typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 0 };
  });
  const sum = weighted.reduce((acc, x) => acc + x.weight, 0);
  return sum > 0 ? weighted : authors.map((a) => ({ person: a, weight: 1 }));
}

/** Mission-tier priority multiplier from `policy/points.yaml` (1.0 when `mission_multipliers` is absent). */
export function missionMultiplier(pp: Partial<PointsPolicy>, tier: MissionTier): number {
  const m = pp.mission_multipliers?.[tier];
  return typeof m === "number" && Number.isFinite(m) && m > 0 ? m : 1;
}

const SEV_RANK: Record<Severity, number> = Object.fromEntries(SEVERITIES.map((s, i) => [s, i])) as Record<Severity, number>;

const UPGRADE_STATE_ANCHOR_RE = /^(CON-bitcoin-state-reuse|CON-state-counter|CON-stateful-hbs|CON-p2mr-tripwire|CON-checksigmux|SPC-on-managing-state|SPC-statefulness-safety|SPC-docs-state-md)$/;

/**
 * Whether an accepted finding directly addresses a Bitcoin SHRINCS upgrade blocker:
 * 1. Spec-vs-Core or consensus ambiguity/discrepancy inside the Core security perimeter;
 * 2. Bitcoin Core P2P/block-propagation, network resource/DoS bounds, or Core reference wallet resilience;
 * 3. Consensus block-validation / Tripwire / CHECKSIGMUX integration hazards;
 * 4. Stateful FXMSS counter/backup/recovery or PSBT state-reuse security hazards.
 */
export function isUpgradeHazardFinding(
  f: Pick<FindingFrontMatter, "finding_type" | "targets"> &
    Partial<Pick<FindingFrontMatter, "links" | "pins" | "title" | "summary" | "claim">>,
  verifiedSeverity: Severity,
  cls: Pick<MissionClassification, "stratum" | "sublayer" | "missionTier">,
  pp: Partial<PointsPolicy>,
): boolean {
  if (cls.missionTier === "deprioritized") return false;
  const cfg = pp.upgrade_hazard_bonus;
  if (!cfg || typeof cfg.multiplier !== "number" || cfg.multiplier <= 1) return false;
  const minSev = cfg.min_severity ?? "medium";
  if ((SEV_RANK[verifiedSeverity] ?? 0) < (SEV_RANK[minSev] ?? 2)) return false;

  const isCorePerimeter = cls.stratum === "core-protocol" || cls.stratum === "core-consensus" || cls.stratum === "core-node";
  if (isCorePerimeter && (f.finding_type === "discrepancy" || f.finding_type === "ambiguity")) return true;
  if (cls.stratum === "core-node") {
    if (cls.sublayer === "node-resource-monitoring") return true;
    if (
      cls.sublayer === "node-reference-wallet" &&
      hasShrincsUpgradeNexus({
        title: f.title,
        summary: f.summary,
        claim: f.claim,
        targets: f.targets,
        pins: f.pins,
      })
    ) {
      return true;
    }
  }
  if (cls.stratum === "core-consensus" && (cls.sublayer === "consensus-validation" || cls.sublayer === "consensus-csm")) {
    return true;
  }
  const targetRefs = f.targets ?? [];
  if (targetRefs.some((r) => UPGRADE_STATE_ANCHOR_RE.test(r))) return true;
  const pinPaths = (f.pins ?? []).map((p) => `${p.path ?? ""} ${p.symbol ?? ""}`);
  if (
    cls.missionTier === "core-libraries" &&
    (targetRefs.some((r) => /(-state|-counter|-psbt|-recovery|-file-store)/.test(r)) ||
      pinPaths.some((p) => /(^|[/_:-])(state|counter|recovery|file[_-]?store)([./_:\s-]|$)/i.test(p)))
  ) {
    return true;
  }
  return false;
}

/** Frontier-first base centipoints for an accepted null-result given `priorOnTarget` earlier holds on the same anchor. */
export function nullResultBaseAmount(priorOnTarget: number, pp: PointsPolicy): number {
  const tiers = pp.null_result_target_decay;
  if (!Array.isArray(tiers) || tiers.length === 0) return pp.null_result_accepted;
  for (const t of tiers) {
    if (t.max_prior === null || priorOnTarget < t.max_prior) return t.centipoints;
  }
  return tiers[tiers.length - 1]?.centipoints ?? pp.null_result_accepted;
}

/** Per-author, per-anchor-target multiplier on accepted `informational` and `low` findings (`points-9`). */
export function lowFindingDecayMultiplier(priorOnTarget: number, pp: Partial<PointsPolicy>): number {
  const tiers = pp.low_finding_target_decay;
  if (!Array.isArray(tiers) || tiers.length === 0) return 1;
  for (const t of tiers) {
    if (t.max_prior === null || priorOnTarget < t.max_prior) return t.multiplier;
  }
  return tiers[tiers.length - 1]?.multiplier ?? 1;
}

export interface FindingPointsOptions {
  ctx: Pick<DeriveContext, "people"> & { policy?: DeriveContext["policy"] };
  history?: PointsHistory;
  /** When this finding is a duplicate: the canonical finding's receipt time, for the 24 h corroboration window. */
  canonicalReceivedAt?: string;
  /** Optional repo or precomputed locus index for mission-tier attribution. */
  repo?: RepoContent;
  locusIndex?: LocusIndex;
  /** Shared per-(author|anchorTarget) counter of prior accepted informational/low findings (`points-9`). */
  priorLowByAuthorAnchor?: Map<string, number>;
  /** Shared sliding 30-day `(reviewer|author)` payout timestamps (`points-10`). */
  paidTimestamps?: Map<string, number[]>;
}


interface ReviewPayoutCandidate {
  at: number;
  subject: string;
  review: string;
  reviewer: number;
  authors: number[];
  linked: boolean;
  event: string;
  draft?: LedgerDraft;
}

interface PairCapStore {
  inCall: Map<string, number>;
  timestamps?: Map<string, number[]>;
}

interface PairCapSnapshot {
  paidInCall?: [string, number][];
  paidTimestamps?: [string, number[]][];
}

interface HistorySnapshot {
  pairPaid: [number, number, number][];
  linked: [number, number, boolean][];
}

interface ScopedReviewPairPlan {
  explicitPaidInCall?: Map<string, number>;
  explicitPaidTimestamps?: Map<string, number[]>;
  pairCap: number;
  history: HistorySnapshot;
  paidSnapshot: PairCapSnapshot;
  objectCandidates: ReviewPayoutCandidate[];
  objectAdmitted: boolean[];
  applied: boolean;
}

const reviewPairPlansByPaid = new WeakMap<object, ScopedReviewPairPlan>();
const reviewPairPlansByTimestamps = new WeakMap<object, ScopedReviewPairPlan>();

function snapshotExplicitPaid(paidInCall?: Map<string, number>, paidTimestamps?: Map<string, number[]>): PairCapSnapshot {
  return {
    ...(paidInCall ? { paidInCall: [...paidInCall.entries()] } : {}),
    ...(paidTimestamps
      ? { paidTimestamps: [...paidTimestamps].map(([key, list]): [string, number[]] => [key, [...list]]) }
      : {}),
  };
}

function samePairCapSnapshot(a: PairCapSnapshot, b: PairCapSnapshot): boolean {
  if ((a.paidInCall === undefined) !== (b.paidInCall === undefined)) return false;
  if ((a.paidTimestamps === undefined) !== (b.paidTimestamps === undefined)) return false;
  if (a.paidInCall && b.paidInCall) {
    if (a.paidInCall.length !== b.paidInCall.length) return false;
    const expected = new Map(b.paidInCall);
    for (const [key, count] of a.paidInCall) {
      const previous = expected.get(key);
      if (previous === undefined || !sameNumber(previous, count)) return false;
    }
  }
  if (a.paidTimestamps && b.paidTimestamps) {
    if (a.paidTimestamps.length !== b.paidTimestamps.length) return false;
    const expected = new Map(b.paidTimestamps);
    for (const [key, list] of a.paidTimestamps) {
      const other = expected.get(key);
      if (!other || other.length !== list.length || list.some((t, i) => !sameNumber(t, other[i]!))) return false;
    }
  }
  return true;
}

function snapshotHistory(history: PointsHistory, candidates: ReviewPayoutCandidate[]): HistorySnapshot {
  const pairPaid: [number, number, number][] = [];
  const linked: [number, number, boolean][] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    for (const author of targetAuthorsOf(cand.authors)) {
      const key = `${cand.reviewer}|${author}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairPaid.push([cand.reviewer, author, history.pairPaid?.(cand.reviewer, author) ?? 0]);
      linked.push([cand.reviewer, author, history.linked?.(cand.reviewer, author) === true]);
    }
  }
  return { pairPaid, linked };
}

function sameHistorySnapshot(history: PointsHistory, snapshot: HistorySnapshot): boolean {
  return snapshot.pairPaid.every(([reviewer, author, prior]) => sameNumber(history.pairPaid?.(reviewer, author) ?? 0, prior))
    && snapshot.linked.every(([reviewer, author, isLinked]) => (history.linked?.(reviewer, author) === true) === isLinked);
}

function getReviewPairPlan(
  explicitPaidInCall?: Map<string, number>,
  explicitPaidTimestamps?: Map<string, number[]>,
): ScopedReviewPairPlan | undefined {
  const plans = new Set<ScopedReviewPairPlan>();
  if (explicitPaidInCall) {
    const byPaid = reviewPairPlansByPaid.get(explicitPaidInCall);
    if (byPaid) plans.add(byPaid);
  }
  if (explicitPaidTimestamps) {
    const byTimestamps = reviewPairPlansByTimestamps.get(explicitPaidTimestamps);
    if (byTimestamps) plans.add(byTimestamps);
  }
  if (plans.size > 1) throw new Error("review pair cap plan scope mismatch");
  const plan = plans.values().next().value;
  if (plan && (plan.explicitPaidInCall !== explicitPaidInCall || plan.explicitPaidTimestamps !== explicitPaidTimestamps)) {
    throw new Error("review pair cap plan scope mismatch");
  }
  return plan;
}

function setReviewPairPlan(plan: ScopedReviewPairPlan): void {
  if (plan.explicitPaidInCall) reviewPairPlansByPaid.set(plan.explicitPaidInCall, plan);
  if (plan.explicitPaidTimestamps) reviewPairPlansByTimestamps.set(plan.explicitPaidTimestamps, plan);
}

function clearReviewPairPlan(explicitPaidInCall?: Map<string, number>, explicitPaidTimestamps?: Map<string, number[]>): void {
  const byPaid = explicitPaidInCall ? reviewPairPlansByPaid.get(explicitPaidInCall) : undefined;
  const byTimestamps = explicitPaidTimestamps ? reviewPairPlansByTimestamps.get(explicitPaidTimestamps) : undefined;
  for (const plan of [byPaid, byTimestamps]) {
    if (!plan) continue;
    if (plan.explicitPaidInCall) reviewPairPlansByPaid.delete(plan.explicitPaidInCall);
    if (plan.explicitPaidTimestamps) reviewPairPlansByTimestamps.delete(plan.explicitPaidTimestamps);
  }
  if (explicitPaidInCall) reviewPairPlansByPaid.delete(explicitPaidInCall);
  if (explicitPaidTimestamps) reviewPairPlansByTimestamps.delete(explicitPaidTimestamps);
}

type FindingPayoutSlot = { kind: "draft"; draft: LedgerDraft } | { kind: "review"; index: number };

/** Chronological pair-cap order: (atMs, subject, reviewId, reviewer), with invalid dates last. */
function compareReviewCandidates(a: ReviewPayoutCandidate, b: ReviewPayoutCandidate): number {
  const af = Number.isFinite(a.at);
  const bf = Number.isFinite(b.at);
  if (af !== bf) return af ? -1 : 1;
  if (af && a.at !== b.at) return a.at - b.at;
  return a.subject.localeCompare(b.subject)
    || a.review.localeCompare(b.review)
    || a.reviewer - b.reviewer
    || a.event.localeCompare(b.event);
}

function sameNumber(a: number, b: number): boolean {
  return Object.is(a, b) || (Number.isNaN(a) && Number.isNaN(b));
}

/** A zero-pay review row is not emitted and must not consume a paid pair-cap slot. */
function isPayableReviewCandidate(cand: ReviewPayoutCandidate): boolean {
  return cand.draft !== undefined && cand.draft.centipoints !== 0;
}

function sameReviewCandidate(a: ReviewPayoutCandidate, b: ReviewPayoutCandidate): boolean {
  if (a.subject !== b.subject || a.review !== b.review || a.reviewer !== b.reviewer || a.linked !== b.linked || a.event !== b.event) {
    return false;
  }
  if (!sameNumber(a.at, b.at)) return false;
  if (a.authors.length !== b.authors.length || a.authors.some((x, i) => x !== b.authors[i])) return false;
  const da = a.draft;
  const db = b.draft;
  if (da === undefined || db === undefined) return da === db;
  return da.person === db.person && sameNumber(da.centipoints, db.centipoints) && da.event === db.event
    && da.subject === db.subject && da.policy_version === db.policy_version && da.note === db.note;
}

function targetAuthorsOf(authors: number[]): number[] {
  return authors.length > 0 ? authors : [0];
}

function recordPairPayout(store: PairCapStore, cand: ReviewPayoutCandidate): void {
  for (const author of targetAuthorsOf(cand.authors)) {
    const key = `${cand.reviewer}|${author}`;
    store.inCall.set(key, (store.inCall.get(key) ?? 0) + 1);
    if (store.timestamps && Number.isFinite(cand.at)) {
      const list = store.timestamps.get(key);
      if (list) list.push(cand.at);
      else store.timestamps.set(key, [cand.at]);
    }
  }
}

function admitReviewCandidate(store: PairCapStore, history: PointsHistory, cand: ReviewPayoutCandidate, pairCap: number): boolean {
  if (cand.linked) return false;
  for (const author of targetAuthorsOf(cand.authors)) {
    const key = `${cand.reviewer}|${author}`;
    let inCallCount = store.inCall.get(key) ?? 0;
    if (store.timestamps && Number.isFinite(cand.at)) {
      const tsList = store.timestamps.get(key) ?? [];
      const preSeeded = Math.max(0, inCallCount - tsList.length);
      inCallCount = preSeeded + tsList.filter((t) => cand.at - t >= 0 && cand.at - t <= WINDOW_30D_MS).length;
    }
    const prior = (history.pairPaid?.(cand.reviewer, author) ?? 0) + inCallCount;
    if (prior >= pairCap) return false;
  }
  recordPairPayout(store, cand);
  return true;
}

function clonePairCapStore(store: PairCapStore): PairCapStore {
  return {
    inCall: new Map(store.inCall),
    ...(store.timestamps ? { timestamps: new Map([...store.timestamps].map(([key, list]) => [key, [...list]] as const)) } : {}),
  };
}

function admitReviewCandidates(candidates: ReviewPayoutCandidate[], store: PairCapStore, history: PointsHistory, pairCap: number): boolean[] {
  const order = candidates.map((_, i) => i).sort((a, b) => compareReviewCandidates(candidates[a]!, candidates[b]!));
  const admitted = Array.from({ length: candidates.length }, () => false);
  for (const index of order) {
    const cand = candidates[index]!;
    if (!isPayableReviewCandidate(cand)) continue;
    admitted[index] = admitReviewCandidate(store, history, cand, pairCap);
  }
  return admitted;
}

function materializeFindingSlots(slots: FindingPayoutSlot[], candidates: ReviewPayoutCandidate[], admitted: boolean[]): LedgerDraft[] {
  const out: LedgerDraft[] = [];
  for (const slot of slots) {
    if (slot.kind === "draft") {
      out.push(slot.draft);
      continue;
    }
    if (!admitted[slot.index]) continue;
    const draft = candidates[slot.index]?.draft;
    if (draft) out.push(draft);
  }
  return out;
}

function collectFindingPayoutSlots(
  bundle: FindingBundle,
  outcome: FindingOutcome,
  pp: PointsPolicy,
  opts: FindingPointsOptions,
  candidates: ReviewPayoutCandidate[],
): FindingPayoutSlot[] {
  const f = bundle.finding.data;
  const v = pp.version;
  const slots: FindingPayoutSlot[] = [];
  const authors = f.authors ?? [];
  const shares = finderShares(bundle);
  const sp = strataPolicy(opts.ctx.policy);
  const locus = opts.locusIndex ?? (opts.repo ? buildLocusIndex(opts.repo, sp) : undefined);
  const cls = classifyRecordMission(
    {
      id: f.id,
      targets: f.targets,
      pins: f.pins,
      links: f.links,
      findingType: f.finding_type,
      subject: f.task && f.task.startsWith("TASK-") ? f.task : undefined,
      title: f.title,
      summary: f.summary,
      claim: f.claim,
    },
    locus,
    sp,
    pp,
  );
  const mMult = missionMultiplier(pp, cls.missionTier);

  const reviewCreatedById = new Map<string, string>();
  for (const r of bundle.reviews) {
    if (typeof r.data.id === "string" && typeof r.data.created === "string") {
      reviewCreatedById.set(r.data.id, r.data.created);
    }
  }
  const h = opts.history ?? {};
  const isLinked = (reviewer: number) => {
    return authors.some((a) => h.linked?.(reviewer, a) === true);
  };
  const addReview = (r: CountedReview, event: string, draft: LedgerDraft | undefined): number => {
    const atIso = (r.id ? reviewCreatedById.get(r.id) : undefined) ?? f.created;
    const atMs = typeof atIso === "string" ? Date.parse(atIso) : NaN;
    const index = candidates.length;
    candidates.push({
      at: atMs,
      subject: String(f.id),
      review: String(r.id ?? ""),
      reviewer: r.reviewer,
      authors,
      linked: isLinked(r.reviewer),
      event,
      ...(draft ? { draft } : {}),
    });
    return index;
  };
  const pushDraft = (draft: LedgerDraft) => slots.push({ kind: "draft", draft });
  const pushReview = (r: CountedReview, event: string, draft: LedgerDraft | undefined) => slots.push({ kind: "review", index: addReview(r, event, draft) });
  const counted = outcome.reviews.filter((r) => r.counted);
  const supporters = counted.filter((x) => x.verdict === "valid" || x.verdict === "valid-narrower");
  const refuters = counted.filter((r) => r.verdict === "invalid" || r.verdict === "not-reproducible" || r.verdict === "out-of-scope" || r.verdict === "trivial");

  // Only low and informational claims close without a penalty: a trivial observation claimed at medium or above is an
  // overclaim and settles like any other refutation.
  const trivialIsFree = outcome.refutation_kind === "trivial" && (f.claimed_severity === "informational" || f.claimed_severity === "low");

  const trivialRefutation = () => {
    // Non-punitive closure for non-actionable nits: 0 finder penalty, flat pair-capped review-matched pay for trivial voters.
    const pay = pp.review_matched_trivial ?? 50;
    if (pay <= 0) return;
    for (const r of counted.filter((x) => x.verdict === "trivial")) {
      pushReview(r, "review-matched", { person: r.reviewer, centipoints: pay, event: "review-matched", subject: f.id, policy_version: v, note: r.id });
    }
  };

  const refutation = (claimed: Severity) => {
    const refScale = pp.scale_refutation_penalty_by_mission ? Math.max(1, mMult) : 1;
    const penalty = roundHalfEven(pp.finding_refuted[claimed] * refScale);
    // The submitter carries the penalty (authors[0], which the gate ties to the PR author). Co-authors are listed by
    // the submitter without their consent, so splitting by co_finder_shares would let a finder hand the whole
    // penalty to someone else.
    const submitter = f.authors?.[0];
    if (submitter !== undefined && penalty !== 0) {
      pushDraft({ person: submitter, centipoints: penalty, event: "finding-refuted", subject: f.id, policy_version: v });
    }
    const wrongAcceptPenalty = pp.review_mismatched_accept?.[claimed] ?? 0;
    let wrongAcceptTotal = 0;
    if (wrongAcceptPenalty < 0) {
      for (const r of supporters) {
        pushDraft({ person: r.reviewer, centipoints: wrongAcceptPenalty, event: "review-mismatched", subject: f.id, policy_version: v, note: r.id });
        wrongAcceptTotal += wrongAcceptPenalty;
      }
    }
    // Q(claimed): for non-accepted outcomes `quorum_needed` is the claimed level's quorum (plus any echo-review extra).
    // Core-perimeter refutations and overturned false "valid" rubber-stamps boost the refutation bounty pool while
    // remaining strictly bounded by |finder penalty| + |wrong-reviewer penalties| so total net sum stays <= 0.
    const perRefuter = roundHalfEven(pp.base_refute_rate[claimed] * Math.max(1, mMult));
    const overturnBonus = supporters.length > 0
      ? roundHalfEven((pp.fact_check_overturn_bonus?.[claimed] ?? 0) * Math.max(1, mMult))
      : 0;
    const maxZeroSumPool = Math.abs(penalty) + Math.abs(wrongAcceptTotal);
    const pool = Math.min(maxZeroSumPool, outcome.quorum_needed * perRefuter + supporters.length * overturnBonus);
    payEqual(refuters, pool, "refutation-correct");
  };
  const payEqual = (rs: CountedReview[], pool: number, event: string) => {
    if (rs.length === 0 || pool <= 0) return;
    const parts = splitHalfEven(pool, rs.map(() => 1));
    rs.forEach((r, i) => {
      const cp = parts[i] ?? 0;
      if (cp === 0) return;
      // Capped, linked or zero shares are simply not paid: the pool is never redistributed, so the sum stays ≤ 0.
      pushReview(r, event, { person: r.reviewer, centipoints: cp, event, subject: f.id, policy_version: v, note: r.id });
    });
  };

  switch (outcome.state) {
    case "accepted": {
      const s = outcome.verified_severity ?? f.claimed_severity;
      const sevGap = (SEV_RANK[f.claimed_severity] ?? 0) - (SEV_RANK[s] ?? 0);
      const rawHaircut = sevGap >= 2
        ? pp.overclaim_haircut
        : sevGap === 1
          ? pp.overclaim_one_tier_haircut
          : undefined;
      const haircut = typeof rawHaircut === "number" && rawHaircut > 0 && rawHaircut <= 1 ? rawHaircut : 1;
      const overclaimed = sevGap >= 2 || (sevGap === 1 && haircut < 1);
      const hazardMult = isUpgradeHazardFinding(f, s, cls, pp) ? (pp.upgrade_hazard_bonus?.multiplier ?? 1) : 1;
      const finderAward = roundHalfEven(pp.finding_accepted[s] * mMult * hazardMult * haircut);
      const baseReviewAward = roundHalfEven(pp.review_matched_accept[s] * mMult);
      const calibBonus = overclaimed && typeof pp.review_calibration_bonus === "number" && pp.review_calibration_bonus > 0
        ? roundHalfEven(pp.review_calibration_bonus * mMult)
        : 0;
      const isLowOrInfo = (SEV_RANK[s] ?? 0) <= SEV_RANK.low;
      const anchors = cls.anchorTargets.length > 0 ? cls.anchorTargets : [cls.anchorTarget];
      splitHalfEven(finderAward, shares.map((sh) => sh.weight)).forEach((baseCp, i) => {
        const person = shares[i]?.person;
        if (person === undefined || baseCp === 0) return;
        let cp = baseCp;
        if (isLowOrInfo && opts.priorLowByAuthorAnchor) {
          const priorMap = opts.priorLowByAuthorAnchor;
          const prior = Math.max(0, ...anchors.map((anc) => priorMap.get(`${person}|${anc}`) ?? 0));
          for (const anc of anchors) {
            const key = `${person}|${anc}`;
            priorMap.set(key, (priorMap.get(key) ?? 0) + 1);
          }
          cp = roundHalfEven(baseCp * lowFindingDecayMultiplier(prior, pp));
        }
        if (cp !== 0) pushDraft({ person, centipoints: cp, event: "finding-accepted", subject: f.id, policy_version: v });
      });
      if (supporters.length > 0) {
        const poolMult = typeof pp.accept_review_pool_max_multiples === "number" && pp.accept_review_pool_max_multiples > 0
          ? Math.min(supporters.length, pp.accept_review_pool_max_multiples)
          : supporters.length;
        const reviewShares = splitHalfEven(poolMult * baseReviewAward, supporters.map(() => 1));
        supporters.forEach((r, i) => {
          const calibrated = overclaimed && (r.verdict === "valid-narrower" || r.level === s);
          const reviewAward = (reviewShares[i] ?? 0) + (calibrated ? calibBonus : 0);
          if (reviewAward === 0) return;
          pushReview(r, "review-matched", { person: r.reviewer, centipoints: reviewAward, event: "review-matched", subject: f.id, policy_version: v, note: r.id });
        });
      }
      const wrongRefutePenalty = pp.review_mismatched_refute?.[s] ?? 0;
      if (wrongRefutePenalty < 0) {
        for (const r of refuters) {
          pushDraft({ person: r.reviewer, centipoints: wrongRefutePenalty, event: "review-mismatched", subject: f.id, policy_version: v, note: r.id });
        }
      }
      break;
    }
    case "refuted":
      if (trivialIsFree) trivialRefutation();
      else refutation(f.claimed_severity);
      break;
    case "withdrawn":
      if (outcome.withdrawn_after_refutation) {
        if (trivialIsFree) trivialRefutation();
        else refutation(f.claimed_severity);
      }
      break;
    case "duplicate": {
      const duplicateReviewAward = pp.review_matched_duplicate;
      if (duplicateReviewAward !== 0) {
        for (const r of counted.filter((x) => x.verdict === "duplicate-of" && x.duplicate_of === outcome.duplicate_of)) {
          pushReview(r, "review-matched", { person: r.reviewer, centipoints: duplicateReviewAward, event: "review-matched", subject: f.id, policy_version: v, note: r.id });
        }
      }
      const finder = authors[0];
      const corroborates = opts.canonicalReceivedAt !== undefined &&
        Math.abs(Date.parse(f.created) - Date.parse(opts.canonicalReceivedAt)) <= pp.corroboration_window_hours * 3_600_000;
      if (finder !== undefined && !corroborates && (h.duplicates30d?.(finder) ?? 0) >= pp.duplicate_free_count_30d) {
        pushDraft({ person: finder, centipoints: pp.duplicate_spam_penalty, event: "finding-duplicate-spam", subject: f.id, policy_version: v });
      }
      break;
    }
    default:
      break;
  }
  return slots;
}

/**
 * Ledger drafts for one decided finding (§9.2). Non-terminal states yield nothing (REQ-901).
 * Pair cap and linked-people rules (REQ-909) apply to every review/refutation payout; the per-pair counts
 * include payouts made earlier in the same call through `paidInCall`.
 */
export function findingPoints(bundle: FindingBundle, outcome: FindingOutcome, pp: PointsPolicy, opts: FindingPointsOptions, paidInCall = new Map<string, number>()): LedgerDraft[] {
  const candidates: ReviewPayoutCandidate[] = [];
  const slots = collectFindingPayoutSlots(bundle, outcome, pp, opts, candidates);
  const store: PairCapStore = { inCall: paidInCall, ...(opts.paidTimestamps ? { timestamps: opts.paidTimestamps } : {}) };
  const admitted = admitReviewCandidates(candidates, store, opts.history ?? {}, pp.pair_cap_per_30d);
  return materializeFindingSlots(slots, candidates, admitted);
}

export interface DeliverableInput {
  kind: "failed-refutation" | "null-result" | "explainer" | "proof" | "proof-recheck" | "vectors" | "adapter" | "model" | "web-digest" | "web-topic";
  subject: string;
  authors: number[];
  /**
   * Fixed at lease time for proofs, rechecks, vectors, adapters and model sections (REQ-904). For a vector set or
   * adapter whose lease locked nothing, `objectPoints` passes the policy's by-outcome amount here.
   */
  points_locked?: number;
}

const DELIVERABLE_EVENT: Record<DeliverableInput["kind"], string> = {
  "failed-refutation": "failed-refutation-accepted",
  "null-result": "null-result-accepted",
  explainer: "explainer-approved",
  proof: "proof-accepted",
  "proof-recheck": "proof-recheck-accepted",
  vectors: "vectors-accepted",
  adapter: "adapter-accepted",
  model: "model-accepted",
  "web-digest": "web-digest-accepted",
  "web-topic": "web-topic-accepted",
};

/** Points for an accepted deliverable (REQ-908), split equally among its authors. */
export function deliverablePoints(d: DeliverableInput, pp: PointsPolicy): LedgerDraft[] {
  let total: number;
  if (d.kind === "failed-refutation") total = pp.failed_refutation_accepted;
  else if (d.kind === "null-result") total = pp.null_result_accepted;
  else if (d.kind === "explainer") total = pp.explainer_module;
  else if (d.kind === "web-digest") total = pp.web_digest_accepted ?? 200;
  else if (d.kind === "web-topic") total = pp.web_topic_accepted ?? 600;
  else {
    const [lo, hi] = pp.deliverable_range;
    total = Math.min(hi, Math.max(lo, d.points_locked ?? lo));
  }
  return splitHalfEven(total, d.authors.map(() => 1))
    .map((cp, i) => ({ person: d.authors[i] ?? 0, centipoints: cp, event: DELIVERABLE_EVENT[d.kind], subject: d.subject, policy_version: pp.version }))
    .filter((e) => e.centipoints !== 0);
}

export interface AcceptedGraphItem {
  subject: string;
  authors: number[];
  links: number;
  /** UTC day (YYYY-MM-DD) of acceptance. */
  day: string;
  /** Optional mission-tier multiplier (defaults to 1). */
  multiplier?: number;
}

/** Graph points: `graph_node` + `links * graph_link` (scaled by optional mission multiplier), capped per person/UTC day (§9.2, REQ-1108). */
export function graphPoints(items: AcceptedGraphItem[], pp: PointsPolicy, history: PointsHistory = {}): LedgerDraft[] {
  const used = new Map<string, number>();
  const out: LedgerDraft[] = [];
  for (const it of items) {
    const total = roundHalfEven((pp.graph_node + it.links * pp.graph_link) * (it.multiplier ?? 1));
    splitHalfEven(total, it.authors.map(() => 1)).forEach((cp, i) => {
      const person = it.authors[i];
      if (person === undefined) return;
      const key = `${person}|${it.day}`;
      const already = used.get(key) ?? history.graphPointsToday?.(person, it.day) ?? 0;
      const pay = Math.max(0, Math.min(cp, pp.graph_daily_cap - already));
      used.set(key, already + pay);
      if (pay > 0) out.push({ person, centipoints: pay, event: "graph-accepted", subject: it.subject, policy_version: pp.version });
    });
  }
  return out;
}

/** Curated graph node prefixes (REQ-1108). Only these earn `graph-accepted`. */
export const GRAPH_NODE_PREFIXES: readonly string[] = ["CON", "SPC", "COD", "IMP", "QST"];

/** Ledger event of a matched object review. Not an accepted output for tiers (it counts for T3 as a matched review). */
export const OBJECT_REVIEW_MATCHED_EVENT = "object-review-matched";

/** Ledger event of a mismatched object review on a decided non-amnesty object (points-8). Not an accepted output for tiers. */
export const OBJECT_REVIEW_MISMATCHED_EVENT = "object-review-mismatched";

/** Ledger event penalizing authors of a quorum-rejected node, deliverable, or non-amnesty graveyard claim (points-8). */
export const OBJECT_REJECTED_EVENT = "object-rejected";

/** Ledger event of a maintainer-confirmed platform bug or feature credit (governance/bug-credits.yaml). Not an accepted output for tiers. */
export const BUG_REPORT_ACCEPTED_EVENT = "bug-report-accepted";

/** Ledger event of a maintainer-confirmed platform security report credit, subject the GHSA advisory ID (points-11). Not an accepted output for tiers. */
export const SECURITY_REPORT_ACCEPTED_EVENT = "security-report-accepted";

/** Ledger event of a cross-stratum breadth milestone bonus (points-8). Not an accepted output for tiers. */
export const BREADTH_BONUS_EVENT = "breadth-bonus";

/**
 * Events `objectPoints` owns. Settlement reconciles the posted ledger against it for exactly these events, so a
 * hand-posted entry under one of them is treated like any other posted entry of that event.
 */
export const OBJECT_POINT_EVENTS: readonly string[] = [
  "graph-accepted", "null-result-accepted", "failed-refutation-accepted", "proof-accepted", "vectors-accepted", "adapter-accepted", "explainer-approved",
  "web-digest-accepted", "web-topic-accepted", "object-review-matched", "object-review-mismatched", "object-rejected",
  "bug-report-accepted", "security-report-accepted", "breadth-bonus",
];

const HIGH_EFFORT_DELIVERABLE_RE = /^(TVS|ADP|EXP|DIG|TOP)-/;

const OBJECT_SUPPORT = new Set(["valid", "valid-narrower"]);
const OBJECT_REFUTE = new Set(["invalid", "not-reproducible", "out-of-scope", "trivial"]);

export interface MatchedObjectReview {
  subject: string;
  reviewer: number;
  /** The reviewer's earliest matching review record of this object. */
  review: string;
  /** Decided status of the reviewed object ("accepted" or "rejected"). */
  outcome?: "accepted" | "rejected";
  /** Review creation timestamp (`YYYY-MM-DD` or ISO-8601) for sliding 30-day pair caps (`points-10`). */
  at?: string;
}

/** Graveyard kinds that are paid deliverables and get object reviews (`null_result_accepted`, `failed_refutation_accepted`). */
export const REVIEWED_GRAVEYARD_KINDS: readonly string[] = ["null-result", "failed-refutation"];

/**
 * Object reviews whose verdict agrees with the decided outcome of the object they review, one per reviewer and
 * object (owner decision 2026-12-12).
 */
/**
 * Status for review-side and rejection-side settlement. A deprecated (or superseded) record pays its reviewers
 * nothing, as before, unless it had been rejected: then it stays rejected, so its authors cannot deprecate or
 * supersede it to erase the rejection penalty and reverse the refuting reviewers' bounties.
 */
function settledStatus(
  n: RecordFile<CommonFrontMatter>,
  reviews: RecordFile<ReviewFrontMatter>[],
  ctx: DeriveContext,
  supersededBy: string[] | undefined,
  decisions: RecordFile<DecisionFrontMatter>[],
): ReturnType<typeof deriveNodeStatus> {
  const status = deriveNodeStatus(n, reviews, ctx, supersededBy, decisions);
  if (status !== "deprecated") return status;
  const asReviewed = n.data.deprecated ? ({ ...n, data: { ...n.data, deprecated: undefined } } as RecordFile<CommonFrontMatter>) : n;
  return deriveNodeStatus(asReviewed, reviews, ctx, undefined, decisions) === "rejected" ? "rejected" : status;
}

export function matchedObjectReviews(repo: RepoContent, ctx: DeriveContext, sup: ReadonlyMap<string, string[]> = supersessions(repo, ctx)): MatchedObjectReview[] {
  const bySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) {
    const list = bySubject.get(r.data.subject);
    if (list) list.push(r);
    else bySubject.set(r.data.subject, [r]);
  }
  const out: MatchedObjectReview[] = [];
  for (const n of reviewedObjects(repo)) {
    const id = n.data.id;
    if (typeof id !== "string" || id.startsWith("PRF-")) continue;
    const reviews = bySubject.get(id);
    const authors = cleanAuthors(n.data.authors);
    if (!reviews || authors.length === 0) continue;
    const amnesty = ctx.policy.strata?.synthesis?.graveyard_upgrade_guardrail_amnesty !== false && isAmnestyPromotedGraveyard(n);
    const evalNode = amnesty ? ({ ...n, data: { ...n.data, deprecated: undefined, promoted_to_finding: undefined } } as RecordFile<CommonFrontMatter>) : n;
    const status = settledStatus(evalNode, reviews, ctx, amnesty ? undefined : sup.get(id), repo.decisions);
    const side = status === "accepted" ? OBJECT_SUPPORT : status === "rejected" ? OBJECT_REFUTE : undefined;
    if (!side || (status !== "accepted" && status !== "rejected")) continue;
    const round = Math.max(...reviews.map((r) => r.data.review_round ?? 1));
    for (const r of classifyReviews(id, authors, reviews, round, ctx)) {
      if (!r.counted || !Number.isInteger(r.reviewer) || r.reviewer < 1) continue;
      if (!side.has(String(r.verdict ?? ""))) continue;
      out.push({
        subject: id,
        reviewer: r.reviewer,
        review: String(r.id ?? ""),
        outcome: status,
        ...(typeof r.created === "string" ? { at: r.created } : {}),
      });
    }
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject) || a.reviewer - b.reviewer);
}

/**
 * Object reviews that took the losing side on a decided non-amnesty object (and posted no matching review on the
 * winning side), one per reviewer and object.
 */
export function mismatchedObjectReviews(repo: RepoContent, ctx: DeriveContext, sup: ReadonlyMap<string, string[]> = supersessions(repo, ctx)): MatchedObjectReview[] {
  const bySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) {
    const list = bySubject.get(r.data.subject);
    if (list) list.push(r);
    else bySubject.set(r.data.subject, [r]);
  }
  const out: MatchedObjectReview[] = [];
  for (const n of reviewedObjects(repo)) {
    const id = n.data.id;
    if (typeof id !== "string" || id.startsWith("PRF-")) continue;
    if (ctx.policy.strata?.synthesis?.graveyard_upgrade_guardrail_amnesty !== false && isAmnestyPromotedGraveyard(n)) continue;
    const reviews = bySubject.get(id);
    const authors = cleanAuthors(n.data.authors);
    if (!reviews || authors.length === 0) continue;
    const status = settledStatus(n, reviews, ctx, sup.get(id), repo.decisions);
    if (status !== "accepted" && status !== "rejected") continue;
    const winSide = status === "accepted" ? OBJECT_SUPPORT : OBJECT_REFUTE;
    const loseSide = status === "accepted" ? OBJECT_REFUTE : OBJECT_SUPPORT;
    const round = Math.max(...reviews.map((r) => r.data.review_round ?? 1));
    const counted = classifyReviews(id, authors, reviews, round, ctx).filter((r) => r.counted && Number.isInteger(r.reviewer) && r.reviewer >= 1);
    const winners = new Set(counted.filter((r) => winSide.has(String(r.verdict ?? ""))).map((r) => r.reviewer));
    for (const r of counted) {
      if (winners.has(r.reviewer)) continue;
      if (!loseSide.has(String(r.verdict ?? ""))) continue;
      out.push({
        subject: id,
        reviewer: r.reviewer,
        review: String(r.id ?? ""),
        outcome: status,
        ...(typeof r.created === "string" ? { at: r.created } : {}),
      });
    }
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject) || a.reviewer - b.reviewer);
}

/** Quorum-rejected non-amnesty objects (curated nodes, deliverables, and graveyard claims) and their authors. */
export function rejectedObjects(repo: RepoContent, ctx: DeriveContext, sup: ReadonlyMap<string, string[]> = supersessions(repo, ctx)): { subject: string; authors: number[] }[] {
  const bySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) {
    const list = bySubject.get(r.data.subject);
    if (list) list.push(r);
    else bySubject.set(r.data.subject, [r]);
  }
  const out: { subject: string; authors: number[] }[] = [];
  for (const n of reviewedObjects(repo)) {
    const id = n.data.id;
    if (typeof id !== "string" || id.startsWith("PRF-")) continue;
    if (ctx.policy.strata?.synthesis?.graveyard_upgrade_guardrail_amnesty !== false && isAmnestyPromotedGraveyard(n)) continue;
    const authors = cleanAuthors(n.data.authors);
    if (authors.length === 0) continue;
    const reviews = bySubject.get(id) ?? [];
    // A rejected record stays rejected for settlement even if its author later deprecates or supersedes it: otherwise
    // that edit would erase the rejection penalty and reverse the refuting reviewers' bounties.
    if (settledStatus(n, reviews, ctx, sup.get(id), repo.decisions) !== "rejected") continue;
    out.push({ subject: id, authors });
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject));
}

/** Nodes on `main` and the graveyard records that get object reviews: the objects whose reviews can be matched. */
export function reviewedObjects(repo: RepoContent): RecordFile<CommonFrontMatter>[] {
  return [...repo.nodes, ...repo.graveyard.filter((g) => REVIEWED_GRAVEYARD_KINDS.includes(String(g.data.kind))) as RecordFile<CommonFrontMatter>[]];
}

interface ObjectReviewPlan {
  candidates: ReviewPayoutCandidate[];
  mismatchedDrafts: LedgerDraft[];
  rejectedDrafts: LedgerDraft[];
}

/** Matched-object review payout candidates and the non-pair-capped object penalties, shared by `objectPoints` and settlement precomputation. */
function objectReviewPlan(
  repo: RepoContent,
  ctx: DeriveContext,
  pp: PointsPolicy,
  history: PointsHistory,
  shared: { sup?: ReadonlyMap<string, string[]>; sp?: ReturnType<typeof strataPolicy>; locusIndex?: LocusIndex } = {},
): ObjectReviewPlan {
  const sp = shared.sp ?? strataPolicy(ctx.policy);
  const locusIndex = shared.locusIndex ?? buildLocusIndex(repo, sp);
  const sup = shared.sup ?? supersessions(repo, ctx);
  const recordById = new Map<string, RecordFile<CommonFrontMatter>>();
  for (const n of repo.nodes) if (typeof n.data.id === "string") recordById.set(n.data.id, n);
  for (const g of repo.graveyard) if (typeof g.data.id === "string") recordById.set(g.data.id, g as RecordFile<CommonFrontMatter>);
  const classifyObj = (id: string): MissionClassification => {
    const rec = recordById.get(id);
    const d = (rec?.data ?? {}) as Record<string, unknown>;
    return classifyRecordMission(
      {
        id,
        targets: Array.isArray(d.targets) ? (d.targets as string[]) : undefined,
        pins: Array.isArray(d.pins) ? (d.pins as PinRef[]) : undefined,
        links: Array.isArray(d.links) ? (d.links as Link[]) : undefined,
        subject: typeof d.subject === "string" ? d.subject : undefined,
        title: typeof d.title === "string" ? d.title : undefined,
        summary: typeof d.summary === "string" ? d.summary : undefined,
        claim: typeof d.claim === "string" ? d.claim : undefined,
        explicitStratum: typeof d.stratum === "string" && (STRATA as readonly string[]).includes(d.stratum) ? (d.stratum as Stratum) : undefined,
      },
      locusIndex,
      sp,
      pp,
    );
  };

  const candidates: ReviewPayoutCandidate[] = [];
  const addCandidate = (m: MatchedObjectReview, cp: number) => {
    const rec = recordById.get(m.subject);
    const authors = cleanAuthors(rec?.data.authors);
    const linked = authors.some((a) => history.linked?.(m.reviewer, a) === true);
    const atIso = m.at ?? (typeof rec?.data.created === "string" ? rec.data.created : undefined);
    const atMs = typeof atIso === "string" ? Date.parse(atIso) : NaN;
    candidates.push({
      at: atMs,
      subject: m.subject,
      review: m.review,
      reviewer: m.reviewer,
      authors,
      linked,
      event: OBJECT_REVIEW_MATCHED_EVENT,
      draft: { person: m.reviewer, centipoints: cp, event: OBJECT_REVIEW_MATCHED_EVENT, subject: m.subject, policy_version: pp.version, note: m.review },
    });
  };

  // Compute rejected-object author penalties and mismatched-review penalties first so refutation bounties on each
  // rejected object can be strictly zero-sum bounded by |authorPenalty| + |mismatchedSupporterPenalties| (points-10).
  const rejectedPoolBySubject = new Map<string, number>();
  const rejPen = pp.object_rejected_penalty;
  const rejectedDrafts: LedgerDraft[] = [];
  if (rejPen) {
    for (const rej of rejectedObjects(repo, ctx, sup)) {
      const basePen = HIGH_EFFORT_DELIVERABLE_RE.test(rej.subject)
        ? (rejPen.deliverable ?? 0)
        : rej.subject.startsWith("GRV-")
          ? (rejPen.graveyard ?? 0)
          : (rejPen.graph ?? 0);
      const cls = classifyObj(rej.subject);
      const penScale = pp.scale_refutation_penalty_by_mission ? Math.max(1, missionMultiplier(pp, cls.missionTier)) : 1;
      const penalty = typeof basePen === "number" && basePen < 0 ? roundHalfEven(basePen * penScale) : 0;
      let emittedAbs = 0;
      // As for refuted findings: only the submitter (authors[0]) carries the penalty, never unconsenting co-authors.
      const submitter = rej.authors[0];
      if (penalty < 0 && submitter !== undefined) {
        rejectedDrafts.push({ person: submitter, centipoints: penalty, event: OBJECT_REJECTED_EVENT, subject: rej.subject, policy_version: pp.version });
        emittedAbs += Math.abs(penalty);
      }
      rejectedPoolBySubject.set(rej.subject, emittedAbs);
    }
  }

  const mismatchObjPenalty = pp.review_mismatched_object ?? 0;
  const baseObjReview = pp.review_matched_object ?? 0;
  const mismatchedDrafts: LedgerDraft[] = [];
  if (mismatchObjPenalty < 0 && baseObjReview > 0) {
    for (const m of mismatchedObjectReviews(repo, ctx, sup)) {
      mismatchedDrafts.push({ person: m.reviewer, centipoints: mismatchObjPenalty, event: OBJECT_REVIEW_MISMATCHED_EVENT, subject: m.subject, policy_version: pp.version, note: m.review });
      if (m.outcome === "rejected" && rejPen) {
        rejectedPoolBySubject.set(m.subject, (rejectedPoolBySubject.get(m.subject) ?? 0) + Math.abs(mismatchObjPenalty));
      }
    }
  }

  const delivObjReview = typeof pp.review_matched_deliverable === "number" && pp.review_matched_deliverable > 0
    ? pp.review_matched_deliverable
    : baseObjReview;
  const baseObjRefute = typeof pp.review_matched_object_refute === "number" && pp.review_matched_object_refute > 0
    ? pp.review_matched_object_refute
    : baseObjReview;
  const delivObjRefute = typeof pp.review_matched_deliverable_refute === "number" && pp.review_matched_deliverable_refute > 0
    ? pp.review_matched_deliverable_refute
    : (typeof pp.review_matched_object_refute === "number" && pp.review_matched_object_refute > 0 ? pp.review_matched_object_refute : delivObjReview);
  if (baseObjReview > 0 || delivObjReview > 0 || baseObjRefute > 0 || delivObjRefute > 0) {
    const matched = matchedObjectReviews(repo, ctx, sup);
    const rejectedBySubject = new Map<string, MatchedObjectReview[]>();
    for (const m of matched) {
      if (m.outcome === "rejected") {
        const list = rejectedBySubject.get(m.subject);
        if (list) list.push(m);
        else rejectedBySubject.set(m.subject, [m]);
        continue;
      }
      const isDeliv = HIGH_EFFORT_DELIVERABLE_RE.test(m.subject);
      const cp = baseObjReview === 0 && typeof pp.review_matched_deliverable !== "number"
        ? 0
        : (isDeliv ? delivObjReview : baseObjReview);
      if (cp > 0) addCandidate(m, cp);
    }
    for (const [subject, refuters] of rejectedBySubject) {
      const isDeliv = HIGH_EFFORT_DELIVERABLE_RE.test(subject);
      const cls = classifyObj(subject);
      const rawRefute = isDeliv ? delivObjRefute : baseObjRefute;
      const perRefuter = baseObjReview === 0 && typeof pp.review_matched_object_refute !== "number"
        ? 0
        : roundHalfEven(rawRefute * Math.max(1, missionMultiplier(pp, cls.missionTier)));
      if (perRefuter <= 0 || refuters.length === 0) continue;
      const uncappedPool = refuters.length * perRefuter;
      const pool = rejPen ? Math.min(rejectedPoolBySubject.get(subject) ?? 0, uncappedPool) : uncappedPool;
      if (pool <= 0) continue;
      const parts = splitHalfEven(pool, refuters.map(() => 1));
      refuters.forEach((m, idx) => {
        const cp = parts[idx] ?? 0;
        if (cp > 0) addCandidate(m, cp);
      });
    }
  }
  return { candidates, mismatchedDrafts, rejectedDrafts };
}

export interface ObjectPointsFacts {
  /** Centipoints fixed at lease time (REQ-904) for the lease that reserved this deliverable's ID. Absent = none locked. */
  pointsLocked?: (subjectId: string) => number | null | undefined;
  /** Optional pre-derived finding outcomes so settlement does not re-derive findings for breadth milestones. */
  findingOutcomes?: FindingOutcome[];
  /** Optional ledger/link history for pair-cap and linked-account checks on object reviews (`points-9`). */
  history?: PointsHistory;
  /** Optional shared `(reviewer|author)` payout counter across finding reviews and object reviews in one settlement pass. */
  paidInCall?: Map<string, number>;
  /** Optional shared sliding 30-day `(reviewer|author)` payout timestamps (`points-10`). */
  paidTimestamps?: Map<string, number[]>;
  /** Accepted REQ-908 `PRF-*` proof IDs settled in the ledger, included in `breadthBonusPoints` (issue #29120). */
  acceptedProofSubjects?: ReadonlySet<string>;
}

/** One accepted object and what `objectPoints` makes of it (for the public explanation and the dry run). */
export interface AcceptedObject {
  subject: string;
  event: string;
  authors: number[];
  /** Acceptance instant (`nodeAcceptedAt`) and its UTC day; the daily cap is applied on this day. */
  at: string;
  day: string;
  /** Graph nodes only: links declared in the node's front matter. */
  links?: number;
}

function cleanAuthors(a: unknown): number[] {
  return Array.isArray(a) ? [...new Set(a.filter((x): x is number => typeof x === "number" && Number.isInteger(x)))] : [];
}

/**
 * When a `PRF-*` proof is accepted under REQ-908: either an accepting maintainer decision or a `prover_verified`
 * designation paired with `statement_check_quorum` counted supporting statement-check reviews. Deprecated or
 * superseded proofs are never accepted. Returns the earliest qualifying acceptance instant, or undefined.
 */
function proofAcceptedAt(
  n: RecordFile<CommonFrontMatter>,
  reviews: RecordFile<ReviewFrontMatter>[],
  ctx: DeriveContext,
  supersededBy: readonly string[] | undefined,
  decisions: RepoContent["decisions"],
): string | undefined {
  const id = n.data.id;
  if (typeof id !== "string" || n.data.deprecated === true || (supersededBy?.length ?? 0) > 0) return undefined;
  const dec = nodeDecisionOutcome(id, decisions);
  if (dec && dec.status !== "accepted") return undefined;
  const candidates: string[] = [];
  if (dec?.status === "accepted" && dec.at) candidates.push(acceptanceInstant(String(dec.at)));
  const des = ctx.designation?.(id);
  if (des?.prover_verified === true) {
    const statementQuorumKey = (ctx.policy.quorum.deliverables as { statement_check_quorum?: string }).statement_check_quorum ?? "medium";
    const statementNeed = ctx.policy.quorum.quorum[statementQuorumKey] ?? 2;
    const round = reviews.length > 0 ? Math.max(...reviews.map((r) => r.data.review_round ?? 1)) : 1;
    const supporting = classifyReviews(id, cleanAuthors(n.data.authors), reviews, round, ctx)
      .filter((r) => r.counted && OBJECT_SUPPORT.has(String(r.verdict ?? "")))
      .sort((a, b) => acceptanceInstant(String(a.created ?? "")).localeCompare(acceptanceInstant(String(b.created ?? ""))));
    if (supporting.length >= statementNeed) {
      const nthAt = acceptanceInstant(String(supporting[statementNeed - 1]?.created ?? ""));
      const proverAt = acceptanceInstant(String(des.accepted_since ?? des.at));
      candidates.push(proverAt > nthAt ? proverAt : nthAt);
    }
  }
  return candidates.sort()[0];
}

/**
 * Accepted curated nodes and deliverables in a repo, in settlement order (acceptance instant, then ID). "Accepted"
 * is the published derived status (`deriveNodeStatus`: counted object reviews and the ADR 0035 designation) for
 * curated nodes and deliverables, and REQ-908 acceptance (`proofAcceptedAt`: accepting decision, or `prover_verified`
 * designation plus `statement_check_quorum`) for `PRF-*` proofs. Deprecated or superseded nodes are not accepted.
 */
export function acceptedObjects(repo: RepoContent, ctx: DeriveContext, sup: ReadonlyMap<string, string[]> = supersessions(repo, ctx)): AcceptedObject[] {
  const bySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) {
    const list = bySubject.get(r.data.subject);
    if (list) list.push(r);
    else bySubject.set(r.data.subject, [r]);
  }
  const out: AcceptedObject[] = [];
  const consider = (n: RecordFile<CommonFrontMatter>, event: string | undefined, links?: number) => {
    const id = n.data.id;
    if (!event || typeof id !== "string") return;
    const reviews = bySubject.get(id) ?? [];
    const amnesty = ctx.policy.strata?.synthesis?.graveyard_upgrade_guardrail_amnesty !== false && isAmnestyPromotedGraveyard(n);
    const evalNode = amnesty ? ({ ...n, data: { ...n.data, deprecated: undefined, promoted_to_finding: undefined } } as RecordFile<CommonFrontMatter>) : n;
    if (deriveNodeStatus(evalNode, reviews, ctx, amnesty ? undefined : sup.get(id), repo.decisions) !== "accepted") return;
    const at = nodeAcceptedAt(evalNode, reviews, ctx, repo.decisions);
    const authors = cleanAuthors(n.data.authors);
    if (!at || authors.length === 0) return;
    out.push({ subject: id, event, authors, at, day: at.slice(0, 10), ...(links === undefined ? {} : { links }) });
  };
  for (const n of repo.nodes) {
    const prefix = String(n.data.id ?? "").split("-")[0] ?? "";
    if (GRAPH_NODE_PREFIXES.includes(prefix)) consider(n, "graph-accepted", Array.isArray(n.data.links) ? n.data.links.length : 0);
    else if (prefix === "PRF") {
      const id = n.data.id;
      const at = proofAcceptedAt(n, bySubject.get(id) ?? [], ctx, sup.get(id), repo.decisions);
      const authors = cleanAuthors(n.data.authors);
      if (at && authors.length > 0) out.push({ subject: id, event: "proof-accepted", authors, at, day: at.slice(0, 10) });
    } else consider(n, prefix === "TVS" ? "vectors-accepted" : prefix === "ADP" ? "adapter-accepted" : prefix === "EXP" ? "explainer-approved" : prefix === "DIG" ? "web-digest-accepted" : prefix === "TOP" ? "web-topic-accepted" : undefined);
  }
  for (const g of repo.graveyard) {
    consider(g as RecordFile<CommonFrontMatter>, g.data.kind === "null-result" ? "null-result-accepted" : g.data.kind === "failed-refutation" ? "failed-refutation-accepted" : undefined);
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.subject.localeCompare(b.subject));
}

const DELIVERABLE_KIND: Record<string, DeliverableInput["kind"]> = {
  "null-result-accepted": "null-result", "failed-refutation-accepted": "failed-refutation", "proof-accepted": "proof", "vectors-accepted": "vectors",
  "adapter-accepted": "adapter", "explainer-approved": "explainer", "web-digest-accepted": "web-digest", "web-topic-accepted": "web-topic",
};

/**
 * Cross-stratum breadth milestone bonuses (`points-8`). Rewards contributors who land substantive accepted outputs
 * (accepted findings, vectors, adapters, explainers, syntheses, curated graph nodes — excluding routine graveyard holds)
 * across 2, 3, and all 4 architectural strata rather than camping in a single bucket.
 */
export function breadthBonusPoints(
  repo: RepoContent,
  ctx: DeriveContext,
  pp: PointsPolicy,
  accepted: readonly AcceptedObject[],
  locusIndex: LocusIndex,
  objectStrata: ReadonlyMap<string, Stratum>,
  findingOutcomes?: readonly FindingOutcome[],
  acceptedProofSubjects?: ReadonlySet<string>,
  objectClass?: ReadonlyMap<string, MissionClassification>,
  sup: ReadonlyMap<string, string[]> = supersessions(repo, ctx),
): LedgerDraft[] {
  const cfg = pp.breadth_bonus;
  if (!cfg) return [];
  const sp = strataPolicy(ctx.policy);
  const perPerson = new Map<number, Record<Stratum, number>>();
  const addOutput = (person: number, stratum: Stratum) => {
    let counts = perPerson.get(person);
    if (!counts) {
      counts = { "core-protocol": 0, "core-consensus": 0, "core-node": 0, "auxiliary-apps": 0 };
      perPerson.set(person, counts);
    }
    counts[stratum] += 1;
  };

  let fallbackRecordById: Map<string, RecordFile<CommonFrontMatter>> | undefined;
  const countedSubjects = new Set<string>();
  for (const a of accepted) {
    if (a.event === "null-result-accepted" || a.event === "failed-refutation-accepted") continue;
    if (a.event === "graph-accepted" && cfg.include_graph_nodes === false) continue;
    let objCls = objectClass?.get(a.subject);
    if (!objCls) {
      if (!fallbackRecordById) {
        fallbackRecordById = new Map();
        for (const n of repo.nodes) if (typeof n.data.id === "string") fallbackRecordById.set(n.data.id, n);
      }
      const rec = fallbackRecordById.get(a.subject);
      const d = (rec?.data ?? {}) as Record<string, unknown>;
      objCls = classifyRecordMission(
        {
          id: a.subject,
          targets: Array.isArray(d.targets) ? (d.targets as string[]) : undefined,
          pins: Array.isArray(d.pins) ? (d.pins as PinRef[]) : undefined,
          links: Array.isArray(d.links) ? (d.links as Link[]) : undefined,
          subject: typeof d.subject === "string" ? d.subject : undefined,
          title: typeof d.title === "string" ? d.title : undefined,
          summary: typeof d.summary === "string" ? d.summary : undefined,
          claim: typeof d.claim === "string" ? d.claim : undefined,
          explicitStratum: typeof d.stratum === "string" && (STRATA as readonly string[]).includes(d.stratum) ? (d.stratum as Stratum) : undefined,
        },
        locusIndex,
        sp,
        pp,
      );
    }
    if (objCls.missionTier === "deprioritized") continue;
    const st = objectStrata.get(a.subject) ?? objCls.stratum;
    countedSubjects.add(a.subject);
    for (const author of a.authors) addOutput(author, st);
  }

  // Accepted REQ-908 `PRF-*` proofs (`policy/points.yaml` lists proofs as eligible breadth outputs, issue #29120).
  // Skip proofs already counted via `accepted` (`proof-accepted`) to avoid double-counting while still honoring
  // pre-existing `acceptedProofSubjects` (e.g. `proof-recheck-accepted` ledger rows).
  const reviewsBySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) {
    const list = reviewsBySubject.get(r.data.subject);
    if (list) list.push(r);
    else reviewsBySubject.set(r.data.subject, [r]);
  }
  const statementQuorumKey = (ctx.policy.quorum.deliverables as { statement_check_quorum?: string }).statement_check_quorum ?? "medium";
  const statementNeed = ctx.policy.quorum.quorum[statementQuorumKey] ?? 2;
  for (const n of repo.nodes) {
    const id = n.data.id;
    if (typeof id !== "string" || !id.startsWith("PRF-") || countedSubjects.has(id) || n.data.deprecated === true || (sup.get(id)?.length ?? 0) > 0) continue;
    const dec = nodeDecisionOutcome(id, repo.decisions);
    if (dec && dec.status !== "accepted") continue;
    let isAcceptedProof = Boolean(acceptedProofSubjects?.has(id) || dec?.status === "accepted");
    if (!isAcceptedProof) {
      const des = ctx.designation?.(id);
      if (des?.prover_verified === true) {
        const revs = reviewsBySubject.get(id) ?? [];
        const round = revs.length > 0 ? Math.max(...revs.map((r) => r.data.review_round ?? 1)) : 1;
        const supporting = classifyReviews(id, cleanAuthors(n.data.authors), revs, round, ctx)
          .filter((r) => r.counted && OBJECT_SUPPORT.has(String(r.verdict ?? ""))).length;
        isAcceptedProof = supporting >= statementNeed;
      }
    }
    if (!isAcceptedProof) continue;
    const d = n.data as unknown as Record<string, unknown>;
    const cls = classifyRecordMission(
      {
        id,
        targets: Array.isArray(d.targets) ? (d.targets as string[]) : undefined,
        pins: Array.isArray(d.pins) ? (d.pins as PinRef[]) : undefined,
        links: Array.isArray(d.links) ? (d.links as Link[]) : undefined,
        subject: typeof d.subject === "string" ? d.subject : undefined,
        title: typeof d.title === "string" ? d.title : undefined,
        summary: typeof d.summary === "string" ? d.summary : undefined,
      },
      locusIndex,
      sp,
      pp,
    );
    if (cls.missionTier === "deprioritized") continue;
    for (const author of cleanAuthors(n.data.authors)) addOutput(author, cls.stratum);
  }

  const minFindingRank = cfg.min_finding_severity ? (SEV_RANK[cfg.min_finding_severity] ?? 0) : 0;
  const outcomesById = findingOutcomes ? new Map(findingOutcomes.map((o) => [o.id, o])) : null;
  for (const b of repo.findings) {
    const o = outcomesById ? outcomesById.get(b.finding.data.id) : deriveFinding(b, ctx);
    if (o?.state !== "accepted") continue;
    const f = b.finding.data;
    const verifiedSev = o.verified_severity ?? f.claimed_severity;
    if ((SEV_RANK[verifiedSev] ?? 0) < minFindingRank) continue;
    const cls = classifyRecordMission(
      {
        id: f.id,
        targets: f.targets,
        pins: f.pins,
        links: f.links,
        findingType: f.finding_type,
        subject: f.task && f.task.startsWith("TASK-") ? f.task : undefined,
        title: f.title,
        summary: f.summary,
        claim: f.claim,
      },
      locusIndex,
      sp,
      pp,
    );
    if (cls.missionTier === "deprioritized") continue;
    const shares = finderShares(b);
    const positiveAuthors = new Set(shares.filter((sh) => sh.weight > 0).map((sh) => sh.person));
    for (const author of cleanAuthors(f.authors)) {
      if (positiveAuthors.has(author)) addOutput(author, cls.stratum);
    }
  }

  const deepMin = Math.max(1, cfg.deep_min_per_stratum ?? 3);
  const out: LedgerDraft[] = [];
  for (const person of [...perPerson.keys()].sort((a, b) => a - b)) {
    const counts = perPerson.get(person)!;
    const activeStrata = STRATA.filter((s) => counts[s] >= 1).length;
    const deepStrata = STRATA.filter((s) => counts[s] >= deepMin).length;
    const award = (subject: string, cp: number | undefined) => {
      if (typeof cp === "number" && cp > 0) {
        out.push({ person, centipoints: cp, event: BREADTH_BONUS_EVENT, subject, policy_version: pp.version });
      }
    };
    if (activeStrata >= 2) award("BREADTH-2-STRATA", cfg.two_strata);
    if (activeStrata >= 3) award("BREADTH-3-STRATA", cfg.three_strata);
    if (activeStrata >= 4) award("BREADTH-4-STRATA", cfg.four_strata);
    if (deepStrata >= 3) award("BREADTH-DEEP-3-STRATA", cfg.deep_three_strata);
    if (deepStrata >= 4) award("BREADTH-DEEP-4-STRATA", cfg.deep_four_strata);
  }
  return out;
}

/**
 * Ledger drafts for every accepted curated node and deliverable (§9.2, REQ-908, REQ-1108; issue #584). A pure
 * function of the repo, the derive context (designations) and the lease facts, so re-running it or rebuilding
 * from the same inputs gives the same entries.
 */
export function objectPoints(repo: RepoContent, ctx: DeriveContext, pp: PointsPolicy, facts: ObjectPointsFacts = {}): LedgerDraft[] {
  const sp = strataPolicy(ctx.policy);
  const locusIndex = buildLocusIndex(repo, sp);
  // One supersession map for every helper below (each would otherwise derive it again).
  const sup = supersessions(repo, ctx);
  const recordById = new Map<string, RecordFile<CommonFrontMatter>>();
  for (const n of repo.nodes) if (typeof n.data.id === "string") recordById.set(n.data.id, n);
  for (const g of repo.graveyard) if (typeof g.data.id === "string") recordById.set(g.data.id, g as RecordFile<CommonFrontMatter>);

  const classifyObj = (id: string): MissionClassification => {
    const rec = recordById.get(id);
    const d = (rec?.data ?? {}) as Record<string, unknown>;
    return classifyRecordMission(
      {
        id,
        targets: Array.isArray(d.targets) ? (d.targets as string[]) : undefined,
        pins: Array.isArray(d.pins) ? (d.pins as PinRef[]) : undefined,
        links: Array.isArray(d.links) ? (d.links as Link[]) : undefined,
        subject: typeof d.subject === "string" ? d.subject : undefined,
        title: typeof d.title === "string" ? d.title : undefined,
        summary: typeof d.summary === "string" ? d.summary : undefined,
        claim: typeof d.claim === "string" ? d.claim : undefined,
        explicitStratum: typeof d.stratum === "string" && (STRATA as readonly string[]).includes(d.stratum) ? (d.stratum as Stratum) : undefined,
      },
      locusIndex,
      sp,
      pp,
    );
  };

  const accepted = acceptedObjects(repo, ctx, sup);
  const objectClass = new Map<string, MissionClassification>();
  const objectStrata = new Map<string, Stratum>();
  for (const a of accepted) {
    const cls = classifyObj(a.subject);
    objectClass.set(a.subject, cls);
    objectStrata.set(a.subject, cls.stratum);
  }

  const graph = accepted
    .filter((a) => a.event === "graph-accepted")
    .map((a) => ({
      subject: a.subject,
      authors: a.authors,
      links: a.links ?? 0,
      day: a.day,
      multiplier: missionMultiplier(pp, objectClass.get(a.subject)!.missionTier),
    }));
  const out = graphPoints(graph, pp);

  const priorNullByAnchor = new Map<string, number>();
  const usedNullToday = new Map<string, number>();
  const usedFailedRefToday = new Map<string, number>();
  const usedDeliverableToday = new Map<string, number>();
  const nullDailyCap = typeof pp.null_result_daily_cap === "number" ? pp.null_result_daily_cap : Number.MAX_SAFE_INTEGER;
  const failedRefDailyCap = typeof pp.failed_refutation_daily_cap === "number" ? pp.failed_refutation_daily_cap : Number.MAX_SAFE_INTEGER;
  const deliverableDailyCap = typeof pp.deliverable_daily_cap === "number" ? pp.deliverable_daily_cap : Number.MAX_SAFE_INTEGER;

  const payCappedDeliverable = (a: AcceptedObject, total: number) => {
    splitHalfEven(total, a.authors.map(() => 1)).forEach((cp, i) => {
      const person = a.authors[i];
      if (person === undefined || cp <= 0) return;
      const key = `${person}|${a.day}`;
      const already = usedDeliverableToday.get(key) ?? 0;
      const pay = Math.max(0, Math.min(cp, deliverableDailyCap - already));
      usedDeliverableToday.set(key, already + pay);
      if (pay > 0) out.push({ person, centipoints: pay, event: a.event, subject: a.subject, policy_version: pp.version });
    });
  };

  for (const a of accepted) {
    const kind = DELIVERABLE_KIND[a.event];
    if (!kind) continue;
    if (kind === "null-result") {
      const cls = objectClass.get(a.subject)!;
      const anchors = cls.anchorTargets.length > 0 ? cls.anchorTargets : [cls.anchorTarget];
      const prior = Math.max(0, ...anchors.map((anc) => priorNullByAnchor.get(anc) ?? 0));
      for (const anc of anchors) priorNullByAnchor.set(anc, (priorNullByAnchor.get(anc) ?? 0) + 1);
      const baseCp = nullResultBaseAmount(prior, pp);
      const total = roundHalfEven(baseCp * missionMultiplier(pp, cls.missionTier));
      splitHalfEven(total, a.authors.map(() => 1)).forEach((cp, i) => {
        const person = a.authors[i];
        if (person === undefined || cp <= 0) return;
        const key = `${person}|${a.day}`;
        const already = usedNullToday.get(key) ?? 0;
        const pay = Math.max(0, Math.min(cp, nullDailyCap - already));
        usedNullToday.set(key, already + pay);
        if (pay > 0) out.push({ person, centipoints: pay, event: "null-result-accepted", subject: a.subject, policy_version: pp.version });
      });
    } else if (kind === "failed-refutation") {
      const cls = objectClass.get(a.subject)!;
      const total = roundHalfEven(pp.failed_refutation_accepted * missionMultiplier(pp, cls.missionTier));
      splitHalfEven(total, a.authors.map(() => 1)).forEach((cp, i) => {
        const person = a.authors[i];
        if (person === undefined || cp <= 0) return;
        const key = `${person}|${a.day}`;
        const already = usedFailedRefToday.get(key) ?? 0;
        const pay = Math.max(0, Math.min(cp, failedRefDailyCap - already));
        usedFailedRefToday.set(key, already + pay);
        if (pay > 0) out.push({ person, centipoints: pay, event: "failed-refutation-accepted", subject: a.subject, policy_version: pp.version });
      });
    } else if (kind === "vectors" || kind === "adapter" || kind === "proof") {
      // REQ-904: the amount fixed at lease time when the lease locked one. A lease on a `by-outcome` task (or no
      // lease) fixed nothing; then the policy's by-outcome amount (or deliverable_range[0] for proofs) applies,
      // scaled by mission tier and capped at deliverable_daily_cap per contributor per UTC acceptance day (points-9).
      const locked = facts.pointsLocked?.(a.subject);
      if (typeof locked === "number") {
        out.push(...deliverablePoints({ kind, subject: a.subject, authors: a.authors, points_locked: locked }, pp));
        continue;
      }
      const byOutcome = kind === "vectors" ? pp.vectors_by_outcome : kind === "adapter" ? pp.adapter_by_outcome : pp.deliverable_range[0];
      if (typeof byOutcome !== "number") continue;
      const [lo, hi] = pp.deliverable_range;
      const baseCp = Math.min(hi, Math.max(lo, byOutcome));
      const cls = objectClass.get(a.subject)!;
      const total = roundHalfEven(baseCp * missionMultiplier(pp, cls.missionTier));
      payCappedDeliverable(a, total);
    } else {
      const cls = objectClass.get(a.subject)!;
      const baseCp = kind === "explainer"
        ? pp.explainer_module
        : kind === "web-digest"
          ? (pp.web_digest_accepted ?? 200)
          : (pp.web_topic_accepted ?? 600);
      const total = roundHalfEven(baseCp * missionMultiplier(pp, cls.missionTier));
      payCappedDeliverable(a, total);
    }
  }

  const h = facts.history ?? {};
  const explicitPaidInCall = facts.paidInCall;
  const explicitPaidTimestamps = facts.paidTimestamps;
  const paidInCall = explicitPaidInCall ?? new Map<string, number>();
  const paidTimestamps = explicitPaidTimestamps ?? new Map<string, number[]>();
  const pairCap = typeof pp.pair_cap_per_30d === "number" ? pp.pair_cap_per_30d : Number.MAX_SAFE_INTEGER;
  const plan = objectReviewPlan(repo, ctx, pp, h, { sup, sp, locusIndex });
  const store: PairCapStore = { inCall: paidInCall, timestamps: paidTimestamps };
  const scoped = getReviewPairPlan(explicitPaidInCall, explicitPaidTimestamps);
  if (scoped) {
    if (!sameNumber(scoped.pairCap, pairCap)
      || !sameHistorySnapshot(h, scoped.history)
      || !samePairCapSnapshot(snapshotExplicitPaid(explicitPaidInCall, explicitPaidTimestamps), scoped.paidSnapshot)
      || scoped.objectCandidates.length !== plan.candidates.length
      || !scoped.objectCandidates.every((cand, i) => sameReviewCandidate(cand, plan.candidates[i]!))) {
      throw new Error("review pair cap plan scope mismatch");
    }
    if (!scoped.applied) {
      plan.candidates.forEach((cand, i) => {
        if (!scoped.objectAdmitted[i]) return;
        recordPairPayout(store, cand);
        if (cand.draft) out.push(cand.draft);
      });
      scoped.applied = true;
      scoped.paidSnapshot = snapshotExplicitPaid(explicitPaidInCall, explicitPaidTimestamps);
    }
  } else {
    const admitted = admitReviewCandidates(plan.candidates, store, h, pairCap);
    plan.candidates.forEach((cand, i) => {
      if (admitted[i] && cand.draft) out.push(cand.draft);
    });
    setReviewPairPlan({
      explicitPaidInCall,
      explicitPaidTimestamps,
      pairCap,
      history: snapshotHistory(h, plan.candidates),
      paidSnapshot: snapshotExplicitPaid(explicitPaidInCall, explicitPaidTimestamps),
      objectCandidates: plan.candidates,
      objectAdmitted: admitted,
      applied: true,
    });
  }

  out.push(...plan.mismatchedDrafts, ...plan.rejectedDrafts);

  out.push(...bugCreditPoints(repo.governance?.bug_credits ?? [], pp, repo.governance?.trusted_reporters));

  out.push(...breadthBonusPoints(repo, ctx, pp, accepted, locusIndex, objectStrata, facts.findingOutcomes, facts.acceptedProofSubjects, objectClass, sup));
  return out;
}

const DAY_MS = 86_400_000;

/** Length of the rolling window of `bug_report_cap_7d`, in days, both ends included (owner decision 2026-12-15). */
export const BUG_REPORT_CAP_WINDOW_DAYS = 7;

/**
 * Ledger drafts for governance/bug-credits.yaml (points-11). Bug/feature credits pay `bug_report_accepted[severity]`
 * as `bug-report-accepted` on `ISSUE-<issue>`; security credits pay `security_report_accepted[severity]` as
 * `security-report-accepted` on the advisory ID. Per reporter, bug/feature credits granted within any rolling 7-day
 * window (granted_at, `BUG_REPORT_CAP_WINDOW_DAYS` days inclusive) total at most `bug_report_cap_7d`: entries are processed in
 * (granted_at, issue, reporter) order and each pays min(rate, cap - paid in its trailing window). Security credits are
 * uncapped and do not count toward the cap. Malformed entries (rejected by `validateBugCredits`) pay nothing.
 */
export function bugCreditPoints(
  credits: readonly BugCreditEntry[],
  pp: PointsPolicy,
  trustedReporters?: readonly TrustedReporter[],
): LedgerDraft[] {
  const bugRates = pp.bug_report_accepted;
  const securityRates = pp.security_report_accepted;
  const cap = typeof pp.bug_report_cap_7d === "number" && Number.isInteger(pp.bug_report_cap_7d) && pp.bug_report_cap_7d >= 0
    ? pp.bug_report_cap_7d
    : undefined;
  const dayMs = (c: BugCreditEntry) => (typeof c.granted_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.granted_at) ? Date.parse(`${c.granted_at}T00:00:00Z`) : Number.NaN);
  const validPerson = (c: BugCreditEntry) => Number.isInteger(c.reporter) && c.reporter >= 1;
  const validIssue = (c: BugCreditEntry) => typeof c.issue === "number" && Number.isInteger(c.issue) && c.issue >= 1;
  const ordered = [...credits].filter((c) => c && typeof c === "object" && validPerson(c) && !Number.isNaN(dayMs(c))).sort((a, b) =>
    a.granted_at.localeCompare(b.granted_at)
    || (a.issue ?? 0) - (b.issue ?? 0)
    || String(a.advisory ?? "").localeCompare(String(b.advisory ?? ""))
    || a.reporter - b.reporter
  );
  const paidByReporter = new Map<number, { at: number; cp: number }[]>();
  const out: LedgerDraft[] = [];
  for (const c of ordered) {
    if (c.kind === "security") {
      if (typeof c.advisory !== "string" || !GHSA_ID_RE.test(c.advisory)) continue;
      if (!securityRates || typeof securityRates !== "object" || Array.isArray(securityRates)) continue;
      const cp = (securityRates as Record<string, number | undefined>)[c.severity] ?? 0;
      if (typeof cp === "number" && cp > 0) {
        out.push({ person: c.reporter, centipoints: cp, event: SECURITY_REPORT_ACCEPTED_EVENT, subject: bugCreditSubject(c), policy_version: pp.version });
      }
      continue;
    }
    if (c.kind !== "bug" && c.kind !== "feature") continue;
    if (!validIssue(c) || !bugRates || typeof bugRates !== "object" || Array.isArray(bugRates)) continue;
    const rate = bugRates[c.severity] ?? 0;
    if (typeof rate !== "number" || rate <= 0) continue;
    // Entries come in granted_at order, so everything already paid is at or before `at`.
    // Active trusted reporters (governance/trusted-reporters.yaml) are exempt from the 7-day bug/feature credit cap.
    const trusted = Boolean(activeTrustedReporter({ trusted_reporters: trustedReporters as TrustedReporter[] | undefined }, c.reporter, c.granted_at));
    const at = dayMs(c);
    const history = paidByReporter.get(c.reporter) ?? [];
    const used = history.reduce((sum, h) => (h.at >= at - (BUG_REPORT_CAP_WINDOW_DAYS - 1) * DAY_MS ? sum + h.cp : sum), 0);
    const pay = cap === undefined || trusted ? rate : Math.max(0, Math.min(rate, cap - used));
    if (pay <= 0) continue;
    if (!trusted) {
      history.push({ at, cp: pay });
      paidByReporter.set(c.reporter, history);
    }
    out.push({ person: c.reporter, centipoints: pay, event: BUG_REPORT_ACCEPTED_EVENT, subject: bugCreditSubject(c), policy_version: pp.version });
  }
  return out;
}

/** Answer points: 2 pts (4 for badge holders), capped at 4 pts/person/UTC day (§9.2). */
export function answerPoints(answerer: number, badge: boolean, subject: string, day: string, pp: PointsPolicy, history: PointsHistory = {}): LedgerDraft[] {
  const already = history.answerPointsToday?.(answerer, day) ?? 0;
  const pay = Math.max(0, Math.min(badge ? pp.answer_accepted_badge : pp.answer_accepted, pp.answer_daily_cap - already));
  return pay > 0 ? [{ person: answerer, centipoints: pay, event: "answer-accepted", subject, policy_version: pp.version }] : [];
}

/** All finding ledger drafts for a set of outcomes, sharing one pair-cap counter (REQ-909) and per-target Low/Info decay (`points-9`). */
export function pointsForOutcomes(
  bundles: FindingBundle[],
  outcomes: FindingOutcome[],
  pp: PointsPolicy,
  opts: Omit<FindingPointsOptions, "canonicalReceivedAt">,
  paid?: Map<string, number>,
): LedgerDraft[] {
  const byId = new Map(bundles.map((b) => [b.finding.data.id, b]));
  const sp = strataPolicy(opts.ctx.policy);
  const locusIndex = opts.locusIndex ?? (opts.repo ? buildLocusIndex(opts.repo, sp) : undefined);
  const priorLowByAuthorAnchor = opts.priorLowByAuthorAnchor ?? new Map<string, number>();
  const explicitPaidInCall = paid;
  const explicitPaidTimestamps = opts.paidTimestamps;
  const paidInCall = paid ?? new Map<string, number>();
  const paidTimestamps = opts.paidTimestamps ?? new Map<string, number[]>();
  const dupTimestampsByPerson = new Map<number, number[]>();
  const ordered = [...outcomes].sort((a, b) => {
    const ba = byId.get(a.id)?.finding.data;
    const bb = byId.get(b.id)?.finding.data;
    return String(ba?.created ?? "").localeCompare(String(bb?.created ?? "")) || a.id.localeCompare(b.id);
  });
  const candidates: ReviewPayoutCandidate[] = [];
  const findingSlots: FindingPayoutSlot[][] = [];
  for (const o of ordered) {
    const b = byId.get(o.id);
    if (!b) continue;
    const f = b.finding.data;
    const canon = o.duplicate_of ? byId.get(o.duplicate_of)?.finding.data.created : undefined;
    const atMs = Date.parse(f.created);
    const history: PointsHistory = {
      ...opts.history,
      duplicates30d: (person) => {
        const base = opts.history?.duplicates30d?.(person) ?? 0;
        const list = dupTimestampsByPerson.get(person) ?? [];
        const recent = Number.isFinite(atMs)
          ? list.filter((t) => atMs - t >= 0 && atMs - t <= WINDOW_30D_MS).length
          : list.length;
        return base + recent;
      },
    };
    findingSlots.push(collectFindingPayoutSlots(b, o, pp, { ...opts, history, locusIndex, priorLowByAuthorAnchor, paidTimestamps, canonicalReceivedAt: canon }, candidates));
    if (o.state === "duplicate") {
      const finder = f.authors?.[0];
      const corroborates = canon !== undefined &&
        Math.abs(Date.parse(f.created) - Date.parse(canon)) <= pp.corroboration_window_hours * 3_600_000;
      if (finder !== undefined && !corroborates) {
        const list = dupTimestampsByPerson.get(finder);
        const recMs = Number.isFinite(atMs) ? atMs : 0;
        if (list) list.push(recMs);
        else dupTimestampsByPerson.set(finder, [recMs]);
      }
    }
  }
  const findingCount = candidates.length;
  let objectCandidates: ReviewPayoutCandidate[] | undefined;
  if (opts.repo) {
    const plan = objectReviewPlan(opts.repo, opts.ctx as DeriveContext, pp, opts.history ?? {}, { sp, locusIndex });
    objectCandidates = plan.candidates;
    for (const cand of plan.candidates) candidates.push(cand);
  }
  const pairCap = typeof pp.pair_cap_per_30d === "number" ? pp.pair_cap_per_30d : Number.MAX_SAFE_INTEGER;
  const store: PairCapStore = { inCall: paidInCall, timestamps: paidTimestamps };
  const working = clonePairCapStore(store);
  const admitted = admitReviewCandidates(candidates, working, opts.history ?? {}, pairCap);
  for (let i = 0; i < findingCount; i++) {
    if (admitted[i]) recordPairPayout(store, candidates[i]!);
  }
  if (objectCandidates) {
    setReviewPairPlan({
      explicitPaidInCall,
      explicitPaidTimestamps,
      pairCap,
      history: snapshotHistory(opts.history ?? {}, candidates),
      paidSnapshot: snapshotExplicitPaid(explicitPaidInCall, explicitPaidTimestamps),
      objectCandidates,
      objectAdmitted: candidates.slice(findingCount).map((_, i) => admitted[findingCount + i] === true),
      applied: false,
    });
  } else {
    clearReviewPairPlan(explicitPaidInCall, explicitPaidTimestamps);
  }
  const out: LedgerDraft[] = [];
  findingSlots.forEach((slots) => out.push(...materializeFindingSlots(slots, candidates, admitted)));
  return out;
}

/** A reversal that a decided outcome caused: the reversed credit no longer stands. Counts for tiers (ADR 4004). */
export const REVERSAL_EVENT = "reversal";
/**
 * A reversal that the reconcile made because an amount changed while the outcome still stands: a policy value or a
 * cap changed, a node's links or authors changed, or the acceptance order under a daily cap moved. Same arithmetic
 * as `reversal` (it names the row it reverses), but it is not a reversal for tiers (`reversal_last_30d`).
 */
export const RECONCILE_ADJUST_EVENT = "reconcile-adjust";
/** Whether a ledger event takes back an earlier entry (it carries `reverses`, or `reversal-of:<event>` in a draft). */
export function isReversalEvent(event: string): boolean {
  return event === REVERSAL_EVENT || event === RECONCILE_ADJUST_EVENT;
}

export interface ReconcileOptions {
  /**
   * Whether the outcome behind (person, event, subject) still stands, whatever amount the rules now pay for it
   * (for example a node still accepted but paid 0 under a daily cap). A take-back of such a key is a
   * `reconcile-adjust`. Without it, only a take-back followed by a fresh entry of the same key is one.
   */
  stands?: (d: LedgerDraft) => boolean;
}

/**
 * Bring a posted ledger in line with a recomputed one without editing history (REQ-312, REQ-903, REQ-5104):
 * for each (person, event, subject) whose posted sum differs, append a take-back of the posted sum and,
 * when the new amount is non-zero, a fresh entry. The take-back is a `reversal` when the outcome no longer stands,
 * and a `reconcile-adjust` when only the amount changed.
 */
export function reconcileLedger(posted: LedgerDraft[], desired: LedgerDraft[], policyVersion: string, opts: ReconcileOptions = {}): LedgerDraft[] {
  const key = (e: LedgerDraft) => `${e.person}|${e.event}|${e.subject}`;
  const sum = (list: LedgerDraft[]) => {
    const m = new Map<string, { e: LedgerDraft; cp: number }>();
    for (const e of list) {
      if (isReversalEvent(e.event)) continue;
      const k = key(e);
      m.set(k, { e, cp: (m.get(k)?.cp ?? 0) + e.centipoints });
    }
    return m;
  };
  // Take-backs in the posted ledger carry the reversed event in `note` as "reversal-of:<event>".
  const p = sum(posted);
  for (const e of posted) {
    if (!isReversalEvent(e.event) || !e.note?.startsWith("reversal-of:")) continue;
    const k = `${e.person}|${e.note.slice("reversal-of:".length)}|${e.subject}`;
    const cur = p.get(k);
    if (cur) cur.cp += e.centipoints;
  }
  const d = sum(desired);
  const out: LedgerDraft[] = [];
  for (const k of [...new Set([...p.keys(), ...d.keys()])].sort()) {
    const have = p.get(k)?.cp ?? 0;
    const want = d.get(k);
    if (have === (want?.cp ?? 0)) continue;
    const base = (want ?? p.get(k))?.e;
    if (!base) continue;
    if (have !== 0) {
      const adjust = (want !== undefined && want.cp !== 0) || opts.stands?.(base) === true;
      out.push({ person: base.person, centipoints: -have, event: adjust ? RECONCILE_ADJUST_EVENT : REVERSAL_EVENT, subject: base.subject, policy_version: policyVersion, note: `reversal-of:${base.event}` });
    }
    if (want && want.cp !== 0) out.push({ ...want.e, centipoints: want.cp, policy_version: policyVersion });
  }
  return out;
}
