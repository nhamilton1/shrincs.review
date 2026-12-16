// Public live operational telemetry and stuck-work triage detector (GET /api/v1/status/live).
// Memoized for 2 seconds per database handle so rapid browser polling (every 3–5 s across tabs) stays sub-millisecond
// while remaining strictly public (never reads sessions, operator_audit, implementer_reservations, report notes, or raw errors).
import { deriveAll, deriveFollowUps, deriveGraveyard, type RepoContent } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { AUTO_REVIEW_LIMITS, DEFAULT_MAX_IN_FLIGHT } from "./autoreview.ts";
import { BUG_LIMITS } from "./bugreport.ts";
import type { Ctx } from "./context.ts";
import { mode, pauses } from "./controls.ts";
import type { Db } from "./db.ts";
import { readQueue } from "./internal.ts";
import { stuckState, type LeaseRow } from "./leases.ts";
import { queuePolicy } from "./questions.ts";
import { releaseVersion } from "./release.ts";
import { protocolInfo } from "./snapshot.ts";
import { decodeSqlRows, runSqlRead } from "./sqlite-reads.ts";
import { allMergedSlots, deriveCtx, liveState, readSlotCounts, type TaskRow } from "./tasks.ts";
import { DAY, HOUR, MIN, iso } from "./util.ts";
import { taskWindow, windowStatus } from "./window.ts";

export const LIVE_STATUS_SCHEMA = "shrincs-live-status/1" as const;
export const LIVE_STATUS_TTL_MS = 2_000;
const MICRO_USD = 1_000_000;
const BUCKET_MS = 5 * MIN;
const BUCKET_COUNT = 12;
const STALLED_DISPATCH_MS = 10 * MIN;
const STALLED_QUEUE_MS = 10 * MIN;
const AGING_INTAKE_MS = 30 * MIN;
const EXPIRING_SOON_MS = 20 * MIN;

export interface ThroughputWindow {
  leases_claimed: number;
  leases_fulfilled: number;
  leases_released: number;
  leases_expired: number;
  prs_merged: number;
  submissions: number;
  ledger_entries: number;
  points_awarded: number;
  webhook_deliveries: number;
  auto_reviews_done: number;
  audit_events: number;
}

export interface ThroughputBucket5m {
  start: string;
  end: string;
  claims: number;
  fulfilled: number;
  merges: number;
  submissions: number;
  settlements: number;
  deliveries: number;
  auto_reviews: number;
}

export type StaleLeaseReason = "overdue" | "blocked" | "no-progress" | "heartbeat-stale" | "expiring-soon";

export interface LiveStatus {
  schema: typeof LIVE_STATUS_SCHEMA;
  generated_at: string;
  service: {
    mode: "normal" | "paused" | "degraded-no-leases";
    components: { name: string; state: "ok" | "degraded" | "down" | "paused" }[];
    pauses: { scope: string; reason: string; since: string }[];
    started_at: string;
    uptime_seconds: number;
    release: string;
    protocol_version: string;
    memory: { rss_mb: number; heap_used_mb: number; heap_total_mb: number };
    content_sync: {
      enabled: boolean;
      latest_sha: string | null;
      latest_at: string | null;
      age_seconds: number | null;
      last_outcome: string | null;
    };
    audit: {
      total_entries: number;
      latest_at: string | null;
      age_seconds: number | null;
    };
  };
  throughput: {
    windows: {
      "5m": ThroughputWindow;
      "15m": ThroughputWindow;
      "1h": ThroughputWindow;
      "24h": ThroughputWindow;
    };
    buckets_5m: ThroughputBucket5m[];
    budgets: {
      auto_review: {
        enabled: boolean;
        day_usd: number;
        day_cap_usd: number;
        month_usd: number;
        month_cap_usd: number;
      };
      bug_reports_today: {
        day: string;
        new_issues: number;
        new_issue_cap: number;
        plus_ones: number;
        manual_fallbacks: number;
      };
    };
  };
  queues: {
    tasks: {
      open_tasks: number;
      open_slots: number;
      active_leases: number;
      backlog_tasks: number;
      kinds: {
        kind: string;
        open_tasks: number;
        open_slots: number;
        unbounded_tasks: number;
        active_leases: number;
        backlog_tasks: number;
      }[];
    };
    task_window: ReturnType<typeof windowStatus> | null;
    prs: {
      open_total: number;
      open_healthy: number;
      open_failing: number;
      open_blocking: number;
    };
    intake: {
      pending: number;
      rejected: number;
      withdrawn: number;
    };
    auto_review: {
      queued: number;
      dispatched: number;
      done: number;
      failed: number;
      backlog: number;
      max_in_flight: number;
      oldest_queued_age_minutes: number | null;
    };
    question_reviews: {
      pending: number;
      max_pending: number;
    };
  };
  stuck: {
    summary: {
      total_attention: number;
      blocking_count: number;
      categories_flagged: number;
    };
    failing_prs: {
      count: number;
      blocking_count: number;
      items: {
        pr: number;
        pr_url: string;
        author_login: string;
        lease: string | null;
        task: string | null;
        failing_since: string;
        age_minutes: number;
        blocks_leasing: boolean;
      }[];
    };
    stale_leases: {
      count: number;
      overdue_count: number;
      items: {
        id: string;
        task: string;
        kind: string;
        holder_login: string;
        reason: StaleLeaseReason;
        issued_at: string;
        last_heartbeat_at: string;
        expires_at: string;
        heartbeat_age_minutes: number;
        expires_in_minutes: number;
        stuck_since: string | null;
        release_at: string | null;
        has_submission: boolean;
      }[];
    };
    auto_review: {
      failed_count: number;
      stalled_dispatched_count: number;
      provisional_unconfirmed_count: number;
      prover_unverified_count: number;
      failed_jobs: {
        id: string;
        object: string;
        kind: string;
        state: string;
        updated_at: string;
        age_minutes: number;
        error_kind: string;
      }[];
      awaiting_confirmation: {
        object: string;
        kind: string;
        verdict: string;
        severity: string | null;
        confidence: number;
        model: string;
        at: string;
        age_minutes: number;
      }[];
      awaiting_prover: {
        object: string;
        kind: string;
        verdict: string;
        severity: string | null;
        at: string;
        age_minutes: number;
      }[];
    };
    pending_questions: {
      count: number;
      oldest_age_minutes: number;
      items: {
        id: string;
        title: string;
        author_login: string;
        queued_at: string;
        age_minutes: number;
      }[];
    };
    aging_intake: {
      total_in_intake: number;
      aging_count: number;
      items: {
        id: string;
        pr: number;
        pr_url: string;
        title: string;
        claimed_severity: string;
        author_login: string;
        received_at: string;
        age_minutes: number;
        pr_failing: boolean;
      }[];
    };
    open_reports: {
      count: number;
      items: {
        id: string;
        kind: string;
        object: string;
        at: string;
        age_minutes: number;
      }[];
    };
  };
  recent_events: {
    seq: number;
    at: string;
    actor: string;
    op: string;
    object: string;
    new_state: string | null;
  }[];
  sitrep: LiveSitrep;
}

