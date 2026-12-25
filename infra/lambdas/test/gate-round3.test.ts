import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { AUTHOR_CHECK_PR_NUMBER_MIN, evaluateGate, type GateInput } from "../hygiene/gate.ts";
import { branchTaskMatchesLease, reviewMatchesLeaseSubject } from "../hygiene/handler.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const NOW = "2026-12-15T12:00:00Z";
const FND = "findings/FND-000010/finding.md";
const baseFinding = "---\nid: FND-000010\nauthors:\n  - 100\ncreated: 2026-12-10\n---\nbody\n";
const trailers = (subject: string, task = "none") => `${subject}\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: ${task}\nSigned-off-by: A <a@users.noreply.github.com>\n`;

function mkInput(over: Partial<GateInput> = {}): GateInput {
  return {
    event: "pull_request",
    pr: { number: AUTHOR_CHECK_PR_NUMBER_MIN + 10, head_sha: "b".repeat(40), branch: "w/FND-000010", title: "FND-000010 withdraw: retract claim", body: "- [x] No writes outside the `shrincsnet` organisation: ok.\n", author_id: 100, author_login: "finder" },
    commits: [{ sha: "c".repeat(40), message: trailers("FND-000010 withdraw: retract") }],
    files: [],
    contents: {},
    baseContents: { [FND]: baseFinding },
    author: { tier: "T1", open_prs: 1, maintainer: false },
    lease: { status: "none" },
    approvals: [],
    treeIssues: [],
    now: NOW,
    ...over,
  };
}

const rules = (input: GateInput, path: string) => evaluateGate(input, policy).issues.filter((i) => i.path === path).map((i) => i.rule);

