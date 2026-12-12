// Task import from the repo (REQ-301) and synthesis of review slots / unsolicited-finding (REQ-301, REQ-591).
import { designationLookup, enqueueFromImport } from "./autoreview.ts";
import { settleLedger } from "./settle.ts";
import {
  FOLLOW_UP_SUBJECT_PREFIX, autoTaskFollowUps, deriveFinding, deriveFollowUps, deriveNodeStatus, followUpPolicy, loadGovernance, loadRepo, type DeriveContext, type RepoContent, type Severity, type Tier,
} from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { all, get, run, tx } from "./db.ts";
import { isBadge, isConflicted, isImplementerId, personRow, refreshTier } from "./people.ts";
import { MIN, addMs, formatId, iso, parseIdNumber, parseJson } from "./util.ts";

export interface TaskRow {
  id: string;
  kind: string;
  title: string;
  scope: string;
  scope_by_maintainer: number;
  targets: string;
  baseline: string;
  pins: string;
  skill_track: string;
  min_tier: string;
  tools: string;
  slots: number;
  badge_slots: number;
  priority: number;
  points_basis: string;
  deliverable: string;
  base_state: string;
  synthetic: number;
  subject: string | null;
  subject_round: number | null;
  subject_authors: string;
  subject_severity: string | null;
  available_at: string;
  flagged: number;
  path: string | null;
  imported_at: string;
}

export const UNSOLICITED = "unsolicited-finding";
/** Slots value meaning "unbounded" (unsolicited-finding). */
export const UNBOUNDED = 0;

export function taskRow(ctx: Ctx, id: string): TaskRow | undefined {
  return get<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE id = ?", id);
}

export interface SlotCounts {
  active: number;
  fulfilled: number;
}

export function slotCounts(ctx: Ctx, taskId: string): SlotCounts {
  const r = get<{ a: number; f: number }>(ctx.db,
    "SELECT SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) AS a, SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f FROM leases WHERE task = ?", taskId);
  return { active: r?.a ?? 0, fulfilled: r?.f ?? 0 };
}

/** Live task state (§4.1): stored base state plus automatic open/full/awaiting-outcome moves. */
export function liveState(ctx: Ctx, t: Pick<TaskRow, "id" | "base_state" | "slots">, counts = slotCounts(ctx, t.id)): string {
  if (t.base_state !== "open") return t.base_state;
  if (t.slots === UNBOUNDED) return "open";
  if (counts.fulfilled >= t.slots) return "awaiting-outcome";
  if (counts.active + counts.fulfilled >= t.slots) return "full";
  return "open";
}

export function nextId(ctx: Ctx, prefix: string): string {
  const row = get<{ next: number }>(ctx.db, "SELECT next FROM counters WHERE prefix = ?", prefix);
  const n = row?.next ?? 1;
  run(ctx.db, "INSERT INTO counters (prefix, next) VALUES (?, ?) ON CONFLICT(prefix) DO UPDATE SET next = excluded.next", prefix, n + 1);
  return formatId(prefix, n);
}

export function bumpCounter(ctx: Ctx, prefix: string, used: number): void {
  const row = get<{ next: number }>(ctx.db, "SELECT next FROM counters WHERE prefix = ?", prefix);
  if (!row) run(ctx.db, "INSERT INTO counters (prefix, next) VALUES (?, ?)", prefix, used + 1);
  else if (row.next <= used) run(ctx.db, "UPDATE counters SET next = ? WHERE prefix = ?", used + 1, prefix);
}

function seedCounters(ctx: Ctx, repo: RepoContent): void {
  const ids: string[] = [
    ...repo.tasks.map((t) => t.data.id),
    ...repo.findings.flatMap((f) => [f.finding.data.id, ...f.reviews.map((r) => r.data.id), ...f.decisions.map((d) => d.data.id)]),
    ...repo.reviews.map((r) => r.data.id),
    ...repo.decisions.map((d) => d.data.id),
    ...repo.leads.map((l) => l.data.id),
    ...repo.graveyard.map((g) => g.data.id),
    ...repo.nodes.map((n) => n.data.id),
  ];
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const n = parseIdNumber(id);
    if (n !== null) bumpCounter(ctx, id.split("-")[0] as string, n);
  }
}