export interface LiveSitrep {
  accepted_findings: number;
  findings_under_review: number;
  free_task_slots: number;
  active_leases: number;
  contributors: number;
  questions_asked: number;
  questions_answered: number;
  questions_awaiting: number;
  questions_open: number;
  questions_set_aside: number;
  findings_filed: number;
  findings_duplicate: number;
  findings_refuted: number;
  nothing_found: number;
  reviews_written: number;
  accepted_severities: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    informational: number;
    unrated: number;
  };
}

const IN_REVIEW_FINDING_STATES = new Set(["in-review", "contested", "escalated-review", "maintainer-decision", "reopened"]);
const CHECK_TASK_KINDS = new Set(["finding-review", "object-review", "refute-attempt", "unknown"]);

interface RepoSitrepCache {
  key: string;
  accepted_findings: number;
  findings_under_review: number;
  findings_filed: number;
  findings_duplicate: number;
  findings_refuted: number;
  nothing_found: number;
  reviews_written: number;
  accepted_severities: LiveSitrep["accepted_severities"];
  authorIds: number[];
  repoTaskIds: Set<string> | null;
}

const repoSitrepCache = new WeakMap<RepoContent, RepoSitrepCache>();

function collectAuthors(set: Set<number>, ids: unknown): void {
  if (Array.isArray(ids)) {
    for (const id of ids) if (typeof id === "number" && Number.isInteger(id)) set.add(id);
  }
}

const computeRepoSitrep = Effect.fn("LiveStatus.computeRepoSitrep")(function* (ctx: Ctx) {
  const repo = ctx.repo;
  const emptySev = { critical: 0, high: 0, medium: 0, low: 0, informational: 0, unrated: 0 };
  if (!repo) {
    return {
      accepted_findings: 0, findings_under_review: 0, findings_filed: 0, findings_duplicate: 0, findings_refuted: 0,
      nothing_found: 0, reviews_written: 0, accepted_severities: emptySev, authorIds: [] as number[], repoTaskIds: null as Set<string> | null,
    };
  }
  const sql = yield* SqlClient.SqlClient;
  const [drow] = yield* sql<{ n: number; latest: string | null }>`SELECT COUNT(*) AS n, MAX(COALESCE(confirmed_at, at)) AS latest FROM designations`;
  const key = `${drow?.n ?? 0}:${drow?.latest ?? ""}`;
  const hit = repoSitrepCache.get(repo);
  if (hit && hit.key === key) return hit;

  const derived = deriveAll(repo, deriveCtx(ctx));
  const outcomes = [...derived.findings.values()];
  let accepted_findings = 0;
  let findings_under_review = 0;
  let findings_duplicate = 0;
  let findings_refuted = 0;
  const sev = { ...emptySev };
  for (const o of outcomes) {
    if (o.state === "accepted") {
      accepted_findings++;
      const vs = o.verified_severity;
      if (vs && vs in sev) sev[vs as keyof typeof sev]++;
      else sev.unrated++;
    } else if (IN_REVIEW_FINDING_STATES.has(o.state)) findings_under_review++;
    else if (o.state === "duplicate") findings_duplicate++;
    else if (o.state === "refuted") findings_refuted++;
  }
  const nothing_found = deriveGraveyard(repo, outcomes).filter((g) => g.kind === "null-result").length;
  const reviews_written = repo.findings.reduce((s, b) => s + b.reviews.length, 0) + repo.reviews.length;

  const authors = new Set<number>();
  for (const m of repo.governance.maintainers ?? []) if (typeof m.id === "number") authors.add(m.id);
  for (const b of repo.governance.badges ?? []) if (typeof b.id === "number") authors.add(b.id);
  for (const x of repo.governance.exceptions ?? []) if (typeof x.id === "number") authors.add(x.id);
  for (const p of repo.people ?? []) if (typeof p.data?.id === "number") authors.add(p.data.id);
  for (const p of repo.pins) collectAuthors(authors, (p.data as { authors?: unknown }).authors);
  for (const n of repo.nodes) collectAuthors(authors, n.data.authors);
  for (const t of repo.tasks) collectAuthors(authors, t.data.authors);
  for (const b of repo.findings) {
    collectAuthors(authors, b.finding.data.authors);
    for (const r of b.reviews) collectAuthors(authors, r.data.authors);
    for (const d of b.decisions) collectAuthors(authors, d.data.authors);
  }
  for (const r of repo.reviews) collectAuthors(authors, r.data.authors);
  for (const d of repo.decisions) collectAuthors(authors, d.data.authors);
  for (const l of repo.leads) collectAuthors(authors, l.data.authors);
  for (const g of repo.graveyard) collectAuthors(authors, g.data.authors);
  for (const f of deriveFollowUps(repo)) collectAuthors(authors, f.credited);

  const repoTaskIds = new Set<string>();
  for (const t of repo.tasks) if (typeof t.data?.id === "string") repoTaskIds.add(t.data.id);

  const built: RepoSitrepCache = {
    key,
    accepted_findings,
    findings_under_review,
    findings_filed: repo.findings.length,
    findings_duplicate,
    findings_refuted,
    nothing_found,
    reviews_written,
    accepted_severities: sev,
    authorIds: [...authors],
    repoTaskIds,
  };
  repoSitrepCache.set(repo, built);
  return built;
});