describe("gate round 3: record ownership and immutability", () => {
  const grv = "graveyard/GRV-000001.md";
  const grvBase = "---\nid: GRV-000001\nauthors:\n  - 100\ncreated: 2026-12-10\n---\nbody\n";
  const editGrv = (author_id: number, head: string) => mkInput({
    pr: { ...mkInput().pr, author_id },
    files: [{ path: grv, status: "modified", bytes: 100 }],
    contents: { [grv]: head },
    baseContents: { [FND]: baseFinding, [grv]: grvBase },
  });

  it("refuses a non-author appending themselves to a modified record's authors", () => {
    expect(rules(editGrv(999, grvBase.replace("  - 100\n", "  - 100\n  - 999\n")), grv)).toContain("gate.immutable-metadata");
    expect(rules(editGrv(999, grvBase.replace("body", "edited body")), grv)).not.toContain("gate.immutable-metadata");
  });

  it("refuses a non-author marking a record deprecated, but not an author", () => {
    const deprecated = grvBase.replace("created: 2026-12-10\n", "created: 2026-12-10\ndeprecated: true\n");
    expect(rules(editGrv(999, deprecated), grv)).toContain("gate.foreign-deprecation");
    expect(rules(editGrv(100, deprecated), grv)).not.toContain("gate.foreign-deprecation");
  });

  it("refuses a future created date and a backdated withdrawal", () => {
    const wdr = "findings/FND-000010/withdrawal.md";
    const withdraw = (created: string) => mkInput({
      files: [{ path: wdr, status: "added", bytes: 100 }],
      contents: { [wdr]: `---\nid: WDR-000010\nauthors:\n  - 100\ncreated: ${created}\n---\n` },
    });
    expect(rules(withdraw("2026-12-16T03:00:00Z"), wdr)).toContain("gate.created-future");
    expect(rules(withdraw("2026-12-14"), wdr)).toContain("gate.withdrawal-backdated");
    const today = rules(withdraw("2026-12-15"), wdr);
    expect(today).not.toContain("gate.withdrawal-backdated");
    expect(today).not.toContain("gate.created-future");
  });

  // 2026-12-25 00Z: queued PRs gated again by the train went stale at midnight and were closed.
  it("measures created freshness from when the PR was opened, not from a later re-evaluation", () => {
    const wdr = "findings/FND-000010/withdrawal.md";
    const later = (created: string, submittedAt?: string) => mkInput({
      files: [{ path: wdr, status: "added", bytes: 100 }],
      contents: { [wdr]: `---\nid: WDR-000010\nauthors:\n  - 100\ncreated: ${created}\n---\n` },
      now: "2026-12-18T00:14:00Z",
      ...(submittedAt !== undefined ? { submittedAt } : {}),
    });
    const queued = rules(later("2026-12-15", NOW), wdr);
    expect(queued).not.toContain("gate.created-stale");
    expect(queued).not.toContain("gate.withdrawal-backdated");
    expect(rules(later("2026-12-14", NOW), wdr)).toContain("gate.withdrawal-backdated");
    expect(rules(later("2026-12-12", NOW), wdr)).toContain("gate.created-stale");
    // Unknown, unparsable or future submission times fall back to the gate clock.
    expect(rules(later("2026-12-15"), wdr)).toContain("gate.created-stale");
    expect(rules(later("2026-12-15", "garbage"), wdr)).toContain("gate.created-stale");
    expect(rules(later("2026-12-15", "2026-12-19T00:00:00Z"), wdr)).toContain("gate.created-stale");
    // The future bound stays on the gate clock.
    expect(rules(later("2026-12-18", NOW), wdr)).not.toContain("gate.created-future");
  });

  describe("amendments", () => {
    const amend = (head: string, amendmentBase?: GateInput["amendmentBase"]) => mkInput({
      pr: { ...mkInput().pr, branch: "a/FND-000010", title: "FND-000010 amend: clarify" },
      commits: [{ sha: "c".repeat(40), message: trailers("FND-000010 amend: clarify") }],
      files: [{ path: FND, status: "modified", bytes: 200 }],
      contents: { [FND]: head },
      ...(amendmentBase ? { amendmentBase } : {}),
    });
    const clarified = baseFinding.replace("body", "clarified body");

    it("refuses an amendment once the finding has reviews", () => {
      expect(rules(amend(clarified, { reviews: 1, decisions: 0, withdrawn: false }), FND)).toContain("gate.amendment-after-review");
      expect(rules(amend(clarified, { reviews: 0, decisions: 0, withdrawn: false }), FND)).not.toContain("gate.amendment-after-review");
    });

    it("allows a pins-only amendment after quorum-many reviews while keeping review_round and the body (issue #43896)", () => {
      const basePins = baseFinding.replace("created: 2026-12-10\n", "created: 2026-12-10\npins:\n  - pin: PIN-R1-sa\n    path: old.pdf\n");
      const corrected = basePins.replace("path: old.pdf", "path: SHRINCS-Security-Analysis.pdf");
      const afterReviews = { reviews: 3, decisions: 0, withdrawn: false };
      const pins = (head: string, files: { path: string; status: "added" | "modified"; bytes: number }[] = [{ path: FND, status: "modified", bytes: 200 }], base = afterReviews) => mkInput({
        pr: { ...mkInput().pr, branch: "a/FND-000010", title: "FND-000010 amend: correct pins" },
        commits: [{ sha: "c".repeat(40), message: trailers("FND-000010 amend: correct pins") }],
        files,
        contents: { [FND]: head },
        baseContents: { [FND]: basePins },
        amendmentBase: base,
      });
      expect(rules(pins(corrected), FND)).not.toContain("gate.amendment-after-review");
      // Updating `updated` is metadata, not a semantic change.
      const dated = corrected.replace("created: 2026-12-10\n", "created: 2026-12-10\nupdated: 2026-12-15\n");
      expect(rules(pins(dated), FND)).not.toContain("gate.amendment-after-review");
      // review_round cannot be raised, the body cannot change, and no other metadata may move after reviews.
      expect(rules(pins(corrected.replace("created: 2026-12-10\n", "created: 2026-12-10\nreview_round: 2\n")), FND)).toContain("gate.amendment-after-review");
      expect(rules(pins(corrected.replace("body", "changed body")), FND)).toContain("gate.amendment-after-review");
      expect(rules(pins(corrected.replace("body", "changed body"), [{ path: FND, status: "modified", bytes: 200 }, { path: "findings/FND-000010/evidence/x.txt", status: "added" as const, bytes: 1 }]), FND)).toContain("gate.amendment-after-review");
      expect(rules(pins(corrected, undefined, { reviews: 0, decisions: 0, withdrawn: false }), FND)).not.toContain("gate.amendment-after-review");
      expect(rules(pins(corrected, undefined, { reviews: 3, decisions: 1, withdrawn: false }), FND)).toContain("gate.amendment-after-review");
      expect(rules(pins(corrected, undefined, { reviews: 3, decisions: 0, withdrawn: true }), FND)).toContain("gate.amendment-after-review");
    });

    it("refuses an amendment that changes co_finder_shares", () => {
      const shares = clarified.replace("created: 2026-12-10\n", "created: 2026-12-10\nco_finder_shares:\n  100: 1\n");
      expect(rules(amend(shares, { reviews: 0, decisions: 0, withdrawn: false }), FND)).toContain("gate.immutable-metadata");
      expect(rules(amend(clarified, { reviews: 0, decisions: 0, withdrawn: false }), FND)).not.toContain("gate.immutable-metadata");
    });
  });

  it("refuses maintainer-only task fields from a non-maintainer proposal", () => {
    const task = "tasks/TASK-000200.md";
    const propose = (extra: string) => mkInput({
      pr: { ...mkInput().pr, branch: "p/new-task", title: "proposal: add a task" },
      commits: [{ sha: "c".repeat(40), message: trailers("proposal: add a task") }],
      files: [{ path: task, status: "added", bytes: 500 }],
      contents: { [task]: `---\nid: TASK-000200\ntype: task\n${extra}---\nbody\n` },
      baseContents: {},
    });
    expect(rules(propose("scope_author_maintainer: true\n"), task)).toContain("gate.maintainer-task-fields");
    expect(rules(propose("points_basis: 6000\n"), task)).toContain("gate.maintainer-task-fields");
    expect(rules(propose(""), task)).not.toContain("gate.maintainer-task-fields");
  });
});

