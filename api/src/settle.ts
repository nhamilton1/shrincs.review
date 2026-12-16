// Ledger settlement (01 §9, REQ-901–903, REQ-908, REQ-1108, REQ-5104). After each import of `main` and each
// designation change, recompute the points that the published rules assign (checker `deriveFinding` +
// `pointsForOutcomes` for decided findings; `objectPoints` for accepted graph nodes, deliverables and matched object
// reviews, issue #584)
// and append the difference to the ledger: new entries for new outcomes, reversal entries when an outcome changed.
// Entries are never edited or deleted. Runs inside the API so the ledger stays the single source of credit.
// The first run after a release that widens the rules is the backfill: everything already accepted on `main` is
// "new" to the ledger and is posted once, with daily caps applied on each record's own acceptance day.
import {
  FOLLOW_UP_SUBJECT_PREFIX, OBJECT_POINT_EVENTS, deriveFinding, designationRequiresConfirmation, hasUnverifiedExecutionCaveat, isReversalEvent, objectPoints, pointsForOutcomes, reconcileLedger, splitHalfEven,
  type Designation, type FindingBundle, type FindingOutcome, type LedgerDraft, type PointsHistory, type PointsPolicy, type RepoContent, type Severity,
} from "@shrincs/checker";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { designationLookup } from "./autoreview.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import {
  misalignmentFindingOriginCredit,
  misalignmentOriginBonusDrafts,
} from "./graveyard-mission.ts";
import { QUESTION_SUFFIX } from "./implementers.ts";
import { linkedAccounts } from "./linked-accounts.ts";
import { postLedger } from "./ops.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { deriveCtx, memoizedReads } from "./tasks.ts";
import { parseJson } from "./util.ts";

interface LedgerRow {
  seq: number;
  /** JSON of the agent declaration stored with the row, or null. Not part of the reconciliation. */
  agent?: string | null;
  person: number;
  centipoints: number;
  event: string;
  subject: string;
  policy_version: string;
  reverses: number | null;
}

/** Ledger rows in the shape `reconcileLedger` expects (take-backs carry `reversal-of:<event>`). */
function postedDrafts(rows: readonly LedgerRow[]): LedgerDraft[] {
  const bySeq = new Map(rows.map((r) => [r.seq, r]));
  return rows.map((r) => {
    const d: LedgerDraft = { person: r.person, centipoints: r.centipoints, event: r.event, subject: r.subject, policy_version: r.policy_version };
    if (isReversalEvent(r.event)) {
      const of = r.reverses !== null ? bySeq.get(r.reverses)?.event : undefined;
      d.note = `reversal-of:${of ?? "unknown"}`;
    }
    return d;
  });
}

const OBJECT_EVENTS = new Set([...OBJECT_POINT_EVENTS, "misalignment-origin-bonus"]);
const DEFAULT_MISALIGNMENT_ORIGIN_BONUS = 500;

/**
 * Entries this settlement owns: everything on a finding, and the graph, deliverable and matched-object-review
 * events of `objectPoints` (a reversal belongs to the event it reverses). Other events (answers, questions, leads)
 * are left alone.
 */
function isSettled(d: LedgerDraft): boolean {
  if (d.subject.startsWith("FND-")) return true;
  const event = isReversalEvent(d.event) ? (d.note?.startsWith("reversal-of:") ? d.note.slice("reversal-of:".length) : "") : d.event;
  return OBJECT_EVENTS.has(event);
}

/**
 * Centipoints fixed at lease time (REQ-904) for the lease that reserved a deliverable's ID; null when none (a vector
 * set or adapter is then paid the policy's `vectors_by_outcome` / `adapter_by_outcome`).
 */
