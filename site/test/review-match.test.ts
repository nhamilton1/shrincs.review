// Issue #36401 Part B: profile "mismatched" labels must match the ledger's review penalty rules.
// review-mismatched is only posted for supporters on a standard refutation, refuters on an accepted
// finding, and never for duplicate-of verdicts or duplicate outcomes' non-matching reviews; a
// trivial-free Low/Informational refutation posts no review-mismatched_accept either.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  VERDICTS,
  deriveFinding,
  emptySnapshot,
  findingPoints,
  type FindingBundle,
  type FindingOutcome,
  type FindingState,
  type PointsPolicy,
  type Severity,
  type VerdictKind,
} from "@shrincs/checker";
import {
  classifyOutcomeMatch,
  classifyReviewMatch,
  reviewMatchLabel,
  type MatchResult,
  type ReviewMatchOutcome,
  type ReviewPenaltyPolicy,
} from "../src/lib/review-match.ts";
import { bundle, ctx, decisionRec, emptyRepo, findingData, policy, rec, reviewRec } from "../../checker/test/fixtures.ts";
import { writePreloadedRepo } from "../src/lib/preload.ts";

const REAL_POINTS = policy.points as unknown as PointsPolicy;
const F = "FND-000001";
const CANON = "FND-000009";
const OTHER = "FND-000010";

const scenarioOutcome = (
  state: FindingState,
  claimed: Severity,
  extra: Partial<ReviewMatchOutcome> = {},
): ReviewMatchOutcome => ({
  state,
  claimed_severity: claimed,
  verified_severity: state === "accepted" ? claimed : null,
  ...extra,
});

const MATRIX: {
  name: string;
  outcome: ReviewMatchOutcome;
  expected: Partial<Record<VerdictKind, MatchResult>> & { duplicateOfOther?: MatchResult };
}[] = [
  {
    name: "accepted",
    outcome: scenarioOutcome("accepted", "medium"),
    expected: {
      valid: "matched",
      "valid-narrower": "matched",
      invalid: "mismatched",
      "not-reproducible": "mismatched",
      "out-of-scope": "mismatched",
      "duplicate-of": "not-penalized",
      trivial: "mismatched",
    },
  },
  {
    name: "refuted standard",
    outcome: scenarioOutcome("refuted", "medium", { refutation_kind: "standard" }),
    expected: {
      valid: "mismatched",
      "valid-narrower": "mismatched",
      invalid: "matched",
      "not-reproducible": "matched",
      "out-of-scope": "matched",
      "duplicate-of": "not-penalized",
      trivial: "matched",
    },
  },
  {
    name: "refuted trivial-free informational",
    outcome: scenarioOutcome("refuted", "informational", { refutation_kind: "trivial" }),
    expected: {
      valid: "not-penalized",
      "valid-narrower": "not-penalized",
      invalid: "matched",
      "not-reproducible": "matched",
      "out-of-scope": "matched",
      "duplicate-of": "not-penalized",
      trivial: "matched",
    },
  },
  {
    name: "refuted trivial-free low",
    outcome: scenarioOutcome("refuted", "low", { refutation_kind: "trivial" }),
    expected: {
      valid: "not-penalized",
      "valid-narrower": "not-penalized",
      invalid: "matched",
      "not-reproducible": "matched",
      "out-of-scope": "matched",
      "duplicate-of": "not-penalized",
      trivial: "matched",
    },
  },
  {
    name: "refuted trivial overclaim at medium",
    outcome: scenarioOutcome("refuted", "medium", { refutation_kind: "trivial" }),
    expected: {
      valid: "mismatched",
      "valid-narrower": "mismatched",
      invalid: "matched",
      "not-reproducible": "matched",
      "out-of-scope": "matched",
      "duplicate-of": "not-penalized",
      trivial: "matched",
    },
  },
  {
    name: "duplicate",
    outcome: scenarioOutcome("duplicate", "medium", { duplicate_of: CANON }),
    expected: {
      valid: "not-penalized",
      "valid-narrower": "not-penalized",
      invalid: "not-penalized",
      "not-reproducible": "not-penalized",
      "out-of-scope": "not-penalized",
      "duplicate-of": "matched",
      trivial: "not-penalized",
      duplicateOfOther: "not-penalized",
    },
  },
  {
    name: "withdrawn after standard refutation",
    outcome: scenarioOutcome("withdrawn", "medium", { refutation_kind: "standard", withdrawn_after_refutation: true }),
    expected: {
      valid: "mismatched",
      "valid-narrower": "mismatched",
      invalid: "matched",
      "not-reproducible": "matched",
      "out-of-scope": "matched",
      "duplicate-of": "not-penalized",
      trivial: "matched",
    },
  },
  {
    name: "withdrawn after trivial-free informational refutation",
    outcome: scenarioOutcome("withdrawn", "informational", { refutation_kind: "trivial", withdrawn_after_refutation: true }),
    expected: {
      valid: "not-penalized",
      "valid-narrower": "not-penalized",
      invalid: "matched",
      "not-reproducible": "matched",
      "out-of-scope": "matched",
      "duplicate-of": "not-penalized",
      trivial: "matched",
    },
  },
  {
    name: "withdrawn without refutation",
    outcome: scenarioOutcome("withdrawn", "medium", { withdrawn_after_refutation: false }),
    expected: {
      valid: "not-penalized",
      "valid-narrower": "not-penalized",
      invalid: "not-penalized",
      "not-reproducible": "not-penalized",
      "out-of-scope": "not-penalized",
      "duplicate-of": "not-penalized",
      trivial: "not-penalized",
    },
  },
  {
    name: "in-review",
    outcome: scenarioOutcome("in-review", "medium"),
    expected: {
      valid: "pending",
      "valid-narrower": "pending",
      invalid: "pending",
      "not-reproducible": "pending",
      "out-of-scope": "pending",
      "duplicate-of": "pending",
      trivial: "pending",
    },
  },
  {
    name: "escalated-review",
    outcome: scenarioOutcome("escalated-review", "medium"),
    expected: {
      valid: "pending",
      "valid-narrower": "pending",
      invalid: "pending",
      "not-reproducible": "pending",
      "out-of-scope": "pending",
      "duplicate-of": "pending",
      trivial: "pending",
    },
  },
];

