// The active task window (ADR 0041; owner direction 2026-12-13: "Can we make it so the API doesnt have to load all
// tasks?"). Only a bounded number of question tasks is on offer at a time. An open task of a windowed kind
// (policy dispatch.active_window.kinds) is either active (`tasks.backlog = 0`, issued as before) or in the backlog
// (`backlog = 1`: open, not offered by next-task, a claim by name refused). The dispatcher reads active rows only,
// through an index that holds no backlog row, so its work per call no longer grows with the number of waiting tasks.
// When fewer than `refill_below` windowed tasks are on offer, the sweep promotes backlog tasks until `size` are.
//
// Every change of the flag is in the audit log, so a rebuild reproduces the same active set (`replayWindow`):
// `task.import` / `task.synthesize` carry `backlog: true` for a task that entered the backlog, `window.promote` lists
// the tasks of one promotion batch, `window.trim` the tasks kept when the window was applied to an overfull queue,
// and `window.release` records the flags cleared when the window is switched off or a kind leaves it.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { pickPromotions, windowArea, windowPolicy, type WindowCandidate, type WindowPolicy } from "@shrincs/checker";
import { appendAudit, suppressed, type AuditEntry } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { tx, type Db } from "./db.ts";
import { TitleIndex } from "./dedup.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { answeredOrPendingTaskIds } from "./tasks.ts";
import { iso, parseJson } from "./util.ts";

/** Audit object of every window entry. */
export const WINDOW_OBJECT = "task-window";
export const WINDOW_PROMOTE = "window.promote";
export const WINDOW_TRIM = "window.trim";
export const WINDOW_RELEASE = "window.release";
/** Reason given when a backlog task is claimed by name (`task-not-open: backlog; ...`). */
export const BACKLOG_REFUSAL = "backlog; it is offered when the active set has room";
/**
 * A promotion reads at most `need * PROMOTION_POOL_FACTOR` backlog tasks (best first) and spreads its picks over the
 * areas found among them. The factor bounds the cost of one promotion whatever the size of the backlog.
 */
export const PROMOTION_POOL_FACTOR = 8;

/** The queue is trimmed to `size` when more than this many times `size` are on offer. */
export const TRIM_ABOVE_SIZES = 2;

/**
 * A question-sourcing task (ADR 0040, subject `<area>#sourcing`) is never windowed: it is the refill itself and must
 * be offered at once. Written out here, not imported from replenish.ts, so this module depends on no task code.
 */
const SOURCING_SUFFIX = "#sourcing";
const MISALIGNMENT_SUFFIX = "#misalignment";
const SOURCING_LIKE = `%${SOURCING_SUFFIX}`;
const MISALIGNMENT_LIKE = `%${MISALIGNMENT_SUFFIX}`;

interface Windowable {
  kind: string;
  synthetic?: number | null;
  subject?: string | null;
  slots?: number;
}

export const taskWindow = (ctx: Ctx): WindowPolicy => windowPolicy(ctx.policy);

/** Whether the window applies to this task: its kind is listed, it has bounded slots and it is not a sourcing or misalignment task. */
export function windowed(pol: WindowPolicy, t: Windowable): boolean {
  const unwindowedSynthetic = t.synthetic === 1 && (!!t.subject?.endsWith(SOURCING_SUFFIX) || !!t.subject?.endsWith(MISALIGNMENT_SUFFIX));
  return pol.enabled && pol.kinds.includes(t.kind) && t.slots !== 0 && !unwindowedSynthetic;
}

/** Whether an open task waits in the backlog. Always false while the window is switched off. */
export function isBacklogged(ctx: Ctx, t: { base_state: string; backlog?: number | null }): boolean {
  return t.backlog === 1 && t.base_state === "open" && taskWindow(ctx).enabled;
}

/**
 * The areas of the windowed tasks on offer now, one entry per task: open, active, no active or fulfilled lease, and
 * no open or merged answer PR. Reads active rows only. Its length is the number the window keeps between
 * `refill_below` and `size`.
 */
function onOfferAreas(ctx: Ctx, pol: WindowPolicy): string[] {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ targets: string }>`SELECT t.targets FROM tasks t INDEXED BY tasks_active_available
        WHERE t.base_state = 'open' AND t.backlog = 0 AND t.kind IN ${sql.in(pol.kinds)} AND t.slots > 0
          AND (t.synthetic = 0 OR t.subject IS NULL OR (t.subject NOT LIKE ${SOURCING_LIKE} AND t.subject NOT LIKE ${MISALIGNMENT_LIKE}))
          AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = t.id AND (l.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s LEFT JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') IN ('open','merged')) OR EXISTS (SELECT 1 FROM prs p WHERE p.lease = l.id AND p.state IN ('open','merged'))))`;
    }),
  );
  return rows.map((r) => windowArea(parseJson<unknown>(r.targets, [])));
}

