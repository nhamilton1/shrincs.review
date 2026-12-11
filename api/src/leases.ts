// Leasing lifecycle (01 §3.2, §4.5, §5.4–5.7, §5.10, §6.2): eligibility, dispatch, heartbeat, extend, notes,
// release, expiry sweep, submissions and ID reservation. Every mutation runs in BEGIN IMMEDIATE with its audit entry.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_SUBAGENTS, envelope, newBoundary, type AgentDeclaration, type Envelope, type SubagentDeclaration } from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { clusters, isPaused, mode } from "./controls.ts";
import { all, get, run, tx } from "./db.ts";
import { lintText } from "./lint.ts";
import {
  effectiveTier, isBadge, isConflicted, limits, personRow, probation, requirePerson, syncException, throughput, type Capability, type PersonRow,
} from "./people.ts";
import { UNBOUNDED, UNSOLICITED, liveState, nextId, recordReviewHistory, slotCounts, taskRow, type TaskRow } from "./tasks.ts";
import { ApiError, DAY, HOUR, MIN, SEV_RANK, TIER_RANK, addMs, canonical, iso, isStringArray, parseJson, sha256 } from "./util.ts";

export interface LeaseRow {
  id: string;
  task: string;
  slot: number;
  holder: number;
  kind: string;
  agent: string;
  issued_at: string;
  last_heartbeat_at: string;
  expires_at: string;
  hard_deadline: string;
  extensions_used: number;
  points_locked: number | null;
  state: string;
  release_reason: string | null;
  ended_at: string | null;
  hb_seq: number;
  ext_seq: number;
  last_checkpoint_at: string;
  reassigned_at: string | null;
  public_reason: string | null;
}

export const leaseRow = (ctx: Ctx, id: string): LeaseRow | undefined => get<LeaseRow>(ctx.db, "SELECT * FROM leases WHERE id = ?", id);

const actorOf = (id: number): string => `u${id}`;
const isReviewKind = (ctx: Ctx, kind: string): boolean => ctx.policy.leases.review_kinds.includes(kind);
const isFindingKind = (ctx: Ctx, kind: string): boolean => ctx.policy.leases.finding_producing_kinds.includes(kind);

// ---- agent declaration -----------------------------------------------------------------------

export function parseAgent(v: unknown): AgentDeclaration {
  const a = v as Partial<AgentDeclaration> | undefined;
  if (!a || typeof a !== "object") throw new ApiError("invalid-input", "agent declaration required");
  if (typeof a.tool !== "string" || !a.tool || a.tool.length > 100) throw new ApiError("invalid-input", "agent.tool");
  if (typeof a.model !== "string" || !a.model || a.model.length > 100) throw new ApiError("invalid-input", "agent.model");
  if (!["autopilot", "supervised", "manual"].includes(a.autonomy as string)) throw new ApiError("invalid-input", "agent.autonomy");
  if (typeof a.operator_reviewed !== "boolean") throw new ApiError("invalid-input", "agent.operator_reviewed");
  if (typeof a.protocol_version !== "string" || !a.protocol_version) throw new ApiError("invalid-input", "agent.protocol_version");
  const out: AgentDeclaration = { tool: a.tool, model: a.model, autonomy: a.autonomy as AgentDeclaration["autonomy"], operator_reviewed: a.operator_reviewed, protocol_version: a.protocol_version };
  const subagents = parseSubagents(a.subagents);
  if (subagents.length) out.subagents = subagents;
  return out;
}

/** Optional `agent.subagents` (protocol 6.5, ADR 0024): closed entries, same limits as the checker's schema. */
function parseSubagents(v: unknown): SubagentDeclaration[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_SUBAGENTS) throw new ApiError("invalid-input", `agent.subagents: a list of at most ${MAX_SUBAGENTS}`);
  // Code points, like the checker's maxLen.
  const short = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && [...x].length <= 100;
  return v.map((s, i) => {
    const e = s as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new ApiError("invalid-input", `agent.subagents[${i}]`);
    if (Object.keys(e).some((k) => !["model", "tool", "role"].includes(k))) throw new ApiError("invalid-input", `agent.subagents[${i}]: only model, tool, role`);
    if (!short(e.model)) throw new ApiError("invalid-input", `agent.subagents[${i}].model`);
    if (e.tool !== undefined && !short(e.tool)) throw new ApiError("invalid-input", `agent.subagents[${i}].tool`);
    if (e.role !== undefined && !short(e.role)) throw new ApiError("invalid-input", `agent.subagents[${i}].role`);
    return { model: e.model, ...(e.tool !== undefined ? { tool: e.tool as string } : {}), ...(e.role !== undefined ? { role: e.role as string } : {}) };
  });
}

/** First name token of well-known model lines → vendor, so bare and routed names agree (ADR 0024). */
const FAMILY_ALIASES: Record<string, string> = {
  claude: "anthropic", opus: "anthropic", sonnet: "anthropic", haiku: "anthropic",
  gpt: "openai", o1: "openai", o3: "openai", o4: "openai",
  gemini: "google", gemma: "google",
};

/**
 * Model family = vendor of the declared model (REQ-303, REQ-594). Routed IDs name the host first
 * (`openai/gpt-6.1-sol`, `fireworks-ai/accounts/fireworks/models/deepseek-…`, `claude-agent/opus`), so the model is the
 * last `/` segment; its first token is mapped through FAMILY_ALIASES. Unknown names fall back to that first token.
 */
export function modelFamily(model: string): string {
  const m = model.toLowerCase().trim();
  const last = m.split("/").filter(Boolean).pop() ?? m;
  const token = last.split(/[-_:\s.]/)[0] || last;
  return FAMILY_ALIASES[token] ?? token;
}

/**
 * Every family a declaration touched: the primary model plus its subagents (ADR 0024). Used for the dispatch
 * tie-break only. REQ-594's "families represented" counts the primary `model` alone, so one run with subagents
 * never satisfies it by itself. The primary model's family comes first (`rankCandidates` relies on it).
 */