describe("reviewMatch classification matrix", () => {
  for (const scenario of MATRIX) {
    for (const verdict of VERDICTS) {
      const expected = scenario.expected[verdict] ?? "pending";
      it(`${scenario.name} x ${verdict} -> ${expected}`, () => {
        const duplicateOf = verdict === "duplicate-of" ? CANON : undefined;
        expect(classifyReviewMatch(scenario.outcome, verdict, duplicateOf, REAL_POINTS)).toBe(expected);
        if (verdict === "duplicate-of") {
          expect(classifyReviewMatch(scenario.outcome, verdict, OTHER, REAL_POINTS))
            .toBe(scenario.expected.duplicateOfOther ?? expected);
        }
      });
    }
  }

  it("classifies outcome agreement for match rates independently of penalty exemptions", () => {
    const accepted = scenarioOutcome("accepted", "medium");
    const refuted = scenarioOutcome("refuted", "medium", { refutation_kind: "standard" });
    const free = scenarioOutcome("refuted", "informational", { refutation_kind: "trivial" });
    const duplicate = scenarioOutcome("duplicate", "medium", { duplicate_of: CANON });
    expect(classifyOutcomeMatch(accepted, "valid", undefined)).toBe("matched");
    expect(classifyOutcomeMatch(accepted, "duplicate-of", CANON)).toBe("mismatched");
    expect(classifyOutcomeMatch(refuted, "valid", undefined)).toBe("mismatched");
    expect(classifyOutcomeMatch(free, "valid", undefined)).toBe("mismatched");
    expect(classifyOutcomeMatch(duplicate, "valid", undefined)).toBe("mismatched");
    expect(classifyOutcomeMatch(duplicate, "duplicate-of", CANON)).toBe("matched");
    expect(classifyOutcomeMatch(duplicate, "duplicate-of", OTHER)).toBe("mismatched");
    expect(classifyOutcomeMatch(scenarioOutcome("withdrawn", "medium", { withdrawn_after_refutation: true }), "invalid", undefined)).toBe("pending");
    expect(classifyOutcomeMatch(scenarioOutcome("in-review", "medium"), "valid", undefined)).toBe("pending");
  });

  it("labels the new exempt result readably for the site pages", () => {
    expect(reviewMatchLabel("not-penalized")).toBe("not penalized");
    for (const result of ["matched", "mismatched", "pending", "not-counted"] as const) {
      expect(reviewMatchLabel(result)).toBe(result);
    }
  });

  it("uses the policy's severity-mapped penalties, matching the ledger's < 0 guards", () => {
    const zeroPolicy: ReviewPenaltyPolicy = {
      review_mismatched_accept: { informational: 0, low: 0, medium: 0, high: 0, critical: 0 },
      review_mismatched_refute: { informational: 0, low: 0, medium: 0, high: 0, critical: 0 },
    };
    const absentPolicy: ReviewPenaltyPolicy = {};
    for (const points of [zeroPolicy, absentPolicy]) {
      expect(classifyReviewMatch(scenarioOutcome("accepted", "medium"), "invalid", undefined, points)).toBe("not-penalized");
      expect(classifyReviewMatch(scenarioOutcome("refuted", "medium", { refutation_kind: "standard" }), "valid", undefined, points)).toBe("not-penalized");
    }
    // Accepted refuter penalties key on the verified severity; refutation penalties key on the claimed severity.
    const lowOnly: ReviewPenaltyPolicy = {
      review_mismatched_accept: { informational: 0, low: -200, medium: 0, high: 0, critical: 0 },
      review_mismatched_refute: { informational: 0, low: -75, medium: 0, high: 0, critical: 0 },
    };
    const acceptedLow = scenarioOutcome("accepted", "medium", { verified_severity: "low" });
    expect(classifyReviewMatch(acceptedLow, "invalid", undefined, lowOnly)).toBe("mismatched");
    expect(classifyReviewMatch(scenarioOutcome("refuted", "medium", { refutation_kind: "standard" }), "valid", undefined, lowOnly)).toBe("not-penalized");
    expect(classifyReviewMatch(scenarioOutcome("refuted", "low", { refutation_kind: "standard" }), "valid", undefined, lowOnly)).toBe("mismatched");
  });
});

