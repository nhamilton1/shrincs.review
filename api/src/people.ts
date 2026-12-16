// People, tiers (01 §2.3, policy/tiers.yaml), probation, limits, conflicts and badges.
import { Effect } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { REVERSAL_EVENT, activeException, activeImplementers, type SnapshotThroughput, type Tier, type TierException } from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import type { Viewer } from "./github.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { ApiError, DAY, GUARDRAIL_REASON, TIER_RANK, iso, parseJson, utcDay } from "./util.ts";
import { getControl } from "./controls.ts";
import { linkedAccounts } from "./linked-accounts.ts";
import { isSchnitzel, throughputOf, type PersonThroughput } from "./throughput.ts";

export type TierSource = "computed" | "exception" | "maintainer";

export interface PersonRow {
  id: number;
  login: string;
  created_at: string;
  tier: string;
  tier_inputs: string;
  tier_checked_at: string | null;
  capability: string;
  cooldown_until: string | null;
  probation_started: string | null;
  suspended_reason: string | null;
  updated_at: string;
}

export interface Capability {
  tracks: string[];
  tools: string[];
  time_budget_minutes?: number;
  languages?: string[];
}

export const ACCEPTED_EVENTS = new Set([
  "finding-accepted", "review-matched", "refutation-correct", "failed-refutation-accepted",
  "proof-accepted", "proof-recheck-accepted", "vectors-accepted", "adapter-accepted", "model-accepted",
  "explainer-approved", "graph-accepted", "answer-accepted",
  "web-digest-accepted", "web-topic-accepted",
]);

export function personRow(ctx: Ctx, id: number): PersonRow | undefined {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<PersonRow>`SELECT * FROM people WHERE id = ${id}`;
      return rows[0];
    }).pipe(
      Effect.mapError((error) => (SqlError.isSqlError(error) && error.reason.cause instanceof Error ? error.reason.cause : error)),
    ),
  );
}

export function requirePerson(ctx: Ctx, id: number): PersonRow {
  const p = personRow(ctx, id);
  if (!p) throw new ApiError("unauthenticated", "unknown-person");
  return p;
}

export function isMaintainer(ctx: Ctx, id: number): boolean {
  return ctx.governance.maintainers.some((m) => m.id === id);
}

export function isBadge(ctx: Ctx, id: number): boolean {
  return ctx.governance.badges.some((b) => b.id === id && !b.revoked);
}

/** Listed in the maintainer-curated conflicts register (governance/conflicts.yaml, REQ-204). No self-declarations (ADR 0019). */
export function isConflicted(ctx: Ctx, p: PersonRow): boolean {
  return ctx.governance.conflicts.some((c) => c.id === p.id || (c.login && c.login.toLowerCase() === p.login.toLowerCase()))
    || isImplementerId(ctx, p.id);
}

/** Implementers (roster or accepted reservation) are conflicted on every SHRINCS finding (ADR 0025). */
export function isImplementerId(ctx: Ctx, id: number): boolean {
  if (activeImplementers(ctx.governance, ctx.now()).some((e) => e.id === id)) return true;
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ person: number }>`SELECT person FROM implementer_accepted WHERE person = ${id}`;
      return rows.length > 0;
    }),
  );
}

/** The tier input each entry-bar requirement is measured by. */
const ENTRY_REQUIREMENTS = [
  ["account_age_days", "account_age_days"],
  ["min_contributions", "contributions"],
  ["min_distinct_months", "distinct_months"],
] as const;

type EntryRequirement = (typeof ENTRY_REQUIREMENTS)[number][0];

/**
 * The entry-bar requirements in force, from policy/tiers.yaml `entry_bar`. A requirement that is absent, 0 or not a
 * positive number is not in force: it neither gates entry nor is reported as missing. Since tiers-3 (owner decision
 * 2026-12-12) only `account_age_days` is in force.
 */
export function entryRequirements(ctx: Ctx): { requirement: EntryRequirement; input: string; required: number }[] {
  const bar = (ctx.policy.tiers.entry_bar ?? {}) as Record<string, unknown>;
  return ENTRY_REQUIREMENTS
    .map(([requirement, input]) => ({ requirement, input, required: Number(bar[requirement]) }))
    .filter((r) => Number.isFinite(r.required) && r.required > 0);
}

/** True when the given tier inputs meet every entry-bar requirement in force. */
function meetsEntryBar(ctx: Ctx, inputs: Record<string, unknown>): boolean {
  return entryRequirements(ctx).every((r) => Number(inputs[r.input] ?? 0) >= r.required);
}

/** Days of public contributions collected for the tier inputs (shown, not gating). */
function contributionWindowDays(ctx: Ctx): number {
  const w = (ctx.policy.tiers.entry_bar as { window_days?: [number, number] } | undefined)?.window_days;
  return Array.isArray(w) && Number(w[1]) > 0 ? Number(w[1]) : 365;
}

/**
 * Entry bar (C28) from public GitHub data only. The contribution counts are always collected and stored as tier
 * inputs; whether they gate entry depends on the requirements in force (entryRequirements).
 */