interface ActiveWindowRow {
  id: string;
  kind: string;
  title: string;
  targets: string;
  on_offer: number;
}

/** All open active-window rows of `pol.kinds`, tagging which ones are currently on offer (one index scan). */
function activeWindowRows(ctx: Ctx, pol: WindowPolicy): ReadonlyArray<ActiveWindowRow> {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<ActiveWindowRow>`SELECT t.id, t.kind, t.title, t.targets, CASE WHEN NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = t.id AND (l.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s LEFT JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') IN ('open','merged')) OR EXISTS (SELECT 1 FROM prs p WHERE p.lease = l.id AND p.state IN ('open','merged')))) THEN 1 ELSE 0 END AS on_offer
        FROM tasks t INDEXED BY tasks_active_available
        WHERE t.base_state = 'open' AND t.backlog = 0 AND t.kind IN ${sql.in(pol.kinds)} AND t.slots > 0
          AND (t.synthetic = 0 OR t.subject IS NULL OR (t.subject NOT LIKE ${SOURCING_LIKE} AND t.subject NOT LIKE ${MISALIGNMENT_LIKE}))`;
    }),
  );
}

/** Windowed tasks on offer now (see `onOfferAreas`). */
export function windowOnOffer(ctx: Ctx, pol: WindowPolicy = taskWindow(ctx)): number {
  return pol.enabled ? onOfferAreas(ctx, pol).length : 0;
}

export const BACKLOG_COUNT_SQL = "SELECT COUNT(*) AS n FROM tasks INDEXED BY tasks_backlog_kind WHERE base_state = 'open' AND backlog = 1";
/** The promotion's read of the backlog: best first, straight from the index, skipping tasks with live/merged PRs, `LIMIT` rows and no more. */
export const PROMOTION_POOL_SQL = `SELECT id, kind, title, priority, available_at, targets FROM tasks INDEXED BY tasks_backlog_order
       WHERE base_state = 'open' AND backlog = 1 AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = tasks.id AND (l.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s LEFT JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') IN ('open','merged')) OR EXISTS (SELECT 1 FROM prs p WHERE p.lease = l.id AND p.state IN ('open','merged'))))
       ORDER BY priority DESC, available_at, id LIMIT ?`;

/** Open tasks waiting in the backlog. Counted from the backlog index; no task row is read. */
export function backlogCount(ctx: Ctx, kinds?: readonly string[]): number {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = kinds && kinds.length > 0
        ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM tasks INDEXED BY tasks_backlog_kind WHERE base_state = 'open' AND backlog = 1 AND kind IN ${sql.in(kinds)}`
        : yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM tasks INDEXED BY tasks_backlog_kind WHERE base_state = 'open' AND backlog = 1`;
      return rows[0]?.n ?? 0;
    }),
  );
}

// ---- placing a new task --------------------------------------------------------------------------------------------

/** Room left in the active set during one import, so a thousand new tasks cost one count and not a thousand. */
const placement = new WeakMap<Db, { room: number | null }>();

/** Run `fn` (an import) with one shared count of the room in the active set. */
export function withPlacement<T>(ctx: Ctx, fn: () => T): T {
  if (placement.has(ctx.db)) return fn();
  placement.set(ctx.db, { room: null });
  try {
    return fn();
  } finally {
    placement.delete(ctx.db);
  }
}

/**
 * The `backlog` value of a task that is being created: 0 (active) when the window does not apply to it or the active
 * set has room, 1 (backlog) when `size` windowed tasks are already on offer. During a rebuild every task starts
 * active: the replayed audit entries then set each flag as it was recorded.
 */
export function placeNewTask(ctx: Ctx, t: Windowable): 0 | 1 {
  const pol = taskWindow(ctx);
  if (!windowed(pol, t) || suppressed.has(ctx.db)) return 0;
  const session = placement.get(ctx.db);
  const room = session?.room ?? pol.size - onOfferAreas(ctx, pol).length;
  if (session) session.room = room > 0 ? room - 1 : room;
  return room > 0 ? 0 : 1;
}

// ---- the rule ------------------------------------------------------------------------------------------------------

