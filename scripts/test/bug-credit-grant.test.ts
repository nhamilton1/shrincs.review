import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { main, type Interface } from "../bug-credit/grant.ts";
import { REPORTER_APP_LOGIN, appendEntry, buildEntry, parseArgs, parseReportMarker, renderEntry, type GrantArgs, type GrantEntry, type IssueView } from "../bug-credit/parse.ts";
import type { GovernanceRoster } from "../../checker/src/model.ts";

const MARKER = "<!-- shrincs-report: v1 report=BUG-AbC_12-x reporter_id=261454507 login=TrueNorthMedia kind=bug -->";

const HEADER = `# Platform bug and workflow feature report credits.
# Each entry: ...
bug_credits:
  - issue: 24522
    reporter: 261454507
    login: TrueNorthMedia
    kind: feature
    severity: feature
    pr: 24469
    reason: "Existing grant"
    granted_by: Rob1Ham
    granted_at: "2026-12-14"
`;

describe("parseReportMarker", () => {
  it("reads the marker on the last non-empty line", () => {
    expect(parseReportMarker(`**Reported by:** x\n\nbody text\n${MARKER}\n\n`)).toEqual({
      report: "BUG-AbC_12-x", reporter: 261454507, login: "TrueNorthMedia", kind: "bug",
    });
  });

  it("reads kind=feature and CRLF bodies", () => {
    const m = parseReportMarker(`text\r\n${MARKER.replace("kind=bug", "kind=feature")}\r\n`);
    expect(m?.kind).toBe("feature");
  });

  it("ignores a marker that is not the last line (reporter-typed text)", () => {
    expect(parseReportMarker(`${MARKER}\nmore reporter text`)).toBeUndefined();
  });

  it("drops the u<id> fallback and invalid logins but keeps the reporter", () => {
    expect(parseReportMarker(MARKER.replace("login=TrueNorthMedia", "login=u261454507"))).toEqual({
      report: "BUG-AbC_12-x", reporter: 261454507, kind: "bug",
    });
    expect(parseReportMarker(MARKER.replace("login=TrueNorthMedia", "login=-bad-"))?.login).toBeUndefined();
  });

  it("rejects missing, malformed and other-version markers", () => {
    for (const body of [
      null, "", "no marker here",
      MARKER.replace("v1", "v2"),
      MARKER.replace("reporter_id=261454507", "reporter_id=0"),
      MARKER.replace("reporter_id=261454507", "reporter_id=12a"),
      MARKER.replace("kind=bug", "kind=security"),
      MARKER.replace("report=BUG-AbC_12-x", "report=FND-000001"),
      `${MARKER} trailing`,
      "<!-- shrincs-report-plus-one: v1 report=BUG-a reporter_id=1 login=a -->",
    ]) {
      expect(parseReportMarker(body)).toBeUndefined();
    }
  });
});

describe("parseArgs", () => {
  const base = ["--severity", "medium", "--granted-by", "Rob1Ham", "--reason", "Fixed the gate"];

  it("parses an issue grant", () => {
    const r = parseArgs(["--issue", "42", "--pr", "43", "--kind", "feature", "--dry-run", ...base]);
    expect(r).toEqual({ ok: true, value: { issue: 42, pr: 43, kind: "feature", dryRun: true, severity: "medium", grantedBy: "Rob1Ham", reason: "Fixed the gate" } });
  });

  it("parses a security grant and infers kind", () => {
    const r = parseArgs(["--advisory", "GHSA-2c3f-gh4j-mpqr", "--reporter", "7", "--login", "alice", ...base]);
    expect(r.ok && r.value.kind).toBe("security");
  });

  it.each([
    [["--issue", "1", "--severity", "major", "--granted-by", "a", "--reason", "r"], "--severity must be one of"],
    [["--issue", "1", "--severity", "blocker", "--granted-by", "a", "--reason", "r"], "--severity must be one of"],
    [["--issue", "0", ...base], "--issue must be a positive integer"],
    [[...base], "--issue N is required"],
    [["--advisory", "GHSA-aaaa-aaaa-aaaa", "--reporter", "1", "--login", "a", ...base], "--advisory must be"],
    [["--advisory", "GHSA-2c3f-gh4j-mpqr", "--reporter", "1", ...base], "needs --reporter and --login"],
    [["--advisory", "GHSA-2c3f-gh4j-mpqr", "--reporter", "1", "--login", "a", "--kind", "bug", ...base], "only for --kind security"],
    [["--kind", "security", "--issue", "1", ...base], "needs --advisory"],
    [["--issue", "1", "--login", "a", ...base], "--login needs --reporter"],
    [["--issue", "1", "--date", "2026-12-01", ...base], "unknown option --date"],
    [["--issue", "1", "--severity", "low", "--granted-by", "a", "--reason", "two\nlines"], "one line"],
    [["--issue", "1", "--issue", "2", ...base], "given twice"],
    [["--issue", "1", "--bogus", "x", ...base], "unknown option"],
    [["--issue", "1", "--severity", "low", "--granted-by", "a"], "--reason is required"],
  ])("refuses %j", (argv, message) => {
    const r = parseArgs(argv);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(message);
  });
});

