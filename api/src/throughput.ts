// Throughput profiles at the Task API (ADR 0020 + self-driving reputation & high-clip auto-climb).
// Assignments come from:
//   1. maintainer emergency grant (`control` `throughput:<id>`, at most 7 days),
//   2. governance/throughput.yaml (loaded at start),
//   3. automatic earned reputation & dynamic high-clip headroom (`auto_climb` in policy/throughput.yaml, `source: "earned"`).
// When both a manual grant and earned/high-clip scaling apply, every limit resolves to the more generous value so a
// productive contributor is never bottlenecked below either their manual grant or their earned velocity.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { INTERVAL_KEYS, THROUGHPUT_KEYS, resolveThroughput, throughputGrant, type ThroughputKey, type ThroughputLimits } from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { getControl } from "./controls.ts";
import { tx } from "./db.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { HOUR, TIER_RANK, addMs, iso, parseJson } from "./util.ts";

/** Longest emergency grant through the admin control; anything longer goes through governance/throughput.yaml. */
export const EMERGENCY_MAX_DAYS = 7;

/**
 * Trusted contributor Schnitzel (`governance/throughput.yaml`): exempt from rate-limit, cooldown, hoarding and attention
 * brakes, and sole holder of the graveyard cross-check mission while his throughput grant (or an emergency control) is active.
 */
export const SCHNITZEL_ID = 750999;
export function isSchnitzel(person: number | null | undefined, ctx?: Ctx): boolean {
  if (person !== SCHNITZEL_ID) return false;
  if (!ctx) return true;
  const known = new Set(Object.keys(ctx.policy.throughput?.profiles ?? {}));
  const ctl = getControl<EmergencyGrant>(ctx, `throughput:${SCHNITZEL_ID}`)?.value;
  if (ctl && known.has(ctl.profile) && iso(ctx.now()) < ctl.expires) return true;
  const g = throughputGrant(ctx.governance, SCHNITZEL_ID, ctx.now());
  if (g) return g.active && known.has(g.grant.profile);
  return (ctx.governance.throughput?.length ?? 0) === 0;
}