export interface WindowResult {
  /** False when the window was checked less than `check_interval_seconds` ago and nothing was done. */
  ran: boolean;
  /** Windowed tasks on offer before any promotion; null when the window is off. */
  on_offer: number | null;
  promoted: string[];
  /** Tasks moved to the backlog because far more than `size` were on offer (the window's first use). */
  demoted: number;
  /** Backlog flags cleared because the window is off or a kind left it. */
  released: number;
}

const lastRun = new WeakMap<Db, number>();
const kindsChecked = new WeakMap<Db, string>();

/**
 * Every flagged task of a kind not in `kinds` becomes active again (`kinds` empty: every flagged task). Closed tasks
 * are cleared too, so one that reopens later does not come back as backlog.
 */
function releaseUnlisted(db: Db, kinds: readonly string[]): number {
  return runSqlSync(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const res = (kinds.length > 0
        ? yield* sql`UPDATE tasks SET backlog = 0 WHERE backlog = 1 AND kind NOT IN ${sql.in(kinds)}`.raw
        : yield* sql`UPDATE tasks SET backlog = 0 WHERE backlog = 1`.raw) as { changes: number | bigint };
      return Number(res.changes);
    }),
  );
}

/**
 * Every windowable task of `kinds` that is not in `kept` (which includes any `prs.lease`-protected tasks recorded on
 * the trim audit entry), has no active or fulfilled lease, and has no submission goes to the backlog. Depends only on
 * audited tables (`tasks`, `leases`, `submissions`) so `replayWindow` reproduces the exact same active set (REQ-614).
 */
function demoteAllBut(db: Db, kinds: readonly string[], kept: readonly string[]): number {
  if (!kinds.length) return 0;
  const keptJson = JSON.stringify(kept);
  return runSqlSync(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const res = (yield* sql`UPDATE tasks SET backlog = 1
        WHERE backlog = 0 AND kind IN ${sql.in(kinds)} AND slots > 0
          AND (synthetic = 0 OR subject IS NULL OR (subject NOT LIKE ${SOURCING_LIKE} AND subject NOT LIKE ${MISALIGNMENT_LIKE}))
          AND id NOT IN (SELECT value FROM json_each(${keptJson}))
          AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = tasks.id AND (l.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s WHERE s.lease = l.id)))`.raw) as { changes: number | bigint };
      return Number(res.changes);
    }),
  );
}