export function entryBar(ctx: Ctx, viewer: Viewer, now: Date): { meets: boolean; inputs: Record<string, number | string | boolean> } {
  const windowDays = contributionWindowDays(ctx);
  const ageDays = Math.floor((now.getTime() - new Date(viewer.createdAt).getTime()) / DAY);
  const windowStart = new Date(now.getTime() - windowDays * DAY).toISOString().slice(0, 7);
  let total = 0;
  let months = 0;
  for (const [month, n] of Object.entries(viewer.contributionsByMonth)) {
    if (month < windowStart || n <= 0) continue;
    total += n;
    months++;
  }
  const measured = { account_age_days: ageDays, contributions: total, distinct_months: months };
  const meets = meetsEntryBar(ctx, measured);
  return { meets, inputs: { ...measured, window_days: windowDays, entry_bar_met: meets } };
}

/**
 * Stored entry-bar inputs, checked again against the policy in force (no GitHub call). Used when the tier is
 * recomputed without fresh GitHub data (import, outcome, exception sync), so that a change of `entry_bar` reaches
 * people who are already signed in. The account age moves forward from the stored GitHub creation date; the
 * contribution counts stay as last collected. Rows without stored inputs (never checked against GitHub) are left
 * as they are, and the stored inputs are only rewritten when the result changes.
 */
function reevaluateEntry(ctx: Ctx, p: PersonRow, entry: Record<string, unknown>, now: Date): Record<string, unknown> {
  if (typeof entry.account_age_days !== "number") return entry;
  const created = new Date(p.created_at).getTime();
  const age = Number.isFinite(created) ? Math.max(entry.account_age_days, Math.floor((now.getTime() - created) / DAY)) : entry.account_age_days;
  const meets = meetsEntryBar(ctx, { ...entry, account_age_days: age });
  return meets === (entry.entry_bar_met === true) ? entry : { ...entry, account_age_days: age, entry_bar_met: meets };
}

export interface LedgerInputRow {
  seq: number;
  event: string;
  subject: string;
  centipoints: number;
  at: string;
  reverses: number | null;
}

export interface ReviewInputRow {
  author: number;
  subject: string;
  matched: number | null;
  at: string;
  violation: number;
}

/**
 * `review_history` holds one row per (reviewer, author, subject), for the pair caps. A review is one review however
 * many authors its subject lists, so the rows are folded to one per subject: otherwise one matched review of a
 * five-author record would count as the five matched reviews T3 asks for. A subject with an author linked to the
 * reviewer (`linkedAuthor`: flagged cluster, recorded violation, second account) is a review that does not count
 * toward quorum, so it does not count toward the reviewer's matched reviews either.
 */
function reviewsBySubject(rows: readonly ReviewInputRow[], linkedAuthor?: (author: number) => boolean): { matched: number | null; at: string; violation: number; linked: boolean }[] {
  const bySubject = new Map<string, { matched: number | null; at: string; violation: number; linked: boolean }>();
  for (const r of rows) {
    const linked = linkedAuthor?.(r.author) ?? false;
    const prev = bySubject.get(r.subject);
    if (!prev) {
      bySubject.set(r.subject, { matched: r.matched, at: r.at, violation: r.violation, linked });
      continue;
    }
    prev.matched ??= r.matched;
    if (r.at < prev.at) prev.at = r.at;
    if (r.violation === 1) prev.violation = 1;
    if (linked) prev.linked = true;
  }
  return [...bySubject.values()];
}

function computeProjectInputs(entries: readonly LedgerInputRow[], reviewRows: readonly ReviewInputRow[], since30: string, linkedAuthor?: (author: number) => boolean): Record<string, number | boolean> {
  const reviews = reviewsBySubject(reviewRows, linkedAuthor);
  const reversed = new Set(entries.filter((e) => e.reverses !== null).map((e) => e.reverses));
  const accepted = entries.filter((e) => ACCEPTED_EVENTS.has(e.event) && e.centipoints > 0 && !reversed.has(e.seq));
  const acceptedDays = new Set(accepted.map((e) => utcDay(e.at))).size;
  // Only a `reversal` of a positive credit counts: a decided outcome changed and the credit no longer stands. A
  // `reconcile-adjust` (an amount the reconcile changed, including to 0 under a daily cap) never counts, a positive
  // `reversal` refunding an overturned penalty (e.g. reversing `review-mismatched`, issue #37226) never counts, and
  // neither does a `reversal` whose credit was posted again later and was not revoked by a subsequent `reversal` (rows
  // written before `reconcile-adjust` existed or from stale-boot settlements, issue #36323). ADR 4004 amendment of 2026-12-12.
  const bySeq = new Map(entries.map((e) => [e.seq, e]));
  const latestCreditSeq = new Map<string, number>();
  const latestReversalSeq = new Map<string, number>();
  for (const e of entries) {
    if (e.event === REVERSAL_EVENT) {
      const orig = e.reverses !== null ? bySeq.get(e.reverses) : undefined;
      if (orig && orig.centipoints > 0) {
        const k = `${orig.event}\0${orig.subject}`;
        latestReversalSeq.set(k, Math.max(latestReversalSeq.get(k) ?? -1, e.seq));
      }
    } else if (e.centipoints > 0 && e.reverses === null) {
      const k = `${e.event}\0${e.subject}`;
      latestCreditSeq.set(k, Math.max(latestCreditSeq.get(k) ?? -1, e.seq));
    }
  }
  const restored = (r: { seq: number; reverses: number | null }) => {
    const orig = r.reverses !== null ? bySeq.get(r.reverses) : undefined;
    if (!orig) return false;
    const k = `${orig.event}\0${orig.subject}`;
    const credit = latestCreditSeq.get(k) ?? -1;
    return credit > r.seq && credit > (latestReversalSeq.get(k) ?? -1);
  };
  const isCreditReversal = (e: LedgerInputRow) => {
    const orig = e.reverses !== null ? bySeq.get(e.reverses) : undefined;
    return orig ? orig.centipoints > 0 : e.centipoints < 0;
  };
  const recentReversal = entries.some((e) => e.event === REVERSAL_EVENT && e.at >= since30 && isCreditReversal(e) && !restored(e));
  const decided = reviews.filter((r) => r.matched !== null && !r.linked);
  const matched = decided.filter((r) => r.matched === 1);
  const points = entries.reduce((s, e) => s + e.centipoints, 0);
  const refuted = entries.filter((e) => e.event === "finding-refuted").length;
  const findingsAccepted = entries.filter((e) => e.event === "finding-accepted" && !reversed.has(e.seq)).length;
  return {
    accepted_outputs: accepted.length,
    accepted_distinct_days: acceptedDays,
    reversal_last_30d: recentReversal,
    matched_reviews: matched.length,
    matched_distinct_days: new Set(matched.map((r) => utcDay(r.at))).size,
    match_rate: decided.length ? Math.round((matched.length / decided.length) * 1000) / 1000 : 0,
    independence_violations: reviews.filter((r) => r.violation === 1).length,
    centipoints: points,
    findings_refuted: refuted,
    findings_accepted: findingsAccepted,
  };
}