function pointsLocked(ctx: Ctx): (subject: string) => number | null {
  const byId = new Map<string, number>();
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Only an ID reserved under a lease of the matching kind carries its lock: a TVS/ADP/PRF ID reserved under
      // some other fixed-points lease would otherwise skip the mission multiplier and the daily deliverable cap.
      return yield* sql<{ id: string; points_locked: number }>`
        SELECT i.id, l.points_locked FROM lease_ids i JOIN leases l ON l.id = i.lease
        WHERE l.points_locked IS NOT NULL AND (
          (i.prefix = 'TVS' AND l.kind = 'crosstest-vectors')
          OR (i.prefix = 'ADP' AND l.kind = 'crosstest-adapter')
          OR (i.prefix = 'PRF' AND l.kind IN ('proof-new', 'proof-recheck')))`;
    }),
  );
  for (const row of rows) {
    byId.set(row.id, row.points_locked);
  }
  return (subject) => byId.get(subject) ?? null;
}

/**
 * When each object's current unbroken run of accepting designations began, from the audit log (which a rebuild
 * replays, so the answer survives one). A graph-curation edit makes the automatic reviewer designate the node
 * again; without this the node's acceptance, and with it its place under the daily cap, would move to the day of
 * the edit. A clear, or a designation that does not accept (needs-info, invalid, advisory), ends the run.
 */
export function acceptedSince(ctx: Ctx): Map<string, string> {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ object: string; op: string; at: string; data: string | null }>`
        SELECT object, op, at, data FROM audit WHERE op IN ('auto-review.designate', 'auto-review.prover-verified', 'auto-review.confirm', 'auto-review.clear') ORDER BY seq`;
    }),
  );
  const claimedSeverityById = new Map<string, Severity>();
  for (const b of ctx.repo?.findings ?? []) {
    const id = b.finding.data.id;
    const sev = b.finding.data.claimed_severity;
    if (typeof id === "string" && typeof sev === "string") {
      claimedSeverityById.set(id, sev as Severity);
    }
  }
  interface TrackedAcceptance {
    valid: boolean;
    advisory: boolean;
    needsConfirm: boolean;
    confirmed: boolean;
    verdict: string;
    severity: Severity | null;
    effect: Designation["effect"];
    since?: string;
  }
  const cur = new Map<string, TrackedAcceptance>();
  for (const r of rows) {
    if (r.op === "auto-review.clear") {
      cur.delete(r.object);
      continue;
    }
    const d = (r.data ? JSON.parse(r.data) : {}) as Record<string, unknown>;
    const prev = cur.get(r.object);
    let next: Omit<TrackedAcceptance, "since">;
    let at: string;
    if (r.op === "auto-review.designate") {
      at = typeof d.at === "string" ? d.at : r.at;
      const verdict = typeof d.verdict === "string" ? d.verdict : "";
      const severity = (typeof d.severity === "string" ? d.severity : null) as Severity | null;
      const effect: Designation["effect"] = d.effect === "provisional" ? "provisional" : "decides";
      const needsConfirm = designationRequiresConfirmation(
        {
          object: r.object,
          verdict: (verdict || "needs-info") as Designation["verdict"],
          severity,
          effect,
          confidence: typeof d.confidence === "number" ? d.confidence : undefined,
          unverified_execution: typeof d.reasoning === "string" ? hasUnverifiedExecutionCaveat(d.reasoning) : false,
        },
        claimedSeverityById.get(r.object),
      );
      const sameConfirmationKey =
        prev !== undefined && prev.verdict === verdict && prev.severity === severity && prev.effect === effect;
      next = {
        valid: verdict === "valid",
        advisory: d.proof_related === true,
        needsConfirm,
        confirmed: sameConfirmationKey ? prev.confirmed : false,
        verdict,
        severity,
        effect,
      };
    } else if (r.op === "auto-review.confirm") {
      at = typeof d.confirmed_at === "string" ? d.confirmed_at : typeof d.at === "string" ? d.at : r.at;
      next = {
        valid: prev?.valid === true,
        advisory: prev?.advisory === true,
        needsConfirm: prev?.needsConfirm === true,
        confirmed: true,
        verdict: prev?.verdict ?? "",
        severity: prev?.severity ?? null,
        effect: prev?.effect ?? "decides",
      };
    } else {
      // auto-review.prover-verified
      at = typeof d.at === "string" ? d.at : r.at;
      next = {
        valid: prev?.valid === true,
        advisory: false,
        needsConfirm: prev?.needsConfirm === true,
        confirmed: prev?.confirmed === true,
        verdict: prev?.verdict ?? "",
        severity: prev?.severity ?? null,
        effect: prev?.effect ?? "decides",
      };
    }
    const eligible = next.valid && !next.advisory && (!next.needsConfirm || next.confirmed);
    cur.set(r.object, { ...next, ...(eligible ? { since: prev?.since ?? at } : {}) });
  }
  return new Map(
    [...cur.entries()]
      .filter((e): e is [string, TrackedAcceptance & { since: string }] => e[1].since !== undefined)
      .map(([k, v]) => [k, v.since]),
  );
}

