// `auto-reviewer` Lambda (ADR 0035). Invoked asynchronously by the API with one AutoReviewJob. It fetches the cited
// excerpts from GitHub raw at the pinned commits (checking each path and line range exists), asks the model panel
// through the orchestrator's Bedrock provider (Converse, NO tools), validates each strict JSON output (one retry per
// model), merges the votes (checker mergePanelVotes) and reports the result to the API over the HMAC
// /internal/events path. Budget: the worst-case cost of every call, plus the worst case of calls still in flight, is
// checked against the item's remaining budget BEFORE the call; the API already reserved the item against the day and
// month caps.
//
// Panel (owner decision 2026-12-14, cheapest first): the first `quorum` members review in parallel. If they agree,
// that is the result and the remaining members are never called. Otherwise the next member is asked, one at a time,
// until a strict majority of at least `quorum` voters exists. A single-member panel behaves exactly as before.
import {
  AUTO_REVIEW_SYSTEM, RETRY_NOTE, buildAutoReviewPrompt, mergePanelVotes, panelUnanimous, parseAutoReviewOutput, shortModelName,
  type AutoReviewJob, type AutoReviewOutput, type AutoReviewVote, type CitationExcerpt, type CitationRef,
} from "@shrincs/checker";
import { Cache, Duration, Effect, Ref, Result, Schedule } from "effect";
import { actualMicros, isRetryableBedrockThrottle, rejectedBeforeInference, uncertainMicros, worstCaseMicros, type ModelProvider, type ModelRequest } from "../orchestrator/providers.ts";
import type { Price } from "../orchestrator/policy.ts";
import { extractPdfTextFromString, extractPdfTextFromStringAsync, isPdfPath, looksLikeRawPdfText } from "./pdf.ts";

export interface PanelMember {
  provider: ModelProvider;
  price: Price | undefined;
  /** Output cap for this model (reasoning models spend part of it thinking). Default: deps.maxOutputTokens. */
  maxOutputTokens?: number;
}

export interface AutoReviewerDeps {
  /** Single model (the original path). Ignored when `panel` is set. */
  provider?: ModelProvider;
  price?: Price | undefined;
  /** Models in call order, cheapest first. */
  panel?: PanelMember[];
  /** Voters that must agree (default 2, capped at the panel size). */
  quorum?: number;
  /** Fetch a URL's text; null on 404. */
  fetchText(url: string): Promise<string | null>;
  /** POST the event to /internal/events (HMAC). */
  report(ev: Record<string, unknown>): Promise<void>;
  log?: (line: string) => void;
  overheadTokens?: number;
  maxOutputTokens?: number;
  /** Per-call deadline for one provider completion (including bounded transient retries). Default: 120 s. */
  callTimeoutMs?: number;
}

/** Error prefix for a call the provider refused before inference; the API's retry resets such jobs' spend to zero. */
export const MODEL_CALL_REJECTED = "model call rejected before inference (nothing billed)";

const MAX_EXCERPT_LINES = 400;
const MAX_EXCERPT_BYTES = 40_000;
export const MAX_TOTAL_EXCERPT_BYTES = 120_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** Bounded jittered backoff for transient Bedrock throttles/5xx/network errors: up to two retries after the first attempt. */
const THROTTLE_RETRY_SCHEDULE = Schedule.exponential(Duration.millis(500)).pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 2 }),
);
const SAFE_ERR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_ERR_CODE = /^[A-Z0-9_]{2,32}$/;

interface BudgetState {
  spent: number;
  inFlight: number;
  calls: number;
}

interface ProviderCallFailure {
  providerError: unknown;
  retryable: boolean;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n... [truncated]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const target = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes;
  const buf = Buffer.from(text, "utf8");
  let end = target;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  const cut = buf.subarray(0, end).toString("utf8");
  return maxBytes > suffixBytes ? cut + suffix : cut;
}