function matrixReview(
  findingId: string,
  verdict: VerdictKind,
  duplicateOf: string | undefined,
): ReturnType<typeof reviewRec> {
  return reviewRec(findingId, 2, verdict, "medium", verdict === "duplicate-of" ? { duplicate_of: duplicateOf ?? CANON } : {});
}

function matrixBundle(findingId: string, claimed: Severity, review: ReturnType<typeof reviewRec>): FindingBundle {
  return bundle(findingData(findingId, { claimed_severity: claimed }), [review]);
}

function withScenario(
  derived: FindingOutcome,
  outcome: ReviewMatchOutcome,
): FindingOutcome {
  return {
    ...derived,
    state: outcome.state,
    claimed_severity: outcome.claimed_severity,
    verified_severity: outcome.verified_severity ?? null,
    duplicate_of: outcome.duplicate_of,
    refutation_kind: outcome.refutation_kind,
    withdrawn_after_refutation: outcome.withdrawn_after_refutation,
  };
}

describe("reviewMatch parity with checker findingPoints penalty rules", () => {
  for (const points of [REAL_POINTS, { ...REAL_POINTS, review_mismatched_accept: undefined, review_mismatched_refute: undefined }]) {
    const policyName = points.review_mismatched_accept ? "penalties configured" : "penalties absent";
    for (const scenario of MATRIX) {
      for (const verdict of VERDICTS) {
        it(`${policyName}: ${scenario.name} x ${verdict}`, () => {
          const duplicateOf = verdict === "duplicate-of" ? CANON : undefined;
          const review = matrixReview(F, verdict, duplicateOf);
          const b = matrixBundle(F, scenario.outcome.claimed_severity, review);
          const outcome = withScenario(deriveFinding(b, ctx()), scenario.outcome);
          const drafts = findingPoints(b, outcome, points, { ctx: ctx(), history: { pairPaid: () => 0 } });
          const reviewDrafts = drafts.filter((d) => d.person === 2 && d.note === review.data.id);
          const mismatched = reviewDrafts.filter((d) => d.event === "review-mismatched");
          const result = classifyReviewMatch(outcome, verdict, review.data.duplicate_of, points);

          expect(result === "mismatched", `${scenario.name}/${verdict}: ${result}`).toBe(mismatched.length === 1);
          if (mismatched.length === 1) expect(mismatched[0]!.centipoints).toBeLessThan(0);
          if (result === "not-penalized") expect(reviewDrafts).toEqual([]);
        });
      }
    }
  }
});