/** Everything the published rules assign right now, for the given repo content. Pure read: posts nothing. */
export function desiredLedger(ctx: Ctx, repo: RepoContent): LedgerDraft[] {
  return desiredFor(ctx, repo, ctx.policy.points as unknown as PointsPolicy);
}

/**
 * The (person, event, subject) keys whose outcome stands, whatever the caps now pay: the desired ledger with the
 * daily caps, the pair cap and the bug-report 7-day cap lifted. A take-back of one of these keys is an amount
 * change, not a reversal.
 */
export function standingKeys(ctx: Ctx, repo: RepoContent): Set<string> {
  const pp = ctx.policy.points as unknown as PointsPolicy;
  const uncapped: PointsPolicy = {
    ...pp,
    graph_daily_cap: Number.MAX_SAFE_INTEGER,
    null_result_daily_cap: Number.MAX_SAFE_INTEGER,
    failed_refutation_daily_cap: Number.MAX_SAFE_INTEGER,
    deliverable_daily_cap: Number.MAX_SAFE_INTEGER,
    pair_cap_per_30d: Number.MAX_SAFE_INTEGER,
    bug_report_cap_7d: undefined,
    duplicate_free_count_30d: 0,
    misalignment_origin_bonus: Math.max(pp.misalignment_origin_bonus ?? 0, DEFAULT_MISALIGNMENT_ORIGIN_BONUS),
    breadth_bonus: pp.breadth_bonus
      ? { ...pp.breadth_bonus, include_graph_nodes: true, min_finding_severity: "informational" }
      : undefined,
  };
  return new Set(desiredFor(ctx, repo, uncapped).filter((d) => d.centipoints !== 0).map(ledgerKey));
}

const ledgerKey = (d: LedgerDraft) => `${d.person}|${d.event}|${d.subject}`;

function buildSettlementHistory(ctx: Ctx, repo: RepoContent): PointsHistory {
  const links = linkedAccounts(ctx, repo);
  return { linked: links.linked };
}

