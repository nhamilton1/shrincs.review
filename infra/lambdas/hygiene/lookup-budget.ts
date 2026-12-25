/**
 * Shared Task API lookup budget for one hygiene evaluation. Longer API stalls then fall back to the gate's wait
 * reasons (`lease-unverified`/`author-unverified`) and completion, instead of exhausting the 300 s Lambda timeout
 * as 2026-12-16 00:00 and 00:15 UTC resync waves did.
 */
export const HYGIENE_API_LOOKUP_BUDGET_MS = 90_000;

/** Time reserved after the lookup budget for Task API writes (`pr.opened`, `pr.synchronized`, `pr.checks`). */
export const HYGIENE_API_WRITE_BUDGET_MS = 60_000;

/** Fresh absolute epoch-millisecond deadline shared by every Task API lookup call in one evaluation. */
export function lookupDeadline(nowMs: number, budgetMs: number = HYGIENE_API_LOOKUP_BUDGET_MS): () => number {
  const deadlineAt = nowMs + budgetMs;
  return () => deadlineAt;
}

/**
 * Write deadline that starts at the first write, not at the start of the evaluation. Writes (`pr.opened`,
 * `pr.synchronized`, `pr.checks`) come after the tree evaluation, and a cold base-archive load blocks the event loop
 * for 100-400 s; a deadline counted from the start had expired by then, so slow runs dropped their writes, including
 * failing `pr.checks` that nothing replays.
 */
export function writeDeadline(writeBudgetMs: number = HYGIENE_API_WRITE_BUDGET_MS, now: () => number = Date.now): () => number {
  let deadlineAt: number | undefined;
  return () => (deadlineAt ??= now() + writeBudgetMs);
}
