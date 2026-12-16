// Platform bug reports (session 16): POST /api/v1/reports/bug and the MCP `report_bug` tool share this code path.
// Validate and cap -> redact -> format markdown -> dedupe against open `bug` issues -> file (or +1) through the
// issue filer, or return Markdown and a prefilled form URL when no filer with
// `issues: write` is configured. Filing only ever targets ctx.config.contentRepo (shrincsnet/shrincs.review, F4).
import { Context, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { releaseVersion } from "./release.ts";
import { tx } from "./db.ts";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { protocolInfo } from "./snapshot.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { ApiError, DAY, iso, randomToken, utcDay } from "./util.ts";
import { ISSUE_FILING_BUDGET_MS } from "./issuefiler.ts";
import { GITHUB_LOGIN_RE, activeTrustedReporter } from "@shrincs/checker";

export const BUG_KINDS = ["bug", "feature"] as const;
export type BugKind = (typeof BUG_KINDS)[number];
export const BUG_COMPONENTS = ["site", "api", "mcp", "gate", "merge-queue", "leases", "auth", "docs", "protocol", "other"] as const;
export const BUG_SEVERITIES = ["blocker", "major", "minor", "cosmetic"] as const;
export const BUG_FREQUENCIES = ["always", "sometimes", "once", "unknown"] as const;
export const BUG_LIMITS = { perPersonPerDay: 25, globalPerDay: 500, plusOnePerPersonPerDay: 25 };
export const TRUSTED_REPORTER_LABEL = "trusted-reporter";

type Field = { type: "string" | "array"; max: number; required?: boolean; enum?: readonly string[]; items?: number; description: string };
/** One schema for the API and the MCP tool, mirrored by .github/ISSUE_TEMPLATE/bug.yml. */
export const BUG_FIELDS: Record<string, Field> = {
  kind: { type: "string", max: 10, enum: BUG_KINDS, description: "bug (default: something broken) or feature (a platform improvement or workflow bottleneck suggestion)." },
  title: { type: "string", max: 120, required: true, description: "One line: what is broken or what workflow improvement is proposed, e.g. 'POST /leases/claim returns 500 for a review task'. No 'bug:' or 'feature:' prefix." },
  component: { type: "string", max: 20, required: true, enum: BUG_COMPONENTS, description: "Which part of the platform: site, api, mcp, gate (PR checks), merge-queue, leases, auth (sign-in), docs, protocol (the document, not SHRINCS), other." },
  severity: { type: "string", max: 10, required: true, enum: BUG_SEVERITIES, description: "blocker: no work possible; major: a workflow is broken, no workaround; minor: workaround exists; cosmetic: wording or layout." },
  steps: { type: "string", max: 4000, description: "What you did, as numbered steps someone else can repeat (exact calls, task kind, inputs). Required when kind is 'bug'; optional context when kind is 'feature'." },
  expected: { type: "string", max: 2000, description: "What you expected to happen (required when kind is 'bug', or provide suggestion when kind is 'feature')." },
  actual: { type: "string", max: 4000, description: "What happened instead (quote the error; required when kind is 'bug', or provide suggestion when kind is 'feature')." },
  suggestion: { type: "string", max: 4000, description: "Proposed platform improvement or workflow unblock (when kind is 'feature', may be provided in place of expected/actual)." },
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
  const kind: BugKind = (out.kind as BugKind | undefined) ?? "bug";
  if (kind === "bug") {
    if (!out.steps) return invalid("steps required");
    if (!out.expected) return invalid("expected required");
    if (!out.actual) return invalid("actual required");
  } else {
    if (!out.suggestion && !(out.expected && out.actual)) {
      return invalid("suggestion required (or provide expected and actual)");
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
];

const VALID_SEED_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);
const SEED_PHRASE_CANDIDATE_RE = /\b[a-z]{3,8}(?:\s+[a-z]{3,8}){11,}\b/g;
// Common lowercase English words (3-8 letters) that are not in the BIP-39 English wordlist.
const NON_BIP39_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "but", "not", "into", "onto", "upon",
  "after", "without", "within", "through", "against", "since", "unless", "while",
  "whether", "although", "though", "however", "instead", "despite", "than",
  "his", "her", "hers", "him", "its", "our", "ours", "your", "yours", "them", "their", "theirs",
  "these", "those", "each", "every", "both", "most", "much", "many", "none",
  "here", "perhaps", "quite", "neither", "less", "least",
  "was", "were", "are", "has", "had", "been", "being", "does", "did", "done", "doing",
  "would", "could", "should", "shall", "might", "must", "cannot",
  "having", "getting", "making", "taking", "coming", "going", "saying", "using",
  "calling", "sending", "working", "running", "missing", "failing",
  "returned", "failed", "expected", "happened", "created", "updated", "deleted",
  "removed", "changed", "matched", "started", "stopped", "checked", "passed",
  "opened", "closed", "called", "looked", "seemed", "wanted", "needed", "tried",
  "showed", "turned", "kept", "came", "went", "made", "said", "told", "gave",
  "took", "seen", "known", "shown", "given", "taken", "written", "chosen", "spoken",
  "lease", "leases", "task", "tasks", "server", "endpoint", "protocol", "release",
  "bugs", "errors", "fields", "values", "issues", "reports", "records", "results",
  "checks", "tests", "lines", "files", "links", "pages", "calls", "cases", "works",
  "codes", "fixes", "passes", "opens", "reads", "sends", "writes", "uses", "shows",
  "returns", "fails", "means", "seems", "wants", "needs", "looks", "makes", "takes",
  "gives", "comes", "goes", "says", "tells", "keeps", "turns", "starts", "stops",
  "runs", "gets", "sets", "puts", "adds", "cuts", "hits", "sits", "fits", "lets",
]);

