// Profile, reports, ledger, admin controls, badge actions and internal (HMAC) operations.
import { applyResult } from "./autoreview.ts";
import { recordExecutionAttestation } from "./attestations.ts";
import { recordMirrorFeedback, recordMirrorPublished } from "./mirror-feedback.ts";
import { replenishPolicy } from "@shrincs/checker";
import type { HeldIdsResult, LeaseVerifyResult, QuotaResult } from "@shrincs/checker/internal-dto";
import { verifyInternal } from "@shrincs/checker/internal-hmac";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { readLedgerEntries, readLedgerWatermark } from "./ledger-reads.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { deleteControl, getControl, setControl } from "./controls.ts";
import { tx } from "./db.ts";
import { releaseOnClose } from "./internal.ts";
import { inGrace, leasePublic, leaseRow, linkSubmission, voidForeignSubmissions, type LeaseRow } from "./leases.ts";
import { standing } from "./onboarding.ts";
import { effectiveTier, isBadge, isMaintainer, limits, limitsKey, onProbation, personRow, publicImplementer, refreshTier, requirePerson, syncException, throughput, tierException } from "./people.ts";
import { closedAsDecided, importRepo, recordReviewHistory, retiredAsAnswered, settleAnswered } from "./tasks.ts";
import { reviewQuestions } from "./questions.ts";
import { offerFor, operatorAudit, operatorAuditEntries, pendingRoster, reservations, reserve, verifyFixed } from "./implementers.ts";
import { EMERGENCY_MAX_DAYS } from "./throughput.ts";
import { ApiError, DAY, HOUR, TIER_RANK, aliased, canonical, hmacHex, iso, isStringArray, parseJson, randomToken, sha256, utcDay } from "./util.ts";

interface SqliteRunResult {
  readonly changes: number | bigint;
}

/** Fields the capability profile no longer accepts (ADR 0019: no employer, funder or author-tie self-declarations). */
const DROPPED_PROFILE_FIELDS = ["employers", "funders", "shrincs_author_ties"];

/** The capability fields, each with the names it is accepted under (the first is the stored name). */
const PROFILE_FIELDS = {
  tracks: ["tracks", "skill_tracks"],
  tools: ["tools"],
  time_budget_minutes: ["time_budget_minutes"],
  languages: ["languages"],
} as const;
const PROFILE_NAMES: readonly string[] = Object.values(PROFILE_FIELDS).flat();
const PROFILE_HELP = `send ${PROFILE_NAMES.join(", ")} (top level or inside capability)`;

/**
 * PUT /me/profile: the capability profile only (tracks, tools, time budget, languages). The fields are accepted
 * inside `capability` (the original shape) or at the top level, and `skill_tracks` (protocol.txt 3.6) is another
 * name for `tracks`. A body with no recognised field, an unknown top-level key or a wrongly typed field is refused.
 */
export function updateProfile(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const dropped = DROPPED_PROFILE_FIELDS.filter((f) => f in body);
  if (dropped.length) throw new ApiError("invalid-input", `${dropped.join(", ")}: no longer collected (ADR 0019); send capability only`);
  const unknown = Object.keys(body).filter((k) => k !== "capability" && !PROFILE_NAMES.includes(k));
  if (unknown.length) throw new ApiError("invalid-input", `unknown profile field: ${unknown.slice(0, 5).map((k) => k.slice(0, 40)).join(", ")}; ${PROFILE_HELP}`);
  const nested = body.capability ?? {};
  if (typeof nested !== "object" || Array.isArray(nested)) throw new ApiError("invalid-input", `capability must be an object; ${PROFILE_HELP}`);
  const cap = nested as Record<string, unknown>;
  // One flat view: "capability.<name>" for the nested fields, "<name>" for the top-level ones.
  const sent: Record<string, unknown> = { ...Object.fromEntries(PROFILE_NAMES.map((n) => [`capability.${n}`, cap[n]])), ...body, capability: undefined };
  const field = (names: readonly string[]): unknown => aliased(sent, [...names.map((n) => `capability.${n}`), ...names]);
  const list = (names: readonly string[]): string[] | undefined => {
    const v = field(names);
    if (v === undefined) return undefined;
    if (!isStringArray(v) || v.length > 32 || v.some((s) => s.length > 64)) {
      throw new ApiError("invalid-input", `${names[0]} must be a list of strings (at most 32 items, <= 64 chars each)`);
    }
    return v;
  };
  const tracks = list(PROFILE_FIELDS.tracks);
  const tools = list(PROFILE_FIELDS.tools);
  const languages = list(PROFILE_FIELDS.languages);
  const budget = field(PROFILE_FIELDS.time_budget_minutes);
  if (budget !== undefined && (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0 || budget > 100_800)) {
    throw new ApiError("invalid-input", "time_budget_minutes must be a number (finite, in 0..100800)");
  }
  if (tracks === undefined && tools === undefined && languages === undefined && budget === undefined) throw new ApiError("invalid-input", `no profile field; ${PROFILE_HELP}`);
  const capability = { tracks: tracks ?? [], tools: tools ?? [], time_budget_minutes: budget ?? null, languages: languages ?? [] };
  return tx(ctx.db, () => {
    const p = requirePerson(ctx, person);
    const updatedAt = iso(ctx.now());
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE people SET capability = ${JSON.stringify(capability)}, updated_at = ${updatedAt} WHERE id = ${person}`;
      }),
    );
    appendAudit(ctx.db, {
      at: iso(ctx.now()), actor: `u${person}`, op: "person.profile", object: `u${person}`,
      prior_state: canonical(parseJson(p.capability, {})), new_state: canonical(capability),
      request_id: requestId, data: { capability },
    });
    return { capability };
  });
}

export function me(ctx: Ctx, person: number, requestId = "system"): Record<string, unknown> {
  const p = syncException(ctx, requirePerson(ctx, person), requestId);
  const now = ctx.now();
  const nowIso = iso(now);
  const day = utcDay(now);
  const resetsAt = iso(new Date(new Date(`${day}T00:00:00.000Z`).getTime() + DAY));
  const since = iso(new Date(now.getTime() - 24 * HOUR));
  const prob = onProbation(ctx, p);
  const lim = limits(ctx, p, { onProbation: prob });
  const sourcingPolicy = replenishPolicy(ctx.policy);
  // Report only headroom whose rules are enforced from these tables today. Point caps settle by acceptance day, not
  // by the ledger's posting timestamp, so deriving them from today's ledger rows would misreport posting time.
  const { counters, quotaState } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const active = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'active'`;
      const nonSubmitted24h = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'released' AND release_reason != 'submitted' AND ended_at >= ${since}`;
      const fulfilled = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'fulfilled'`;
      const sourcingRows = yield* sql<{ used: number; concurrent_active: number }>`
        SELECT
          (SELECT COUNT(*) FROM leases l JOIN tasks t ON t.id = l.task
            WHERE l.holder = ${p.id} AND t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE '%#sourcing'
              AND substr(l.issued_at, 1, 10) = ${day}) AS used,
          (SELECT COUNT(*) FROM leases l JOIN tasks t ON t.id = l.task
            WHERE l.holder = ${p.id} AND t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE '%#sourcing'
              AND l.state = 'active') AS concurrent_active`;
      const pickedRows = yield* sql<{ active: number; pending: number }>`
        SELECT
          (SELECT COUNT(*) FROM leases WHERE holder = ${p.id} AND state = 'active' AND picked = 1) AS active,
          (SELECT COUNT(*) FROM lease_reservations WHERE holder = ${p.id} AND state = 'pending' AND expires_at > ${nowIso}) AS pending`;
      const sourcing = sourcingRows[0] ?? { used: 0, concurrent_active: 0 };
      const picked = pickedRows[0] ?? { active: 0, pending: 0 };
      const pickedActive = picked.active ?? 0;
      const pickedPending = picked.pending ?? 0;
      return {
        counters: {
          active_leases: active[0]?.n ?? 0,
          non_submitted_releases_24h: nonSubmitted24h[0]?.n ?? 0,
          fulfilled_leases: fulfilled[0]?.n ?? 0,
        },
        quotaState: {
          sourcing_tasks: {
            used: sourcing.used ?? 0,
            cap: sourcingPolicy.per_person_tasks_per_day,
            concurrent_active: sourcing.concurrent_active ?? 0,
            concurrent_cap: sourcingPolicy.per_person_concurrent,
            resets_at: resetsAt,
          },
          picked_leases: {
            active: pickedActive,
            pending: pickedPending,
            max: lim.max_picked_leases,
            remaining: Math.max(0, lim.max_picked_leases - pickedActive - pickedPending),
          },
        },
      };
    }),
  );
  return {
    id: p.id,
    login: p.login,
    ...standing(ctx, p),
    effective_tier: effectiveTier(ctx, p),
    tier_inputs: parseJson(p.tier_inputs, {}),
    probation: prob,
    limits: lim,
    counters,
    quota_state: quotaState,
    cooldown_until: p.cooldown_until,
    badge: isBadge(ctx, p.id),
    maintainer: isMaintainer(ctx, p.id),
    exception: ((ex) => (ex ? { tier: ex.tier, issue: ex.issue, expires: ex.expires } : null))(tierException(ctx, p.id)),
    capability: parseJson(p.capability, {}),
    eligible_tracks: (() => {
      const cap = parseJson<{ tracks?: unknown }>(p.capability, {});
      const extra = Array.isArray(cap.tracks) ? cap.tracks.filter((x): x is string => typeof x === "string" && x !== "general") : [];
      return ["general", ...extra];
    })(),
    implementer: publicImplementer(ctx, p.id),
    // A quiet, optional offer when a maintainer reserved the role for this person (ADR 0025). Ignoring it does nothing.
    implementer_offer: offerFor(ctx, p.id),
  };
}