export interface ThroughputProfile {
  name: string;
  expires: string;
  source: "governance" | "control" | "earned";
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

interface AutoRungSpec {
  profile: string;
  min_tier?: string;
  accepted_outputs?: number;
  matched_reviews?: number;
  min_match_rate?: number;
  max_refutation_rate?: number;
}

interface HighClipSpec {
  enabled?: boolean;
  window_hours?: number;
  min_clean_pr_ratio?: number;
  max_failing_open_prs?: number;
  velocity_rungs?: { clean_24h: number; profile: string }[];
  open_pr_headroom_trigger?: number;
  open_pr_headroom_multiplier?: number;
  max_open_prs?: number;
  lease_headroom_trigger?: number;
  lease_headroom_multiplier?: number;
  max_leases?: number;
}

export interface PreloadedEarnedActivity {
  open_clean: number;
  open_failing: number;
  merged_total: number;
  merged_window: number;
  /** PRs closed without merging whose last update is inside the high-clip window; they count against the clean ratio. */
  closed_window: number;
  /** Fulfilled leases in the window tied to an open or merged PR authored by the holder. */
  fulfilled_window: number;
  active_healthy: number;
}

const preloadedEarnedByCtx = new WeakMap<Ctx, Map<number, PreloadedEarnedActivity>>();

/**
 * True for lease `l` when a PR its holder authored is tied to it (the PR's own lease, or a submission on the lease)
 * and is still open or merged. Both lookups start from the lease: `prs_lease`, then the lease's submissions and each
 * one's PR by primary key. The inner EXISTS fixes that order. Written as a join, SQLite started from every PR of the
 * holder instead (440 ms a snapshot build on production data against 40 ms). One EXISTS with an OR inside took 4 s a
 * build and pinned the API on 2026-12-15.
 */
export const LEASE_HAS_HOLDER_PR_SQL = `(
  EXISTS (SELECT 1 FROM prs p WHERE p.lease = l.id AND p.author = l.holder AND p.state IN ('open', 'merged'))
  OR EXISTS (SELECT 1 FROM submissions s WHERE s.lease = l.id AND EXISTS (
    SELECT 1 FROM prs p WHERE p.pr = s.pr AND p.author = l.holder AND p.state IN ('open', 'merged')))
)`;

/**
 * Bulk-preload PR and lease velocity counters across all contributors in 2 aggregate queries for `readSnapshot` / `exportData`,
 * avoiding 2*N per-person queries when projecting hundreds of contributor profiles in one snapshot.
 */
export function preloadEarnedActivity(ctx: Ctx): void {
  const auto = (ctx.policy.throughput as { auto_climb?: AutoClimbSpec } | undefined)?.auto_climb;
  if (!auto || auto.enabled === false) return;
  const now = ctx.now();
  const nowIso = iso(now);
  const windowHours = Math.max(1, Number(auto.high_clip?.window_hours ?? 24));
  const sinceWindow = iso(addMs(now, -windowHours * HOUR));

  const map = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const prRows = yield* sql<{
        author: number;
        open_clean: number;
        open_failing: number;
        merged_total: number;
        merged_window: number;
        closed_window: number;
      }>`SELECT
          author,
          COALESCE(SUM(CASE WHEN state = 'open' AND failing_since IS NULL THEN 1 ELSE 0 END), 0) AS open_clean,
          COALESCE(SUM(CASE WHEN state = 'open' AND failing_since IS NOT NULL THEN 1 ELSE 0 END), 0) AS open_failing,
          COALESCE(SUM(CASE WHEN state = 'merged' THEN 1 ELSE 0 END), 0) AS merged_total,
          COALESCE(SUM(CASE WHEN state = 'merged' AND updated_at >= ${sinceWindow} THEN 1 ELSE 0 END), 0) AS merged_window,
          COALESCE(SUM(CASE WHEN state = 'closed' AND updated_at >= ${sinceWindow} THEN 1 ELSE 0 END), 0) AS closed_window
        FROM prs GROUP BY author`;
      // Same rule as earnedThroughputOf: a fulfilled lease counts only with an open or merged PR of the holder's tied to it.
      const leaseRows = yield* sql<{
        holder: number;
        fulfilled_window: number;
        active_healthy: number;
      }>`SELECT
          l.holder AS holder,
          COALESCE(SUM(CASE WHEN l.state = 'fulfilled' AND l.ended_at >= ${sinceWindow} AND ${sql.literal(LEASE_HAS_HOLDER_PR_SQL)}
            THEN 1 ELSE 0 END), 0) AS fulfilled_window,
          COALESCE(SUM(CASE WHEN l.state = 'active' AND l.expires_at > ${nowIso} AND l.hard_deadline > ${nowIso} THEN 1 ELSE 0 END), 0) AS active_healthy
        FROM leases l WHERE l.state IN ('active', 'fulfilled') GROUP BY l.holder`;
      const out = new Map<number, PreloadedEarnedActivity>();
      for (const r of prRows) {
        out.set(r.author, {
          open_clean: r.open_clean,
          open_failing: r.open_failing,
          merged_total: r.merged_total,
          merged_window: r.merged_window,
          closed_window: r.closed_window,
          fulfilled_window: 0,
          active_healthy: 0,
        });
      }
      for (const r of leaseRows) {
        const cur = out.get(r.holder);
        if (cur) {
          cur.fulfilled_window = r.fulfilled_window;
          cur.active_healthy = r.active_healthy;
        } else {
          out.set(r.holder, {
            open_clean: 0,
            open_failing: 0,
            merged_total: 0,
            merged_window: 0,
            closed_window: 0,
            fulfilled_window: r.fulfilled_window,
            active_healthy: r.active_healthy,
          });
        }
      }
      return out;
    }),
  );
  preloadedEarnedByCtx.set(ctx, map);
}

export interface EarnedPersonHint {
  tier_inputs: string;
  probation_started: string | null;
  suspended_reason: string | null;
}

