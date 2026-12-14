// Points (01 §9.1–9.3, REQ-901–909, policy/points.yaml). Pure: outcomes in, ledger entry drafts out.
// All amounts are integer centipoints. The API assigns seq/time and appends; nothing is edited (REQ-903).
import { deriveFinding, deriveNodeStatus, isAmnestyPromotedGraveyard, nodeAcceptedAt, supersessions, type CountedReview, type DeriveContext, type FindingOutcome } from "./derive.ts";
import {
  buildLocusIndex,
  classifyRecordMission,
  strataPolicy,
  type LocusIndex,
  type MissionClassification,
} from "./knowledge-web.ts";
import {
  SEVERITIES,
  STRATA,
  type CommonFrontMatter,
  type FindingBundle,
  type FindingFrontMatter,
  type Link,
  type MissionTier,
  type PinRef,
  type PointsPolicy,
  type RecordFile,
  type RepoContent,
  type ReviewFrontMatter,
  type Severity,
  type Stratum,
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

/**
 * Split an integer total by weights. Each share is rounded half-even; any residue from rounding is then
 * assigned ±1 centipoint at a time by largest remainder (ties: earlier index), so the parts always sum
 * exactly to the total (REQ-906: a split never raises the total). ADR-1004.
 */
export function splitHalfEven(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0 || sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const parts = raw.map(roundHalfEven);
  let diff = total - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) })).sort((a, b) => (diff > 0 ? b.rem - a.rem : a.rem - b.rem) || a.i - b.i);
  for (let k = 0; diff !== 0 && k < order.length * 2; k++) {
    const idx = order[k % order.length]?.i ?? 0;
    const step = diff > 0 ? 1 : -1;
    parts[idx] = (parts[idx] ?? 0) + step;
    diff -= step;
  }
  return parts;
}