// ---- ledger (REQ-901–903) ---------------------------------------------------------------------------

export interface LedgerInput {
  person: number;
  centipoints: number;
  event: string;
  subject: string;
  agent?: unknown;
}

/** Post one ledger entry. SEAM: amounts come from the outcome engine (checker points rules) via /internal/events. */
export function postLedger(ctx: Ctx, e: LedgerInput, actor: string, requestId: string, reverses: number | null = null): number {
  return tx(ctx.db, () => {
    if (!Number.isInteger(e.centipoints)) throw new ApiError("invalid-input", "centipoints must be an integer");
    const seq = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ m: number | null }>`SELECT MAX(seq) AS m FROM ledger`;
        return (rows[0]?.m ?? 0) + 1;
      }),
    );
    const at = iso(ctx.now());
    const pv = ctx.policy.points.version;
    const agentJson = e.agent ? JSON.stringify(e.agent) : null;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses) VALUES (${seq}, ${e.person}, ${e.centipoints}, ${e.event}, ${e.subject}, ${pv}, ${at}, ${agentJson}, ${reverses})`;
      }),
    );
    appendAudit(ctx.db, { at, actor, op: "ledger.post", object: e.subject, new_state: String(e.centipoints), reason: e.event, request_id: requestId, data: { seq, person: e.person, centipoints: e.centipoints, event: e.event, subject: e.subject, policy_version: pv, at, agent: e.agent ?? null, reverses } });
    const personExists = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM people WHERE id = ${e.person}`;
        return rows.length > 0;
      }),
    );
    if (personExists) {
      const t = refreshTier(ctx, e.person);
      if (t.prior !== t.tier) appendAudit(ctx.db, { at, actor: "system:tier", op: "person.tier", object: `u${e.person}`, prior_state: t.prior, new_state: t.tier, reason: "outcome", request_id: requestId, data: { inputs: t.inputs } });
    }
    return seq;
  });
}

export function reverseLedger(ctx: Ctx, seq: number, actor: string, requestId: string): number {
  const { entry: e, alreadyReversed } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const entries = yield* sql<{ person: number; centipoints: number; subject: string; reverses: number | null }>`SELECT * FROM ledger WHERE seq = ${seq}`;
      const entry = entries[0];
      if (!entry) return { entry: undefined, alreadyReversed: false };
      const rev = yield* sql<{ x: number }>`SELECT 1 AS x FROM ledger WHERE reverses = ${seq}`;
      return { entry, alreadyReversed: rev.length > 0 };
    }),
  );
  if (!e) throw new ApiError("invalid-input", "not-found: ledger entry", undefined, 404);
  if (alreadyReversed) throw new ApiError("invalid-input", "already-reversed");
  return postLedger(ctx, { person: e.person, centipoints: -e.centipoints, event: "reversal", subject: e.subject }, actor, requestId, seq);
}

/** Reversals are signed entries and contribute to the same balance. */
export const readMyLedger = Effect.fn("Ledger.mine")(function* (ctx: Ctx, person: number) {
  const entries = yield* readLedgerEntries({ person });
  const watermark = yield* readLedgerWatermark();
  return {
    generated_at: iso(ctx.now()),
    ledger_entry_count: watermark.ledger_entry_count,
    ledger_max_seq: watermark.ledger_max_seq,
    entries,
    total_centipoints: entries.reduce((s, e) => s + e.centipoints, 0),
    holds: [],
    policy_version: ctx.policy.points.version,
  };
});

export function myLedger(ctx: Ctx, person: number): Record<string, unknown> {
  return runSqlRead(ctx.db, readMyLedger(ctx, person));
}

// ---- reports (REQ-556, REQ-573) -------------------------------------------------------------------------

/** Reports a day (UTC), as for bug reports: every report stays in the database, the audit log and its exports. */
export const REPORT_LIMITS = { perPersonPerDay: 25, globalPerDay: 500 };