export function declaredFamilies(agent: Pick<AgentDeclaration, "model" | "subagents">): string[] {
  return [...new Set([agent.model, ...(agent.subagents ?? []).map((s) => s.model)].filter(Boolean).map(modelFamily))];
}

/**
 * Dispatch tie-break weight for a caller (`fams` from `declaredFamilies`, primary first) against the declarations
 * already on a task (ADR 0024): 2 when the primary families clash, 1 when any family either side touched clashes
 * (subagents included), 0 otherwise. Lower sorts first, so a long subagent list never outweighs a primary clash.
 */
export function familyClash(fams: string[], onTask: Pick<AgentDeclaration, "model" | "subagents">[]): 0 | 1 | 2 {
  const primaries = new Set(onTask.filter((a) => a.model).map((a) => modelFamily(a.model)));
  if (fams[0] !== undefined && primaries.has(fams[0])) return 2;
  const touched = new Set(onTask.flatMap((a) => declaredFamilies(a)));
  return fams.some((f) => touched.has(f)) ? 1 : 0;
}

// ---- attention list (REQ-531, REQ-532) --------------------------------------------------------

export interface AttentionItem {
  kind: string;
  object: string;
  since: string;
  blocks_leasing: boolean;
  detail?: string;
}

export function attention(ctx: Ctx, person: number): { blocking_obligations: AttentionItem[]; advisory_queues: { kind: string; items: string[] }[] } {
  const now = ctx.now();
  const blockAfter = ctx.policy.leases.attention_block_hours * HOUR;
  const items: AttentionItem[] = [];
  for (const pr of all<{ pr: number; failing_since: string }>(ctx.db, "SELECT pr, failing_since FROM prs WHERE author = ? AND state = 'open' AND failing_since IS NOT NULL", person)) {
    items.push({ kind: "failing-pr", object: `PR#${pr.pr}`, since: pr.failing_since, blocks_leasing: now.getTime() - new Date(pr.failing_since).getTime() > blockAfter });
  }
  for (const l of all<LeaseRow>(ctx.db, "SELECT * FROM leases WHERE holder = ? AND state = 'active'", person)) {
    const due = l.expires_at < l.hard_deadline ? l.expires_at : l.hard_deadline;
    if (due <= iso(now)) {
      items.push({ kind: "overdue-lease", object: l.id, since: due, blocks_leasing: now.getTime() - new Date(due).getTime() > blockAfter, detail: "finish or release" });
    } else if (now.getTime() - new Date(l.last_heartbeat_at).getTime() > 2 * ctx.policy.leases.heartbeat_interval_minutes * MIN) {
      items.push({ kind: "stale-lease", object: l.id, since: l.last_heartbeat_at, blocks_leasing: false, detail: "heartbeat or release" });
    }
  }
  const advisory = all<{ kind: string; object: string }>(ctx.db, "SELECT kind, object FROM advisory ORDER BY at");
  const byKind = new Map<string, string[]>();
  for (const a of advisory) byKind.set(a.kind, [...(byKind.get(a.kind) ?? []), a.object]);
  return { blocking_obligations: items, advisory_queues: [...byKind].map(([kind, list]) => ({ kind, items: list })) };
}

// ---- eligibility (REQ-542, REQ-593) -------------------------------------------------------------

export interface Eligibility {
  ok: boolean;
  reason?: string;
}

export function eligibleFor(ctx: Ctx, p: PersonRow, t: TaskRow, cap: Capability, opts: { probation: boolean; conflicted: boolean }): Eligibility {
  const tier = effectiveTier(ctx, p);
  if ((TIER_RANK[tier] ?? 0) < (TIER_RANK[t.min_tier] ?? 1)) return { ok: false, reason: "tier" };
  if (opts.conflicted && t.kind !== UNSOLICITED) return { ok: false, reason: "conflict" };
  if (opts.probation && isFindingKind(ctx, t.kind)) return { ok: false, reason: "probation" };
  if (t.skill_track !== "general" && !cap.tracks.includes(t.skill_track)) return { ok: false, reason: "track" };
  const tools = parseJson<string[]>(t.tools, []).filter((x) => x !== "none");
  if (tools.some((x) => !cap.tools.includes(x))) return { ok: false, reason: "tools" };
  if (t.kind === UNSOLICITED) return { ok: true };
  const prior = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM leases WHERE task = ? AND holder = ? AND (state IN ('active','fulfilled') OR ? = 1)", t.id, p.id, isReviewKind(ctx, t.kind) ? 1 : 0)?.n ?? 0;
  if (prior > 0) return { ok: false, reason: "independence:already-holds-slot" };
  if (isReviewKind(ctx, t.kind)) {
    const authors = parseJson<number[]>(t.subject_authors, []);
    if (authors.includes(p.id)) return { ok: false, reason: "independence:own-work" };
    const since = iso(new Date(ctx.now().getTime() - 30 * DAY));
    for (const a of authors) {
      const n = get<{ n: number }>(ctx.db, "SELECT COUNT(DISTINCT subject) AS n FROM review_history WHERE reviewer = ? AND author = ? AND at >= ?", p.id, a, since)?.n ?? 0;
      if (n >= 2) return { ok: false, reason: "independence:reviewed-author-twice-in-30d" };
    }
    for (const members of clusters(ctx)) {
      if (members.includes(p.id) && authors.some((a) => members.includes(a))) return { ok: false, reason: "independence:flagged-cluster" };
    }
    if (t.badge_slots > 0 && !isBadge(ctx, p.id)) {
      const freeNonBadge = freeSlots(ctx, t).filter((s) => s > t.badge_slots).length;
      if (freeNonBadge === 0) return { ok: false, reason: "badge-slot-reserved" };
    }
  }
  return { ok: true };
}