/** Finder shares from co_finder_shares (REQ-907) or equal. */
export function finderShares(bundle: FindingBundle): { person: number; weight: number }[] {
  const f = bundle.finding.data;
  const shares = f.co_finder_shares;
  return (f.authors ?? []).map((a) => ({ person: a, weight: shares ? (shares[String(a)] ?? 0) : 1 }));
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
  f: Pick<FindingFrontMatter, "finding_type" | "targets" | "links">,
  verifiedSeverity: Severity,
  cls: Pick<MissionClassification, "stratum" | "sublayer" | "missionTier">,
  pp: Partial<PointsPolicy>,
): boolean {
  const cfg = pp.upgrade_hazard_bonus;
  if (!cfg || typeof cfg.multiplier !== "number" || cfg.multiplier <= 1) return false;
  const minSev = cfg.min_severity ?? "medium";
  if ((SEV_RANK[verifiedSeverity] ?? 0) < (SEV_RANK[minSev] ?? 2)) return false;

  const isCorePerimeter = cls.stratum === "core-protocol" || cls.stratum === "core-consensus" || cls.stratum === "core-node";
  if (isCorePerimeter && (f.finding_type === "discrepancy" || f.finding_type === "ambiguity")) return true;
  if (
    cls.stratum === "core-node" &&
    (cls.sublayer === "node-p2p-propagation" || cls.sublayer === "node-resource-monitoring" || cls.sublayer === "node-reference-wallet")
  ) {
    return true;
  }
  if (cls.stratum === "core-consensus" && (cls.sublayer === "consensus-validation" || cls.sublayer === "consensus-csm")) {
    return true;
  }
  const refs = [...(f.targets ?? []), ...(f.links ?? []).map((l) => l.target)];
  if (refs.some((r) => UPGRADE_STATE_ANCHOR_RE.test(r))) return true;
  if (
    cls.missionTier === "core-libraries" &&
    (f.finding_type === "sec" || refs.some((r) => /(-state|-counter|-psbt|-recovery|-file-store)/.test(r)))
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

export interface FindingPointsOptions {
  ctx: Pick<DeriveContext, "people"> & { policy?: DeriveContext["policy"] };
  history?: PointsHistory;
  /** When this finding is a duplicate: the canonical finding's receipt time, for the 24 h corroboration window. */
  canonicalReceivedAt?: string;
  /** Optional repo or precomputed locus index for mission-tier attribution. */
  repo?: RepoContent;
  locusIndex?: LocusIndex;
}

/**
 * Ledger drafts for one decided finding (§9.2). Non-terminal states yield nothing (REQ-901).
 * Pair cap and linked-people rules (REQ-909) apply to every review/refutation payout; the per-pair counts
 * include payouts made earlier in the same call through `paidInCall`.
 */
export function findingPoints(bundle: FindingBundle, outcome: FindingOutcome, pp: PointsPolicy, opts: FindingPointsOptions, paidInCall = new Map<string, number>()): LedgerDraft[] {
  const f = bundle.finding.data;
  const v = pp.version;
  const out: LedgerDraft[] = [];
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
    },
    locus,
    sp,
    pp,
  );
  const mMult = missionMultiplier(pp, cls.missionTier);

  const toFinders = (total: number, event: string) => {
    splitHalfEven(total, shares.map((s) => s.weight)).forEach((cp, i) => {
      const person = shares[i]?.person;
      if (person !== undefined && cp !== 0) out.push({ person, centipoints: cp, event, subject: f.id, policy_version: v });
    });
  };
  const h = opts.history ?? {};
  const isLinked = (reviewer: number) => {
    return authors.some((a) => h.linked?.(reviewer, a) === true);
  };
  /** Whether a payout to `reviewer` is allowed; records it against the pair when it is. */
  const mayPay = (reviewer: number): string | undefined => {
    if (isLinked(reviewer)) return "linked";
    const author = authors[0] ?? 0;
    const key = `${reviewer}|${author}`;
    const prior = (h.pairPaid?.(reviewer, author) ?? 0) + (paidInCall.get(key) ?? 0);
    if (prior >= pp.pair_cap_per_30d) return "pair-cap";
    paidInCall.set(key, (paidInCall.get(key) ?? 0) + 1);
    return undefined;
  };
  const counted = outcome.reviews.filter((r) => r.counted);
  const supporters = counted.filter((x) => x.verdict === "valid" || x.verdict === "valid-narrower");
  const refuters = counted.filter((r) => r.verdict === "invalid" || r.verdict === "not-reproducible" || r.verdict === "out-of-scope");

  const refutation = (claimed: Severity) => {
    const penalty = pp.finding_refuted[claimed];
    toFinders(penalty, "finding-refuted");
    const wrongAcceptPenalty = pp.review_mismatched_accept?.[claimed] ?? 0;
    let wrongAcceptTotal = 0;
    if (wrongAcceptPenalty < 0) {
      for (const r of supporters) {
        out.push({ person: r.reviewer, centipoints: wrongAcceptPenalty, event: "review-mismatched", subject: f.id, policy_version: v, note: r.id });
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
      const reason = mayPay(r.reviewer);
      // Capped or linked shares are simply not paid: the pool is never redistributed, so the sum stays ≤ 0.
      if (!reason) out.push({ person: r.reviewer, centipoints: parts[i] ?? 0, event, subject: f.id, policy_version: v, note: r.id });
    });
  };

  switch (outcome.state) {
    case "accepted": {
      const s = outcome.verified_severity ?? f.claimed_severity;
      const overclaimed = (SEV_RANK[f.claimed_severity] ?? 0) - (SEV_RANK[s] ?? 0) >= 2;
      const haircut = overclaimed && typeof pp.overclaim_haircut === "number" && pp.overclaim_haircut > 0 && pp.overclaim_haircut <= 1
        ? pp.overclaim_haircut
        : 1;
      const hazardMult = isUpgradeHazardFinding(f, s, cls, pp) ? (pp.upgrade_hazard_bonus?.multiplier ?? 1) : 1;
      const finderAward = roundHalfEven(pp.finding_accepted[s] * mMult * hazardMult * haircut);
      const baseReviewAward = roundHalfEven(pp.review_matched_accept[s] * mMult);
      const calibBonus = overclaimed && typeof pp.review_calibration_bonus === "number" && pp.review_calibration_bonus > 0
        ? roundHalfEven(pp.review_calibration_bonus * mMult)
        : 0;
      toFinders(finderAward, "finding-accepted");
      for (const r of supporters) {
        if (!mayPay(r.reviewer)) {
          const calibrated = overclaimed && (r.verdict === "valid-narrower" || r.level === s);
          const reviewAward = baseReviewAward + (calibrated ? calibBonus : 0);
          if (reviewAward !== 0) {
            out.push({ person: r.reviewer, centipoints: reviewAward, event: "review-matched", subject: f.id, policy_version: v, note: r.id });
          }
        }
      }
      const wrongRefutePenalty = pp.review_mismatched_refute?.[s] ?? 0;
      if (wrongRefutePenalty < 0) {
        for (const r of refuters) {
          out.push({ person: r.reviewer, centipoints: wrongRefutePenalty, event: "review-mismatched", subject: f.id, policy_version: v, note: r.id });
        }
      }
      break;
    }
    case "refuted":
      refutation(f.claimed_severity);
      break;
    case "withdrawn":
      if (outcome.withdrawn_after_refutation) refutation(f.claimed_severity);
      break;
    case "duplicate": {
      for (const r of counted.filter((x) => x.verdict === "duplicate-of" && x.duplicate_of === outcome.duplicate_of)) {
        if (!mayPay(r.reviewer)) out.push({ person: r.reviewer, centipoints: pp.review_matched_duplicate, event: "review-matched", subject: f.id, policy_version: v, note: r.id });
      }
      const finder = authors[0];
      const corroborates = opts.canonicalReceivedAt !== undefined &&
        Math.abs(Date.parse(f.created) - Date.parse(opts.canonicalReceivedAt)) <= pp.corroboration_window_hours * 3_600_000;
      if (finder !== undefined && !corroborates && (h.duplicates30d?.(finder) ?? 0) >= pp.duplicate_free_count_30d) {
        out.push({ person: finder, centipoints: pp.duplicate_spam_penalty, event: "finding-duplicate-spam", subject: f.id, policy_version: v });
      }
      break;
    }
    default:
      break;
  }
  return out;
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

/** Ledger event of a cross-stratum breadth milestone bonus (points-8). Not an accepted output for tiers. */
export const BREADTH_BONUS_EVENT = "breadth-bonus";

/**
 * Events `objectPoints` owns. Settlement reconciles the posted ledger against it for exactly these events, so a
 * hand-posted entry under one of them is treated like any other posted entry of that event.
 */
export const OBJECT_POINT_EVENTS: readonly string[] = [
  "graph-accepted", "null-result-accepted", "failed-refutation-accepted", "vectors-accepted", "adapter-accepted", "explainer-approved",
  "web-digest-accepted", "web-topic-accepted", "object-review-matched", "object-review-mismatched", "object-rejected",
  "bug-report-accepted", "breadth-bonus",
];

const HIGH_EFFORT_DELIVERABLE_RE = /^(TVS|ADP|EXP|DIG|TOP)-/;

const OBJECT_SUPPORT = new Set(["valid", "valid-narrower"]);
const OBJECT_REFUTE = new Set(["invalid", "not-reproducible", "out-of-scope"]);

export interface MatchedObjectReview {
  subject: string;
  reviewer: number;
  /** The reviewer's earliest matching review record of this object. */
  review: string;
  /** Decided status of the reviewed object ("accepted" or "rejected"). */
  outcome?: "accepted" | "rejected";
}

/** Graveyard kinds that are paid deliverables and get object reviews (`null_result_accepted`, `failed_refutation_accepted`). */
export const REVIEWED_GRAVEYARD_KINDS: readonly string[] = ["null-result", "failed-refutation"];

/**
 * Object reviews whose verdict agrees with the decided outcome of the object they review, one per reviewer and
 * object (owner decision 2026-12-12).
 */
export function matchedObjectReviews(repo: RepoContent, ctx: DeriveContext): MatchedObjectReview[] {
  const sup = supersessions(repo);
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
    const status = deriveNodeStatus(evalNode, reviews, ctx, amnesty ? undefined : sup.get(id), repo.decisions);
    const side = status === "accepted" ? OBJECT_SUPPORT : status === "rejected" ? OBJECT_REFUTE : undefined;
    if (!side || (status !== "accepted" && status !== "rejected")) continue;
    const seen = new Set<number>();
    const ordered = [...reviews].sort((a, b) => String(a.data.created ?? "").localeCompare(String(b.data.created ?? "")) || String(a.data.id ?? "").localeCompare(String(b.data.id ?? "")));
    for (const r of ordered) {
      const reviewer = r.data.authors?.[0];
      if (typeof reviewer !== "number" || !Number.isInteger(reviewer) || authors.includes(reviewer) || seen.has(reviewer)) continue;
      if (!side.has(String(r.data.verdict ?? ""))) continue;
      seen.add(reviewer);
      out.push({ subject: id, reviewer, review: String(r.data.id ?? ""), outcome: status });
    }
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject) || a.reviewer - b.reviewer);
}

