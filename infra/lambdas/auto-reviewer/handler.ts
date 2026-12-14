// `auto-reviewer` Lambda (ADR 0035). Invoked asynchronously by the API with one AutoReviewJob. It fetches the cited
// excerpts from GitHub raw at the pinned commits (checking each path and line range exists), asks the model through
// the orchestrator's Bedrock provider (Converse, NO tools), validates the strict JSON output (one retry), and reports
// the result to the API over the HMAC /internal/events path. Budget: the worst-case cost of every call is checked
// against the item's remaining budget BEFORE the call; the API already reserved the item against the day and month caps.
import {
  AUTO_REVIEW_SYSTEM, RETRY_NOTE, buildAutoReviewPrompt, parseAutoReviewOutput, type AutoReviewJob, type CitationExcerpt, type CitationRef,
} from "@shrincs/checker";
import { Cache, Duration, Effect } from "effect";
import { actualMicros, rejectedBeforeInference, worstCaseMicros, type ModelProvider, type ModelRequest } from "../orchestrator/providers.ts";
import type { Price } from "../orchestrator/policy.ts";

export interface AutoReviewerDeps {
  provider: ModelProvider;
  price: Price | undefined;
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

export function rawUrl(c: CitationRef): string {
  const path = c.path.split("/").map(encodeURIComponent).join("/");
  return `https://raw.githubusercontent.com/${c.repo}/${c.commit}/${path}`;
}

/** Slice the cited lines; `found: false` when the file or the range does not exist at the commit. */
export function excerpt(c: CitationRef, text: string | null): CitationExcerpt {
  if (text === null) return { ...c, found: false, text: "", note: "path not found at the pinned commit" };
  const lines = text.split("\n");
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
      Effect.match({
        onSuccess: (text) => excerpt(c, text),
        onFailure: (note) => ({ ...c, found: false, text: "", note }),
      }),
    );
  }, { concurrency: 6 });
});

/** Report once after accounting for every dispatched attempt. */
export async function handle(job: AutoReviewJob, deps: AutoReviewerDeps): Promise<Record<string, unknown>> {
  const log = deps.log ?? ((l: string) => console.log(l));
  let spent = 0;
  const review = Effect.gen(function* () {
    const { price } = deps;
    if (!price) return yield* Effect.fail(`no price for ${deps.provider.name}:${deps.provider.model}`);
    const excerpts = yield* fetchExcerpts(job.citations, deps);
    const user = buildAutoReviewPrompt(job, excerpts);
    const maxTokens = deps.maxOutputTokens ?? 4000;
    const infer = Effect.fnUntraced(function* (attempt: 1 | 2) {
      const req: ModelRequest = { system: AUTO_REVIEW_SYSTEM, user: attempt === 1 ? user : user + RETRY_NOTE, maxTokens };
      const worst = worstCaseMicros(req, price, deps.overheadTokens ?? 2000);
      if (spent + worst > job.budget_micros) {
        return yield* Effect.fail(`budget: call worst case ${worst} µUSD exceeds the item's remaining ${job.budget_micros - spent} µUSD`);
      }
      const res = yield* Effect.tryPromise({
        try: () => deps.provider.complete(req),
        catch: (e) => {
          const msg = `${String((e as Error).name ?? "Error")}: ${String((e as Error).message)}`.slice(0, 200);
          if (rejectedBeforeInference(e)) return `${MODEL_CALL_REJECTED}: ${msg}`;
          spent += worst; // Unknown whether billed.
          return `model call failed: ${msg}`;
        },
      });
      spent += res.usage ? actualMicros(res.usage, price) : worst;
      const parsed = parseAutoReviewOutput(res.text, job.kind, job.citations);
      if (!parsed.ok) log(JSON.stringify({ msg: "auto-review.invalid-output", job: job.job_id, attempt, error: parsed.error }));
      return parsed;
    });
    const first = yield* infer(1);
    const parsed = first.ok ? first : yield* infer(2);
    if (!parsed.ok) return yield* Effect.fail("model output failed validation twice");
    // Excerpts that were not found are recorded as such whatever the model said.
    const result = {
      ...parsed.value,
      citations: parsed.value.citations.map((c) => {
        const match = excerpts.find((e) => e.pin === c.pin && e.path === c.path && (e.lines ?? "") === (c.lines ?? ""))
          ?? excerpts.find((e) => e.pin === c.pin && e.path === c.path);
        return match?.found === false ? { ...c, check: "not-found" as const } : c;
      }),
    };
    return { ok: true, result, input_citations: job.citations, attempts: first.ok ? 1 : 2 };
  });
  const outcome = await Effect.runPromise(Effect.match(review, {
    onSuccess: (value) => value,
    onFailure: (error) => {
      log(`ALERT auto-review-failed ${JSON.stringify({ job: job.job_id, object: job.object, error })}`);
      return { ok: false, error };
    },
  }));
  const ev = { type: "auto-review.result", job_id: job.job_id, ...outcome, cost_micros: spent, model: deps.provider.model };
  await deps.report(ev);
  return ev;
}