describe("site reviewMatch wrapper", () => {
  it("exempts duplicate-of, trivial-free supporters and duplicate-outcome non-matches while flagging real penalties", async () => {
    const dir = mkdtempSync(join(tmpdir(), "review-match-"));
    const prevRepo = process.env.SHRINCS_PRELOADED_REPO_JSON;
    const prevSnapshot = process.env.API_SNAPSHOT;
    try {
      const at = "2026-12-16T00:00:00.000Z";
      const snapshot = emptySnapshot(at);
      const snapshotPath = join(dir, "snapshot.json");
      const repoPath = join(dir, "repo.json");
      writeFileSync(snapshotPath, JSON.stringify(snapshot));

      // Accepted by decision: a valid supporter matches; a duplicate-of vote is penalty-exempt.
      const acceptedId = "FND-900001";
      const accValid = reviewRec(acceptedId, 2, "valid", "medium", { created: "2026-12-01" });
      const accDup = reviewRec(acceptedId, 3, "duplicate-of", "medium", { created: "2026-12-02", duplicate_of: CANON });
      const accepted = bundle(
        findingData(acceptedId, { claimed_severity: "medium", created: "2026-12-01" }),
        [accValid, accDup],
        [decisionRec(acceptedId, { outcome: "accepted", verified_severity: "medium", created: "2026-12-05" })],
      );

      // Trivial-free informational refutation: a valid supporter is not penalized; trivial matches.
      const freeId = "FND-900002";
      const freeValid = reviewRec(freeId, 2, "valid", "informational", { created: "2026-12-01" });
      const freeTrivial = reviewRec(freeId, 3, "trivial", "informational", { created: "2026-12-01" });
      const free = bundle(
        findingData(freeId, { claimed_severity: "informational", created: "2026-12-01" }),
        [freeValid, freeTrivial],
        [decisionRec(freeId, { outcome: "refuted", created: "2026-12-05" })],
      );

      // Duplicate outcome: only duplicate-of naming the canonical finding matches; others are penalty-exempt.
      const dupId = "FND-900003";
      const dupMatch = reviewRec(dupId, 2, "duplicate-of", "medium", { created: "2026-12-01", duplicate_of: CANON });
      const dupOther = reviewRec(dupId, 3, "duplicate-of", "medium", { created: "2026-12-02", duplicate_of: OTHER });
      const dupValid = reviewRec(dupId, 4, "valid", "medium", { created: "2026-12-03" });
      const duplicate = bundle(
        findingData(dupId, { claimed_severity: "medium", created: "2026-12-01" }),
        [dupMatch, dupOther, dupValid],
        [decisionRec(dupId, { outcome: "duplicate", duplicate_of: CANON, created: "2026-12-05" })],
      );

      // Withdrawn after a standard refutation: valid supporter is mismatched; invalid refuter matches.
      const withdrawnId = "FND-900004";
      const wdValid = reviewRec(withdrawnId, 2, "valid", "medium", { created: "2026-12-01" });
      const wdInvalid = reviewRec(withdrawnId, 3, "invalid", "medium", { created: "2026-12-01" });
      const withdrawn = {
        ...bundle(
          findingData(withdrawnId, { claimed_severity: "medium", created: "2026-12-01" }),
          [wdValid, wdInvalid],
        ),
        withdrawal: rec(`findings/${withdrawnId}/withdrawal.md`, { id: withdrawnId, reason_code: "x", authors: [1], created: "2026-12-05" }),
      };

      // A self-review is not counted and a counted review on an undecided finding is pending.
      const pendingId = "FND-900005";
      const rawFinding = findingData(pendingId, { claimed_severity: "medium", created: "2026-12-01" });
      const selfReview = reviewRec(pendingId, 1, "valid", "medium", { created: "2026-12-01" });
      const pendingReview = reviewRec(pendingId, 2, "valid", "medium", { created: "2026-12-02" });
      const pending = bundle(rawFinding, [selfReview, pendingReview]);

      writePreloadedRepo(repoPath, emptyRepo({
        findings: [accepted, free, duplicate, withdrawn as FindingBundle, pending],
      }));
      process.env.SHRINCS_PRELOADED_REPO_JSON = repoPath;
      process.env.API_SNAPSHOT = snapshotPath;
      vi.resetModules();
      const site = await import("../src/lib/data.ts");

      expect(site.reviewMatch(acceptedId, accValid.data.id)).toBe("matched");
      expect(site.reviewMatch(acceptedId, accDup.data.id)).toBe("not-penalized");
      expect(site.reviewMatch(freeId, freeValid.data.id)).toBe("not-penalized");
      expect(site.reviewMatch(freeId, freeTrivial.data.id)).toBe("matched");
      expect(site.reviewMatch(dupId, dupMatch.data.id)).toBe("matched");
      expect(site.reviewMatch(dupId, dupOther.data.id)).toBe("not-penalized");
      expect(site.reviewMatch(dupId, dupValid.data.id)).toBe("not-penalized");
      expect(site.reviewMatch(withdrawnId, wdValid.data.id)).toBe("mismatched");
      expect(site.reviewMatch(withdrawnId, wdInvalid.data.id)).toBe("matched");
      expect(site.reviewMatch(pendingId, selfReview.data.id)).toBe("not-counted");
      expect(site.reviewMatch(pendingId, pendingReview.data.id)).toBe("pending");
      expect(site.reviewMatch("FND-999999", pendingReview.data.id)).toBe("pending");
      expect(site.reviewMatch(pendingId, "REV-999999")).toBe("pending");

      // Regression against the buggy labels: these nine-style cases must not be "mismatched".
      for (const [fid, rid] of [
        [acceptedId, accDup.data.id],
        [freeId, freeValid.data.id],
        [dupId, dupOther.data.id],
        [dupId, dupValid.data.id],
      ] as const) {
        expect(site.reviewMatch(fid, rid)).not.toBe("mismatched");
      }
    } finally {
      if (prevRepo === undefined) delete process.env.SHRINCS_PRELOADED_REPO_JSON;
      else process.env.SHRINCS_PRELOADED_REPO_JSON = prevRepo;
      if (prevSnapshot === undefined) delete process.env.API_SNAPSHOT;
      else process.env.API_SNAPSHOT = prevSnapshot;
      rmSync(dir, { recursive: true, force: true });
      vi.resetModules();
    }
  });
});


