// Public queue snapshot and HMAC internal reads for hygiene (approver involvement, REQ-813/REQ-755) and the
// orchestrator (reassignable leases, 01 §8.4). Also the sweeper-driven lease release on `pr.closed` (§7.5).
// Route wiring is in app.ts; shapes are documented in docs/adr/5014-internal-approvals-reassignable-queue.md.
import type { ApproverInvolvement, ApproverInvolvementResult, ReassignableLeaseInfo, ReassignablePage } from "@shrincs/checker/internal-dto";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { clusters, mode } from "./controls.ts";
import { leaseRow, type LeaseRow } from "./leases.ts";
import { effectiveTier, isConflicted, isMaintainer, type PersonRow } from "./people.ts";
import { restoreMisalignmentSlotsForClosedPrs } from "./graveyard-mission.ts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { runSqlSync } from "./sqlite-client.ts";
import { decodeSqlRows, runSqlRead } from "./sqlite-reads.ts";
import { PublicTaskSlots } from "./task-slots.ts";
import { UNBOUNDED, readSlotCounts, singleAnswerKinds, withheldSets } from "./tasks.ts";
import { ApiError, DAY, iso } from "./util.ts";
import { taskWindow } from "./window.ts";

// ---- GET /api/v1/queue ----------------------------------------------------------------------------------

export interface QueueKind {
  kind: string;
  open_tasks: number;
  /** Free slots on open bounded tasks. */
  open_slots: number;
  /** Open tasks with unbounded slots (e.g. unsolicited-finding). */
  unbounded_tasks: number;
}

const decodeQueueTasks = decodeSqlRows(Schema.Struct({ id: Schema.String, kind: Schema.String, slots: PublicTaskSlots }));

/** Active leases include tasks outside the available queue, even when leasing is paused. */
export const readQueue = Effect.fn("Tasks.queue")(function* (ctx: Ctx) {
  const sql = yield* SqlClient.SqlClient;
  const now = iso(ctx.now());
  const byKind = new Map<string, QueueKind>();
  const countsMap = yield* readSlotCounts();
  const strictKinds = new Set(singleAnswerKinds(ctx));
  const strict = strictKinds.size ? withheldSets(ctx) : null;
  const onOffer = sql.literal(taskWindow(ctx).enabled ? "AND backlog = 0" : "");
  const tasks = yield* decodeQueueTasks(yield* sql`SELECT id, kind, slots FROM tasks
    WHERE base_state = 'open' ${onOffer} AND available_at <= ${now} ORDER BY id`);
  for (const t of tasks) {
    const counts = countsMap.get(t.id) ?? { active: 0, fulfilled: 0 };
    if (t.slots !== UNBOUNDED && counts.active + counts.fulfilled >= Number(t.slots)) continue;
    const isStrict = strictKinds.has(t.kind);
    if (isStrict && strict && (strict.answered.has(t.id) || strict.inReview.has(t.id) || strict.held.has(t.id))) continue;
    const k = byKind.get(t.kind) ?? { kind: t.kind, open_tasks: 0, open_slots: 0, unbounded_tasks: 0 };
    k.open_tasks++;
    if (t.slots === UNBOUNDED) k.unbounded_tasks++;
    else k.open_slots += isStrict ? 1 : Math.max(0, Number(t.slots) - counts.active - counts.fulfilled);
    byKind.set(t.kind, k);
  }
  const kinds = [...byKind.values()].sort((a, b) => (a.kind < b.kind ? -1 : 1));
  let active = 0;
  for (const counts of countsMap.values()) active += counts.active;
  return {
    generated_at: now, mode: mode(ctx), open_tasks: kinds.reduce((s, k) => s + k.open_tasks, 0), open_slots: kinds.reduce((s, k) => s + k.open_slots, 0),
    active_leases: active, kinds,
  };
});

/** Synchronous queue summary for domain callers. */
export function queueSnapshot(ctx: Ctx) {
  return runSqlRead(ctx.db, readQueue(ctx));
}

// ---- POST /internal/approvals/involvement -------------------------------------------------------------

const ints = (v: unknown, field: string, max: number, min = 0): number[] => {
  if (v === undefined && min === 0) return [];
  if (!Array.isArray(v) || v.length < min || v.length > max || !v.every((x) => Number.isInteger(x) && x > 0)) throw new ApiError("invalid-input", `${field} must be 1..${max} positive integers`);
  return [...new Set(v as number[])];
};

/** Reported for the record; whether it also makes the approver involved follows the per-author cap (see below). */
export const RING_REASON = "reviewed-author-twice-in-30d";