export function report(ctx: Ctx, person: number, kind: "prior-work" | "content-concern", body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  // protocol.txt 5.7 sends "lease_id" and 9.3 sends "object_id"; "object" is the original name. All are accepted.
  const object = aliased(body, ["object", "object_id", "lease_id"]);
  if (typeof object !== "string" || object.length > 120 || !/^[A-Za-z]+-[A-Za-z0-9-#]+$/.test(object)) throw new ApiError("invalid-input", "object id (object, object_id or lease_id)");
  const url = typeof body.url === "string" ? body.url.trim() : null;
  if (url !== null && (url.length > 500 || !/^https?:\/\/[^\s<>"]+$/i.test(url))) throw new ApiError("invalid-input", "url must be a valid http(s) URL (<= 500 chars)");
  if (kind === "prior-work" && !url) throw new ApiError("invalid-input", "url required");
  // protocol.txt 9.3 names the free text "reason"; "note" is the original name. Both are accepted.
  const text = aliased(body, ["note", "reason"]);
  const note = typeof text === "string" ? text.slice(0, 3000) : null;
  return tx(ctx.db, () => {
    requirePerson(ctx, person);
    const now = iso(ctx.now());
    const day = utcDay(now);
    const today = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ mine: number | null; n: number }>`SELECT SUM(reporter = ${person}) AS mine, COUNT(*) AS n FROM reports WHERE at >= ${day}`;
        return { mine: Number(rows[0]?.mine ?? 0), all: Number(rows[0]?.n ?? 0) };
      }),
    );
    if (today.mine >= REPORT_LIMITS.perPersonPerDay) throw new ApiError("limit-reached", "reports-per-person-per-day");
    if (today.all >= REPORT_LIMITS.globalPerDay) throw new ApiError("limit-reached", "reports-per-day");
    const id = `RPT-${randomToken(8)}`;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO reports (id, kind, reporter, object, url, note, at, state) VALUES (${id}, ${kind}, ${person}, ${object}, ${url}, ${note}, ${now}, 'open')`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor: `u${person}`, op: `report.${kind}`, object, new_state: "open", request_id: requestId, data: { report: id, url } });
    const triage = `TRI-${randomToken(8)}`;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO triage_proposals (id, source_report, object, at, state) VALUES (${triage}, ${id}, ${object}, ${now}, 'proposed')`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor: "system:dispatcher", op: "triage.propose", object: triage, new_state: "proposed", reason: `${kind} report ${id}`, request_id: requestId });
    return { report: id, triage_proposal: triage, state: "open" };
  });
}

// ---- badge actions (REQ-512, REQ-1005) ----------------------------------------------------------------

export function confirmHuman(ctx: Ctx, person: number, review: string, requestId: string): Record<string, unknown> {
  if (!/^REV-\d{6,}$/.test(review)) throw new ApiError("invalid-input", "review id");
  if (!isBadge(ctx, person)) throw new ApiError("not-eligible", "badge-required");
  return tx(ctx.db, () => {
    const { prev, owned } = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const existing = yield* sql<{ person: number; at: string }>`SELECT * FROM human_confirmations WHERE review = ${review}`;
        if (existing[0]) return { prev: existing[0], owned: false };
        const assigned = yield* sql<{ x: number }>`SELECT 1 AS x FROM lease_ids WHERE id = ${review} AND person = ${person}`;
        return { prev: undefined, owned: assigned.length > 0 };
      }),
    );
    if (prev) {
      if (prev.person !== person) throw new ApiError("not-eligible", "confirmed-by-another-person");
      return { review, confirmed_at: prev.at };
    }
    if (!owned) throw new ApiError("not-eligible", "review-not-assigned-to-caller");
    const now = iso(ctx.now());
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO human_confirmations (review, person, at) VALUES (${review}, ${person}, ${now})`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor: `u${person}`, op: "review.confirm-human", object: review, new_state: "confirmed", request_id: requestId });
    return { review, confirmed_at: now };
  });
}

export function acceptAnswer(ctx: Ctx, person: number, discussion: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  if (!isBadge(ctx, person)) throw new ApiError("not-eligible", "badge-required");
  if (!Number.isSafeInteger(discussion) || discussion < 1) throw new ApiError("invalid-input", "discussion");
  const comment = body.comment_id;
  if (typeof comment !== "string" || !comment) throw new ApiError("invalid-input", "comment_id");
  const id = `BOT-${sha256(`${discussion}:${comment}`).slice(0, 16)}`;
  return tx(ctx.db, () => {
    const prev = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ id: string; at: string }>`SELECT id, at FROM bot_requests WHERE id = ${id}`;
        return rows[0];
      }),
    );
    if (prev) return { request: prev.id, state: "queued", at: prev.at };
    const now = iso(ctx.now());
    const payload = canonical({ op: "markDiscussionCommentAsAnswer", discussion, comment_id: comment, on_behalf_of: person, at: now });
    const signature = `sha256=${hmacHex(ctx.secrets.botRequestKey, payload)}`;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO bot_requests (id, kind, payload, signature, at, state) VALUES (${id}, 'accept-answer', ${payload}, ${signature}, ${now}, 'queued')`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor: `u${person}`, op: "question.accept-answer", object: `discussion:${discussion}`, new_state: "queued", request_id: requestId, data: { request: id, comment_id: comment } });
    return { request: id, state: "queued", at: now };
  });
}

// ---- admin (maintainer / orchestrator) ------------------------------------------------------------------

function reasonOf(body: Record<string, unknown>): string {
  const r = body.reason;
  if (typeof r !== "string" || r.trim().length < 3) throw new ApiError("invalid-input", "reason string required");
  return r.trim().slice(0, 1000);
}

export function reassign(ctx: Ctx, actor: string, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const reason = reasonOf(body);
  return tx(ctx.db, () => {
    const l = leaseRow(ctx, id);
    if (!l) throw new ApiError("invalid-input", `not-found: ${id}`, undefined, 404);
    if (l.reassigned_at) return { lease: id, task: l.task, slot: l.slot, state: "requeued", replayed: true };
    if (l.state !== "expired" && l.state !== "released") throw new ApiError("invalid-input", `lease-${l.state}: only expired or released slots can be reassigned`);
    const now = iso(ctx.now());
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET reassigned_at = ${now} WHERE id = ${id}`;
      }),
    );
    // A review task the import closed because its subject is decided stays closed: the freed slot is not offered again.
    // So does a question retired as answered (ADR 0037 amendment, dispatch-3).
    if (!closedAsDecided(ctx, l.task) && !retiredAsAnswered(ctx, l.task)) {
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE tasks SET base_state = 'open' WHERE id = ${l.task} AND base_state = 'done'`;
        }),
      );
    }
    appendAudit(ctx.db, { at: now, actor, op: "lease.reassign", object: id, prior_state: l.state, new_state: l.state, reason, request_id: requestId, data: { task: l.task, slot: l.slot } });
    return { lease: id, task: l.task, slot: l.slot, state: "requeued" };
  });
}