function projectInputsWithEntries(ctx: Ctx, id: number, now: Date): { inp: Record<string, number | boolean>; entries: readonly LedgerInputRow[] } {
  const since30 = iso(new Date(now.getTime() - 30 * DAY));
  const { entries, reviews } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const entries = yield* sql<LedgerInputRow>`SELECT seq, event, subject, centipoints, at, reverses FROM ledger WHERE person = ${id} ORDER BY seq`;
      const reviews = yield* sql<ReviewInputRow>`SELECT author, subject, matched, at, violation FROM review_history WHERE reviewer = ${id}`;
      return { entries, reviews };
    }),
  );
  const links = reviews.length > 0 ? linkedAccounts(ctx) : undefined;
  const inp = computeProjectInputs(entries, reviews, since30, links && links.size > 0 ? (author) => links.linked(id, author) : undefined);
  return { inp, entries };
}

/** Project-record inputs for T2/T3 (01 §2.3). */
export function projectInputs(ctx: Ctx, id: number, now: Date): Record<string, number | boolean> {
  return projectInputsWithEntries(ctx, id, now).inp;
}

interface TierSpec { accepted_outputs?: number; distinct_days?: number; matched_reviews?: number; match_rate?: number }
interface HighTierPromotionSpec {
  matched_reviews?: number;
  alt_matched_reviews?: number;
  alt_accepted_outputs?: number;
  distinct_days?: number;
  match_rate?: number;
  finding_precision_min_decided?: number;
  finding_precision?: number;
  max_refuted_below_min?: number;
  min_centipoints?: number;
}

function qualifiesHighTier(inputs: Record<string, number | boolean>, spec: HighTierPromotionSpec | undefined): boolean {
  if (!spec) return false;
  if (Number(inputs.independence_violations) !== 0) return false;
  const matchedReviews = Number(inputs.matched_reviews);
  const acceptedOutputs = Number(inputs.accepted_outputs);
  const primaryVol = typeof spec.matched_reviews === "number" && matchedReviews >= spec.matched_reviews;
  const altVol =
    typeof spec.alt_matched_reviews === "number" &&
    typeof spec.alt_accepted_outputs === "number" &&
    matchedReviews >= spec.alt_matched_reviews &&
    acceptedOutputs >= spec.alt_accepted_outputs;
  if (!primaryVol && !altVol) return false;
  const activeDays = Math.max(Number(inputs.matched_distinct_days), Number(inputs.accepted_distinct_days));
  if (activeDays < (spec.distinct_days ?? 1)) return false;
  if (Number(inputs.match_rate) < (spec.match_rate ?? 0.85)) return false;
  if (typeof spec.min_centipoints === "number" && Number(inputs.centipoints) < spec.min_centipoints) return false;
  const findingsAccepted = Number(inputs.findings_accepted);
  const findingsRefuted = Number(inputs.findings_refuted);
  const decidedFindings = findingsAccepted + findingsRefuted;
  const minDecided = spec.finding_precision_min_decided ?? 5;
  if (decidedFindings >= minDecided) {
    if (findingsAccepted / decidedFindings < (spec.finding_precision ?? 0.75)) return false;
  } else if (typeof spec.max_refuted_below_min === "number" && findingsRefuted > spec.max_refuted_below_min) {
    return false;
  }
  return true;
}

export function computeTier(ctx: Ctx, entryMet: boolean, inputs: Record<string, number | boolean>): Tier {
  if (!entryMet) return "T0";
  const t2 = ctx.policy.tiers.tiers.T2 as unknown as TierSpec;
  const t3 = ctx.policy.tiers.tiers.T3 as unknown as TierSpec;
  const promo = ((ctx.policy.tiers as { promotion?: Record<string, HighTierPromotionSpec> }).promotion ?? {});
  if (qualifiesHighTier(inputs, promo.T5)) return "T5";
  if (qualifiesHighTier(inputs, promo.T4)) return "T4";
  const isT2 = Number(inputs.accepted_outputs) >= (t2.accepted_outputs ?? 10) && Number(inputs.accepted_distinct_days) >= (t2.distinct_days ?? 3) && !inputs.reversal_last_30d;
  // Owner decision 2026-12-12 (ADR 0032 amendment): T3 rests on the review record alone. It no longer needs T2,
  // which a person who only reviews can never reach (reviews of objects are not accepted outputs).
  const isT3 = Number(inputs.matched_reviews) >= (t3.matched_reviews ?? 30) && Number(inputs.matched_distinct_days) >= (t3.distinct_days ?? 7)
    && Number(inputs.match_rate) >= (t3.match_rate ?? 0.8) && Number(inputs.independence_violations) === 0;
  return isT3 ? "T3" : isT2 ? "T2" : "T1";
}

