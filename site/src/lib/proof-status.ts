// Proof display status helper (REQ-908, issue #38151): separates statement-check review quorum status
// from formal prover verification so PRF-* headers never contradict AutoReviewSection.astro.
import { nodeDecisionOutcome, type DecisionFrontMatter, type NodeStatus, type RecordFile } from "@shrincs/checker";

export interface ProofDesignationLike {
  prover_verification?: { at?: string; by?: string | null; evidence?: string } | null;
  prover_verified?: boolean;
}

export interface ProofStatusInput {
  id: string;
  type: string;
  /** Generic node status derived from object reviews and decisions (`deriveNodeStatus`). */
  nodeStatus: NodeStatus | null;
  designation?: ProofDesignationLike | null;
  decisions?: readonly RecordFile<DecisionFrontMatter>[];
}

export interface ProofDisplayStatus {
  /** Statement-check review status from generic node derivation (e.g. `"accepted"` once quorum is met). */
  statementReviews: NodeStatus;
  /** Formal REQ-908 prover verification status recorded on the automatic designation. */
  proverVerification: "verified" | "pending";
  /** True when an active maintainer decision accepts this proof. */
  acceptedByDecision: boolean;
  /** True when formal REQ-908 acceptance requirements are met (prover verification + quorum, or accepting decision). */
  formallyAccepted: boolean;
  /**
   * True when statement reviews reached `"accepted"` without formal prover verification or an accepting maintainer
   * decision, so the UI must display separate `Statement reviews` and `Prover verification` fields instead of an
   * unqualified `Status: accepted` header.
   */
  splitHeader: boolean;
}

export function deriveProofStatus(input: ProofStatusInput): ProofDisplayStatus | null {
  if (input.type !== "proof" || input.nodeStatus === null) return null;
  const proverVerified = Boolean(input.designation?.prover_verification || input.designation?.prover_verified === true);
  const dec = input.decisions && input.decisions.length > 0 ? nodeDecisionOutcome(input.id, [...input.decisions]) : undefined;
  const acceptedByDecision = dec?.status === "accepted";
  const formallyAccepted = input.nodeStatus === "accepted" && (proverVerified || acceptedByDecision);
  return {
    statementReviews: input.nodeStatus,
    proverVerification: proverVerified ? "verified" : "pending",
    acceptedByDecision,
    formallyAccepted,
    splitHeader: input.nodeStatus === "accepted" && !formallyAccepted,
  };
}