/**
 * Object reviews that took the losing side on a decided non-amnesty object (and posted no matching review on the
 * winning side), one per reviewer and object.
 */
export function mismatchedObjectReviews(repo: RepoContent, ctx: DeriveContext): MatchedObjectReview[] {
  const sup = supersessions(repo);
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
    const status = deriveNodeStatus(n, reviews, ctx, sup.get(id), repo.decisions);
    if (status !== "accepted" && status !== "rejected") continue;
    const winSide = status === "accepted" ? OBJECT_SUPPORT : OBJECT_REFUTE;
    const loseSide = status === "accepted" ? OBJECT_REFUTE : OBJECT_SUPPORT;
    const ordered = [...reviews].sort((a, b) => String(a.data.created ?? "").localeCompare(String(b.data.created ?? "")) || String(a.data.id ?? "").localeCompare(String(b.data.id ?? "")));
    const winners = new Set<number>();
    for (const r of ordered) {
      const reviewer = r.data.authors?.[0];
      if (typeof reviewer === "number" && Number.isInteger(reviewer) && winSide.has(String(r.data.verdict ?? ""))) winners.add(reviewer);
    }
    const seen = new Set<number>();
    for (const r of ordered) {
      const reviewer = r.data.authors?.[0];
      if (typeof reviewer !== "number" || !Number.isInteger(reviewer) || authors.includes(reviewer) || winners.has(reviewer) || seen.has(reviewer)) continue;
      if (!loseSide.has(String(r.data.verdict ?? ""))) continue;
      seen.add(reviewer);
      out.push({ subject: id, reviewer, review: String(r.data.id ?? ""), outcome: status });
    }
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject) || a.reviewer - b.reviewer);
}

