// Pure core of the bug-credit grant helper (scripts/bug-credit/grant.ts): argument parsing, the `shrincs-report: v1`
// issue-body marker parser, entry construction and the text-level append to governance/bug-credits.yaml.
// No I/O here; the Effect shell in grant.ts reads the issue (gh, read-only) and the file, and writes the result.
import { parse as parseYaml } from "yaml";
import {
  BUG_CREDIT_GRADES, BUG_CREDIT_KINDS, GHSA_ID_RE, GITHUB_LOGIN_RE, type BugCreditGrade, type BugCreditKind,
} from "../../checker/src/model.ts";

export const REPO = "shrincsnet/shrincs.review";

/** GitHub login of the App the API files issues with (`broker-reporter` uses the `shrincs-review-bot` App). */
export const REPORTER_APP_LOGIN = "shrincs-review-bot[bot]";

const MARKER_LINE_RE =
  /^<!-- shrincs-report: v1 report=(BUG-[A-Za-z0-9_-]+) reporter_id=([1-9][0-9]{0,15}) login=(\S+) kind=(bug|feature) -->$/;

export interface ReportMarker {
  report: string;
  reporter: number;
  /** Absent when the API fell back to `u<id>` or the token is not a valid GitHub login. */
  login?: string;
  kind: "bug" | "feature";
}

/**
 * Parse the `shrincs-report: v1` marker. The API writes it as the last line of the issue body, after all reporter
 * text, so only the last non-empty line is trusted: a marker the reporter typed into a field above it is ignored.
 */
export function parseReportMarker(body: string | null | undefined): ReportMarker | undefined {
  if (!body) return undefined;
  const lines = body.split(/\r?\n/);
  let last: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line !== "") {
      last = line;
      break;
    }
  }
  const m = last === undefined ? null : MARKER_LINE_RE.exec(last);
  if (!m) return undefined;
  const reporter = Number(m[2]);
  if (!Number.isSafeInteger(reporter)) return undefined;
  const rawLogin = m[3]!;
  const login = GITHUB_LOGIN_RE.test(rawLogin) && rawLogin !== `u${reporter}` ? rawLogin : undefined;
  return { report: m[1]!, reporter, ...(login ? { login } : {}), kind: m[4] as "bug" | "feature" };
}

export interface GrantArgs {
  issue?: number;
  advisory?: string;
  reporter?: number;
  login?: string;
  fromIssueAuthor?: boolean;
  kind?: BugCreditKind;
  severity: BugCreditGrade;
  pr?: number;
  reason: string;
  grantedBy: string;
  dryRun: boolean;
  file?: string;
}

export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };
const fail = <T>(error: string): ParseResult<T> => ({ ok: false, error });

export const USAGE = [
  "usage: bun scripts/bug-credit/grant.ts --issue N --severity S --granted-by LOGIN --reason \"...\"",
  "         [--pr N] [--kind bug|feature] [--from-issue-author] [--reporter ID] [--login L] [--dry-run] [--file PATH]",
  "       bun scripts/bug-credit/grant.ts --advisory GHSA-xxxx-xxxx-xxxx --reporter ID --login L --kind security",
  "         --severity S --granted-by LOGIN --reason \"...\" [--issue N] [--pr N] [--dry-run]",
  `severity: ${BUG_CREDIT_GRADES.join(" | ")} (the maintainer's grade, docs rubric)`,
  "granted_at is always today's UTC date: no backdating. Grant only after the fixing PR is merged (security: after the advisory is published).",
].join("\n");

function positiveInt(flag: string, v: string): ParseResult<number> {
  if (!/^[1-9][0-9]{0,15}$/.test(v) || !Number.isSafeInteger(Number(v))) return fail(`${flag} must be a positive integer`);
  return { ok: true, value: Number(v) };
}

