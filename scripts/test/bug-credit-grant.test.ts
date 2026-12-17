import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { main, type Interface } from "../bug-credit/grant.ts";
import { REPORTER_APP_LOGIN, appendEntry, buildEntry, issueViewFromJson, parseArgs, parseReportMarker, renderEntry, type GrantArgs, type GrantEntry, type IssueView } from "../bug-credit/parse.ts";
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

  it("parses --from-issue-author as an opt-in flag for issue grants", () => {
    const r = parseArgs(["--issue", "42", "--from-issue-author", "--dry-run", ...base]);
    expect(r).toEqual({ ok: true, value: { issue: 42, fromIssueAuthor: true, dryRun: true, severity: "medium", grantedBy: "Rob1Ham", reason: "Fixed the gate" } });
  });

  it("allows --login to override the derived login with --from-issue-author and no --reporter", () => {
    const r = parseArgs(["--issue", "42", "--from-issue-author", "--login", "alice", ...base]);
    expect(r).toEqual({
      ok: true,
      value: { issue: 42, fromIssueAuthor: true, login: "alice", dryRun: false, severity: "medium", grantedBy: "Rob1Ham", reason: "Fixed the gate" },
    });
    // Without the opt-in flag a lone --login still has no source for the numeric reporter ID.
    const bad = parseArgs(["--issue", "42", "--login", "alice", ...base]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("--login needs --reporter");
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
    [["--issue", "1", "--from-issue-author", "--from-issue-author", ...base], "given twice"],
    [["--advisory", "GHSA-2c3f-gh4j-mpqr", "--reporter", "1", "--login", "a", "--from-issue-author", ...base], "only for issue credits"],
  ])("refuses %j", (argv, message) => {
    const r = parseArgs(argv);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(message);
  });
});

describe("issueViewFromJson", () => {
  it("captures user.id and user.type along with the login of a manual issue author", () => {
    const r = issueViewFromJson({ number: 7, body: "typed marker", user: { id: 987654, login: "alice", type: "User" }, labels: [] });
    expect(r).toEqual({ ok: true, value: { number: 7, body: "typed marker", authorId: 987654, authorLogin: "alice", authorType: "User", isPullRequest: false } });
  });

  it("captures a bot author and omits an invalid or missing id", () => {
    const bot = issueViewFromJson({ number: 8, body: MARKER, user: { id: 41898282, login: REPORTER_APP_LOGIN, type: "Bot" }, pull_request: { url: "x" } });
    expect(bot.ok && bot.value).toMatchObject({ authorId: 41898282, authorLogin: REPORTER_APP_LOGIN, authorType: "Bot", isPullRequest: true });
    for (const id of [0, -1, 1.5, "123", null]) {
      const r = issueViewFromJson({ number: 9, body: null, user: { id, login: "alice", type: "User" } });
      expect(r.ok && r.value.authorId).toBeUndefined();
      expect(r.ok && r.value.authorLogin).toBe("alice");
    }
  });

  it("rejects values that are not an issue object with a number", () => {
    expect(issueViewFromJson(null).ok).toBe(false);
    expect(issueViewFromJson({ body: "x" }).ok).toBe(false);
  });
});