function freeSlots(ctx: Ctx, t: TaskRow): number[] {
  const used = new Set(all<{ slot: number }>(ctx.db, "SELECT slot FROM leases WHERE task = ? AND state IN ('active','fulfilled')", t.id).map((r) => r.slot));
  const out: number[] = [];
  for (let s = 1; s <= t.slots; s++) if (!used.has(s)) out.push(s);
  return out;
}

// ---- issuance ------------------------------------------------------------------------------------

function ttlMs(ctx: Ctx, kind: string): number {
  return (ctx.policy.leases.ttl_hours[kind] ?? 8) * HOUR;
}

function chooseSlot(ctx: Ctx, t: TaskRow, badge: boolean): number | null {
  if (t.slots === UNBOUNDED) {
    const m = get<{ m: number | null }>(ctx.db, "SELECT MAX(slot) AS m FROM leases WHERE task = ?", t.id)?.m ?? 0;
    return m + 1;
  }
  const free = freeSlots(ctx, t);
  if (badge) return free[0] ?? null;
  return free.find((s) => s > t.badge_slots) ?? null;
}

export function issueLease(ctx: Ctx, p: PersonRow, t: TaskRow, agent: AgentDeclaration, requestId: string): LeaseRow {
  return tx(ctx.db, () => {
    const fresh = taskRow(ctx, t.id) as TaskRow;
    const now = ctx.now();
    if (liveState(ctx, fresh) !== "open" || fresh.available_at > iso(now)) throw new ApiError("task-not-open", liveState(ctx, fresh));
    const slot = chooseSlot(ctx, fresh, isBadge(ctx, p.id));
    if (slot === null) throw new ApiError("slot-taken");
    const id = nextId(ctx, "LSE");
    const hard = addMs(now, ttlMs(ctx, fresh.kind));
    const silence = addMs(now, ctx.policy.leases.expire_after_silence_minutes * MIN);
    const expires = silence < hard ? silence : hard;
    const points = /^\d+$/.test(fresh.points_basis) ? Number(fresh.points_basis) : null;
    try {
      run(ctx.db,
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, points_locked, state, last_checkpoint_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, 'active', ?)`,
        id, fresh.id, slot, p.id, fresh.kind, JSON.stringify(agent), iso(now), iso(now), iso(expires), iso(hard), points, iso(now));
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new ApiError("slot-taken");
      throw e;
    }
    const reserved: string[] = [];
    if (isFindingKind(ctx, fresh.kind)) reserved.push(nextId(ctx, "FND"));
    if (isReviewKind(ctx, fresh.kind)) reserved.push(nextId(ctx, "REV"));
    for (const rid of reserved) run(ctx.db, "INSERT INTO lease_ids (id, lease, prefix, person, at, preallocated) VALUES (?,?,?,?,?,1)", rid, id, rid.split("-")[0] as string, p.id, iso(now));
    appendAudit(ctx.db, {
      at: iso(now), actor: actorOf(p.id), op: "lease.issue", object: id, prior_state: null, new_state: "active", request_id: requestId,
      data: { task: fresh.id, slot, holder: p.id, kind: fresh.kind, agent, issued_at: iso(now), expires_at: iso(expires), hard_deadline: iso(hard), points_locked: points, reserved_ids: reserved },
    });
    return leaseRow(ctx, id) as LeaseRow;
  });
}

// ---- next task / claim -------------------------------------------------------------------------

function capabilityOf(p: PersonRow, override: unknown): Capability {
  const stored = parseJson<Capability>(p.capability, { tracks: [], tools: [] });
  const o = override as Partial<Capability> | undefined;
  return {
    tracks: isStringArray(o?.tracks) ? o.tracks : isStringArray(stored.tracks) ? stored.tracks : [],
    tools: isStringArray(o?.tools) ? o.tools : isStringArray(stored.tools) ? stored.tools : [],
  };
}

function preflight(ctx: Ctx, p: PersonRow, wantResearch: boolean): void {
  const m = mode(ctx);
  if (m === "paused") throw new ApiError("paused", "global-pause");
  if (m === "degraded-no-leases" && wantResearch) throw new ApiError("paused", "degraded-no-leases");
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) < 1 && !isConflicted(ctx, p)) throw new ApiError("not-eligible", "tier");
  const now = ctx.now();
  if (p.cooldown_until && p.cooldown_until > iso(now)) {
    throw new ApiError("limit-reached", "cannot-assess-cooldown", Math.ceil((new Date(p.cooldown_until).getTime() - now.getTime()) / 1000));
  }
  const att = attention(ctx, p.id);
  const blocking = att.blocking_obligations.filter((i) => i.blocks_leasing);
  if (blocking.length) throw new ApiError("attention-required", blocking.map((b) => `${b.kind}:${b.object}`).join(","));
  const lim = limits(ctx, p);
  const active = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM leases WHERE holder = ? AND state = 'active'", p.id)?.n ?? 0;
  if (active >= lim.leases) throw new ApiError("limit-reached", "concurrent-leases");
}

/** REQ-546 review debt; waived whenever open eligible review slots < active callers. */
export function reviewDebt(ctx: Ctx, p: PersonRow): number {
  const tier = effectiveTier(ctx, p);
  const rd = ctx.policy.dispatch.review_debt as { free_findings: number; reviews_per_finding: number; applies_to_tiers: string[] };
  if (!rd.applies_to_tiers.includes(tier) || isBadge(ctx, p.id)) return 0;
  const findings = get<{ n: number }>(ctx.db, "SELECT COUNT(DISTINCT s.finding_id) AS n FROM submissions s JOIN leases l ON l.id = s.lease WHERE l.holder = ? AND s.finding_id IS NOT NULL", p.id)?.n ?? 0;
  const reviews = get<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM leases WHERE holder = ? AND state = 'fulfilled' AND kind IN (${ctx.policy.leases.review_kinds.map(() => "?").join(",")})`, p.id, ...ctx.policy.leases.review_kinds)?.n ?? 0;
  return Math.max(0, (findings - rd.free_findings) * rd.reviews_per_finding - reviews);
}

interface Candidate {
  t: TaskRow;
  cls: number;
  ratio: number;
  priority: number;
  sameFamily: number;
}

/** Eligible open tasks for `p`, best first (REQ-591 order), plus exclusion counts. Takes no lease. */
function rankCandidates(ctx: Ctx, p: PersonRow, cap: Capability, fams: string[]): { eligible: Candidate[]; reasons: Map<string, number> } {
  const degraded = mode(ctx) === "degraded-no-leases";
  const prob = probation(ctx, p).on;
  const now = iso(ctx.now());
  const newcomer = (get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM leases WHERE holder = ? AND state = 'fulfilled'", p.id)?.n ?? 0) === 0;
  const newcomerTrack = String(ctx.policy.dispatch.newcomer_first_track ?? "general");
  const tasks = all<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE base_state = 'open' AND available_at <= ? AND id != ?", now, UNSOLICITED);
  const reasons = new Map<string, number>();
  let eligible: Candidate[] = [];
  for (const t of tasks) {
    const review = isReviewKind(ctx, t.kind);
    if (degraded && !review) continue;
    if (isPaused(ctx, t.kind, t.id)) continue;
    const counts = slotCounts(ctx, t.id);
    if (liveState(ctx, t, counts) !== "open") continue;
    const e = eligibleFor(ctx, p, t, cap, { probation: prob, conflicted: false });
    if (!e.ok) {
      reasons.set(e.reason as string, (reasons.get(e.reason as string) ?? 0) + 1);
      continue;
    }
    const highReview = review && t.kind === "finding-review" && (SEV_RANK[t.subject_severity ?? ""] ?? 0) >= 3;
    const cls = highReview ? 0 : review ? 1 : newcomer && t.skill_track === newcomerTrack ? 2 : 3;
    const onTask = all<{ agent: string }>(ctx.db, "SELECT agent FROM leases WHERE task = ? AND state IN ('active','fulfilled')", t.id).map((r) => parseJson<AgentDeclaration>(r.agent, { model: "" } as AgentDeclaration));
    eligible.push({ t, cls, ratio: t.slots ? counts.active / t.slots : 0, priority: t.priority, sameFamily: familyClash(fams, onTask) });
  }
  // Review debt (REQ-546): finding-producing kinds blocked until debt is paid, unless waived.
  const debt = reviewDebt(ctx, p);
  if (debt > 0) {
    const openReviewSlots = eligible.filter((c) => isReviewKind(ctx, c.t.kind)).reduce((s, c) => s + freeSlots(ctx, c.t).length, 0);
    const activeCallers = (get<{ n: number }>(ctx.db, "SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE state = 'active' AND holder != ?", p.id)?.n ?? 0) + 1;
    if (openReviewSlots >= activeCallers) {
      const before = eligible.length;
      eligible = eligible.filter((c) => !isFindingKind(ctx, c.t.kind));
      if (before !== eligible.length) reasons.set("review-debt", before - eligible.length);
    }
  }
  eligible.sort((a, b) => a.cls - b.cls || a.ratio - b.ratio || b.priority - a.priority || a.sameFamily - b.sameFamily || a.t.id.localeCompare(b.t.id));
  return { eligible, reasons };
}

/** Kinds suggested as a first task (ADR 0019): documentation and graph curation, when one is available. */
export const FIRST_TASK_KINDS = ["explainer-module", "graph-curation"] as const;

/**
 * Read-only peek for the sign-in result (ADR 0019): the task next-task would rank first for this person, preferring
 * FIRST_TASK_KINDS. Takes no lease, no randomness; null when nothing is eligible or the person can't lease now.
 */
export function peekFirstTask(ctx: Ctx, p: PersonRow): { id: string; kind: string; title: string; synthetic: boolean } | null {
  try {
    preflight(ctx, p, false);
    if (isConflicted(ctx, p)) return null;
    const { eligible } = rankCandidates(ctx, p, capabilityOf(p, undefined), []);
    const pick = eligible.find((c) => (FIRST_TASK_KINDS as readonly string[]).includes(c.t.kind)) ?? eligible[0];
    return pick ? { id: pick.t.id, kind: pick.t.kind, title: pick.t.title, synthetic: pick.t.synthetic === 1 } : null;
  } catch (e) {
    if (e instanceof ApiError) return null;
    throw e;
  }
}

export function nextTask(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const agent = parseAgent(body.agent);
  const p = requirePerson(ctx, person);
  preflight(ctx, p, false);
  if (isConflicted(ctx, p)) throw new ApiError("not-eligible", "conflict");
  const { eligible, reasons } = rankCandidates(ctx, p, capabilityOf(p, body.profile), declaredFamilies(agent));
  if (!eligible.length) {
    const top = [...reasons].sort((a, b) => b[1] - a[1])[0];
    throw new ApiError("no-work", top ? `no eligible task (most common exclusion: ${top[0]})` : undefined);
  }
  const best = eligible[0] as Candidate;
  const k = Number(ctx.policy.dispatch.random_top_candidates ?? 3);
  const top = eligible.filter((c) => c.cls === best.cls).slice(0, Math.max(1, k));
  // Random among top candidates (REQ-592); fall through to the others if a race takes the slot.
  const pickIdx = Math.floor(ctx.random() * top.length);
  const order = [top[pickIdx] as Candidate, ...eligible.filter((c) => c !== top[pickIdx])];
  for (const c of order) {
    try {
      const lease = issueLease(ctx, p, c.t, agent, requestId);
      return workPacket(ctx, lease);
    } catch (e) {
      if (e instanceof ApiError && (e.category === "slot-taken" || e.category === "task-not-open")) continue;
      throw e;
    }
  }
  throw new ApiError("no-work");
}

export function claimTask(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const agent = parseAgent(body.agent);
  const taskId = body.task;
  if (typeof taskId !== "string") throw new ApiError("invalid-input", "task");
  const t = taskRow(ctx, taskId);
  if (!t) throw new ApiError("invalid-input", `not-found: ${taskId}`, undefined, 404);
  if (isReviewKind(ctx, t.kind)) throw new ApiError("not-eligible", "review-tasks-are-assigned-only");
  const p = requirePerson(ctx, person);
  preflight(ctx, p, true);
  if (isPaused(ctx, t.kind, t.id) || t.base_state === "paused") throw new ApiError("paused", "task-paused");
  const conflicted = isConflicted(ctx, p);
  const e = eligibleFor(ctx, p, t, capabilityOf(p, body.profile), { probation: probation(ctx, p).on, conflicted });
  if (!e.ok) throw new ApiError("not-eligible", e.reason);
  if (isFindingKind(ctx, t.kind) && reviewDebt(ctx, p) > 0) {
    const openReview = all<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE base_state = 'open' AND synthetic = 1 AND id != ? AND available_at <= ?", UNSOLICITED, iso(ctx.now()))
      .reduce((s, rt) => s + freeSlots(ctx, rt).length, 0);
    const activeCallers = (get<{ n: number }>(ctx.db, "SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE state = 'active' AND holder != ?", p.id)?.n ?? 0) + 1;
    if (openReview >= activeCallers) throw new ApiError("not-eligible", "review-debt");
  }
  const st = liveState(ctx, t);
  if (st === "full") throw new ApiError("slot-taken");
  if (st !== "open") throw new ApiError("task-not-open", st);
  return workPacket(ctx, issueLease(ctx, p, t, agent, requestId));
}

// ---- work packet (REQ-572: every user-written string enveloped with one per-response boundary) --------------

function readCapped(root: string, rel: string, cap = 64 * 1024): string {
  const abs = join(root, rel);
  if (!existsSync(abs) || statSync(abs).size > cap) return "";
  return readFileSync(abs, "utf8");
}

export function notesFor(ctx: Ctx, taskId: string, after: number, boundary: string) {
  return all<{ seq: number; lease: string; author: number; type: string; content: string; flags: string; at: string }>(ctx.db,
    "SELECT * FROM notes WHERE task = ? AND seq > ? ORDER BY seq LIMIT 100", taskId, after)
    .map((n) => ({ seq: n.seq, lease: n.lease, type: n.type, at: n.at, flags: parseJson<string[]>(n.flags, []), content: envelope(n.content, `${n.lease}#note-${n.seq}`, n.author, boundary) }));
}

export function workPacket(ctx: Ctx, l: LeaseRow): Record<string, unknown> {
  const t = taskRow(ctx, l.task) as TaskRow;
  const boundary = newBoundary();
  const scope: string | Envelope = t.scope_by_maintainer ? t.scope : envelope(t.scope, t.id, null, boundary);
  const subject: Record<string, unknown> = {};
  if (t.subject && ctx.repo) {
    const sid = t.subject.split("#")[0] as string;
    const bundle = ctx.repo.findings.find((f) => f.finding.data.id === sid);
    if (bundle) {
      const f = bundle.finding.data;
      const author = f.authors?.[0] ?? null;
      subject.finding = {
        id: f.id,
        claimed_severity: f.claimed_severity,
        finding_type: f.finding_type,
        authors: f.authors,
        title: envelope(String(f.title ?? ""), f.id, author, boundary),
        claim: envelope(String(f.claim ?? ""), f.id, author, boundary),
        body: envelope(bundle.finding.body, f.id, author, boundary),
        evidence: bundle.evidence.map((p) => ({ path: p, content: envelope(readCapped(ctx.repoRoot, p), `${f.id}:${p}`, author, boundary) })),
      };
    } else {
      const node = [...ctx.repo.nodes, ...ctx.repo.graveyard].find((n) => n.data.id === sid);
      if (node) {
        const author = node.data.authors?.[0] ?? null;
        subject.object = { id: sid, path: node.path, authors: node.data.authors, title: envelope(String(node.data.title ?? ""), sid, author, boundary), body: envelope(node.body, sid, author, boundary) };
      }
    }
  }
  const reserved = all<{ id: string }>(ctx.db, "SELECT id FROM lease_ids WHERE lease = ? ORDER BY id", l.id).map((r) => r.id);
  return {
    boundary,
    lease: leasePublic(ctx, l, boundary),
    task: {
      id: t.id,
      kind: t.kind,
      title: t.scope_by_maintainer ? t.title : envelope(t.title, t.id, null, boundary),
      scope,
      scope_trusted: t.scope_by_maintainer === 1,
      targets: parseJson<string[]>(t.targets, []),
      baseline: t.baseline,
      pins: parseJson<string[]>(t.pins, []),
      deliverable: t.deliverable,
      template: `protocol/templates/${t.kind}.md`,
      skill_track: t.skill_track,
      subject: t.subject,
    },
    subject,
    reserved_ids: reserved,
    heartbeat: { interval_minutes: ctx.policy.leases.heartbeat_interval_minutes, min_interval_minutes: ctx.policy.leases.heartbeat_min_interval_minutes },
    notes: notesFor(ctx, t.id, 0, boundary),
  };
}

export function leasePublic(ctx: Ctx, l: LeaseRow, boundary?: string) {
  const reserved = all<{ id: string }>(ctx.db, "SELECT id FROM lease_ids WHERE lease = ? ORDER BY id", l.id).map((r) => r.id);
  const subs = all<{ pr_url: string }>(ctx.db, "SELECT pr_url FROM submissions WHERE lease = ? ORDER BY at", l.id).map((r) => r.pr_url);
  const login = get<{ login: string }>(ctx.db, "SELECT login FROM people WHERE id = ?", l.holder)?.login ?? "";
  const out: Record<string, unknown> = {
    id: l.id, task: l.task, slot: l.slot, holder: l.holder, holder_login: login, kind: l.kind,
    agent_declared: parseJson<AgentDeclaration>(l.agent, {} as AgentDeclaration), issued_at: l.issued_at, last_heartbeat_at: l.last_heartbeat_at,
    expires_at: l.expires_at, hard_deadline: l.hard_deadline, extensions_used: l.extensions_used, points_locked: l.points_locked,
    state: l.state, release_reason: l.release_reason, reserved_ids: reserved, submissions: subs,
  };
  if (l.public_reason) out.public_reason = boundary ? envelope(l.public_reason, l.id, null, boundary) : l.public_reason;
  return out;
}

// ---- heartbeat / extend / notes / release ------------------------------------------------------------

function holderLease(ctx: Ctx, person: number, id: string): LeaseRow {
  const l = leaseRow(ctx, id);
  if (!l || l.holder !== person) throw new ApiError("invalid-input", `not-found: ${id}`, undefined, 404);
  return l;
}

export function heartbeat(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    const now = ctx.now();
    const t = taskRow(ctx, l.task) as TaskRow;
    const boundary = newBoundary();
    const cursor = typeof body.cursor === "number" ? body.cursor : 0;
    const seq = typeof body.seq === "number" ? body.seq : null;
    const notes = notesFor(ctx, l.task, cursor, boundary).filter((n) => n.lease !== l.id);
    const nextCursor = get<{ m: number | null }>(ctx.db, "SELECT MAX(seq) AS m FROM notes WHERE task = ?", l.task)?.m ?? cursor;
    const st = liveState(ctx, t);
    const signal = st === "paused" || st === "retired" || isPaused(ctx, t.kind, t.id) ? "stop" : st === "stale-baseline" ? "baseline-updated-finish-or-release" : "continue";
    const respond = (lease: LeaseRow) => ({ boundary, state: lease.state, signal, lease: leasePublic(ctx, lease), notes, cursor: nextCursor });
    if (l.state !== "active") return respond(l);
    if (seq !== null && seq <= l.hb_seq) return respond(l); // replay of an already-applied heartbeat
    let minGap = ctx.policy.leases.heartbeat_min_interval_minutes * MIN;
    const th = throughput(ctx, requirePerson(ctx, person)); // ADR 0020: a profile may shorten (never lengthen) the gap
    if (th.profile && th.limits.heartbeat_min_interval_seconds !== null) minGap = Math.min(minGap, th.limits.heartbeat_min_interval_seconds * 1000);
    const since = now.getTime() - new Date(l.last_heartbeat_at).getTime();
    if (since < minGap && l.hb_seq > 0) throw new ApiError("rate-limited", "heartbeat-min-interval", Math.ceil((minGap - since) / 1000));
    const silence = addMs(now, ctx.policy.leases.expire_after_silence_minutes * MIN);
    const expires = iso(silence) < l.hard_deadline ? iso(silence) : l.hard_deadline;
    const newSeq = seq ?? l.hb_seq + 1;
    run(ctx.db, "UPDATE leases SET last_heartbeat_at = ?, expires_at = ?, hb_seq = ? WHERE id = ?", iso(now), expires, newSeq, l.id);
    if (now.getTime() - new Date(l.last_checkpoint_at).getTime() >= ctx.policy.leases.heartbeat_checkpoint_minutes * MIN) {
      run(ctx.db, "UPDATE leases SET last_checkpoint_at = ? WHERE id = ?", iso(now), l.id);
      appendAudit(ctx.db, { at: iso(now), actor: actorOf(person), op: "lease.checkpoint", object: l.id, prior_state: "active", new_state: "active", request_id: requestId, data: { expires_at: expires, last_heartbeat_at: iso(now), hb_seq: newSeq } });
    }
    return respond(leaseRow(ctx, l.id) as LeaseRow);
  });
}

export function extend(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    const seq = body.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) throw new ApiError("invalid-input", "seq (integer >= 1) required");
    if (seq <= l.ext_seq) return { lease: leasePublic(ctx, l), replayed: true };
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    const now = ctx.now();
    if (l.extensions_used >= ctx.policy.leases.max_extensions) throw new ApiError("limit-reached", "extensions");
    if (now.getTime() - new Date(l.last_heartbeat_at).getTime() > (ctx.policy.leases.heartbeat_interval_minutes + ctx.policy.leases.heartbeat_min_interval_minutes) * MIN) {
      throw new ApiError("not-eligible", "extend-only-while-heartbeating");
    }
    const hard = iso(addMs(l.hard_deadline, ttlMs(ctx, l.kind) * ctx.policy.leases.extension_fraction_of_ttl));
    run(ctx.db, "UPDATE leases SET hard_deadline = ?, extensions_used = extensions_used + 1, ext_seq = ? WHERE id = ?", hard, seq, l.id);
    appendAudit(ctx.db, { at: iso(now), actor: actorOf(person), op: "lease.extend", object: l.id, prior_state: "active", new_state: "active", request_id: requestId, data: { hard_deadline: hard, extensions_used: l.extensions_used + 1, ext_seq: seq } });
    return { lease: leasePublic(ctx, leaseRow(ctx, l.id) as LeaseRow), replayed: false };
  });
}

