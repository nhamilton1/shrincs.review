// Pull request state, checked against GitHub (issues 4539, 16785, 17658, 20850). The `prs` table is fed by webhook
// events only. When a `pr.merged` or `pr.closed` event never arrives (the API was restarting, a delivery was dropped),
// the row stays `open` for good: a pull request that failed a check once stays on its author's attention list and
// blocks new leases after `attention_block_hours`, and a task whose work merged stays `awaiting-outcome`. Nothing the
// author can do clears it. This worker asks GitHub for the state of a few recorded-open pull requests on a timer and
// applies the `pr.merged` or `pr.closed` event that was missed. Reads only: `GET /repos/<repo>/pulls/<n>`.
import { Cause, Duration, Effect, Result, Schema } from "effect";
import { FetchHttpClient, HttpClient, type HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { appendAudit } from "./audit.ts";
import { tx } from "./db.ts";
import { GITHUB_TIMEOUT_MS, invalidateReadCredential, type ReadCredential } from "./github.ts";
import { restoreMisalignmentSlotsForClosedPrs } from "./graveyard-mission.ts";
import { hasActiveLeaseRoom, voidForeignSubmissions } from "./leases.ts";
import { handleEvent } from "./ops.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { MIN, iso } from "./util.ts";

export interface PullState {
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
  author_id?: number | null;
}

/** A reader's failure when GitHub refuses for now (rate limit, outage): the pass stops and the next one retries. */
export class PullReadUnavailable extends Schema.TaggedError<PullReadUnavailable>()("PrReconcile.PullReadUnavailable", {
  reason: Schema.String,
}) {}

/**
 * Read-only access to pull request state. Injectable for tests. `null`: GitHub has no such pull request. Reads are
 * cancelled by interrupting their fiber.
 */
export interface PullReader {
  pull(pr: number): Effect.Effect<PullState | null, PullReadUnavailable>;
  /**
   * Optional bulk listing of all currently open PR numbers on GitHub. When available, recorded-open rows still in this
   * set are marked checked without spending one REST call per open PR, reserving per-PR lookups for rows that closed.
   * A failure or `null` falls back to individual reads.
   */
  openPullNumbers?(): Effect.Effect<ReadonlySet<number> | null, unknown>;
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
function reconcileCandidateRows(
  ctx: Ctx,
  checked: CheckedAt,
  limit: number = PR_RECONCILE.batch,
  snapshot?: { now: Date; db: Ctx["db"] },
): Array<{ pr: number; orphan: boolean }> {
  const now = (snapshot?.now ?? ctx.now()).getTime();
  const db = snapshot?.db ?? ctx.db;
  const cutoff = iso(new Date(now - PR_RECONCILE.settleMs));
  const rows = runSqlRead(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ pr: number; orphan: number }>`SELECT pr, orphan FROM (
          SELECT p.pr AS pr,
            0 AS orphan,
            CASE
              WHEN p.failing_since IS NOT NULL THEN 0
              WHEN EXISTS (SELECT 1 FROM submissions s JOIN leases l ON l.id = s.lease WHERE s.pr = p.pr AND s.closing = 1 AND l.state = 'fulfilled') THEN 1
              ELSE 2
            END AS prio,
            p.updated_at AS updated_at
          FROM prs p WHERE p.state = 'open' AND p.updated_at < ${cutoff}
          UNION ALL
          SELECT s.pr AS pr, 1 AS orphan, 1 AS prio, MIN(s.at) AS updated_at
          FROM submissions s
          JOIN leases l ON l.id = s.lease
          LEFT JOIN prs p ON p.pr = s.pr
          WHERE p.pr IS NULL AND s.closing = 1 AND l.state = 'fulfilled' AND s.at < ${cutoff}
          GROUP BY s.pr
        )
        ORDER BY prio, updated_at, pr`;
    }),
  );
  const out: Array<{ pr: number; orphan: boolean }> = [];
  for (const row of rows) {
    const at = checked.get(row.pr);
    if (at !== undefined && now - at < PR_RECONCILE.recheckMs && now >= at) continue;
    out.push({ pr: row.pr, orphan: row.orphan === 1 });
    if (out.length >= limit) break;
  }
  return out;
}

export function reconcileCandidates(ctx: Ctx, checked: CheckedAt, limit: number = PR_RECONCILE.batch): number[] {
  return reconcileCandidateRows(ctx, checked, limit).map((r) => r.pr);
}

export interface ReconcileResult {
  asked: number;
  merged: number[];
  closed: number[];
  /** Read failures stop the pass; local application failures count only against their row. */
  failed: number;
}

