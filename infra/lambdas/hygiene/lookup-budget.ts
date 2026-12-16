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

/** Separate absolute epoch-millisecond write deadline: the lookup budget plus a reserved write budget after it. */
export function writeDeadline(
  nowMs: number,
  lookupBudgetMs: number = HYGIENE_API_LOOKUP_BUDGET_MS,
  writeBudgetMs: number = HYGIENE_API_WRITE_BUDGET_MS,
): () => number {
  const deadlineAt = nowMs + lookupBudgetMs + writeBudgetMs;
  return () => deadlineAt;
}
