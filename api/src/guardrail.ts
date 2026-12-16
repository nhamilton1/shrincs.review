// Guardrail releases (ADR 0043; owner direction 2026-12-13). A contributor's model sometimes refuses security work
// that the review needs done. The holder then releases the lease with reason `guardrail` and asks for another task:
// no cooldown, no slot penalty, the same task is not offered to them again, and the release is paid like a null
// result within a small daily cap. How often each model stops on each kind of task is public, so a contributor can
// see where their model is productive before they claim anything.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { GuardrailHeldTask, GuardrailRow, GuardrailStats } from "../../checker/src/snapshot.ts";
import type { AgentDeclaration } from "../../checker/src/model.ts";
import type { Ctx } from "./context.ts";
import type { LeaseRow } from "./leases.ts";
import { postLedger } from "./ops.ts";
import { onProbation, personRow } from "./people.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { GUARDRAIL_REASON, iso, parseJson } from "./util.ts";

export { GUARDRAIL_REASON };

/** Ledger event of a paid guardrail release; the subject is the lease. Not an accepted output for tiers. */
export const GUARDRAIL_EVENT = "guardrail-release";
/** Most rows `guardrailStats` returns (kind and model pairs, most leases first). */
const STATS_ROWS = 300;
const MODEL_MAX = 80;

/** Default for `guardrail.held_from_model_pattern`: Anthropic and OpenAI model names, as agents declare them. */
export const HELD_FROM_DEFAULT = "claude|opus|sonnet|haiku|fable|mythos|anthropic|gpt|codex|openai|(^|[^a-z0-9])o[1-9]([^a-z0-9]|$)";

export interface GuardrailPolicy {
  centipoints: number; pay_per_person_per_day: number; note_required: boolean;
  /** Different people whose guardrail releases put a task on hold. 0 = holds off. */
  hold_after_releases: number;
  /** A held task is not issued to an agent whose declared model (or a subagent's) matches this. */
  heldFrom: RegExp | null;
}

/** `policy/points.yaml` `guardrail_release` and `policy/leases.yaml` `guardrail`. Absent keys: no pay, 3 a day, note required. */
export function guardrailPolicy(ctx: Ctx): GuardrailPolicy {
  const g = (ctx.policy.leases as unknown as { guardrail?: { pay_per_person_per_day?: unknown; note_required?: unknown; hold_after_releases?: unknown; held_from_model_pattern?: unknown } }).guardrail ?? {};
  const holdAfter = Number(g.hold_after_releases ?? 1);
  const pattern = typeof g.held_from_model_pattern === "string" ? g.held_from_model_pattern : HELD_FROM_DEFAULT;
  let heldFrom: RegExp | null = null;
  try { heldFrom = pattern ? new RegExp(pattern, "i") : null; } catch { heldFrom = new RegExp(HELD_FROM_DEFAULT, "i"); }
  const cp = Number((ctx.policy.points as Record<string, unknown>).guardrail_release ?? 0);
  const perDay = Number(g.pay_per_person_per_day ?? 3);
  return {
    centipoints: Number.isInteger(cp) && cp > 0 ? cp : 0,
    pay_per_person_per_day: Number.isInteger(perDay) && perDay >= 0 ? perDay : 3,
    note_required: g.note_required !== false,
    hold_after_releases: Number.isInteger(holdAfter) && holdAfter >= 0 ? holdAfter : 1,
    heldFrom,
  };
}

/** Whether a held task is kept from this agent: its declared model, or one of its subagents', matches the pattern. */
export function heldFromAgent(ctx: Ctx, agent: Pick<AgentDeclaration, "model" | "subagents">): boolean {
  const re = guardrailPolicy(ctx).heldFrom;
  if (!re) return false;
  return [agent.model, ...(agent.subagents ?? []).map((s) => s.model)].some((m) => typeof m === "string" && re.test(m));
}

export interface GuardrailReleaseHolderRow {
  task: string;
  holder: number;
  agent: string | null;
  probation_started: string | null;
  suspended_reason: string | null;
  /** Effective probation state resolved by `withEffectiveGuardrailProbation`; overrides the raw stored start when present. */
  on_probation?: boolean;
}