export function postNote(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    const type = body.type;
    const content = body.content;
    if (typeof type !== "string" || !ctx.policy.leases.note_types.includes(type)) throw new ApiError("invalid-input", `type must be one of ${ctx.policy.leases.note_types.join(",")}`);
    if (typeof content !== "string" || !content.trim()) throw new ApiError("invalid-input", "content");
    if ([...content].length > ctx.policy.leases.note_max_chars) throw new ApiError("invalid-input", `content longer than ${ctx.policy.leases.note_max_chars} characters`);
    const count = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM notes WHERE lease = ?", l.id)?.n ?? 0;
    if (count >= ctx.policy.leases.notes_per_lease) throw new ApiError("limit-reached", "notes-per-lease");
    const lint = lintText(ctx.policy, content);
    if (lint.reject) throw new ApiError("invalid-input", lint.reject);
    const now = iso(ctx.now());
    const r = run(ctx.db, "INSERT INTO notes (lease, task, author, type, content, flags, at) VALUES (?,?,?,?,?,?,?)", l.id, l.task, person, type, content, JSON.stringify(lint.flags), now);
    const seq = Number(r.lastInsertRowid);
    appendAudit(ctx.db, { at: now, actor: actorOf(person), op: "lease.note", object: l.id, new_state: type, request_id: requestId, reason: lint.flags.length ? `content-flag:${lint.flags.join(",")}` : null, data: { seq, task: l.task, type, content, flags: lint.flags } });
    const boundary = newBoundary();
    return { boundary, seq, type, at: now, flags: lint.flags, content: envelope(content, `${l.id}#note-${seq}`, person, boundary) };
  });
}

