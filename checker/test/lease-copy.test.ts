// #51201: a record's front-matter `lease` must name the lease of the branch it is submitted on, so copying an earlier
// record's lease cannot disable prior-work.citation-required through the same-lease exemption.
import { describe, expect, it } from "vitest";
import { evaluateGate, type GateInput } from "../../infra/lambdas/hygiene/gate.ts";
import { loadPolicy } from "../src/policy.ts";
import { checkRecordTaskBinding, parseBranch, type PrFile } from "../src/pr.ts";
import { checkPriorWorkCitations } from "../src/validate.ts";
import { common, emptyRepo, rec } from "./fixtures.ts";

const policy = loadPolicy(new URL("../..", import.meta.url).pathname);
const agent = { tool: "codex", model: "gpt-6-sol", autonomy: "supervised" as const, operator_reviewed: true, protocol_version: "0.3.9", guardrail_encountered: false };
const grv = (id: string, created: string, lease: string) => rec(`graveyard/${id}.md`, {
  ...common(id, "graveyard"), created, updated: created, agent, kind: "null-result" as const, subject: "SPC-root", reason_code: "claim-survived" as const,
  what_was_tried: "Checked boundary.", where_it_broke: "Held.", lease, links: [{ type: "about" as const, target: "SPC-root" }],
});
const earlier = grv("GRV-000001", "2026-12-14", "LSE-000001");
const rulesFor = (lease: string) => checkPriorWorkCitations(emptyRepo({ graveyard: [earlier, grv("GRV-000900", "2026-12-16", lease)] as never }))
  .filter((i) => i.path === "graveyard/GRV-000900.md").map((i) => i.rule);

const FND = "findings/FND-000401/finding.md";
const GRV = "graveyard/GRV-000401.md";
const COV = "findings/coverage/COV-000012.md";
const DOS = "web/dossiers/DOS-IMN-000001.md";
const added = (path: string): PrFile[] => [{ path, status: "added", bytes: 100 }];
const md = (fm: string) => `---\n${fm}---\nbody\n`;
const gateRules = (branchName: string, path: string, frontMatter: string) => {
  const text = md(frontMatter);
  return checkRecordTaskBinding(parseBranch(branchName), added(path), { [path]: text }).map((i) => i.rule);
};

function gateInput(content: string): GateInput {
  return {
    event: "pull_request",
    pr: {
      number: 5, head_sha: "b".repeat(40), branch: "t/TASK-000005/12/FND-000401",
      title: "FND-000401 sec: a short claim summary",
      body: "form\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n",
      author_id: 42, author_login: "alice",
    },
    commits: [{ sha: "c".repeat(40), message: "FND-000401 sec: a short claim summary\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000005\nSigned-off-by: A <a@users.noreply.github.com>\n" }],
    files: [{ path: FND, status: "added", bytes: content.length }],
    contents: { [FND]: content },
    author: { tier: "T1", open_prs: 1, maintainer: false },
    lease: { status: "active", lease: "LSE-000012", owns_finding_id: true, task_kind: "area-review" },
    approvals: [],
    treeIssues: [],
  };
}