/** Replace the raw probation_started column on guardrail release rows with the person's effective probation state. */
export function withEffectiveGuardrailProbation(
  ctx: Ctx,
  rows: readonly GuardrailReleaseHolderRow[],
): GuardrailReleaseHolderRow[] {
  const cache = new Map<number, boolean>();
  return rows.map((r) => {
    let on = cache.get(r.holder);
    if (on === undefined) {
      const p = personRow(ctx, r.holder);
      on = p ? onProbation(ctx, p) : r.probation_started !== null;
      cache.set(r.holder, on);
    }
    return { ...r, on_probation: on };
  });
}

export function releaseQualifiesForHold(pol: GuardrailPolicy, r: GuardrailReleaseHolderRow): boolean {
  if ((r.on_probation ?? Boolean(r.probation_started)) || r.suspended_reason) return false;
  if (!pol.heldFrom) return true;
  const parsed = parseJson<Pick<AgentDeclaration, "model" | "subagents"> | null>(r.agent, null);
  if (!parsed) return false;
  return [parsed.model, ...(parsed.subagents ?? []).map((s) => s?.model)].some(
    (m) => typeof m === "string" && pol.heldFrom!.test(m),
  );
}

export function heldTaskIdsFromReleases(
  pol: GuardrailPolicy,
  rows: Iterable<GuardrailReleaseHolderRow>,
): Set<string> {
  const out = new Set<string>();
  if (pol.hold_after_releases <= 0) return out;
  const byTask = new Map<string, Set<number>>();
  for (const r of rows) {
    if (!releaseQualifiesForHold(pol, r)) continue;
    let holders = byTask.get(r.task);
    if (!holders) {
      holders = new Set();
      byTask.set(r.task, holders);
    }
    holders.add(r.holder);
  }
  for (const [taskId, holders] of byTask) {
    if (holders.size >= pol.hold_after_releases) out.add(taskId);
  }
  return out;
}

/**
 * Tasks on hold: at least `hold_after_releases` distinct non-probation/non-suspended holders whose declared agent
 * actually matches `heldFrom` released them with reason `guardrail`, plus all `#misalignment` 5-agent verification
 * tasks (which are pre-held from guardrailed models from creation so only open-weight models and Gemini verify them).
 */
export function guardrailHeldTaskIds(ctx: Ctx): Set<string> {
  const pol = guardrailPolicy(ctx);
  if (!pol.heldFrom && pol.hold_after_releases <= 0) return new Set();
  const { preHeld, releaseRows } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const preHeld: string[] = [];
      if (pol.heldFrom) {
        const misalignmentRows = yield* sql<{ task: string }>`SELECT id AS task FROM tasks WHERE synthetic = 1 AND subject LIKE '%#misalignment'`;
        for (const r of misalignmentRows) preHeld.push(r.task);
      }
      const releaseRows = pol.hold_after_releases > 0
        ? yield* sql<GuardrailReleaseHolderRow>`
          SELECT l.task, l.holder, l.agent, p.probation_started, p.suspended_reason
          FROM leases l
          LEFT JOIN people p ON p.id = l.holder
          WHERE l.state = 'released' AND l.release_reason = ${GUARDRAIL_REASON}`
        : [];
      return { preHeld, releaseRows };
    }),
  );
  const out = new Set<string>(preHeld);
  for (const taskId of heldTaskIdsFromReleases(pol, withEffectiveGuardrailProbation(ctx, releaseRows))) out.add(taskId);
  return out;
}

export function isGuardrailHeld(ctx: Ctx, task: string): boolean {
  const pol = guardrailPolicy(ctx);
  if (!pol.heldFrom && pol.hold_after_releases <= 0) return false;
  const { preHeld, releaseRows } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (pol.heldFrom) {
        const misalignment = yield* sql<{ x: number }>`SELECT 1 AS x FROM tasks WHERE id = ${task} AND synthetic = 1 AND subject LIKE '%#misalignment'`;
        if (misalignment.length > 0) return { preHeld: true, releaseRows: [] as GuardrailReleaseHolderRow[] };
      }
      if (pol.hold_after_releases <= 0) return { preHeld: false, releaseRows: [] as GuardrailReleaseHolderRow[] };
      const releaseRows = yield* sql<GuardrailReleaseHolderRow>`
        SELECT l.task, l.holder, l.agent, p.probation_started, p.suspended_reason
        FROM leases l
        LEFT JOIN people p ON p.id = l.holder
        WHERE l.task = ${task} AND l.state = 'released' AND l.release_reason = ${GUARDRAIL_REASON}`;
      return { preHeld: false, releaseRows };
    }),
  );
  if (preHeld) return true;
  const holders = new Set<number>();
  for (const r of withEffectiveGuardrailProbation(ctx, releaseRows)) {
    if (releaseQualifiesForHold(pol, r)) holders.add(r.holder);
  }
  return holders.size >= pol.hold_after_releases;
}

