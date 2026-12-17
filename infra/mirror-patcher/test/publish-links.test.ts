import { describe, expect, it } from "vitest";
import {
  createMirrorLinkTargetExists,
  lintMirrorText,
  validateMirrorLinks,
} from "../../../checker/src/mirror-docs.ts";
import {
  REVIEW_DOSSIER_FILES,
  buildPublishLinkTrees,
  collectMirrorLinkRefs,
  planExistingBodyRemediation,
  preparePublishedBody,
} from "../src/publish-links.ts";
import {
  renderCuratedDraftPrBody,
  renderGroupedDecisionIssue,
  renderReviewEvidenceBundle,
} from "../src/render-proposal.ts";
import type { EnrichedMirrorFinding, ProposalPlan } from "../src/types.ts";

const MIRROR = "shrincsnet/review-shrincs-bip";
const EVIDENCE_SHA = "0123456789abcdef0123456789abcdef01234567";

const FINDING: EnrichedMirrorFinding = {
  findingId: "FND-001001",
  mirrorKey: "bip-impl",
  pinKey: "bip-impl",
  title: "Add input length guard in check_key",
  severity: "medium",
  findingType: "impl-bug",
  summary: "check_key accepts keys shorter than 32 bytes instead of raising ValueError.",
  whatWouldFixIt: "Raise ValueError when len(key) != 32 and add a unit test.",
  supportingReviews: 3,
  pinnedPaths: [{ path: "app.py", lines: "1-5" }],
};

const PLAN: ProposalPlan = {
  slug: "key-length-guard",
  bucket: "draft_pr",
  title: "Reject non-32-byte keys in check_key",
  question: "Should check_key reject malformed key lengths?",
  summary: "Validates 32-byte input length and adds a unit test.",
  findingIds: ["FND-001001"],
  severity: "medium",
  findingType: "impl-bug",
  targetFiles: ["app.py", "test_app.py"],
  rationale: "Concrete validation bug.",
};