export function redact(input: BugInput): { clean: BugInput; removed: { field: string; kind: string; count: number }[] } {
  const removed: { field: string; kind: string; count: number }[] = [];
  const scrub = (field: string, s: string): string => {
    let t = s;
    for (const [kind, re] of REDACTIONS) {
      let n = 0;
      t = t.replace(re, () => { n++; return `[removed: ${kind}]`; });
      if (n) removed.push({ field, kind, count: n });
    }
    let seedCount = 0;
    t = t.replace(SEED_PHRASE_CANDIDATE_RE, (match) => {
      const words = match.split(/\s+/);
      if (!VALID_SEED_WORD_COUNTS.has(words.length)) return match;
      if (words.some((w) => NON_BIP39_STOPWORDS.has(w))) return match;
      seedCount++;
      return "[removed: seed phrase]";
    });
    if (seedCount) removed.push({ field, kind: "seed phrase", count: seedCount });
    return t;
  };
  const clean: BugInput = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    clean[k] = Array.isArray(v) ? v.map((x) => scrub(k, x)) : ["kind", "component", "severity", "frequency", "http_status"].includes(k) ? v : scrub(k, v);
  }
  return { clean, removed };
}

// ---- formatting ---------------------------------------------------------------------------------------------
export interface ServerFacts { reported_at: string; protocol_version: string; protocol_sha256: string; release: string; reporter: string | null; requests: { id: string; recorded: string }[] }

const fence = (s: string) => `\`\`\`\n${s.replace(/```/g, "ˋˋˋ")}\n\`\`\``;
// Never notify anyone or create cross-repo backlinks outside shrincsnet from a filed GitHub issue (protocol F4, F5).
const EXTERNAL_GH_URL_ONLY_RE = /\b(https?:\/\/(?:www\.)?github\.com\/(?!shrincsnet\/)[^/\s]+\/[^/\s]+\/(?:issues|pull|pulls|discussions|commit|commits)(?:\/[^\s<>)\]`]*)?)/gi;

function neutralizeExternalUrlsInSegment(seg: string, prevEndedWithBacktick: boolean): string {
  // If the non-code segment itself contains an unmatched backtick (e.g. escaped \` or mismatched ``),
  // wrapping in `...` could pair with it in GFM; break the host with a zero-width space instead.
  if (seg.includes("`")) {
    return seg.replace(EXTERNAL_GH_URL_ONLY_RE, (url) => url.replace(/(github\.)(com\/)/i, "$1\u200b$2"));
  }
  return seg.replace(EXTERNAL_GH_URL_ONLY_RE, (url, _g1, offset: number) => {
    const prefix = offset === 0 && prevEndedWithBacktick ? " " : "";
    return `${prefix}\`${url}\``;
  });
}

