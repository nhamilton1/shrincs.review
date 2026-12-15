// Sign-in result and one next action (ADR 0019). Shared by GET /me and the device-flow poll success body.
import type { Ctx } from "./context.ts";
import { getMeta } from "./db.ts";
import { peekFirstTask } from "./leases.ts";
import { effectiveTier, missingRequirements, tierSource, type MissingRequirement, type PersonRow, type TierSource } from "./people.ts";
import { DAY, TIER_RANK, utcDay } from "./util.ts";

export interface NextAction {
  code: "request-exception" | "first-task" | "next-task";
  url: string;
  /** request-exception only: browsing and questions stay open to T0 observers. */
  questions_url?: string;
  /** first-task only: the suggested task's ID and kind (read-only peek; no lease was taken). */
  task?: string;
  kind?: string;
}

export interface Standing {
  tier: string;
  eligible: boolean;
  tier_source: TierSource;
  missing_requirements: MissingRequirement[];
  recheck_after: string | null;
  next_action: NextAction;
}

/** URL of the "Eligibility exception request" issue form. */
export function exceptionIssueUrl(ctx: Ctx): string {
  return `https://github.com/${ctx.config.contentRepo}/issues/new?template=${encodeURIComponent(ctx.config.exceptionTemplate)}`;
}

/** Maximum POST /auth/recheck-tier calls per identity per UTC day (policy/tiers.yaml `recheck_per_day`). */
export function maxRechecksPerDay(ctx: Ctx): number {
  const n = Number(ctx.policy.tiers.recheck_per_day ?? 1);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/**
 * Parse a `recheck:<person>:<day>` meta value into the count used today.
 * Legacy rows stored an ISO timestamp string instead of a numeric counter; treat any non-numeric value as 1.
 */
export function parseRecheckCount(raw: string | undefined): number {
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  return 1;
}

/** When POST /auth/recheck-tier may next be called: next UTC midnight once today's recheck allowance is exhausted, else null. */
export function recheckAfter(ctx: Ctx, person: number): string | null {
  const today = utcDay(ctx.now());
  const count = parseRecheckCount(getMeta(ctx.db, `recheck:${person}:${today}`));
  if (count < maxRechecksPerDay(ctx)) return null;
  return new Date(new Date(`${today}T00:00:00.000Z`).getTime() + DAY).toISOString();
}

export function standing(ctx: Ctx, p: PersonRow): Standing {
  const tier = effectiveTier(ctx, p);
  const eligible = (TIER_RANK[tier] ?? 0) >= 1;
  const site = ctx.config.siteOrigin.replace(/\/$/, "");
  let next_action: NextAction;
  if (!eligible) {
    next_action = { code: "request-exception", url: exceptionIssueUrl(ctx), questions_url: `${site}/questions/` };
  } else {
    const t = peekFirstTask(ctx, p);
    // Repo tasks have a page at /node/<id>/; synthetic review tasks don't, so they point at the board.
    next_action = t && !t.synthetic
      ? { code: "first-task", url: `${site}/node/${t.id}/`, task: t.id, kind: t.kind }
      : { code: "next-task", url: `${site}/board/` };
  }
  return {
    tier: p.tier,
    eligible,
    tier_source: tierSource(ctx, p),
    missing_requirements: missingRequirements(ctx, p),
    recheck_after: recheckAfter(ctx, p.id),
    next_action,
  };
}