function hasControlChars(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

export function parseArgs(argv: readonly string[]): ParseResult<GrantArgs> {
  const args = argv.filter((a) => a !== "--");
  const o: Partial<GrantArgs> & { dryRun: boolean } = { dryRun: false };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const k = args[i]!;
    if (k === "--dry-run") {
      o.dryRun = true;
      continue;
    }
    if (k === "--from-issue-author") {
      if (o.fromIssueAuthor) return fail(`${k} given twice`);
      o.fromIssueAuthor = true;
      continue;
    }
    if (!k.startsWith("--")) return fail(`unexpected argument ${k}`);
    if (seen.has(k)) return fail(`${k} given twice`);
    seen.add(k);
    const v = args[++i];
    if (v === undefined || v.startsWith("--")) return fail(`${k} needs a value`);
    switch (k) {
      case "--issue":
      case "--pr":
      case "--reporter": {
        const n = positiveInt(k, v);
        if (!n.ok) return n;
        if (k === "--issue") o.issue = n.value;
        else if (k === "--pr") o.pr = n.value;
        else o.reporter = n.value;
        break;
      }
      case "--advisory":
        if (!GHSA_ID_RE.test(v)) return fail("--advisory must be a GitHub advisory ID like GHSA-xxxx-xxxx-xxxx");
        o.advisory = v;
        break;
      case "--login":
        if (!GITHUB_LOGIN_RE.test(v)) return fail("--login must be a GitHub login");
        o.login = v;
        break;
      case "--granted-by":
        if (!GITHUB_LOGIN_RE.test(v)) return fail("--granted-by must be a GitHub login");
        o.grantedBy = v;
        break;
      case "--kind":
        if (!(BUG_CREDIT_KINDS as readonly string[]).includes(v)) return fail(`--kind must be one of ${BUG_CREDIT_KINDS.join(", ")}`);
        o.kind = v as BugCreditKind;
        break;
      case "--severity":
        if (!(BUG_CREDIT_GRADES as readonly string[]).includes(v)) {
          return fail(`--severity must be one of ${BUG_CREDIT_GRADES.join(", ")} (got "${v}")`);
        }
        o.severity = v as BugCreditGrade;
        break;
      case "--reason":
        if (v.trim() === "") return fail("--reason must not be empty");
        if (hasControlChars(v)) return fail("--reason must be one line without control characters");
        o.reason = v.trim();
        break;
      case "--file":
        o.file = v;
        break;
      default:
        return fail(`unknown option ${k}`);
    }
  }
  if (!o.severity) return fail("--severity is required");
  if (!o.grantedBy) return fail("--granted-by is required");
  if (!o.reason) return fail("--reason is required");
  if (o.advisory !== undefined || o.kind === "security") {
    if (o.advisory === undefined) return fail("--kind security needs --advisory");
    if (o.kind !== undefined && o.kind !== "security") return fail("--advisory is only for --kind security");
    if (o.fromIssueAuthor) return fail("--from-issue-author is only for issue credits");
    if (o.reporter === undefined || o.login === undefined) return fail("a security credit needs --reporter and --login");
    o.kind = "security";
  } else {
    if (o.issue === undefined) return fail("--issue N is required (or --advisory for a security credit)");
    if (o.login !== undefined && o.reporter === undefined && !o.fromIssueAuthor) return fail("--login needs --reporter");
  }
  return { ok: true, value: o as GrantArgs };
}

/** One governance/bug-credits.yaml entry as written by this helper, in the file header's field order. */
export interface GrantEntry {
  issue?: number;
  reporter: number;
  login?: string;
  kind: BugCreditKind;
  severity: BugCreditGrade;
  advisory?: string;
  pr?: number;
  reason: string;
  granted_by: string;
  granted_at: string;
}

/** What `gh api repos/<REPO>/issues/N` returned, reduced to the fields the helper needs. */
export interface IssueView {
  number: number;
  body: string | null;
  authorId?: number;
  authorLogin?: string;
  authorType?: string;
  isPullRequest: boolean;
}