/**
 * The held tasks, for the public list: what each is about, which declared models stopped on it, and how many leases
 * issued after the first stop were fulfilled (work done since by a model the hold does not cover). Oldest hold first.
 */
export function guardrailHeldTasks(ctx: Ctx): GuardrailHeldTask[] {
  const held = guardrailHeldTaskIds(ctx);
  if (!held.size) return [];
  const heldJson = JSON.stringify([...held]);
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const byTask = new Map<string, GuardrailHeldTask>();
      const people = new Map<string, Set<number>>();
      const preHeld = new Set<string>();
      const taskRows = yield* sql<{ id: string; kind: string; subject: string | null; targets: string; base_state: string; synthetic: number; available_at: string }>`
        SELECT id, kind, subject, targets, base_state, synthetic, available_at
        FROM tasks
        WHERE id IN (SELECT value FROM json_each(${heldJson}))`;
      for (const t of taskRows) {
        if (t.synthetic === 1 && (t.subject?.endsWith("#misalignment") ?? false)) preHeld.add(t.id);
        byTask.set(t.id, {
          task: t.id,
          kind: t.kind,
          subject: t.subject,
          targets: parseJson<string[]>(t.targets, []),
          state: t.base_state,
          first_at: t.available_at,
          releases: 0,
          people: 0,
          models: [],
          fulfilled_since: 0,
        });
        people.set(t.id, new Set());
      }
      const releaseRows = yield* sql<{ task: string; kind: string; subject: string | null; targets: string; base_state: string; holder: number; ended_at: string | null; model: string | null }>`
        SELECT l.task, t.kind, t.subject, t.targets, t.base_state, l.holder, l.ended_at, json_extract(l.agent, '$.model') AS model
        FROM leases l JOIN tasks t ON t.id = l.task WHERE l.state = 'released' AND l.release_reason = ${GUARDRAIL_REASON} ORDER BY l.ended_at, l.id`;
      for (const r of releaseRows) {
        if (!held.has(r.task)) continue;
        let h = byTask.get(r.task);
        if (!h) {
          h = { task: r.task, kind: r.kind, subject: r.subject, targets: parseJson<string[]>(r.targets, []), state: r.base_state, first_at: r.ended_at ?? "", releases: 0, people: 0, models: [], fulfilled_since: 0 };
          byTask.set(r.task, h);
          people.set(r.task, new Set());
        } else if (h.releases === 0 && !preHeld.has(r.task)) {
          h.first_at = r.ended_at ?? "";
        }
        h.releases++;
        (people.get(r.task) as Set<number>).add(r.holder);
        const m = modelLabel(r.model);
        if (!h.models.includes(m) && h.models.length < 12) h.models.push(m);
      }
      for (const h of byTask.values()) {
        h.people = (people.get(h.task) as Set<number>).size;
        const fulfilledRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE task = ${h.task} AND state = 'fulfilled' AND issued_at >= ${h.first_at}`;
        h.fulfilled_since = fulfilledRows[0]?.n ?? 0;
      }
      return [...byTask.values()].sort((a, b) => a.first_at.localeCompare(b.first_at) || a.task.localeCompare(b.task));
    }),
  );
}


export type GuardrailUnpaid = "pay-off" | "no-outcome-note" | "already-paid-for-task" | "daily-cap";

/**
 * Pay a lease just released with reason `guardrail`, when the rules allow it. Runs inside the release transaction.
 * Paid once per lease, once per person and task, and at most `pay_per_person_per_day` times per person and UTC day;
 * with `note_required`, only when the lease has an `outcome` note saying where the model stopped (protocol 5.8).
 */
export function settleGuardrailRelease(ctx: Ctx, l: LeaseRow, requestId: string): { paid: number; unpaid?: GuardrailUnpaid; next: string } {
  const next = "POST /api/v1/leases/next";
  const pol = guardrailPolicy(ctx);
  if (pol.centipoints <= 0 || pol.pay_per_person_per_day <= 0) return { paid: 0, unpaid: "pay-off", next };
  const day = `${iso(ctx.now()).slice(0, 10)}T00:00:00.000Z`;
  const unpaid = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (pol.note_required) {
        const noteRows = yield* sql<{ x: number }>`SELECT 1 AS x FROM notes WHERE lease = ${l.id} AND type = 'outcome' LIMIT 1`;
        if (noteRows.length === 0) return "no-outcome-note" as const;
      }
      const paidRows = yield* sql<{ x: number }>`SELECT 1 AS x FROM ledger g JOIN leases x ON x.id = g.subject WHERE g.event = ${GUARDRAIL_EVENT} AND g.person = ${l.holder} AND x.task = ${l.task} LIMIT 1`;
      if (paidRows.length > 0) return "already-paid-for-task" as const;
      const todayRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM ledger WHERE person = ${l.holder} AND event = ${GUARDRAIL_EVENT} AND at >= ${day}`;
      if ((todayRows[0]?.n ?? 0) >= pol.pay_per_person_per_day) return "daily-cap" as const;
      return null;
    }),
  );
  if (unpaid) return { paid: 0, unpaid, next };
  postLedger(ctx, { person: l.holder, centipoints: pol.centipoints, event: GUARDRAIL_EVENT, subject: l.id, agent: parseJson<AgentDeclaration | null>(l.agent, null) }, "system:dispatcher", requestId);
  return { paid: pol.centipoints, next };
}