function releaseBogusOrphanSubmissions(ctx: Ctx, pr: number, requestId: string, prExistsAndClosed: boolean): boolean {
  return tx(ctx.db, () => {
    const affected = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: string; holder: number; hard_deadline: string; misalignment_id: string | null }>`SELECT DISTINCT l.id, l.holder, l.hard_deadline,
            (SELECT m.id FROM misalignments m WHERE m.task_id = l.task AND m.state = 'verifying' LIMIT 1) AS misalignment_id
          FROM submissions s
          JOIN leases l ON l.id = s.lease
          LEFT JOIN prs p ON p.pr = s.pr
          WHERE s.pr = ${pr} AND s.closing = 1 AND l.state = 'fulfilled' AND p.pr IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM submissions s2 LEFT JOIN prs p2 ON p2.pr = s2.pr
              WHERE s2.lease = l.id AND s2.pr != ${pr} AND s2.closing = 1 AND COALESCE(p2.state, 'open') IN ('open', 'merged')
            )
            AND NOT (
              EXISTS (SELECT 1 FROM misalignments m WHERE m.task_id = l.task AND m.state = 'verifying')
              AND (
                EXISTS (SELECT 1 FROM misalignment_checks c WHERE c.lease_id = l.id AND c.outcome IN ('confirm', 'refute'))
                OR EXISTS (
                  SELECT 1 FROM submissions s3 LEFT JOIN prs p3 ON p3.pr = s3.pr
                  WHERE s3.lease = l.id AND s3.pr != ${pr} AND COALESCE(p3.state, 'open') IN ('open', 'merged')
                )
                OR EXISTS (SELECT 1 FROM prs p4 WHERE p4.lease = l.id AND p4.pr != ${pr} AND p4.state IN ('open', 'merged'))
              )
            )`;
      }),
    );
    let deletedOrphans = 0;
    if (!prExistsAndClosed) {
      // Issue #31493: always drop 404/nonexistent orphan submission rows even when another valid closing
      // submission keeps the lease fulfilled, so reconcile does not re-query the bogus PR forever.
      deletedOrphans = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM submissions WHERE pr = ${pr} AND NOT EXISTS (SELECT 1 FROM prs WHERE prs.pr = submissions.pr)`;
          return rows[0]?.n ?? 0;
        }),
      );
      if (deletedOrphans > 0) {
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM submissions WHERE pr = ${pr} AND NOT EXISTS (SELECT 1 FROM prs WHERE prs.pr = submissions.pr)`;
          }),
        );
      }
    }
    if (affected.length === 0) return deletedOrphans > 0;
    const nowIso = iso(ctx.now());
    const actions: { id: string; reopen: boolean; misalignmentId: string | null }[] = [];
    for (const l of affected) {
      // Issue #36049: a real PR closed before pr.opened reached the API (e.g. gate auto-close for bad branch)
      // must preserve an unexpired lease as active rather than penalizing the holder with no-progress.
      // 404/nonexistent PRs (SEC-API-H01) and past-deadline leases still release as no-progress. So does a lease
      // whose holder took others while it counted as fulfilled: reopening it would put them over the lease limit,
      // and linking closed PRs would then be a way to hold more leases than a claim allows. A misalignment
      // verification lease with no recorded check releases its slot instead of reopening: five valid checks are
      // still required and another verifier must be able to claim the restored slot.
      const reopen = l.misalignment_id === null && prExistsAndClosed && l.hard_deadline > nowIso && hasActiveLeaseRoom(ctx, l.holder);
      actions.push({ id: l.id, reopen, misalignmentId: l.misalignment_id });
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          if (reopen) {
            yield* sql`UPDATE leases SET state = 'active', release_reason = NULL, ended_at = NULL WHERE id = ${l.id} AND state = 'fulfilled'`;
          } else {
            yield* sql`UPDATE leases SET state = 'released', release_reason = 'no-progress', ended_at = ${nowIso} WHERE id = ${l.id} AND state = 'fulfilled'`;
          }
          yield* sql`DELETE FROM submissions WHERE lease = ${l.id} AND pr = ${pr}`;
        }),
      );
    }
    for (const a of actions) {
      if (a.reopen) {
        appendAudit(ctx.db, {
          at: nowIso,
          actor: "system:pr-reconcile",
          op: "lease.reopen",
          object: a.id,
          prior_state: "fulfilled",
          new_state: "active",
          reason: "orphan-pr-closed",
          request_id: requestId,
          data: { pr, orphan_pr_closed_before_deadline: true },
        });
      } else {
        appendAudit(ctx.db, {
          at: nowIso,
          actor: "system:pr-reconcile",
          op: "lease.release",
          object: a.id,
          prior_state: "fulfilled",
          new_state: "released",
          reason: "no-progress",
          request_id: requestId,
          data: {
            pr,
            release_reason: "no-progress",
            orphan_pr_missing_or_closed: true,
            ...(a.misalignmentId ? { misalignment_id: a.misalignmentId, slot_restored: true } : {}),
          },
        });
      }
    }
    return true;
  });
}

