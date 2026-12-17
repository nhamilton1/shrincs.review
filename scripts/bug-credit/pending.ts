// Read-only bug-credit grading queue: lists closed-as-COMPLETED platform issues (labelled `kind:platform`, or unlabeled
// manual issues titled `bug: ...` / `feature: ...`) that are not yet in governance/bug-credits.yaml, and prints a
// maintainer-reviewable summary with a `grant.ts ... --dry-run` command template for each. It never writes a file,
// never calls GitHub with anything but GET, and never grants a credit: grading stays with maintainers.
//
//   bun scripts/bug-credit/pending.ts [--json] [--limit N] [--file PATH]
//
// Exit status: 0 printed the queue, 1 refused or failed, 2 bad usage.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { Context } from "effect";
import { GITHUB_LOGIN_RE } from "../../checker/src/model.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REPO, REPORTER_APP_LOGIN, parseReportMarker, type ParseResult } from "./parse.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_FILE = join(REPO_ROOT, "governance/bug-credits.yaml");

export const USAGE = [
  "usage: bun scripts/bug-credit/pending.ts [--json] [--limit N] [--file PATH]",
  "  read-only: prints closed-as-COMPLETED platform issues missing from governance/bug-credits.yaml",
  "  with reporter, dates, closing PR and a copy-pasteable `grant.ts ... --dry-run` command template",
].join("\n");

export const PLATFORM_LABEL = "kind:platform";
export const EXCLUDED_CREDIT_LABELS: readonly string[] = ["no-credit", "duplicate", "wontfix"];
const MANUAL_TITLE_RE = /^(?:bug|feature):/;

export interface PendingArgs {
  json: boolean;
  file?: string;
  limit: number;
  help: boolean;
}

const fail = <T>(error: string): ParseResult<T> => ({ ok: false, error });

export function parsePendingArgs(argv: readonly string[]): ParseResult<PendingArgs> {
  const out: PendingArgs = { json: false, limit: 100, help: false };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (k === "--json") {
      out.json = true;
      continue;
    }
    if (k === "--help" || k === "-h") {
      out.help = true;
      continue;
    }
    if (!k.startsWith("--")) return fail(`unexpected argument ${k}`);
    if (seen.has(k)) return fail(`${k} given twice`);
    seen.add(k);
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) return fail(`${k} needs a value`);
    switch (k) {
      case "--file":
        out.file = v;
        break;
      case "--limit": {
        if (!/^[1-9][0-9]{0,4}$/.test(v)) return fail("--limit must be a positive integer");
        out.limit = Number(v);
        break;
      }
      default:
        return fail(`unknown option ${k}`);
    }
  }
  return { ok: true, value: out };
}

/** GitHub issue JSON reduced to the fields the grading sweep needs (REST snake_case and GraphQL-ish camelCase accepted). */
export interface RepoIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  stateReason?: string;
  isPullRequest: boolean;
  labels: string[];
  authorId?: number;
  authorLogin?: string;
  authorType?: string;
  createdAt?: string;
  closedAt?: string;
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
}

function optionalString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function labelNames(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const l of v) {
    if (typeof l === "string" && l.trim() !== "") out.push(l.trim());
    else if (l && typeof l === "object") {
      const name = (l as Record<string, unknown>).name;
      if (typeof name === "string" && name.trim() !== "") out.push(name.trim());
    }
  }
  return out;
}