function desiredFor(ctx: Ctx, repo: RepoContent, pp: PointsPolicy): LedgerDraft[] {
  const base = memoizedReads(deriveCtx(ctx, repo));
  const since = acceptedSince(ctx);
  // Full guardrail amnesty: a promoted MISALIGNMENT disputes the GRV-* record as a "What Holds" claim on the site,
  // while leaving the original author's null-result-accepted / failed-refutation-accepted payout intact in settlement.
  const amnestyDesignation = designationLookup(ctx, { includePromotedMisalignments: false, repo });
  const dctx: typeof base = {
    ...base,
    designation: (id) => {
      const d = amnestyDesignation(id);
      const s = since.get(id);
      return d && s ? { ...d, accepted_since: s } : d;
    },
  };
  const outcomes = repo.findings.map((b) => deriveFinding(b, dctx));
  const history = buildSettlementHistory(ctx, repo);
  const paidInCall = new Map<string, number>();
  const paidTimestamps = new Map<string, number[]>();
  const acceptedProofSubjects = new Set(
    runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ subject: string }>`
          SELECT subject FROM ledger
          WHERE event IN ('proof-accepted', 'proof-recheck-accepted') AND subject LIKE 'PRF-%'
          GROUP BY subject HAVING SUM(centipoints) > 0`;
      }),
    ).map((r) => r.subject),
  );
  return [
    ...pointsForOutcomes(repo.findings, outcomes, pp, { ctx: dctx, repo, history, paidTimestamps }, paidInCall),
    ...followUpCredit(ctx, repo.findings, outcomes, pp),
    ...misalignmentOriginBonusDrafts(ctx, repo, pp),
    ...misalignmentFindingOriginCredit(ctx, repo, outcomes, pp),
    ...objectPoints(repo, dctx, pp, { pointsLocked: pointsLocked(ctx), findingOutcomes: outcomes, history, paidInCall, paidTimestamps, acceptedProofSubjects }),
  ].filter(isSettled);
}

/** Index of unreversed ledger rows by (person, event, subject), oldest to newest, for O(1) reversal targeting. */
function buildReversalIndex(rows: readonly LedgerRow[]): Map<string, number[]> {
  const reversed = new Set<number>();
  for (const r of rows) if (r.reverses !== null) reversed.add(r.reverses);
  const byKey = new Map<string, number[]>();
  for (const r of rows) {
    if (reversed.has(r.seq)) continue;
    const key = `${r.person}|${r.event}|${r.subject}`;
    const list = byKey.get(key);
    if (list) list.push(r.seq);
    else byKey.set(key, [r.seq]);
  }
  return byKey;
}

/** Pop the latest not-yet-reversed row for the reversed (person, event, subject). */
function takeReversalTarget(index: Map<string, number[]>, d: LedgerDraft): number | null {
  const event = d.note?.startsWith("reversal-of:") ? d.note.slice("reversal-of:".length) : undefined;
  if (!event) return null;
  const list = index.get(`${d.person}|${event}|${d.subject}`);
  return list?.length ? list.pop()! : null;
}

type AgentBlock = Record<string, unknown>;
interface AuthoredRecord { authors: readonly unknown[]; agent: AgentBlock | null }

const agentBlock = (v: unknown): AgentBlock | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as AgentBlock) : null);
const authored = (data: { authors?: unknown; agent?: unknown }): AuthoredRecord => ({ authors: Array.isArray(data.authors) ? data.authors : [], agent: agentBlock(data.agent) });

/**
 * First posted agent per (person, event, subject), oldest to newest: a re-post reuses it, even when null (issue 47281).
 * Keeping the first row matters when an earlier incorrect re-post already carries the refreshed record's agent.
 */
function buildAgentIndex(rows: readonly LedgerRow[], delta: readonly LedgerDraft[]): Map<string, AgentBlock | null> {
  const byKey = new Map<string, AgentBlock | null>();
  const wanted = new Set(delta.filter((d) => !isReversalEvent(d.event)).map((d) => `${d.person}|${d.event}|${d.subject}`));
  for (const r of rows) {
    if (!wanted.size) break;
    const key = `${r.person}|${r.event}|${r.subject}`;
    if (wanted.delete(key)) byKey.set(key, r.agent ? agentBlock(parseJson<unknown>(r.agent, null)) : null);
  }
  return byKey;
}

/**
 * The agent declared for the work a settled entry pays for (issue 13342): for a review event, the `agent` block of
 * the person's review of the subject; otherwise that of the subject's own record, when the person is one of its
 * authors. Whichever of the two the event does not prefer is the fallback. Null when the person wrote neither (a
 * follow-up credit goes to the asker) or the record declares no agent. Built on first use: most settlements post
 * nothing.
 */