export function issueViewFromJson(json: unknown): ParseResult<IssueView> {
  if (!json || typeof json !== "object") return fail("gh returned no issue object");
  const j = json as Record<string, unknown>;
  if (typeof j.number !== "number") return fail("gh returned an issue without a number");
  const user = j.user && typeof j.user === "object" ? (j.user as Record<string, unknown>) : undefined;
  const authorId = typeof user?.id === "number" && Number.isSafeInteger(user.id) && user.id > 0 ? user.id : undefined;
  return {
    ok: true,
    value: {
      number: j.number,
      body: typeof j.body === "string" ? j.body : null,
      ...(authorId !== undefined ? { authorId } : {}),
      ...(typeof user?.login === "string" ? { authorLogin: user.login } : {}),
      ...(typeof user?.type === "string" ? { authorType: user.type } : {}),
      isPullRequest: j.pull_request !== undefined && j.pull_request !== null,
    },
  };
}

/**
 * Build the entry from the arguments and (for issue credits) the fetched issue. Refuses when no reporter can be
 * derived or when explicit --reporter/--login contradict the marker or author. The marker is trusted only on an issue
 * the API's GitHub App (`REPORTER_APP_LOGIN`) opened: anyone can type it into an issue they open by hand.
 * With `--from-issue-author`, a hand-filed issue may take its reporter from GitHub's own `user` object instead, and
 * only when that account is a User (`user.type === "User"`) other than the reporter App. Any marker in a hand-filed
 * issue is still ignored, so a typed marker cannot redirect the credit.
 * `granted_at` is always `today` (the shell's UTC date): there is no backdating.
 */
export function buildEntry(args: GrantArgs, issue: IssueView | undefined, today: string): ParseResult<GrantEntry> {
  const granted_at = today;
  const common = { severity: args.severity, ...(args.pr !== undefined ? { pr: args.pr } : {}), reason: args.reason, granted_by: args.grantedBy, granted_at };
  if (args.kind === "security") {
    return {
      ok: true,
      value: {
        ...(args.issue !== undefined ? { issue: args.issue } : {}),
        advisory: args.advisory!,
        reporter: args.reporter!,
        login: args.login!,
        kind: "security",
        ...common,
      },
    };
  }
  if (!issue) return fail(`issue #${args.issue} was not read`);
  if (issue.number !== args.issue) return fail(`gh returned issue #${issue.number}, expected #${args.issue}`);
  if (issue.isPullRequest) return fail(`#${args.issue} is a pull request, not an issue`);
  const fromApi = issue.authorLogin === REPORTER_APP_LOGIN;
  const marker = fromApi ? parseReportMarker(issue.body) : undefined;
  let author: { reporter: number; login: string } | undefined;
  if (args.fromIssueAuthor) {
    if (issue.authorType !== "User" || fromApi) {
      return fail(
        `--from-issue-author needs an issue opened by a GitHub user account other than ${REPORTER_APP_LOGIN} ` +
          `(author is ${issue.authorLogin ?? "unknown"}${issue.authorType ? `, type ${issue.authorType}` : ""})`,
      );
    }
    if (issue.authorId === undefined || !Number.isSafeInteger(issue.authorId) || issue.authorId < 1) {
      return fail(`issue #${args.issue} has no usable GitHub author ID for --from-issue-author`);
    }
    if (issue.authorLogin === undefined || !GITHUB_LOGIN_RE.test(issue.authorLogin)) {
      return fail(`issue #${args.issue} has no usable GitHub author login for --from-issue-author`);
    }
    author = { reporter: issue.authorId, login: issue.authorLogin };
  }
  if (!marker && !author && args.reporter === undefined) {
    const why = fromApi
      ? "has no shrincs-report: v1 marker"
      : `was not filed through the API (author is not ${REPORTER_APP_LOGIN}), so its marker, if any, is not trusted`;
    return fail(
      `issue #${args.issue} ${why}; to grant anyway, take the reporter from the issue's GitHub author or its BUG-… ` +
        "report ID in the API's bug_reports record (never the \"Reported by\" line) and pass --reporter ID (ideally --login L)" +
        (issue.authorType === "User" && !fromApi ? ", or pass --from-issue-author" : ""),
    );
  }
  const derived = marker ?? author;
  if (derived && args.reporter !== undefined && args.reporter !== derived.reporter) {
    const what = marker ? "marker" : "issue author";
    return fail(`--reporter ${args.reporter} contradicts the ${what} (reporter_id=${derived.reporter})`);
  }
  if (derived && args.login !== undefined && derived.login !== undefined && args.login.toLowerCase() !== derived.login.toLowerCase()) {
    const what = marker ? "marker" : "issue author";
    return fail(`--login ${args.login} contradicts the ${what} (login=${derived.login})`);
  }
  const reporter = derived?.reporter ?? args.reporter!;
  const login = args.login ?? derived?.login;
  const kind = (args.kind ?? marker?.kind ?? "bug") as "bug" | "feature";
  return {
    ok: true,
    value: { issue: args.issue!, reporter, ...(login !== undefined ? { login } : {}), kind, ...common },
  };
}