export function deriveCtx(ctx: Ctx): DeriveContext {
  return {
    policy: ctx.policy,
    now: ctx.now(),
    people: (id: number) => {
      const p = get<{ tier: string }>(ctx.db, "SELECT tier FROM people WHERE id = ?", id);
      const row = personRow(ctx, id);
      return { tier: (p?.tier ?? "T1") as Tier, badge: isBadge(ctx, id), conflicted: row ? isConflicted(ctx, row) : isImplementerId(ctx, id) };
    },
    designation: designationLookup(ctx),
    activeReviewLeases: (fid: string) =>
      get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE t.subject = ? AND l.state = 'active'", fid)?.n ?? 0,
  };
}

const TRACK_BY_NODE: Record<string, string> = { PRF: "formal-methods", TVS: "engineering", ADP: "engineering", EXP: "writing" };

export interface SynthSpec {
  /** Rebuild only: restore this exact task ID (and availability) instead of drawing the next one. */
  restore?: { id: string; available_at: string };
  kind: string;
  subject: string;
  round: number;
  title: string;
  slots: number;
  badgeSlots: number;
  minTier: Tier;
  track: string;
  authors: number[];
  severity: string | null;
  targets: string[];
  baseline: string;
  /** ADR 0033 follow-up tasks: their own scope and deliverable text (review tasks use the defaults). */
  scope?: string;
  deliverable?: string;
}