describe("prior-work citation and a copied lease value (#51201)", () => {
  it("asks for a citation when the new record names its own lease", () => {
    expect(rulesFor("LSE-000777")).toEqual(["prior-work.citation-required"]); // passes
  });
  it("is not switched off by naming the earlier record's lease on another lease's branch", () => {
    const path = "graveyard/GRV-000900.md";
    const text = "---\nid: GRV-000900\ntask: TASK-000005\nlease: LSE-000001\n---\nbody\n";
    const rules = checkRecordTaskBinding(parseBranch("t/TASK-000005/777"), [{ path, status: "added", bytes: text.length }], { [path]: text }).map((i) => i.rule);
    // Fails on main: the validator asks for nothing ([]) and the pull request rules accept the foreign lease value ([]).
    expect([...rulesFor("LSE-000001"), ...rules]).toContain("record.lease-mismatch");
  });

  it("binds the lease field of new finding, coverage, graveyard and dossier records to the branch", () => {
    expect(gateRules("t/TASK-000005/12/FND-000401", FND, "id: FND-000401\ntask: TASK-000005\nlease: LSE-000012\n")).toEqual([]);
    expect(gateRules("t/TASK-000005/12/FND-000401", FND, "id: FND-000401\ntask: TASK-000005\nlease: LSE-000013\n")).toEqual(["record.lease-mismatch"]);
    expect(gateRules("t/TASK-000005/12", COV, "id: COV-000012\ntask: TASK-000005\nlease: LSE-000012\n")).toEqual([]);
    expect(gateRules("t/TASK-000005/12", COV, "id: COV-000012\ntask: TASK-000005\nlease: LSE-000013\n")).toEqual(["record.lease-mismatch"]);
    expect(gateRules("t/TASK-000005/12", GRV, "id: GRV-000401\ntask: TASK-000005\nlease: LSE-000012\n")).toEqual([]);
    expect(gateRules("t/TASK-000005/12", GRV, "id: GRV-000401\ntask: TASK-000005\nlease: LSE-000013\n")).toEqual(["record.lease-mismatch"]);
    expect(gateRules("t/TASK-000005/12", DOS, "id: DOS-000001\ntask: TASK-000005\nlease: LSE-000012\n")).toEqual([]);
    expect(gateRules("t/TASK-000005/12", DOS, "id: DOS-000001\ntask: TASK-000005\nlease: LSE-000013\n")).toEqual(["record.lease-mismatch"]);
  });

  it("accepts the LSE- spelling of the same lease on the branch", () => {
    expect(gateRules("t/TASK-000005/LSE-000012", FND, "id: FND-000401\ntask: TASK-000005\nlease: LSE-000012\n")).toEqual([]);
    expect(gateRules("t/TASK-000005/LSE-000012", FND, "id: FND-000401\ntask: TASK-000005\nlease: LSE-000013\n")).toEqual(["record.lease-mismatch"]);
  });

  it("maintains documented exceptions: optional lease omitted, modified records, and non-lease branches", () => {
    // Graveyard and dossier `lease` fields are optional in the schema; omitting them is not a lease mismatch.
    expect(gateRules("t/TASK-000005/12", GRV, "id: GRV-000401\ntask: TASK-000005\n")).toEqual([]);
    expect(gateRules("t/TASK-000005/12", DOS, "id: DOS-000001\ntask: TASK-000005\n")).toEqual([]);
    // Only added records are checked; merged legacy records stay untouched.
    const text = md("id: GRV-000401\ntask: TASK-000005\nlease: LSE-000001\n");
    expect(checkRecordTaskBinding(parseBranch("t/TASK-000005/12"), [{ path: GRV, status: "modified", bytes: text.length }], { [GRV]: text })).toEqual([]);
    // Lease-free branches have no branch lease to bind against.
    expect(checkRecordTaskBinding(parseBranch("m/fix"), added(FND), { [FND]: md("id: FND-000401\nlease: LSE-000001\n") })).toEqual([]);
  });

  it("maintains the documented prior-work exceptions: same-day earlier record flags, other targets are not asked", () => {
    const sameDayEarlier = grv("GRV-000001", "2026-12-16", "LSE-000001");
    const sameDayNew = grv("GRV-000900", "2026-12-16", "LSE-000777");
    const sameDayIssues = checkPriorWorkCitations(emptyRepo({ graveyard: [sameDayEarlier, sameDayNew] as never }))
      .filter((i) => i.path === "graveyard/GRV-000900.md");
    expect(sameDayIssues).toMatchObject([{ rule: "prior-work.citation-required", level: "flag" }]);

    const otherTarget = rec("graveyard/GRV-000900.md", {
      ...common("GRV-000900", "graveyard"), created: "2026-12-16", updated: "2026-12-16", agent, kind: "null-result" as const,
      subject: "SPC-other", reason_code: "claim-survived" as const, what_was_tried: "Checked boundary.", where_it_broke: "Held.",
      lease: "LSE-000001", links: [{ type: "about" as const, target: "SPC-other" }],
    });
    expect(checkPriorWorkCitations(emptyRepo({ graveyard: [earlier, otherTarget] as never }))).toEqual([]);
  });

  it("makes evaluateGate fail a finding naming another lease on the branch", () => {
    const pins = "pins:\n  - {pin: PIN-R4-bip, path: SHRINCS.md}\n";
    const matching = evaluateGate(gateInput(md(`id: FND-000401\ntask: TASK-000005\nlease: LSE-000012\n${pins}`)), policy);
    expect(matching.conclusion).toBe("success");
    const copied = evaluateGate(gateInput(md(`id: FND-000401\ntask: TASK-000005\nlease: LSE-000999\n${pins}`)), policy);
    expect(copied.conclusion).toBe("failure");
    expect(copied.reasons).toContain("schema");
    expect(copied.issues).toContainEqual({ path: FND, rule: "record.lease-mismatch" });
    expect(copied.intake).toBeNull();
  });
});