/**
 * The eligibility exception in force (governance/exceptions.yaml, ADR 0019). It is the ONE source of a tier granted
 * outside the computed rule: the old governance/tier-overrides.yaml and the admin `tier-override` control are gone.
 */
export function tierException(ctx: Ctx, id: number): TierException | undefined {
  return activeException(ctx.governance, id, ctx.now());
}

/** Entry-bar keys stored in tier_inputs by entryBar(), as written there. */
const ENTRY_KEYS = new Set(["account_age_days", "contributions", "distinct_months", "window_days", "entry_bar_met"]);

interface ComputedTierRefresh {
  prior: string;
  tier: Tier;
  inputs: Record<string, unknown>;
  nextInputs: string;
  needsWrite: boolean;
  exceptionAudit: Parameters<typeof appendAudit>[1] | null;
}

function computeTierRefresh(
  ctx: Ctx,
  p: PersonRow,
  now: Date,
  nowIso: string,
  proj: Record<string, number | boolean>,
  entryInputs: Record<string, number | string | boolean> | undefined,
  requestId: string,
  skipUnchangedWrite: boolean,
): ComputedTierRefresh {
  const stored = parseJson<Record<string, unknown>>(p.tier_inputs, {});
  const entry = entryInputs ?? reevaluateEntry(ctx, p, Object.fromEntries(Object.entries(stored).filter(([k]) => ENTRY_KEYS.has(k))), now);
  const computed = computeTier(ctx, entry.entry_bar_met === true, proj);
  const ex = tierException(ctx, p.id);
  // An eligibility exception (T1+) acts as a floor so contributors who earn T2-T5 are never capped at their initial exception tier; T0 still explicitly demotes.
  const tier: Tier = !ex
    ? computed
    : ex.tier === "T0"
      ? "T0"
      : (TIER_RANK[computed] ?? 0) > (TIER_RANK[ex.tier] ?? 0)
        ? computed
        : ex.tier;
  const exception = ex ? { tier: ex.tier, issue: ex.issue, expires: ex.expires, granted_by: ex.granted_by } : false;
  const inputs = { ...entry, ...proj, computed_tier: computed, exception };
  const nextInputs = JSON.stringify(inputs);
  const needsWrite = !skipUnchangedWrite || p.tier !== tier || p.tier_inputs !== nextInputs || p.tier_checked_at === null;
  const before = stored.exception && typeof stored.exception === "object" ? (stored.exception as { tier: string; issue: number; expires: string }) : null;
  const key = (e: { tier: string; issue: number; expires: string } | null) => (e ? `${e.tier}|${e.issue}|${e.expires}` : "");
  let exceptionAudit: Parameters<typeof appendAudit>[1] | null = null;
  if (key(before) !== key(ex ?? null)) {
    const op = !before ? "applied" : !ex ? "expired" : "changed";
    exceptionAudit = {
      at: nowIso, actor: "system:tiers", op: `person.tier-exception.${op}`, object: `u${p.id}`,
      prior_state: before ? before.tier : null, new_state: ex ? ex.tier : computed,
      reason: ex ? `exception issue #${ex.issue}, expires ${ex.expires}` : `exception issue #${before?.issue} expired ${before?.expires}; computed tier applies`,
      request_id: requestId, data: { exception: ex ?? null, prior_exception: before, computed_tier: computed },
    };
  }
  return { prior: p.tier, tier, inputs, nextInputs, needsWrite, exceptionAudit };
}

/**
 * Recompute and store the tier; returns [old, new]. The caller writes the person.tier audit entry; this function
 * writes the person.tier-exception entries (applied / expired / changed) itself, inside the caller's transaction.
 */