export function ensureSynthetic(ctx: Ctx, spec: SynthSpec, requestId: string, actor: string): boolean {
  const existing = get<{ id: string; slots: number; badge_slots: number; base_state: string; subject_authors: string }>(ctx.db, "SELECT id, slots, badge_slots, base_state, subject_authors FROM tasks WHERE synthetic = 1 AND kind = ? AND subject = ? AND subject_round = ?", spec.kind, spec.subject, spec.round);
  if (existing) {
    // A subject can gain authors after its task was made: a graph-curation PR adds its curator to the node's authors.
    // Keep the stored list current so the own-work check (eligibleFor, protocol 7.1) sees them. Never drop an author:
    // whoever was an author once stays excluded from reviewing it.
    const stored = parseJson<number[]>(existing.subject_authors, []);
    const added = spec.authors.filter((a) => !stored.includes(a));
    if (added.length > 0) {
      const authors = [...stored, ...added];
      run(ctx.db, "UPDATE tasks SET subject_authors = ? WHERE id = ?", JSON.stringify(authors), existing.id);
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.authors", object: existing.id, request_id: requestId, reason: "subject authors changed", data: { added, subject_authors: authors } });
    }
    // Policy changes (ADR 0032) reach open tasks: more slots (never fewer) and badge reservations dropped.
    if (existing.base_state === "open" && (existing.slots < spec.slots || existing.badge_slots > spec.badgeSlots)) {
      run(ctx.db, "UPDATE tasks SET slots = ?, badge_slots = ? WHERE id = ?", Math.max(existing.slots, spec.slots), Math.min(existing.badge_slots, spec.badgeSlots), existing.id);
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.reslot", object: existing.id, prior_state: "open", new_state: "open", request_id: requestId, reason: "policy", data: { slots: Math.max(existing.slots, spec.slots), badge_slots: Math.min(existing.badge_slots, spec.badgeSlots) } });
    }
    return false;
  }
  const now = ctx.now();
  const merged = get<{ merged_at: string }>(ctx.db, "SELECT merged_at FROM merges WHERE subject = ?", spec.subject.split("#")[0] as string)?.merged_at;
  const [jlo, jhi] = ctx.policy.quorum.review_slot_jitter_minutes;
  const jitter = (jlo + ctx.random() * (jhi - jlo)) * MIN;
  const base = merged ? new Date(merged) : now;
  const available = spec.restore?.available_at ?? iso(addMs(base, jitter));
  const id = spec.restore?.id ?? nextId(ctx, "TASK");
  if (spec.restore) bumpCounter(ctx, "TASK", parseIdNumber(id) ?? 0);
  const scope = spec.scope ?? `Assigned ${spec.kind} of ${spec.subject} (review round ${spec.round}). Follow protocol/templates/${spec.kind}.md.`;
  run(ctx.db,
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority,
      points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
     VALUES (?,?,?,?,1,?,?, '[]', ?, ?, '[]', ?, ?, 0, 'by-outcome', ?, 'open', 1, ?, ?, ?, ?, ?, ?)`,
    id, spec.kind, spec.title, scope, JSON.stringify(spec.targets), spec.baseline, spec.track, spec.minTier, spec.slots, spec.badgeSlots,
    spec.deliverable ?? (spec.kind === "finding-review" ? "One review file: findings/<FND>/reviews/<REV>.md" : "One review file: reviews/<REV>.md"),
    spec.subject, spec.round, JSON.stringify(spec.authors), spec.severity, available, iso(now));
  appendAudit(ctx.db, {
    at: iso(now), actor, op: "task.synthesize", object: id, prior_state: null, new_state: "open", request_id: requestId,
    reason: `${spec.kind} for ${spec.subject} round ${spec.round}`, data: { kind: spec.kind, subject: spec.subject, round: spec.round, slots: spec.slots, available_at: available },
  });
  return true;
}

export interface ImportResult {
  imported: number;
  changed: number;
  retired: number;
  ledger_posted: number;
  synthesized: number;
}

/** Import task definitions and synthesize review slots from a checkout of `main`. */
export function importRepo(ctx: Ctx, requestId: string, actor = "system:import", repo: RepoContent = loadRepo(ctx.repoRoot)): ImportResult {
  ctx.governance = loadGovernance(ctx.repoRoot);
  ctx.repo = repo;
  const res: ImportResult = { imported: 0, changed: 0, retired: 0, synthesized: 0, ledger_posted: 0 };
  const now = iso(ctx.now());
  const pinIds = new Set(repo.pins.map((p) => p.data.id));
  tx(ctx.db, () => {
    seedCounters(ctx, repo);
    const seen = new Set<string>();
    for (const f of repo.tasks) {
      const d = f.data;
      seen.add(d.id);
      const cited = (d.pins ?? []).map((p) => p.pin);
      const stale = (d.baseline !== undefined && d.baseline !== repo.baselineCurrent) || cited.some((p) => !pinIds.has(p));
      const prev = taskRow(ctx, d.id);
      let base = d.retired ? "retired" : d.paused ? "paused" : stale ? "stale-baseline" : "open";
      if (base === "open" && prev?.base_state === "done") base = "done";
      const fields = [
        d.kind, d.title, d.scope, d.scope_author_maintainer ? 1 : 0, JSON.stringify(d.targets ?? []), d.baseline ?? repo.baselineCurrent,
        JSON.stringify(cited), d.skill_track, d.min_tier, JSON.stringify(d.tools_needed ?? []), d.slots, d.priority ?? 0,
        String(d.points_basis), d.deliverable ?? "", base, f.path, now,
      ] as const;
      if (!prev) {
        run(ctx.db,
          `INSERT INTO tasks (kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, priority, points_basis,
            deliverable, base_state, path, imported_at, id, available_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ...fields, d.id, now);
        appendAudit(ctx.db, { at: now, actor, op: "task.import", object: d.id, prior_state: null, new_state: base, request_id: requestId, data: { kind: d.kind, slots: d.slots, path: f.path } });
        res.imported++;
      } else {
        run(ctx.db,
          `UPDATE tasks SET kind=?, title=?, scope=?, scope_by_maintainer=?, targets=?, baseline=?, pins=?, skill_track=?, min_tier=?, tools=?, slots=?,
            priority=?, points_basis=?, deliverable=?, base_state=?, path=?, imported_at=? WHERE id = ?`,
          ...fields, d.id);
        if (prev.base_state !== base) {
          appendAudit(ctx.db, { at: now, actor, op: "task.state", object: d.id, prior_state: prev.base_state, new_state: base, request_id: requestId, reason: "reimport" });
          res.changed++;
        }
      }
    }
    for (const t of all<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE synthetic = 0 AND base_state != 'retired'")) {
      if (seen.has(t.id)) continue;
      run(ctx.db, "UPDATE tasks SET base_state = 'retired' WHERE id = ?", t.id);
      appendAudit(ctx.db, { at: now, actor, op: "task.state", object: t.id, prior_state: t.base_state, new_state: "retired", request_id: requestId, reason: "removed-from-main" });
      res.retired++;
    }
    // Standing unsolicited-finding task (REQ-204, REQ-301).
    if (!taskRow(ctx, UNSOLICITED)) {
      run(ctx.db,
        `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, points_basis, deliverable, base_state, synthetic, available_at, imported_at)
         VALUES (?, ?, 'Unsolicited finding', 'Submit one out-of-band finding under a short lease.', 1, 'general', 'T1', ?, 'by-outcome', 'findings/<FND>/finding.md', 'open', 1, ?, ?)`,
        UNSOLICITED, UNSOLICITED, UNBOUNDED, now, now);
      appendAudit(ctx.db, { at: now, actor, op: "task.synthesize", object: UNSOLICITED, new_state: "open", request_id: requestId });
    }
    res.synthesized += synthesize(ctx, repo, requestId, actor);
  });
  res.ledger_posted = settleLedger(ctx, repo, requestId);
  if (ctx.autoReview) tx(ctx.db, () => enqueueFromImport(ctx, repo, requestId));
  tx(ctx.db, () => refreshAllTiers(ctx, requestId));
  return res;
}