function agentLookup(repo: RepoContent): (person: number, event: string, subject: string) => AgentBlock | null {
  let records: Map<string, AuthoredRecord> | undefined;
  let reviews: Map<string, AuthoredRecord[]> | undefined;
  const build = () => {
    records = new Map();
    reviews = new Map();
    const addReview = (subject: unknown, data: { authors?: unknown; agent?: unknown }) => {
      if (typeof subject !== "string") return;
      const list = reviews!.get(subject);
      if (list) list.push(authored(data));
      else reviews!.set(subject, [authored(data)]);
    };
    for (const b of repo.findings) {
      records.set(b.finding.data.id, authored(b.finding.data));
      for (const r of b.reviews) addReview(b.finding.data.id, r.data);
    }
    for (const n of [...repo.nodes, ...repo.graveyard]) if (typeof n.data.id === "string") records.set(n.data.id, authored(n.data));
    for (const r of repo.reviews) addReview(r.data.subject, r.data);
  };
  return (person, event, subject) => {
    if (!records || !reviews) build();
    const record = records!.get(subject);
    const own = record?.authors.includes(person) ? record.agent : null;
    // The person's latest review of the subject (a later round replaces an earlier one).
    const review = (reviews!.get(subject) ?? []).findLast((r) => r.authors[0] === person)?.agent ?? null;
    return event.includes("review-matched") ? (review ?? own) : (own ?? review);
  };
}

/**
 * Post the difference between the desired and the posted ledger. A take-back is a `reversal` when the outcome no
 * longer stands and a `reconcile-adjust` when only an amount changed (a policy value or cap, links, authors, cap
 * order); only `reversal` counts for tiers (ADR 4004 amendment of 2026-12-12).
 */
export function settleLedger(ctx: Ctx, repo: RepoContent, requestId: string): number {
  return tx(ctx.db, () => {
    const pp = ctx.policy.points as unknown as PointsPolicy;
    const desired = desiredLedger(ctx, repo);
    const rows = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<LedgerRow>`SELECT seq, person, centipoints, event, subject, policy_version, reverses, agent FROM ledger ORDER BY seq`;
      }),
    );
    const posted = postedDrafts(rows).filter(isSettled);
    const pendingAutoReview = new Set(
      runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ object: string }>`SELECT DISTINCT object FROM auto_review_jobs WHERE state IN ('queued', 'dispatched')`;
        }),
      ).map((r) => r.object),
    );
    const activeDesired = pendingAutoReview.size > 0 ? desired.filter((d) => !pendingAutoReview.has(d.subject)) : desired;
    const activePosted = pendingAutoReview.size > 0 ? posted.filter((d) => !pendingAutoReview.has(d.subject)) : posted;
    let standing: Set<string> | undefined;
    const stands = (d: LedgerDraft) => (standing ??= standingKeys(ctx, repo)).has(ledgerKey(d));
    const delta = reconcileLedger(activePosted, activeDesired, pp.version, { stands });
    if (delta.length === 0) return 0;
    const agentOf = agentLookup(repo);
    const bySeq = new Map(rows.map((r) => [r.seq, r]));
    const revIndex = buildReversalIndex(rows);
    const agentIndex = buildAgentIndex(rows, delta);
    for (const d of delta) {
      const takeBack = isReversalEvent(d.event);
      // A take-back must point at the row it reverses, so the next settlement counts it (and never reverses twice).
      const reverses = takeBack ? takeReversalTarget(revIndex, d) : null;
      // A take-back carries the agent of the row it takes back; a row from before agents were recorded has none, so
      // the record on main is asked instead, under the event that was reversed. A reversed web-digest-accepted row with
      // no agent stays null: a changed refresh must not debit the refresher's agent. A new credit after earlier rows for
      // the same key reuses the first row's agent, including a null one, so a refresh cannot relabel the author's work
      // (issue 47281).
      const reversed = reverses !== null ? bySeq.get(reverses) : undefined;
      const event = takeBack ? (reversed?.event ?? (d.note?.startsWith("reversal-of:") ? d.note.slice("reversal-of:".length) : d.event)) : d.event;
      const agentKey = `${d.person}|${d.event}|${d.subject}`;
      const earlier = !takeBack && agentIndex.has(agentKey) ? agentIndex.get(agentKey) : undefined;
      const reversedAgent = takeBack && reversed?.agent ? agentBlock(parseJson<unknown>(reversed.agent, null)) : null;
      const agent = takeBack
        ? (reversedAgent ?? (reversed?.event === "web-digest-accepted" ? null : agentOf(d.person, event, d.subject)))
        : earlier !== undefined ? earlier : agentOf(d.person, event, d.subject);
      postLedger(ctx, { person: d.person, centipoints: d.centipoints, event: d.event, subject: d.subject, ...(agent ? { agent } : {}) }, "system:settle", requestId, reverses);
      if (!takeBack && !agentIndex.has(agentKey)) agentIndex.set(agentKey, agent);
    }
    return delta.length;
  });
}