/** Quorum-rejected non-amnesty objects (curated nodes, deliverables, and graveyard claims) and their authors. */
export function rejectedObjects(repo: RepoContent, ctx: DeriveContext): { subject: string; authors: number[] }[] {
  const sup = supersessions(repo);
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
    if (deriveNodeStatus(n, reviews, ctx, sup.get(id), repo.decisions) !== "rejected") continue;
    out.push({ subject: id, authors });
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject));
}

/** Nodes on `main` and the graveyard records that get object reviews: the objects whose reviews can be matched. */
export function reviewedObjects(repo: RepoContent): RecordFile<CommonFrontMatter>[] {
  return [...repo.nodes, ...repo.graveyard.filter((g) => REVIEWED_GRAVEYARD_KINDS.includes(String(g.data.kind))) as RecordFile<CommonFrontMatter>[]];
}

export interface ObjectPointsFacts {
  /** Centipoints fixed at lease time (REQ-904) for the lease that reserved this deliverable's ID. Absent = none locked. */
  pointsLocked?: (subjectId: string) => number | null | undefined;
  /** Optional pre-derived finding outcomes so settlement does not re-derive findings for breadth milestones. */
  findingOutcomes?: FindingOutcome[];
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
 * Accepted curated nodes and deliverables in a repo, in settlement order (acceptance instant, then ID). "Accepted"
 * is the published derived status (`deriveNodeStatus`: counted object reviews and the ADR 0035 designation);
 * deprecated or superseded nodes are not accepted. Proofs (`PRF-`) are left out: their REQ-908 rule (checker
 * verdict plus statement-check quorum) is not what `deriveNodeStatus` evaluates.
 */
export function acceptedObjects(repo: RepoContent, ctx: DeriveContext): AcceptedObject[] {
  const sup = supersessions(repo);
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
    else consider(n, prefix === "TVS" ? "vectors-accepted" : prefix === "ADP" ? "adapter-accepted" : prefix === "EXP" ? "explainer-approved" : prefix === "DIG" ? "web-digest-accepted" : prefix === "TOP" ? "web-topic-accepted" : undefined);
  }
  for (const g of repo.graveyard) {
    consider(g as RecordFile<CommonFrontMatter>, g.data.kind === "null-result" ? "null-result-accepted" : g.data.kind === "failed-refutation" ? "failed-refutation-accepted" : undefined);
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.subject.localeCompare(b.subject));
}

