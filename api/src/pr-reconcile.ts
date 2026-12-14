// Pull request state, checked against GitHub (issues 4539, 16785, 17658, 20850). The `prs` table is fed by webhook
// events only. When a `pr.merged` or `pr.closed` event never arrives (the API was restarting, a delivery was dropped),
// the row stays `open` for good: a pull request that failed a check once stays on its author's attention list and
// blocks new leases after `attention_block_hours`, and a task whose work merged stays `awaiting-outcome`. Nothing the
// author can do clears it. This worker asks GitHub for the state of a few recorded-open pull requests on a timer and
// applies the `pr.merged` or `pr.closed` event that was missed. Reads only: `GET /repos/<repo>/pulls/<n>`.
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { GITHUB_TIMEOUT_MS, type ReadCredential } from "./github.ts";
import { handleEvent } from "./ops.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { MIN, iso } from "./util.ts";

export interface PullState {
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
}

/** Read-only access to pull request state. Injectable for tests. `null`: GitHub has no such pull request. */
export interface PullReader {
  pull(pr: number, signal?: AbortSignal): Promise<PullState | null>;
  /**
   * Optional bulk listing of all currently open PR numbers on GitHub. When available, recorded-open rows still in this
   * set are marked checked without spending one REST call per open PR, reserving per-PR lookups for rows that closed.
   */
  openPullNumbers?(signal?: AbortSignal): Promise<ReadonlySet<number> | null>;
}

/** Thrown by a reader when GitHub refuses for now (rate limit, outage): the pass stops and the next one retries. */
export class PullReadUnavailable extends Error {
  override name = "PullReadUnavailable";
}

export const PR_RECONCILE = {
  /** Pull requests looked up individually per pass when no bulk open-PR set rules them out. */
  batch: 200,
  /** A row is left alone this long after its last event, so a webhook on its way is not raced. */
  settleMs: 3 * MIN,
  /** A pull request GitHub reported as still open is not asked about again for this long. */
  recheckMs: 20 * MIN,
  /** Seconds between passes. */
  intervalSeconds: 180,
} as const;

/** Maximum 100-row REST pages walked by `GitHubPullReader.openPullNumbers` (4,000 open PRs). */
export const MAX_OPEN_PULL_PAGES = 40;

/** When each pull request was last seen open on GitHub, by this process. Lost on restart: the order starts over. */
export type CheckedAt = Map<number, number>;

/**
 * Recorded-open pull requests to ask GitHub about, most urgent first: those on an attention list (`failing_since`),
 * then closing submissions of fulfilled leases (the task waits on them), then the rest; within a class the least
 * recently touched row first. Rows touched in the last `settleMs` and rows seen open in the last `recheckMs` wait.
 */
export function reconcileCandidates(ctx: Ctx, checked: CheckedAt, limit: number = PR_RECONCILE.batch): number[] {
  const now = ctx.now().getTime();
  const cutoff = iso(new Date(now - PR_RECONCILE.settleMs));
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ pr: number }>`SELECT p.pr FROM prs p WHERE p.state = 'open' AND p.updated_at < ${cutoff}
        ORDER BY CASE
          WHEN p.failing_since IS NOT NULL THEN 0
          WHEN EXISTS (SELECT 1 FROM submissions s JOIN leases l ON l.id = s.lease WHERE s.pr = p.pr AND s.closing = 1 AND l.state = 'fulfilled') THEN 1
          ELSE 2 END, p.updated_at, p.pr`;
    }),
  );
  const out: number[] = [];
  for (const { pr } of rows) {
    const at = checked.get(pr);
    if (at !== undefined && now - at < PR_RECONCILE.recheckMs && now >= at) continue;
    out.push(pr);
    if (out.length >= limit) break;
  }
  return out;
}

export interface ReconcileResult {
  asked: number;
  merged: number[];
  closed: number[];
  /** Read failures stop the pass; local application failures count only against their row. */
  failed: number;
}

// A webhook may have arrived during the read. Keep the recheck and event in one synchronous turn.
function applyPullState(ctx: Ctx, checked: CheckedAt, pr: number, live: PullState | null, requestId: string, res: ReconcileResult) {
  if (!live || live.state === "open") {
    checked.set(pr, ctx.now().getTime());
    return;
  }
  checked.delete(pr);
  const row = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ state: string }>`SELECT state FROM prs WHERE pr = ${pr}`;
      return rows[0];
    }),
  );
  if (row?.state !== "open") return;
  if (live.merged) {
    const mergedAt = live.merged_at && Number.isFinite(Date.parse(live.merged_at)) ? iso(new Date(live.merged_at)) : null;
    handleEvent(ctx, { type: "pr.merged", pr, ...(mergedAt ? { merged_at: mergedAt } : {}) }, requestId);
    res.merged.push(pr);
  } else {
    handleEvent(ctx, { type: "pr.closed", pr }, requestId);
    res.closed.push(pr);
  }
}

