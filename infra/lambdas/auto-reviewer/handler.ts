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
import { Cache, Duration, Effect, Result } from "effect";
import { actualMicros, rejectedBeforeInference, uncertainMicros, worstCaseMicros, type ModelProvider, type ModelRequest } from "../orchestrator/providers.ts";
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
}

/** Error prefix for a call the provider refused before inference; the API's retry resets such jobs' spend to zero. */
export const MODEL_CALL_REJECTED = "model call rejected before inference (nothing billed)";

const MAX_EXCERPT_LINES = 400;
const MAX_EXCERPT_BYTES = 40_000;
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
  if (!c.lines) return { ...c, found: true, text: lines.slice(0, MAX_EXCERPT_LINES).join("\n").slice(0, MAX_EXCERPT_BYTES) };
  const m = /^(\d+)(?:-(\d+))?$/.exec(c.lines);
  if (!m) return { ...c, found: false, text: "", note: `malformed line range ${c.lines}` };
  const a = Number(m[1]);
  const b = Number(m[2] ?? m[1]);
  if (a < 1 || b < a || b > lines.length) return { ...c, found: false, text: "", note: `line range ${c.lines} outside the file (${lines.length} lines)` };
  const from = Math.max(1, a - 3);
  const to = Math.min(lines.length, b + 3, from + MAX_EXCERPT_LINES - 1);
  const body = lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join("\n").slice(0, MAX_EXCERPT_BYTES);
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
  let spent = 0;
  /** Worst cases of calls in flight (parallel panel members), so they never jointly exceed the item's budget. */
  let inFlight = 0;
  let calls = 0;
  const voted: string[] = [];

  /** One model: up to two attempts. Fails with the error string the single-model path has always reported. */
  const defaultMaxTokens = Math.min(16_000, Math.max(4_000, 3_000 + job.citations.length * 250));
  const reviewOne = (m: PanelMember, user: string) => Effect.gen(function* () {
    const { price, provider } = m;
    if (!price) return yield* Effect.fail(`no price for ${provider.name}:${provider.model}`);
    const maxTokens = m.maxOutputTokens ?? deps.maxOutputTokens ?? defaultMaxTokens;
    const infer = Effect.fnUntraced(function* (attempt: 1 | 2) {
      const req: ModelRequest = { system: AUTO_REVIEW_SYSTEM, user: attempt === 1 ? user : user + RETRY_NOTE, maxTokens };
      const worst = worstCaseMicros(req, price, deps.overheadTokens ?? 2000, provider);
      if (spent + inFlight + worst > job.budget_micros) {
        return yield* Effect.fail(`budget: call worst case ${worst} µUSD exceeds the item's remaining ${job.budget_micros - spent - inFlight} µUSD`);
      }
      inFlight += worst;
      calls++;
      const res = yield* Effect.tryPromise({
        try: () => provider.complete(req),
        catch: (e) => {
          inFlight -= worst;
          const msg = `${String((e as Error).name ?? "Error")}: ${String((e as Error).message)}`.slice(0, 200);
          if (rejectedBeforeInference(e)) return `${MODEL_CALL_REJECTED}: ${msg}`;
          spent += uncertainMicros(e, price, worst);
          return `model call failed: ${msg}`;
        },
      });
      inFlight -= worst;
      const actual = Math.max(res.costMicros ?? 0, res.usage ? actualMicros(res.usage, price) : worst);
      spent += actual;
      if (provider.name === "session" && actual > worst) return yield* Effect.fail("session cost exceeded reservation");
      const parsed = parseAutoReviewOutput(res.text, job.kind, job.citations);
      if (!parsed.ok) log(JSON.stringify({ msg: "auto-review.invalid-output", job: job.job_id, model: provider.model, attempt, error: parsed.error, stop: res.stopReason }));
      return parsed;
    });
    const first = yield* infer(1);
    const parsed = first.ok ? first : yield* infer(2);
    if (!parsed.ok) return yield* Effect.fail(`model output failed validation twice: ${parsed.error}`);
    return parsed.value;
  });

  const review = Effect.gen(function* () {
    const excerpts = yield* fetchExcerpts(job.citations, deps);
    const user = buildAutoReviewPrompt(job, excerpts);
    let output: AutoReviewOutput;
    if (panel.length === 1) {
      output = yield* reviewOne(panel[0]!, user);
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
      const firstRound = yield* Effect.all(opening.map((m) => Effect.result(reviewOne(m, user))), { concurrency: "unbounded" });
      opening.forEach((m, i) => record(m, firstRound[i]!));
      let merged = votes.length === quorum && panelUnanimous(votes) ? mergePanelVotes(votes, quorum, job.citations) : null;
      for (const m of panel.slice(quorum)) {
        if (merged?.ok) break;
        record(m, yield* Effect.result(reviewOne(m, user)));
        const attempt = mergePanelVotes(votes, quorum, job.citations);
        if (attempt.ok) merged = attempt;
      }
      merged ??= mergePanelVotes(votes, quorum, job.citations);
      log(JSON.stringify({
        msg: "auto-review.panel", job: job.job_id, object: job.object,
        votes: votes.map((v) => ({ model: v.model, verdict: v.output.verdict, severity: v.output.severity, duplicate_of: v.output.duplicate_of, confidence: v.output.confidence })),
        failures, result: merged.ok ? { verdict: merged.value.verdict, severity: merged.value.severity, majority: merged.majority, total: merged.total } : merged.error,
        cost_micros: spent,
      }));
      if (!merged.ok) {
        const why = [merged.error, ...failures].join("; ");
        return yield* Effect.fail(`panel: ${why}`.slice(0, 480));
      }
      output = merged.value;
    }
    // Excerpts that were not found are recorded as such whatever the model said.
    const result = {
      ...output,
      citations: output.citations.map((c) => {
        const match = excerpts.find((e) => e.pin === c.pin && e.path === c.path && (e.lines ?? "") === (c.lines ?? ""))
          ?? excerpts.find((e) => e.pin === c.pin && e.path === c.path);
        if (match?.found !== false) return c;
        const missing = { ...c, check: "not-found" as const };
        delete missing.panel_counts;
        return missing;
      }),
    };
    return { ok: true, result, input_citations: job.citations, attempts: calls };
  });
  const outcome = await Effect.runPromise(Effect.match(review, {
    onSuccess: (value) => value,
    onFailure: (error) => {
      log(`ALERT auto-review-failed ${JSON.stringify({ job: job.job_id, object: job.object, error })}`);
      return { ok: false, error };
    },
  }));
  // The designation records which models voted (all of them when it failed); 200 characters at most on the API side.
  const model = (voted.length > 0 ? voted : panel.map((m) => m.provider.model)).join("+");
  const ev = { type: "auto-review.result", job_id: job.job_id, ...outcome, cost_micros: spent, model };
  await deps.report(ev);
  return ev;
}