const DELIVERABLE_KIND: Record<string, DeliverableInput["kind"]> = {
  "null-result-accepted": "null-result", "failed-refutation-accepted": "failed-refutation", "vectors-accepted": "vectors",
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

  for (const a of accepted) {
    if (a.event === "null-result-accepted" || a.event === "failed-refutation-accepted") continue;
    const st = objectStrata.get(a.subject) ?? "core-protocol";
    for (const author of a.authors) addOutput(author, st);
  }

  const outcomesById = findingOutcomes ? new Map(findingOutcomes.map((o) => [o.id, o])) : null;
  for (const b of repo.findings) {
    const o = outcomesById ? outcomesById.get(b.finding.data.id) : deriveFinding(b, ctx);
    if (o?.state !== "accepted") continue;
    const f = b.finding.data;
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
      },
      locusIndex,
      sp,
      pp,
    );
    for (const author of cleanAuthors(f.authors)) addOutput(author, cls.stratum);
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
        explicitStratum: typeof d.stratum === "string" && (STRATA as readonly string[]).includes(d.stratum) ? (d.stratum as Stratum) : undefined,
      },
      locusIndex,
      sp,
      pp,
    );
  };

  const accepted = acceptedObjects(repo, ctx);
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
  const nullDailyCap = typeof pp.null_result_daily_cap === "number" ? pp.null_result_daily_cap : Number.MAX_SAFE_INTEGER;
  const failedRefDailyCap = typeof pp.failed_refutation_daily_cap === "number" ? pp.failed_refutation_daily_cap : Number.MAX_SAFE_INTEGER;

  for (const a of accepted) {
    const kind = DELIVERABLE_KIND[a.event];
    if (!kind) continue;
    if (kind === "null-result") {
      const cls = objectClass.get(a.subject)!;
      const prior = priorNullByAnchor.get(cls.anchorTarget) ?? 0;
      priorNullByAnchor.set(cls.anchorTarget, prior + 1);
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
    } else if (kind === "vectors" || kind === "adapter") {
      // REQ-904: the amount fixed at lease time when the lease locked one. A lease on a `by-outcome` task (or no
      // lease) fixed nothing; then the policy's by-outcome amount applies (owner decision 2026-12-12, issue #584).
      const locked = facts.pointsLocked?.(a.subject);
      const amount = typeof locked === "number" ? locked : kind === "vectors" ? pp.vectors_by_outcome : pp.adapter_by_outcome;
      if (typeof amount !== "number") continue;
      out.push(...deliverablePoints({ kind, subject: a.subject, authors: a.authors, points_locked: amount }, pp));
    } else {
      out.push(...deliverablePoints({ kind, subject: a.subject, authors: a.authors }, pp));
    }
  }

  const baseObjReview = pp.review_matched_object ?? 0;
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
    for (const m of matchedObjectReviews(repo, ctx)) {
      const isDeliv = HIGH_EFFORT_DELIVERABLE_RE.test(m.subject);
      let cp: number;
      if (m.outcome === "rejected") {
        const cls = objectClass.get(m.subject) ?? classifyObj(m.subject);
        const rawRefute = isDeliv ? delivObjRefute : baseObjRefute;
        cp = baseObjReview === 0 && typeof pp.review_matched_object_refute !== "number"
          ? 0
          : roundHalfEven(rawRefute * Math.max(1, missionMultiplier(pp, cls.missionTier)));
      } else {
        cp = baseObjReview === 0 && typeof pp.review_matched_deliverable !== "number"
          ? 0
          : (isDeliv ? delivObjReview : baseObjReview);
      }
      if (cp > 0) {
        out.push({ person: m.reviewer, centipoints: cp, event: OBJECT_REVIEW_MATCHED_EVENT, subject: m.subject, policy_version: pp.version, note: m.review });
      }
    }
  }

  const mismatchObjPenalty = pp.review_mismatched_object ?? 0;
  if (mismatchObjPenalty < 0 && baseObjReview > 0) {
    for (const m of mismatchedObjectReviews(repo, ctx)) {
      out.push({ person: m.reviewer, centipoints: mismatchObjPenalty, event: OBJECT_REVIEW_MISMATCHED_EVENT, subject: m.subject, policy_version: pp.version, note: m.review });
    }
  }

  const rejPen = pp.object_rejected_penalty;
  if (rejPen) {
    for (const rej of rejectedObjects(repo, ctx)) {
      const penalty = HIGH_EFFORT_DELIVERABLE_RE.test(rej.subject)
        ? (rejPen.deliverable ?? 0)
        : rej.subject.startsWith("GRV-")
          ? (rejPen.graveyard ?? 0)
          : (rejPen.graph ?? 0);
      if (typeof penalty === "number" && penalty < 0) {
        splitHalfEven(penalty, rej.authors.map(() => 1)).forEach((cp, i) => {
          const person = rej.authors[i];
          if (person !== undefined && cp !== 0) {
            out.push({ person, centipoints: cp, event: OBJECT_REJECTED_EVENT, subject: rej.subject, policy_version: pp.version });
          }
        });
      }
    }
  }

  const bugRates = pp.bug_report_accepted;
  if (bugRates && typeof bugRates === "object" && !Array.isArray(bugRates)) {
    const credits = [...(repo.governance?.bug_credits ?? [])].sort((a, b) => a.issue - b.issue || a.reporter - b.reporter);
    for (const c of credits) {
      if (!Number.isInteger(c.issue) || c.issue < 1 || !Number.isInteger(c.reporter) || c.reporter < 1) continue;
      const centipoints = bugRates[c.severity] ?? 0;
      if (typeof centipoints === "number" && centipoints > 0) {
        out.push({ person: c.reporter, centipoints, event: BUG_REPORT_ACCEPTED_EVENT, subject: `ISSUE-${c.issue}`, policy_version: pp.version });
      }
    }
  }

  out.push(...breadthBonusPoints(repo, ctx, pp, accepted, locusIndex, objectStrata, facts.findingOutcomes));
  return out;
}

