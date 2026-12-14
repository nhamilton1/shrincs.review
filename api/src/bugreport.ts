// Platform bug reports (session 16): POST /api/v1/reports/bug and the MCP `report_bug` tool share this code path.
// Validate and cap -> redact -> format markdown -> dedupe against open `bug` issues -> file (or +1) through the
// issue filer, or return Markdown and a prefilled form URL when no filer with
// `issues: write` is configured. Filing only ever targets ctx.config.contentRepo (shrincsnet/shrincs.review, F4).
import { Context, Effect, Result, Schema } from "effect";
import { releaseVersion } from "./release.ts";
import { all, get, run, tx } from "./db.ts";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { protocolInfo } from "./snapshot.ts";
import { ApiError, iso, randomToken, utcDay } from "./util.ts";
import { ISSUE_FILING_BUDGET_MS } from "./issuefiler.ts";

export const BUG_COMPONENTS = ["site", "api", "mcp", "gate", "merge-queue", "leases", "auth", "docs", "protocol", "other"] as const;
export const BUG_SEVERITIES = ["blocker", "major", "minor", "cosmetic"] as const;
export const BUG_FREQUENCIES = ["always", "sometimes", "once", "unknown"] as const;
export const BUG_LIMITS = { perPersonPerDay: 5, globalPerDay: 60, plusOnePerPersonPerDay: 10 };

type Field = { type: "string" | "array"; max: number; required?: boolean; enum?: readonly string[]; items?: number; description: string };
/** One schema for the API and the MCP tool, mirrored by .github/ISSUE_TEMPLATE/bug.yml. */
export const BUG_FIELDS: Record<string, Field> = {
  title: { type: "string", max: 120, required: true, description: "One line: what is broken, e.g. 'POST /leases/claim returns 500 for a review task'. No 'bug:' prefix." },
  component: { type: "string", max: 20, required: true, enum: BUG_COMPONENTS, description: "Which part of the platform: site, api, mcp, gate (PR checks), merge-queue, leases, auth (sign-in), docs, protocol (the document, not SHRINCS), other." },
  severity: { type: "string", max: 10, required: true, enum: BUG_SEVERITIES, description: "blocker: no work possible; major: a workflow is broken, no workaround; minor: workaround exists; cosmetic: wording or layout." },
  steps: { type: "string", max: 4000, required: true, description: "What you did, as numbered steps someone else can repeat (exact calls, task kind, inputs)." },
  expected: { type: "string", max: 2000, required: true, description: "What you expected to happen." },
  actual: { type: "string", max: 4000, required: true, description: "What happened instead (quote the error)." },
  request_ids: { type: "array", items: 10, max: 40, description: "X-Request-Id values (req_...) from the failing responses. Signed-in reports include recorded state changes." },
  lease_id: { type: "string", max: 40, description: "Lease ID (LSE-...) if a lease was involved." },
  task_id: { type: "string", max: 40, description: "Task ID (TASK-...) if a task was involved." },
  urls: { type: "array", items: 10, max: 300, description: "PR or issue URLs in github.com/shrincsnet/* involved." },
  endpoint: { type: "string", max: 200, description: "Method and path, e.g. 'POST /api/v1/leases/claim', or the MCP tool name." },
  http_status: { type: "string", max: 3, description: "HTTP status returned, e.g. '409'." },
  error_body: { type: "string", max: 3000, description: "The error response body (JSON). Tokens and keys are removed before filing." },
  agent_client: { type: "string", max: 100, description: "Agent client and version, e.g. 'claude-code 2.3'." },
  agent_model: { type: "string", max: 100, description: "Model ID, e.g. 'claude-opus-5-5'." },
  environment: { type: "string", max: 1000, description: "OS, browser, network notes; nothing secret." },
  protocol_version_seen: { type: "string", max: 20, description: "Protocol version you were working under, e.g. '0.3.2'." },
  frequency: { type: "string", max: 10, enum: BUG_FREQUENCIES, description: "always, sometimes, once or unknown." },
  workaround: { type: "string", max: 2000, description: "Any workaround you found (or 'none')." },
};
export type BugInput = Record<string, string | string[] | undefined>;