/** Dynamically trim per-excerpt budgets so total cited bytes never exceed `maxTotalBytes` (SEC-35). */
export function capTotalExcerptBytes(excerpts: CitationExcerpt[], maxTotalBytes = MAX_TOTAL_EXCERPT_BYTES): CitationExcerpt[] {
  const sizes = excerpts.map((e) => (e.found ? Buffer.byteLength(e.text, "utf8") : 0));
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxTotalBytes) return excerpts;

  const foundIndices = excerpts.map((_, i) => i).filter((i) => excerpts[i]!.found && sizes[i]! > 0);
  if (foundIndices.length === 0) return excerpts;
  const sorted = [...foundIndices].sort((a, b) => sizes[a]! - sizes[b]!);
  let remaining = maxTotalBytes;
  let fairCap = 0;
  for (let k = 0; k < sorted.length; k++) {
    const share = Math.floor(remaining / (sorted.length - k));
    const sz = sizes[sorted[k]!]!;
    if (sz <= share) {
      remaining -= sz;
    } else {
      fairCap = share;
      break;
    }
  }
  return excerpts.map((e, i) => {
    if (!e.found || sizes[i]! <= fairCap) return e;
    return { ...e, text: truncateUtf8(e.text, fairCap) };
  });
}

/** A PDF excerpt is page-addressed and may be far longer than a source excerpt (#43896). */
function isPdfExcerpt(e: CitationExcerpt): boolean {
  return e.found && (isPdfPath(e.path) || /^(?:--- Page \d+ ---|\[PDF )/.test(e.text));
}

/**
 * Source excerpts share MAX_TOTAL_EXCERPT_BYTES (SEC-35). PDF excerpts share what the item's budget leaves for the
 * opening round, up to MAX_PDF_EXCERPT_BYTES and never less than the rest of the source allowance, so a whole cited
 * PDF still reaches the panel when it is affordable (#43896).
 */
export function capExcerptsToBudget(job: AutoReviewJob, all: CitationExcerpt[], opening: { price: Price | undefined; worst: (user: string) => number }[]): CitationExcerpt[] {
  const size = (list: CitationExcerpt[]) => list.reduce((n, e) => n + (e.found ? Buffer.byteLength(e.text, "utf8") : 0), 0);
  const source = capTotalExcerptBytes(all.filter((e) => !isPdfExcerpt(e)));
  const pdfs = all.filter(isPdfExcerpt);
  if (pdfs.length === 0) return source;
  const merge = (pdf: CitationExcerpt[]) => {
    let s = 0;
    let d = 0;
    return all.map((e) => (isPdfExcerpt(e) ? pdf[d++]! : source[s++]!));
  };
  const withoutPdfText = buildUserPrompt(job, merge(pdfs.map((e) => ({ ...e, text: "" }))));
  const free = job.budget_micros - opening.reduce((n, m) => n + m.worst(withoutPdfText), 0);
  const perByte = opening.reduce((n, { price: p }) => n + (p ? Math.max(p.input, p.cache_read, p.cache_write) : 0), 0);
  const affordable = perByte > 0 ? Math.floor(free / perByte) : 0;
  const cap = Math.max(MAX_TOTAL_EXCERPT_BYTES - size(source), Math.min(affordable, MAX_PDF_EXCERPT_BYTES));
  return merge(capTotalExcerptBytes(pdfs, cap));
}


/**
 * Static prefix sent in Converse's `system` field. Moving the (static) severity policy here keeps the cacheable prefix
 * above Bedrock's prompt-cache minimum (512 tokens for Claude, 1,024 for Ergo) without duplicating it in the user turn.
 */
export function buildStaticSystemPrompt(severityPolicy: string): string {
  const policy = severityPolicy.trim();
  return policy ? `${AUTO_REVIEW_SYSTEM}\n\n## Severity policy\n${policy}` : AUTO_REVIEW_SYSTEM;
}

/** User turn with the static severity-policy section removed (it now lives in the cached system prefix). */
export function buildUserPrompt(job: AutoReviewJob, excerpts: CitationExcerpt[]): string {
  const full = buildAutoReviewPrompt(job, excerpts);
  if (!job.severity_policy.trim()) return full;
  const marker = `## Severity policy\n${job.severity_policy}\n`;
  const at = full.indexOf(marker);
  if (at < 0) return full;
  return full.slice(0, at) + full.slice(at + marker.length);
}

function findingNumber(id: string): number | undefined {
  const match = /^FND-(\d+)$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

/**
 * The API rejects a result whose `duplicate_of` is not an earlier finding (production 2026-12-17: 20 failed jobs in
 * 24h after the whole panel already ran). Catch it at the model-output boundary so the model gets its one retry
 * instead of the job failing after all calls are paid for.
 */
export function duplicateReferenceError(job: Pick<AutoReviewJob, "kind" | "object">, output: AutoReviewOutput): string | null {
  if (job.kind !== "finding" || output.verdict !== "duplicate" || !output.duplicate_of) return null;
  const own = findingNumber(job.object);
  const target = findingNumber(output.duplicate_of);
  if (own !== undefined && target !== undefined && target >= own) {
    return `duplicate_of ${output.duplicate_of} is not earlier than ${job.object}`;
  }
  return null;
}

export type OutputRecovery = "direct" | "fenced" | "embedded" | "repaired" | "none";

export type ModelParseResult =
  | { ok: true; value: AutoReviewOutput; recovery: OutputRecovery }
  | { ok: false; error: string; recovery: OutputRecovery };

/** All balanced `{...}` substrings, in closing order (outer objects after their nested children). */
function findBalancedJsonObjects(text: string): string[] {
  const out: string[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push(i);
    } else if (ch === "}" && stack.length > 0) {
      const start = stack.pop()!;
      out.push(text.slice(start, i + 1));
    }
  }
  return out;
}

/**
 * Repair common model JSON defects without changing the schema or inventing fields: literal control characters inside
 * strings (raw newlines/tabs are the usual culprit) and trailing commas before `}` / `]`.
 */
export function repairJsonSyntax(text: string): { text: string; changed: boolean } {
  let out = "";
  let inString = false;
  let escaped = false;
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        changed = true;
        if (ch === "\n") out += "\\n";
        else if (ch === "\r") out += "\\r";
        else if (ch === "\t") out += "\\t";
        else if (ch === "\b") out += "\\b";
        else if (ch === "\f") out += "\\f";
        else out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") {
        changed = true;
        continue;
      }
    }
    out += ch;
  }
  return { text: out, changed };
}