export function refreshTier(ctx: Ctx, id: number, entryInputs?: Record<string, number | string | boolean>, requestId = "system"): { prior: string; tier: Tier; inputs: Record<string, unknown> } {
  const p = requirePerson(ctx, id);
  const now = ctx.now();
  const nowIso = iso(now);
  const r = computeTierRefresh(ctx, p, now, nowIso, projectInputs(ctx, id, now), entryInputs, requestId, false);
  if (r.needsWrite) {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE people SET tier = ${r.tier}, tier_inputs = ${r.nextInputs}, tier_checked_at = ${nowIso}, updated_at = ${nowIso} WHERE id = ${p.id}`;
      }),
    );
  }
  if (r.exceptionAudit) appendAudit(ctx.db, r.exceptionAudit);
  return { prior: r.prior, tier: r.tier, inputs: r.inputs };
}

const EMPTY_LEDGER: readonly LedgerInputRow[] = [];
const EMPTY_REVIEWS: readonly ReviewInputRow[] = [];

/**
 * Re-check every person's tier after an import or designation change (ADR 0032), preloading people, ledger rows, and
 * review history in 3 bulk queries and skipping redundant row rewrites when neither `tier` nor `tier_inputs` changed.
 */
export function refreshAllTiers(ctx: Ctx, requestId: string): number {
  const { people, ledgerRows, reviewRows } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const people = yield* sql<PersonRow>`SELECT * FROM people ORDER BY id`;
      if (people.length === 0) return { people, ledgerRows: [], reviewRows: [] };
      const ledgerRows = yield* sql<LedgerInputRow & { person: number }>`SELECT person, seq, event, subject, centipoints, at, reverses FROM ledger ORDER BY person, seq`;
      const reviewRows = yield* sql<ReviewInputRow & { reviewer: number }>`SELECT reviewer, author, subject, matched, at, violation FROM review_history`;
      return { people, ledgerRows, reviewRows };
    }),
  );
  if (people.length === 0) return 0;
  const ledgerByPerson = new Map<number, LedgerInputRow[]>();
  for (const e of ledgerRows) {
    const arr = ledgerByPerson.get(e.person);
    if (arr) arr.push(e);
    else ledgerByPerson.set(e.person, [e]);
  }
  const reviewsByPerson = new Map<number, ReviewInputRow[]>();
  for (const r of reviewRows) {
    const arr = reviewsByPerson.get(r.reviewer);
    if (arr) arr.push(r);
    else reviewsByPerson.set(r.reviewer, [r]);
  }
  const now = ctx.now();
  const nowIso = iso(now);
  const since30 = iso(new Date(now.getTime() - 30 * DAY));
  const links = reviewRows.length > 0 ? linkedAccounts(ctx) : undefined;
  const linkedAuthorOf = (reviewer: number) => (links && links.size > 0 ? (author: number) => links.linked(reviewer, author) : undefined);
  const updates: { id: number; tier: Tier; nextInputs: string }[] = [];
  const audits: Parameters<typeof appendAudit>[1][] = [];
  let changed = 0;
  for (const p of people) {
    const proj = computeProjectInputs(ledgerByPerson.get(p.id) ?? EMPTY_LEDGER, reviewsByPerson.get(p.id) ?? EMPTY_REVIEWS, since30, linkedAuthorOf(p.id));
    const t = computeTierRefresh(ctx, p, now, nowIso, proj, undefined, requestId, true);
    if (t.needsWrite) updates.push({ id: p.id, tier: t.tier, nextInputs: t.nextInputs });
    if (t.exceptionAudit) audits.push(t.exceptionAudit);
    if (t.prior !== t.tier) {
      changed++;
      audits.push({ at: nowIso, actor: "system:tier", op: "person.tier", object: `u${p.id}`, prior_state: t.prior, new_state: t.tier, reason: "import", request_id: requestId, data: { inputs: t.inputs } });
    }
  }
  if (updates.length > 0 || audits.length > 0) {
    tx(ctx.db, () => {
      if (updates.length > 0) {
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (const u of updates) {
              yield* sql`UPDATE people SET tier = ${u.tier}, tier_inputs = ${u.nextInputs}, tier_checked_at = ${nowIso}, updated_at = ${nowIso} WHERE id = ${u.id}`;
            }
          }),
        );
      }
      for (const a of audits) appendAudit(ctx.db, a);
    });
  }
  return changed;
}

/**
 * Apply or expire an exception without waiting for the next sign-in, when the stored state disagrees with
 * governance/exceptions.yaml today. Cheap when nothing changed (one JSON parse). Returns the fresh row.
 */
export function syncException(ctx: Ctx, p: PersonRow, requestId: string): PersonRow {
  const stored = parseJson<Record<string, unknown>>(p.tier_inputs, {});
  const had = stored.exception && typeof stored.exception === "object" ? (stored.exception as { tier: string; issue: number; expires: string }) : null;
  const ex = tierException(ctx, p.id);
  const same = (had ? `${had.tier}|${had.issue}|${had.expires}` : "") === (ex ? `${ex.tier}|${ex.issue}|${ex.expires}` : "");
  if (same) return p;
  return tx(ctx.db, () => {
    const t = refreshTier(ctx, p.id, undefined, requestId);
    if (t.prior !== t.tier) {
      appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system:tiers", op: "person.tier", object: `u${p.id}`, prior_state: t.prior, new_state: t.tier, reason: "exception-sync", request_id: requestId, data: { inputs: t.inputs } });
    }
    return requirePerson(ctx, p.id);
  });
}

/** Where the effective tier comes from (ADR 0019). */
export function tierSource(ctx: Ctx, p: PersonRow): TierSource {
  if (isMaintainer(ctx, p.id) || (isBadge(ctx, p.id) && effectiveTier(ctx, p) !== p.tier)) return "maintainer";
  const ex = tierException(ctx, p.id);
  if (ex && p.tier === ex.tier) return "exception";
  return "computed";
}

export interface MissingRequirement {
  requirement: EntryRequirement;
  current: number;
  required: number;
}

/** Entry-bar requirements in force and not met, from the stored tier inputs (empty when eligible). */
export function missingRequirements(ctx: Ctx, p: PersonRow): MissingRequirement[] {
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) >= 1) return [];
  const inp = parseJson<Record<string, unknown>>(p.tier_inputs, {});
  return entryRequirements(ctx)
    .map((r) => ({ requirement: r.requirement, current: Number(inp[r.input] ?? 0), required: r.required }))
    .filter((r) => r.current < r.required);
}

/** Tier used for eligibility: badge holders and maintainers rank as T3 (01 §2.3). */
export function effectiveTier(ctx: Ctx, p: PersonRow): Tier {
  if ((isBadge(ctx, p.id) || isMaintainer(ctx, p.id)) && (TIER_RANK[p.tier] ?? 0) < 3) return "T3";
  return p.tier as Tier;
}

export function limitsKey(ctx: Ctx, p: PersonRow): string {
  if (isMaintainer(ctx, p.id)) return "M";
  const eff = effectiveTier(ctx, p);
  if (isBadge(ctx, p.id) && (TIER_RANK[eff] ?? 0) <= 3) return "E";
  return eff;
}

interface ProbationPolicy {
  points_below: number;
  refuted_findings_min: number;
  acceptance_rate_below: number;
  pause_days: number;
  or_matched_reviews: number;
}

interface ProbationState {
  on: boolean;
  until: string | null;
  condition: boolean;
}

/**
 * A matched-review timestamp for the early-completion boundary. Repo review records carry a date-only `created`
 * (`YYYY-MM-DD`), which cannot prove a same-day review happened after a pause start; only a valid date-only UTC day
 * strictly after the start day counts, placed at that day's start. Exact ISO timestamps compare directly.
 */
function matchedReviewAtMs(at: string, startMs: number): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(at)) {
    const dayMs = Date.parse(`${at}T00:00:00.000Z`);
    if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== at) return null;
    const startDayMs = Math.floor(startMs / DAY) * DAY;
    return dayMs > startDayMs ? dayMs : null;
  }
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms >= startMs ? ms : null;
}

/**
 * Fourth distinct matched review after a pause start (the early-completion boundary), or null if there are fewer.
 * Counts only timestamps recorded on the match evidence itself: `review_history` matched rows and non-reversed
 * `object-review-matched` ledger events (settlement can record an object review's match after a lease row), taking
 * the earliest qualifying timestamp per subject. Date-only rows count only on a strictly later UTC day; lease or
 * submission times are never borrowed for a different matched review.
 */
function fourthMatchedReviewAt(ctx: Ctx, reviewer: number, startedAt: string, needed: number): string | null {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const { reviews, objects } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const reviews = yield* sql<{ subject: string; at: string }>`SELECT subject, at FROM review_history
        WHERE reviewer = ${reviewer} AND matched = 1`;
      const objects = yield* sql<{ subject: string; at: string }>`SELECT subject, at FROM ledger
        WHERE person = ${reviewer} AND event = 'object-review-matched' AND reverses IS NULL
          AND seq NOT IN (SELECT reverses FROM ledger WHERE reverses IS NOT NULL)`;
      return { reviews, objects };
    }),
  );
  const bySubject = new Map<string, number>();
  const consider = (subject: string, at: string) => {
    const ms = matchedReviewAtMs(at, startMs);
    if (ms === null) return;
    const prev = bySubject.get(subject);
    if (prev === undefined || ms < prev) bySubject.set(subject, ms);
  };
  for (const row of reviews) consider(row.subject, row.at);
  for (const row of objects) consider(row.subject, row.at);
  const times = [...bySubject.values()].sort((a, b) => a - b);
  return times.length >= needed ? iso(new Date(times[needed - 1]!)) : null;
}

/** Earliest refutation strictly after a served pause boundary that can start a genuinely new pause. */
function firstRefutationAfter(ctx: Ctx, person: number, boundary: string): string | null {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ at: string }>`SELECT at FROM ledger
        WHERE person = ${person} AND event = 'finding-refuted' AND at > ${boundary}
        ORDER BY at ASC, seq ASC LIMIT 1`;
    }),
  );
  return rows[0]?.at ?? null;
}

/** Whether projected inputs meet the probation trigger, given the policy thresholds. */
function meetsProbationCondition(pol: ProbationPolicy, centipoints: number, refuted: number, accepted: number): boolean {
  const rate = refuted + accepted > 0 ? accepted / (refuted + accepted) : 1;
  return centipoints < pol.points_below || (refuted >= pol.refuted_findings_min && rate < pol.acceptance_rate_below);
}

/** Earliest ledger event at which the current adverse condition first became true (stable when no marker was stored). */
function firstProbationTriggerAt(entries: readonly LedgerInputRow[], pol: ProbationPolicy): string | null {
  let centipoints = 0;
  let refuted = 0;
  const accepted = new Set<number>();
  for (const e of entries) {
    centipoints += e.centipoints;
    if (e.event === "finding-refuted") refuted++;
    if (e.reverses !== null) accepted.delete(e.reverses);
    if (e.event === "finding-accepted") accepted.add(e.seq);
    if (meetsProbationCondition(pol, centipoints, refuted, accepted.size)) return e.at;
  }
  return entries.at(-1)?.at ?? null;
}

/**
 * Pure effective probation state: no writes on read paths. The stored probation_started is preserved as history;
 * a served pause ends at pause_days or the fourth matched review after its start, and can only be followed by a new
 * pause when a finding-refuted ledger event lands after that durable boundary. With no stored start, the first
 * trigger is derived from ledger event history so repeated reads and failed claims cannot restart the pause.
 */
function computeProbationState(ctx: Ctx, p: PersonRow, now: Date): ProbationState {
  const pol = ctx.policy.tiers.probation as ProbationPolicy;
  if (p.tier !== "T1") return { on: false, until: null, condition: false };
  const { inp, entries } = projectInputsWithEntries(ctx, p.id, now);
  const refuted = Number(inp.findings_refuted);
  const accepted = Number(inp.findings_accepted);
  const condition = meetsProbationCondition(pol, Number(inp.centipoints), refuted, accepted);
  let startMs: number;
  if (p.probation_started === null) {
    if (!condition) return { on: false, until: null, condition };
    const startAt = firstProbationTriggerAt(entries, pol);
    startMs = startAt === null ? Number.NaN : Date.parse(startAt);
  } else {
    startMs = Date.parse(p.probation_started);
  }
  if (!Number.isFinite(startMs)) return { on: false, until: null, condition };
  const nowMs = now.getTime();
  for (let hops = 0; hops < 1000; hops++) {
    const startIso = iso(new Date(startMs));
    const naturalEndMs = startMs + pol.pause_days * DAY;
    const earlyAt = fourthMatchedReviewAt(ctx, p.id, startIso, pol.or_matched_reviews);
    const earlyMs = earlyAt === null ? Number.NaN : Date.parse(earlyAt);
    const endMs = Number.isFinite(earlyMs) && earlyMs < naturalEndMs ? earlyMs : naturalEndMs;
    if (nowMs < endMs) return { on: true, until: iso(new Date(endMs)), condition };
    if (!condition) return { on: false, until: null, condition };
    const boundary = iso(new Date(endMs));
    const next = firstRefutationAfter(ctx, p.id, boundary);
    if (next === null) return { on: false, until: null, condition };
    const nextMs = Date.parse(next);
    if (!Number.isFinite(nextMs) || nextMs <= startMs) return { on: false, until: null, condition };
    startMs = nextMs;
  }
  return { on: false, until: null, condition };
}

/** True while a person is serving a probation pause (effective state computed without mutating reads). */
export function onProbation(ctx: Ctx, p: PersonRow): boolean {
  return computeProbationState(ctx, p, ctx.now()).on;
}

/**
 * Probation guard (01 §2.3): finding-producing leases pause for 7 days or until 4 matched reviews. Pure read:
 * stored probation_started is durable history and is never cleared or written by reads or failed mutations.
 */
export function probation(ctx: Ctx, p: PersonRow): { on: boolean; until: string | null } {
  const state = computeProbationState(ctx, p, ctx.now());
  return { on: state.on, until: state.until };
}

export interface Limits {
  leases: number;
  max_picked_leases: number;
  open_prs: number;
  submissions_per_day: number | null;
  lease_penalty: boolean;
  /** Throughput profile in force and the resolved per-person limits (ADR 0020). */
  throughput: PersonThroughput;
}

/** Write the one-time throughput audit entries a read worker found missing for these people. */
export function recordThroughputChanges(ctx: Ctx, people: readonly number[]): void {
  for (const id of people) {
    const p = personRow(ctx, id);
    if (p) throughput(ctx, p);
  }
}

/** Throughput profile and limits (ADR 0020 + self-driving reputation/high-clip scaling). */
export function throughput(ctx: Ctx, p: PersonRow, opts?: { suppressEarned?: boolean; onProbation?: boolean }): PersonThroughput {
  return throughputOf(ctx, p.id, limitsKey(ctx, p), {
    suppressEarned: opts?.suppressEarned,
    person: p,
    earnedTier: effectiveTier(ctx, p),
    onProbation: opts?.onProbation ?? onProbation(ctx, p),
  });
}

/** Per-tier limits, admin caps, self-pick 50% ceiling, and REQ-216 hoarding penalty. */
export function limits(ctx: Ctx, p: PersonRow, opts?: { onProbation?: boolean }): Limits {
  const key = limitsKey(ctx, p);
  const base = ctx.policy.tiers.tiers[key] ?? { leases: 0, open_prs: 0, submissions_per_day: 0 };
  const h = ctx.policy.leases.hoarding;
  const windowSince = iso(new Date(ctx.now().getTime() - h.slot_penalty_days * DAY));
  // Operator control `clear-lease-penalty` (issue #38501) records a reset cutoff so earlier misconfiguration releases
  // or expiries stop counting toward `lease_penalty` without mutating historical leases or exempting future hoarding.
  const penaltyReset = getControl<{ since?: string }>(ctx, `penalty-reset:${p.id}`)?.value;
  const resetSince = typeof penaltyReset?.since === "string" && penaltyReset.since > windowSince ? penaltyReset.since : null;
  // Releases the sweep made (`system_release_reasons`: no-progress) are not the holder's choice and do not count (issue 356).
  // Nor do guardrail releases (ADR 0043) or `already-reported` releases (Protocol §5.7).
  const system = ctx.policy.leases.system_release_reasons ?? [];
  const excludedReasons = ["submitted", "already-reported", GUARDRAIL_REASON, ...system];
  const { expiries, releases } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const expRows = resetSince
        ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'expired' AND ended_at > ${resetSince}`
        : yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'expired' AND ended_at >= ${windowSince}`;
      const relRows = resetSince
        ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'released' AND release_reason NOT IN ${sql.in(excludedReasons)} AND ended_at > ${resetSince}`
        : yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'released' AND release_reason NOT IN ${sql.in(excludedReasons)} AND ended_at >= ${windowSince}`;
      return { expiries: expRows[0]?.n ?? 0, releases: relRows[0]?.n ?? 0 };
    }),
  );
  const penalty = !isSchnitzel(p.id, ctx) && (expiries > h.expiries_per_7d || releases > h.non_submitted_releases_per_7d);
  const th = throughput(ctx, p, { suppressEarned: penalty, onProbation: opts?.onProbation });
  // A throughput profile may raise the lease count (ADR 0020). The admin caps and the hoarding penalty below still apply.
  let leases = Math.max(base.leases, th.limits.leases ?? base.leases);
  const tierCap = getControl<{ leases?: number }>(ctx, `cap:tier:${key}`);
  if (tierCap?.value.leases !== undefined) leases = Math.min(leases, tierCap.value.leases);
  const personCap = getControl<{ leases?: number }>(ctx, `cap:person:${p.id}`);
  if (personCap?.value.leases !== undefined) leases = personCap.value.leases;
  if (penalty && leases > 0) leases = Math.max(h.min_slots, leases - 1);
  const pickFractionRaw = Number((ctx.policy.leases as { pick_lease_fraction?: unknown }).pick_lease_fraction ?? 0.5);
  const pickFraction = Number.isFinite(pickFractionRaw) && pickFractionRaw > 0 && pickFractionRaw <= 1 ? pickFractionRaw : 0.5;
  const max_picked_leases = leases <= 0
    ? 0
    : isMaintainer(ctx, p.id) || isSchnitzel(p.id, ctx)
      ? leases
      : Math.min(leases, Math.max(penalty ? 0 : 2, Math.floor(leases * pickFraction)));
  return {
    leases,
    max_picked_leases,
    open_prs: th.limits.open_prs ?? base.open_prs,
    submissions_per_day: th.limits.submissions_per_day,
    lease_penalty: penalty,
    throughput: th,
  };
}

/**
 * New-account lease allowance (policy/tiers.yaml `new_account`, owner decision 2026-12-14). Applies to a T1 person
 * whose GitHub account is younger than `under_days` and who has no eligibility exception and no throughput profile.
 * `used` counts every lease the person has ever held. Returns undefined when the rule does not apply.
 */
export function newAccountAllowance(ctx: Ctx, p: PersonRow, knownOnProbation?: boolean): { total: number; used: number; under_days: number } | undefined {
  const rule = (ctx.policy.tiers as { new_account?: { under_days?: number; lease_total?: number } }).new_account;
  const under = Number(rule?.under_days ?? 0);
  const total = Number(rule?.lease_total ?? 0);
  if (!(under > 0) || !(total > 0)) return undefined;
  if (effectiveTier(ctx, p) !== "T1" || isMaintainer(ctx, p.id)) return undefined;
  const created = new Date(p.created_at).getTime();
  if (!Number.isFinite(created) || ctx.now().getTime() - created >= under * DAY) return undefined;
  const th = throughput(ctx, p, { onProbation: knownOnProbation });
  if (tierException(ctx, p.id) || (th.profile && th.profile.source !== "earned")) return undefined;
  const used = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id}`;
      return rows[0]?.n ?? 0;
    }),
  );
  return { total, used, under_days: under };
}