interface AutoClimbSpec {
  enabled?: boolean;
  rungs?: AutoRungSpec[];
  high_clip?: HighClipSpec;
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
  if (p.source === "earned") return;
  const label = `${p.name} until ${p.expires}`;
  const object = `u${id}`;
  if (hasThroughputAudit(ctx, op, object, label)) return;
  if (ctx.deferThroughputAudit) return ctx.deferThroughputAudit(id);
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

function mergeLimits(a: ThroughputLimits, b: ThroughputLimits): ThroughputLimits {
  const out = { ...a };
  for (const k of THROUGHPUT_KEYS) {
    const va = a[k];
    const vb = b[k];
    if (va === null || vb === null) out[k] = null;
    else out[k] = INTERVAL_KEYS.has(k) ? Math.min(va, vb) : Math.max(va, vb);
  }
  return out;
}

/**
 * Self-driving reputation & dynamic high-clip ceiling expansion.
 * Never grants eligibility at T0, never applies while on probation or within 30 days of a reversal, and throttles
 * high-clip velocity boosts whenever failing open PRs exceed the clean-quality threshold.
 */
function earnedThroughputOf(
  ctx: Ctx,
  id: number,
  limitsKey: string,
  known: ReadonlySet<string>,
  now: Date,
  suppressDynamic = false,
  personHint?: EarnedPersonHint,
  earnedTier = limitsKey,
  onProbation?: boolean,
): { profileName: string | null; overrides: Partial<Record<ThroughputKey, number>> } {
  if (suppressDynamic || limitsKey === "T0") return { profileName: null, overrides: {} };
  const auto = (ctx.policy.throughput as { auto_climb?: AutoClimbSpec } | undefined)?.auto_climb;
  if (!auto || auto.enabled === false) return { profileName: null, overrides: {} };

  const person =
    personHint ??
    runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const pRows = yield* sql<EarnedPersonHint>`
          SELECT tier_inputs, probation_started, suspended_reason FROM people WHERE id = ${id}`;
        return pRows[0] ?? null;
      }),
    );

  if (!person || person.suspended_reason !== null || (onProbation ?? person.probation_started !== null)) {
    return { profileName: null, overrides: {} };
  }
  const inputs = parseJson<Record<string, unknown>>(person.tier_inputs, {});
  if (inputs.reversal_last_30d === true || Number(inputs.independence_violations ?? 0) > 0) {
    return { profileName: null, overrides: {} };
  }

  const nowIso = iso(now);
  const windowHours = Math.max(1, Number(auto.high_clip?.window_hours ?? 24));
  const sinceWindow = iso(addMs(now, -windowHours * HOUR));

  const preloadedMap = preloadedEarnedByCtx.get(ctx);
  let activity: PreloadedEarnedActivity;
  if (preloadedMap) {
    activity = preloadedMap.get(id) ?? {
      open_clean: 0,
      open_failing: 0,
      merged_total: 0,
      merged_window: 0,
      closed_window: 0,
      fulfilled_window: 0,
      active_healthy: 0,
    };
  } else {
    activity = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const prRows = yield* sql<{ open_clean: number; open_failing: number; merged_total: number; merged_window: number; closed_window: number }>`
          SELECT
            COALESCE(SUM(CASE WHEN state = 'open' AND failing_since IS NULL THEN 1 ELSE 0 END), 0) AS open_clean,
            COALESCE(SUM(CASE WHEN state = 'open' AND failing_since IS NOT NULL THEN 1 ELSE 0 END), 0) AS open_failing,
            COALESCE(SUM(CASE WHEN state = 'merged' THEN 1 ELSE 0 END), 0) AS merged_total,
            COALESCE(SUM(CASE WHEN state = 'merged' AND updated_at >= ${sinceWindow} THEN 1 ELSE 0 END), 0) AS merged_window,
            COALESCE(SUM(CASE WHEN state = 'closed' AND updated_at >= ${sinceWindow} THEN 1 ELSE 0 END), 0) AS closed_window
          FROM prs WHERE author = ${id}`;
        // A lease's state is set by its holder, so a fulfilled lease is velocity only when a PR the holder authored is
        // tied to it (the PR's own lease, or a submission on the lease) and is still open or merged. PRs closed unmerged,
        // and submissions naming PR numbers the gate never recorded, do not count.
        const leaseRows = yield* sql<{ fulfilled_window: number; active_healthy: number }>`
          SELECT
            COALESCE(SUM(CASE WHEN l.state = 'fulfilled' AND l.ended_at >= ${sinceWindow} AND ${sql.literal(LEASE_HAS_HOLDER_PR_SQL)}
              THEN 1 ELSE 0 END), 0) AS fulfilled_window,
            COALESCE(SUM(CASE WHEN l.state = 'active' AND l.expires_at > ${nowIso} AND l.hard_deadline > ${nowIso} THEN 1 ELSE 0 END), 0) AS active_healthy
          FROM leases l WHERE l.holder = ${id} AND l.state IN ('active', 'fulfilled')`;
        const pr = prRows[0] ?? { open_clean: 0, open_failing: 0, merged_total: 0, merged_window: 0, closed_window: 0 };
        const ls = leaseRows[0] ?? { fulfilled_window: 0, active_healthy: 0 };
        return { ...pr, ...ls };
      }),
    );
  }
  const state = {
    prs: activity,
    leases: activity,
  };

  const tierRank = TIER_RANK[earnedTier] ?? 0;
  const accepted = Number(inputs.accepted_outputs ?? 0);
  const matched = Number(inputs.matched_reviews ?? 0);
  const matchRate = Number(inputs.match_rate ?? 0);
  const findingsAccepted = Number(inputs.findings_accepted ?? 0);
  const findingsRefuted = Number(inputs.findings_refuted ?? 0);
  const totalDecidedFindings = findingsAccepted + findingsRefuted;
  const refutationRate = totalDecidedFindings > 0 ? findingsRefuted / totalDecidedFindings : 0;

  let chosenProfile: string | null = null;
  for (const r of auto.rungs ?? []) {
    if (!known.has(r.profile)) continue;
    if (r.min_tier && tierRank < (TIER_RANK[r.min_tier] ?? 0)) continue;
    if (accepted < (r.accepted_outputs ?? 0)) continue;
    if (matched < (r.matched_reviews ?? 0)) continue;
    if ((r.matched_reviews ?? 0) > 0 && matchRate < (r.min_match_rate ?? 0)) continue;
    if (r.max_refutation_rate !== undefined && totalDecidedFindings > 0 && refutationRate > r.max_refutation_rate) continue;
    chosenProfile = r.profile;
  }

  const overrides: Partial<Record<ThroughputKey, number>> = {};
  const hc = auto.high_clip;
  if (hc && hc.enabled !== false) {
    const maxFailing = hc.max_failing_open_prs ?? 2;
    const minCleanRatio = hc.min_clean_pr_ratio ?? 0.85;
    // PRs closed unmerged inside the window are tracked but never clean, so closing junk PRs lowers the ratio.
    const totalTrackedPrs = state.prs.open_clean + state.prs.open_failing + state.prs.merged_total + state.prs.closed_window;
    const cleanRatio = totalTrackedPrs > 0 ? (state.prs.open_clean + state.prs.merged_total) / totalTrackedPrs : 1;
    // Productive-work quality gate: requires at least 1 accepted output or 1 merged PR, and clean passing PR hygiene.
    const provenProductive = accepted >= 1 || state.prs.merged_total >= 1;
    const qualityClean = provenProductive && state.prs.open_failing <= maxFailing && cleanRatio >= minCleanRatio;

    if (qualityClean) {
      const clean24h = Math.max(state.leases.fulfilled_window, state.prs.merged_window);
      for (const vr of hc.velocity_rungs ?? []) {
        if (clean24h >= vr.clean_24h && known.has(vr.profile)) {
          const curLeases = resolveThroughput(ctx.policy, limitsKey, chosenProfile).leases ?? 0;
          const nextLeases = resolveThroughput(ctx.policy, limitsKey, vr.profile).leases ?? 0;
          if (nextLeases >= curLeases) chosenProfile = vr.profile;
        }
      }

      const currentLimits = resolveThroughput(ctx.policy, limitsKey, chosenProfile);
      const curOpenPrs = currentLimits.open_prs ?? 200;
      const prTrigger = hc.open_pr_headroom_trigger ?? 0.70;
      if (state.prs.open_clean >= Math.ceil(curOpenPrs * prTrigger)) {
        const mult = hc.open_pr_headroom_multiplier ?? 2.0;
        const maxOpenPrs = hc.max_open_prs ?? 5000;
        const expanded = Math.min(maxOpenPrs, Math.ceil((state.prs.open_clean * mult) / 100) * 100);
        if (expanded > curOpenPrs) {
          overrides.open_prs = expanded;
          overrides.submissions_per_day = Math.max(currentLimits.submissions_per_day ?? expanded, expanded);
          overrides.follow_ups_per_window = Math.max(currentLimits.follow_ups_per_window ?? 500, expanded * 3);
        }
      }

      const curLeases = currentLimits.leases ?? 12;
      const leaseTrigger = hc.lease_headroom_trigger ?? 0.75;
      // Active leases only push the lease ceiling up when accompanied by matching 24h completed output.
      if (state.leases.active_healthy >= Math.ceil(curLeases * leaseTrigger) && clean24h >= Math.max(4, Math.ceil(curLeases * 0.5))) {
        const mult = hc.lease_headroom_multiplier ?? 1.5;
        const maxLeases = hc.max_leases ?? 240;
        const expandedLeases = Math.min(maxLeases, Math.ceil((state.leases.active_healthy * mult) / 12) * 12);
        if (expandedLeases > curLeases) {
          overrides.leases = expandedLeases;
          overrides.contributor_mutations_per_minute = Math.max(currentLimits.contributor_mutations_per_minute ?? 30, expandedLeases * 3);
          overrides.next_task_min_interval_seconds = Math.min(currentLimits.next_task_min_interval_seconds ?? 10, expandedLeases >= 48 ? 1 : 2);
        }
      }
      if (!chosenProfile && Object.keys(overrides).length > 0 && known.has("earned-proven")) {
        chosenProfile = "earned-proven";
      }
    }
  }

  return { profileName: chosenProfile, overrides };
}