// A webhook may have arrived during the read. Keep the recheck and event in one synchronous turn.
function applyPullState(ctx: Ctx, checked: CheckedAt, pr: number, live: PullState | null, requestId: string, res: ReconcileResult) {
  const row = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ state: string }>`SELECT state FROM prs WHERE pr = ${pr}`;
      return rows[0];
    }),
  );
  if (!row) {
    // Orphan submission with no `prs` row: if GitHub reports 404 or closed-unmerged, reconcile the fulfilled slot.
    if (!live || (live.state === "closed" && !live.merged)) {
      checked.delete(pr);
      const prExistsAndClosed = live !== null && live.state === "closed" && !live.merged;
      if (releaseBogusOrphanSubmissions(ctx, pr, requestId, prExistsAndClosed)) res.closed.push(pr);
      return;
    }
    if (live.state === "open") {
      // Issue #36585: backfill `prs` for confirmed-open orphan submissions so a missed pr.opened webhook
      // during a gate outage does not leave the PR unverified forever.
      const sub = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ lease: string; holder: number }>`SELECT s.lease, l.holder
            FROM submissions s
            JOIN leases l ON l.id = s.lease
            WHERE s.pr = ${pr}
            ORDER BY s.closing DESC, s.at ASC
            LIMIT 1`;
          return rows[0] ?? null;
        }),
      );
      const liveAuthor = typeof live.author_id === "number" && Number.isInteger(live.author_id) && live.author_id > 0
        ? live.author_id
        : null;
      const author = liveAuthor ?? sub?.holder ?? null;
      if (author !== null) {
        const nowIso = iso(ctx.now());
        const leaseId = sub && sub.holder === author ? sub.lease : null;
        tx(ctx.db, () => {
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT OR IGNORE INTO prs (pr, author, state, failing_since, lease, updated_at)
                VALUES (${pr}, ${author}, 'open', NULL, ${leaseId}, ${nowIso})`;
            }),
          );
          // GitHub named the author: as on `pr.opened`, links from anyone else are void, with what they fulfilled.
          if (liveAuthor !== null) voidForeignSubmissions(ctx, pr, liveAuthor, requestId, "system:pr-reconcile");
        });
      }
      checked.set(pr, ctx.now().getTime());
      return;
    }
    checked.delete(pr);
    const mergedAt = live.merged_at && Number.isFinite(Date.parse(live.merged_at)) ? iso(new Date(live.merged_at)) : null;
    handleEvent(ctx, { type: "pr.merged", pr, ...(mergedAt ? { merged_at: mergedAt } : {}) }, requestId);
    res.merged.push(pr);
    return;
  }
  if (!live || live.state === "open") {
    checked.set(pr, ctx.now().getTime());
    return;
  }
  checked.delete(pr);
  if (row.state !== "open") return;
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
    let candidates = yield* Effect.try(() => {
      const db = ctx.db;
      const now = ctx.now();
      // Known closed-unmerged PRs whose verification slot was never freed are repaired locally, without a GitHub call.
      const restored = restoreMisalignmentSlotsForClosedPrs(ctx, {
        requestId: `pr-reconcile-slots-${now.getTime()}`,
        actor: "system:pr-reconcile",
        db,
        now,
      });
      for (const r of restored) if (!res.closed.includes(r.pr)) res.closed.push(r.pr);
      return reconcileCandidateRows(ctx, checked, Number.MAX_SAFE_INTEGER, { now, db });
    });
    if (!candidates.length || signal?.aborted) return res;
    if (reader.openPullNumbers && candidates.length > 25) {
      // Only a failed listing falls back to individual reads. A synchronous throw fails the pass.
      const listing = yield* Effect.try(() => reader.openPullNumbers!());
      const open = yield* Effect.orElseSucceed(listing, () => null);
      if (signal?.aborted) return res;
      if (open) {
        candidates = yield* Effect.try(() => {
          if (signal?.aborted) return [];
          const checkedAt = ctx.now().getTime();
          const missing: Array<{ pr: number; orphan: boolean }> = [];
          for (const c of candidates) {
            if (!c.orphan && open.has(c.pr)) checked.set(c.pr, checkedAt);
            else missing.push(c);
          }
          return missing;
        });
      }
    }
    for (const { pr } of candidates.slice(0, PR_RECONCILE.batch)) {
      if (signal?.aborted) break;
      res.asked++;
      // Any failed read, including a synchronous throw, stops the pass.
      const read = yield* Effect.result(Effect.flatten(Effect.try(() => reader.pull(pr))));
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

// Stateless FetchHttpClient shared by every pull request read; Fetch, TracerPropagationEnabled and Scope are supplied
// per request (as in contentsync.ts).
const fetchClient = HttpClient.withScope(
  Effect.runSync(Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer)),
);

interface GitHubPullsApi {
  readonly repo: string;
  readonly credential: ReadCredential;
  readonly fetchFn: typeof fetch | undefined;
  readonly timeoutMs: number;
}

const unavailable = (reason: string) => new PullReadUnavailable({ reason });

const readToken = (credential: ReadCredential): Effect.Effect<string, PullReadUnavailable> => {
  if (typeof credential === "string") return Effect.succeed(credential);
  return typeof credential.getEffect === "function"
    ? credential.getEffect().pipe(Effect.mapError(() => unavailable("read credential unavailable")))
    : Effect.tryPromise({ try: (signal) => credential(signal), catch: () => unavailable("read credential unavailable") });
};

/** One GET, bounded as a whole (credential, headers and body) by the API's timeout; the response is released after `read`. */
function getRepo<A>(
  api: GitHubPullsApi,
  path: string,
  read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, unknown>,
): Effect.Effect<A, PullReadUnavailable> {
  const url = `https://api.github.com/repos/${api.repo}/${path}`;
  const request = Effect.gen(function* () {
    const token = yield* readToken(api.credential);
    const response = yield* fetchClient.get(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "shrincs-review-api", Authorization: `Bearer ${token}` },
    });
    // Drop a revoked or expired cached token so the next read mints a fresh one (as github.ts and contentsync.ts do).
    if (response.status === 401) invalidateReadCredential(api.credential, token);
    return yield* read(response);
  }).pipe(
    Effect.scoped,
    Effect.timeout(Duration.millis(api.timeoutMs)),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((error) => error instanceof PullReadUnavailable ? error : unavailable(Cause.isTimeoutError(error) ? "timed out" : "request failed")),
  );
  return api.fetchFn ? Effect.provideService(request, FetchHttpClient.Fetch, api.fetchFn) : request;
}