/** Answer points: 2 pts (4 for badge holders), capped at 4 pts/person/UTC day (§9.2). */
export function answerPoints(answerer: number, badge: boolean, subject: string, day: string, pp: PointsPolicy, history: PointsHistory = {}): LedgerDraft[] {
  const already = history.answerPointsToday?.(answerer, day) ?? 0;
  const pay = Math.max(0, Math.min(badge ? pp.answer_accepted_badge : pp.answer_accepted, pp.answer_daily_cap - already));
  return pay > 0 ? [{ person: answerer, centipoints: pay, event: "answer-accepted", subject, policy_version: pp.version }] : [];
}

/** All finding ledger drafts for a set of outcomes, sharing one pair-cap counter (REQ-909). */
export function pointsForOutcomes(
  bundles: FindingBundle[],
  outcomes: FindingOutcome[],
  pp: PointsPolicy,
  opts: Omit<FindingPointsOptions, "canonicalReceivedAt">,
): LedgerDraft[] {
  const byId = new Map(bundles.map((b) => [b.finding.data.id, b]));
  const paid = new Map<string, number>();
  const sp = strataPolicy(opts.ctx.policy);
  const locusIndex = opts.locusIndex ?? (opts.repo ? buildLocusIndex(opts.repo, sp) : undefined);
  const out: LedgerDraft[] = [];
  for (const o of outcomes) {
    const b = byId.get(o.id);
    if (!b) continue;
    const canon = o.duplicate_of ? byId.get(o.duplicate_of)?.finding.data.created : undefined;
    out.push(...findingPoints(b, o, pp, { ...opts, locusIndex, canonicalReceivedAt: canon }, paid));
  }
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