const issueArgs = (extra: Partial<GrantArgs> = {}): GrantArgs => ({ issue: 42, severity: "low", reason: "Fixed", grantedBy: "Rob1Ham", dryRun: false, ...extra });
const botIssue = (body: string | null, extra: Partial<IssueView> = {}): IssueView => ({ number: 42, body, authorLogin: REPORTER_APP_LOGIN, isPullRequest: false, ...extra });

describe("buildEntry", () => {
  it("derives reporter, login and kind from the marker", () => {
    expect(buildEntry(issueArgs({ pr: 50 }), botIssue(`x\n${MARKER}`), "2026-12-15")).toEqual({
      ok: true,
      value: { issue: 42, reporter: 261454507, login: "TrueNorthMedia", kind: "bug", severity: "low", pr: 50, reason: "Fixed", granted_by: "Rob1Ham", granted_at: "2026-12-15" },
    });
  });

  it("lets the maintainer reclassify the kind; granted_at is always today (no backdating)", () => {
    const r = buildEntry(issueArgs({ kind: "feature" }), botIssue(MARKER), "2026-12-15");
    expect(r.ok && [r.value.kind, r.value.granted_at]).toEqual(["feature", "2026-12-15"]);
  });

  it("refuses a missing marker unless --reporter is given", () => {
    const r = buildEntry(issueArgs(), botIssue("no marker"), "2026-12-15");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("no shrincs-report: v1 marker");
    const ok = buildEntry(issueArgs({ reporter: 9, login: "bob" }), botIssue("no marker"), "2026-12-15");
    expect(ok.ok && [ok.value.reporter, ok.value.login, ok.value.kind]).toEqual([9, "bob", "bug"]);
  });

  it("trusts the marker only on an issue the reporter App opened, not a person or another bot", () => {
    for (const authorLogin of ["TrueNorthMedia", "github-actions[bot]", undefined]) {
      const r = buildEntry(issueArgs(), botIssue(MARKER, { authorLogin }), "2026-12-15");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("not filed through the API");
    }
  });

  it("refuses overrides that contradict the marker, pull requests and mismatched numbers", () => {
    expect(buildEntry(issueArgs({ reporter: 1 }), botIssue(MARKER), "2026-12-15").ok).toBe(false);
    expect(buildEntry(issueArgs({ reporter: 261454507, login: "someoneelse" }), botIssue(MARKER), "2026-12-15").ok).toBe(false);
    expect(buildEntry(issueArgs(), botIssue(MARKER, { isPullRequest: true }), "2026-12-15").ok).toBe(false);
    expect(buildEntry(issueArgs(), botIssue(MARKER, { number: 41 }), "2026-12-15").ok).toBe(false);
  });

  it("builds a security entry without reading an issue", () => {
    const r = buildEntry({ advisory: "GHSA-2c3f-gh4j-mpqr", reporter: 7, login: "alice", kind: "security", severity: "high", reason: "Auth bypass", grantedBy: "Rob1Ham", dryRun: false }, undefined, "2026-12-15");
    expect(r).toEqual({ ok: true, value: { advisory: "GHSA-2c3f-gh4j-mpqr", reporter: 7, login: "alice", kind: "security", severity: "high", reason: "Auth bypass", granted_by: "Rob1Ham", granted_at: "2026-12-15" } });
  });
});