const buildLiveSitrep = Effect.fnUntraced(function* (ctx: Ctx, openSlots: number, activeLeases: number) {
  const sql = yield* SqlClient.SqlClient;
  const r = yield* computeRepoSitrep(ctx);
  const people = new Set<number>(r.authorIds);
  const peopleRows = yield* sql<{ id: number }>`SELECT id FROM people
    UNION SELECT DISTINCT holder AS id FROM leases
    UNION SELECT DISTINCT author AS id FROM intake
    UNION SELECT DISTINCT author AS id FROM implementer_entries`;
  for (const row of peopleRows) {
    if (typeof row.id === "number" && Number.isInteger(row.id)) people.add(row.id);
  }

  const slotMap = yield* readSlotCounts();
  const mergedMap = allMergedSlots(ctx);
  const winEnabled = taskWindow(ctx).enabled;
  let questions_asked = 0;
  let questions_answered = 0;
  let questions_awaiting = 0;
  let questions_open = 0;
  let questions_set_aside = 0;
  const taskRows = yield* sql<TaskRow>`SELECT * FROM tasks`;
  for (const t of taskRows) {
    if (!t.kind || CHECK_TASK_KINDS.has(t.kind)) continue;
    if (t.synthetic === 0) {
      // Non-synthetic tasks whose file was removed from main (retired with reason removed-from-main) are not part of
      // the repository's task universe in site/src/lib/data.ts; only count repo tasks still present on main.
      if (r.repoTaskIds !== null ? !r.repoTaskIds.has(t.id) : (t.base_state === "retired" && t.path === null)) continue;
    } else {
      // Match readTaskSummaries(ctx, false) used by /api/v1/snapshot: exclude synthetic tasks without a path that were
      // retired and synthetic tasks sitting in the active-window backlog.
      if (t.base_state === "retired" && t.path === null) continue;
      if (winEnabled && t.base_state === "open" && t.backlog === 1) continue;
    }
    questions_asked++;
    const raw = slotMap.get(t.id);
    const counts = raw
      ? { active: raw.active, fulfilled: raw.fulfilled, merged: mergedMap.get(t.id) ?? 0 }
      : { active: 0, fulfilled: 0, merged: 0 };
    const st = liveState(ctx, t, counts);
    if (st === "done") questions_answered++;
    else if (st === "awaiting-outcome") questions_awaiting++;
    else if (st === "open" || st === "full" || st === "proposed" || st === "backlog") questions_open++;
    else questions_set_aside++;
  }

  const sitrep: LiveSitrep = {
    accepted_findings: r.accepted_findings,
    findings_under_review: r.findings_under_review,
    free_task_slots: openSlots,
    active_leases: activeLeases,
    contributors: people.size,
    questions_asked,
    questions_answered,
    questions_awaiting,
    questions_open,
    questions_set_aside,
    findings_filed: r.findings_filed,
    findings_duplicate: r.findings_duplicate,
    findings_refuted: r.findings_refuted,
    nothing_found: r.nothing_found,
    reviews_written: r.reviews_written,
    accepted_severities: r.accepted_severities,
  };
  return sitrep;
});

const emptyWindow = (): ThroughputWindow => ({
  leases_claimed: 0,
  leases_fulfilled: 0,
  leases_released: 0,
  leases_expired: 0,
  prs_merged: 0,
  submissions: 0,
  ledger_entries: 0,
  points_awarded: 0,
  webhook_deliveries: 0,
  auto_reviews_done: 0,
  audit_events: 0,
});

const ageMinutes = (nowMs: number, tsIso: string): number => {
  const t = Date.parse(tsIso);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((nowMs - t) / MIN));
};

const ageSeconds = (nowMs: number, tsIso: string | null): number | null => {
  if (!tsIso) return null;
  const t = Date.parse(tsIso);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / 1_000));
};

/** Classify internal auto-review errors into a closed public vocabulary so raw Lambda strings never leak. */
function classifyAutoReviewError(state: string, error: string | null): string {
  if (state === "dispatched") return "stalled-in-flight";
  if (!error) return "reviewer-error";
  if (/dispatch timeout|timed out/i.test(error)) return "timeout";
  if (error.startsWith("result failed validation")) return "validation-failed";
  if (error.startsWith("duplicate_of ")) return "duplicate-invalid";
  if (error.startsWith("invoke rejected")) return "invoke-rejected";
  if (/payload|240000|too large/i.test(error)) return "payload-too-large";
  return "reviewer-error";
}

/**
 * Find a safe lower-bound `seq` for append-only tables (`audit`, `ledger`) whose timestamps grow with `seq`,
 * keeping 24-hour window aggregations O(log N + recent_rows) even on multi-million-row databases.
 */
const lowerBoundSeqSince = Effect.fnUntraced(function* (table: "audit" | "ledger", cutoffIso: string) {
  const sql = yield* SqlClient.SqlClient;
  // SQLite can seek each primary-key endpoint separately; combining MIN and MAX scans the table.
  const [bounds] = yield* (table === "audit"
    ? sql<{ min_seq: number | null; max_seq: number | null }>`SELECT (SELECT MIN(seq) FROM audit) AS min_seq, (SELECT MAX(seq) FROM audit) AS max_seq`
    : sql<{ min_seq: number | null; max_seq: number | null }>`SELECT (SELECT MIN(seq) FROM ledger) AS min_seq, (SELECT MAX(seq) FROM ledger) AS max_seq`);
  if (!bounds || bounds.min_seq === null || bounds.max_seq === null) return 1;
  if (bounds.max_seq - bounds.min_seq <= 4_000) return bounds.min_seq;
  let lo = bounds.min_seq;
  let hi = bounds.max_seq + 1;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const [row] = yield* (table === "audit"
      ? sql<{ seq: number; at: string }>`SELECT seq, at FROM audit WHERE seq >= ${mid} ORDER BY seq ASC LIMIT 1`
      : sql<{ seq: number; at: string }>`SELECT seq, at FROM ledger WHERE seq >= ${mid} ORDER BY seq ASC LIMIT 1`);
    if (!row || row.at >= cutoffIso) hi = mid;
    else lo = row.seq + 1;
  }
  return Math.max(bounds.min_seq, lo - 200);
});

