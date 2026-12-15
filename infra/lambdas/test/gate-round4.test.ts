// Round-4 regressions: one-way deprecation, author-only payout fields on foreign records, maintainer-only
// promoted_to_finding, and amendments that may not move a finding's task or lease.
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { AUTHOR_CHECK_PR_NUMBER_MIN, MAX_RECORD_AUTHORS, evaluateGate, type GateInput } from "../hygiene/gate.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const NOW = "2026-12-15T12:00:00Z";
const TASK = "TASK-001001";
const GRV = "graveyard/GRV-000057.md";
const FND = "findings/FND-000010/finding.md";
const trailers = (subject: string, task = "none") => `${subject}\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: ${task}\nSigned-off-by: A <a@users.noreply.github.com>\n`;
const grvBase = (extra = "") =>
  `---\nid: GRV-000057\ntype: graveyard\nkind: null-result\nsubject: ${TASK}\nauthors:\n  - 100\ncreated: 2026-12-10\n${extra}follow_ups:\n  - TASK-001002\n---\nbody\n`;

/** A non-maintainer lead-research PR on a lease for TASK-001001. */
function leadPr(authorId: number, files: GateInput["files"], contents: Record<string, string>, baseContents: Record<string, string>): GateInput {
  return {
    event: "pull_request",
    pr: { number: AUTHOR_CHECK_PR_NUMBER_MIN + 10, head_sha: "b".repeat(40), branch: `t/${TASK}/933`, title: `${TASK} lead-research: null result`, body: "- [x] No writes outside the `shrincsnet` organisation: ok.\n", author_id: authorId, author_login: "contrib" },
    commits: [{ sha: "c".repeat(40), message: trailers(`${TASK} lead-research: null result`, TASK) }],
    files,
    contents,
    baseContents,
    author: { tier: "T1", open_prs: 1, maintainer: false },
    lease: { status: "active", lease: "LSE-000933", task_kind: "lead-research" },
    approvals: [],
    treeIssues: [],
    now: NOW,
  };
}

const editGrv = (authorId: number, head: string, base = grvBase()) => leadPr(authorId, [{ path: GRV, status: "modified", bytes: 300 }], { [GRV]: head }, { [GRV]: base });
const rules = (input: GateInput, path: string) => evaluateGate(input, policy).issues.filter((i) => i.path === path).map((i) => i.rule);

describe("gate round 4: deprecation is one-way for contributors", () => {
  const deprecatedBase = grvBase("deprecated: true\n");
  it("refuses a non-author clearing deprecated", () => {
    expect(rules(editGrv(999, grvBase(), deprecatedBase), GRV)).toContain("gate.undeprecate");
  });
  it("refuses an author of the record clearing deprecated too", () => {
    expect(rules(editGrv(100, grvBase(), deprecatedBase), GRV)).toContain("gate.undeprecate");
  });
  it("control: leaving deprecated set is not undeprecating", () => {
    expect(rules(editGrv(100, deprecatedBase.replace("body", "edited body"), deprecatedBase), GRV)).not.toContain("gate.undeprecate");
  });
});

describe("gate round 4: payout fields of a foreign record", () => {
  const kindChanged = grvBase().replace("kind: null-result", "kind: abandoned-approach");
  const followUpsRemoved = grvBase().replace("follow_ups:\n  - TASK-001002\n", "");

  it("refuses a non-author changing kind (null-result -> abandoned-approach)", () => {
    expect(rules(editGrv(999, kindChanged), GRV)).toContain("gate.foreign-payout-fields");
  });
  it("refuses a non-author removing follow_ups", () => {
    expect(rules(editGrv(999, followUpsRemoved), GRV)).toContain("gate.foreign-payout-fields");
  });
  const supersedesAdded = grvBase().replace("kind: null-result", "kind: null-result\nlinks:\n  - type: supersedes\n    target: GRV-000002");
  const citesAdded = grvBase().replace("kind: null-result", "kind: null-result\nlinks:\n  - type: cites\n    target: GRV-000002");
  it("refuses a non-author adding or dropping a supersedes link, which would deprecate the target", () => {
    expect(rules(editGrv(999, supersedesAdded), GRV)).toContain("gate.foreign-payout-fields");
    expect(rules(editGrv(999, grvBase(), supersedesAdded), GRV)).toContain("gate.foreign-payout-fields");
  });
  it("control: other links stay open to curators, and an author may add a supersedes link", () => {
    expect(rules(editGrv(999, citesAdded), GRV)).not.toContain("gate.foreign-payout-fields");
    expect(rules(editGrv(100, supersedesAdded), GRV)).not.toContain("gate.foreign-payout-fields");
  });
  it("lets an author of the record make the same edits", () => {
    expect(rules(editGrv(100, kindChanged), GRV)).not.toContain("gate.foreign-payout-fields");
    expect(rules(editGrv(100, followUpsRemoved), GRV)).not.toContain("gate.foreign-payout-fields");
  });
  it("lets a non-author change only body text", () => {
    expect(rules(editGrv(999, grvBase().replace("body", "edited body")), GRV)).toEqual([]);
  });
});