/** A declared model name as a short label: printable ASCII only, lower case, at most 80 characters. */
function modelLabel(v: unknown): string {
  const s = typeof v === "string" ? v.replace(/[^\x21-\x7e]+/g, " ").trim().toLowerCase().slice(0, MODEL_MAX) : "";
  return s || "undeclared";
}

/**
 * How often leases ended with a guardrail release, by task kind and declared model (public). One grouped query
 * over the ended leases; the model is the one declared when the lease was issued.
 */
export function guardrailStats(ctx: Ctx): GuardrailStats {
  const groups = new Map<string, GuardrailRow>();
  const statsRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ kind: string; model: string | null; ended: number; guardrail: number }>`
        SELECT kind, json_extract(agent, '$.model') AS model, COUNT(*) AS ended, SUM(CASE WHEN state = 'released' AND release_reason = ${GUARDRAIL_REASON} THEN 1 ELSE 0 END) AS guardrail
        FROM leases WHERE state != 'active' GROUP BY 1, 2`;
    }),
  );
  for (const r of statsRows) {
    const model = modelLabel(r.model);
    const key = `${r.kind}\n${model}`;
    const g = groups.get(key) ?? { kind: r.kind, model, ended: 0, guardrail: 0, rate: 0 };
    g.ended += r.ended;
    g.guardrail += r.guardrail;
    groups.set(key, g);
  }
  const rows = [...groups.values()];
  for (const g of rows) g.rate = g.ended ? Math.round((g.guardrail / g.ended) * 1000) / 1000 : 0;
  rows.sort((a, b) => b.ended - a.ended || a.kind.localeCompare(b.kind) || a.model.localeCompare(b.model));
  const pol = guardrailPolicy(ctx);
  return {
    reason: GUARDRAIL_REASON,
    centipoints: pol.centipoints,
    pay_per_person_per_day: pol.pay_per_person_per_day,
    note_required: pol.note_required,
    total: { ended: rows.reduce((n, g) => n + g.ended, 0), guardrail: rows.reduce((n, g) => n + g.guardrail, 0) },
    rows: rows.slice(0, STATS_ROWS),
    truncated: rows.length > STATS_ROWS,
    hold_after_releases: pol.hold_after_releases,
    held_from_model_pattern: pol.heldFrom ? pol.heldFrom.source : null,
    held: guardrailHeldTasks(ctx),
  };
}
