// Merge-train verdict (ADR 5098): the merge-group gate, asked for synchronously by the merge-train host for the PRs
// of a batch it is about to push. Each PR is evaluated exactly as a merge group evaluates it (`evaluatePr(…,
// "merge_group", n)`: lease, approvals, author tier, body and form, path rules), with two parts left to the train
// because it already does them: the tree check (the train runs `validate` on the whole combined batch tree, as the
// queue's `ci-merge-group` does) and the queue-head comparison (the train re-reads every head before pushing and
// sends the head it built; a different head here is a failure). Nothing is written: no check run, label or comment.
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { isWaitOnlyDecision } from "./gate.ts";
import { evaluatePrEffect, type HygieneDeps } from "./handler.ts";

export const TRAIN_VERDICT_KIND = "train.verdict";
/** At most this many PRs per invocation: about 7 GitHub calls each against the 120-call budget. */
export const MAX_TRAIN_VERDICT_PRS = 10;

export const TrainVerdictPr = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  head_sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
});
export interface TrainVerdictPr extends Schema.Schema.Type<typeof TrainVerdictPr> {}

export const TrainVerdictPrList = Schema.Array(TrainVerdictPr).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_TRAIN_VERDICT_PRS),
);

export interface TrainVerdictRequest {
  readonly kind: typeof TRAIN_VERDICT_KIND;
  readonly delivery: string;
  readonly repo: string | null;
  readonly train: { readonly prs: readonly TrainVerdictPr[] };
}

export interface TrainVerdict {
  readonly number: number;
  readonly head_sha: string;
  /** `unavailable`: could not be evaluated now (an outage); the train treats it as not passing and retries later. */
  readonly conclusion: "success" | "failure" | "unavailable";
  readonly reasons: string[];
}

export interface TrainVerdictResult {
  readonly verdicts: TrainVerdict[];
}

export class TrainVerdictValidationError extends Schema.TaggedError<TrainVerdictValidationError>()(
  "TrainVerdict.ValidationError",
  {
    message: Schema.String,
  },
) {}

export function isTrainVerdictRequest(e: unknown): e is TrainVerdictRequest {
  return Predicate.isObject(e) && e.kind === TRAIN_VERDICT_KIND;
}

const decodePrList = Schema.decodeUnknownResult(TrainVerdictPrList);

/** Pure validation returning `Result`: integers, full SHAs, 1..MAX PRs, no duplicates. */
export function parseTrainVerdictPrs(
  e: TrainVerdictRequest,
): Result.Result<TrainVerdictPr[], TrainVerdictValidationError> {
  return Result.gen(function* () {
    const prs = yield* decodePrList(e.train?.prs).pipe(
      Result.mapError(() => new TrainVerdictValidationError({ message: `train.verdict: invalid PR list (1 to ${MAX_TRAIN_VERDICT_PRS} entries)` })),
    );
    const seen = new Set<number>();
    for (const p of prs) {
      if (seen.has(p.number)) {
        return yield* Result.fail(new TrainVerdictValidationError({ message: "train.verdict: duplicate PR" }));
      }
      seen.add(p.number);
    }
    return prs.map((p) => ({ number: p.number, head_sha: p.head_sha }));
  });
}

/** Shape checks on the request: integers, full SHAs, 1..MAX PRs, no duplicates. Throws on anything else. */
export function trainVerdictPrs(e: TrainVerdictRequest): TrainVerdictPr[] {
  const res = parseTrainVerdictPrs(e);
  if (Result.isFailure(res)) throw res.failure;
  return res.success;
}

export const trainVerdictEffect = Effect.fn("TrainVerdict.evaluate")(function* (
  deps: HygieneDeps,
  prs: readonly TrainVerdictPr[],
) {
  // The combined tree is validated by the train; never fetch or validate a per-PR tree here.
  const noTree: HygieneDeps = { ...deps, validateTree: async () => [] };
  const verdicts = yield* Effect.forEach(
    prs,
    (p) =>
      evaluatePrEffect(noTree, "merge_group", p.number).pipe(
        Effect.map(({ pr, decision }): TrainVerdict =>
          pr.head_sha !== p.head_sha
            ? { ...p, conclusion: "failure", reasons: ["head-moved"] }
            : isWaitOnlyDecision(decision)
              // Waiting on approvals or on verification (including a green gate with lease-unverified/author-unverified)
              // is retryable: the train parks it and retries, never pushes or closes it as a failure.
              ? { ...p, conclusion: "unavailable", reasons: [...decision.reasons] }
              : { ...p, conclusion: decision.conclusion, reasons: [...decision.reasons] },
        ),
        Effect.catch((): Effect.Effect<TrainVerdict> =>
          Effect.succeed({ ...p, conclusion: "unavailable", reasons: [] }),
        ),
      ),
    { concurrency: "unbounded" },
  );
  return { verdicts } satisfies TrainVerdictResult;
});

export function trainVerdict(
  deps: HygieneDeps,
  prs: readonly TrainVerdictPr[],
): Promise<TrainVerdictResult> {
  return Effect.runPromise(trainVerdictEffect(deps, prs));
}
