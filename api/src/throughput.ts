// Throughput profiles at the Task API (ADR 0020). Assignments come from governance/throughput.yaml (loaded at start)
// or a maintainer's short emergency grant (control `throughput:<id>`, at most 7 days). Expiry is enforced at read
// time: an expired assignment falls back to the tier defaults. Each assignment's apply and expiry is audited once.
// Throughput only: nothing here is read by quorum, independence, review assignment, points, eligibility or probation.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { resolveThroughput, throughputGrant, type ThroughputLimits } from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { getControl } from "./controls.ts";
import { tx } from "./db.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { iso } from "./util.ts";

/** Longest emergency grant through the admin control; anything longer goes through governance/throughput.yaml. */
export const EMERGENCY_MAX_DAYS = 7;

/** Trusted contributor Schnitzel (governance/throughput.yaml): exempt from rate-limit, cooldown, hoarding and attention brakes, and sole holder of the graveyard cross-check mission. */
export const SCHNITZEL_ID = 750999;
export const isSchnitzel = (person: number | null | undefined): boolean => person === SCHNITZEL_ID;

export interface ThroughputProfile {
  name: string;
  expires: string;
  source: "governance" | "control";
}

export interface PersonThroughput {
  /** The profile in force, or null (tier defaults). */
  profile: ThroughputProfile | null;
  limits: ThroughputLimits;
}

interface EmergencyGrant {
  profile: string;
  expires: string;
  reason: string;
  by: string;
}

function hasThroughputAudit(ctx: Ctx, op: "throughput.apply" | "throughput.expire", object: string, label: string): boolean {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = op === "throughput.apply"
        ? yield* sql<{ x: number }>`SELECT 1 AS x FROM audit WHERE op = ${op} AND object = ${object} AND new_state = ${label}`
        : yield* sql<{ x: number }>`SELECT 1 AS x FROM audit WHERE op = ${op} AND object = ${object} AND prior_state = ${label}`;
      return rows.length > 0;
    }),
  );
}

/** Write `op` for this assignment once (keyed by op, person and "<profile> until <expires>"). */
function auditOnce(ctx: Ctx, op: "throughput.apply" | "throughput.expire", id: number, p: ThroughputProfile, data: Record<string, unknown>): void {
  const label = `${p.name} until ${p.expires}`;
  const object = `u${id}`;
  if (hasThroughputAudit(ctx, op, object, label)) return;
  tx(ctx.db, () => {
    if (hasThroughputAudit(ctx, op, object, label)) return;
    appendAudit(ctx.db, {
      at: iso(ctx.now()), actor: p.source === "control" ? String(data.by ?? "maintainer") : "governance", op, object,
      prior_state: op === "throughput.apply" ? "default" : label,
      new_state: op === "throughput.apply" ? label : "default",
      reason: typeof data.reason === "string" ? data.reason : null,
      request_id: `throughput-${op === "throughput.apply" ? "apply" : "expire"}-${id}`,
      data: { profile: p.name, expires: p.expires, source: p.source, ...data },
    });
  });
}

/** The person's throughput: profile (if any, unexpired) and resolved limits for their limits key (people.limitsKey). */
export function throughputOf(ctx: Ctx, id: number, limitsKey: string): PersonThroughput {
  const now = ctx.now();
  const known = new Set(Object.keys(ctx.policy.throughput?.profiles ?? {}));
  let profile: ThroughputProfile | null = null;

  const ctl = getControl<EmergencyGrant>(ctx, `throughput:${id}`)?.value;
  if (ctl && known.has(ctl.profile)) {
    const p: ThroughputProfile = { name: ctl.profile, expires: ctl.expires, source: "control" };
    if (iso(now) < ctl.expires) profile = p;
    else auditOnce(ctx, "throughput.expire", id, p, { reason: ctl.reason, by: ctl.by });
  }
  const g = throughputGrant(ctx.governance, id, now);
  if (g && known.has(g.grant.profile)) {
    const p: ThroughputProfile = { name: g.grant.profile, expires: g.grant.expires, source: "governance" };
    if (!g.active) auditOnce(ctx, "throughput.expire", id, p, { reason: g.grant.reason, granted_by: g.grant.granted_by });
    else if (!profile && limitsKey !== "T0") {
      profile = p;
      auditOnce(ctx, "throughput.apply", id, p, { reason: g.grant.reason, granted_by: g.grant.granted_by, granted_at: g.grant.granted_at });
    }
  }
  // At T0 a profile has no effect (it never grants eligibility); report it as not in force.
  if (limitsKey === "T0") profile = null;
  return { profile, limits: resolveThroughput(ctx.policy, limitsKey, profile?.name ?? null) };
}
