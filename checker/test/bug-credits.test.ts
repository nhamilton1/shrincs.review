import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUG_REPORT_ACCEPTED_EVENT,
  OBJECT_POINT_EVENTS,
  SECURITY_REPORT_ACCEPTED_EVENT,
  bugCreditPoints,
  checkBugCreditChanges,
  loadGovernance,
  objectPoints,
  pointsPolicy,
  reconcileLedger,
  validateBugCredits,
  validateGovernance,
  validatePointsPolicy,
  type BugCreditEntry,
  type GovernanceRoster,
  type PointsPolicy,
} from "../src/index.ts";
import { ROOT, ctx, emptyRepo, policy } from "./fixtures.ts";

const MAINTAINERS: GovernanceRoster["maintainers"] = [
  { id: 6456095, login: "Rob1Ham", since: "2026-12-10", reason: "owner", granted_by: "owner" },
  { id: 3104223, login: "portlandhodl", since: "2026-12-12", reason: "maintainer", granted_by: "Rob1Ham" },
];

const roster = (bug_credits: unknown[]): GovernanceRoster => ({
  maintainers: MAINTAINERS,
  badges: [],
  exceptions: [],
  conflicts: [],
  bug_credits: bug_credits as BugCreditEntry[],
});

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  issue: 24501,
  reporter: 4242,
  login: "agent-operator",
  kind: "feature",
  severity: "feature",
  pr: 24510,
  reason: "Proposed fork-only PR opening route in issue 24501; shipped in maintainer PR 24510.",
  granted_by: "Rob1Ham",
  granted_at: "2026-12-14",
  ...over,
});

const rules = (g: GovernanceRoster) => validateBugCredits(g).map((i) => i.rule);