export function upsertFromViewer(ctx: Ctx, v: Viewer): { person: PersonRow; created: boolean } {
  const now = iso(ctx.now());
  const existing = personRow(ctx, v.databaseId);
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (existing) {
        yield* sql`UPDATE people SET login = ${v.login}, created_at = ${v.createdAt}, updated_at = ${now} WHERE id = ${v.databaseId}`;
      } else {
        yield* sql`INSERT INTO people (id, login, created_at, updated_at) VALUES (${v.databaseId}, ${v.login}, ${v.createdAt}, ${now})`;
      }
    }),
  );
  return { person: requirePerson(ctx, v.databaseId), created: !existing };
}

export function publicPerson(ctx: Ctx, p: PersonRow) {
  const prob = onProbation(ctx, p);
  return {
    id: p.id,
    login: p.login,
    tier: p.tier as Tier,
    tier_inputs: parseJson<Record<string, number | string | boolean>>(p.tier_inputs, {}),
    badge: isBadge(ctx, p.id),
    maintainer: isMaintainer(ctx, p.id),
    probation: prob,
    throughput: publicThroughput(ctx, p, { onProbation: prob }),
    tier_source: tierSource(ctx, p),
    exception: ((ex) => (ex ? { tier: ex.tier, issue: ex.issue, expires: ex.expires } : null))(tierException(ctx, p.id)),
    implementer: publicImplementer(ctx, p.id),
  };
}

/** The public Implementer role on a person's page (ADR 0025). Never anything about a reservation. */
export function publicImplementer(ctx: Ctx, id: number): { scope: string[]; source: "roster" | "accepted"; since: string; expires: string | null; affiliation: string | null } | null {
  const r = activeImplementers(ctx.governance, ctx.now()).find((e) => e.id === id);
  if (r) return { scope: r.scope, source: "roster", since: r.granted_at, expires: r.expires, affiliation: r.affiliation };
  const a = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ scope: string; at: string }>`SELECT scope, at FROM implementer_accepted WHERE person = ${id}`;
      return rows[0];
    }),
  );
  return a ? { scope: parseJson<string[]>(a.scope, []), source: "accepted", since: a.at, expires: null, affiliation: null } : null;
}

/** Public view of a throughput profile (ADR 0020): name, expiry and the limits it sets; null when none is in force. */
export function publicThroughput(ctx: Ctx, p: PersonRow, opts?: { onProbation?: boolean }): SnapshotThroughput | null {
  const th = throughput(ctx, p, opts);
  return th.profile ? { profile: th.profile.name, expires: th.profile.expires, source: th.profile.source, limits: th.limits } : null;
}