const isOk = (response: HttpClientResponse.HttpClientResponse) => response.status >= 200 && response.status < 300;

const readPull = Effect.fn("GitHubPullReader.pull")(function* (api: GitHubPullsApi, pr: number) {
  return yield* getRepo(api, `pulls/${pr}`, Effect.fnUntraced(function* (response) {
    if (response.status === 404) return null;
    if (!isOk(response)) return yield* unavailable(`HTTP ${response.status}`);
    const body = (yield* response.json) as {
      state?: unknown;
      merged?: unknown;
      merged_at?: unknown;
      user?: { id?: unknown } | null;
    } | null;
    if (body?.state !== "open" && body?.state !== "closed") return yield* unavailable("unexpected pull request state");
    const authorId = typeof body.user?.id === "number" && Number.isInteger(body.user.id) && body.user.id > 0 ? body.user.id : null;
    return {
      state: body.state,
      merged: body.merged === true,
      merged_at: typeof body.merged_at === "string" ? body.merged_at : null,
      ...(authorId !== null ? { author_id: authorId } : {}),
    } satisfies PullState;
  }));
});

const listOpenPullNumbers = Effect.fn("GitHubPullReader.openPullNumbers")(function* (api: GitHubPullsApi) {
  const open = new Set<number>();
  for (let page = 1; page <= MAX_OPEN_PULL_PAGES; page++) {
    const rows = yield* getRepo(api, `pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`, (response) =>
      isOk(response) ? Effect.map(response.json, (rows) => Array.isArray(rows) ? rows : null) : Effect.succeed(null));
    if (!rows) return null;
    for (const row of rows) {
      const num = (row as { number?: unknown } | null)?.number;
      if (typeof num === "number" && Number.isInteger(num) && num > 0) open.add(num);
    }
    if (rows.length < 100) return open;
  }
  // More than MAX_OPEN_PULL_PAGES * 100 open PRs: fall back to per-PR lookups rather than assume missing = closed.
  return null;
});

/** GitHub REST with the API's read credential. Each request, body included, is bounded by `timeoutMs`. */
export class GitHubPullReader implements PullReader {
  private readonly api: GitHubPullsApi;

  constructor(repo: string, credential: ReadCredential, fetchFn?: typeof fetch, timeoutMs = GITHUB_TIMEOUT_MS) {
    this.api = { repo, credential, fetchFn, timeoutMs };
  }

  openPullNumbers(): Effect.Effect<ReadonlySet<number> | null, PullReadUnavailable> {
    return listOpenPullNumbers(this.api);
  }

  pull(pr: number): Effect.Effect<PullState | null, PullReadUnavailable> {
    return readPull(this.api, pr);
  }
}