/**
 * For each approver: effective tier and whether they are involved in the PR (REQ-203 own/co-authored work, REQ-593
 * exclusions applied to the PR's authors). Unknown people are T0 and not involved (they cannot count anyway).
 *
 * `reviewed-author-twice-in-30d` follows the per-author cap `quorum.independence.reviewed_author_per_30d` (ADR 0032
 * decision 1). While the cap is off (0) the reason is listed as information and does not make the approver involved:
 * with a handful of maintainers who all review each other's work it would otherwise disqualify every one of them.
 * With the cap on, an approver at or over it is involved, as a reviewer at the cap is refused the lease. Every other
 * reason always makes the approver involved.
 */
export function approverInvolvement(ctx: Ctx, body: Record<string, unknown>): ApproverInvolvementResult {
  const pr = body.pr;
  const author = body.author;
  if (!Number.isInteger(pr) || (pr as number) <= 0) throw new ApiError("invalid-input", "pr");
  if (!Number.isInteger(author) || (author as number) <= 0) throw new ApiError("invalid-input", "author");
  const prNum = pr as number;
  const approvers = ints(body.approvers, "approvers", 50, 1);
  const authors = [...new Set([author as number, ...ints(body.co_authors, "co_authors", 50)])];
  const since = iso(new Date(ctx.now().getTime() - 30 * DAY));
  const flagged = clusters(ctx);
  const cap30 = Number((ctx.policy.quorum as { independence?: { reviewed_author_per_30d?: number } }).independence?.reviewed_author_per_30d ?? 0);
  const uniqueApprovers = [...new Set(approvers)];
  const { holders, peopleById, ringByReviewer } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const prRows = yield* sql<{ author: number; lease: string | null }>`SELECT author, lease FROM prs WHERE pr = ${prNum}`;
      const prRow = prRows[0];
      if (prRow && !authors.includes(prRow.author)) authors.push(prRow.author);
      // Holders of leases linked to this PR worked on it (REQ-203 "authored or co-authored").
      const leaseId = prRow?.lease ?? "";
      const holderRows = yield* sql<{ holder: number }>`SELECT DISTINCT l.holder FROM leases l WHERE l.id IN (SELECT lease FROM submissions WHERE pr = ${prNum}) OR l.id = ${leaseId}`;
      const holders = new Set(holderRows.map((r) => r.holder));
      const peopleById = new Map<number, PersonRow>();
      if (uniqueApprovers.length > 0) {
        const peopleRows = yield* sql<PersonRow>`SELECT * FROM people WHERE id IN ${sql.in(uniqueApprovers)}`;
        for (const row of peopleRows) {
          peopleById.set(row.id, row);
        }
      }
      const ringByReviewer = new Map<number, number>();
      if (uniqueApprovers.length > 0 && authors.length > 0) {
        const ringRows = yield* sql<{ reviewer: number; author: number; n: number }>`
          SELECT reviewer, author, COUNT(DISTINCT subject) AS n FROM review_history
          WHERE reviewer IN ${sql.in(uniqueApprovers)} AND author IN ${sql.in(authors)} AND reviewer <> author AND at >= ${since}
          GROUP BY reviewer, author`;
        for (const r of ringRows) {
          if (r.n >= 2) ringByReviewer.set(r.reviewer, Math.max(ringByReviewer.get(r.reviewer) ?? 0, r.n));
        }
      }
      return { holders, peopleById, ringByReviewer };
    }),
  );
  const authorSet = new Set(authors);
  const out = approvers.map((id): ApproverInvolvement => {
    const p = peopleById.get(id);
    const reasons: string[] = [];
    let ring = 0; // most distinct subjects by one of the PR's authors this approver reviewed in 30 days (2 or more)
    if (authorSet.has(id)) reasons.push("author");
    if (holders.has(id)) reasons.push("lease-holder");
    if (p) {
      if (isConflicted(ctx, p)) reasons.push("conflicts-register");
      if (p.suspended_reason) reasons.push("suspended");
      ring = ringByReviewer.get(id) ?? 0;
      if (ring > 0) reasons.push(RING_REASON);
      if (flagged.some((m) => m.includes(id) && authors.some((a) => a !== id && m.includes(a)))) reasons.push("flagged-cluster");
    }
    return { user_id: id, known: !!p, tier: p ? effectiveTier(ctx, p) : "T0", maintainer: isMaintainer(ctx, id), involved: reasons.some((r) => r !== RING_REASON) || (cap30 > 0 && ring >= cap30), reasons };
  });
  return { pr: pr as number, authors, approvers: out };
}

// ---- GET /internal/leases/reassignable ----------------------------------------------------------------

export const REASSIGNABLE_MAX = 500;