/** JSON Schema used by the MCP tool listing. */
export function bugJsonSchema(): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(BUG_FIELDS)) {
    properties[k] = f.type === "array"
      ? { type: "array", maxItems: f.items, items: { type: "string", maxLength: f.max }, description: f.description }
      : { type: "string", maxLength: f.max, ...(f.enum ? { enum: [...f.enum] } : {}), description: f.description };
  }
  return { type: "object", properties, required: Object.entries(BUG_FIELDS).filter(([, f]) => f.required).map(([k]) => k), additionalProperties: false };
}

function parseBug(body: Record<string, unknown>): Result.Result<BugInput, ApiError> {
  const invalid = (reason: string) => Result.fail(new ApiError("invalid-input", reason));
  const out: BugInput = {};
  for (const k of Object.keys(body)) if (!(k in BUG_FIELDS)) return invalid(`unknown field: ${k}`);
  for (const [k, f] of Object.entries(BUG_FIELDS)) {
    const v = body[k];
    if (v === undefined || v === null || v === "") {
      if (f.required) return invalid(`${k} required`);
      continue;
    }
    if (f.type === "array") {
      if (!Array.isArray(v) || v.length > (f.items ?? 10) || v.some((x) => typeof x !== "string" || x.length > f.max)) return invalid(`${k}: up to ${f.items} strings of at most ${f.max} chars`);
      out[k] = v as string[];
    } else {
      const s = typeof v === "number" ? String(v) : v;
      if (typeof s !== "string" || s.length > f.max) return invalid(`${k}: string of at most ${f.max} chars`);
      if (f.enum && !f.enum.includes(s)) return invalid(`${k}: one of ${f.enum.join(", ")}`);
      out[k] = s;
    }
  }
  if (out.http_status && !/^[1-5]\d\d$/.test(out.http_status as string)) return invalid("http_status: three digits");
  for (const u of (out.urls as string[] | undefined) ?? []) if (!/^https:\/\/github\.com\/shrincsnet\/[\w.-]+\/(pull|issues)\/\d+$/.test(u)) return invalid("urls: only https://github.com/shrincsnet/<repo>/(pull|issues)/<n>");
  for (const r of (out.request_ids as string[] | undefined) ?? []) if (!/^req_[A-Za-z0-9_-]{4,36}$/.test(r)) return invalid("request_ids: req_... values");
  return Result.succeed(out);
}

/** Synchronous bug report validation for anonymous previews, preserving the first ApiError. */
export function validateBug(body: Record<string, unknown>): BugInput {
  return Result.getOrThrowWith(parseBug(body), (error) => error);
}