export function revoke(ctx: Ctx, actor: string, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const reason = reasonOf(body);
  return tx(ctx.db, () => {
    const l = leaseRow(ctx, id);
    if (!l) throw new ApiError("invalid-input", `not-found: ${id}`, undefined, 404);
    if (l.state === "revoked") return { lease: leasePublic(ctx, l), replayed: true };
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}: only active leases can be revoked`);
    const now = iso(ctx.now());
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET state = 'revoked', ended_at = ${now}, public_reason = ${reason} WHERE id = ${id}`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor, op: "lease.revoke", object: id, prior_state: "active", new_state: "revoked", reason, request_id: requestId, data: { ended_at: now } });
    return { lease: leasePublic(ctx, leaseRow(ctx, id) as LeaseRow) };
  });
}

export function approveRunner(ctx: Ctx, person: number, pr: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const reason = reasonOf(body);
  const sha = body.head_sha;
  if (typeof sha !== "string" || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new ApiError("invalid-input", "head_sha (40 or 64 hex)");
  if (!Number.isInteger(pr) || pr < 1) throw new ApiError("invalid-input", "pr");
  return tx(ctx.db, () => {
    const now = iso(ctx.now());
    const r = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql`INSERT OR IGNORE INTO runner_approvals (pr, head_sha, by, reason, at) VALUES (${pr}, ${sha}, ${person}, ${reason}, ${now})`.raw) as SqliteRunResult;
      }),
    );
    if (Number(r.changes) > 0) appendAudit(ctx.db, { at: now, actor: `u${person}`, op: "runner.approve", object: `PR#${pr}`, new_state: sha, reason, request_id: requestId });
    return { pr, head_sha: sha, approved: true };
  });
}

const CONTROL_ACTIONS = ["pause", "resume", "mode", "cap", "uncap", "redact", "flag-cluster", "unflag-cluster", "suspend", "unsuspend", "reimport", "throughput", "clear-lease-penalty", "implementer-reserve", "verify-fixed", "question-review"] as const;

