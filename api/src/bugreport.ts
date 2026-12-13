// Platform bug reports (session 16): POST /api/v1/reports/bug and the MCP `report_bug` tool share this code path.
// Validate and cap -> redact -> format markdown -> dedupe against open `bug` issues -> file (or +1) through the
// issue filer, or return Markdown and a prefilled form URL when no filer with
// `issues: write` is configured. Filing only ever targets ctx.config.contentRepo (shrincsnet/shrincs.review, F4).
import { releaseVersion } from "./release.ts";
import { all, get, run, tx } from "./db.ts";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { protocolInfo } from "./snapshot.ts";
import { ApiError, iso, randomToken } from "./util.ts";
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

export function validateBug(body: Record<string, unknown>): BugInput {
  const out: BugInput = {};
  for (const k of Object.keys(body)) if (!(k in BUG_FIELDS)) throw new ApiError("invalid-input", `unknown field: ${k}`);
  for (const [k, f] of Object.entries(BUG_FIELDS)) {
    const v = body[k];
    if (v === undefined || v === null || v === "") {
      if (f.required) throw new ApiError("invalid-input", `${k} required`);
      continue;
    }
    if (f.type === "array") {
      if (!Array.isArray(v) || v.length > (f.items ?? 10) || v.some((x) => typeof x !== "string" || x.length > f.max)) throw new ApiError("invalid-input", `${k}: up to ${f.items} strings of at most ${f.max} chars`);
      out[k] = v as string[];
    } else {
      const s = typeof v === "number" ? String(v) : v;
      if (typeof s !== "string" || s.length > f.max) throw new ApiError("invalid-input", `${k}: string of at most ${f.max} chars`);
      if (f.enum && !f.enum.includes(s)) throw new ApiError("invalid-input", `${k}: one of ${f.enum.join(", ")}`);
      out[k] = s;
    }
  }
  if (out.http_status && !/^[1-5]\d\d$/.test(out.http_status as string)) throw new ApiError("invalid-input", "http_status: three digits");
  for (const u of (out.urls as string[] | undefined) ?? []) if (!/^https:\/\/github\.com\/shrincsnet\/[\w.-]+\/(pull|issues)\/\d+$/.test(u)) throw new ApiError("invalid-input", "urls: only https://github.com/shrincsnet/<repo>/(pull|issues)/<n>");
  for (const r of (out.request_ids as string[] | undefined) ?? []) if (!/^req_[A-Za-z0-9_-]{4,36}$/.test(r)) throw new ApiError("invalid-input", "request_ids: req_... values");
  return out;
}

// ---- redaction ----------------------------------------------------------------------------------------------
const REDACTIONS: [string, RegExp][] = [
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ["AWS access key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ["bearer token", /\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi],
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
  const requests = reporter === null ? [] : ((b.request_ids as string[] | undefined) ?? []).map((id) => {
    const rows = all<{ op: string; at: string; new_state: string | null }>(ctx.db, "SELECT op, at, new_state FROM audit WHERE request_id = ? ORDER BY seq LIMIT 5", id);
    return { id, recorded: rows.length ? rows.map((r) => `${r.op}${r.new_state ? ` → ${r.new_state}` : ""} at ${r.at}`).join("; ") : "no state change recorded (a rejected request leaves none)" };
  });
  return { reported_at: iso(ctx.now()), protocol_version: proto?.version ?? ctx.config.protocolVersion, protocol_sha256: proto?.sha256 ?? "", release: releaseVersion(), reporter, requests };
}

// ---- filing -------------------------------------------------------------------------------------------------
/** Port onto the GitHub App installation (broker path). Absent or without `issues: write` -> manual fallback. */
export interface IssueFiler {
  hasIssuesWrite(): Promise<boolean>;
  searchOpenBugs(): Promise<{ number: number; url: string; title: string; labels: string[] }[]>;
  create(title: string, body: string, labels: string[]): Promise<{ number: number; url: string }>;
  comment(issue: number, body: string): Promise<{ url: string }>;
}

const norm = (s: string) => s.toLowerCase().replace(/^bug:\s*[a-z-]+:\s*/, "").replace(/[^a-z0-9]+/g, " ").trim();
function similar(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  if (x === y) return true;
  const ta = new Set(x.split(" ").filter((w) => w.length > 2)), tb = new Set(y.split(" ").filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return false;
  const inter = [...ta].filter((w) => tb.has(w)).length;
  return inter / new Set([...ta, ...tb]).size >= 0.8;
}

function manualFiling(ctx: Ctx, title: string, component: string) {
  const repo = ctx.config.contentRepo;
  const labels = ["bug", "reported-via-api", `component:${component}`];
  const q = new URLSearchParams({ template: "bug.yml", title, labels: labels.join(",") });
  const formUrl = `https://github.com/${repo}/issues/new?${q.toString()}`;
  return { form_url: formUrl, labels };
}

const day = (ctx: Ctx) => iso(ctx.now()).slice(0, 10);

/** Unauthenticated path (MCP without a bearer): validate and format only. Never files. */
export function previewBug(ctx: Ctx, body: Record<string, unknown>) {
  const { clean, removed } = redact(validateBug(body));
  const title = issueTitle(clean);
  const md = formatBody(clean, serverFacts(ctx, clean, null), removed);
  return { filed: false, reason: "not-signed-in: reports are never filed anonymously; file this one by hand", title, body: md, redacted: removed, ...manualFiling(ctx, title, clean.component as string) };
}

/** Why no filer is wired: ISSUE_FILER=0 (`disabled`) or no broker configured (`unconfigured`). */
export type FilerAbsence = "disabled" | "unconfigured";

class FilingTimeout extends Error {}
function deadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new FilingTimeout(`issue filing exceeded ${ms} ms`)), ms); })]).finally(() => clearTimeout(t));
}