/** The person's throughput: profile (if any, unexpired) and resolved limits for their limits key (people.limitsKey). */
export function throughputOf(
  ctx: Ctx,
  id: number,
  limitsKey: string,
  opts: { suppressEarned?: boolean; person?: EarnedPersonHint; earnedTier?: string; onProbation?: boolean } = {},
): PersonThroughput {
  const now = ctx.now();
  const known = new Set(Object.keys(ctx.policy.throughput?.profiles ?? {}));
  let manualProfile: ThroughputProfile | null = null;

  const ctl = getControl<EmergencyGrant>(ctx, `throughput:${id}`)?.value;
  if (ctl && known.has(ctl.profile)) {
    const p: ThroughputProfile = { name: ctl.profile, expires: ctl.expires, source: "control" };
    if (iso(now) < ctl.expires) manualProfile = p;
    else auditOnce(ctx, "throughput.expire", id, p, { reason: ctl.reason, by: ctl.by });
  }
  const g = throughputGrant(ctx.governance, id, now);
  if (g && known.has(g.grant.profile)) {
    const p: ThroughputProfile = { name: g.grant.profile, expires: g.grant.expires, source: "governance" };
    if (!g.active) auditOnce(ctx, "throughput.expire", id, p, { reason: g.grant.reason, granted_by: g.grant.granted_by });
    else if (!manualProfile && limitsKey !== "T0") {
      manualProfile = p;
      auditOnce(ctx, "throughput.apply", id, p, { reason: g.grant.reason, granted_by: g.grant.granted_by, granted_at: g.grant.granted_at });
    }
  }
  // At T0 a profile has no effect (it never grants eligibility); report it as not in force.
  if (limitsKey === "T0") {
    return { profile: null, limits: resolveThroughput(ctx.policy, limitsKey, null) };
  }

  const manualLimits = resolveThroughput(ctx.policy, limitsKey, manualProfile?.name ?? null);
  const earned = earnedThroughputOf(
    ctx, id, limitsKey, known, now, opts.suppressEarned === true, opts.person, opts.earnedTier, opts.onProbation,
  );
  if (!earned.profileName && Object.keys(earned.overrides).length === 0) {
    return { profile: manualProfile, limits: manualLimits };
  }

  let earnedLimits = resolveThroughput(ctx.policy, limitsKey, earned.profileName);
  for (const [k, v] of Object.entries(earned.overrides) as [ThroughputKey, number | undefined][]) {
    if (typeof v !== "number") continue;
    const cur = earnedLimits[k];
    if (cur === null) continue;
    earnedLimits = { ...earnedLimits, [k]: INTERVAL_KEYS.has(k) ? Math.min(cur, v) : Math.max(cur, v) };
  }

  const combined = mergeLimits(manualLimits, earnedLimits);
  const profile: ThroughputProfile = manualProfile ?? {
    name: earned.profileName ?? "earned-high-clip",
    expires: iso(addMs(now, 24 * HOUR)),
    source: "earned",
  };
  return { profile, limits: combined };
}