const issueArgs = (extra: Partial<GrantArgs> = {}): GrantArgs => ({ issue: 42, severity: "low", reason: "Fixed", grantedBy: "Rob1Ham", dryRun: false, ...extra });
const botIssue = (body: string | null, extra: Partial<IssueView> = {}): IssueView => ({ number: 42, body, authorLogin: REPORTER_APP_LOGIN, isPullRequest: false, ...extra });
const userIssue = (body: string | null = "opened by hand", extra: Partial<IssueView> = {}): IssueView => ({
  number: 42, body, authorId: 987654, authorLogin: "alice", authorType: "User", isPullRequest: false, ...extra,
});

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

  it("--from-issue-author takes reporter ID and login from a GitHub User issue author", () => {
    const r = buildEntry(issueArgs({ fromIssueAuthor: true }), userIssue(), "2026-12-15");
    expect(r.ok && [r.value.reporter, r.value.login, r.value.kind]).toEqual([987654, "alice", "bug"]);
    const feature = buildEntry(issueArgs({ fromIssueAuthor: true, kind: "feature" }), userIssue(), "2026-12-15");
    expect(feature.ok && feature.value.kind).toBe("feature");
  });

  it("ignores a spoofed marker in a manual issue even with --from-issue-author", () => {
    // The marker claims another reporter and kind=feature; the GitHub author is the only trusted source.
    const spoofed = `**Reported by:** bob\n${MARKER}`;
    const r = buildEntry(issueArgs({ fromIssueAuthor: true }), userIssue(spoofed), "2026-12-15");
    expect(r.ok && [r.value.reporter, r.value.login, r.value.kind]).toEqual([987654, "alice", "bug"]);
    // Without the opt-in flag the spoofed marker is still refused.
    const noFlag = buildEntry(issueArgs(), userIssue(spoofed), "2026-12-15");
    expect(noFlag.ok).toBe(false);
    if (!noFlag.ok) expect(noFlag.error).toContain("not filed through the API");
  });

  it("--from-issue-author refuses non-User authors, the reporter App and missing author fields", () => {
    for (const issue of [
      userIssue("x", { authorType: "Bot" }),
      userIssue("x", { authorType: undefined }),
      userIssue("x", { authorLogin: REPORTER_APP_LOGIN, authorType: "User" }),
      botIssue(MARKER),
      userIssue("x", { authorId: undefined }),
      userIssue("x", { authorId: 0 }),
      userIssue("x", { authorLogin: undefined }),
      userIssue("x", { authorLogin: "-not-a-login-" }),
    ]) {
      const r = buildEntry(issueArgs({ fromIssueAuthor: true }), issue, "2026-12-15");
      expect(r.ok).toBe(false);
    }
    const missing = buildEntry(issueArgs({ fromIssueAuthor: true }), userIssue("x", { authorId: undefined }), "2026-12-15");
    expect(!missing.ok && missing.error).toContain("author ID");
    const nonUser = buildEntry(issueArgs({ fromIssueAuthor: true }), userIssue("x", { authorType: "Bot" }), "2026-12-15");
    expect(!nonUser.ok && nonUser.error).toContain("GitHub user account");
  });

  it("--from-issue-author accepts matching explicit overrides and refuses contradictory ones", () => {
    const ok = buildEntry(issueArgs({ fromIssueAuthor: true, reporter: 987654, login: "ALICE" }), userIssue(), "2026-12-15");
    expect(ok.ok && [ok.value.reporter, ok.value.login]).toEqual([987654, "ALICE"]);
    const loginOnly = buildEntry(issueArgs({ fromIssueAuthor: true, login: "ALICE" }), userIssue(), "2026-12-15");
    expect(loginOnly.ok && [loginOnly.value.reporter, loginOnly.value.login]).toEqual([987654, "ALICE"]);
    const wrongId = buildEntry(issueArgs({ fromIssueAuthor: true, reporter: 1 }), userIssue(), "2026-12-15");
    expect(!wrongId.ok && wrongId.error).toContain("contradicts the issue author");
    const wrongLogin = buildEntry(issueArgs({ fromIssueAuthor: true, login: "bob", reporter: 987654 }), userIssue(), "2026-12-15");
    expect(!wrongLogin.ok && wrongLogin.error).toContain("contradicts the issue author");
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

  it("records a manual issue's reporter with --from-issue-author from user.id and user.login", async () => {
    const manualJson = {
      number: 42,
      body: `typed text\n<!-- shrincs-report: v1 report=BUG-Spoof reporter_id=1 login=mallory kind=feature -->`,
      user: { id: 987654, login: "alice", type: "User" },
    };
    const f = fakeRuntime(manualJson);
    expect(await main([...ARGV, "--from-issue-author"], f.rt)).toBe(0);
    expect(f.err.join("")).not.toContain("would not validate");
    expect(f.writes).toHaveLength(1);
    expect(f.out.join("")).toContain("    reporter: 987654\n    login: alice\n    kind: bug\n");

    const noFlag = fakeRuntime(manualJson);
    expect(await main(ARGV, noFlag.rt)).toBe(1);
    expect(noFlag.writes).toHaveLength(0);

    const bot = fakeRuntime({ ...manualJson, user: { id: 5, login: "some-bot", type: "Bot" } });
    expect(await main([...ARGV, "--from-issue-author"], bot.rt)).toBe(1);
    expect(bot.writes).toHaveLength(0);
  });
});