const entry: GrantEntry = { issue: 42, reporter: 261454507, login: "TrueNorthMedia", kind: "bug", severity: "medium", pr: 50, reason: "Gate said \"ok\": fixed", granted_by: "Rob1Ham", granted_at: "2026-12-15" };

describe("renderEntry", () => {
  it("renders in the file's style and round-trips through YAML", () => {
    const text = renderEntry(entry);
    expect(text).toBe([
      "  - issue: 42",
      "    reporter: 261454507",
      "    login: TrueNorthMedia",
      "    kind: bug",
      "    severity: medium",
      "    pr: 50",
      "    reason: \"Gate said \\\"ok\\\": fixed\"",
      "    granted_by: Rob1Ham",
      "    granted_at: \"2026-12-15\"",
      "",
    ].join("\n"));
    expect((parseYaml(`bug_credits:\n${text}`) as { bug_credits: unknown[] }).bug_credits[0]).toEqual(entry);
  });

  it("quotes logins YAML would read as another type", () => {
    const text = renderEntry({ ...entry, login: "1234", granted_by: "null" });
    expect(text).toContain("login: \"1234\"");
    expect(text).toContain("granted_by: \"null\"");
    expect((parseYaml(`bug_credits:\n${text}`) as { bug_credits: GrantEntry[] }).bug_credits[0]!.login).toBe("1234");
  });

  it("renders a security entry with the advisory", () => {
    const { issue: _issue, pr: _pr, ...rest } = entry;
    const text = renderEntry({ ...rest, kind: "security", advisory: "GHSA-2c3f-gh4j-mpqr" });
    expect(text.startsWith("  - reporter: 261454507\n")).toBe(true);
    expect(text).toContain("    severity: medium\n    advisory: GHSA-2c3f-gh4j-mpqr\n    reason:");
  });
});

describe("appendEntry", () => {
  it("appends as text and keeps the header comments", () => {
    const r = appendEntry(HEADER, entry);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.text.startsWith(HEADER)).toBe(true);
    expect(r.value.text.slice(HEADER.length)).toBe(renderEntry(entry));
    expect(r.value.entries).toHaveLength(2);
  });

  it("adds a missing final newline and turns an empty flow list into a block list", () => {
    expect(appendEntry(HEADER.trimEnd(), entry).ok).toBe(true);
    const r = appendEntry("# header\nbug_credits: []\n", entry);
    expect(r.ok && r.value.text).toBe(`# header\nbug_credits:\n${renderEntry(entry)}`);
  });

  it("refuses files it cannot append to safely", () => {
    expect(appendEntry("other: 1\n", entry).ok).toBe(false);
    expect(appendEntry("bug_credits:\nother: 1\n", entry).ok).toBe(false);
    expect(appendEntry("bug_credits: [ {issue: 1} ]\n", entry).ok).toBe(false);
    expect(appendEntry("bug_credits: : :\n", entry).ok).toBe(false);
  });
});

const ROSTER: GovernanceRoster = {
  maintainers: [{ id: 6456095, login: "Rob1Ham", since: "2026-12-10", reason: "owner", granted_by: "owner" }],
  badges: [], exceptions: [], conflicts: [],
} as unknown as GovernanceRoster;

function fakeRuntime(issueJson: unknown, file = HEADER) {
  const out: string[] = [];
  const err: string[] = [];
  const writes: { path: string; text: string }[] = [];
  const ghCalls: string[] = [];
  const rt: Interface = {
    ghApi: async (path) => {
      ghCalls.push(path);
      return JSON.stringify(issueJson);
    },
    readText: () => file,
    writeText: (path, text) => { writes.push({ path, text }); },
    loadRoster: () => ROSTER,
    stdout: (t) => { out.push(t); },
    stderr: (t) => { err.push(t); },
  };
  return { rt, out, err, writes, ghCalls };
}

const ISSUE_JSON = { number: 42, body: `**Reported by:** x\n\n${MARKER}`, user: { login: "shrincs-review-bot[bot]", type: "Bot" } };
const ARGV = ["--issue", "42", "--severity", "medium", "--granted-by", "Rob1Ham", "--reason", "Fixed the gate", "--pr", "50", "--file", "/x/bug-credits.yaml"];