// ---- redaction ----------------------------------------------------------------------------------------------
const REDACTIONS: [string, RegExp][] = [
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["SHRINCS token", /\bshr_(?:at|rt|pt)_[A-Za-z0-9._~+/-]{12,}\b/g],
  ["SHRINCS cookie", /__Host-shrincs_[A-Za-z0-9_-]+=[^\s;,"']+/gi],
  ["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ["LLM API key", /\b(sk-(?:ant|proj)-[A-Za-z0-9._-]{12,}|sk-[A-Za-z0-9]{20,})\b/g],
  ["AWS access key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ["URL credentials", /\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+/gi],
  ["bearer token", /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi],
  ["cookie or session", /\b(cookie|set-cookie|session(_id)?|sid|csrf[_-]?token|refresh_token|access_token|poll_token|secret|password|passphrase)\b(["']?\s*[:=]\s*)["']?[^\s"',;}]{6,}/gi],
  ["secrets object", /"secrets"\s*:\s*\{[^}]*\}/g],
  ["email address", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ["long hex secret", /\b[0-9a-fA-F]{64,}\b(?![^\n]*(commit|sha|blob|hash|txid))/g],
  ["seed phrase", /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/g],
];

export function redact(input: BugInput): { clean: BugInput; removed: { field: string; kind: string; count: number }[] } {
  const removed: { field: string; kind: string; count: number }[] = [];
  const scrub = (field: string, s: string): string => {
    let t = s;
    for (const [kind, re] of REDACTIONS) {
      let n = 0;
      t = t.replace(re, () => { n++; return `[removed: ${kind}]`; });
      if (n) removed.push({ field, kind, count: n });
    }
    return t;
  };
  const clean: BugInput = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    clean[k] = Array.isArray(v) ? v.map((x) => scrub(k, x)) : ["component", "severity", "frequency", "http_status"].includes(k) ? v : scrub(k, v);
  }
  return { clean, removed };
}

// ---- formatting ---------------------------------------------------------------------------------------------
export interface ServerFacts { reported_at: string; protocol_version: string; protocol_sha256: string; release: string; reporter: string | null; requests: { id: string; recorded: string }[] }

const fence = (s: string) => `\`\`\`\n${s.replace(/```/g, "ˋˋˋ")}\n\`\`\``;
const text = (s: string) => s.replace(/@(?=[A-Za-z0-9-])/g, "@\u200b"); // never notify anyone from a filed report

export function issueTitle(b: BugInput): string { return `bug: ${b.component}: ${(b.title as string).replace(/^bug:\s*/i, "").trim()}`; }

export function formatBody(b: BugInput, facts: ServerFacts, removed: { field: string; kind: string; count: number }[]): string {
  const line = (label: string, v: string | string[] | undefined) => v === undefined || (Array.isArray(v) && !v.length) ? null : `| ${label} | ${text(Array.isArray(v) ? v.join(", ") : v).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`;
  const ctxRows = [
    line("Request IDs", b.request_ids), line("Lease", b.lease_id), line("Task", b.task_id), line("PR / issue", b.urls),
    line("Endpoint", b.endpoint), line("HTTP status", b.http_status), line("Frequency", b.frequency),
    line("Agent client", b.agent_client), line("Agent model", b.agent_model), line("Protocol version seen", b.protocol_version_seen),
  ].filter(Boolean);
  const parts = [
    `**Component:** \`${b.component}\` · **Severity:** \`${b.severity}\``,
    "", "### Steps to reproduce", text(b.steps as string),
    "", "### Expected", text(b.expected as string),
    "", "### Actual", text(b.actual as string),
  ];
  if (b.error_body) parts.push("", "### Error body", fence(b.error_body as string));
  if (ctxRows.length) parts.push("", "### Context", "| Field | Value |", "|---|---|", ...(ctxRows as string[]));
  if (b.environment) parts.push("", "### Environment", text(b.environment as string));
  if (b.workaround) parts.push("", "### Workaround", text(b.workaround as string));
  parts.push("", "### Server record", "| Field | Value |", "|---|---|",
    `| Reported at | ${facts.reported_at} |`, `| Reporter | ${facts.reporter ? `\`${facts.reporter}\`` : "not signed in (filed by hand)"} |`,
    `| Protocol served | ${facts.protocol_version} (\`${facts.protocol_sha256 || "unknown"}\`) |`, `| Release | ${facts.release} |`);
  for (const r of facts.requests) parts.push(`| \`${r.id}\` | ${r.recorded} |`);
  if (removed.length) parts.push("", `_Redacted before filing: ${removed.map((r) => `${r.count} ${r.kind} in ${r.field}`).join("; ")}._`);
  parts.push("", "<sub>Filed with `report_bug` / `POST /api/v1/reports/bug` (labels `bug`, `reported-via-api`).</sub>");
  return parts.join("\n");
}

function serverFacts(ctx: Ctx, b: BugInput, reporter: string | null): ServerFacts {
  const proto = protocolInfo(ctx, "latest");
  // Never run audit DB lookups on unauthenticated preview calls (prevents full-table scan DoS via MCP report_bug).
  const requests = reporter === null ? [] : ((b.request_ids as string[] | undefined) ?? []).map((id) => {
    const rows = all<{ op: string; at: string; new_state: string | null }>(ctx.db, "SELECT op, at, new_state FROM audit WHERE request_id = ? ORDER BY seq LIMIT 5", id);
    return { id, recorded: rows.length ? rows.map((r) => `${r.op}${r.new_state ? ` → ${r.new_state}` : ""} at ${r.at}`).join("; ") : "no state change recorded (a rejected request leaves none)" };
  });
  return { reported_at: iso(ctx.now()), protocol_version: proto?.version ?? ctx.config.protocolVersion, protocol_sha256: proto?.sha256 ?? "", release: releaseVersion(), reporter, requests };
}

// ---- filing -------------------------------------------------------------------------------------------------
/** Port onto the GitHub App installation (broker path). Absent or without `issues: write` -> manual fallback. */
export interface IssueFiler {
  hasIssuesWrite(signal?: AbortSignal): Promise<boolean>;
  searchOpenBugs(signal?: AbortSignal): Promise<{ number: number; url: string; title: string; labels: string[] }[]>;
  create(title: string, body: string, labels: string[], signal?: AbortSignal): Promise<{ number: number; url: string }>;
  comment(issue: number, body: string, signal?: AbortSignal): Promise<{ url: string }>;
}

/** Why no filer is wired: ISSUE_FILER=0 (`disabled`) or no broker configured (`unconfigured`). */
export type FilerAbsence = "disabled" | "unconfigured";
type FilingOptions = { budgetMs?: number; absence?: FilerAbsence };

const norm = (s: string) => s.toLowerCase().replace(/^bug:\s*[a-z-]+:\s*/, "").replace(/[^a-z0-9]+/g, " ").trim();
function similar(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  if (x === y) return true;
  const ta = new Set(x.split(" ").filter((w) => w.length > 2)), tb = new Set(y.split(" ").filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return false;
  const inter = [...ta].filter((w) => tb.has(w)).length;
  return inter / new Set([...ta, ...tb]).size >= 0.8;
}

const issueLabels = (component: string) => ["bug", "reported-via-api", `component:${component}`];

// Do not carry provider errors (which may contain credentials) into the response or trace.
class FilingFailure extends Schema.TaggedError<FilingFailure>()("BugReport.FilingFailure", {
  reason: Schema.Literals(["github-app-lacks-issues-write", "issue-filer-unavailable", "bug-reports-global-per-day"]),
}) {}

const unavailable = () => new FilingFailure({ reason: "issue-filer-unavailable" });

/** Bind the configured issue filer, keeping each provider call independently interruptible. */
export function makeBugReportFiler(filer: IssueFiler | undefined, opts: FilingOptions = {}) {
  if (!filer) return { status: opts.absence ?? "unconfigured" } as const;
  const invoke = <A>(call: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: (signal) => call(signal), catch: unavailable });
  return {
    status: "configured" as const,
    budgetMs: opts.budgetMs ?? ISSUE_FILING_BUDGET_MS,
    findDuplicate: Effect.fn("BugReport.findDuplicate")(function* (component: string, title: string) {
      if (!(yield* invoke((signal) => filer.hasIssuesWrite(signal)))) {
        return yield* new FilingFailure({ reason: "github-app-lacks-issues-write" });
      }
      const open = yield* invoke((signal) => filer.searchOpenBugs(signal));
      return yield* Effect.try({
        try: () => open.find((i) => i.labels.includes("bug") && i.labels.includes(`component:${component}`) && similar(i.title, title)),
        catch: unavailable,
      });
    }),
    create: (component: string, title: string, body: string) =>
      invoke((signal) => filer.create(title, body, issueLabels(component), signal)),
    comment: (issue: number, body: string) => invoke((signal) => filer.comment(issue, body, signal)),
  };
}

/** Bug report filing authority and deadline; no implicit write-capable default. */
export const BugReportFiler = Context.Service<ReturnType<typeof makeBugReportFiler>>("TaskApi.BugReportFiler");

function manualFiling(ctx: Ctx, title: string, component: string) {
  const repo = ctx.config.contentRepo;
  const labels = issueLabels(component);
  const safeTitle = title.replace(/[\r\n\0]/g, " ").trim();
  const q = new URLSearchParams({ template: "bug.yml", title: safeTitle, labels: labels.join(",") });
  const formUrl = `https://github.com/${repo}/issues/new?${q.toString()}`;
  return { form_url: formUrl, labels };
}

/** Unauthenticated path (MCP without a bearer): validate and format only. Never files. */
export function previewBug(ctx: Ctx, body: Record<string, unknown>) {
  const { clean, removed } = redact(validateBug(body));
  const title = issueTitle(clean);
  const md = formatBody(clean, serverFacts(ctx, clean, null), removed);
  return { filed: false, reason: "not-signed-in: reports are never filed anonymously; file this one by hand", title, body: md, redacted: removed, ...manualFiling(ctx, title, clean.component as string) };
}

function reserveComment(ctx: Ctx, id: string, person: number, day: string, issue: string): boolean {
  return tx(ctx.db, () => {
    const counts = get<{ n: number; same: number }>(ctx.db, `SELECT COUNT(*) AS n, COUNT(CASE WHEN issue_url = ? THEN 1 END) AS same
      FROM bug_reports WHERE reporter = ? AND day = ? AND issue_url IS NOT NULL AND outcome IN ('plus-one','pending')`, issue, person, day)!;
    if (Number(counts.n) >= BUG_LIMITS.plusOnePerPersonPerDay || Number(counts.same)) return false;
    run(ctx.db, "UPDATE bug_reports SET issue_url = ? WHERE id = ?", issue, id);
    return true;
  });
}

function plusOneBody(login: string, clean: BugInput): string {
  const details = [`+1 from \`${login}\` (${clean.severity}, ${clean.frequency ?? "frequency unknown"}).`, "", "**Actual:** " + text((clean.actual as string).slice(0, 800))];
  if (clean.request_ids) details.push(`**Request IDs:** ${(clean.request_ids as string[]).join(", ")}`);
  if (clean.agent_model) details.push(`**Model:** ${text(clean.agent_model as string)}`);
  return details.join("\n");
}

const inFlightNewIssues = new WeakMap<Ctx["db"], Map<string, number>>();
function newIssuesByDay(db: Ctx["db"]): Map<string, number> {
  let m = inFlightNewIssues.get(db);
  if (!m) {
    m = new Map();
    inFlightNewIssues.set(db, m);
  }
  return m;
}

/** REST and MCP reserve quota before provider I/O and settle the report and audit together afterwards. */
export const fileBugEffect = Effect.fn("BugReport.fileBug")(function* (
  ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string,
) {
  const { clean, removed } = redact(yield* Effect.fromResult(parseBug(body)));
  const login = get<{ login: string }>(ctx.db, "SELECT login FROM people WHERE id = ?", person)?.login ?? `u${person}`;
  const d = utcDay(ctx.now());
  let releaseNewIssue = (): void => {};
  return yield* Effect.gen(function* () {
    const title = issueTitle(clean);
    const md = formatBody(clean, serverFacts(ctx, clean, login), removed);
    const component = clean.component as string;
    const id = `BUG-${randomToken(8)}`;
    const issues = yield* BugReportFiler;
    const limit = tx(ctx.db, () => {
      const counts = get<{ mine: number }>(ctx.db, `SELECT COUNT(*) AS mine
        FROM bug_reports WHERE reporter = ? AND day = ? AND outcome IN ('filed','manual','pending')`, person, d)!;
      if (Number(counts.mine) >= BUG_LIMITS.perPersonPerDay) return "bug-reports-per-person-per-day";
      run(ctx.db, "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, at) VALUES (?,?,?,?,?,?,'pending',?)",
        id, person, d, component, clean.severity as string, title, iso(ctx.now()));
      return null;
    });
    if (limit) return yield* Effect.fail(new ApiError("rate-limited", limit, 3600));
    /**
     * The total-per-day limit bounds new issues only. A report that matches an open issue becomes a +1 comment and is
     * never refused by this limit, so a problem many people hit at once can still be reported after the day's
     * new-issue slots are used.
     */
    const reserveNewIssue = (): boolean => tx(ctx.db, () => {
      const byDay = newIssuesByDay(ctx.db);
      const committed = Number(get<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n
        FROM bug_reports WHERE day = ? AND outcome IN ('filed','manual')`, d)?.n ?? 0);
      const active = byDay.get(d) ?? 0;
      if (committed + active >= BUG_LIMITS.globalPerDay) {
        run(ctx.db, "DELETE FROM bug_reports WHERE id = ? AND outcome = 'pending'", id);
        return false;
      }
      byDay.set(d, active + 1);
      let released = false;
      releaseNewIssue = () => {
        if (released) return;
        released = true;
        const next = (byDay.get(d) ?? 1) - 1;
        if (next > 0) byDay.set(d, next);
        else byDay.delete(d);
      };
      return true;
    });
    const record = (outcome: "manual" | "filed" | "plus-one", issue: string | null) => tx(ctx.db, () => {
      const now = iso(ctx.now());
      const updated = run(ctx.db, "UPDATE bug_reports SET outcome = ?, issue_url = ?, at = ? WHERE id = ? AND outcome = 'pending'", outcome, issue, now, id);
      if (!Number(updated.changes)) throw new Error("Bug report reservation missing");
      appendAudit(ctx.db, { at: now, actor: `u${person}`, op: `report.bug.${outcome}`, object: id, new_state: outcome, request_id: requestId, data: { component, severity: clean.severity, issue, redacted: removed.length } });
    });
    const manual = (reason: string, operator_step: string) => {
      record("manual", null);
      return { report: id, filed: false, reason, operator_step, title, body: md, redacted: removed, ...manualFiling(ctx, title, component) };
    };
    switch (issues.status) {
      case "disabled": return manual("issue-filer-disabled", "the operator turned the issue filer off (ISSUE_FILER=0); file this report by hand");
      case "unconfigured": return manual("issue-filer-unconfigured", "no reporter broker is configured (BROKER_REPORTER_FUNCTION_NAME); file this report by hand");
    }

    const dispatch = Effect.gen(function* () {
      const match = yield* issues.findDuplicate(component, title);
      if (!match) {
        const reserved = yield* Effect.try({ try: reserveNewIssue, catch: unavailable });
        if (!reserved) return yield* Effect.fail(new FilingFailure({ reason: "bug-reports-global-per-day" }));
        const issue = yield* issues.create(component, title, md);
        return { outcome: "filed" as const, issue };
      }
      const allowed = yield* Effect.try({ try: () => reserveComment(ctx, id, person, d, match.url), catch: unavailable });
      const comment = allowed ? (yield* issues.comment(match.number, plusOneBody(login, clean))).url : null;
      return { outcome: "plus-one" as const, issue: match, comment };
    });

    // ADR 0034: the provider may finish a POST late. Only the winner can commit a report and its audit row.
    const result = yield* dispatch.pipe(
      Effect.timeoutOrElse({ duration: issues.budgetMs, orElse: () => Effect.fail(unavailable()) }),
      Effect.result,
    );
    if (Result.isFailure(result)) {
      const { reason } = result.failure;
      // Nothing was filed and nothing is recorded: the caller gets the same 429 as before and can retry tomorrow.
      if (reason === "bug-reports-global-per-day") return yield* Effect.fail(new ApiError("rate-limited", reason, 3600));
      return reason === "github-app-lacks-issues-write"
        ? manual(reason, `grant the shrincs.review GitHub App 'issues: write' on ${ctx.config.contentRepo}`)
        : manual(reason, "the reporter broker or GitHub did not answer; file this report by hand");
    }
    const { outcome, issue } = result.success;
    // Retry only local settlement. Keep the reservation and return the known GitHub result on failure.
    yield* Effect.try(() => record(outcome, issue.url)).pipe(
      Effect.retry({ times: 1 }),
      Effect.catch(() => Effect.sync(() => console.error(`ALERT bug-report-record-failed: ${id} (${outcome}, issue ${issue.number})`))),
    );
    if (result.success.outcome === "filed") {
      return { report: id, filed: true, issue_url: issue.url, issue_number: issue.number, title, redacted: removed };
    }
    const { comment } = result.success;
    return { report: id, filed: false, duplicate_of: issue.url, issue_number: issue.number, comment_url: comment, comment_skipped: comment ? null : "rate-limited: one +1 per issue per day, at most 10 a day", redacted: removed };
  }).pipe(Effect.ensuring(Effect.sync(() => releaseNewIssue())));
}, Effect.uninterruptible);

function provideBugReportFiler(filer: IssueFiler | undefined, opts: FilingOptions) {
  return Effect.provideService(BugReportFiler, makeBugReportFiler(filer, opts));
}

/** Bind the request's issue filer and budget after REST or MCP authorizes the bug report. */
export function configuredFileBugEffect(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string) {
  return fileBugEffect(ctx, person, body, requestId).pipe(
    provideBugReportFiler(ctx.issueFiler, { absence: ctx.issueFilerAbsence, budgetMs: ctx.issueFilingBudgetMs }),
  );
}

/** Promise adapter for callers supplying an explicit issue filer; ApiError rejections retain their identity. */
export function fileBug(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string, filer: IssueFiler | undefined, opts: FilingOptions = {}): Promise<Record<string, unknown>> {
  return Effect.runPromise(fileBugEffect(ctx, person, body, requestId).pipe(provideBugReportFiler(filer, opts)));
}