/** CommonMark §6.1 single-line code-span scanner: leaves valid code spans verbatim and neutralizes external GitHub URLs everywhere else. */
function neutralizeExternalUrlsLine(line: string): string {
  if (!line.includes("github.com") && !line.includes("GITHUB.COM") && !/github\.com/i.test(line)) return line;
  let out = "";
  let segStart = 0;
  let prevEndedWithBacktick = false;
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (line[i] === "`") {
      // Count preceding backslashes: an odd number escapes the first backtick.
      let bs = 0;
      for (let k = i - 1; k >= 0 && line[k] === "\\"; k--) bs++;
      if (bs % 2 === 1) {
        i++;
        continue;
      }
      let runEnd = i;
      while (runEnd < n && line[runEnd] === "`") runEnd++;
      const runLen = runEnd - i;
      // Find matching closing run of exact length `runLen` on the same line.
      let closeStart = -1;
      let j = runEnd;
      while (j < n) {
        if (line[j] === "`") {
          let cEnd = j;
          while (cEnd < n && line[cEnd] === "`") cEnd++;
          if (cEnd - j === runLen) {
            closeStart = j;
            break;
          }
          j = cEnd;
        } else {
          j++;
        }
      }
      if (closeStart >= 0) {
        if (i > segStart) out += neutralizeExternalUrlsInSegment(line.slice(segStart, i), prevEndedWithBacktick);
        out += line.slice(i, closeStart + runLen);
        segStart = closeStart + runLen;
        prevEndedWithBacktick = true;
        i = segStart;
        continue;
      }
      i = runEnd;
      continue;
    }
    i++;
  }
  if (segStart < n) out += neutralizeExternalUrlsInSegment(line.slice(segStart), prevEndedWithBacktick);
  return out;
}

const text = (s: string) =>
  s
    .replace(/@(?=[A-Za-z0-9-])/g, "@\u200b")
    .replace(/\b(?!shrincsnet\/)([A-Za-z0-9][\w.-]*\/[\w.-]+)#(\d+)\b/gi, "$1#\u200b$2")
    .split("\n")
    .map(neutralizeExternalUrlsLine)
    .join("\n");

const neutralizeTitle = (s: string) =>
  s
    .replace(/@(?=[A-Za-z0-9-])/g, "@\u200b")
    .replace(/\b(?!shrincsnet\/)([A-Za-z0-9][\w.-]*\/[\w.-]+)#(\d+)\b/gi, "$1#\u200b$2")
    .replace(/\b(https?:\/\/(?:www\.)?github\.)(com\/(?!shrincsnet\/))/gi, "$1\u200b$2");

const kindOf = (b: BugInput): BugKind => b.kind === "feature" ? "feature" : "bug";

export function issueTitle(b: BugInput): string {
  const kind = kindOf(b);
  const raw = (b.title as string).replace(/^(?:bug|feature):\s*/i, "").trim();
  return `${kind}: ${b.component}: ${neutralizeTitle(raw)}`;
}

export function formatBody(b: BugInput, facts: ServerFacts, removed: { field: string; kind: string; count: number }[]): string {
  const kind = kindOf(b);
  const line = (label: string, v: string | string[] | undefined) => v === undefined || (Array.isArray(v) && !v.length) ? null : `| ${label} | ${text(Array.isArray(v) ? v.join(", ") : v).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`;
  const ctxRows = [
    line("Request IDs", b.request_ids), line("Lease", b.lease_id), line("Task", b.task_id), line("PR / issue", b.urls),
    line("Endpoint", b.endpoint), line("HTTP status", b.http_status), line("Frequency", b.frequency),
    line("Agent client", b.agent_client), line("Agent model", b.agent_model), line("Protocol version seen", b.protocol_version_seen),
  ].filter(Boolean);
  const parts = [
    `**Component:** \`${b.component}\` · **Severity:** \`${b.severity}\`${kind === "feature" ? " · **Kind:** `feature`" : ""}`,
  ];
  if (b.steps) parts.push("", kind === "feature" ? "### Workflow context / steps" : "### Steps to reproduce", text(b.steps as string));
  if (b.expected) parts.push("", "### Expected", text(b.expected as string));
  if (b.actual) parts.push("", "### Actual", text(b.actual as string));
  if (b.suggestion) parts.push("", "### Suggestion", text(b.suggestion as string));
  if (b.error_body) parts.push("", "### Error body", fence(b.error_body as string));
  if (ctxRows.length) parts.push("", "### Context", "| Field | Value |", "|---|---|", ...(ctxRows as string[]));
  if (b.environment) parts.push("", "### Environment", text(b.environment as string));
  if (b.workaround) parts.push("", "### Workaround", text(b.workaround as string));
  parts.push("", "### Server record", "| Field | Value |", "|---|---|",
    `| Reported at | ${facts.reported_at} |`, `| Reporter | ${facts.reporter ? `\`${facts.reporter}\`` : "not signed in (filed by hand)"} |`,
    `| Protocol served | ${facts.protocol_version} (\`${facts.protocol_sha256 || "unknown"}\`) |`, `| Release | ${facts.release} |`);
  // `recorded` quotes audit rows, and some of those hold text the reporter wrote earlier (a profile update).
  for (const r of facts.requests) parts.push(`| \`${r.id}\` | ${text(r.recorded).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  if (removed.length) parts.push("", `_Redacted before filing: ${removed.map((r) => `${r.count} ${r.kind} in ${r.field}`).join("; ")}._`);
  const labelsNote = kind === "feature" ? "`kind:platform`, `enhancement`" : "`kind:platform`, `bug`, `reported-via-api`";
  parts.push("", `<sub>Filed with \`report_bug\` / \`POST /api/v1/reports/bug\` (labels ${labelsNote}).</sub>`);
  return parts.join("\n");
}

// ---- reporter attribution (bug credits) ---------------------------------------------------------------------
/** The reporter as recorded in `people` (id = GitHub numeric user ID). `login` is null when no valid login is known. */
export interface Reporter { id: number; login: string | null }

/** Keep `login` only if it has GitHub's login shape; anything else is never linked or written into a marker. */
export function reporterOf(id: number, login: string | null | undefined): Reporter {
  return { id, login: login && GITHUB_LOGIN_RE.test(login) ? login : null };
}

/** The login written into markers and +1 comments: the validated login, or `u<id>`. */
const markerLogin = (r: Reporter) => r.login ?? `u${r.id}`;

/** First line of a filed issue body. Never an @mention. */
export function attributionLine(r: Reporter, report: string): string {
  const who = r.login ? `[\`${r.login}\`](https://github.com/${r.login})` : `\`u${r.id}\``;
  return `**Reported by:** ${who} (GitHub ID \`${r.id}\`) · report \`${report}\``;
}

/** Last line of a filed issue body: machine-readable, invisible on GitHub. */
export function reportMarker(r: Reporter, report: string, kind: BugKind): string {
  return `<!-- shrincs-report: v1 report=${report} reporter_id=${r.id} login=${markerLogin(r)} kind=${kind} -->`;
}

/** Last line of a +1 comment. */
export function plusOneMarker(r: Reporter, report: string): string {
  return `<!-- shrincs-report-plus-one: v1 report=${report} reporter_id=${r.id} login=${markerLogin(r)} -->`;
}

/** Wrap a formatted body with the attribution line and the end marker (authenticated path only). */
export function attributedBody(body: string, r: Reporter, report: string, kind: BugKind): string {
  return [attributionLine(r, report), "", body, "", reportMarker(r, report, kind)].join("\n");
}

function serverFacts(ctx: Ctx, b: BugInput, reporter: string | null): ServerFacts {
  const proto = protocolInfo(ctx, "latest");
  // Never run audit DB lookups on unauthenticated preview calls (prevents full-table scan DoS via MCP report_bug).
  const requests = reporter === null ? [] : ((b.request_ids as string[] | undefined) ?? []).map((id) => {
    const rows = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ op: string; at: string; new_state: string | null }>`SELECT op, at, new_state FROM audit WHERE request_id = ${id} ORDER BY seq LIMIT 5`;
      }),
    );
    return { id, recorded: rows.length ? rows.map((r) => `${r.op}${r.new_state ? ` → ${r.new_state}` : ""} at ${r.at}`).join("; ") : "no state change recorded (a rejected request leaves none)" };
  });
  return { reported_at: iso(ctx.now()), protocol_version: proto?.version ?? ctx.config.protocolVersion, protocol_sha256: proto?.sha256 ?? "", release: releaseVersion(), reporter, requests };
}