/** Badge slot reservation only at the listed severities (ADR 0032; default: badge_required_at). */
function badgeSlotAt(q: Ctx["policy"]["quorum"], sev: string): boolean {
  const list = (q as { badge_slot_severities?: string[] }).badge_slot_severities ?? q.badge_required_at;
  return list.includes(sev);
}

function synthesize(ctx: Ctx, repo: RepoContent, requestId: string, actor: string): number {
  let n = 0;
  const dctx = deriveCtx(ctx);
  const q = ctx.policy.quorum;
  for (const b of repo.findings) {
    const f = b.finding.data;
    for (const r of b.reviews) recordReviewHistory(ctx, r.data.authors?.[0], f.authors ?? [], f.id, r.data.created, "repo");
    const out = deriveFinding(b, dctx);
    markMatched(ctx, f.id, out.state === "accepted" ? "support" : out.state === "refuted" ? "refute" : out.state === "duplicate" ? "duplicate" : null,
      out.reviews.filter((r) => r.counted).map((r) => ({ reviewer: r.reviewer, verdict: r.verdict })));
    const sev = f.claimed_severity as Severity;
    if (out.state === "in-review" || out.state === "reopened") {
      n += ensureSynthetic(ctx, {
        kind: "finding-review", subject: f.id, round: out.review_round, title: `Review ${f.id} (round ${out.review_round})`,
        slots: (q.quorum[sev] ?? 2) + q.spare_review_slots, badgeSlots: badgeSlotAt(q, sev) ? 1 : 0,
        minTier: sev === "informational" || sev === "low" ? "T1" : "T2", track: "general", authors: f.authors ?? [], severity: sev,
        targets: [f.id], baseline: f.baseline ?? repo.baselineCurrent,
      }, requestId, actor) ? 1 : 0;
    } else if (out.state === "escalated-review" || out.state === "contested") {
      n += ensureSynthetic(ctx, {
        kind: "finding-review", subject: `${f.id}#escalation`, round: out.review_round, title: `Escalation review ${f.id} (round ${out.review_round})`,
        slots: q.escalation.extra_slots, badgeSlots: 0, minTier: q.escalation.slot_min_tier as Tier, track: "general",
        authors: f.authors ?? [], severity: sev, targets: [f.id], baseline: f.baseline ?? repo.baselineCurrent,
      }, requestId, actor) ? 1 : 0;
    } else {
      // Decided: close open synthetic review tasks for this subject.
      run(ctx.db, "UPDATE tasks SET base_state = 'done' WHERE synthetic = 1 AND subject LIKE ? AND base_state = 'open'", `${f.id}%`);
    }
  }
  const nodeReviews = repo.reviews;
  for (const r of nodeReviews) {
    const subj = repo.nodes.find((x) => x.data.id === r.data.subject) ?? repo.graveyard.find((x) => x.data.id === r.data.subject);
    recordReviewHistory(ctx, r.data.authors?.[0], subj?.data.authors ?? [], r.data.subject, r.data.created, "repo");
  }
  for (const node of repo.nodes) {
    const id = node.data.id;
    if (typeof id !== "string") continue;
    const status = deriveNodeStatus(node, nodeReviews.filter((r) => r.data.subject === id), dctx);
    markMatched(ctx, id, status === "accepted" ? "support" : status === "rejected" ? "refute" : null,
      nodeReviews.filter((r) => r.data.subject === id && typeof r.data.authors?.[0] === "number").map((r) => ({ reviewer: r.data.authors?.[0] as number, verdict: r.data.verdict })));
    if (status !== "draft") continue;
    const prefix = id.split("-")[0] as string;
    const isProof = prefix === "PRF";
    n += ensureSynthetic(ctx, {
      kind: isProof ? "statement-check" : "object-review", subject: id, round: 1, title: `${isProof ? "Statement check" : "Object review"} of ${id}`,
      slots: (isProof ? (q.quorum.medium ?? 3) : q.curated_node.accept_supporting) + q.spare_review_slots, badgeSlots: isProof && badgeSlotAt(q, "medium") ? 1 : 0,
      minTier: isProof ? "T2" : "T1", track: TRACK_BY_NODE[prefix] ?? "general", authors: node.data.authors ?? [], severity: null,
      targets: [id], baseline: node.data.baseline ?? repo.baselineCurrent,
    }, requestId, actor) ? 1 : 0;
  }
  for (const g of repo.graveyard) {
    if (g.data.kind !== "failed-refutation" && g.data.kind !== "null-result") continue;
    const reviews = nodeReviews.filter((r) => r.data.subject === g.data.id);
    if (reviews.length >= (q.deliverables.object_reviews_required as number ?? 2)) continue;
    n += ensureSynthetic(ctx, {
      kind: "object-review", subject: g.data.id, round: 1, title: `Object review of ${g.data.id}`, slots: (q.deliverables.object_reviews_required as number) ?? 2,
      badgeSlots: 0, minTier: "T1", track: "general", authors: g.data.authors ?? [], severity: null, targets: [g.data.id], baseline: repo.baselineCurrent,
    }, requestId, actor) ? 1 : 0;
  }
  n += synthesizeFollowUps(ctx, repo, requestId, actor);
  return n;
}