/**
 * Parse a model answer tolerating prose around the JSON object, markdown fences and the minor syntax defects above,
 * while still validating the exact strict schema through `parseAutoReviewOutput`. Valid outputs recovered from prose
 * or repair avoid a second full-context model call (the expensive retry path).
 */
export function parseModelReviewOutput(
  text: string,
  kind: AutoReviewJob["kind"],
  citations: CitationRef[],
  panelSize = 0,
): ModelParseResult {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  const candidates: Array<{ text: string; origin: OutputRecovery }> = [];
  const seen = new Set<string>();
  const add = (candidate: string, origin: OutputRecovery) => {
    const c = candidate.trim();
    if (!c || seen.has(c)) return;
    seen.add(c);
    candidates.push({ text: c, origin });
  };
  if (trimmed) add(trimmed, "direct");
  for (const match of trimmed.matchAll(/```[^\S\r\n]*(?:json)?[^\S\r\n]*\r?\n?([\s\S]*?)```/gi)) {
    add(match[1] ?? "", "fenced");
  }
  for (const obj of findBalancedJsonObjects(trimmed).reverse()) add(obj, "embedded");
  let bestError: string | undefined;
  for (const candidate of candidates) {
    const direct = parseAutoReviewOutput(candidate.text, kind, citations, panelSize);
    if (direct.ok) return { ...direct, recovery: candidate.origin };
    if (direct.error !== "not JSON" && bestError === undefined) bestError = direct.error;
    const repaired = repairJsonSyntax(candidate.text);
    if (repaired.changed) {
      const fixed = parseAutoReviewOutput(repaired.text, kind, citations, panelSize);
      if (fixed.ok) return { ...fixed, recovery: "repaired" };
      if (fixed.error !== "not JSON" && bestError === undefined) bestError = fixed.error;
    }
  }
  return { ok: false, error: bestError ?? "not JSON", recovery: "none" };
}

function normalizeLineRange(lines: string | undefined): string {
  if (!lines) return "";
  const compact = lines.replace(/[\u2013\u2014]/g, "-").trim().replace(/\s+/g, "").replace(/L(?=\d)/gi, "");
  const m = /^(\d+)(?:-(\d+))?$/.exec(compact);
  if (!m) return compact;
  const a = Number(m[1]);
  const b = Number(m[2] ?? m[1]);
  return a === b ? `${a}` : `${a}-${b}`;
}