export async function fileBug(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string, filer: IssueFiler | undefined, opts: { budgetMs?: number; absence?: FilerAbsence } = {}): Promise<Record<string, unknown>> {
  const { clean, removed } = redact(validateBug(body));
  const login = get<{ login: string }>(ctx.db, "SELECT login FROM people WHERE id = ?", person)?.login ?? `u${person}`;
  const d = day(ctx);
  const mine = Number(get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM bug_reports WHERE reporter = ? AND day = ? AND outcome IN ('filed','manual')", person, d)?.n ?? 0);
  if (mine >= BUG_LIMITS.perPersonPerDay) throw new ApiError("rate-limited", "bug-reports-per-person-per-day", 3600);
  const global = Number(get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM bug_reports WHERE day = ? AND outcome IN ('filed','manual')", d)?.n ?? 0);
  if (global >= BUG_LIMITS.globalPerDay) throw new ApiError("rate-limited", "bug-reports-global-per-day", 3600);
  const title = issueTitle(clean);
  const md = formatBody(clean, serverFacts(ctx, clean, login), removed);
  const component = clean.component as string;
  const id = `BUG-${randomToken(8)}`;
  const record = (outcome: string, issue: string | null) => tx(ctx.db, () => {
    const now = iso(ctx.now());
    run(ctx.db, "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, issue_url, at) VALUES (?,?,?,?,?,?,?,?,?)", id, person, d, component, clean.severity as string, title, outcome, issue, now);
    appendAudit(ctx.db, { at: now, actor: `u${person}`, op: `report.bug.${outcome}`, object: id, new_state: outcome, request_id: requestId, data: { component, severity: clean.severity, issue, redacted: removed.length } });
  });
  const manual = (reason: string, operator_step: string) => {
    record("manual", null);
    return { report: id, filed: false, reason, operator_step, title, body: md, redacted: removed, ...manualFiling(ctx, title, component) };
  };
  const lacks = () => manual("github-app-lacks-issues-write", `grant the shrincs.review GitHub App 'issues: write' on ${ctx.config.contentRepo}`);
  if (!filer) {
    if (opts.absence === "disabled") return manual("issue-filer-disabled", "the operator turned the issue filer off (ISSUE_FILER=0); file this report by hand");
    return manual("issue-filer-unconfigured", "no reporter broker is configured (BROKER_REPORTER_FUNCTION_NAME); file this report by hand");
  }
  // One hard deadline over the whole path (invoke, search, create/comment), well under CloudFront's origin timeout.
  // `done` stops a late filer result from writing a second row after the fallback has been recorded.
  let done = false;
  try {
    return await deadline((async () => {
      if (!(await filer.hasIssuesWrite())) return done ? {} : lacks();
      return await fileThrough(filer, () => done);
    })(), opts.budgetMs ?? ISSUE_FILING_BUDGET_MS);
  } catch {
    done = true;
    // Broker unreachable or refused, or GitHub said no: nothing was filed through this path, so the reporter files by hand.
    return manual("issue-filer-unavailable", "the reporter broker or GitHub did not answer; file this report by hand");
  }
  async function fileThrough(filer: IssueFiler, late: () => boolean): Promise<Record<string, unknown>> {
  const open = await filer.searchOpenBugs();
  const match = open.find((i) => i.labels.includes("bug") && i.labels.includes(`component:${component}`) && similar(i.title, title));
  if (match) {
    const plus = Number(get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM bug_reports WHERE reporter = ? AND day = ? AND outcome = 'plus-one'", person, d)?.n ?? 0);
    const same = get<{ id: string }>(ctx.db, "SELECT id FROM bug_reports WHERE reporter = ? AND issue_url = ? AND outcome = 'plus-one' AND day = ?", person, match.url, d);
    let comment: string | null = null;
    if (plus < BUG_LIMITS.plusOnePerPersonPerDay && !same) {
      const details = [`+1 from \`${login}\` (${clean.severity}, ${clean.frequency ?? "frequency unknown"}).`, "", "**Actual:** " + text((clean.actual as string).slice(0, 800))];
      if (clean.request_ids) details.push(`**Request IDs:** ${(clean.request_ids as string[]).join(", ")}`);
      if (clean.agent_model) details.push(`**Model:** ${clean.agent_model}`);
      comment = (await filer.comment(match.number, details.join("\n"))).url;
    }
    if (late()) return {};
    record("plus-one", match.url);
    return { report: id, filed: false, duplicate_of: match.url, issue_number: match.number, comment_url: comment, comment_skipped: comment ? null : "rate-limited: one +1 per issue per day, at most 10 a day", redacted: removed };
  }
  const issue = await filer.create(title, md, ["bug", "reported-via-api", `component:${component}`]);
  if (late()) return {};
  record("filed", issue.url);
  return { report: id, filed: true, issue_url: issue.url, issue_number: issue.number, title, redacted: removed };
  }
}