describe("publish-time mirror link indexing and omission", () => {
  it("indexes main, review-dossier, pinned evidence, and only pushed proposal branches", () => {
    const mainFiles = ["app.py", "SHRINCS.md"];
    const evidenceFiles = [
      ...mainFiles,
      "review/evidence/README.md",
      "review/evidence/key-length-guard/evidence.md",
    ];
    const dossierFiles = [...REVIEW_DOSSIER_FILES, "review/evidence/README.md"];
    const trees = buildPublishLinkTrees({
      mainFiles,
      dossierFiles,
      evidence: { ref: EVIDENCE_SHA, files: evidenceFiles },
      proposals: [
        { branch: "proposal/key-length-guard", files: [...mainFiles, "test_app.py"] },
        { branch: "proposal/lint-skipped", files: [...mainFiles, "other.py"], skipped: true },
        { branch: "proposal/missing-tree", files: null },
      ],
    });
    expect([...trees.keys()].sort()).toEqual(
      ["main", "proposal/key-length-guard", EVIDENCE_SHA, "review-dossier", "review-evidence"].sort(),
    );
    expect(trees.has("proposal/lint-skipped")).toBe(false);
    expect(trees.has("proposal/missing-tree")).toBe(false);

    const resolver = createMirrorLinkTargetExists(trees);
    const valid = validateMirrorLinks(
      [
        `https://github.com/${MIRROR}/tree/review-dossier/review`,
        `https://github.com/${MIRROR}/blob/review-dossier/review/validation.md`,
        `https://github.com/${MIRROR}/blob/${EVIDENCE_SHA}/review/evidence/key-length-guard/evidence.md`,
        `https://github.com/${MIRROR}/blob/proposal/key-length-guard/test_app.py`,
        `https://github.com/${MIRROR}/blob/main/SHRINCS.md`,
      ].join("\n"),
      { mirrorRepo: MIRROR, targetExists: resolver },
    );
    expect(valid.ok).toBe(true);

    // A link to a verified proposal skipped after verification must fail closed and be omitted.
    const skipped = validateMirrorLinks(
      `https://github.com/${MIRROR}/blob/proposal/lint-skipped/other.py`,
      { mirrorRepo: MIRROR, targetExists: resolver },
    );
    expect(skipped.ok).toBe(false);

    // Without the dossier branch in the same run, dossier links are not available.
    const noDossier = createMirrorLinkTargetExists(buildPublishLinkTrees({ mainFiles, proposals: [] }));
    expect(
      validateMirrorLinks(`https://github.com/${MIRROR}/tree/review-dossier/review`, {
        mirrorRepo: MIRROR,
        targetExists: noDossier,
      }).ok,
    ).toBe(false);
  });

  it("omits unavailable links from rendered PR and issue bodies instead of dropping content", () => {
    const resolver = createMirrorLinkTargetExists(
      buildPublishLinkTrees({
        mainFiles: ["app.py", "SHRINCS.md"],
        dossierFiles: REVIEW_DOSSIER_FILES,
        proposals: [{ branch: "proposal/key-length-guard", files: ["app.py", "SHRINCS.md", "test_app.py"] }],
      }),
    );
    const prBody = renderCuratedDraftPrBody({
      siteOrigin: "https://shrincs.review",
      mirrorRepo: MIRROR,
      sourceRepo: "SHRINCS/shrincs-bip",
      pinnedCommit: "aba7b302fbd97059a52f06c3feb2acde9d3f56e0",
      plan: PLAN,
      findings: [FINDING],
      changeNotes: [
        { file: "test_app.py", reason: "Adds the regression test.", findingIds: ["FND-001001"] },
        { file: "review/evidence.md", reason: "Cited evidence file that does not exist.", findingIds: ["FND-001001"] },
      ],
      testCommand: "python3 -m unittest",
      testSummary: "`python3 -m unittest` passed (exit 0).",
    });
    const preparedPr = preparePublishedBody(prBody, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(preparedPr.ok).toBe(true);
    expect(preparedPr.omitted).toHaveLength(1);
    expect(preparedPr.body).toContain("Should check_key reject malformed key lengths?");
    expect(preparedPr.body).toContain("FND-001001");
    expect(preparedPr.body).toContain("test_app.py");
    expect(preparedPr.body).not.toContain("blob/proposal/key-length-guard/review/evidence.md");
    expect(preparedPr.body).toContain("review/evidence.md");
    expect(validateMirrorLinks(preparedPr.body, { mirrorRepo: MIRROR, targetExists: resolver }).ok).toBe(true);

    const decision = renderGroupedDecisionIssue({
      siteOrigin: "https://shrincs.review",
      sourceRepo: "SHRINCS/shrincs-bip",
      pinnedCommit: "aba7b302fbd97059a52f06c3feb2acde9d3f56e0",
      plan: { ...PLAN, slug: "empty-store-policy", bucket: "decision_issue", findingType: "ambiguity" },
      findings: [{ ...FINDING, findingType: "ambiguity" }],
    });
    const issueBody = `${decision.body}\n\nSee [dossier](https://github.com/${MIRROR}/tree/review-dossier/review) and [dead main file](https://github.com/${MIRROR}/blob/main/review/evidence.md).`;
    const preparedIssue = preparePublishedBody(issueBody, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(preparedIssue.ok).toBe(true);
    expect(preparedIssue.omitted).toHaveLength(1);
    expect(preparedIssue.body).toContain(`https://github.com/${MIRROR}/tree/review-dossier/review`);
    expect(preparedIssue.body).toContain("dead main file");
    expect(preparedIssue.body).not.toContain("blob/main/review/evidence.md");
    expect(validateMirrorLinks(preparedIssue.body, { mirrorRepo: MIRROR, targetExists: resolver }).ok).toBe(true);
  });

  it("plans remediation of already-published PR bodies with dead review/* links", () => {
    const resolver = createMirrorLinkTargetExists({ main: ["SHRINCS.md", "app.py"] });
    const items = [
      {
        number: 42,
        isPr: true,
        body: [
          "Checked with the [reproducible arithmetic](https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/checks/counts.py).",
          "See [SHRINCS.md](https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md#L1), [evidence](https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/evidence.md#e5) and [changes](https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/changes.md#e5).",
          "Bare https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/validation.md here.",
        ].join("\n"),
      },
      { number: 43, isPr: false, body: "Only [valid](https://github.com/shrincsnet/review-shrincs-bip/blob/main/app.py)." },
    ];
    const updates = planExistingBodyRemediation(items, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ number: 42, isPr: true });
    expect(updates[0]!.omitted).toHaveLength(4);
    expect(updates[0]!.body).toContain("reproducible arithmetic");
    expect(updates[0]!.body).toContain("evidence");
    expect(updates[0]!.body).toContain("changes");
    expect(updates[0]!.body).toContain("https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md#L1");
    expect(updates[0]!.body).not.toContain("/review/");
    expect(validateMirrorLinks(updates[0]!.body, { mirrorRepo: MIRROR, targetExists: resolver }).ok).toBe(true);
    // Applying the same remediation twice is idempotent.
    expect(planExistingBodyRemediation(updates, { mirrorRepo: MIRROR, targetExists: resolver })).toEqual([]);
  });

  it("renders an evidence bundle and validates links pinned to the stable evidence commit", () => {
    const files = renderReviewEvidenceBundle({
      siteOrigin: "https://shrincs.review",
      sourceRepo: "SHRINCS/shrincs-bip",
      pinnedCommit: "aba7b302fbd97059a52f06c3feb2acde9d3f56e0",
      generatedAt: "2026-12-17T00:00:00Z",
      proposals: [
        {
          plan: PLAN,
          findings: [FINDING],
          changeNotes: [{ file: "app.py", reason: "Adds the length guard.", findingIds: ["FND-001001"] }],
          filesChanged: ["app.py", "test_app.py"],
          testCommand: "python3 -m unittest",
          testSummary: "passed",
        },
      ],
    });
    expect(Object.keys(files).sort()).toEqual(
      [
        "review/evidence/README.md",
        "review/evidence/key-length-guard/changes.md",
        "review/evidence/key-length-guard/evidence.md",
        "review/evidence/key-length-guard/reproduction.md",
        "review/evidence/key-length-guard/validation.md",
      ].sort(),
    );
    for (const [path, content] of Object.entries(files)) {
      expect(lintMirrorText(content), path).toEqual([]);
    }
    expect(files["review/evidence/key-length-guard/evidence.md"]).toContain("FND-001001");
    expect(files["review/evidence/key-length-guard/reproduction.md"]).toContain("app.py:1-5");
    expect(files["review/evidence/key-length-guard/validation.md"]).toContain("python3 -m unittest");

    const trees = buildPublishLinkTrees({
      mainFiles: ["app.py", "SHRINCS.md"],
      dossierFiles: [...REVIEW_DOSSIER_FILES, ...Object.keys(files)],
      evidence: { ref: EVIDENCE_SHA, files: [...Object.keys(files), "app.py"] },
      proposals: [],
    });
    const resolver = createMirrorLinkTargetExists(trees);
    const body = renderCuratedDraftPrBody({
      siteOrigin: "https://shrincs.review",
      mirrorRepo: MIRROR,
      sourceRepo: "SHRINCS/shrincs-bip",
      pinnedCommit: "aba7b302fbd97059a52f06c3feb2acde9d3f56e0",
      plan: PLAN,
      findings: [FINDING],
      changeNotes: [],
      testCommand: "python3 -m unittest",
      testSummary: "passed",
      evidence: { ref: EVIDENCE_SHA, files: Object.keys(files) },
    });
    expect(body).toContain(`/blob/${EVIDENCE_SHA}/review/evidence/key-length-guard/evidence.md`);
    const validated = validateMirrorLinks(body, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(validated.ok).toBe(true);
    expect(collectMirrorLinkRefs([body], MIRROR)).toEqual([EVIDENCE_SHA]);

    // If the bundle is unavailable, its links are omitted rather than the proposal being dropped.
    const noBundleResolver = createMirrorLinkTargetExists({ main: ["app.py", "SHRINCS.md"] });
    const stripped = preparePublishedBody(body, { mirrorRepo: MIRROR, targetExists: noBundleResolver });
    expect(stripped.ok).toBe(true);
    expect(stripped.omitted).toHaveLength(4);
    expect(stripped.body).not.toContain(`/blob/${EVIDENCE_SHA}/`);
    expect(stripped.body).toContain("Should check_key reject malformed key lengths?");
    expect(validateMirrorLinks(stripped.body, { mirrorRepo: MIRROR, targetExists: noBundleResolver }).ok).toBe(true);
  });
});