describe("reviewMatchesLeaseSubject", () => {
  const review = (subject: string, round?: number) => ({
    "findings/FND-1/reviews/REV-000001.md": `---\nid: REV-000001\nsubject: ${subject}\n${round === undefined ? "" : `review_round: ${round}\n`}---\nbody\n`,
  });

  it("binds a review to its lease's subject and round", () => {
    expect(reviewMatchesLeaseSubject("REV-000001", review("FND-2"), { valid: true, reason: "ok", subject: "FND-1", subject_round: 1 })).toBe(false);
    expect(reviewMatchesLeaseSubject("REV-000001", review("FND-1", 2), { valid: true, reason: "ok", subject: "FND-1#escalation", subject_round: 2 })).toBe(true);
    expect(reviewMatchesLeaseSubject("REV-000001", review("FND-1", 3), { valid: true, reason: "ok", subject: "FND-1#escalation", subject_round: 2 })).toBe(false);
    expect(reviewMatchesLeaseSubject("REV-000001", review("FND-1", 3), { valid: true, reason: "ok", subject: "FND-1#second-look", subject_round: 1 })).toBe(true);
    expect(reviewMatchesLeaseSubject("REV-000001", review("FND-9", 7), { valid: true, reason: "ok" })).toBe(true);
  });
});

describe("branchTaskMatchesLease", () => {
  it("binds the branch's task to the lease's task", () => {
    expect(branchTaskMatchesLease("TASK-000001", { valid: true, reason: "ok", task: "TASK-000001" })).toBe(true);
    expect(branchTaskMatchesLease("TASK-000002", { valid: true, reason: "ok", task: "TASK-000001" })).toBe(false);
    expect(branchTaskMatchesLease("TASK-000002", { valid: true, reason: "ok", task: "unsolicited-finding" })).toBe(false);
  });
  it("does not bind an older API's reply, nor a lease whose task no branch can name", () => {
    expect(branchTaskMatchesLease("TASK-000002", { valid: true, reason: "ok" })).toBe(true);
    expect(branchTaskMatchesLease("TASK-900001", { valid: true, reason: "ok", task: "MIS-000001#misalignment" })).toBe(true);
  });
});
