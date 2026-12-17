import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPORTER_APP_LOGIN } from "../bug-credit/parse.ts";
import {
  buildPendingItem, buildPendingQueue, closingPrFromTimeline, formatPendingJson, formatPendingQueue, grantCommandTemplate,
  hasClosingReference, isPlatformIssue, main, normalizeIssue, parseCreditedIssues, parsePendingArgs, selectPendingIssues,
  type Interface, type RepoIssue,
} from "../bug-credit/pending.ts";

const MARKER = "<!-- shrincs-report: v1 report=BUG-AbC_12-x reporter_id=261454507 login=TrueNorthMedia kind=feature -->";

const CREDITS = `# header
bug_credits:
  - issue: 24522
    reporter: 261454507
    login: TrueNorthMedia
    kind: feature
    severity: feature
    reason: "Existing grant"
    granted_by: Rob1Ham
    granted_at: "2026-12-14"
`;

const rawIssue = (number: number, overrides: Record<string, unknown> = {}) => ({
  number,
  title: `bug: api: issue ${number}`,
  body: "body text",
  state: "closed",
  state_reason: "completed",
  labels: [{ name: "kind:platform" }],
  user: { id: 1000 + number, login: `user${number}`, type: "User" },
  created_at: "2026-12-15T10:00:00Z",
  closed_at: `2026-12-${String(10 + (number % 9)).padStart(2, "0")}T12:00:00Z`,
  ...overrides,
});

const issue = (number: number, overrides: Partial<RepoIssue> = {}): RepoIssue => ({
  number,
  title: `bug: api: issue ${number}`,
  body: "body",
  state: "closed",
  stateReason: "completed",
  isPullRequest: false,
  labels: ["kind:platform"],
  authorId: 1000 + number,
  authorLogin: `user${number}`,
  authorType: "User",
  createdAt: "2026-12-15T10:00:00Z",
  closedAt: "2026-12-16T12:00:00Z",
  ...overrides,
});

describe("parsePendingArgs", () => {
  it("defaults to human output and accepts --json, --limit and --file", () => {
    expect(parsePendingArgs([])).toEqual({ ok: true, value: { json: false, limit: 100, help: false } });
    expect(parsePendingArgs(["--json", "--limit", "25", "--file", "/x/bug-credits.yaml"])).toEqual({
      ok: true, value: { json: true, limit: 25, file: "/x/bug-credits.yaml", help: false },
    });
    expect(parsePendingArgs(["--help"]).ok && parsePendingArgs(["--help"])).toMatchObject({ value: { help: true } });
  });

  it.each([
    [["--limit", "0"], "positive integer"],
    [["--limit", "-1"], "positive integer"],
    [["--limit", "abc"], "positive integer"],
    [["--file"], "needs a value"],
    [["--file", "--json"], "needs a value"],
    [["--file", "a", "--file", "b"], "given twice"],
    [["--json", "--unknown", "x"], "unknown option"],
    [["stray"], "unexpected argument"],
  ])("refuses %j", (argv, message) => {
    const r = parsePendingArgs(argv);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(message);
  });
});

describe("normalizeIssue", () => {
  it("reads REST issue JSON with labels, user and dates", () => {
    expect(normalizeIssue(rawIssue(42))).toEqual({
      number: 42, title: "bug: api: issue 42", body: "body text", state: "closed", stateReason: "completed",
      isPullRequest: false, labels: ["kind:platform"], authorId: 1042, authorLogin: "user42", authorType: "User",
      createdAt: "2026-12-15T10:00:00Z", closedAt: "2026-12-16T12:00:00Z",
    });
  });

  it("reads GraphQL-ish camelCase, string labels and PR markers", () => {
    const got = normalizeIssue({
      number: 5, title: "bug: x", state: "CLOSED", stateReason: "COMPLETED", labels: ["kind:platform", { name: "bug" }, 7],
      user: { id: 0, login: "x", type: "Bot" }, pull_request: {}, createdAt: "c", closedAt: "d",
    });
    expect(got).toMatchObject({ state: "closed", stateReason: "completed", labels: ["kind:platform", "bug"], isPullRequest: true });
    expect(got?.authorId).toBeUndefined();
  });

  it("rejects values without a positive issue number", () => {
    for (const v of [null, undefined, "x", [], {}, { number: 0 }, { number: -1 }, { number: 1.2 }, { number: "5" }]) {
      expect(normalizeIssue(v)).toBeUndefined();
    }
  });
});