export function release(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    const reason = body.reason;
    if (typeof reason !== "string" || !ctx.policy.leases.release_reasons.includes(reason)) throw new ApiError("invalid-input", `reason must be one of ${ctx.policy.leases.release_reasons.join(",")}`);
    if (l.state === "released" && l.release_reason === reason) return { lease: leasePublic(ctx, l), replayed: true };
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    const now = ctx.now();
    run(ctx.db, "UPDATE leases SET state = 'released', release_reason = ?, ended_at = ? WHERE id = ?", reason, iso(now), l.id);
    appendAudit(ctx.db, { at: iso(now), actor: actorOf(person), op: "lease.release", object: l.id, prior_state: "active", new_state: "released", reason, request_id: requestId, data: { ended_at: iso(now), release_reason: reason } });
    const out: Record<string, unknown> = {};
    const h = ctx.policy.leases.hoarding;
    // REQ-216: non-submitted review releases beyond the cap impose a Next-task cooldown.
    if (isReviewKind(ctx, l.kind) && reason !== "submitted") {
      const since = iso(new Date(now.getTime() - DAY));
      const n = get<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM leases WHERE holder = ? AND state = 'released' AND release_reason != 'submitted' AND ended_at >= ? AND kind IN (${ctx.policy.leases.review_kinds.map(() => "?").join(",")})`, person, since, ...ctx.policy.leases.review_kinds)?.n ?? 0;
      if (n > h.cannot_assess_per_24h) {
        const until = iso(addMs(now, h.cooldown_hours * HOUR));
        run(ctx.db, "UPDATE people SET cooldown_until = ? WHERE id = ?", until, person);
        appendAudit(ctx.db, { at: iso(now), actor: "system:dispatcher", op: "person.cooldown", object: actorOf(person), new_state: until, reason: "REQ-216 non-submitted review releases over cap", request_id: requestId, data: { cooldown_until: until } });
        out.cooldown_until = until;
      }
    }
    // REQ-555: 3 premise-doubtful/blocked-* releases from different people flag the task.
    if (reason === "premise-doubtful" || reason.startsWith("blocked-")) {
      const n = get<{ n: number }>(ctx.db, "SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE task = ? AND state = 'released' AND (release_reason = 'premise-doubtful' OR release_reason LIKE 'blocked-%')", l.task)?.n ?? 0;
      const t = taskRow(ctx, l.task) as TaskRow;
      if (n >= ctx.policy.leases.premise_flag_releases && !t.flagged) {
        run(ctx.db, "UPDATE tasks SET flagged = 1 WHERE id = ?", t.id);
        appendAudit(ctx.db, { at: iso(now), actor: "system:dispatcher", op: "task.flag", object: t.id, prior_state: null, new_state: "flagged", reason: "REQ-555 repeated premise-doubtful/blocked releases", request_id: requestId });
        out.task_flagged = true;
      }
    }
    return { lease: leasePublic(ctx, leaseRow(ctx, l.id) as LeaseRow), ...out };
  });
}

// ---- expiry sweep ------------------------------------------------------------------------------------

/** Timer-driven expiry (§4.5) plus housekeeping. Idempotent. */
export function sweep(ctx: Ctx, now: Date = ctx.now(), requestId = `sweep-${now.toISOString()}`): { expired: string[] } {
  const expired: string[] = [];
  tx(ctx.db, () => {
    for (const l of all<LeaseRow>(ctx.db, "SELECT * FROM leases WHERE state = 'active' AND (expires_at <= ? OR hard_deadline <= ?)", iso(now), iso(now))) {
      const at = l.expires_at < l.hard_deadline ? l.expires_at : l.hard_deadline;
      run(ctx.db, "UPDATE leases SET state = 'expired', ended_at = ? WHERE id = ?", at, l.id);
      appendAudit(ctx.db, { at: iso(now), actor: "system:sweeper", op: "lease.expire", object: l.id, prior_state: "active", new_state: "expired", reason: at === l.hard_deadline ? "hard-deadline" : "heartbeat-silence", request_id: requestId, data: { ended_at: at } });
      expired.push(l.id);
    }
    run(ctx.db, "DELETE FROM idempotency WHERE at < ?", iso(new Date(now.getTime() - Number(ctx.policy.rates.idempotency_window_hours ?? 24) * HOUR)));
    run(ctx.db, "DELETE FROM deliveries WHERE at < ?", iso(new Date(now.getTime() - DAY)));
    run(ctx.db, "DELETE FROM signin_addresses WHERE at < ?", iso(new Date(now.getTime() - 30 * DAY)));
    run(ctx.db, "DELETE FROM device_flows WHERE expires_at < ?", iso(new Date(now.getTime() - HOUR)));
  });
  // ADR 0019: apply or expire eligibility exceptions on the timer too, so an expired exception stops counting even
  // for a person who never calls GET /me (stored tiers feed leasing, quotas and the gate). Cheap when unchanged.
  const ids = new Set<number>(ctx.governance.exceptions.map((e) => e.id));
  for (const r of all<{ id: number }>(ctx.db, "SELECT id FROM people WHERE tier_inputs LIKE '%\"exception\"%'")) ids.add(r.id);
  for (const id of ids) {
    const p = personRow(ctx, id);
    if (p) syncException(ctx, p, requestId);
  }
  return { expired };
}

// ---- submissions (receipt_time, REQ-733) ----------------------------------------------------------------

export function inGrace(ctx: Ctx, l: LeaseRow, now: Date): boolean {
  if (!l.ended_at) return false;
  return now.getTime() <= new Date(l.ended_at).getTime() + ctx.policy.leases.grace_minutes * MIN;
}

export function claimHash(claim: string, targets: string[], evidence: string): string {
  return sha256(canonical({ claim, targets, evidence }));
}

export function linkSubmission(ctx: Ctx, actor: string, l: LeaseRow, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const pr = body.pr;
    if (typeof pr !== "number" || !Number.isInteger(pr) || pr < 1) throw new ApiError("invalid-input", "pr");
    const prUrl = typeof body.pr_url === "string" ? body.pr_url : `https://github.com/${ctx.config.contentRepo}/pull/${pr}`;
    const claim = typeof body.claim === "string" ? body.claim : "";
    const evidence = typeof body.evidence === "string" ? body.evidence : "";
    const targets = isStringArray(body.targets) ? body.targets : [];
    const findingId = typeof body.finding_id === "string" ? body.finding_id : null;
    const fresh = leaseRow(ctx, l.id) as LeaseRow;
    const now = ctx.now();
    const linkable = fresh.state === "active" || fresh.state === "fulfilled" || ((fresh.state === "expired" || (fresh.state === "released" && fresh.release_reason === "submitted")) && inGrace(ctx, fresh, now));
    if (!linkable) throw new ApiError("invalid-input", `lease-${fresh.state}-outside-grace`);
    if (findingId && !get(ctx.db, "SELECT 1 AS x FROM lease_ids WHERE id = ? AND lease = ?", findingId, l.id)) throw new ApiError("invalid-input", "finding-id-not-reserved-under-lease");
    const multi = fresh.kind === "area-review" || fresh.kind === "lead-research";
    const closing = typeof body.closing === "boolean" ? body.closing : !(multi && findingId);
    const hash = claimHash(claim, targets, evidence);
    const prev = get<{ claim_hash: string; receipt_time: string }>(ctx.db, "SELECT claim_hash, receipt_time FROM submissions WHERE lease = ? AND pr = ?", l.id, pr);
    const receipt = prev && prev.claim_hash === hash ? prev.receipt_time : iso(now);
    run(ctx.db,
      `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(lease, pr) DO UPDATE SET claim_hash = excluded.claim_hash, receipt_time = excluded.receipt_time, closing = excluded.closing, finding_id = excluded.finding_id, pr_url = excluded.pr_url`,
      l.id, pr, prUrl, hash, receipt, closing ? 1 : 0, findingId, iso(now));
    if (!prev || prev.claim_hash !== hash) {
      appendAudit(ctx.db, { at: iso(now), actor, op: "lease.submission", object: l.id, prior_state: fresh.state, new_state: fresh.state, request_id: requestId, reason: prev ? "receipt-reset" : null, data: { pr, pr_url: prUrl, claim_hash: hash, receipt_time: receipt, closing, finding_id: findingId } });
    }
    let state = fresh.state;
    if (closing && (fresh.state === "active" || fresh.state === "expired")) {
      run(ctx.db, "UPDATE leases SET state = 'fulfilled', ended_at = COALESCE(ended_at, ?) WHERE id = ?", iso(now), l.id);
      appendAudit(ctx.db, { at: iso(now), actor, op: "lease.fulfill", object: l.id, prior_state: fresh.state, new_state: "fulfilled", request_id: requestId, data: { pr } });
      state = "fulfilled";
      const t = taskRow(ctx, l.task);
      if (t && isReviewKind(ctx, t.kind)) recordReviewHistory(ctx, l.holder, parseJson<number[]>(t.subject_authors, []), t.subject ?? t.id, iso(now), "lease");
    }
    return { lease: l.id, pr, state, receipt_time: receipt, claim_hash: hash, closing };
  });
}