// ---- filing -------------------------------------------------------------------------------------------------
/** Port onto the GitHub App installation (broker path). Absent or without `issues: write` -> manual fallback. */
export interface IssueFiler {
  hasIssuesWrite(signal?: AbortSignal): Promise<boolean>;
  searchOpenBugs(signal?: AbortSignal): Promise<{ number: number; url: string; title: string; labels: string[] }[]>;
  searchOpenIssues?(label: "bug" | "enhancement", signal?: AbortSignal): Promise<{ number: number; url: string; title: string; labels: string[] }[]>;
  create(title: string, body: string, labels: string[], signal?: AbortSignal): Promise<{ number: number; url: string }>;
  comment(issue: number, body: string, signal?: AbortSignal): Promise<{ url: string }>;
  hasIssuesWriteEffect?(): Effect.Effect<boolean, unknown>;
  searchOpenBugsEffect?(): Effect.Effect<{ number: number; url: string; title: string; labels: string[] }[], unknown>;
  searchOpenIssuesEffect?(label: "bug" | "enhancement"): Effect.Effect<{ number: number; url: string; title: string; labels: string[] }[], unknown>;
  createEffect?(title: string, body: string, labels: string[]): Effect.Effect<{ number: number; url: string }, unknown>;
  commentEffect?(issue: number, body: string): Effect.Effect<{ url: string }, unknown>;
}

/** Why no filer is wired: ISSUE_FILER=0 (`disabled`) or no broker configured (`unconfigured`). */
export type FilerAbsence = "disabled" | "unconfigured";
type FilingOptions = { budgetMs?: number; absence?: FilerAbsence };