/** Decode one untrusted GitHub issue object; undefined when it is not an issue with a positive number. */
export function normalizeIssue(json: unknown): RepoIssue | undefined {
  if (!json || typeof json !== "object" || Array.isArray(json)) return undefined;
  const j = json as Record<string, unknown>;
  const number = positiveInt(j.number);
  if (number === undefined) return undefined;
  const user = j.user && typeof j.user === "object" && !Array.isArray(j.user) ? (j.user as Record<string, unknown>) : undefined;
  const authorId = positiveInt(user?.id);
  const authorLogin = optionalString(user?.login);
  const authorType = optionalString(user?.type);
  const state = (optionalString(j.state) ?? "").toLowerCase();
  const stateReason = optionalString(j.state_reason ?? j.stateReason)?.toLowerCase();
  const createdAt = optionalString(j.created_at ?? j.createdAt);
  const closedAt = optionalString(j.closed_at ?? j.closedAt);
  return {
    number,
    title: optionalString(j.title) ?? "",
    body: optionalString(j.body) ?? null,
    state,
    ...(stateReason !== undefined ? { stateReason } : {}),
    isPullRequest: (j.pull_request !== undefined && j.pull_request !== null) || j.isPullRequest === true,
    labels: labelNames(j.labels),
    ...(authorId !== undefined ? { authorId } : {}),
    ...(authorLogin !== undefined ? { authorLogin } : {}),
    ...(authorType !== undefined ? { authorType } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(closedAt !== undefined ? { closedAt } : {}),
  };
}

/** Issue numbers already credited in governance/bug-credits.yaml. */
export function parseCreditedIssues(text: string): ParseResult<Set<number>> {
  let doc: unknown;
  try {
    doc = parseYaml(text, { schema: "core", uniqueKeys: true, maxAliasCount: 0 });
  } catch (e) {
    return fail(`governance/bug-credits.yaml does not parse: ${(e as Error).message}`);
  }
  const list = doc && typeof doc === "object" ? (doc as Record<string, unknown>).bug_credits : undefined;
  if (list === undefined || list === null) return { ok: true, value: new Set() };
  if (!Array.isArray(list)) return fail("bug_credits is not a list");
  const out = new Set<number>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const issue = positiveInt((entry as Record<string, unknown>).issue);
    if (issue !== undefined) out.add(issue);
  }
  return { ok: true, value: out };
}

function isClosedCompleted(issue: RepoIssue): boolean {
  if (issue.state === "open" || issue.state === "reopened") return false;
  if (issue.state !== "" && issue.state !== "closed") return false;
  return issue.stateReason === "completed";
}

function hasExcludedLabel(issue: RepoIssue): boolean {
  const excluded = new Set(EXCLUDED_CREDIT_LABELS);
  return issue.labels.some((l) => excluded.has(l.toLowerCase()));
}

/** Platform issue: labelled `kind:platform`, or an unlabeled manual filing titled `bug: ...` / `feature: ...`. */
export function isPlatformIssue(issue: RepoIssue): boolean {
  const labels = issue.labels.map((l) => l.toLowerCase());
  if (labels.includes(PLATFORM_LABEL)) return true;
  return labels.length === 0 && MANUAL_TITLE_RE.test(issue.title);
}

/** Pure filter: closed-as-COMPLETED platform issues not yet credited and not marked no-credit/duplicate/wontfix. */
export function selectPendingIssues(issues: readonly RepoIssue[], credited: ReadonlySet<number>): RepoIssue[] {
  const seen = new Set<number>();
  const out: RepoIssue[] = [];
  for (const i of issues) {
    if (
      i.isPullRequest ||
      !isClosedCompleted(i) ||
      hasExcludedLabel(i) ||
      !isPlatformIssue(i) ||
      credited.has(i.number) ||
      seen.has(i.number)
    ) {
      continue;
    }
    seen.add(i.number);
    out.push(i);
  }
  return out.sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || b.number - a.number);
}

/** A closing reference like `Fixes #42`, `closes: #42`, or a full issue URL in a PR body. */
export function hasClosingReference(body: string | null | undefined, issueNumber: number): boolean {
  if (!body) return false;
  const repo = REPO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s*(?:https?://github\\.com/${repo}/issues/|${repo}#|#)${issueNumber}(?![0-9])`,
    "i",
  );
  return re.test(body);
}