describe("parseCreditedIssues", () => {
  it("collects the credited issue numbers and treats empty lists as none", () => {
    const r = parseCreditedIssues(CREDITS);
    expect(r.ok && [...r.value]).toEqual([24522]);
    const empty = parseCreditedIssues("# header\nbug_credits: []\n");
    expect(empty.ok && empty.value.size).toBe(0);
    const absent = parseCreditedIssues("# header\n");
    expect(absent.ok && absent.value.size).toBe(0);
  });

  it("refuses unparseable YAML or a non-list bug_credits", () => {
    expect(parseCreditedIssues("bug_credits: : :").ok).toBe(false);
    expect(parseCreditedIssues("bug_credits: not-a-list").ok).toBe(false);
  });
});

describe("selectPendingIssues", () => {
  it("selects completed platform-labelled and unlabeled bug:/feature: issues, excluding everything ineligible", () => {
    const issues: RepoIssue[] = [
      issue(1), // platform label, completed, uncredited: keep
      issue(2, { labels: [], title: "bug: api: manual" }), // unlabeled manual: keep
      issue(3, { labels: [], title: "feature: site: manual" }), // unlabeled manual feature: keep
      issue(4, { labels: [], title: "question: not a platform report" }), // unlabeled non-matching title
      issue(5, { labels: ["bug"], title: "bug: api: already labeled but not platform" }),
      issue(6, { state: "open" }),
      issue(7, { stateReason: "not_planned" }),
      issue(8, { stateReason: undefined }),
      issue(9, { isPullRequest: true }),
      issue(10, { labels: ["kind:platform", "no-credit"] }),
      issue(11, { labels: ["kind:platform", "Duplicate"] }),
      issue(12, { labels: ["kind:platform", "wontfix"] }),
      issue(13, { labels: ["kind:platform", "needs-triage"] }), // other labels are fine
    ];
    const got = selectPendingIssues(issues, new Set([13])).map((i) => i.number).sort((a, b) => a - b);
    expect(got).toEqual([1, 2, 3]);
    // Repeated selection is idempotent and does not consume or mutate the input.
    expect(selectPendingIssues(issues, new Set([13])).map((i) => i.number).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("deduplicates an issue repeated across pages and orders newest closed first", () => {
    const dup = issue(20, { closedAt: "2026-12-16T12:00:00Z" });
    const older = issue(30, { closedAt: "2026-12-15T12:00:00Z" });
    const newer = issue(29, { closedAt: "2026-12-16T12:00:00Z" });
    const got = selectPendingIssues([older, dup, newer, dup], new Set()).map((i) => i.number);
    expect(got).toEqual([29, 20, 30]);
  });

  it("isPlatformIssue matches kind:platform or unlabeled bug:/feature: titles only", () => {
    expect(isPlatformIssue(issue(1))).toBe(true);
    expect(isPlatformIssue(issue(2, { labels: [], title: "bug: x" }))).toBe(true);
    expect(isPlatformIssue(issue(3, { labels: [], title: "feature: x" }))).toBe(true);
    expect(isPlatformIssue(issue(4, { labels: [], title: "Bug: x" }))).toBe(false);
    expect(isPlatformIssue(issue(5, { labels: ["kind:platform"] }))).toBe(true);
    expect(isPlatformIssue(issue(6, { labels: ["enhancement"], title: "feature: x" }))).toBe(false);
  });
});

describe("closing references and timelines", () => {
  it("recognises closing keywords with #N, owner/repo#N and full URLs, but not other numbers", () => {
    for (const body of [
      "Fixes #42", "fixes: #42", "This closes #42.", "resolved #42", "Closes https://github.com/shrincsnet/shrincs.review/issues/42",
      "fixes shrincsnet/shrincs.review#42", "FIXED:\n#42",
    ]) {
      expect(hasClosingReference(body, 42), body).toBe(true);
    }
    for (const body of ["see #42", "Fixes #142", "Fixes #420", "Fixes #4", "Fixes #4 and #42", null, ""]) {
      expect(hasClosingReference(body, 42), String(body)).toBe(false);
    }
  });

  it("finds the closing PR from timeline cross-references, preferring merged PRs", () => {
    const timeline = [
      { event: "labeled" },
      { event: "cross-referenced", source: { issue: { number: 50, body: "Fixes #42", pull_request: { merged_at: null } } } },
      { event: "cross-referenced", source: { issue: { number: 51, body: "Closes #42", pull_request: { merged_at: "2026-12-16T00:00:00Z" } } } },
      { event: "cross-referenced", source: { issue: { number: 52, body: "related to #42", pull_request: { merged_at: "2026-12-16T00:00:00Z" } } } },
      { event: "cross-referenced", source: { issue: { number: 53, body: "Fixes #42" } } }, // a plain issue, not a PR
    ];
    expect(closingPrFromTimeline(42, timeline)).toBe(51);
    expect(closingPrFromTimeline(42, [])).toBeUndefined();
    expect(closingPrFromTimeline(42, null)).toBeUndefined();
  });
});

describe("pending items and formatting", () => {
  it("uses the trusted API marker on an app-filed issue", () => {
    const issue = { ...rawIssue(42, { body: `reported text\n${MARKER}`, user: { id: 999, login: REPORTER_APP_LOGIN, type: "Bot" } }), isPullRequest: false };
    const item = buildPendingItem({
      number: 42, title: "feature: api: thing", body: issue.body, state: "closed", stateReason: "completed",
      isPullRequest: false, labels: ["kind:platform"], authorId: 999, authorLogin: REPORTER_APP_LOGIN, authorType: "Bot",
      createdAt: "2026-12-15T10:00:00Z", closedAt: "2026-12-16T12:00:00Z",
    }, 77);
    expect(item).toMatchObject({
      issue: 42, kind: "feature", reporterId: 261454507, reporterLogin: "TrueNorthMedia", reporterSource: "marker",
      report: "BUG-AbC_12-x", closingPr: 77,
    });
    expect(item.grantCommand).toBe('bun scripts/bug-credit/grant.ts --issue 42 --kind feature --pr 77 --severity <grade> --granted-by <maintainer> --reason "..." --dry-run');
  });

  it("takes a hand-filed issue's reporter from its GitHub User author and uses --from-issue-author", () => {
    const item = buildPendingItem(
      issue(42, { labels: [], title: "feature: site: thing", body: `**Reported by:** bob\n${MARKER}` }),
    );
    expect(item).toMatchObject({
      issue: 42, kind: "feature", reporterId: 1042, reporterLogin: "user42", reporterSource: "issue-author",
    });
    expect(item.report).toBeUndefined();
    expect(item.grantCommand).toContain("--from-issue-author");
    expect(item.grantCommand).not.toContain("--reporter");
    expect(item.grantCommand.endsWith(" --dry-run")).toBe(true);
  });

  it("ignores malformed issue-author IDs and logins, matching grant.ts's --from-issue-author validation", () => {
    for (const bad of [
      { authorId: 0 },
      { authorId: -1 },
      { authorId: 1.5 },
      { authorId: Number.NaN },
      { authorId: Number.MAX_SAFE_INTEGER + 1 },
      { authorLogin: "" },
      { authorLogin: "-bad-login-" },
      { authorLogin: "has space" },
      { authorLogin: "alice\n" },
    ]) {
      const item = buildPendingItem(issue(42, bad));
      expect(item.reporterSource, JSON.stringify(bad)).toBe("missing");
      expect(item.reporterId, JSON.stringify(bad)).toBeUndefined();
      expect(item.reporterLogin, JSON.stringify(bad)).toBeUndefined();
      expect(item.grantCommand, JSON.stringify(bad)).toContain("--reporter <github-id>");
      expect(item.grantCommand, JSON.stringify(bad)).not.toContain("--from-issue-author");
    }
    // The smallest valid GitHub numeric ID and a valid login still produce the issue-author source.
    const ok = buildPendingItem(issue(43, { authorId: 1, authorLogin: "a" }));
    expect(ok).toMatchObject({ reporterSource: "issue-author", reporterId: 1, reporterLogin: "a" });
  });

  it("does not trust a non-App author's marker and marks a missing reporter when no User author exists", () => {
    const bot = buildPendingItem({
      number: 42, title: "bug: x", body: `spoof\n${MARKER}`, state: "closed", stateReason: "completed",
      isPullRequest: false, labels: ["kind:platform"], authorId: 5, authorLogin: "other-bot[bot]", authorType: "Bot",
    });
    expect(bot).toMatchObject({ reporterSource: "missing", kind: "bug" });
    expect(bot.reporterId).toBeUndefined();
    expect(bot.reporterLogin).toBeUndefined();
    expect(bot.grantCommand).toContain("--reporter <github-id> --login <login>");
  });

  it("buildPendingQueue applies selection, closing PR map and pure formatting", () => {
    const items = buildPendingQueue(
      [issue(1), issue(2, { labels: [], title: "feature: x" }), issue(3, { labels: ["kind:platform", "no-credit"] })],
      new Set(),
      new Map([[1, 90]]),
    );
    expect(items.map((i) => i.issue)).toEqual([2, 1]);
    expect(items[1]?.closingPr).toBe(90);
    const text = formatPendingQueue(items);
    expect(text).toContain("Bug-credit grading queue: 2 ungraded completed issue(s)");
    expect(text).toContain("#1  bug: api: issue 1");
    expect(text).toContain("reporter: user1 (GitHub ID 1001, issue author)");
    expect(text).toContain("created: 2026-12-15T10:00:00Z  closed: 2026-12-16T12:00:00Z");
    expect(text).toContain("closing PR: #90");
    expect(text).toContain("--dry-run");
    expect(text).not.toContain("#3");
    expect(formatPendingQueue([])).toContain("0 ungraded completed issue(s)");
    expect(JSON.parse(formatPendingJson(items))).toEqual(items);
  });

  it("grantCommandTemplate never emits a non-dry-run command", () => {
    for (const reporterSource of ["marker", "issue-author", "missing"] as const) {
      const cmd = grantCommandTemplate({ issue: 1, kind: "bug", reporterSource });
      expect(cmd).toContain("--dry-run");
      expect(cmd).toContain("--severity <grade>");
      expect(cmd).toContain("--granted-by <maintainer>");
    }
  });
});

function fakeRuntime(routes: Record<string, unknown>, file = CREDITS) {
  const out: string[] = [];
  const err: string[] = [];
  const ghCalls: string[] = [];
  const rt: Interface = {
    ghApi: async (path) => {
      ghCalls.push(path);
      if (routes[path] instanceof Error) throw routes[path];
      if (!(path in routes)) throw new Error(`unexpected gh path ${path}`);
      return JSON.stringify(routes[path]);
    },
    readText: () => file,
    stdout: (t) => { out.push(t); },
    stderr: (t) => { err.push(t); },
  };
  return { rt, out, err, ghCalls };
}

const ISSUES_PATH = "repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=1";

describe("pending (Effect shell, read-only)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prints the ungraded queue with closing PRs from read-only GET calls", async () => {
    const f = fakeRuntime({
      [ISSUES_PATH]: [
        rawIssue(24522), // already credited
        rawIssue(42, { title: "bug: api: broken gate" }),
        { ...rawIssue(43, { title: "feature: site: new view", labels: [] }), user: { id: 777, login: "alice", type: "User" } },
        rawIssue(44, { labels: ["kind:platform", "wontfix"] }),
      ],
      "repos/shrincsnet/shrincs.review/issues/42/timeline?per_page=100": [
        { event: "cross-referenced", source: { issue: { number: 50, body: "Fixes #42", pull_request: { merged_at: "2026-12-16T00:00:00Z" } } } },
      ],
      "repos/shrincsnet/shrincs.review/issues/43/timeline?per_page=100": [],
    });
    expect(await main(["--file", "/x/bug-credits.yaml"], f.rt)).toBe(0);
    expect(f.ghCalls[0]).toBe(ISSUES_PATH);
    expect(f.ghCalls.every((p) => p.startsWith("repos/shrincsnet/shrincs.review/"))).toBe(true);
    const text = f.out.join("");
    expect(text).toContain("#42  bug: api: broken gate");
    expect(text).toContain("#43  feature: site: new view");
    expect(text).not.toContain("#24522");
    expect(text).not.toContain("#44");
    expect(text).toContain("closing PR: #50");
    expect(text).toContain("--pr 50");
    expect(text).toContain("reporter: alice (GitHub ID 777, issue author)");
    expect(text).toContain("--from-issue-author");
    expect(text).not.toContain("reporter: 261454507");
  });

  it("emits a JSON queue with --json", async () => {
    const f = fakeRuntime({ [ISSUES_PATH]: [rawIssue(42)] });
    expect(await main(["--json", "--file", "/x/bug-credits.yaml"], f.rt)).toBe(0);
    const parsed = JSON.parse(f.out.join("")) as { issue: number; grantCommand: string }[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.issue).toBe(42);
    expect(parsed[0]!.grantCommand).toContain("--dry-run");
  });

  it("pages through closed issues for --limit above 100 and stops once the limit is filled", async () => {
    const makePage = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => rawIssue(from + i));
    const routes: Record<string, unknown> = {
      "repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=1": makePage(1, 100),
      "repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=2": makePage(101, 200),
      "repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=3": makePage(201, 250),
    };
    for (let n = 1; n <= 230; n++) routes[`repos/shrincsnet/shrincs.review/issues/${n}/timeline?per_page=100`] = [];
    const f = fakeRuntime(routes);
    expect(await main(["--json", "--limit", "230", "--file", "/x/bug-credits.yaml"], f.rt)).toBe(0);
    const parsed = JSON.parse(f.out.join("")) as { issue: number }[];
    expect(parsed).toHaveLength(230);
    expect(parsed.map((p) => p.issue).sort((a, b) => a - b)).toEqual(Array.from({ length: 230 }, (_, i) => i + 1));
    expect(f.ghCalls).toContain("repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=3");
    expect(f.ghCalls).not.toContain("repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=4");
  });

  it("does not request a second page when --limit is at most one page of results", async () => {
    const routes: Record<string, unknown> = {
      [ISSUES_PATH]: Array.from({ length: 100 }, (_, i) => rawIssue(i + 1)),
      ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`repos/shrincsnet/shrincs.review/issues/${i + 1}/timeline?per_page=100`, []])),
    };
    const f = fakeRuntime(routes);
    expect(await main(["--limit", "5", "--file", "/x/bug-credits.yaml"], f.rt)).toBe(0);
    // Only the 5 selected issues need a timeline read; one page fetch total.
    expect(f.ghCalls.filter((p) => p.includes("?state=closed&")).length).toBe(1);
    expect(f.ghCalls).not.toContain("repos/shrincsnet/shrincs.review/issues?state=closed&sort=updated&direction=desc&per_page=100&page=2");
  });

  it("warns on a timeline failure but still lists the issue", async () => {
    const f = fakeRuntime({
      [ISSUES_PATH]: [rawIssue(42)],
      "repos/shrincsnet/shrincs.review/issues/42/timeline?per_page=100": new Error("gh api timeline failed: HTTP 500"),
    });
    expect(await main(["--file", "/x/bug-credits.yaml"], f.rt)).toBe(0);
    expect(f.out.join("")).toContain("#42");
    expect(f.err.join("")).toContain("could not read closing PR for #42");
  });

  it("exits 2 on bad usage, 0 on --help, and 1 on read/gh failures", async () => {
    const usage = fakeRuntime({});
    expect(await main(["--limit", "0"], usage.rt)).toBe(2);
    expect(usage.ghCalls).toEqual([]);

    const help = fakeRuntime({});
    expect(await main(["--help"], help.rt)).toBe(0);
    expect(help.out.join("")).toContain("read-only");

    const badFile = fakeRuntime({}, "bug_credits: : :");
    expect(await main([], badFile.rt)).toBe(1);
    expect(badFile.err.join("")).toContain("does not parse");
    expect(badFile.ghCalls).toEqual([]);

    const ghFail = fakeRuntime({ [ISSUES_PATH]: new Error("gh api issues failed: HTTP 403") });
    expect(await main([], ghFail.rt)).toBe(1);
    expect(ghFail.err.join("")).toContain("HTTP 403");
  });
});