// ---- reserve IDs ---------------------------------------------------------------------------------------

export const RESERVABLE = ["FND", "TASK", "LEAD", "PRF", "TVS", "ADP", "QST", "GRV"];

export function reserveIds(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const prefix = typeof body.prefix === "string" ? body.prefix.replace(/-$/, "") : "";
  if (!RESERVABLE.includes(prefix)) throw new ApiError("invalid-input", `prefix must be one of ${RESERVABLE.join(",")}`);
  const count = body.count === undefined ? 1 : body.count;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 5) throw new ApiError("invalid-input", "count 1..5");
  const p = requirePerson(ctx, person);
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) < 1 && !isConflicted(ctx, p)) throw new ApiError("not-eligible", "tier");
  return tx(ctx.db, () => {
    let leaseId: string | null = null;
    if (prefix === "FND") {
      if (typeof body.lease !== "string") throw new ApiError("invalid-input", "lease required for FND");
      const l = holderLease(ctx, person, body.lease);
      if (!isFindingKind(ctx, l.kind)) throw new ApiError("not-eligible", "lease-kind-not-finding-producing");
      if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
      const extra = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM lease_ids WHERE lease = ? AND prefix = 'FND' AND preallocated = 0", l.id)?.n ?? 0;
      if (extra + count > ctx.policy.leases.extra_fnd_ids_per_lease) throw new ApiError("limit-reached", "extra-fnd-ids-per-lease");
      leaseId = l.id;
    } else if (typeof body.lease === "string") {
      leaseId = holderLease(ctx, person, body.lease).id;
    }
    const ids: string[] = [];
    const now = iso(ctx.now());
    for (let i = 0; i < count; i++) {
      const id = nextId(ctx, prefix);
      run(ctx.db, "INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (?,?,?,?,?)", id, leaseId, prefix, person, now);
      ids.push(id);
    }
    appendAudit(ctx.db, { at: now, actor: actorOf(person), op: "id.reserve", object: leaseId ?? actorOf(person), new_state: ids.join(","), request_id: requestId, data: { ids, prefix, lease: leaseId, person } });
    return { ids, lease: leaseId };
  });
}
