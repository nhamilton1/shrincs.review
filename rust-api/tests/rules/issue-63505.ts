// Deterministic TS side of the #63505 parity check: exact wire JSON for method_results, issue ordering for the
// three new flags, and research-method routing. `rust-api/tests/issue_63505_parity.rs` computes the same answers
// in Rust from the inputs written here and compares them byte for byte.
import type { FindingOutcome } from "../../../checker/src/derive.ts";
import type { FindingBundle, RecordFile, ReviewFrontMatter } from "../../../checker/src/model.ts";
import { findingEvidence } from "../../../checker/src/research-evidence.ts";
import { researchMethod } from "../../../checker/src/research-methods.ts";
import { validateRecord } from "../../../checker/src/schema.ts";

const FND = "FND-000001";
const PIN = { pin: "PIN-R0-bip", path: "guide.md", lines: "6-7" };

const receipt = (method: string, result: string) => ({
  claim: "Only the first entry is considered.",
  pin_index: 0,
  method,
  result,
  limitations: "The second page was not checked.",
});

const review = (id: string, extra: Record<string, unknown>): RecordFile<ReviewFrontMatter> => ({
  path: `findings/${FND}/reviews/${id}.md`,
  body: "",
  data: {
    id,
    type: "review",
    title: "Review title",
    summary: "A short summary.",
    authors: [2],
    agent: {
      tool: "test-tool",
      model: "test/model",
      autonomy: "supervised",
      operator_reviewed: true,
      protocol_version: "0.1.0",
    },
    created: "2026-12-01",
    updated: "2026-12-01",
    license: "MIT",
    baseline: "R0",
    pins: [PIN],
    subject: FND,
    subject_blob_sha: "a".repeat(40),
    review_round: 2,
    lease: "LSE-000002",
    verdict: "valid",
    severity_assessment: { level: "medium", definition: "medium" },
    reproduction: "not-applicable",
    reviewer_confidence: 0.8,
    ...extra,
  } as unknown as ReviewFrontMatter,
});

const historical = review("REV-000001", {
  review_round: 1, reproduction: "reproduced", evidence_receipts: [receipt("derivation", "supports")],
});
const first = review("REV-000002", {
  reproduction: "reproduced",
  evidence_receipts: [
    receipt("runner", "contradicts"), receipt("source", "supports"), receipt("runner", "inconclusive"),
  ],
});
const second = review("REV-000003", {
  reproduction: "not-reproduced",
  evidence_receipts: [receipt("runner", "supports"), receipt("proof", "inconclusive")],
});
const excluded = review("REV-000004", {
  reproduction: "reproduced", evidence_receipts: [receipt("source", "contradicts")],
});

const bundle: FindingBundle = {
  dir: `findings/${FND}`,
  finding: {
    path: `findings/${FND}/finding.md`,
    body: "",
    data: { id: FND, type: "finding", review_round: 2 },
  } as unknown as RecordFile<FindingBundle["finding"]["data"]>,
  reviews: [historical, first, second, excluded],
  decisions: [],
  evidence: [],
};

const outcome: FindingOutcome = {
  id: FND,
  state: "in-review",
  verified_severity: null,
  claimed_severity: "medium",
  review_round: 2,
  reviews: [first, second].map((r, i) => ({
    id: r.data.id,
    verdict: "valid",
    counted: true,
    reviewer: i + 2,
    tier: "T2",
    badge: false,
    human_badge: false,
    review_round: 2,
  })),
  support: 0,
  refute: 0,
  duplicate: {},
  quorum_needed: 0,
  badge_needed: false,
  badge_met: false,
  rescope_proposed: false,
  rule_version: "test",
  explanation: "test",
};

const flagged = review("REV-000005", {
  severity_assessment: { level: "medium", definition: "low" },
  reproduction: "not-attempted",
  evidence_receipts: [
    receipt("runner", "contradicts"),
    receipt("runner", "contradicts"),
    receipt("source", "contradicts"),
  ],
});

const reviewPath = `findings/${FND}/reviews/${flagged.data.id}.md`;
const issues = validateRecord("review", flagged);

const methods: [string, string[]][] = [
  ["unsolicited-finding", []],
  ["unsolicited-finding", ["SPC-hash", "PRF-000001"]],
  ["area-review", ["COD-net-node-wallet-a"]],
  ["area-review", ["IMP-net-node"]],
  ["area-review", ["COD-a", "IMP-b"]],
  ["area-review", ["PRF-000001", "COD-a"]],
  ["area-review", ["SPC-hash", "COD-a"]],
  ["area-review", ["COD-a", "CON-b"]],
  ["area-review", ["CON-b"]],
  ["area-review", []],
  ["lead-research", ["COD-net-node-wallet-a"]],
  ["lead-research", ["PRF-000001", "COD-a"]],
  ["lead-research", ["SPC-hash", "COD-a"]],
  ["lead-research", []],
  ["explainer-module", []],
  ["reproduce", ["COD-a"]],
  ["finding-review", ["PRF-000001"]],
  ["proof-new", ["COD-a"]],
];

process.stdout.write(JSON.stringify({
  evidence: [
    { bundle, outcome, expected: JSON.stringify(findingEvidence(bundle, outcome)) },
    { bundle, outcome: null, expected: JSON.stringify(findingEvidence(bundle)) },
  ],
  issues: [
    { kind: "review", path: reviewPath, data: flagged.data, expected: JSON.stringify(issues) },
  ],
  methods: methods.map(([kind, targets]) => ({
    kind,
    targets,
    expected: JSON.stringify(researchMethod(kind, targets) ?? null),
  })),
}));