/** Bounded classified error label without raw SDK `e.message` (prevents AWS Account ID / ARN leaks to public audit). */
export function classifyProviderError(e: unknown): string {
  if (!e || typeof e !== "object") return "Error";
  const obj = e as { name?: unknown; code?: unknown; $fault?: unknown; $metadata?: { httpStatusCode?: unknown }; constructor?: { name?: unknown } };
  let name = typeof obj.name === "string" && SAFE_ERR_NAME.test(obj.name) ? obj.name : "Error";
  if (name === "Error" && typeof obj.constructor?.name === "string" && obj.constructor.name !== "Error" && SAFE_ERR_NAME.test(obj.constructor.name)) {
    name = obj.constructor.name;
  }
  const qualifiers: string[] = [];
  const status = obj.$metadata?.httpStatusCode;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    qualifiers.push(`HTTP ${status}`);
  } else if (obj.$fault === "client" || obj.$fault === "server") {
    qualifiers.push(`${obj.$fault}-fault`);
  }
  if (typeof obj.code === "string" && SAFE_ERR_CODE.test(obj.code)) {
    qualifiers.push(obj.code);
  }
  return (qualifiers.length > 0 ? `${name} (${qualifiers.join(", ")})` : name).slice(0, 100);
}
/** PDF excerpts are page-addressed: the full pinned 131-page analysis PDF is ~452k characters. */
export const MAX_PDF_EXCERPT_BYTES = 600_000;

export function rawUrl(c: CitationRef): string {
  const path = c.path.split("/").map(encodeURIComponent).join("/");
  return `https://raw.githubusercontent.com/${c.repo}/${c.commit}/${path}`;
}

/** Parse a PDF page selection (`"7-8, 12, 109"` or `"pp. 7-8, 12"`) into sorted unique page numbers. */
export function parsePdfPages(spec: string): number[] {
  const pages = new Set<number>();
  for (const part of spec.matchAll(/(\d+)(?:\s*[-\u2013\u2014]\s*(\d+))?/g)) {
    const a = Number(part[1]);
    const b = Number(part[2] ?? part[1]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a) continue;
    for (let page = a; page <= Math.min(b, a + 200); page++) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

interface PdfPageSection {
  page: number;
  body: string;
}

function pdfPageSections(text: string): PdfPageSection[] {
  const sections: PdfPageSection[] = [];
  const marker = /^--- Page (\d+) ---\r?\n/gm;
  let current: { page: number; start: number } | undefined;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text)) !== null) {
    if (current) sections.push({ page: current.page, body: text.slice(current.start, match.index).trimEnd() });
    current = { page: Number(match[1]), start: match.index + match[0].length };
  }
  if (current) sections.push({ page: current.page, body: text.slice(current.start).trimEnd() });
  return sections;
}

function truncatePdfExcerpt(text: string): string {
  if (text.length <= MAX_PDF_EXCERPT_BYTES) return text;
  return `${text.slice(0, MAX_PDF_EXCERPT_BYTES)}\n\n[PDF excerpt truncated to ${MAX_PDF_EXCERPT_BYTES} characters; cite pages to select later pages]`;
}

function pdfExcerpt(c: CitationRef, text: string): CitationExcerpt {
  const sections = pdfPageSections(text);
  if (sections.length === 0) return { ...c, found: true, text: truncatePdfExcerpt(text) };
  // Explicit `pages` comes from the pin's page hints in the record; a PDF `lines` range is also interpreted as pages
  // (renderers print page numbers, not source lines) unless `pages` is present.
  const pageSpec = c.pages ?? (c.lines && /^[\s\d,;\-\u2013\u2014pP.]+$/.test(c.lines) ? c.lines : undefined);
  const wanted = pageSpec ? parsePdfPages(pageSpec) : [];
  let selected: PdfPageSection[];
  if (wanted.length > 0) {
    const byPage = new Map(sections.map((s) => [s.page, s]));
    selected = wanted.map((page) => byPage.get(page) ?? { page, body: `[page ${page} not present in the extracted PDF text (available pages 1-${sections.at(-1)?.page ?? 0})]` });
  } else {
    selected = sections;
  }
  const body = selected.map((s) => `--- Page ${s.page} ---\n${s.body || "[no extractable text on this page]"}`).join("\n\n");
  return { ...c, found: true, text: truncatePdfExcerpt(body) };
}