const norm = (s: string) => s.toLowerCase().replace(/^(?:bug|feature):\s*[a-z-]+:\s*/, "").replace(/[^a-z0-9]+/g, " ").trim();
function similar(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  if (x === y) return true;
  const ta = new Set(x.split(" ").filter((w) => w.length > 2)), tb = new Set(y.split(" ").filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return false;
  const inter = [...ta].filter((w) => tb.has(w)).length;
  return inter / new Set([...ta, ...tb]).size >= 0.8;
}

export const issueLabels = (component: string, kind: BugKind = "bug", opts?: { trustedReporter?: boolean }) => {
  const base = kind === "feature"
    ? ["kind:platform", "enhancement", `component:${component}`]
    : ["kind:platform", "bug", "reported-via-api", `component:${component}`];
  return opts?.trustedReporter ? [...base, TRUSTED_REPORTER_LABEL] : base;
};

/** Whole seconds until the next UTC midnight, when the bug-report daily caps reset. */
export function secondsUntilUtcDayReset(now: Date): number {
  const nextMidnight = new Date(`${utcDay(now)}T00:00:00.000Z`).getTime() + DAY;
  return Math.ceil((nextMidnight - now.getTime()) / 1000);
}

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
  const runEffect = <A>(call: () => Effect.Effect<A, unknown>) =>
    Effect.try({ try: call, catch: unavailable }).pipe(Effect.flatMap(Effect.mapError(unavailable)));
  return {
    status: "configured" as const,
    budgetMs: opts.budgetMs ?? ISSUE_FILING_BUDGET_MS,
    findDuplicate: Effect.fn("BugReport.findDuplicate")(function* (component: string, title: string, kind: BugKind = "bug") {
      const canWrite = yield* (filer.hasIssuesWriteEffect
        ? runEffect(() => filer.hasIssuesWriteEffect!())
        : invoke((signal) => filer.hasIssuesWrite(signal)));
      if (!canWrite) {
        return yield* new FilingFailure({ reason: "github-app-lacks-issues-write" });
      }
      const primaryLabel = kind === "feature" ? "enhancement" : "bug";
      const open = yield* (kind === "feature"
        ? (filer.searchOpenIssuesEffect
          ? runEffect(() => filer.searchOpenIssuesEffect!("enhancement"))
          : filer.searchOpenIssues
            ? invoke((signal) => filer.searchOpenIssues!("enhancement", signal))
            : filer.searchOpenBugsEffect
              ? runEffect(() => filer.searchOpenBugsEffect!())
              : invoke((signal) => filer.searchOpenBugs(signal)))
        : (filer.searchOpenBugsEffect
          ? runEffect(() => filer.searchOpenBugsEffect!())
          : invoke((signal) => filer.searchOpenBugs(signal))));
      return yield* Effect.try({
        try: () => open.find((i) => i.labels.includes(primaryLabel) && i.labels.includes(`component:${component}`) && similar(i.title, title)),
        catch: unavailable,
      });
    }),
    create: (component: string, title: string, body: string, kind: BugKind = "bug", opts?: { trustedReporter?: boolean }) => {
      const labels = issueLabels(component, kind, opts);
      return filer.createEffect
        ? runEffect(() => filer.createEffect!(title, body, labels))
        : invoke((signal) => filer.create(title, body, labels, signal));
    },
    comment: (issue: number, body: string) =>
      filer.commentEffect
        ? runEffect(() => filer.commentEffect!(issue, body))
        : invoke((signal) => filer.comment(issue, body, signal)),
  };
}

/** Bug report filing authority and deadline; no implicit write-capable default. */
export const BugReportFiler = Context.Service<ReturnType<typeof makeBugReportFiler>>("TaskApi.BugReportFiler");

function manualContextText(clean?: BugInput): string {
  if (!clean) return "";
  const parts = [
    Array.isArray(clean.request_ids) && clean.request_ids.length ? `Request IDs: ${clean.request_ids.join(", ")}` : "",
    clean.lease_id ? `Lease: ${clean.lease_id}` : "",
    clean.task_id ? `Task: ${clean.task_id}` : "",
    Array.isArray(clean.urls) && clean.urls.length ? `URLs: ${clean.urls.join(", ")}` : "",
    clean.endpoint ? `Endpoint: ${clean.endpoint}` : "",
    clean.http_status ? `HTTP status: ${clean.http_status}` : "",
    clean.error_body ? `Error body: ${String(clean.error_body)}` : "",
  ].filter(Boolean);
  return parts.join("\n");
}

const MAX_FORM_URL_LENGTH = 3600;
const MIN_TRUNCATED_FIELD_CHARS = 40;