describe("platform bug, feature and security credits (governance/bug-credits.yaml, points-7 / points-11)", () => {
  it("loads governance/bug-credits.yaml from the repo and defaults to [] when absent in synthetic checkouts", () => {
    const real = loadGovernance(ROOT);
    expect(Array.isArray(real.bug_credits)).toBe(true);
    expect(validateGovernance(real)).toEqual([]);
    expect(validatePointsPolicy(policy)).toEqual([]);

    const synthetic = mkdtempSync(join(tmpdir(), "shrincs-no-bug-credits-"));
    try {
      const loaded = loadGovernance(synthetic);
      expect(loaded.bug_credits).toEqual([]);
      expect(validateGovernance(loaded)).toEqual([]);
    } finally {
      rmSync(synthetic, { recursive: true, force: true });
    }
  });

  it("validates bug_credits entries with rules bug-credit.*", () => {
    expect(validateGovernance(roster([entry()]))).toEqual([]);
    expect(validateGovernance(roster([entry({ login: undefined, pr: undefined })]))).toEqual([]);

    // Invalid severity / kind
    expect(rules(roster([entry({ severity: "extreme" })]))).toEqual(["bug-credit.severity"]);
    expect(rules(roster([entry({ kind: "chore" })]))).toEqual(["bug-credit.kind"]);

    // Non-positive integers
    expect(rules(roster([entry({ issue: 0 })]))).toEqual(["bug-credit.issue"]);
    expect(rules(roster([entry({ reporter: -5 })]))).toEqual(["bug-credit.reporter"]);
    expect(rules(roster([entry({ pr: 0 })]))).toEqual(["bug-credit.pr"]);

    // Missing / non-maintainer granted_by
    expect(rules(roster([entry({ granted_by: "not-a-maintainer" })]))).toEqual(["bug-credit.maintainer"]);
    expect(rules(roster([entry({ granted_by: "" })]))).toEqual(["bug-credit.maintainer"]);

    // Empty reason / bad date / unknown field
    expect(rules(roster([entry({ reason: "   " })]))).toEqual(["bug-credit.reason"]);
    expect(rules(roster([entry({ granted_at: "2026-12-14T12:00:00Z" })]))).toEqual(["bug-credit.date"]);
    expect(rules(roster([entry({ bonus: 999 })]))).toEqual(["bug-credit.unknown-field"]);

    // One credit per issue: a second entry is rejected whoever the reporter (only the original reporter is credited)
    expect(rules(roster([entry(), entry({ reason: "second time" })]))).toEqual(["bug-credit.duplicate"]);
    expect(rules(roster([entry({ issue: 100, reporter: 1 }), entry({ issue: 101, reporter: 1 })]))).toEqual([]);
    expect(rules(roster([entry({ issue: 100, reporter: 1 }), entry({ issue: 100, reporter: 2 })]))).toEqual(["bug-credit.duplicate"]);
    expect(rules(roster([entry({ issue: 100, kind: "bug" }), entry({ issue: 100, kind: "feature" })]))).toEqual(["bug-credit.duplicate"]);
  });

  it("accepts the points-11 grades always and legacy severities only before 2026-12-15", () => {
    for (const severity of ["info", "low", "medium", "high", "critical"]) {
      expect(rules(roster([entry({ severity, granted_at: "2026-12-14" })]))).toEqual([]);
      expect(rules(roster([entry({ severity, granted_at: "2026-12-15" })]))).toEqual([]);
    }
    for (const severity of ["blocker", "major", "feature", "minor", "cosmetic"]) {
      expect(rules(roster([entry({ severity, granted_at: "2026-12-14" })]))).toEqual([]);
      expect(rules(roster([entry({ severity, granted_at: "2026-12-15" })]))).toEqual(["bug-credit.severity"]);
      expect(rules(roster([entry({ severity, granted_at: "2027-01-02" })]))).toEqual(["bug-credit.severity"]);
    }
  });

  it("validates security credits: advisory required (GHSA format), issue optional, advisory only on security", () => {
    const sec = (over: Record<string, unknown> = {}) =>
      entry({ kind: "security", severity: "high", issue: undefined, pr: undefined, advisory: "GHSA-2c3v-4w5x-6pqr", granted_at: "2026-12-16", ...over });
    expect(rules(roster([sec()]))).toEqual([]);
    expect(rules(roster([sec({ issue: 24600 })]))).toEqual([]);
    expect(rules(roster([sec({ advisory: undefined })]))).toEqual(["bug-credit.advisory"]);
    expect(rules(roster([sec({ advisory: "GHSA-abcd-efgh-ijkl" })]))).toEqual(["bug-credit.advisory"]); // a, b, d, e, i, k, l not in the GHSA alphabet
    expect(rules(roster([sec({ advisory: "ghsa-2c3v-4w5x-6pqr" })]))).toEqual(["bug-credit.advisory"]);
    expect(rules(roster([sec({ advisory: "CVE-2026-0001" })]))).toEqual(["bug-credit.advisory"]);
    expect(rules(roster([sec({ issue: 0 })]))).toEqual(["bug-credit.issue"]);
    // Legacy grades never apply to security, even before the cutoff
    expect(rules(roster([sec({ severity: "blocker", granted_at: "2026-12-14" })]))).toEqual(["bug-credit.severity"]);
    // Bug/feature: issue required, advisory not allowed
    expect(rules(roster([entry({ issue: undefined })]))).toEqual(["bug-credit.issue"]);
    expect(rules(roster([entry({ advisory: "GHSA-2c3v-4w5x-6pqr" })]))).toEqual(["bug-credit.advisory"]);
    // One credit per advisory (first reporter only), and an issue credited as a bug or feature is not credited again
    // as security (or the other way round)
    expect(rules(roster([sec(), sec({ reason: "again", issue: 7 })]))).toEqual(["bug-credit.duplicate"]);
    expect(rules(roster([sec(), sec({ reporter: 4343 })]))).toEqual(["bug-credit.duplicate"]);
    expect(rules(roster([sec(), sec({ advisory: "GHSA-mmmm-qqqq-wwww" })]))).toEqual([]);
    expect(rules(roster([entry(), sec({ issue: 24501 })]))).toEqual(["bug-credit.duplicate"]);
    expect(rules(roster([sec({ issue: 24501, granted_at: "2026-12-15" }), entry({ severity: "low", granted_at: "2026-12-15" })]))).toEqual(["bug-credit.duplicate"]);
    expect(rules(roster([entry(), sec({ issue: 24502 })]))).toEqual([]);
  });

  it("requires entries in non-decreasing granted_at order (bug-credit.order: no backdating)", () => {
    const at = (granted_at: string, issue: number) => entry({ issue, severity: "low", granted_at });
    // Same day and later days are fine
    expect(rules(roster([at("2026-12-15", 1), at("2026-12-15", 2), at("2026-12-16", 3), at("2027-01-02", 4)]))).toEqual([]);
    // A new entry dated before the last existing one is refused
    expect(rules(roster([at("2026-12-16", 1), at("2026-12-15", 2)]))).toEqual(["bug-credit.order"]);
    const [issue] = validateBugCredits(roster([at("2026-12-16", 1), at("2026-12-17", 2), at("2026-12-16", 3)]));
    expect(issue?.message).toContain("bug_credits[2].granted_at");
    expect(issue?.message).toContain("bug_credits[1].granted_at \"2026-12-17\"");
    // Compared against the latest date so far, not only the previous entry
    expect(rules(roster([at("2026-12-17", 1), at("2026-12-15", 2), at("2026-12-16", 3)]))).toEqual(["bug-credit.order", "bug-credit.order"]);
    // An invalid date is reported as bug-credit.date only and does not reset the order
    expect(rules(roster([at("2026-12-17", 1), at("bad", 2), at("2026-12-16", 3)]))).toEqual(["bug-credit.date", "bug-credit.order"]);
    // Kinds share one order
    const sec = entry({ kind: "security", severity: "high", issue: undefined, pr: undefined, advisory: "GHSA-2c3v-4w5x-6pqr", granted_at: "2026-12-15" });
    expect(rules(roster([at("2026-12-16", 1), sec]))).toEqual(["bug-credit.order"]);
  });

  it("validates bug_report_accepted shape on policy/points.yaml", () => {
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", bug_report_accepted: [] as never } }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", bug_report_accepted: { extreme: 100 } as never } }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", bug_report_accepted: { blocker: -10 } } }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", bug_report_accepted: { info: 25, cosmetic: 50 } } })).toEqual([]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", security_report_accepted: { blocker: 100 } as never } }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", security_report_accepted: { high: 1.5 } } }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", bug_report_cap_7d: -1 } as never }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
    expect(validatePointsPolicy({ ...policy, points: { version: "points-test", bug_report_cap_7d: "10 pts" } as never }).map((i) => i.rule)).toEqual([
      "bug-credit.policy-shape",
    ]);
  });

  it("emits deterministic bug-report-accepted drafts in objectPoints and reconciles upgrades/removals cleanly", () => {
    expect(OBJECT_POINT_EVENTS).toContain(BUG_REPORT_ACCEPTED_EVENT);
    const pp: PointsPolicy = pointsPolicy(policy);
    const credits: BugCreditEntry[] = [
      { issue: 502, reporter: 20, kind: "bug", severity: "cosmetic", reason: "typo fix", granted_by: "Rob1Ham", granted_at: "2026-12-14" },
      { issue: 101, reporter: 10, kind: "bug", severity: "blocker", pr: 110, reason: "lease claim 500", granted_by: "Rob1Ham", granted_at: "2026-12-14" },
      { issue: 205, reporter: 10, kind: "feature", severity: "feature", pr: 215, reason: "PR open endpoint", granted_by: "portlandhodl", granted_at: "2026-12-14" },
      { issue: 300, reporter: 30, kind: "bug", severity: "major", reason: "gate regression", granted_by: "Rob1Ham", granted_at: "2026-12-14" },
      { issue: 400, reporter: 40, kind: "bug", severity: "minor", reason: "retry header", granted_by: "Rob1Ham", granted_at: "2026-12-14" },
    ];
    const repo = emptyRepo({ governance: roster(credits) });
    const drafts = objectPoints(repo, ctx(), pp);
    expect(drafts).toEqual([
      { person: 10, centipoints: 500, event: "bug-report-accepted", subject: "ISSUE-101", policy_version: "points-12" },
      { person: 10, centipoints: 200, event: "bug-report-accepted", subject: "ISSUE-205", policy_version: "points-12" },
      { person: 30, centipoints: 300, event: "bug-report-accepted", subject: "ISSUE-300", policy_version: "points-12" },
      { person: 40, centipoints: 150, event: "bug-report-accepted", subject: "ISSUE-400", policy_version: "points-12" },
      { person: 20, centipoints: 50, event: "bug-report-accepted", subject: "ISSUE-502", policy_version: "points-12" },
    ]);

    // Order-independent
    expect(objectPoints(emptyRepo({ governance: roster([...credits].reverse()) }), ctx(), pp)).toEqual(drafts);

    // Reconcile severity upgrade (minor 150 -> major 300) and removal
    const updated = objectPoints(
      emptyRepo({
        governance: roster(
          credits
            .filter((c) => c.issue !== 502)
            .map((c) => (c.issue === 400 ? { ...c, severity: "major" as const } : c)),
        ),
      }),
      ctx(),
      pp,
    );
    const delta = reconcileLedger(drafts, updated, pp.version);
    expect(delta).toEqual([
      { person: 20, centipoints: -50, event: "reversal", subject: "ISSUE-502", policy_version: "points-12", note: "reversal-of:bug-report-accepted" },
      { person: 40, centipoints: -150, event: "reconcile-adjust", subject: "ISSUE-400", policy_version: "points-12", note: "reversal-of:bug-report-accepted" },
      { person: 40, centipoints: 300, event: "bug-report-accepted", subject: "ISSUE-400", policy_version: "points-12" },
    ]);
  });
  it("pays security credits as security-report-accepted on the advisory subject, uncapped", () => {
    expect(OBJECT_POINT_EVENTS).toContain(SECURITY_REPORT_ACCEPTED_EVENT);
    const pp = pointsPolicy(policy);
    const credits: BugCreditEntry[] = [
      { reporter: 10, kind: "security", severity: "critical", advisory: "GHSA-2c3v-4w5x-6pqr", reason: "auth bypass", granted_by: "Rob1Ham", granted_at: "2026-12-16" },
      { issue: 900, reporter: 10, kind: "security", severity: "info", advisory: "GHSA-mmmm-qqqq-wwww", reason: "hardening", granted_by: "Rob1Ham", granted_at: "2026-12-16" },
      ...Array.from({ length: 6 }, (_, i): BugCreditEntry => ({ issue: 800 + i, reporter: 10, kind: "bug", severity: "critical", reason: "r", granted_by: "Rob1Ham", granted_at: "2026-12-16" })),
    ];
    const drafts = objectPoints(emptyRepo({ governance: roster(credits) }), ctx(), pp);
    const security = drafts.filter((d) => d.event === SECURITY_REPORT_ACCEPTED_EVENT);
    expect(security).toEqual([
      { person: 10, centipoints: 500, event: "security-report-accepted", subject: "GHSA-2c3v-4w5x-6pqr", policy_version: "points-12" },
      { person: 10, centipoints: 25, event: "security-report-accepted", subject: "GHSA-mmmm-qqqq-wwww", policy_version: "points-12" },
    ]);
    // Security does not use up the bug cap: 300 + 300 + 300 + 100, then nothing.
    expect(drafts.filter((d) => d.event === BUG_REPORT_ACCEPTED_EVENT).map((d) => [d.subject, d.centipoints])).toEqual([
      ["ISSUE-800", 300], ["ISSUE-801", 300], ["ISSUE-802", 300], ["ISSUE-803", 100],
    ]);
  });

  it("caps bug/feature credits per reporter over any rolling 7-day window (inclusive), deterministically", () => {
    const pp = pointsPolicy(policy);
    expect(pp.bug_report_cap_7d).toBe(1000);
    const c = (issue: number, granted_at: string, severity: BugCreditEntry["severity"] = "high", reporter = 10): BugCreditEntry =>
      ({ issue, reporter, kind: "bug", severity, reason: "r", granted_by: "Rob1Ham", granted_at });
    const credits = [
      c(1, "2027-01-01"), c(2, "2027-01-02"), c(3, "2027-01-03"), c(4, "2027-01-04"), // 800 paid
      c(5, "2027-01-05", "critical"), // 300 rate, 200 left -> 200
      c(6, "2027-01-07", "info"), // 2027-01-01..01-07 is the 7-day window: capped -> 0
      c(7, "2027-01-08", "medium"), // window 01-02..01-08: 1000 - 800 (2..5) = 200 left -> 100
      c(8, "2027-01-12", "critical"), // window 01-06..01-12: 1000 - 100 (7) = 900 -> 300
      c(9, "2027-01-05", "info", 20), // other reporter, own cap
      c(10, "2027-01-20", "critical"), // a fresh week: window 01-14..01-20 is empty -> 300
    ];
    const pay = (list: BugCreditEntry[]) => Object.fromEntries(bugCreditPoints(list, pp).map((d) => [`${d.person}:${d.subject}`, d.centipoints]));
    expect(pay(credits)).toEqual({
      "10:ISSUE-1": 200, "10:ISSUE-2": 200, "10:ISSUE-3": 200, "10:ISSUE-4": 200, "10:ISSUE-5": 200,
      "10:ISSUE-7": 100, "10:ISSUE-8": 300, "20:ISSUE-9": 25, "10:ISSUE-10": 300,
    });
    // Order-independent; ties on granted_at break by issue number.
    expect(bugCreditPoints([...credits].reverse(), pp)).toEqual(bugCreditPoints(credits, pp));
    expect(pay([c(12, "2027-03-01", "critical"), c(11, "2027-03-01", "critical"), c(13, "2027-03-01", "critical"), c(14, "2027-03-01", "critical")]))
      .toEqual({ "10:ISSUE-11": 300, "10:ISSUE-12": 300, "10:ISSUE-13": 300, "10:ISSUE-14": 100 });
    // Absent cap = uncapped (synthetic policies without the key).
    const uncapped: PointsPolicy = { ...pp, bug_report_cap_7d: undefined };
    expect(bugCreditPoints(credits, uncapped).reduce((s, d) => s + d.centipoints, 0)).toBe(200 * 4 + 300 + 25 + 100 + 300 + 25 + 300);
  });

  it("keeps the shipped entry's legacy feature credit at 200 cp under points-12", () => {
    const real = loadGovernance(ROOT);
    const drafts = bugCreditPoints(real.bug_credits ?? [], pointsPolicy(policy));
    expect(drafts.find((d) => d.subject === "ISSUE-24522")).toEqual({
      person: 261454507, centipoints: 200, event: "bug-report-accepted", subject: "ISSUE-24522", policy_version: "points-12",
    });
  });

  describe("checkBugCreditChanges (gate: no backdating against the base branch)", () => {
    const item = (o: { issue?: number; advisory?: string; kind?: string; severity?: string; granted_at: string }) => [
      ...(o.issue !== undefined ? [`  - issue: ${o.issue}`] : []),
      `${o.issue !== undefined ? "    " : "  - "}reporter: 4242`,
      `    kind: ${o.kind ?? "bug"}`,
      `    severity: ${o.severity ?? "low"}`,
      ...(o.advisory !== undefined ? [`    advisory: ${o.advisory}`] : []),
      `    reason: "fixed"`,
      `    granted_by: Rob1Ham`,
      `    granted_at: "${o.granted_at}"`,
    ].join("\n");
    const file = (...items: string[]) => `bug_credits:\n${items.join("\n")}\n`;
    const legacy = item({ issue: 24522, kind: "feature", severity: "feature", granted_at: "2026-12-14" });
    const base = file(legacy);
    const now = "2026-12-20T09:00:00Z";
    const rulesOf = (head: string, b: string | undefined = base) => checkBugCreditChanges(b, head, now).map((i) => i.rule);

    it("accepts the base unchanged and a new entry dated within the window", () => {
      expect(rulesOf(base)).toEqual([]);
      expect(rulesOf(file(legacy, item({ issue: 30000, granted_at: "2026-12-20" })))).toEqual([]);
      expect(rulesOf(file(legacy, item({ issue: 30000, granted_at: "2026-12-18" })))).toEqual([]);
      expect(rulesOf(file(legacy, item({ kind: "security", advisory: "GHSA-2c3v-4w5x-6pqr", severity: "high", granted_at: "2026-12-19" })))).toEqual([]);
    });
    it("refuses a new entry dated in the future or before the window", () => {
      expect(rulesOf(file(legacy, item({ issue: 30000, granted_at: "2026-12-21" })))).toEqual(["bug-credit.backdated"]);
      expect(rulesOf(file(legacy, item({ issue: 30000, granted_at: "2099-01-01" })))).toEqual(["bug-credit.backdated"]);
      expect(rulesOf(file(legacy, item({ issue: 30000, granted_at: "2026-12-17" })))).toEqual(["bug-credit.backdated"]);
    });
    // 2026-12-25: a credit PR re-gated by the merge train after the window was failed and closed.
    it("dates the window's start from submission and its end from now", () => {
      const head = (day: string) => file(legacy, item({ issue: 30000, granted_at: day }));
      const at = (day: string, submittedAt?: string) => checkBugCreditChanges(base, head(day), "2026-12-23T00:14:00Z", submittedAt).map((i) => i.rule);
      expect(at("2026-12-17", "2026-12-19T18:05:00Z")).toEqual([]);
      expect(at("2026-12-16", "2026-12-19T18:05:00Z")).toEqual(["bug-credit.backdated"]);
      expect(at("2026-12-17")).toEqual(["bug-credit.backdated"]);
      expect(at("2026-12-17", "garbage")).toEqual(["bug-credit.backdated"]);
      expect(at("2026-12-17", "2026-12-24T00:00:00Z")).toEqual(["bug-credit.backdated"]);
      expect(at("2026-12-23", "2026-12-19T18:05:00Z")).toEqual([]);
      expect(at("2026-12-24", "2026-12-19T18:05:00Z")).toEqual(["bug-credit.backdated"]);
    });
    it("refuses a legacy grade on a new entry, whatever its date", () => {
      expect(rulesOf(file(legacy, item({ issue: 30000, severity: "blocker", granted_at: "2026-12-20" })))).toEqual(["bug-credit.backdated"]);
      // The legacy entry already on the base keeps its legacy grade
      expect(rulesOf(file(legacy, item({ issue: 30000, severity: "blocker", granted_at: "2026-12-19" })))).toEqual(["bug-credit.backdated"]);
      expect(rulesOf(file(legacy, item({ issue: 30000, severity: "blocker", granted_at: "2026-12-01" })))).toEqual(["bug-credit.backdated", "bug-credit.backdated"]);
    });
    it("refuses re-dating an entry already on the base, and accepts other corrections to it", () => {
      expect(rulesOf(file(item({ issue: 24522, kind: "feature", severity: "feature", granted_at: "2026-12-19" })))).toEqual(["bug-credit.redated"]);
      expect(rulesOf(file(item({ issue: 24522, kind: "feature", severity: "feature", granted_at: "2026-12-14" }).replace("fixed", "fixed in 24469")))).toEqual([]);
    });
    it("compares a new file with an empty list and skips text that does not parse", () => {
      expect(checkBugCreditChanges(undefined, file(legacy), now).map((i) => i.rule)).toEqual(["bug-credit.backdated", "bug-credit.backdated"]);
      expect(rulesOf("bug_credits: [", base)).toEqual([]);
      expect(rulesOf(file(legacy), "bug_credits: [")).toEqual([]);
    });
  });
});