describe("reviewerBoard match-rate semantics", () => {
  it("counts penalty-exempt counted reviews as decided non-matches instead of dropping them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reviewer-board-"));
    const prevRepo = process.env.SHRINCS_PRELOADED_REPO_JSON;
    const prevSnapshot = process.env.API_SNAPSHOT;
    try {
      const at = "2026-12-16T00:00:00.000Z";
      const snapshotPath = join(dir, "snapshot.json");
      const repoPath = join(dir, "repo.json");
      writeFileSync(snapshotPath, JSON.stringify(emptySnapshot(at)));

      const findings: FindingBundle[] = [];
      const REVIEWER = 2;
      // 8 genuine matches: accepted findings with valid support.
      for (let i = 0; i < 8; i++) {
        const id = `FND-9010${i}`;
        findings.push(bundle(
          findingData(id, { claimed_severity: "medium", created: "2026-12-01" }),
          [reviewRec(id, REVIEWER, "valid", "medium", { created: "2026-12-01" })],
          [decisionRec(id, { outcome: "accepted", verified_severity: "medium", created: "2026-12-05" })],
        ));
      }
      // Accepted duplicate-of: outcome mismatch but penalty-exempt (not-penalized).
      const acceptedDupId = "FND-901100";
      findings.push(bundle(
        findingData(acceptedDupId, { claimed_severity: "medium", created: "2026-12-01" }),
        [reviewRec(acceptedDupId, REVIEWER, "duplicate-of", "medium", { created: "2026-12-01", duplicate_of: CANON })],
        [decisionRec(acceptedDupId, { outcome: "accepted", verified_severity: "medium", created: "2026-12-05" })],
      ));
      // Trivial-free refutation support: outcome mismatch but penalty-exempt (not-penalized).
      const freeId = "FND-901101";
      findings.push(bundle(
        findingData(freeId, { claimed_severity: "informational", created: "2026-12-01" }),
        [
          reviewRec(freeId, REVIEWER, "valid", "informational", { created: "2026-12-01" }),
          reviewRec(freeId, 3, "trivial", "informational", { created: "2026-12-01" }),
        ],
        [decisionRec(freeId, { outcome: "refuted", created: "2026-12-05" })],
      ));
      // Duplicate outcome non-match: outcome mismatch but penalty-exempt (not-penalized).
      const dupId = "FND-901102";
      findings.push(bundle(
        findingData(dupId, { claimed_severity: "medium", created: "2026-12-01" }),
        [
          reviewRec(dupId, REVIEWER, "valid", "medium", { created: "2026-12-01" }),
          reviewRec(dupId, 5, "duplicate-of", "medium", { created: "2026-12-01", duplicate_of: CANON }),
        ],
        [decisionRec(dupId, { outcome: "duplicate", duplicate_of: CANON, created: "2026-12-05" })],
      ));

      writePreloadedRepo(repoPath, emptyRepo({ findings }));
      process.env.SHRINCS_PRELOADED_REPO_JSON = repoPath;
      process.env.API_SNAPSHOT = snapshotPath;
      vi.resetModules();
      const site = await import("../src/lib/data.ts");

      const row = site.reviewerBoard("all").find((r: { id: number }) => r.id === REVIEWER);
      expect(row).toBeDefined();
      if (!row) throw new Error("reviewer row missing");
      expect(row.decided).toBe(11);
      expect(row.matched).toBe(8);
      expect(row.rate).toBeCloseTo(8 / 11, 10);
      // The three not-penalized reviews are still decided non-matches for the match rate.
      expect(site.reviewMatch(acceptedDupId, findings[8]!.reviews[0]!.data.id)).toBe("not-penalized");
      expect(site.reviewMatch(freeId, findings[9]!.reviews[0]!.data.id)).toBe("not-penalized");
      expect(site.reviewMatch(dupId, findings[10]!.reviews[0]!.data.id)).toBe("not-penalized");
    } finally {
      if (prevRepo === undefined) delete process.env.SHRINCS_PRELOADED_REPO_JSON;
      else process.env.SHRINCS_PRELOADED_REPO_JSON = prevRepo;
      if (prevSnapshot === undefined) delete process.env.API_SNAPSHOT;
      else process.env.API_SNAPSHOT = prevSnapshot;
      rmSync(dir, { recursive: true, force: true });
      vi.resetModules();
    }
  });
});