function excerptDecoded(c: CitationRef, decoded: string, forcePdf = false): CitationExcerpt {
  const pdfOutput = forcePdf || isPdfPath(c.path) || /^--- Page \d+ ---/m.test(decoded) || /^\[PDF /.test(decoded);
  if (pdfOutput) return pdfExcerpt(c, decoded);
  const lines = decoded.split("\n");
  if (!c.lines) return { ...c, found: true, text: truncateUtf8(lines.slice(0, MAX_EXCERPT_LINES).join("\n"), MAX_EXCERPT_BYTES) };
  const m = /^(\d+)(?:-(\d+))?$/.exec(c.lines);
  if (!m) return { ...c, found: false, text: "", note: `malformed line range ${c.lines}` };
  const a = Number(m[1]);
  const b = Number(m[2] ?? m[1]);
  if (a < 1 || b < a || b > lines.length) return { ...c, found: false, text: "", note: `line range ${c.lines} outside the file (${lines.length} lines)` };
  const from = Math.max(1, a - 3);
  const to = Math.min(lines.length, b + 3, from + MAX_EXCERPT_LINES - 1);
  const body = truncateUtf8(lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join("\n"), MAX_EXCERPT_BYTES);
  return { ...c, found: true, text: body };
}

/** Slice the cited lines; `found: false` when the file or the range does not exist at the commit. */
export function excerpt(c: CitationRef, text: string | null): CitationExcerpt {
  if (text === null) return { ...c, found: false, text: "", note: "path not found at the pinned commit" };
  // Defense in depth: an undecoded PDF body (magic bytes) is extracted instead of reaching the prompt as garbage.
  if (looksLikeRawPdfText(text)) return excerptDecoded(c, extractPdfTextFromString(text), true);
  return excerptDecoded(c, text);
}

/** Excerpt building that runs PDF extraction in a worker thread (used by fetchExcerpts for raw bodies). */
export async function excerptAsync(
  c: CitationRef,
  text: string | null,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CitationExcerpt> {
  if (text === null) return excerpt(c, text);
  if (looksLikeRawPdfText(text)) {
    return excerptDecoded(c, await extractPdfTextFromStringAsync(text, opts), true);
  }
  return excerptDecoded(c, text);
}

const SAFE = /^(?!\.\.?\/)[A-Za-z0-9._-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

const fetchExcerpts = Effect.fnUntraced(function* (citations: CitationRef[], deps: AutoReviewerDeps) {
  function citationFailureNote(error: unknown): string {
    try {
      const message = (error as { message?: unknown } | null | undefined)?.message;
      if (typeof message === "string") return `fetch failed: ${message.slice(0, 100)}`;
    } catch {
      // A throwing message getter must not abort the review.
    }
    return "fetch failed: unknown error";
  }

  // Share pending requests and settled failures for this job only.
  const files = yield* Cache.make({
    capacity: citations.length,
    timeToLive: Duration.infinity,
    lookup: (url: string) => Effect.tryPromise({ try: () => deps.fetchText(url), catch: citationFailureNote }),
  });
  return yield* Effect.forEach(citations, (c) => {
    if (!SAFE.test(c.repo) || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c.commit) || c.path.includes("..")) {
      return Effect.succeed({ ...c, found: false, text: "", note: "unsafe citation reference" });
    }
    return Effect.try({ try: () => rawUrl(c), catch: citationFailureNote }).pipe(
      Effect.flatMap((url) => Cache.get(files, url)),
      Effect.flatMap((text) => Effect.tryPromise({
        try: (signal) => excerptAsync(c, text, { signal }),
        catch: citationFailureNote,
      })),
      Effect.timeoutOrElse({
        duration: Duration.seconds(15),
        orElse: () => Effect.succeed({ ...c, found: false, text: "", note: "fetch failed: PDF extraction timed out" }),
      }),
      Effect.match({
        onSuccess: (value) => value,
        onFailure: (note) => ({ ...c, found: false, text: "", note }),
      }),
    );
  }, { concurrency: 6 });
});

/** Report once after accounting for every dispatched attempt. */
export async function handle(job: AutoReviewJob, deps: AutoReviewerDeps): Promise<Record<string, unknown>> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const panel: PanelMember[] = deps.panel ?? (deps.provider ? [{ provider: deps.provider, price: deps.price }] : []);
  if (panel.length === 0) throw new Error("auto-reviewer: no model configured");
  const quorum = Math.max(1, Math.min(deps.quorum ?? 2, panel.length));
  const voted: string[] = [];
  const systemPrompt = buildStaticSystemPrompt(job.severity_policy);
  const usageByModel = new Map<string, {
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_write_input_tokens: number;
    cost_micros: number;
  }>();
  const recordUsage = (model: string, usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null, costMicros: number) => {
    const u = usageByModel.get(model) ?? {
      calls: 0, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_write_input_tokens: 0, cost_micros: 0,
    };
    u.calls++;
    u.input_tokens += usage?.inputTokens ?? 0;
    u.output_tokens += usage?.outputTokens ?? 0;
    u.cache_read_input_tokens += usage?.cacheReadTokens ?? 0;
    u.cache_write_input_tokens += usage?.cacheWriteTokens ?? 0;
    u.cost_micros += costMicros;
    usageByModel.set(model, u);
  };
  const usageSummary = () => [...usageByModel.entries()].map(([model, u]) => ({ model, ...u }));

  /** One model: up to two attempts. Fails with the error string the single-model path has always reported. */
  const defaultMaxTokens = Math.min(16_000, Math.max(4_000, 3_000 + job.citations.length * 250));
  const outputCap = (m: PanelMember) => m.maxOutputTokens ?? deps.maxOutputTokens ?? defaultMaxTokens;
  const callTimeoutMs = deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

  /** Atomically reserve the worst case, failing when it would exceed the item's remaining budget. */
  const reserve = (budget: Ref.Ref<BudgetState>, worst: number) => Effect.gen(function* () {
    type ReserveCheck = { ok: true } | { ok: false; remaining: number };
    const checked = yield* Ref.modify(budget, (state): readonly [ReserveCheck, BudgetState] => {
      if (state.spent + state.inFlight + worst > job.budget_micros) {
        return [{ ok: false, remaining: job.budget_micros - state.spent - state.inFlight }, state];
      }
      return [{ ok: true }, { ...state, inFlight: state.inFlight + worst, calls: state.calls + 1 }];
    });
    if (!checked.ok) {
      return yield* Effect.fail(`budget: call worst case ${worst} µUSD exceeds the item's remaining ${checked.remaining} µUSD`);
    }
    return worst;
  });

  /** Settle or release a reservation exactly once, even under interruption. */
  const settle = (budget: Ref.Ref<BudgetState>, settled: Ref.Ref<boolean>, reserved: number, cost: number) =>
    Effect.uninterruptible(Effect.gen(function* () {
      yield* Ref.set(settled, true);
      yield* Ref.update(budget, (state) => ({
        ...state,
        inFlight: Math.max(0, state.inFlight - reserved),
        spent: state.spent + cost,
      }));
    }));

  const reviewOne = (budget: Ref.Ref<BudgetState>, m: PanelMember, user: string) => Effect.gen(function* () {
    const { price, provider } = m;
    if (!price) return yield* Effect.fail(`no price for ${provider.name}:${provider.model}`);
    const maxTokens = outputCap(m);
    const infer = Effect.fnUntraced(function* (attempt: 1 | 2) {
      const req: ModelRequest = { system: systemPrompt, user: attempt === 1 ? user : user + RETRY_NOTE, maxTokens };
      const worst = worstCaseMicros(req, price, deps.overheadTokens ?? 2000, provider);
      const settled = yield* Ref.make(false);
      return yield* Effect.acquireUseRelease(
        reserve(budget, worst),
        (reserved) => Effect.gen(function* () {
          const call = Effect.tryPromise({
            try: (signal) => provider.complete(req, signal),
            catch: (error): ProviderCallFailure => ({ providerError: error, retryable: isRetryableBedrockThrottle(error) }),
          }).pipe(
            Effect.retry({ schedule: THROTTLE_RETRY_SCHEDULE, while: (failure) => failure.retryable }),
            Effect.timeout(Duration.millis(callTimeoutMs)),
          );
          const result = yield* Effect.result(call);
          if (Result.isFailure(result)) {
            const failure = result.failure as unknown;
            const error = failure && typeof failure === "object" && "providerError" in failure
              ? (failure as ProviderCallFailure).providerError
              : failure;
            const detail = classifyProviderError(error);
            const rejected = rejectedBeforeInference(error);
            yield* settle(budget, settled, reserved, rejected ? 0 : uncertainMicros(error, price, reserved));
            return yield* Effect.fail(rejected ? `${MODEL_CALL_REJECTED}: ${detail}` : `model call failed: ${detail}`);
          }
          const res = result.success;
          const actual = Math.max(res.costMicros ?? 0, res.usage ? actualMicros(res.usage, price) : reserved);
          yield* settle(budget, settled, reserved, actual);
          recordUsage(provider.model, res.usage, actual);
          if (provider.name === "session" && actual > reserved) return yield* Effect.fail("session cost exceeded reservation");
          const parsedRaw = parseModelReviewOutput(res.text, job.kind, job.citations);
          const duplicateError = parsedRaw.ok ? duplicateReferenceError(job, parsedRaw.value) : null;
          const parsed: ModelParseResult = duplicateError
            ? { ok: false, error: duplicateError, recovery: parsedRaw.recovery }
            : parsedRaw;
          log(JSON.stringify({
            msg: "auto-review.model-call", job: job.job_id, object: job.object, model: provider.model, attempt,
            stop: res.stopReason,
            input_tokens: res.usage?.inputTokens ?? null,
            output_tokens: res.usage?.outputTokens ?? null,
            cache_read_input_tokens: res.usage?.cacheReadTokens ?? null,
            cache_write_input_tokens: res.usage?.cacheWriteTokens ?? null,
            max_tokens: maxTokens,
            cost_micros: actual,
            output_valid: parsed.ok,
            ...(parsed.ok ? { output_recovery: parsed.recovery } : { error: parsed.error }),
          }));
          if (!parsed.ok) log(JSON.stringify({ msg: "auto-review.invalid-output", job: job.job_id, model: provider.model, attempt, error: parsed.error, stop: res.stopReason }));
          return { ...parsed, stopReason: res.stopReason };
        }),
        (reserved) => Effect.gen(function* () {
          const done = yield* Ref.getAndSet(settled, true);
          if (!done) {
            // Interrupted or timed out before settlement: release in-flight state and book the worst case.
            yield* Ref.update(budget, (state) => ({
              ...state,
              inFlight: Math.max(0, state.inFlight - reserved),
              spent: state.spent + reserved,
            }));
          }
        }),
      );
    });
    const first = yield* infer(1);
    // A truncated answer (reasoning models spend output tokens thinking) will not become valid on an identical retry:
    // skip the second full-context call instead of paying for the same truncation twice.
    const retryable = first.stopReason !== "max_tokens" && first.stopReason !== "guardrail_intervened";
    const parsed = first.ok || !retryable ? first : yield* infer(2);
    if (!parsed.ok) {
      if (!retryable && !first.ok) return yield* Effect.fail(`model output truncated (${first.stopReason}, not retried): ${first.error}`);
      return yield* Effect.fail(`model output failed validation twice: ${parsed.error}`);
    }
    return parsed.value;
  });

  const review = (budget: Ref.Ref<BudgetState>) => Effect.gen(function* () {
    const opening = panel.slice(0, quorum).map((m) => ({
      price: m.price,
      worst: (user: string) => (m.price ? worstCaseMicros({ system: systemPrompt, user, maxTokens: outputCap(m) }, m.price, deps.overheadTokens ?? 2000, m.provider) : 0),
    }));
    const excerpts = capExcerptsToBudget(job, yield* fetchExcerpts(job.citations, deps), opening);
    const user = buildUserPrompt(job, excerpts);
    let output: AutoReviewOutput;
    if (panel.length === 1) {
      output = yield* reviewOne(budget, panel[0]!, user);
      voted.push(panel[0]!.provider.model);
    } else {
      const votes: AutoReviewVote[] = [];
      const failures: string[] = [];
      const record = (m: PanelMember, r: Result.Result<AutoReviewOutput, string>) => {
        if (Result.isSuccess(r)) {
          votes.push({ model: m.provider.model, output: r.success });
          voted.push(m.provider.model);
        } else failures.push(`${shortModelName(m.provider.model)}: ${r.failure}`);
      };
      const opening = panel.slice(0, quorum);
      const firstRound = yield* Effect.all(opening.map((m) => Effect.result(reviewOne(budget, m, user))), { concurrency: "unbounded" });
      opening.forEach((m, i) => record(m, firstRound[i]!));
      let merged = votes.length === quorum && panelUnanimous(votes) ? mergePanelVotes(votes, quorum, job.citations) : null;
      for (const m of panel.slice(quorum)) {
        if (merged?.ok) break;
        record(m, yield* Effect.result(reviewOne(budget, m, user)));
        const attempt = mergePanelVotes(votes, quorum, job.citations);
        if (attempt.ok) merged = attempt;
      }
      merged ??= mergePanelVotes(votes, quorum, job.citations);
      const state = yield* Ref.get(budget);
      log(JSON.stringify({
        msg: "auto-review.panel", job: job.job_id, object: job.object,
        votes: votes.map((v) => ({ model: v.model, verdict: v.output.verdict, severity: v.output.severity, duplicate_of: v.output.duplicate_of, confidence: v.output.confidence })),
        failures, result: merged.ok ? { verdict: merged.value.verdict, severity: merged.value.severity, majority: merged.majority, total: merged.total } : merged.error,
        cost_micros: state.spent, attempts: state.calls, model_usage: usageSummary(),
      }));
      if (!merged.ok) {
        const why = [merged.error, ...failures].join("; ");
        return yield* Effect.fail(`panel: ${why}`.slice(0, 480));
      }
      output = merged.value;
    }
    // Excerpts that were not found are recorded as such whatever the model said.
    // Normalize `c.lines` before matching so "L10-L20" matches "10-20" (SEC-35).
    const citations = output.citations.map((c) => {
      const normLines = normalizeLineRange(c.lines);
      const match = excerpts.find((e) => e.pin === c.pin && e.path === c.path && normalizeLineRange(e.lines) === normLines)
        ?? excerpts.find((e) => e.pin === c.pin && e.path === c.path && e.found === false)
        ?? excerpts.find((e) => e.pin === c.pin && e.path === c.path);
      if (match?.found !== false) return c;
      const missing = { ...c, check: "not-found" as const };
      delete missing.panel_counts;
      return missing;
    });
    // SEC-35: Deterministically downgrade `valid` to `needs-info` when all citations are `not-found` or any is `contradicts`.
    const allNotFound = citations.length > 0 && citations.every((c) => c.check === "not-found");
    const anyContradicts = citations.some((c) => c.check === "contradicts");
    const result: AutoReviewOutput = output.verdict === "valid" && (allNotFound || anyContradicts)
      ? { ...output, verdict: "needs-info", severity: null, citations }
      : { ...output, citations };
    const state = yield* Ref.get(budget);
    return { ok: true, result, input_citations: job.citations, attempts: state.calls };
  });
  const { outcome, spent, calls } = await Effect.runPromise(Effect.gen(function* () {
    const budget = yield* Ref.make<BudgetState>({ spent: 0, inFlight: 0, calls: 0 });
    const outcome = yield* Effect.match(review(budget), {
      onSuccess: (value) => value,
      onFailure: (error) => {
        log(`ALERT auto-review-failed ${JSON.stringify({ job: job.job_id, object: job.object, error })}`);
        return { ok: false, error };
      },
    });
    const state = yield* Ref.get(budget);
    return { outcome, spent: state.spent, calls: state.calls };
  }));
  // The designation records which models voted (all of them when it failed); 200 characters at most on the API side.
  const model = (voted.length > 0 ? voted : panel.map((m) => m.provider.model)).join("+");
  log(JSON.stringify({
    msg: "auto-review.complete", job: job.job_id, object: job.object, ok: outcome.ok === true,
    cost_micros: spent, attempts: calls, model, model_usage: usageSummary(),
  }));
  const ev = { type: "auto-review.result", job_id: job.job_id, ...outcome, cost_micros: spent, model };
  await deps.report(ev);
  return ev;
}