function promote(db: Db, ids: readonly string[]): void {
  if (!ids.length) return;
  const idsJson = JSON.stringify(ids);
  runSqlSync(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE tasks SET backlog = 0 WHERE backlog = 1 AND id IN (SELECT value FROM json_each(${idsJson}))`;
    }),
  );
}

const candidate = (r: { id: string; priority: number; available_at: string; targets: string }): WindowCandidate =>
  ({ id: r.id, priority: r.priority, since: r.available_at, area: windowArea(parseJson<unknown>(r.targets, [])) });

const loadOf = (areas: readonly string[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const a of areas) m.set(a, (m.get(a) ?? 0) + 1);
  return m;
};

/**
 * The window rule. Called from the sweep (timer, next-task, claim), at most every `check_interval_seconds` unless
 * `force`.
 * - Switched off: any task still flagged becomes active again (one `window.release` entry); nothing else is read.
 * - A queue far too large for the window (more than `TRIM_ABOVE_SIZES` times `size` on offer: the first sweep after
 *   the window is switched on, or after `size` was cut): the best `size` tasks stay, in promotion order, and every
 *   other untouched windowed task goes to the backlog (one `window.trim` entry). A task with an active or fulfilled
 *   lease or a submission is never moved. Leases that end put their tasks back on offer, so a few more than `size`
 *   is normal and is left to drain.
 * - Fewer than `refill_below` on offer: backlog tasks are promoted until `size` are on offer, highest priority first,
 *   then oldest, spread over areas (`pickPromotions`). One `window.promote` entry per batch.
 */
export function refillWindow(ctx: Ctx, requestId: string, opts: { force?: boolean } = {}): WindowResult {
  const pol = taskWindow(ctx);
  const db = ctx.db;
  const out: WindowResult = { ran: false, on_offer: null, promoted: [], demoted: 0, released: 0 };
  const now = ctx.now().getTime();
  const last = lastRun.get(db);
  if (!opts.force && last !== undefined && now - last < pol.check_interval_seconds * 1000 && now >= last) return out;
  lastRun.set(db, now);
  out.ran = true;
  const at = iso(ctx.now());
  if (!pol.enabled) {
    const anyBacklog = runSqlRead(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM tasks INDEXED BY tasks_backlog_kind WHERE base_state = 'open' AND backlog = 1 LIMIT 1`;
        return rows.length > 0;
      }),
    );
    if (!anyBacklog) return out;
    tx(db, () => {
      out.released = releaseUnlisted(db, []);
      appendAudit(db, { at, actor: "system:window", op: WINDOW_RELEASE, object: WINDOW_OBJECT, new_state: "off", request_id: requestId, reason: "window-off", data: { kinds: [], released: out.released } });
    });
    return out;
  }
  tx(db, () => {
    // A kind that left the window (a policy change, so once per process and configuration) gets its tasks back.
    const key = pol.kinds.join(",");
    if (kindsChecked.get(db) !== key) {
      kindsChecked.set(db, key);
      out.released = releaseUnlisted(db, pol.kinds);
      if (out.released > 0) appendAudit(db, { at, actor: "system:window", op: WINDOW_RELEASE, object: WINDOW_OBJECT, new_state: "on", request_id: requestId, reason: "kinds-changed", data: { kinds: pol.kinds, released: out.released } });
    }
    const activeRows = activeWindowRows(ctx, pol);
    const areas = activeRows.filter((r) => r.on_offer === 1).map((r) => windowArea(parseJson<unknown>(r.targets, [])));
    out.on_offer = areas.length;
    if (areas.length > pol.size * TRIM_ABOVE_SIZES) {
      const trimLimit = pol.size * PROMOTION_POOL_FACTOR;
      const pool = runSqlRead(
        db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ id: string; priority: number; available_at: string; targets: string }>`SELECT t.id, t.priority, t.available_at, t.targets FROM tasks t INDEXED BY tasks_active_available
            WHERE t.base_state = 'open' AND t.backlog = 0 AND t.kind IN ${sql.in(pol.kinds)} AND t.slots > 0
              AND (t.synthetic = 0 OR t.subject IS NULL OR (t.subject NOT LIKE ${SOURCING_LIKE} AND t.subject NOT LIKE ${MISALIGNMENT_LIKE}))
              AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = t.id AND (l.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s WHERE s.lease = l.id) OR EXISTS (SELECT 1 FROM prs p WHERE p.lease = l.id)))
            ORDER BY t.priority DESC, t.available_at, t.id LIMIT ${trimLimit}`;
        }),
      );
      const kept = pickPromotions(pool.map(candidate), pol.size);
      // Tasks kept active solely because of a gate-linked PR (`prs.lease`, which is not audited) are recorded in
      // `protected` so `replayWindow` reproduces the exact same active set on rebuild (REQ-614).
      const prProtected = runSqlRead(
        db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ id: string }>`SELECT DISTINCT t.id FROM prs p
            JOIN leases l ON l.id = p.lease
            JOIN tasks t ON t.id = l.task
            WHERE t.backlog = 0 AND t.kind IN ${sql.in(pol.kinds)} AND t.slots > 0
              AND (t.synthetic = 0 OR t.subject IS NULL OR (t.subject NOT LIKE ${SOURCING_LIKE} AND t.subject NOT LIKE ${MISALIGNMENT_LIKE}))
              AND NOT EXISTS (SELECT 1 FROM leases l2 WHERE l2.task = t.id AND (l2.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s WHERE s.lease = l2.id)))
            ORDER BY t.id`;
          return rows.map((r) => r.id);
        }),
      );
      out.demoted = demoteAllBut(db, pol.kinds, prProtected.length ? [...kept, ...prProtected] : kept);
      appendAudit(db, { at, actor: "system:window", op: WINDOW_TRIM, object: WINDOW_OBJECT, new_state: String(kept.length), request_id: requestId, reason: "far-more-on-offer-than-size",
        data: { kinds: pol.kinds, size: pol.size, on_offer_before: areas.length, kept, ...(prProtected.length ? { protected: prProtected } : {}), demoted: out.demoted } });
      return;
    }
    if (areas.length >= pol.refill_below) return;
    const need = pol.size - areas.length;
    const poolLimit = need * PROMOTION_POOL_FACTOR;
    const pool = runSqlRead(
      db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: string; kind: string; title: string; priority: number; available_at: string; targets: string }>`SELECT id, kind, title, priority, available_at, targets FROM tasks INDEXED BY tasks_backlog_order
       WHERE base_state = 'open' AND backlog = 1 AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task = tasks.id AND (l.state IN ('active','fulfilled') OR EXISTS (SELECT 1 FROM submissions s LEFT JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') IN ('open','merged')) OR EXISTS (SELECT 1 FROM prs p WHERE p.lease = l.id AND p.state IN ('open','merged'))))
       ORDER BY priority DESC, available_at, id LIMIT ${poolLimit}`;
      }),
    );
    const { answered, pending } = answeredOrPendingTaskIds(ctx);
    const seenByKind = new Map<string, TitleIndex>();
    const seenFor = (kind: string): TitleIndex => {
      let idx = seenByKind.get(kind);
      if (!idx) { idx = new TitleIndex(ctx.policy); seenByKind.set(kind, idx); }
      return idx;
    };
    for (const r of activeRows) seenFor(r.kind).add(r.id, r.title);
    const eligible: { id: string; title: string; priority: number; available_at: string; targets: string }[] = [];
    for (const r of pool) {
      if (answered.has(r.id) || pending.has(r.id)) continue;
      const seen = seenFor(r.kind);
      if (seen.match(r.title, r.id)) continue;
      seen.add(r.id, r.title);
      eligible.push(r);
    }
    out.promoted = pickPromotions(eligible.map(candidate), need, loadOf(areas));
    if (!out.promoted.length) return;
    promote(db, out.promoted);
    appendAudit(db, { at, actor: "system:window", op: WINDOW_PROMOTE, object: WINDOW_OBJECT, new_state: String(out.promoted.length), request_id: requestId, reason: "on-offer-below-refill-mark",
      data: { on_offer_before: areas.length, refill_below: pol.refill_below, size: pol.size, backlog_left: backlogCount(ctx), tasks: out.promoted } });
  });
  return out;
}