/** One sequential pull request reconciliation pass, interrupted with the worker scope. */
export const reconcilePrsEffect = Effect.fn("reconcilePrsEffect")(
  function* (ctx: Ctx, reader: PullReader, checked: CheckedAt, signal?: AbortSignal, log: (line: string) => void = console.log) {
    const res: ReconcileResult = { asked: 0, merged: [], closed: [], failed: 0 };
    if (signal?.aborted) return res;
    let candidates = yield* Effect.try(() => reconcileCandidates(ctx, checked, Number.MAX_SAFE_INTEGER));
    if (!candidates.length || signal?.aborted) return res;
    if (reader.openPullNumbers && candidates.length > 25) {
      // Only a rejected listing falls back to individual reads. A synchronous throw fails the pass.
      const open = yield* Effect.tryPromise(() => reader.openPullNumbers!(signal).catch(() => null));
      if (signal?.aborted) return res;
      if (open) {
        candidates = yield* Effect.try(() => {
          if (signal?.aborted) return [];
          const checkedAt = ctx.now().getTime();
          const missing: number[] = [];
          for (const pr of candidates) {
            if (open.has(pr)) checked.set(pr, checkedAt);
            else missing.push(pr);
          }
          return missing;
        });
      }
    }
    for (const pr of candidates.slice(0, PR_RECONCILE.batch)) {
      if (signal?.aborted) break;
      res.asked++;
      const read = yield* Effect.result(Effect.tryPromise(() => reader.pull(pr, signal)));
      if (Result.isFailure(read)) {
        res.failed++;
        break;
      }
      yield* Effect.try(() => {
        if (signal?.aborted) return;
        const requestId = `pr-reconcile-${pr}-${ctx.now().getTime()}`;
        try {
          applyPullState(ctx, checked, pr, read.success, requestId, res);
        } catch {
          res.failed++;
        }
      });
    }
    if (res.merged.length || res.closed.length || res.failed) {
      yield* Effect.try(() => log(JSON.stringify({ msg: "pr-reconcile.pass", ...res })));
    }
    return res;
  },
);

/** Promise callers await an outstanding read even after abort; the pass discards its late answer. */
export function reconcilePrs(...args: Parameters<typeof reconcilePrsEffect>): Promise<ReconcileResult> {
  return Effect.runPromise(reconcilePrsEffect(...args).pipe(Effect.mapError((error) => error.cause)));
}

/** GitHub REST with the API's read credential. */
export class GitHubPullReader implements PullReader {
  constructor(private readonly repo: string, private readonly credential: ReadCredential, private readonly fetchFn: typeof fetch = fetch, private readonly timeoutMs = GITHUB_TIMEOUT_MS) {}

  async openPullNumbers(signal?: AbortSignal): Promise<ReadonlySet<number> | null> {
    const open = new Set<number>();
    for (let page = 1; page <= MAX_OPEN_PULL_PAGES; page++) {
      if (signal?.aborted) return null;
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const token = typeof this.credential === "function" ? await this.credential(bounded) : this.credential;
      const res = await this.fetchFn(`https://api.github.com/repos/${this.repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "shrincs-review-api", Authorization: `Bearer ${token}` },
        signal: bounded,
      });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const rows = (await res.json()) as unknown;
      if (!Array.isArray(rows)) return null;
      for (const row of rows) {
        const num = (row as { number?: unknown })?.number;
        if (typeof num === "number" && Number.isInteger(num) && num > 0) open.add(num);
      }
      if (rows.length < 100) return open;
    }
    // More than MAX_OPEN_PULL_PAGES * 100 open PRs: fall back to per-PR lookups rather than assume missing = closed.
    return null;
  }

  async pull(pr: number, signal?: AbortSignal): Promise<PullState | null> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const token = typeof this.credential === "function" ? await this.credential(bounded) : this.credential;
    const res = await this.fetchFn(`https://api.github.com/repos/${this.repo}/pulls/${pr}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "shrincs-review-api", Authorization: `Bearer ${token}` },
      signal: bounded,
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new PullReadUnavailable(`HTTP ${res.status}`);
    }
    const body = (await res.json()) as { state?: unknown; merged?: unknown; merged_at?: unknown };
    if (body.state !== "open" && body.state !== "closed") throw new PullReadUnavailable("unexpected pull request state");
    return { state: body.state, merged: body.merged === true, merged_at: typeof body.merged_at === "string" ? body.merged_at : null };
  }
}
