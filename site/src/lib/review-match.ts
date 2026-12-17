// Pure classification of a counted finding review against the ledger's review penalty rules
// (checker/src/points.ts). Kept free of record/snapshot loading so the matrix can be tested directly.
import type { FindingOutcome, PointsPolicy, Severity, VerdictKind } from "@shrincs/checker";

export type MatchResult = "matched" | "mismatched" | "not-penalized" | "pending" | "not-counted";

export const REVIEW_SUPPORT_VERDICTS: ReadonlySet<VerdictKind> = new Set(["valid", "valid-narrower"]);
export const REVIEW_REFUTE_VERDICTS: ReadonlySet<VerdictKind> = new Set(["invalid", "not-reproducible", "out-of-scope", "trivial"]);

export type ReviewMatchOutcome = Pick<
  FindingOutcome,
  "state" | "claimed_severity" | "verified_severity" | "refutation_kind" | "withdrawn_after_refutation" | "duplicate_of"
>;

export type ReviewPenaltyPolicy = Pick<PointsPolicy, "review_mismatched_accept" | "review_mismatched_refute">;

const penaltyAt = (map: Record<Severity, number> | undefined, severity: Severity): boolean => (map?.[severity] ?? 0) < 0;

/**
 * Classify one counted review's match against its finding's outcome, aligned with the
 * `review-mismatched` ledger drafts that `findingPoints` (checker/src/points.ts) actually posts:
 * - accepted: supporters match; refuters mismatch when review_mismatched_refute is negative;
 *   duplicate-of is neither supporter nor refuter and is not penalized.
 * - refuted, and withdrawn after refutation: a trivial-free informational/low closure posts no
 *   review-mismatched_accept, so supporters are not penalized and only trivial voters match;
 *   otherwise refuters match and supporters mismatch when review_mismatched_accept is negative.
 *   duplicate-of is not penalized in either case.
 * - duplicate: only a duplicate-of naming the outcome's canonical finding matches; the ledger
 *   posts no review-mismatched for any other counted verdict.
 * - withdrawn without refutation: the ledger posts no review entries, so none are penalized.
 * - other states: pending, matching points.ts's empty default branch for non-settled states.
 */
export function classifyReviewMatch(
  outcome: ReviewMatchOutcome,
  verdict: VerdictKind,
  duplicateOf: string | null | undefined,
  points: ReviewPenaltyPolicy,
): MatchResult {
  const isSupport = REVIEW_SUPPORT_VERDICTS.has(verdict);
  const isRefute = REVIEW_REFUTE_VERDICTS.has(verdict);
  if (outcome.state === "accepted") {
    if (isSupport) return "matched";
    if (!isRefute) return "not-penalized";
    const severity = outcome.verified_severity ?? outcome.claimed_severity;
    return penaltyAt(points.review_mismatched_refute, severity) ? "mismatched" : "not-penalized";
  }
  if (outcome.state === "refuted" || outcome.state === "withdrawn") {
    if (outcome.state === "withdrawn" && outcome.withdrawn_after_refutation !== true) return "not-penalized";
    const trivialIsFree = outcome.refutation_kind === "trivial"
      && (outcome.claimed_severity === "informational" || outcome.claimed_severity === "low");
    if (isRefute) return "matched";
    if (!trivialIsFree && isSupport) {
      return penaltyAt(points.review_mismatched_accept, outcome.claimed_severity) ? "mismatched" : "not-penalized";
    }
    return "not-penalized";
  }
  if (outcome.state === "duplicate") {
    return verdict === "duplicate-of" && duplicateOf === outcome.duplicate_of ? "matched" : "not-penalized";
  }
  return "pending";
}

/** Display text for `MatchResult` on finding and profile pages. */
export function reviewMatchLabel(result: MatchResult): string {
  return result === "not-penalized" ? "not penalized" : result;
}

export type OutcomeMatchResult = "matched" | "mismatched" | "pending";

/**
 * Outcome agreement only (§3.7.1 matched_final), as `mark_matched` in rust-api/src/tasks.rs records it for
 * `review_history`: a counted review on an accepted, refuted or duplicate finding is decided; it matches when its
 * verdict points the same way as the outcome. Penalty exemptions do not remove a counted review from the match-rate
 * denominator, and a withdrawn finding has no matched_final side (pending). Used by `reviewerBoard`.
 */
export function classifyOutcomeMatch(
  outcome: Pick<FindingOutcome, "state" | "duplicate_of">,
  verdict: VerdictKind,
  duplicateOf: string | null | undefined,
): OutcomeMatchResult {
  if (outcome.state === "accepted") return REVIEW_SUPPORT_VERDICTS.has(verdict) ? "matched" : "mismatched";
  if (outcome.state === "refuted") return REVIEW_REFUTE_VERDICTS.has(verdict) ? "matched" : "mismatched";
  if (outcome.state === "duplicate") {
    return verdict === "duplicate-of" && duplicateOf === outcome.duplicate_of ? "matched" : "mismatched";
  }
  return "pending";
}