export function reassignableLeases(ctx: Ctx, q: { after?: string; limit?: string }): ReassignablePage {
  const limit = q.limit === undefined ? 100 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > REASSIGNABLE_MAX) throw new ApiError("invalid-input", `limit must be 1..${REASSIGNABLE_MAX}`);
  const after = q.after ?? "";
  if (after && !/^[A-Z]+-\d{1,12}$/.test(after)) throw new ApiError("invalid-input", "after");
  const pageLimit = limit + 1;
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<LeaseRow>`SELECT * FROM leases WHERE state IN ('expired','released') AND reassigned_at IS NULL AND id > ${after} ORDER BY id LIMIT ${pageLimit}`;
    }),
  );
  const page = rows.slice(0, limit);
  return {
    leases: page.map((l): ReassignableLeaseInfo => ({ id: l.id, task: l.task, slot: l.slot, kind: l.kind, state: l.state as "expired" | "released", reassigned: false, release_reason: l.release_reason, ended_at: l.ended_at })),
    next_after: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

// ---- pr.closed lease release (sweeper, §7.5) ----------------------------------------------------------

/**
 * Release the lease linked to a closed PR with the sweeper's reason code. Idempotent; no-op when not active.
 * A plain close (no `lease_release`) still restores a misalignment verification slot whose fulfilled closing link
 * was closed unmerged without a recorded check; regular task leases keep the closed-unmerged policy (§4.1).
 */
export function releaseOnClose(ctx: Ctx, pr: number, ev: Record<string, unknown>, requestId: string): Record<string, unknown> | null {
  const code = ev.lease_release;
  if (code === undefined) {
    const [restored] = restoreMisalignmentSlotsForClosedPrs(ctx, { pr, requestId, actor: "internal:webhook" });
    return restored
      ? { lease: restored.lease, released: true, release_reason: "no-progress", slot_restored: true, misalignment_id: restored.misalignment_id }
      : null;
  }
  if (typeof code !== "string" || !ctx.policy.leases.release_reasons.includes(code)) throw new ApiError("invalid-input", `lease_release must be one of ${ctx.policy.leases.release_reasons.join(",")}`);
  const closeReason = typeof ev.reason === "string" ? ev.reason.slice(0, 200) : null;
  let id = typeof ev.lease === "string" ? ev.lease : null;
  if (!id) {
    id = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const prRows = yield* sql<{ lease: string | null }>`SELECT lease FROM prs WHERE pr = ${pr}`;
        if (prRows[0]?.lease) return prRows[0].lease;
        const subRows = yield* sql<{ lease: string }>`SELECT lease FROM submissions WHERE pr = ${pr} ORDER BY at DESC LIMIT 1`;
        return subRows[0]?.lease ?? null;
      }),
    );
  }
  if (!id) return { lease: null, released: false, reason: "no-linked-lease" };
  const l = leaseRow(ctx, id);
  if (!l) return { lease: id, released: false, reason: "not-found" };
  // `ev.lease` comes from the closed PR's head branch name. Release only a lease this PR is really tied to: one
  // with a submission for it, or the lease the gate recorded for a PR its holder wrote.
  const leaseIdForCheck = l.id;
  const tied = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM submissions WHERE lease = ${leaseIdForCheck} AND pr = ${pr}
        UNION ALL SELECT 1 AS x FROM prs WHERE pr = ${pr} AND lease = ${leaseIdForCheck} AND author = ${l.holder} LIMIT 1`;
      return rows.length > 0;
    }),
  );
  if (!tied) return { lease: id, released: false, reason: "lease-not-linked-to-pr" };
  if (l.state !== "active" && l.state !== "fulfilled") return { lease: id, released: false, reason: `lease-${l.state}` };
  if (l.state === "fulfilled") {
    const otherLive = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM submissions s LEFT JOIN prs p ON p.pr = s.pr
          WHERE s.lease = ${l.id} AND s.pr != ${pr} AND s.closing = 1 AND COALESCE(p.state, 'open') IN ('open', 'merged') LIMIT 1`;
        return rows.length > 0;
      }),
    );
    if (otherLive) return { lease: id, released: false, reason: "other-open-or-merged-submission" };
  }
  const priorState = l.state;
  const now = iso(ctx.now());
  const leaseId = id;
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE leases SET state = 'released', release_reason = ${code}, ended_at = ${now} WHERE id = ${leaseId}`;
    }),
  );
  appendAudit(ctx.db, {
    at: now, actor: "internal:webhook", op: "lease.release", object: id, prior_state: priorState, new_state: "released", reason: code, request_id: requestId,
    data: { ended_at: now, release_reason: code, pr, close_reason: closeReason },
  });
  return { lease: id, released: true, release_reason: code, close_reason: closeReason };
}