/** Operator actor names for the host CLI path (ADR 0030), e.g. `operator:ssm`. */
export const OPERATOR_ACTOR_RE = /^operator:[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * The control actions behind POST /api/v1/admin/control. `actor` is the signed-in maintainer's person id (HTTP path)
 * or an operator actor name such as `operator:ssm` (host CLI path, `hostctl control`; ADR 0030). Same validation on
 * both paths. `verify-fixed` writes an implementer entry authored by a maintainer and `question-review` (ADR 0041)
 * decides queued questions in a maintainer's name: on the operator path the body names that maintainer in
 * `maintainer` (a person id on the maintainer roster).
 */
export function control(ctx: Ctx, actor: number | string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  if (typeof actor === "string" && !OPERATOR_ACTOR_RE.test(actor)) throw new ApiError("invalid-input", "actor: operator:<name>");
  const reason = reasonOf(body);
  const action = body.action as (typeof CONTROL_ACTIONS)[number];
  if (!CONTROL_ACTIONS.includes(action)) throw new ApiError("invalid-input", `action must be one of ${CONTROL_ACTIONS.join(",")}`);
  const by = typeof actor === "number" ? `u${actor}` : actor;
  const now = iso(ctx.now());
  if (action === "reimport") return { action, ...importRepo(ctx, requestId, by) };
  // Private: stored in the API database and the operator audit only; never in the public log (ADR 0025).
  if (action === "implementer-reserve") return reserve(ctx, by, body, reason, requestId);
  if (action === "verify-fixed") {
    const author = typeof actor === "number" ? actor : body.maintainer;
    if (typeof author !== "number" || !Number.isInteger(author) || !isMaintainer(ctx, author)) throw new ApiError("invalid-input", "maintainer: person id of a maintainer (operator path)");
    return verifyFixed(ctx, author, body, reason, requestId);
  }
  // ADR 0041: approve or reject questions waiting in the review queue. Same rule for the acting maintainer.
  if (action === "question-review") {
    const author = typeof actor === "number" ? actor : body.maintainer;
    if (typeof author !== "number" || !Number.isInteger(author) || !isMaintainer(ctx, author)) throw new ApiError("invalid-input", "maintainer: person id of a maintainer (operator path)");
    return { action, ...reviewQuestions(ctx, author, body, requestId) };
  }
  return tx(ctx.db, () => {
    const audit = (object: string, prior: string | null, next: string | null, data?: Record<string, unknown>) =>
      appendAudit(ctx.db, { at: now, actor: by, op: `control.${action}`, object, prior_state: prior, new_state: next, reason, request_id: requestId, data: data ?? null });
    switch (action) {
      case "pause":
      case "resume": {
        const scope = typeof body.scope === "string" ? body.scope : "global";
        if (!/^(global|kind:[a-z-]+|task:[A-Za-z0-9-]+)$/.test(scope)) throw new ApiError("invalid-input", "scope: global | kind:<kind> | task:<id>");
        if (action === "pause") setControl(ctx, `pause:${scope}`, { paused: true }, reason, by);
        else deleteControl(ctx, `pause:${scope}`);
        if (scope.startsWith("task:")) {
          const nextState = action === "pause" ? "paused" : "open";
          const taskId = scope.slice(5);
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`UPDATE tasks SET base_state = ${nextState} WHERE id = ${taskId} AND base_state IN ('open','paused')`;
            }),
          );
        }
        audit(scope, action === "pause" ? "running" : "paused", action === "pause" ? "paused" : "running");
        return { action, scope };
      }
      case "mode": {
        const m = body.mode;
        if (m !== "normal" && m !== "degraded-no-leases") throw new ApiError("invalid-input", "mode: normal | degraded-no-leases");
        setControl(ctx, "mode", { mode: m }, reason, by);
        audit("mode", null, m);
        return { action, mode: m };
      }
      case "cap": {
        const scope = body.scope;
        const leases = body.leases;
        if (typeof scope !== "string" || !/^(tier:(T[0-5]|E|M)|person:\d+)$/.test(scope)) throw new ApiError("invalid-input", "scope: tier:<T> | person:<id>");
        if (typeof leases !== "number" || !Number.isInteger(leases) || leases < 0) throw new ApiError("invalid-input", "leases");
        setControl(ctx, `cap:${scope}`, { leases }, reason, by);
        audit(scope, null, String(leases), { leases });
        return { action, scope, leases };
      }
      case "uncap": {
        const scope = body.scope;
        if (typeof scope !== "string" || !/^(tier:(T[0-5]|E|M)|person:\d+)$/.test(scope)) throw new ApiError("invalid-input", "scope: tier:<T> | person:<id>");
        deleteControl(ctx, `cap:${scope}`);
        audit(scope, "capped", "default");
        return { action, scope };
      }
      case "throughput": {
        // Temporary emergency grant (ADR 0020); governance/throughput.yaml is the primary path. `days: 0` clears it.
        const target = body.person;
        const days = body.days;
        if (typeof target !== "number" || typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > EMERGENCY_MAX_DAYS) {
          throw new ApiError("invalid-input", `person, days (0-${EMERGENCY_MAX_DAYS}; 0 clears), profile`);
        }
        const prior = getControl<{ profile: string; expires: string }>(ctx, `throughput:${target}`)?.value;
        const priorLabel = prior ? `${prior.profile} until ${prior.expires}` : "default";
        if (days === 0) {
          deleteControl(ctx, `throughput:${target}`);
          audit(`u${target}`, priorLabel, "default");
          return { action, person: target, profile: null };
        }
        const profile = body.profile;
        if (typeof profile !== "string" || !Object.hasOwn(ctx.policy.throughput?.profiles ?? {}, profile)) throw new ApiError("invalid-input", "profile: a name in policy/throughput.yaml");
        const expires = iso(new Date(ctx.now().getTime() + days * DAY));
        setControl(ctx, `throughput:${target}`, { profile, expires, reason, by }, reason, by);
        audit(`u${target}`, priorLabel, `${profile} until ${expires}`, { profile, expires, days });
        return { action, person: target, profile, expires };
      }
      case "clear-lease-penalty": {
        // Early lift of hoarding `lease_penalty` (and any active review cooldown) without altering historical leases.
        const target = body.person;
        if (typeof target !== "number" || !Number.isInteger(target) || target <= 0) throw new ApiError("invalid-input", "person");
        const prior = getControl<{ since?: string }>(ctx, `penalty-reset:${target}`)?.value;
        const priorLabel = prior?.since ? `reset:${prior.since}` : "none";
        const cooldownRow = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ cooldown_until: string | null }>`SELECT cooldown_until FROM people WHERE id = ${target}`;
            return rows[0];
          }),
        );
        const clearedCooldown = Boolean(cooldownRow?.cooldown_until);
        setControl(ctx, `penalty-reset:${target}`, { since: now }, reason, by);
        if (clearedCooldown) {
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`UPDATE people SET cooldown_until = NULL WHERE id = ${target}`;
            }),
          );
        }
        audit(`u${target}`, priorLabel, `reset:${now}`, { person: target, since: now, cleared_cooldown: clearedCooldown });
        return { action, person: target, since: now, cleared_cooldown: clearedCooldown };
      }
      case "suspend": {
        const target = body.person;
        if (typeof target !== "number") throw new ApiError("invalid-input", "person");
        const activeLeases = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ id: string }>`SELECT id FROM leases WHERE holder = ${target} AND state = 'active' ORDER BY id`;
          }),
        );
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE people SET suspended_reason = ${reason} WHERE id = ${target}`;
            yield* sql`UPDATE sessions SET revoked_at = ${now} WHERE person = ${target} AND revoked_at IS NULL`;
            yield* sql`UPDATE leases SET state = 'revoked', ended_at = ${now}, public_reason = 'account-suspended' WHERE holder = ${target} AND state = 'active'`;
          }),
        );
        for (const l of activeLeases) {
          appendAudit(ctx.db, { at: now, actor: by, op: "lease.revoke", object: l.id, prior_state: "active", new_state: "revoked", reason: "account-suspended", request_id: requestId, data: { ended_at: now } });
        }
        audit(`u${target}`, "active", "suspended", { revoked_leases: activeLeases.map((l) => l.id) });
        return { action, person: target, revoked_leases: activeLeases.map((l) => l.id) };
      }
      case "unsuspend": {
        const target = body.person;
        if (typeof target !== "number") throw new ApiError("invalid-input", "person");
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE people SET suspended_reason = NULL WHERE id = ${target}`;
          }),
        );
        audit(`u${target}`, "suspended", "active");
        return { action, person: target };
      }
      case "flag-cluster": {
        const members = body.members;
        if (!Array.isArray(members) || members.length < 2 || !members.every((m) => Number.isInteger(m))) throw new ApiError("invalid-input", "members");
        const id = sha256(canonical([...members].sort())).slice(0, 12);
        setControl(ctx, `cluster:${id}`, { members }, reason, by);
        audit(`cluster:${id}`, null, "flagged", { members });
        return { action, cluster: id, members };
      }
      case "unflag-cluster": {
        const id = body.cluster;
        if (typeof id !== "string" || !/^[a-f0-9]{12}$/.test(id)) throw new ApiError("invalid-input", "cluster");
        deleteControl(ctx, `cluster:${id}`);
        audit(`cluster:${id}`, "flagged", "cleared");
        return { action, cluster: id };
      }
      case "redact": {
        const object = body.object;
        const category = body.category;
        if (typeof object !== "string" || !["illegal-content", "pii", "license-violation"].includes(category as string)) throw new ApiError("invalid-input", "object, category: illegal-content | pii | license-violation");
        const row = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ title: string; claim: string; body: string; state: string }>`SELECT * FROM intake WHERE id = ${object}`;
            return rows[0];
          }),
        );
        if (!row) throw new ApiError("invalid-input", `not-found: ${object}`, undefined, 404);
        const hash = sha256(canonical({ title: row.title, claim: row.claim, body: row.body }));
        const redactionJson = JSON.stringify({ category, content_sha256: hash, reason, at: now });
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE intake SET state = 'redacted', title = '[redacted]', claim = '', body = '', redaction = ${redactionJson} WHERE id = ${object}`;
          }),
        );
        audit(object, row.state, "redacted", { category, content_sha256: hash });
        return { action, object, category, content_sha256: hash };
      }
    }
    throw new ApiError("invalid-input", "action");
  });
}

/**
 * Operator path (ADR 0030): the same control functions as POST /api/v1/admin/control, run on the API host by
 * `hostctl control` over AWS SSM. Every call, accepted or refused by validation, leaves an operator_audit row whose
 * actor is the operator path (e.g. `operator:ssm`) with the reason; accepted actions also write their usual audit.
 */
export function operatorControl(ctx: Ctx, actor: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  if (!OPERATOR_ACTOR_RE.test(actor)) throw new ApiError("invalid-input", "actor: operator:<name>");
  const op = `operator.control.${typeof body.action === "string" && /^[a-z-]{1,32}$/.test(body.action) ? body.action : "invalid"}`;
  const reason = typeof body.reason === "string" ? body.reason.slice(0, 2000) : null;
  const params = Object.fromEntries(Object.entries(body).filter(([k]) => k !== "reason" && k !== "action"));
  try {
    const result = control(ctx, actor, body, requestId);
    operatorAudit(ctx, actor, op, typeof body.scope === "string" ? body.scope : typeof body.person === "number" ? `u${body.person}` : String(body.object ?? body.finding ?? body.action), reason, { params, outcome: "ok" }, requestId);
    return result;
  } catch (e) {
    const code = e instanceof ApiError ? e.category : "error";
    operatorAudit(ctx, actor, op, String(body.action ?? "-"), reason, { params, outcome: "refused", error: code, detail: (e as Error).message.slice(0, 200) }, requestId);
    throw e;
  }
}

/** The controls listing behind GET /api/v1/admin/controls (and `hostctl controls`). Private data: never public. */
export function listControls(ctx: Ctx): Record<string, unknown> {
  const controls = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ scope: string; value: string; reason: string; by: string; at: string }>`SELECT * FROM controls ORDER BY scope`;
    }),
  );
  return {
    controls,
    implementer_reservations: reservations(ctx),
    implementer_roster_pending: pendingRoster(ctx),
    operator_audit: operatorAuditEntries(ctx),
  };
}

// ---- internal (HMAC) ---------------------------------------------------------------------------------

export interface HmacHeaders {
  timestamp: string | undefined;
  delivery: string | undefined;
  signature: string | undefined;
  signatureV2?: string | undefined;
}

export function recordDelivery(ctx: Ctx, delivery: string): void {
  const at = iso(ctx.now());
  const ins = runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql`INSERT OR IGNORE INTO deliveries (id, at) VALUES (${delivery}, ${at})`.raw) as SqliteRunResult;
    }),
  );
  if (Number(ins.changes) === 0) throw new ApiError("idempotency-conflict", "duplicate-delivery", undefined, 409);
}

/** Verify the internal HMAC headers with the shared implementation (`@shrincs/checker/internal-hmac`, ADR 0007/4002). */
export function verifyHmac(
  ctx: Ctx,
  h: HmacHeaders,
  body: string,
  opts: { dedupe: boolean; req?: { method: string; pathWithQuery: string } },
): string {
  const r = verifyInternal(ctx.secrets.internalHmacKey, h, body, ctx.now(), opts.req);
  if (!r.ok) throw new ApiError("unauthenticated", r.reason);
  if (opts.dedupe) recordDelivery(ctx, r.delivery);
  return r.delivery;
}

interface FindingPayload { id: string; title: string; claim: string; body?: string; finding_type: string; claimed_severity: string; evidence?: string; targets?: string[] }

export function handleEvent(ctx: Ctx, ev: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const type = ev.type;
  const actor = "internal:webhook";
  const now = iso(ctx.now());
  const num = (v: unknown, f: string): number => {
    if (typeof v !== "number" || !Number.isInteger(v)) throw new ApiError("invalid-input", f);
    return v;
  };
  switch (type) {
    case "pr.opened":
    case "pr.synchronized": {
      const pr = num(ev.pr, "pr");
      const author = num(ev.author, "author");
      const named = typeof ev.lease === "string" ? ev.lease : null;
      const failing = ev.checks === "failing";
      return tx(ctx.db, () => {
        // The lease comes from the head branch name, which anyone can choose. Record it only when the PR author
        // holds it: otherwise a fork PR on `t/<task>/<someone else's lease>` would withhold that task and later let
        // the sweeper's stale close release the victim's lease.
        const lease = named && leaseRow(ctx, named)?.holder === author ? named : null;
        // A merged pull request stays merged: a gate run that started before the merge can post its event after
        // `pr.merged`, and that late event must not put the pull request back on the author's attention list, take
        // the task back to awaiting-outcome or reset its intake page (issues 16785, 17658, 20850). GitHub cannot
        // reopen a merged pull request, so nothing is lost by ignoring the event.
        const existingState = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ state: string }>`SELECT state FROM prs WHERE pr = ${pr}`;
            return rows[0]?.state;
          }),
        );
        if (existingState === "merged") return { pr, recorded: false, state: "merged" };
        const failingSince = failing ? now : null;
        const failingFlag = failing ? 1 : 0;
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO prs (pr, author, state, failing_since, lease, updated_at) VALUES (${pr}, ${author}, 'open', ${failingSince}, ${lease}, ${now})
              ON CONFLICT(pr) DO UPDATE SET state = 'open', lease = excluded.lease, updated_at = excluded.updated_at,
              failing_since = CASE WHEN ${failingFlag} = 1 THEN COALESCE(prs.failing_since, excluded.updated_at) ELSE NULL END`;
          }),
        );
        // Links to this PR from anyone but its author are void, and so is a fulfilment such a link caused.
        voidForeignSubmissions(ctx, pr, author, requestId, actor);
        const out: Record<string, unknown> = { pr, recorded: true };
        const f = ev.finding as FindingPayload | undefined;
        if (f && ev.submission_gate === "passed") {
          // REQ-1211 intake page only once submission-gate has passed.
          const prUrl = typeof ev.pr_url === "string" ? ev.pr_url : `https://github.com/${ctx.config.contentRepo}/pull/${pr}`;
          const prev = runSqlRead(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql<{ state: string }>`SELECT state FROM intake WHERE id = ${f.id}`;
              return rows[0];
            }),
          );
          if (prev?.state !== "redacted") {
            const title = String(f.title).slice(0, 300);
            const claim = String(f.claim).slice(0, 5000);
            const bodyText = String(f.body ?? "").slice(0, 256 * 1024);
            const authorLogin = String(ev.author_login ?? "");
            runSqlSync(
              ctx.db,
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`INSERT INTO intake (id, pr, pr_url, title, claim, body, finding_type, claimed_severity, author, author_login, received_at, state)
                  VALUES (${f.id}, ${pr}, ${prUrl}, ${title}, ${claim}, ${bodyText}, ${f.finding_type}, ${f.claimed_severity}, ${author}, ${authorLogin}, ${now}, 'intake')
                  ON CONFLICT(id) DO UPDATE SET title = excluded.title, claim = excluded.claim, body = excluded.body, finding_type = excluded.finding_type, claimed_severity = excluded.claimed_severity, state = 'intake'`;
              }),
            );
            appendAudit(ctx.db, { at: now, actor, op: "intake.record", object: f.id, prior_state: prev?.state ?? null, new_state: "intake", request_id: requestId, data: { pr } });
            out.intake = f.id;
          }
          if (lease) {
            const l = leaseRow(ctx, lease);
            if (l && l.holder === author) out.link = linkSubmission(ctx, actor, l, { pr, pr_url: prUrl, claim: f.claim, evidence: f.evidence ?? "", targets: f.targets ?? [], finding_id: f.id }, requestId);
          }
        } else if (f && ev.submission_gate === "failed") {
          const prev = runSqlRead(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql<{ state: string }>`SELECT state FROM intake WHERE id = ${f.id}`;
              return rows[0];
            }),
          );
          if (prev && prev.state === "intake") {
            runSqlSync(
              ctx.db,
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`UPDATE intake SET state = 'intake-rejected' WHERE id = ${f.id}`;
              }),
            );
            appendAudit(ctx.db, { at: now, actor, op: "intake.state", object: f.id, prior_state: "intake", new_state: "intake-rejected", request_id: requestId });
          }
        }
        return out;
      });
    }
    case "pr.closed":
    case "pr.merged": {
      const pr = num(ev.pr, "pr");
      return tx(ctx.db, () => {
        const nextPrState = type === "pr.merged" ? "merged" : "closed";
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE prs SET state = ${nextPrState}, failing_since = NULL, updated_at = ${now} WHERE pr = ${pr}`;
          }),
        );
        const row = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ id: string; state: string }>`SELECT id, state FROM intake WHERE pr = ${pr}`;
            return rows[0];
          }),
        );
        if (row && row.state !== "redacted") {
          const next = type === "pr.merged" ? "merged" : "withdrawn";
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`UPDATE intake SET state = ${next} WHERE id = ${row.id}`;
            }),
          );
          appendAudit(ctx.db, { at: now, actor, op: "intake.state", object: row.id, prior_state: row.state, new_state: next, request_id: requestId });
        }
        const subject = typeof ev.subject === "string" ? ev.subject : row?.id;
        if (type === "pr.merged" && subject) {
          const mergedAt = typeof ev.merged_at === "string" ? ev.merged_at : now;
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT OR IGNORE INTO merges (subject, merged_at) VALUES (${subject}, ${mergedAt})`;
            }),
          );
        }
        // Sweeper closes (§7.5) carry `lease_release` (e.g. "time-exhausted" for `stale`) and a close `reason`.
        const released = type === "pr.closed" ? releaseOnClose(ctx, pr, ev, requestId) : null;
        if (type === "pr.merged") {
          const tasks = runSqlRead(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql<{ task: string }>`SELECT DISTINCT l.task FROM submissions s JOIN leases l ON l.id = s.lease WHERE s.pr = ${pr} AND (s.closing = 1 OR s.finding_id IS NOT NULL)
                UNION
                SELECT DISTINCT l.task FROM prs p JOIN leases l ON l.id = p.lease WHERE p.pr = ${pr}`;
            }),
          );
          for (const { task } of tasks) {
            settleAnswered(ctx, task, requestId, "system:dispatcher");
          }
        }
        return { pr, state: nextPrState, ...(released ? { lease_release: released } : {}) };
      });
    }
    case "pr.checks": {
      const pr = num(ev.pr, "pr");
      const conclusion = String(ev.conclusion);
      // Only an open pull request can be failing (protocol 5.2: the remedies are fix or close).
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE prs SET failing_since = CASE WHEN state = 'open' AND ${conclusion} = 'failure' THEN COALESCE(failing_since, ${now}) ELSE NULL END, updated_at = CASE WHEN state = 'open' THEN ${now} ELSE updated_at END WHERE pr = ${pr}`;
        }),
      );
      return { pr };
    }
    case "lease.link": {
      const l = typeof ev.lease === "string" ? leaseRow(ctx, ev.lease) : undefined;
      if (!l) throw new ApiError("invalid-input", "not-found: lease", undefined, 404);
      return linkSubmission(ctx, actor, l, ev, requestId);
    }
    case "push": {
      if (ev.ref !== "refs/heads/main") return { ignored: true };
      // ADR 0031: fetch the pushed commit of main, verify, import, swap. Without a sync (tests, dev) re-import in place.
      const after = typeof ev.after === "string" && /^[0-9a-f]{40}$/.test(ev.after) ? ev.after : undefined;
      if (ctx.contentSync) return { sync: ctx.contentSync.trigger(after) };
      return { reimported: importRepo(ctx, requestId, "internal:push") };
    }
    case "ledger.post": {
      const seq = postLedger(ctx, { person: num(ev.person, "person"), centipoints: num(ev.centipoints, "centipoints"), event: String(ev.event), subject: String(ev.subject), agent: ev.agent }, "internal:outcome", requestId);
      return { seq };
    }
    case "ledger.reverse":
      return { seq: reverseLedger(ctx, num(ev.seq, "seq"), "internal:outcome", requestId) };
    case "review.result": {
      const reviewer = num(ev.reviewer, "reviewer");
      const authors = Array.isArray(ev.authors) ? (ev.authors as number[]) : [];
      const subject = String(ev.subject);
      const matched = ev.matched === true ? 1 : ev.matched === false ? 0 : null;
      const violation = ev.violation === true ? 1 : 0;
      return tx(ctx.db, () => {
        recordReviewHistory(ctx, reviewer, authors, subject, typeof ev.at === "string" ? ev.at : now, "outcome");
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE review_history SET matched = ${matched}, violation = ${violation} WHERE reviewer = ${reviewer} AND subject = ${subject}`;
          }),
        );
        appendAudit(ctx.db, { at: now, actor: "internal:outcome", op: "review.result", object: subject, new_state: ev.matched === true ? "matched" : ev.matched === false ? "mismatched" : "counted", request_id: requestId, data: { reviewer, authors, matched: ev.matched ?? null, violation: ev.violation === true } });
        const reviewerExists = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM people WHERE id = ${reviewer}`;
            return rows.length > 0;
          }),
        );
        if (reviewerExists) refreshTier(ctx, reviewer);
        return { reviewer };
      });
    }
    case "auto-review.result":
      return applyResult(ctx, ev, requestId);
    case "execution.attested":
      return recordExecutionAttestation(ctx, ev, requestId);
    case "question.needs-expert": {
      const object = String(ev.object);
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT OR IGNORE INTO advisory (kind, object, at) VALUES ('needs-expert', ${object}, ${now})`;
        }),
      );
      return { recorded: true };
    }
    case "orchestrator.run": {
      const run_ = ev.run as Record<string, unknown> | undefined;
      if (!run_ || typeof run_.id !== "string") throw new ApiError("invalid-input", "run");
      const runId = run_.id;
      const runJson = JSON.stringify(run_);
      tx(ctx.db, () => {
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT OR REPLACE INTO orchestrator_runs (id, at, data) VALUES (${runId}, ${now}, ${runJson})`;
          }),
        );
        appendAudit(ctx.db, { at: now, actor: "orchestrator", op: "orchestrator.run", object: runId, new_state: "recorded", request_id: requestId });
      });
      return { recorded: true };
    }
    case "mirror.published":
      return recordMirrorPublished(ctx, ev, requestId);
    case "mirror.feedback":
      return recordMirrorFeedback(ctx, ev, requestId);
    default:
      throw new ApiError("invalid-input", `unknown event type ${String(type)}`);
  }
}

/**
 * Per-person runner job quota: the host default, raised (never lowered) by an active throughput profile or an explicit
 * tier_rates job quota (T4/T5/M). Tiers with no tier_rates entry keep the host default.
 */
function jobQuota(ctx: Ctx, person: number): number {
  const p = personRow(ctx, person);
  const th = p ? throughput(ctx, p) : null;
  if (!p || !th) return ctx.config.jobQuotaPerDay;
  const tierRates = (ctx.policy.tiers as { tier_rates?: Record<string, { job_quota_per_day?: unknown }> }).tier_rates;
  const hasTierQuota = typeof tierRates?.[limitsKey(ctx, p)]?.job_quota_per_day === "number";
  return th.profile || hasTierQuota ? Math.max(ctx.config.jobQuotaPerDay, th.limits.job_quota_per_day ?? 0) : ctx.config.jobQuotaPerDay;
}

export function consumeQuota(ctx: Ctx, body: Record<string, unknown>, requestId: string): QuotaResult {
  const jobId = body.job_id;
  const person = body.person;
  if (typeof jobId !== "string" || !jobId || typeof person !== "number") throw new ApiError("invalid-input", "job_id, person");
  const jobType = typeof body.job_type === "string" ? body.job_type : "harness-untrusted";
  return tx(ctx.db, () => {
    const prev = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ allowed: number; reason: string; day: string }>`SELECT * FROM quota_jobs WHERE job_id = ${jobId}`;
        return rows[0];
      }),
    );
    const day = utcDay(ctx.now());
    const quotaPerDay = jobQuota(ctx, person);
    const used = () => runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM quota_jobs WHERE person = ${person} AND day = ${day} AND allowed = 1`;
        return rows[0]?.n ?? 0;
      }),
    );
    if (prev) return { job_id: jobId, allowed: prev.allowed === 1, reason: prev.reason, remaining: Math.max(0, quotaPerDay - used()), replayed: true };
    const { p, approved } = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const people = yield* sql<{ tier: string; suspended_reason: string | null }>`SELECT tier, suspended_reason FROM people WHERE id = ${person}`;
        let isApproved = false;
        if (typeof body.pr === "number" && Number.isFinite(body.pr) && typeof body.head_sha === "string") {
          const approvals = yield* sql<{ x: number }>`SELECT 1 AS x FROM runner_approvals WHERE pr = ${body.pr} AND head_sha = ${body.head_sha}`;
          isApproved = approvals.length > 0;
        }
        return { p: people[0], approved: isApproved };
      }),
    );
    let allowed = false;
    let reason = "ok";
    if (approved) {
      allowed = true;
      reason = "maintainer-approved-sha";
    } else if (p?.suspended_reason) reason = "suspended";
    else if (!p || (TIER_RANK[p.tier] ?? 0) < 1) reason = "below-entry-bar";
    else if (used() >= quotaPerDay) reason = "quota-exhausted";
    else allowed = true;
    const allowedFlag = allowed ? 1 : 0;
    const recordedAt = iso(ctx.now());
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO quota_jobs (job_id, person, job_type, day, allowed, reason, at) VALUES (${jobId}, ${person}, ${jobType}, ${day}, ${allowedFlag}, ${reason}, ${recordedAt})`;
      }),
    );
    appendAudit(ctx.db, { at: iso(ctx.now()), actor: "internal:dispatcher", op: "quota.consume", object: `job:${jobId}`, new_state: allowed ? "allowed" : "denied", reason, request_id: requestId, data: { person, job_type: jobType } });
    return { job_id: jobId, allowed, reason, remaining: Math.max(0, quotaPerDay - used()) };
  });
}

export function verifyLease(ctx: Ctx, q: { lease?: string; holder?: string; finding?: string }): LeaseVerifyResult {
  if (!q.lease) throw new ApiError("invalid-input", "lease");
  const l = leaseRow(ctx, q.lease);
  if (!l) return { lease: q.lease, valid: false, reason: "unknown-lease" };
  const now = ctx.now();
  const grace = (l.state === "expired" || (l.state === "released" && l.release_reason === "submitted")) && inGrace(ctx, l, now);
  const submittedBeforeExpiry =
    !grace &&
    (l.state === "expired" || (l.state === "released" && l.release_reason === "submitted")) &&
    runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM prs WHERE lease = ${l.id} AND author = ${l.holder} AND state IN ('open', 'closed')
          UNION
          SELECT 1 AS x FROM submissions WHERE lease = ${l.id}
          LIMIT 1`;
        return rows.length > 0;
      }),
    );
  const effectiveGrace = grace || submittedBeforeExpiry;
  let valid = l.state === "active" || l.state === "fulfilled" || effectiveGrace;
  let reason = valid ? "ok" : `lease-${l.state}`;
  if (valid && q.holder && Number(q.holder) !== l.holder) {
    valid = false;
    reason = "holder-mismatch";
  }
  const { reserved, holderTier, holderSuspended, holderReserved, subject, subjectRound } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const taskRows = yield* sql<{ subject: string | null; subject_round: number | null }>`SELECT subject, subject_round FROM tasks WHERE id = ${l.task}`;
      const leaseIds = yield* sql<{ id: string }>`SELECT id FROM lease_ids WHERE lease = ${l.id}`;
      const people = yield* sql<{ tier: string; suspended_reason: string | null }>`SELECT tier, suspended_reason FROM people WHERE id = ${l.holder}`;
      // Issue 1166: the gate checks that each new record's ID was reserved to this lease or its holder.
      const holderIds = yield* sql<{ id: string }>`SELECT id FROM lease_ids WHERE person = ${l.holder} ORDER BY id`;
      return {
        reserved: leaseIds.map((r) => r.id),
        holderTier: people[0]?.tier ?? "T0",
        holderSuspended: Boolean(people[0]?.suspended_reason),
        holderReserved: holderIds.map((r) => r.id),
        subject: taskRows[0]?.subject ?? null,
        subjectRound: taskRows[0]?.subject_round ?? null,
      };
    }),
  );
  if (valid && holderSuspended) {
    valid = false;
    reason = "holder-suspended";
  }
  if (valid && q.finding && !reserved.includes(q.finding)) {
    valid = false;
    reason = "finding-id-not-reserved";
  }
  return { lease: l.id, valid, reason, state: l.state, in_grace: effectiveGrace, holder: l.holder, holder_tier: holderTier, kind: l.kind, task: l.task, reserved_ids: reserved, holder_reserved_ids: holderReserved, subject, subject_round: subjectRound };
}

/** Issue #36053: IDs reserved to a person under any lease or none (`POST /api/v1/ids/reserve`), for lease-free PRs. */
export function heldIds(ctx: Ctx, q: { holder?: string }): HeldIdsResult {
  const holder = Number(q.holder);
  if (!q.holder || !/^\d+$/.test(q.holder) || !Number.isSafeInteger(holder) || holder <= 0) {
    throw new ApiError("invalid-input", "holder");
  }
  const reserved = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ id: string }>`SELECT id FROM lease_ids WHERE person = ${holder} ORDER BY id`;
      return rows.map((r) => r.id);
    }),
  );
  return { holder, reserved_ids: reserved };
}