/**
 * Find the merged/closed pull request that closed `issueNumber` from a REST timeline (`issues/N/timeline`).
 * Only `cross-referenced` events from PRs whose body has a closing reference count; merged PRs win over others.
 */
export function closingPrFromTimeline(issueNumber: number, timeline: unknown): number | undefined {
  if (!Array.isArray(timeline)) return undefined;
  const matches: { number: number; merged: boolean }[] = [];
  for (const ev of timeline) {
    if (!ev || typeof ev !== "object") continue;
    const e = ev as Record<string, unknown>;
    if (e.event !== "cross-referenced") continue;
    const source = e.source && typeof e.source === "object" ? (e.source as Record<string, unknown>).issue : undefined;
    if (!source || typeof source !== "object") continue;
    const src = source as Record<string, unknown>;
    if (src.pull_request === undefined || src.pull_request === null) continue;
    const number = positiveInt(src.number);
    if (number === undefined) continue;
    if (!hasClosingReference(optionalString(src.body), issueNumber)) continue;
    const pr = typeof src.pull_request === "object" ? (src.pull_request as Record<string, unknown>) : {};
    matches.push({ number, merged: pr.merged_at !== undefined && pr.merged_at !== null });
  }
  matches.sort((a, b) => Number(b.merged) - Number(a.merged) || b.number - a.number);
  return matches[0]?.number;
}

export interface PendingItem {
  issue: number;
  title: string;
  kind: "bug" | "feature";
  reporterId?: number;
  reporterLogin?: string;
  reporterSource: "marker" | "issue-author" | "missing";
  report?: string;
  createdAt?: string;
  closedAt?: string;
  closingPr?: number;
  labels: string[];
  grantCommand: string;
}

function inferKind(issue: RepoIssue, markerKind?: "bug" | "feature"): "bug" | "feature" {
  if (markerKind) return markerKind;
  if (/^feature:/i.test(issue.title)) return "feature";
  const labels = issue.labels.map((l) => l.toLowerCase());
  if (labels.includes("enhancement") || labels.includes("feature")) return "feature";
  return "bug";
}

export function grantCommandTemplate(item: Pick<PendingItem, "issue" | "kind" | "reporterSource" | "closingPr">): string {
  const parts = ["bun", "scripts/bug-credit/grant.ts", "--issue", String(item.issue), "--kind", item.kind];
  if (item.closingPr !== undefined) parts.push("--pr", String(item.closingPr));
  if (item.reporterSource === "issue-author") parts.push("--from-issue-author");
  else if (item.reporterSource === "missing") parts.push("--reporter", "<github-id>", "--login", "<login>");
  parts.push("--severity", "<grade>", "--granted-by", "<maintainer>", "--reason", "\"...\"", "--dry-run");
  return parts.join(" ");
}

/** Build one queue item from a selected issue and its optional closing PR. */
export function buildPendingItem(issue: RepoIssue, closingPr?: number): PendingItem {
  const fromApi = issue.authorLogin === REPORTER_APP_LOGIN;
  const marker = fromApi ? parseReportMarker(issue.body) : undefined;
  // Mirror grant.ts's validation of the `--from-issue-author` source so a malformed author never yields a command
  // that grant.ts refuses.
  const authorId =
    typeof issue.authorId === "number" && Number.isSafeInteger(issue.authorId) && issue.authorId > 0 ? issue.authorId : undefined;
  const authorLogin =
    typeof issue.authorLogin === "string" && GITHUB_LOGIN_RE.test(issue.authorLogin) ? issue.authorLogin : undefined;
  const manualAuthor = issue.authorType === "User" && authorLogin !== undefined && !fromApi ? authorLogin : undefined;
  let reporterId: number | undefined;
  let reporterLogin: string | undefined;
  let reporterSource: PendingItem["reporterSource"] = "missing";
  if (marker) {
    reporterId = marker.reporter;
    reporterLogin = marker.login;
    reporterSource = "marker";
  } else if (manualAuthor !== undefined && authorId !== undefined) {
    reporterId = authorId;
    reporterLogin = manualAuthor;
    reporterSource = "issue-author";
  }
  const kind = inferKind(issue, marker?.kind);
  const base: Omit<PendingItem, "grantCommand"> = {
    issue: issue.number,
    title: issue.title,
    kind,
    ...(reporterId !== undefined ? { reporterId } : {}),
    ...(reporterLogin !== undefined ? { reporterLogin } : {}),
    reporterSource,
    ...(marker ? { report: marker.report } : {}),
    ...(issue.createdAt !== undefined ? { createdAt: issue.createdAt } : {}),
    ...(issue.closedAt !== undefined ? { closedAt: issue.closedAt } : {}),
    ...(closingPr !== undefined ? { closingPr } : {}),
    labels: issue.labels,
  };
  return { ...base, grantCommand: grantCommandTemplate(base) };
}