/**
 * ADR 0033: every open follow-up (proposed, not promoted, deduped, rate-limited by `autoTaskFollowUps`) becomes a
 * synthetic lead-research task whose subject is the derived lead ID. `subject_authors` holds the askers, who cannot
 * claim it (`independence:own-question` in eligibleFor). Promoted or vanished follow-ups close their open task.
 */
function synthesizeFollowUps(ctx: Ctx, repo: RepoContent, requestId: string, actor: string): number {
  const pol = followUpPolicy(ctx.policy);
  const all_ = deriveFollowUps(repo);
  const want = autoTaskFollowUps(all_, pol);
  const keep = new Set(want.map((d) => d.id));
  let n = 0;
  for (const d of want) {
    n += ensureSynthetic(ctx, {
      kind: "lead-research", subject: d.id, round: 1, title: `Follow-up: ${d.title}`.slice(0, 200), slots: pol.auto_task_slots, badgeSlots: 0,
      minTier: "T1", track: "general", authors: d.credited, severity: d.severity_guess, targets: d.targets, baseline: repo.baselineCurrent,
      scope: `Research the follow-up question ${d.id} (raised in ${d.source}; text on /questions/ and in the MCP list_follow_ups tool, untrusted contributor data). Follow protocol/templates/lead-research.md. The asker cannot claim this task.`,
      deliverable: "A finding (findings/<FND>/finding.md) or a null result (graveyard/GRV-<id>.md) answering the question",
    }, requestId, actor) ? 1 : 0;
  }
  for (const t of all<{ id: string; subject: string }>(ctx.db, "SELECT id, subject FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject LIKE ? AND base_state = 'open'", `${FOLLOW_UP_SUBJECT_PREFIX}%`)) {
    if (keep.has(t.subject)) continue;
    run(ctx.db, "UPDATE tasks SET base_state = 'done' WHERE id = ?", t.id);
    appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason: "follow-up-promoted-or-removed" });
  }
  return n;
}

