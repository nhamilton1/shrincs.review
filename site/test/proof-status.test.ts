// REQ-908 proof status display helper (issue #38151): distinguishes statement-review quorum from formal prover
// verification so PRF-* pages do not show an unqualified "Status: accepted" while automatic review says undecided.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { DecisionFrontMatter, RecordFile } from "@shrincs/checker";
import { deriveProofStatus } from "../src/lib/proof-status.ts";

function makeDecision(
  subject: string,
  outcome: DecisionFrontMatter["outcome"],
  over: Partial<DecisionFrontMatter> = {},
): RecordFile<DecisionFrontMatter> {
  return {
    path: `decisions/DEC-${subject}.md`,
    body: "",
    data: {
      id: "DEC-000001",
      type: "decision",
      title: `Decision for ${subject}`,
      subject,
      kind: "status",
      outcome,
      authors: [1],
      created: "2026-12-15",
      license: "MIT",
      ...over,
    } as DecisionFrontMatter,
  };
}

describe("deriveProofStatus", () => {
  it("splits statement-review quorum from pending prover verification on unverified PRF-* nodes", () => {
    const res = deriveProofStatus({
      id: "PRF-000010",
      type: "proof",
      nodeStatus: "accepted",
      designation: { prover_verification: null },
      decisions: [],
    });
    expect(res).toEqual({
      statementReviews: "accepted",
      proverVerification: "pending",
      acceptedByDecision: false,
      formallyAccepted: false,
      splitHeader: true,
    });
  });

  it("also splits when a PRF-* node has statement-review quorum and no designation yet", () => {
    const res = deriveProofStatus({
      id: "PRF-000010",
      type: "proof",
      nodeStatus: "accepted",
      designation: undefined,
      decisions: [],
    });
    expect(res).toEqual({
      statementReviews: "accepted",
      proverVerification: "pending",
      acceptedByDecision: false,
      formallyAccepted: false,
      splitHeader: true,
    });
  });

  it("marks PRF-* formally accepted when prover_verification is recorded on the designation", () => {
    const res = deriveProofStatus({
      id: "PRF-000010",
      type: "proof",
      nodeStatus: "accepted",
      designation: {
        prover_verification: { at: "2026-12-15T19:00:00Z", by: "lean4-verifier" },
      },
      decisions: [],
    });
    expect(res).toEqual({
      statementReviews: "accepted",
      proverVerification: "verified",
      acceptedByDecision: false,
      formallyAccepted: true,
      splitHeader: false,
    });
  });

  it("marks PRF-* formally accepted when prover_verified boolean is true", () => {
    const res = deriveProofStatus({
      id: "PRF-000010",
      type: "proof",
      nodeStatus: "accepted",
      designation: { prover_verified: true },
      decisions: [],
    });
    expect(res).toEqual({
      statementReviews: "accepted",
      proverVerification: "verified",
      acceptedByDecision: false,
      formallyAccepted: true,
      splitHeader: false,
    });
  });

  it("respects an accepting maintainer decision even without recorded prover verification", () => {
    const res = deriveProofStatus({
      id: "PRF-000010",
      type: "proof",
      nodeStatus: "accepted",
      designation: { prover_verification: null },
      decisions: [makeDecision("PRF-000010", "accepted")],
    });
    expect(res).toEqual({
      statementReviews: "accepted",
      proverVerification: "pending",
      acceptedByDecision: true,
      formallyAccepted: true,
      splitHeader: false,
    });
  });

  it("ignores credit-only decisions when checking maintainer acceptance", () => {
    const res = deriveProofStatus({
      id: "PRF-000010",
      type: "proof",
      nodeStatus: "accepted",
      designation: { prover_verification: null },
      decisions: [makeDecision("PRF-000010", "accepted", { kind: "credit" })],
    });
    expect(res).toEqual({
      statementReviews: "accepted",
      proverVerification: "pending",
      acceptedByDecision: false,
      formallyAccepted: false,
      splitHeader: true,
    });
  });

  it("does not split header when PRF-* is draft, rejected, or deprecated", () => {
    for (const status of ["draft", "rejected", "deprecated"] as const) {
      const res = deriveProofStatus({
        id: "PRF-000010",
        type: "proof",
        nodeStatus: status,
        designation: { prover_verification: null },
        decisions: [],
      });
      expect(res).toEqual({
        statementReviews: status,
        proverVerification: "pending",
        acceptedByDecision: false,
        formallyAccepted: false,
        splitHeader: false,
      });
    }
  });

  it("returns null for non-proof nodes or null status", () => {
    expect(
      deriveProofStatus({
        id: "CON-000001",
        type: "concept",
        nodeStatus: "accepted",
        designation: null,
        decisions: [],
      }),
    ).toBeNull();
    expect(
      deriveProofStatus({
        id: "PRF-000010",
        type: "proof",
        nodeStatus: null,
        designation: null,
        decisions: [],
      }),
    ).toBeNull();
  });
});

describe("NodeView.astro proof status rendering", () => {
  it("renders separate Statement reviews and Prover verification fields when proofStatus splits the header", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/components/NodeView.astro"), "utf8");
    expect(src).toContain("proofStatus");
    expect(src).toContain("Statement reviews");
    expect(src).toContain("Prover verification");
  });
});