/** Pure queue builder: select pending issues and attach closing PRs from a per-issue map. */
export function buildPendingQueue(
  issues: readonly RepoIssue[],
  credited: ReadonlySet<number>,
  closingPrs: ReadonlyMap<number, number | undefined> = new Map(),
): PendingItem[] {
  return selectPendingIssues(issues, credited).map((i) => buildPendingItem(i, closingPrs.get(i.number)));
}

function reporterLabel(item: PendingItem): string {
  if (item.reporterSource === "marker") {
    const who = item.reporterLogin !== undefined ? `${item.reporterLogin} (GitHub ID ${item.reporterId}, API marker${item.report ? ` ${item.report}` : ""})` : `GitHub ID ${item.reporterId}, API marker`;
    return who;
  }
  if (item.reporterSource === "issue-author") return `${item.reporterLogin} (GitHub ID ${item.reporterId}, issue author)`;
  return "(no trusted reporter; check the issue's BUG-… report ID, never its \"Reported by\" line)";
}

/** Human-readable grading queue for maintainers. */
export function formatPendingQueue(items: readonly PendingItem[]): string {
  const lines: string[] = [];
  lines.push(`Bug-credit grading queue: ${items.length} ungraded completed issue(s)`);
  if (items.length === 0) {
    lines.push("No pending completed platform issues.");
    return `${lines.join("\n")}\n`;
  }
  lines.push("Read-only sweep. Grading stays with maintainers: review each item, then edit and run its grant command.");
  for (const item of items) {
    lines.push("");
    lines.push(`#${item.issue}  ${item.title}`);
    lines.push(`  kind: ${item.kind}`);
    lines.push(`  reporter: ${reporterLabel(item)}`);
    lines.push(`  created: ${item.createdAt ?? "?"}  closed: ${item.closedAt ?? "?"}`);
    if (item.closingPr !== undefined) lines.push(`  closing PR: #${item.closingPr}`);
    lines.push(`  command: ${item.grantCommand}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatPendingJson(items: readonly PendingItem[]): string {
  return `${JSON.stringify(items, null, 2)}\n`;
}

export class Refused extends Schema.TaggedError<Refused>()("BugCreditPending.Refused", {
  message: Schema.String,
  code: Schema.Number,
}) {}

/** Process boundary: read-only gh GET calls, file read and output. Tests pass a fake to `main`. */
export interface Interface {
  /** `gh api <path>` (GET only); resolves to stdout. */
  readonly ghApi: (path: string) => Promise<string>;
  readonly readText: (path: string) => string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export class Service extends Context.Service<Service, Interface>()("@shrincs/scripts/BugCreditPending") {}

export const live: Interface = Service.of({
  ghApi: (path) =>
    new Promise((ok, no) => {
      execFile("gh", ["api", "--method", "GET", path], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) no(new Error(`gh api ${path} failed: ${stderr.trim() || error.message}`));
        else ok(stdout);
      });
    }),
  readText: (path) => readFileSync(path, "utf8"),
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
});

const refuse = (message: string, code = 1) => Effect.fail(new Refused({ message, code }));
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const attempt = <A>(what: string, f: () => A) =>
  Effect.try({ try: f, catch: (cause) => new Refused({ message: `${what}: ${messageOf(cause)}`, code: 1 }) });

const parseJson = (what: string, raw: string) =>
  Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: () => new Refused({ message: `gh returned invalid JSON for ${what}`, code: 1 }),
  });

const fetchClosedIssues = Effect.fn("BugCreditPending.fetchClosedIssues")(function* (limit: number) {
  const rt = yield* Service;
  const out: RepoIssue[] = [];
  for (let page = 1; out.length < limit && page <= 20; page++) {
    const path = `repos/${REPO}/issues?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`;
    const raw = yield* Effect.tryPromise({
      try: () => rt.ghApi(path),
      catch: (cause) => new Refused({ message: messageOf(cause), code: 1 }),
    });
    const parsed = yield* parseJson(`closed issues (${path})`, raw);
    if (!Array.isArray(parsed)) return yield* refuse("gh returned a non-list for closed issues");
    for (const j of parsed) {
      const issue = normalizeIssue(j);
      if (issue) out.push(issue);
    }
    if (parsed.length < 100) break;
  }
  return out.slice(0, limit);
});

const fetchClosingPr = Effect.fn("BugCreditPending.fetchClosingPr")(function* (issue: number) {
  const rt = yield* Service;
  const raw = yield* Effect.tryPromise({
    try: () => rt.ghApi(`repos/${REPO}/issues/${issue}/timeline?per_page=100`),
    catch: (cause) => new Refused({ message: messageOf(cause), code: 1 }),
  });
  const timeline = yield* parseJson(`issue #${issue} timeline`, raw);
  return closingPrFromTimeline(issue, timeline);
});

export const pending = Effect.fn("BugCreditPending.pending")(function* (argv: readonly string[]) {
  const rt = yield* Service;
  const parsed = parsePendingArgs(argv);
  if (!parsed.ok) return yield* refuse(`${parsed.error}\n${USAGE}`, 2);
  const args = parsed.value;
  if (args.help) {
    rt.stdout(`${USAGE}\n`);
    return `${USAGE}\n`;
  }
  const file = args.file ?? DEFAULT_FILE;
  const text = yield* attempt(`cannot read ${file}`, () => rt.readText(file));
  const credited = parseCreditedIssues(text);
  if (!credited.ok) return yield* refuse(credited.error);
  const issues = yield* fetchClosedIssues(args.limit);
  const selected = selectPendingIssues(issues, credited.value);
  const closingPrs = new Map<number, number | undefined>();
  for (const issue of selected) {
    const result = yield* Effect.exit(fetchClosingPr(issue.number));
    if (Exit.isSuccess(result)) closingPrs.set(issue.number, result.value);
    else rt.stderr(`bug-credit-pending: could not read closing PR for #${issue.number}: ${messageOf(Cause.squash(result.cause))}\n`);
  }
  const items = buildPendingQueue(issues, credited.value, closingPrs);
  const output = args.json ? formatPendingJson(items) : formatPendingQueue(items);
  rt.stdout(output);
  return output;
});

/** Run with a runtime and map the outcome to an exit code. */
export async function main(argv: readonly string[], runtime: Interface = live): Promise<number> {
  const exit = await Effect.runPromiseExit(pending(argv).pipe(Effect.provideService(Service, runtime)));
  if (Exit.isSuccess(exit)) return 0;
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) {
    runtime.stderr(`bug-credit-pending: ${failure.value.message}\n`);
    return failure.value.code;
  }
  runtime.stderr(`bug-credit-pending: unexpected failure\n${String(exit.cause)}\n`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main(process.argv.slice(2)));
}

export * as BugCreditPending from "./pending.ts";