describe("grant (Effect shell)", () => {
  // The live Clock reads Date.now(); pin it so granted_at (always today, UTC) is deterministic.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T23:30:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("dates the entry with today's UTC date from Clock and refuses to append before the last entry", async () => {
    const f = fakeRuntime(ISSUE_JSON);
    expect(await main(ARGV, f.rt)).toBe(0);
    expect(f.out.join("")).toContain("    granted_at: \"2026-12-15\"\n");

    const later = fakeRuntime(ISSUE_JSON, HEADER.replace("granted_at: \"2026-12-14\"", "granted_at: \"2026-12-16\""));
    expect(await main(ARGV, later.rt)).toBe(1);
    expect(later.err.join("")).toContain("bug-credit.order");
    expect(later.writes).toHaveLength(0);
  });

  it("reads the issue with a read-only gh call and appends the validated entry", async () => {
    const f = fakeRuntime(ISSUE_JSON);
    const code = await main(ARGV, f.rt);
    expect(f.err.join("")).not.toContain("would not validate");
    expect(code).toBe(0);
    expect(f.ghCalls).toEqual(["repos/shrincsnet/shrincs.review/issues/42"]);
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]!.path).toBe("/x/bug-credits.yaml");
    expect(f.writes[0]!.text.startsWith(HEADER)).toBe(true);
    expect(f.out.join("")).toContain("    reporter: 261454507\n");
  });

  it("prints but does not write with --dry-run", async () => {
    const f = fakeRuntime(ISSUE_JSON);
    expect(await main([...ARGV, "--dry-run"], f.rt)).toBe(0);
    expect(f.writes).toHaveLength(0);
    expect(f.out.join("")).toBe(renderEntry({ issue: 42, reporter: 261454507, login: "TrueNorthMedia", kind: "bug", severity: "medium", pr: 50, reason: "Fixed the gate", granted_by: "Rob1Ham", granted_at: "2026-12-15" }));
  });

  it("records a security credit without calling gh", async () => {
    const f = fakeRuntime(ISSUE_JSON);
    const code = await main(["--advisory", "GHSA-2c3f-gh4j-mpqr", "--reporter", "7", "--login", "alice", "--kind", "security", "--severity", "critical", "--granted-by", "Rob1Ham", "--reason", "Auth bypass", "--file", "/x/f.yaml"], f.rt);
    expect(f.err.join("")).not.toContain("would not validate");
    expect(code).toBe(0);
    expect(f.ghCalls).toEqual([]);
    expect(f.writes[0]!.text).toContain("    advisory: GHSA-2c3f-gh4j-mpqr\n");
  });

  it("exits 2 on bad usage and 1 on refusal, without writing", async () => {
    const usage = fakeRuntime(ISSUE_JSON);
    expect(await main(["--issue", "42", "--severity", "major", "--granted-by", "Rob1Ham", "--reason", "r"], usage.rt)).toBe(2);
    expect(usage.ghCalls).toEqual([]);

    const noMarker = fakeRuntime({ ...ISSUE_JSON, body: "plain" });
    expect(await main(ARGV, noMarker.rt)).toBe(1);
    expect(noMarker.err.join("")).toContain("no shrincs-report: v1 marker");

    const dup = fakeRuntime(ISSUE_JSON, HEADER.replace("issue: 24522", "issue: 42"));
    expect(await main(ARGV, dup.rt)).toBe(1);
    expect(dup.err.join("")).toContain("bug-credit.duplicate");

    const notMaintainer = fakeRuntime(ISSUE_JSON);
    expect(await main(ARGV.map((a) => (a === "Rob1Ham" ? "mallory" : a)), notMaintainer.rt)).toBe(1);
    expect(notMaintainer.err.join("")).toContain("bug-credit.maintainer");

    for (const f of [usage, noMarker, dup, notMaintainer]) expect(f.writes).toHaveLength(0);
  });

  it("reports a gh failure as a refusal", async () => {
    const f = fakeRuntime(ISSUE_JSON);
    const rt: Interface = { ...f.rt, ghApi: async () => { throw new Error("gh api repos/x failed: HTTP 404"); } };
    expect(await main(ARGV, rt)).toBe(1);
    expect(f.err.join("")).toContain("HTTP 404");
  });
});