// ---- status --------------------------------------------------------------------------------------------------------

export interface WindowStatus {
  enabled: true;
  size: number;
  refill_below: number;
  kinds: string[];
  /** Windowed tasks that can be issued now: open, active, no active or fulfilled lease. */
  on_offer: number;
  /** Open windowed tasks in the active set, the ones being worked on or awaiting an outcome included. */
  active: number;
  /** Open tasks waiting in the backlog. They are not listed in the snapshot. */
  backlog: number;
}

/** Counts for the status output, or undefined while the window is off (the status then has no such key). */
export function windowStatus(ctx: Ctx): WindowStatus | undefined {
  const pol = taskWindow(ctx);
  if (!pol.enabled) return undefined;
  const active = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM tasks t INDEXED BY tasks_active_available
        WHERE t.base_state = 'open' AND t.backlog = 0 AND t.kind IN ${sql.in(pol.kinds)} AND t.slots > 0
          AND (t.synthetic = 0 OR t.subject IS NULL OR (t.subject NOT LIKE ${SOURCING_LIKE} AND t.subject NOT LIKE ${MISALIGNMENT_LIKE}))`;
      return rows[0]?.n ?? 0;
    }),
  );
  return { enabled: true, size: pol.size, refill_below: pol.refill_below, kinds: pol.kinds, on_offer: windowOnOffer(ctx, pol), active, backlog: backlogCount(ctx) };
}

// ---- rebuild (REQ-614) ---------------------------------------------------------------------------------------------

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Replay one audit entry's effect on the backlog flag. Returns true when the entry is a window entry. The statements
 * are the ones the live rule ran, on the leases and submissions replayed up to this entry, so the rebuilt active set
 * is the recorded one.
 */
export function replayWindow(ctx: Ctx, e: AuditEntry): boolean {
  const d = (e.data ?? {}) as Record<string, unknown>;
  switch (e.op) {
    case WINDOW_PROMOTE:
      promote(ctx.db, strings(d.tasks));
      return true;
    case WINDOW_TRIM:
      demoteAllBut(ctx.db, strings(d.kinds), [...strings(d.kept), ...strings(d.protected)]);
      return true;
    case WINDOW_RELEASE:
      releaseUnlisted(ctx.db, strings(d.kinds));
      return true;
    default:
      return false;
  }
}

/** Replay the placement of a created task (`task.import`, `task.synthesize`): backlog when the entry says so, active otherwise. */
export function replayPlacement(ctx: Ctx, e: AuditEntry): boolean {
  const backlog = (e.data as Record<string, unknown> | null | undefined)?.backlog === true;
  const flag = backlog ? 1 : 0;
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE tasks SET backlog = ${flag} WHERE id = ${e.object}`;
    }),
  );
  return backlog;
}