const readAutoReviewSpendMicros = Effect.fnUntraced(function* (period: "day" | "month", value: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* (period === "day"
    ? sql<{ s: number | null }>`SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE day = ${value}`
    : sql<{ s: number | null }>`SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE month = ${value}`);
  return row?.s ?? 0;
});

const readPeopleLogins = Effect.fnUntraced(function* (personIds: readonly number[]) {
  const loginById = new Map<number, string>();
  if (personIds.length === 0) return loginById;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: number; login: string }>`SELECT id, login FROM people WHERE ${sql.in("id", personIds)}`;
  for (const p of rows) loginById.set(p.id, p.login);
  return loginById;
});

const decodeAuditWindows = decodeSqlRows(Schema.Struct({
  events_5m: Schema.Int, events_15m: Schema.Int, events_1h: Schema.Int, events_24h: Schema.Int,
}));

const REASON_ORDER: Record<StaleLeaseReason, number> = {
  overdue: 0,
  blocked: 1,
  "no-progress": 2,
  "heartbeat-stale": 3,
  "expiring-soon": 4,
};

function singleLineTitle(raw: string, maxLen = 140): string {
  const first = (raw.split("\n")[0] ?? "").trim();
  return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

const readLiveStatus = Effect.fn("LiveStatus.read")(function* (ctx: Ctx) {
  const sql = yield* SqlClient.SqlClient;
  const now = ctx.now();
  const nowMs = now.getTime();
  const nowIso = iso(now);
  const day = nowIso.slice(0, 10);
  const month = nowIso.slice(0, 7);

  const cut5m = iso(new Date(nowMs - 5 * MIN));
  const cut15m = iso(new Date(nowMs - 15 * MIN));
  const cut1h = iso(new Date(nowMs - HOUR));
  const cut24h = iso(new Date(nowMs - DAY));
  const cutStalledDispatch = iso(new Date(nowMs - STALLED_DISPATCH_MS));
  const cutAgingIntake = iso(new Date(nowMs - AGING_INTAKE_MS));

  const m = mode(ctx);
  const pauseList = pauses(ctx);
  const proto = protocolInfo(ctx, "latest");
  const mem = process.memoryUsage();
  const round1 = (n: number) => Math.round(n * 10) / 10;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  // ---- Service, audit head & content sync ------------------------------------------------------------------
  const [lastAudit] = yield* sql<{ seq: number; at: string }>`SELECT seq, at FROM audit ORDER BY seq DESC LIMIT 1`;
  const [lastSync] = yield* sql<{ object: string; at: string; new_state: string | null }>`SELECT object, at, new_state FROM audit INDEXED BY audit_op_seq WHERE op = 'content.sync' ORDER BY seq DESC LIMIT 1`;
  const syncFailed = lastSync?.new_state === "failed";
  const arLimits = ctx.autoReview?.limits ?? AUTO_REVIEW_LIMITS;
  const arEnabled = !!ctx.autoReview;

  // ---- Rolling throughput windows + 12 x 5-minute buckets --------------------------------------------------
  const windows = { "5m": emptyWindow(), "15m": emptyWindow(), "1h": emptyWindow(), "24h": emptyWindow() };
  const start60Ms = nowMs - BUCKET_COUNT * BUCKET_MS;
  const buckets: ThroughputBucket5m[] = Array.from({ length: BUCKET_COUNT }, (_, i) => ({
    start: iso(new Date(start60Ms + i * BUCKET_MS)),
    end: iso(new Date(start60Ms + (i + 1) * BUCKET_MS)),
    claims: 0,
    fulfilled: 0,
    merges: 0,
    submissions: 0,
    settlements: 0,
    deliveries: 0,
    auto_reviews: 0,
  }));

  const bucketFor = (tsIso: string): ThroughputBucket5m | null => {
    if (tsIso < cut1h || tsIso > nowIso) return null;
    const ms = Date.parse(tsIso);
    if (!Number.isFinite(ms) || ms < start60Ms) return null;
    const idx = Math.min(BUCKET_COUNT - 1, Math.max(0, Math.floor((ms - start60Ms) / BUCKET_MS)));
    return buckets[idx] ?? null;
  };

  const bumpWindows = (tsIso: string, fn: (w: ThroughputWindow) => void) => {
    if (tsIso >= cut24h) fn(windows["24h"]);
    if (tsIso >= cut1h) fn(windows["1h"]);
    if (tsIso >= cut15m) fn(windows["15m"]);
    if (tsIso >= cut5m) fn(windows["5m"]);
  };

  for (const r of yield* sql<{ issued_at: string }>`SELECT issued_at FROM leases WHERE issued_at >= ${cut24h}`) {
    bumpWindows(r.issued_at, (w) => { w.leases_claimed++; });
    const b = bucketFor(r.issued_at);
    if (b) b.claims++;
  }

  for (const r of yield* sql<{ state: string; ended_at: string }>`SELECT state, ended_at FROM leases INDEXED BY leases_ended_at WHERE ended_at IS NOT NULL AND ended_at >= ${cut24h}`) {
    if (r.state === "fulfilled") {
      bumpWindows(r.ended_at, (w) => { w.leases_fulfilled++; });
      const b = bucketFor(r.ended_at);
      if (b) b.fulfilled++;
    } else if (r.state === "released") {
      bumpWindows(r.ended_at, (w) => { w.leases_released++; });
    } else if (r.state === "expired") {
      bumpWindows(r.ended_at, (w) => { w.leases_expired++; });
    }
  }

  for (const r of yield* sql<{ merged_at: string }>`SELECT merged_at FROM merges WHERE merged_at >= ${cut24h}`) {
    bumpWindows(r.merged_at, (w) => { w.prs_merged++; });
    const b = bucketFor(r.merged_at);
    if (b) b.merges++;
  }

  for (const r of yield* sql<{ at: string }>`SELECT at FROM submissions WHERE at >= ${cut24h}`) {
    bumpWindows(r.at, (w) => { w.submissions++; });
    const b = bucketFor(r.at);
    if (b) b.submissions++;
  }

  const ledgerSeq24h = yield* lowerBoundSeqSince("ledger", cut24h);
  const pointsCenti = { "5m": 0, "15m": 0, "1h": 0, "24h": 0 };
  for (const r of yield* sql<{ at: string; centipoints: number }>`SELECT at, centipoints FROM ledger WHERE seq >= ${ledgerSeq24h} AND at >= ${cut24h}`) {
    const pos = Math.max(0, r.centipoints);
    if (r.at >= cut24h) { windows["24h"].ledger_entries++; pointsCenti["24h"] += pos; }
    if (r.at >= cut1h) { windows["1h"].ledger_entries++; pointsCenti["1h"] += pos; }
    if (r.at >= cut15m) { windows["15m"].ledger_entries++; pointsCenti["15m"] += pos; }
    if (r.at >= cut5m) { windows["5m"].ledger_entries++; pointsCenti["5m"] += pos; }
    const b = bucketFor(r.at);
    if (b) b.settlements++;
  }
  windows["5m"].points_awarded = Math.round(pointsCenti["5m"] / 100);
  windows["15m"].points_awarded = Math.round(pointsCenti["15m"] / 100);
  windows["1h"].points_awarded = Math.round(pointsCenti["1h"] / 100);
  windows["24h"].points_awarded = Math.round(pointsCenti["24h"] / 100);

  for (const r of yield* sql<{ at: string }>`SELECT at FROM deliveries INDEXED BY deliveries_at WHERE at >= ${cut24h}`) {
    bumpWindows(r.at, (w) => { w.webhook_deliveries++; });
    const b = bucketFor(r.at);
    if (b) b.deliveries++;
  }

  for (const r of yield* sql<{ updated_at: string }>`SELECT updated_at FROM auto_review_jobs INDEXED BY auto_review_jobs_state WHERE state = 'done' AND updated_at >= ${cut24h}`) {
    bumpWindows(r.updated_at, (w) => { w.auto_reviews_done++; });
    const b = bucketFor(r.updated_at);
    if (b) b.auto_reviews++;
  }

  // ---- Budgets (auto-review & bug reports) & audit window counts -------------------------------------------
  // Like bumpWindows, counts have no upper time bound.
  const auditSeq24h = yield* lowerBoundSeqSince("audit", cut24h);
  const auditRows = yield* sql`SELECT
    COUNT(*) FILTER (WHERE at >= ${cut5m}) AS events_5m,
    COUNT(*) FILTER (WHERE at >= ${cut15m}) AS events_15m,
    COUNT(*) FILTER (WHERE at >= ${cut1h}) AS events_1h,
    COUNT(*) AS events_24h
    FROM audit WHERE seq >= ${auditSeq24h} AND at >= ${cut24h}`;
  const [audit] = yield* decodeAuditWindows(auditRows);
  if (!audit) throw new Error("Live audit window aggregate returned no row");
  windows["5m"].audit_events = audit.events_5m;
  windows["15m"].audit_events = audit.events_15m;
  windows["1h"].audit_events = audit.events_1h;
  windows["24h"].audit_events = audit.events_24h;

  const daySpendMicros = yield* readAutoReviewSpendMicros("day", day);
  const monthSpendMicros = yield* readAutoReviewSpendMicros("month", month);
  const bugOutcomes = new Map(
    (yield* sql<{ outcome: string; n: number }>`SELECT outcome, COUNT(*) AS n FROM bug_reports INDEXED BY bug_reports_day WHERE day = ${day} GROUP BY outcome`)
      .map((r) => [r.outcome, r.n]),
  );
  const taskQ = yield* readQueue(ctx);

  // ---- Queues & capacity -----------------------------------------------------------------------------------
  const win = windowStatus(ctx) ?? null;
  const activeByKind = new Map(
    (yield* sql<{ kind: string; n: number }>`SELECT kind, COUNT(*) AS n FROM leases WHERE state = 'active' GROUP BY kind`)
      .map((r) => [r.kind, r.n]),
  );
  const backlogByKind = new Map(
    win
      ? (yield* sql<{ kind: string; n: number }>`SELECT kind, COUNT(*) AS n FROM tasks INDEXED BY tasks_backlog_kind WHERE base_state = 'open' AND backlog = 1 GROUP BY kind`)
        .map((r) => [r.kind, r.n])
      : [],
  );
  const allKinds = new Set<string>([...taskQ.kinds.map((k) => k.kind), ...activeByKind.keys(), ...backlogByKind.keys()]);
  const openKindMap = new Map(taskQ.kinds.map((k) => [k.kind, k]));
  const mergedKinds = [...allKinds].sort().map((kind) => {
    const base = openKindMap.get(kind);
    return {
      kind,
      open_tasks: base?.open_tasks ?? 0,
      open_slots: base?.open_slots ?? 0,
      unbounded_tasks: base?.unbounded_tasks ?? 0,
      active_leases: activeByKind.get(kind) ?? 0,
      backlog_tasks: backlogByKind.get(kind) ?? 0,
    };
  });
  let totalBacklog = 0;
  for (const n of backlogByKind.values()) totalBacklog += n;

  const [openPrsRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM prs WHERE state = 'open'`;
  const openPrsCount = openPrsRow?.n ?? 0;
  const intakeCounts = new Map(
    (yield* sql<{ state: string; n: number }>`SELECT state, COUNT(*) AS n FROM intake GROUP BY state`)
      .map((r) => [r.state, r.n]),
  );
  const arStateCounts = new Map(
    (yield* sql<{ state: string; n: number }>`SELECT state, COUNT(*) AS n FROM auto_review_jobs INDEXED BY auto_review_jobs_state GROUP BY state`)
      .map((r) => [r.state, r.n]),
  );
  const [oldestQueuedArRow] = yield* sql<{ oldest: string | null }>`SELECT MIN(updated_at) AS oldest FROM auto_review_jobs INDEXED BY auto_review_jobs_state WHERE state = 'queued'`;
  const oldestQueuedArAgeMinutes = oldestQueuedArRow?.oldest ? ageMinutes(nowMs, oldestQueuedArRow.oldest) : null;
  const qPol = queuePolicy(ctx);

  // ---- Stuck & Needs Triage Detectors ----------------------------------------------------------------------
  const blockAfterMs = ctx.policy.leases.attention_block_hours * HOUR;

  // 1) Failing open PRs
  const failingPrRows = yield* sql<{
    pr: number;
    author: number;
    login: string | null;
    lease: string | null;
    task: string | null;
    failing_since: string;
  }>`SELECT pr.pr, pr.author, p.login, pr.lease, l.task, pr.failing_since
     FROM prs pr
     LEFT JOIN people p ON p.id = pr.author
     LEFT JOIN leases l ON l.id = pr.lease
     WHERE pr.state = 'open' AND pr.failing_since IS NOT NULL
     ORDER BY pr.failing_since ASC, pr.pr ASC`;
  let failingBlockingCount = 0;
  const failingPrItems = failingPrRows.slice(0, 25).map((r) => {
    const blocks = nowMs - Date.parse(r.failing_since) > blockAfterMs;
    return {
      pr: r.pr,
      pr_url: `https://github.com/${ctx.config.contentRepo}/pull/${r.pr}`,
      author_login: r.login ?? `u${r.author}`,
      lease: r.lease,
      task: r.task,
      failing_since: r.failing_since,
      age_minutes: ageMinutes(nowMs, r.failing_since),
      blocks_leasing: blocks,
    };
  });
  for (const r of failingPrRows) {
    if (nowMs - Date.parse(r.failing_since) > blockAfterMs) failingBlockingCount++;
  }

  // 2) Stale, stuck, overdue, or soon-expiring active leases
  const activeLeaseRows = yield* sql<LeaseRow & { holder_login: string | null; has_sub: number }>`SELECT l.*, p.login AS holder_login,
       EXISTS(SELECT 1 FROM submissions s WHERE s.lease = l.id) AS has_sub
     FROM leases l
     LEFT JOIN people p ON p.id = l.holder
     WHERE l.state = 'active'`;
  const hbStaleMs = 2 * ctx.policy.leases.heartbeat_interval_minutes * MIN;
  let overdueLeasesCount = 0;
  const flaggedLeases: LiveStatus["stuck"]["stale_leases"]["items"] = [];
  for (const l of activeLeaseRows) {
    const dueIso = l.expires_at < l.hard_deadline ? l.expires_at : l.hard_deadline;
    const dueMs = Date.parse(dueIso);
    const hbMs = Date.parse(l.last_heartbeat_at);
    const hbAgeMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : 0;
    const st = stuckState(ctx, l, now);
    let reason: StaleLeaseReason | null = null;
    if (Number.isFinite(dueMs) && dueMs <= nowMs) {
      reason = "overdue";
      overdueLeasesCount++;
    } else if (st && st.why === "blocked") {
      reason = "blocked";
    } else if (st && st.why === "no-progress") {
      reason = "no-progress";
    } else if (hbAgeMs > hbStaleMs) {
      reason = "heartbeat-stale";
    } else if (!l.has_sub && Number.isFinite(dueMs) && dueMs - nowMs <= EXPIRING_SOON_MS) {
      reason = "expiring-soon";
    }
    if (!reason) continue;
    flaggedLeases.push({
      id: l.id,
      task: l.task,
      kind: l.kind,
      holder_login: l.holder_login ?? `u${l.holder}`,
      reason,
      issued_at: l.issued_at,
      last_heartbeat_at: l.last_heartbeat_at,
      expires_at: dueIso,
      heartbeat_age_minutes: Math.floor(hbAgeMs / MIN),
      expires_in_minutes: Number.isFinite(dueMs) ? Math.floor((dueMs - nowMs) / MIN) : 0,
      stuck_since: st?.since ?? null,
      release_at: st?.releaseAt ?? null,
      has_submission: Boolean(l.has_sub),
    });
  }
  flaggedLeases.sort((a, b) =>
    REASON_ORDER[a.reason] - REASON_ORDER[b.reason] ||
    a.expires_in_minutes - b.expires_in_minutes ||
    (a.id < b.id ? -1 : 1),
  );

  // 3) Auto-review failures, stalled dispatched jobs, unconfirmed provisional high/critical, and unverified proof-related
  const failedArCount = arStateCounts.get("auto-review-failed") ?? 0;
  const [stalledDispatchedRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM auto_review_jobs INDEXED BY auto_review_jobs_state WHERE state = 'dispatched' AND updated_at <= ${cutStalledDispatch}`;
  const stalledDispatchedCount = stalledDispatchedRow?.n ?? 0;
  const failedOrStalledJobs = (yield* sql<{
    id: string;
    object: string;
    kind: string;
    state: string;
    updated_at: string;
    error: string | null;
  }>`SELECT id, object, kind, state, updated_at, error
     FROM auto_review_jobs
     WHERE state = 'auto-review-failed' OR (state = 'dispatched' AND updated_at <= ${cutStalledDispatch})
     ORDER BY CASE WHEN state = 'dispatched' THEN 0 ELSE 1 END, updated_at DESC, id ASC
     LIMIT 20`).map((j) => ({
    id: j.id,
    object: j.object,
    kind: j.kind,
    state: j.state,
    updated_at: j.updated_at,
    age_minutes: ageMinutes(nowMs, j.updated_at),
    error_kind: classifyAutoReviewError(j.state, j.error),
  }));

  const [provisionalRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM designations WHERE effect = 'provisional' AND confirmed_by IS NULL`;
  const provisionalCount = provisionalRow?.n ?? 0;
  const awaitingConfirmation = (yield* sql<{
    object: string;
    kind: string;
    verdict: string;
    severity: string | null;
    confidence: number;
    model: string;
    at: string;
  }>`SELECT object, kind, verdict, severity, confidence, model, at
     FROM designations
     WHERE effect = 'provisional' AND confirmed_by IS NULL
     ORDER BY at ASC, object ASC
     LIMIT 20`).map((d) => ({ ...d, confidence: round2(d.confidence), age_minutes: ageMinutes(nowMs, d.at) }));

  const [proverUnverifiedRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM designations WHERE proof_related = 1 AND prover_verified_by IS NULL`;
  const proverUnverifiedCount = proverUnverifiedRow?.n ?? 0;
  const awaitingProver = (yield* sql<{
    object: string;
    kind: string;
    verdict: string;
    severity: string | null;
    at: string;
  }>`SELECT object, kind, verdict, severity, at
     FROM designations
     WHERE proof_related = 1 AND prover_verified_by IS NULL
     ORDER BY at ASC, object ASC
     LIMIT 20`).map((d) => ({ ...d, age_minutes: ageMinutes(nowMs, d.at) }));

  // 4) Pending question review queue
  const [pendingQuestionsRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM question_reviews INDEXED BY question_reviews_decision WHERE decision = 'pending'`;
  const pendingQuestionsCount = pendingQuestionsRow?.n ?? 0;
  const pendingQuestionRows = yield* sql<{
    id: string;
    body: string;
    author: number;
    login: string | null;
    queued_at: string;
  }>`SELECT r.question AS id, e.body, e.author, p.login, r.queued_at
     FROM question_reviews r
     JOIN implementer_entries e ON e.id = r.question
     LEFT JOIN people p ON p.id = e.author
     WHERE r.decision = 'pending'
     ORDER BY r.queued_at ASC, r.question ASC
     LIMIT 20`;
  const pendingQuestionItems = pendingQuestionRows.map((q) => ({
    id: q.id,
    title: singleLineTitle(q.body),
    author_login: q.login ?? `u${q.author}`,
    queued_at: q.queued_at,
    age_minutes: ageMinutes(nowMs, q.queued_at),
  }));

  // 5) Unmerged / aging finding intake PRs
  const totalInIntake = intakeCounts.get("intake") ?? 0;
  const [agingIntakeRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM intake WHERE state = 'intake' AND received_at <= ${cutAgingIntake}`;
  const agingIntakeCount = agingIntakeRow?.n ?? 0;
  const intakeItems = (yield* sql<{
    id: string;
    pr: number;
    pr_url: string;
    title: string;
    claimed_severity: string;
    author_login: string;
    received_at: string;
    failing_since: string | null;
  }>`SELECT i.id, i.pr, i.pr_url, i.title, i.claimed_severity, i.author_login, i.received_at, p.failing_since
     FROM intake i
     LEFT JOIN prs p ON p.pr = i.pr
     WHERE i.state = 'intake'
     ORDER BY i.received_at ASC, i.id ASC
     LIMIT 20`).map((i) => ({
    id: i.id,
    pr: i.pr,
    pr_url: i.pr_url,
    title: singleLineTitle(i.title),
    claimed_severity: i.claimed_severity,
    author_login: i.author_login,
    received_at: i.received_at,
    age_minutes: ageMinutes(nowMs, i.received_at),
    pr_failing: i.failing_since !== null && i.failing_since !== undefined,
  }));

  // 6) Open prior-work / content-concern reports (strictly public fields: never project `note` or `reporter`)
  const [openReportsRow] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM reports WHERE state = 'open'`;
  const openReportsCount = openReportsRow?.n ?? 0;
  const openReportItems = (yield* sql<{ id: string; kind: string; object: string; at: string }>`SELECT id, kind, object, at FROM reports WHERE state = 'open' ORDER BY at ASC, id ASC LIMIT 20`)
    .map((r) => ({ ...r, age_minutes: ageMinutes(nowMs, r.at) }));

  const autoReviewAttentionTotal = failedArCount + stalledDispatchedCount + provisionalCount + proverUnverifiedCount;
  const totalAttention =
    failingPrRows.length +
    flaggedLeases.length +
    autoReviewAttentionTotal +
    pendingQuestionsCount +
    agingIntakeCount +
    openReportsCount;
  const categoriesFlagged = [
    failingPrRows.length > 0,
    flaggedLeases.length > 0,
    autoReviewAttentionTotal > 0,
    pendingQuestionsCount > 0,
    agingIntakeCount > 0,
    openReportsCount > 0,
  ].filter(Boolean).length;

  // Auto-review is degraded only on observed worker trouble: failed jobs, stalled dispatched jobs, or a queued job
  // that has waited past the stall window. Open failing PRs and aging intake are contributor/workflow queues with
  // no gate or merge-queue heartbeat in this database, so they do not imply a platform component is down.
  const autoReviewQueueStalled = oldestQueuedArAgeMinutes !== null && oldestQueuedArAgeMinutes >= STALLED_QUEUE_MS / MIN;
  const autoReviewState: LiveStatus["service"]["components"][number]["state"] = !arEnabled
    ? "paused"
    : failedArCount + stalledDispatchedCount > 0 || autoReviewQueueStalled
      ? "degraded"
      : "ok";
  const components: LiveStatus["service"]["components"] = [
    { name: "task-api", state: m === "normal" ? "ok" : m === "paused" ? "paused" : "degraded" },
    { name: "leasing", state: m === "paused" ? "paused" : m === "degraded-no-leases" ? "degraded" : "ok" },
    { name: "content-sync", state: syncFailed ? "degraded" : "ok" },
    { name: "auto-review", state: autoReviewState },
  ];

  // ---- Recent live audit feed ------------------------------------------------------------------------------
  const rawEvents = yield* sql<{ seq: number; at: string; actor: string; op: string; object: string; new_state: string | null }>`SELECT seq, at, actor, op, object, new_state FROM audit ORDER BY seq DESC LIMIT 20`;
  const personIds = [...new Set(
    rawEvents
      .map((e) => {
        const match = /^u(\d+)$/.exec(e.actor);
        if (!match) return null;
        const id = Number(match[1]);
        return Number.isSafeInteger(id) ? id : null;
      })
      .filter((n): n is number => n !== null),
  )];
  const loginById = yield* readPeopleLogins(personIds);
  const recentEvents = rawEvents.map((e) => {
    const mActor = /^u(\d+)$/.exec(e.actor);
    const resolved = mActor ? (loginById.get(Number(mActor[1])) ?? e.actor) : e.actor;
    return { seq: e.seq, at: e.at, actor: resolved, op: e.op, object: e.object, new_state: e.new_state };
  });

  const sitrep = yield* buildLiveSitrep(ctx, taskQ.open_slots, taskQ.active_leases);

  const status: LiveStatus = {
    schema: LIVE_STATUS_SCHEMA,
    generated_at: nowIso,
    service: {
      mode: m,
      components,
      pauses: pauseList,
      started_at: iso(ctx.startedAt),
      uptime_seconds: Math.max(0, Math.floor((nowMs - ctx.startedAt.getTime()) / 1_000)),
      release: releaseVersion(),
      protocol_version: proto?.version ?? ctx.config.protocolVersion,
      memory: {
        rss_mb: round1(mem.rss / (1024 * 1024)),
        heap_used_mb: round1(mem.heapUsed / (1024 * 1024)),
        heap_total_mb: round1(mem.heapTotal / (1024 * 1024)),
      },
      content_sync: {
        enabled: Boolean(ctx.contentSync),
        latest_sha: lastSync?.object && /^[0-9a-f]{40}$/.test(lastSync.object) ? lastSync.object : null,
        latest_at: lastSync?.at ?? null,
        age_seconds: ageSeconds(nowMs, lastSync?.at ?? null),
        last_outcome: lastSync?.new_state ?? null,
      },
      audit: {
        total_entries: lastAudit?.seq ?? 0,
        latest_at: lastAudit?.at ?? null,
        age_seconds: ageSeconds(nowMs, lastAudit?.at ?? null),
      },
    },
    throughput: {
      windows,
      buckets_5m: buckets,
      budgets: {
        auto_review: {
          enabled: arEnabled,
          day_usd: round2(daySpendMicros / MICRO_USD),
          day_cap_usd: arLimits.perDayUsd,
          month_usd: round2(monthSpendMicros / MICRO_USD),
          month_cap_usd: arLimits.perMonthUsd,
        },
        bug_reports_today: {
          day,
          new_issues: bugOutcomes.get("filed") ?? 0,
          new_issue_cap: BUG_LIMITS.globalPerDay,
          plus_ones: bugOutcomes.get("plus-one") ?? 0,
          manual_fallbacks: bugOutcomes.get("manual") ?? 0,
        },
      },
    },
    queues: {
      tasks: {
        open_tasks: taskQ.open_tasks,
        open_slots: taskQ.open_slots,
        active_leases: taskQ.active_leases,
        backlog_tasks: totalBacklog,
        kinds: mergedKinds,
      },
      task_window: win,
      prs: {
        open_total: openPrsCount,
        open_healthy: Math.max(0, openPrsCount - failingPrRows.length),
        open_failing: failingPrRows.length,
        open_blocking: failingBlockingCount,
      },
      intake: {
        pending: totalInIntake,
        rejected: intakeCounts.get("intake-rejected") ?? 0,
        withdrawn: intakeCounts.get("withdrawn") ?? 0,
      },
      auto_review: {
        queued: arStateCounts.get("queued") ?? 0,
        dispatched: arStateCounts.get("dispatched") ?? 0,
        done: arStateCounts.get("done") ?? 0,
        failed: failedArCount,
        backlog: arStateCounts.get("backlog") ?? 0,
        max_in_flight: ctx.autoReview?.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
        oldest_queued_age_minutes: oldestQueuedArAgeMinutes,
      },
      question_reviews: {
        pending: pendingQuestionsCount,
        max_pending: qPol.queue_max_pending,
      },
    },
    stuck: {
      summary: {
        total_attention: totalAttention,
        blocking_count: failingBlockingCount + overdueLeasesCount + pauseList.length,
        categories_flagged: categoriesFlagged,
      },
      failing_prs: {
        count: failingPrRows.length,
        blocking_count: failingBlockingCount,
        items: failingPrItems,
      },
      stale_leases: {
        count: flaggedLeases.length,
        overdue_count: overdueLeasesCount,
        items: flaggedLeases.slice(0, 25),
      },
      auto_review: {
        failed_count: failedArCount,
        stalled_dispatched_count: stalledDispatchedCount,
        provisional_unconfirmed_count: provisionalCount,
        prover_unverified_count: proverUnverifiedCount,
        failed_jobs: failedOrStalledJobs,
        awaiting_confirmation: awaitingConfirmation,
        awaiting_prover: awaitingProver,
      },
      pending_questions: {
        count: pendingQuestionsCount,
        oldest_age_minutes: pendingQuestionItems[0]?.age_minutes ?? 0,
        items: pendingQuestionItems,
      },
      aging_intake: {
        total_in_intake: totalInIntake,
        aging_count: agingIntakeCount,
        items: intakeItems,
      },
      open_reports: {
        count: openReportsCount,
        items: openReportItems,
      },
    },
    recent_events: recentEvents,
    sitrep,
  };
  return status;
});

export function liveStatusObject(ctx: Ctx): LiveStatus {
  return runSqlRead(
    ctx.db,
    readLiveStatus(ctx).pipe(
      Effect.mapError((error) => (SqlError.isSqlError(error) ? error.reason.cause : error)),
    ),
  );
}

const memoized = new WeakMap<Db, { at: number; auditSeq: number; body: Uint8Array }>();
const encoder = new TextEncoder();

/**
 * Serialized UTF-8 JSON for GET /api/v1/status/live, memoized for 2 s per database handle (and invalidated early if
 * `ctx.now()` moves backwards in tests, or after 2 s of clock advance).
 */
export function liveStatusBytes(ctx: Ctx): Uint8Array {
  const nowMs = ctx.now().getTime();
  const hit = memoized.get(ctx.db);
  if (hit && nowMs >= hit.at && nowMs - hit.at < LIVE_STATUS_TTL_MS) {
    return hit.body;
  }
  const payload = liveStatusObject(ctx);
  const body = encoder.encode(JSON.stringify(payload));
  memoized.set(ctx.db, { at: nowMs, auditSeq: payload.service.audit.total_entries, body });
  return body;
}