describe("gate round 4: promoted_to_finding is maintainer-only", () => {
  it("refuses a new graveyard record that sets promoted_to_finding", () => {
    const added = `---\nid: GRV-000057\ntype: graveyard\nkind: null-result\nsubject: ${TASK}\nauthors:\n  - 42\ncreated: 2026-12-15\npromoted_to_finding: FND-000001\n---\nbody\n`;
    const input = leadPr(42, [{ path: GRV, status: "added", bytes: 300 }], { [GRV]: added }, {});
    expect(rules(input, GRV)).toContain("gate.maintainer-only-field");
  });
  it("refuses an edit that adds promoted_to_finding, even by the record's author", () => {
    const head = grvBase("promoted_to_finding: FND-000001\n");
    expect(rules(editGrv(100, head), GRV)).toContain("gate.maintainer-only-field");
    expect(rules(editGrv(999, head), GRV)).toContain("gate.maintainer-only-field");
  });
  it("control: an unchanged promoted_to_finding is not flagged", () => {
    const both = grvBase("promoted_to_finding: FND-000001\n");
    expect(rules(editGrv(100, both.replace("body", "edited body"), both), GRV)).not.toContain("gate.maintainer-only-field");
  });
});

describe("gate round 4: amendments may not move a finding's task or lease", () => {
  const baseFinding = "---\nid: FND-000010\nauthors:\n  - 100\ncreated: 2026-12-10\ntask: TASK-000005\nlease: LSE-000012\n---\nbody\n";
  const amend = (head: string): GateInput => ({
    ...leadPr(100, [{ path: FND, status: "modified", bytes: 200 }], { [FND]: head }, { [FND]: baseFinding }),
    pr: { number: AUTHOR_CHECK_PR_NUMBER_MIN + 10, head_sha: "b".repeat(40), branch: "a/FND-000010", title: "FND-000010 amend: clarify", body: "- [x] No writes outside the `shrincsnet` organisation: ok.\n", author_id: 100, author_login: "finder" },
    commits: [{ sha: "c".repeat(40), message: trailers("FND-000010 amend: clarify") }],
    lease: { status: "none" },
    amendmentBase: { reviews: 0, decisions: 0, withdrawn: false },
  });
  const clarified = baseFinding.replace("body", "clarified body");

  it("refuses an amendment changing task", () => {
    expect(rules(amend(clarified.replace("task: TASK-000005", "task: TASK-000777")), FND)).toContain("gate.immutable-metadata");
  });
  it("refuses an amendment changing lease", () => {
    expect(rules(amend(clarified.replace("lease: LSE-000012", "lease: LSE-000099")), FND)).toContain("gate.immutable-metadata");
  });
  it("control: a body-only amendment passes the metadata check", () => {
    expect(rules(amend(clarified), FND)).not.toContain("gate.immutable-metadata");
  });
});

describe("gate: a new record cannot list the reviewer pool as its authors", () => {
  const NEW = "graveyard/GRV-000058.md";
  const withAuthors = (ids: number[]) =>
    `---\nid: GRV-000058\ntype: graveyard\nkind: null-result\nsubject: ${TASK}\nauthors: [${ids.join(", ")}]\ncreated: 2026-12-15\n---\nbody\n`;
  const addGrv = (ids: number[]) => leadPr(100, [{ path: NEW, status: "added", bytes: 300 }], { [NEW]: withAuthors(ids) }, {});

  it("refuses more authors than the cap", () => {
    const ids = Array.from({ length: MAX_RECORD_AUTHORS + 1 }, (_, i) => 100 + i);
    expect(rules(addGrv(ids), NEW)).toContain("gate.too-many-authors");
  });
  it("control: a record at the cap passes it", () => {
    const ids = Array.from({ length: MAX_RECORD_AUTHORS }, (_, i) => 100 + i);
    expect(rules(addGrv(ids), NEW)).not.toContain("gate.too-many-authors");
  });
});
