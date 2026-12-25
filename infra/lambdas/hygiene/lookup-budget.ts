/**
 * Shared Task API lookup budget for one hygiene evaluation. Longer API stalls then fall back to the gate's wait
 * reasons (`lease-unverified`/`author-unverified`) and completion, instead of exhausting the 300 s Lambda timeout
 * as 2026-12-16 00:00 and 00:15 UTC resync waves did.
 *
 * 30 s still covers the lease lookup's own retry waits (2 + 5 + 10 s, `LEASE_RETRY_WAITS_MS`) against a healthy API.
 * It was 90 s: on 2026-12-24/25 the Task API's single writer was saturated, and runs that waited out the lookup and
 * write budgets (about 3% of runs, averaging 155–305 s at 10 GB) used 55–97% of hygiene's billed GB-seconds.
 */
export const HYGIENE_API_LOOKUP_BUDGET_MS = 30_000;

/**
 * Time reserved after the lookup budget for Task API writes (`pr.opened`, `pr.synchronized`, `pr.checks`). A write
 * that misses it is logged as `hygiene.post_event_failed`; the Task API's PR reconcile backfills a missed `pr.opened`
 * (`rust-api/src/pr_reconcile.rs`). It was 60 s.
 */
export const HYGIENE_API_WRITE_BUDGET_MS = 15_000;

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