const SUPPORT_V = new Set(["valid", "valid-narrower"]);
const REFUTE_V = new Set(["invalid", "not-reproducible", "out-of-scope"]);

/**
 * Matched reviews from the decided outcome, on every import (ADR 0032). Before this, matched was only ever set by a
 * `review.result` event that nothing sent, so matched_reviews stayed 0 and T3 was unreachable. A review matches when
 * its verdict points the same way as the outcome. An explicit review.result (matched already set) is never overridden.
 */
export function markMatched(ctx: Ctx, subject: string, side: "support" | "refute" | "duplicate" | null, reviews: { reviewer: number; verdict: string | undefined }[]): void {
  if (!side) return;
  for (const r of reviews) {
    const v = String(r.verdict ?? "");
    const m = side === "support" ? SUPPORT_V.has(v) : side === "refute" ? REFUTE_V.has(v) : v === "duplicate-of";
    run(ctx.db, "UPDATE review_history SET matched = ? WHERE reviewer = ? AND subject = ? AND matched IS NULL", m ? 1 : 0, r.reviewer, subject);
  }
}

/** Re-check every person's tier after an import (ADR 0032): outcomes count as soon as they are derived. */
export function refreshAllTiers(ctx: Ctx, requestId: string): number {
  let changed = 0;
  for (const r of all<{ id: number }>(ctx.db, "SELECT id FROM people")) {
    const t = refreshTier(ctx, r.id, undefined, requestId);
    if (t.prior !== t.tier) {
      changed++;
      appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system:tier", op: "person.tier", object: `u${r.id}`, prior_state: t.prior, new_state: t.tier, reason: "import", request_id: requestId, data: { inputs: t.inputs } });
    }
  }
  return changed;
}

export function recordReviewHistory(ctx: Ctx, reviewer: number | undefined, authors: number[], subject: string, at: string, source: string, matched: number | null = null): void {
  if (typeof reviewer !== "number") return;
  for (const a of authors) {
    if (a === reviewer) continue;
    run(ctx.db, "INSERT OR IGNORE INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?,?,?,?,?,?)", reviewer, a, subject, at, matched, source);
  }
}

export function taskPublic(ctx: Ctx, t: TaskRow) {
  const counts = slotCounts(ctx, t.id);
  const holders = all<{ holder: number; id: string; login: string | null }>(ctx.db,
    "SELECT l.holder, l.id, p.login FROM leases l LEFT JOIN people p ON p.id = l.holder WHERE l.task = ? AND l.state = 'active' ORDER BY l.slot", t.id);
  return {
    id: t.id,
    kind: t.kind,
    title: t.title,
    state: liveState(ctx, t, counts),
    slots: t.slots,
    active: counts.active,
    fulfilled: counts.fulfilled,
    holders: holders.map((h) => ({ id: h.holder, login: h.login ?? "", lease: h.id })),
    flagged: t.flagged === 1,
    skill_track: t.skill_track,
    min_tier: t.min_tier,
    tools_needed: parseJson<string[]>(t.tools, []),
    priority: t.priority,
    points_basis: t.points_basis,
    targets: parseJson<string[]>(t.targets, []),
    baseline: t.baseline,
    synthetic: t.synthetic === 1,
    subject: t.subject,
    available_at: t.available_at,
    path: t.path,
  };
}