const YAML_PLAIN_RE = /^[A-Za-z][A-Za-z0-9-]*$/;
const YAML_KEYWORD_RE = /^(true|false|null|yes|no|on|off|y|n|~)$/i;

function scalar(s: string): string {
  return YAML_PLAIN_RE.test(s) && !YAML_KEYWORD_RE.test(s) ? s : JSON.stringify(s);
}

/** Render one list item in the style of the existing file (two-space indent, quoted reason and date). */
export function renderEntry(e: GrantEntry): string {
  const lines: string[] = [];
  const push = (k: string, v: string) => lines.push(`${lines.length === 0 ? "  - " : "    "}${k}: ${v}`);
  if (e.issue !== undefined) push("issue", String(e.issue));
  push("reporter", String(e.reporter));
  if (e.login !== undefined) push("login", scalar(e.login));
  push("kind", e.kind);
  push("severity", e.severity);
  if (e.advisory !== undefined) push("advisory", e.advisory);
  if (e.pr !== undefined) push("pr", String(e.pr));
  push("reason", JSON.stringify(e.reason));
  push("granted_by", scalar(e.granted_by));
  push("granted_at", JSON.stringify(e.granted_at));
  return `${lines.join("\n")}\n`;
}

function canonical(v: unknown): string {
  if (!v || typeof v !== "object") return JSON.stringify(v);
  const o = v as Record<string, unknown>;
  return JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
}

/**
 * Append the rendered entry to the file text without re-dumping the YAML, so header comments and formatting stay.
 * `bug_credits:` must be the last top-level key; an empty `bug_credits: []` becomes a block list.
 * Duplicates are left to the caller's validateBugCredits run on the returned `entries` (rule bug-credit.duplicate).
 */
export function appendEntry(text: string, entry: GrantEntry): ParseResult<{ text: string; entries: unknown[] }> {
  let doc: unknown;
  try {
    doc = parseYaml(text, { schema: "core", uniqueKeys: true, maxAliasCount: 0 });
  } catch (e) {
    return fail(`governance/bug-credits.yaml does not parse: ${(e as Error).message}`);
  }
  const list = doc && typeof doc === "object" ? (doc as Record<string, unknown>).bug_credits : undefined;
  const existing = list === undefined || list === null ? [] : list;
  if (!Array.isArray(existing)) return fail("bug_credits is not a list");
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^bug_credits:/.test(l));
  if (at === -1) return fail("governance/bug-credits.yaml has no top-level bug_credits: key");
  if (lines.slice(at + 1).some((l) => /^[^\s#-]/.test(l))) return fail("bug_credits: must be the last top-level key to append to it");
  const head = lines[at]!;
  if (!/^bug_credits:\s*(\[\s*\])?\s*(#.*)?$/.test(head)) return fail(`cannot append after "${head}"`);
  lines[at] = head.replace(/^bug_credits:\s*\[\s*\]/, "bug_credits:");
  let base = lines.join("\n");
  if (!base.endsWith("\n")) base += "\n";
  const out = base + renderEntry(entry);
  const after = (parseYaml(out, { schema: "core", uniqueKeys: true, maxAliasCount: 0 }) as Record<string, unknown>).bug_credits;
  if (!Array.isArray(after) || after.length !== existing.length + 1) return fail("appended text did not add exactly one entry");
  const last = after[after.length - 1];
  if (canonical(last) !== canonical(entry)) return fail("appended entry does not read back as written");
  return { ok: true, value: { text: out, entries: after } };
}