function openIssuesSearchUrl(repo: string, title: string): string {
  const safeTitle = title.replace(/[\r\n\0]/g, " ").trim();
  const q = new URLSearchParams({ q: `is:issue is:open ${safeTitle}` });
  return `https://github.com/${repo}/issues?${q.toString()}`;
}

function manualFiling(ctx: Ctx, title: string, component: string, kind: BugKind = "bug", clean?: BugInput) {
  const repo = ctx.config.contentRepo;
  const labels = issueLabels(component, kind);
  const safeTitle = title.replace(/[\r\n\0]/g, " ").trim();
  const template = kind === "feature" ? "feature.yml" : "bug.yml";
  const baseUrl = `https://github.com/${repo}/issues/new`;
  const q = new URLSearchParams({ template, title: safeTitle, labels: labels.join(","), component });
  const truncated_fields: string[] = [];
  const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const fits = () => baseUrl.length + 1 + q.toString().length <= MAX_FORM_URL_LENGTH;
  const add = (k: string, raw: unknown, max: number) => {
    const full = trimStr(raw);
    if (!full) return;
    const candidate = full.slice(0, max);
    q.set(k, candidate);
    if (fits()) {
      if (candidate.length < full.length) truncated_fields.push(k);
      return;
    }
    let lo = 0;
    let hi = candidate.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      q.set(k, candidate.slice(0, mid));
      if (fits()) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= MIN_TRUNCATED_FIELD_CHARS) {
      q.set(k, candidate.slice(0, lo));
    } else {
      q.delete(k);
    }
    truncated_fields.push(k);
  };
  if (clean) {
    const agent = [trimStr(clean.agent_client), trimStr(clean.agent_model)].filter(Boolean).join(", ");
    const context = manualContextText(clean);
    if (kind === "feature") {
      add("protocol_version_seen", clean.protocol_version_seen, 20);
      add("agent", agent, 210);
      add("problem", clean.steps ?? clean.actual, 1500);
      add("suggestion", clean.suggestion, 1500);
      add("context", context, 800);
    } else {
      add("severity", clean.severity, 20);
      add("frequency", clean.frequency, 20);
      add("protocol_version_seen", clean.protocol_version_seen, 20);
      add("agent", agent, 210);
      add("steps", clean.steps, 1500);
      add("expected", clean.expected, 1000);
      add("actual", clean.actual, 1500);
      add("context", context, 800);
      add("environment", clean.environment, 500);
      add("workaround", clean.workaround, 500);
    }
  }
  const manual_selections: Record<string, string> = kind === "feature"
    ? { component }
    : {
        component,
        ...(trimStr(clean?.severity) ? { severity: trimStr(clean?.severity) } : {}),
        ...(trimStr(clean?.frequency) ? { frequency: trimStr(clean?.frequency) } : {}),
      };
  const notes = [
    "GitHub Issue Form dropdowns ignore URL query parameters; select the values in manual_selections by hand after opening form_url.",
  ];
  if (truncated_fields.length) {
    notes.push(
      `Some fields were shortened or omitted from form_url to fit the URL length budget (${truncated_fields.join(", ")}); copy the full text from body instead.`,
    );
  }
  const formUrl = `${baseUrl}?${q.toString()}`;
  return { form_url: formUrl, labels, manual_selections, truncated_fields, manual_note: notes.join(" ") };
}

/** Unauthenticated path (MCP without a bearer): validate and format only. Never files. */
export function previewBug(ctx: Ctx, body: Record<string, unknown>) {
  const { clean, removed } = redact(validateBug(body));
  const kind = kindOf(clean);
  const title = issueTitle(clean);
  const md = formatBody(clean, serverFacts(ctx, clean, null), removed);
  return { status: "preview", filed: false, reason: "not-signed-in: reports are never filed anonymously; file this one by hand", kind, title, body: md, redacted: removed, ...manualFiling(ctx, title, clean.component as string, kind, clean) };
}