/**
 * ADR 0033: when a finding written under a follow-up's auto task (synthetic lead-research, subject `LEAD-auto-…`) is
 * accepted, the asker(s) who are not among its authors share `follow_up_credit`. Event `follow-up-credit` is not an
 * accepted output for tiers. Reconciled like any finding entry, so a later reversal of the outcome reverses it too.
 * ADR 0039: the same for a question put to the swarm (subject `<ASK>#question`).
 *
 * The finding's `task` front matter is author-written, so it alone does not establish where the finding came from.
 * Credit is paid only when the finding's `lease` names a lease issued for that same task and held by one of the
 * finding's authors; otherwise any accepted finding could name an unrelated follow-up or question task and pay its asker.
 */
export function followUpCredit(ctx: Ctx, bundles: FindingBundle[], outcomes: FindingOutcome[], pp: PointsPolicy): LedgerDraft[] {
  const credit = pp.follow_up_credit ?? 0;
  if (credit <= 0) return [];
  const byId = new Map(bundles.map((b) => [b.finding.data.id, b]));
  const out: LedgerDraft[] = [];
  for (const o of outcomes) {
    if (o.state !== "accepted") continue;
    const f = byId.get(o.id)?.finding.data;
    if (!f || typeof f.task !== "string" || typeof f.lease !== "string") continue;
    const task = f.task;
    const lease = f.lease;
    const leaseHolder = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ holder: number }>`SELECT holder FROM leases WHERE id = ${lease} AND task = ${task}`;
        return rows[0]?.holder;
      }),
    );
    if (leaseHolder === undefined || !(f.authors ?? []).includes(leaseHolder)) continue;
    const t = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ subject: string | null; subject_authors: string }>`
          SELECT subject, subject_authors FROM tasks WHERE id = ${task} AND synthetic = 1 AND kind = 'lead-research'`;
        return rows[0];
      }),
    );
    // ADR 0039: a question put to the swarm (`<ASK>#question`) pays its asker the same way. Implementer focus does not.
    if (!t?.subject?.startsWith(FOLLOW_UP_SUBJECT_PREFIX) && !t?.subject?.endsWith(QUESTION_SUFFIX)) continue;
    const authors = new Set(f.authors ?? []);
    const askers = (JSON.parse(t.subject_authors || "[]") as number[]).filter((a) => !authors.has(a));
    if (askers.length === 0) continue;
    const parts = splitHalfEven(credit, askers.map(() => 1));
    askers.forEach((a, i) => {
      if ((parts[i] ?? 0) > 0) out.push({ person: a, centipoints: parts[i] ?? 0, event: "follow-up-credit", subject: f.id, policy_version: pp.version, note: String(t.subject) });
    });
  }
  return out;
}