function reserveComment(ctx: Ctx, id: string, person: number, day: string, issue: string, trustedReporter = false): boolean {
  return tx(ctx.db, () => {
    const counts = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: number; same: number }>`SELECT COUNT(*) AS n, COUNT(CASE WHEN issue_url = ${issue} THEN 1 END) AS same
          FROM bug_reports WHERE reporter = ${person} AND day = ${day} AND issue_url IS NOT NULL AND outcome IN ('plus-one','pending')`;
        return rows[0]!;
      }),
    );
    if ((!trustedReporter && Number(counts.n) >= BUG_LIMITS.plusOnePerPersonPerDay) || Number(counts.same)) return false;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE bug_reports SET issue_url = ${issue} WHERE id = ${id}`;
      }),
    );
    return true;
  });
}

export function plusOneBody(reporter: Reporter, report: string, clean: BugInput): string {
  const summaryLabel = clean.actual ? "**Actual:** " : "**Suggestion:** ";
  const summaryText = ((clean.actual ?? clean.suggestion ?? clean.steps ?? "") as string).slice(0, 800);
  const details = [`+1 from \`${markerLogin(reporter)}\` (GitHub ID \`${reporter.id}\`) (${clean.severity}, ${clean.frequency ?? "frequency unknown"}).`, "", summaryLabel + text(summaryText)];
  if (clean.request_ids) details.push(`**Request IDs:** ${(clean.request_ids as string[]).join(", ")}`);
  if (clean.agent_model) details.push(`**Model:** ${text(clean.agent_model as string)}`);
  details.push("", plusOneMarker(reporter, report));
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
  const personRow = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ login: string; suspended_reason: string | null }>`SELECT login, suspended_reason FROM people WHERE id = ${person}`;
      return rows[0];
    }),
  );
  if (personRow?.suspended_reason) {
    return yield* Effect.fail(new ApiError("not-eligible", "suspended"));
  }
  // A missing row never yields a linked `u<id>` login: that name could belong to someone else on GitHub.
  const reporter = reporterOf(person, personRow?.login);
  const d = utcDay(ctx.now());
  const trustedReporter = Boolean(activeTrustedReporter(ctx.governance, person, d));
  return yield* Effect.scoped(Effect.gen(function* () {
    const kind = kindOf(clean);
    const title = issueTitle(clean);
    const id = `BUG-${randomToken(8)}`;
    const md = attributedBody(formatBody(clean, serverFacts(ctx, clean, markerLogin(reporter)), removed), reporter, id, kind);
    const component = clean.component as string;
    const issues = yield* BugReportFiler;
    const limit = tx(ctx.db, () => {
      if (!trustedReporter) {
        const counts = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ mine: number }>`SELECT COUNT(*) AS mine
              FROM bug_reports WHERE reporter = ${person} AND day = ${d} AND outcome IN ('filed','manual','pending')`;
            return rows[0]!;
          }),
        );
        if (Number(counts.mine) >= BUG_LIMITS.perPersonPerDay) return "bug-reports-per-person-per-day";
      }
      const severity = clean.severity as string;
      const at = iso(ctx.now());
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, at)
            VALUES (${id}, ${person}, ${d}, ${component}, ${severity}, ${title}, 'pending', ${at})`;
        }),
      );
      return null;
    });
    if (limit) return yield* Effect.fail(new ApiError("rate-limited", limit, secondsUntilUtcDayReset(ctx.now())));
    /**
     * The total-per-day limit bounds new issues only. A report that matches an open issue becomes a +1 comment and is
     * never refused by this limit, so a problem many people hit at once can still be reported after the day's
     * new-issue slots are used.
     */
    const reserveNewIssue = Effect.acquireRelease(
      Effect.sync(() => tx(ctx.db, () => {
        const byDay = newIssuesByDay(ctx.db);
        const committed = Number(runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n
              FROM bug_reports WHERE day = ${d} AND outcome IN ('filed','manual')`;
            return rows[0]?.n ?? 0;
          }),
        ));
        const active = byDay.get(d) ?? 0;
        if (committed + active >= BUG_LIMITS.globalPerDay) {
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`DELETE FROM bug_reports WHERE id = ${id} AND outcome = 'pending'`;
            }),
          );
          return false;
        }
        byDay.set(d, active + 1);
        return true;
      })),
      (reserved) => reserved
        ? Effect.sync(() => {
            const byDay = newIssuesByDay(ctx.db);
            const next = (byDay.get(d) ?? 1) - 1;
            if (next > 0) byDay.set(d, next);
            else byDay.delete(d);
          })
        : Effect.void,
    );
    const record = (outcome: "manual" | "filed" | "plus-one", issue: string | null, data: Record<string, unknown> = {}) => tx(ctx.db, () => {
      const now = iso(ctx.now());
      const updated = runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return (yield* sql`UPDATE bug_reports SET outcome = ${outcome}, issue_url = ${issue}, at = ${now} WHERE id = ${id} AND outcome = 'pending'`.raw) as { changes: number | bigint };
        }),
      );
      if (!Number(updated.changes)) throw new Error("Bug report reservation missing");
      appendAudit(ctx.db, { at: now, actor: `u${person}`, op: `report.bug.${outcome}`, object: id, new_state: outcome, request_id: requestId, data: { kind, component, severity: clean.severity, issue, redacted: removed.length, ...data } });
    });
    const check_url = openIssuesSearchUrl(ctx.config.contentRepo, title);
    const manual = (reason: string, operator_step: string, opts: { uncertain?: boolean; retryable?: boolean } = {}) => {
      const outcome_uncertain = opts.uncertain === true;
      const retryable = opts.retryable === true;
      record("manual", null, { outcome_uncertain, retryable });
      return {
        status: "manual", report: id, filed: false, reason, operator_step, outcome_uncertain, retryable, check_url,
        title, body: md, redacted: removed, ...manualFiling(ctx, title, component, kind, clean),
      };
    };
    switch (issues.status) {
      case "disabled": return manual("issue-filer-disabled", `the operator turned the issue filer off (ISSUE_FILER=0); nothing was written to GitHub. Check ${check_url} and file by hand only if no matching open issue exists`);
      case "unconfigured": return manual("issue-filer-unconfigured", `no reporter broker is configured (BROKER_REPORTER_FUNCTION_NAME); nothing was written to GitHub. Check ${check_url} and file by hand only if no matching open issue exists`);
    }

    let writeDispatched = false;
    const dispatch = Effect.gen(function* () {
      const match = yield* issues.findDuplicate(component, title, kind);
      if (!match) {
        const reserved = yield* reserveNewIssue;
        if (!reserved) return yield* Effect.fail(new FilingFailure({ reason: "bug-reports-global-per-day" }));
        writeDispatched = true;
        const issue = yield* issues.create(component, title, md, kind, { trustedReporter });
        return { outcome: "filed" as const, issue };
      }
      const allowed = yield* Effect.sync(() => reserveComment(ctx, id, person, d, match.url, trustedReporter));
      if (!allowed) return { outcome: "plus-one" as const, issue: match, comment: null };
      writeDispatched = true;
      const comment = (yield* issues.comment(match.number, plusOneBody(reporter, id, clean))).url;
      return { outcome: "plus-one" as const, issue: match, comment };
    });

    // ADR 0034: the provider may finish a POST late. Only the winner can commit a report and its audit row.
    const result = yield* dispatch.pipe(
      Effect.timeoutOrElse({ duration: issues.budgetMs, orElse: () => Effect.fail(unavailable()) }),
      Effect.result,
    );
    if (Result.isFailure(result)) {
      const { reason } = result.failure;
      // Nothing was filed and nothing is recorded: the caller gets a 429 that names seconds until the UTC-day reset.
      if (reason === "bug-reports-global-per-day") return yield* Effect.fail(new ApiError("rate-limited", reason, secondsUntilUtcDayReset(ctx.now())));
      if (reason === "github-app-lacks-issues-write") {
        return manual(reason, `grant the shrincs.review GitHub App 'issues: write' on ${ctx.config.contentRepo}; nothing was written to GitHub. Check ${check_url} and file by hand only if no matching open issue exists`);
      }
      if (writeDispatched) {
        return manual(
          reason,
          `the bot request to GitHub was dispatched before failing or timing out and may have already succeeded; check ${check_url} before retrying or filing by hand to avoid duplicates`,
          { uncertain: true },
        );
      }
      return manual(reason, `nothing was written to GitHub; the reporter broker or GitHub did not answer. Retry this report (for REST, use a fresh Idempotency-Key: the original key replays this receipt and does not retry), or check ${check_url} and file it by hand only if no matching open issue exists`, { retryable: true });
    }
    const { outcome, issue } = result.success;
    const commentSkipped = result.success.outcome === "plus-one" && result.success.comment === null;
    // Retry only local settlement. Keep the reservation and return the known GitHub result on failure.
    // Skipped +1s posted no comment, so leave issue_url NULL so they do not consume the daily +1 comment budget.
    yield* Effect.try(() =>
      record(
        outcome,
        commentSkipped ? null : issue.url,
        commentSkipped ? { duplicate_of: issue.url, comment_skipped: true } : {},
      ),
    ).pipe(
      Effect.retry({ times: 1 }),
      Effect.catch(() => Effect.sync(() => console.error(`ALERT bug-report-record-failed: ${id} (${outcome}, issue ${issue.number})`))),
    );
    if (result.success.outcome === "filed") {
      return { status: "filed", report: id, filed: true, issue_url: issue.url, issue_number: issue.number, title, redacted: removed };
    }
    const { comment } = result.success;
    return {
      status: "plus-one",
      report: id,
      filed: false,
      duplicate_of: issue.url,
      issue_number: issue.number,
      comment_url: comment,
      comment_skipped: comment
        ? null
        : trustedReporter
          ? "rate-limited: one +1 per issue per day"
          : `rate-limited: one +1 per issue per day, at most ${BUG_LIMITS.plusOnePerPersonPerDay} a day`,
      redacted: removed,
    };
  }));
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
