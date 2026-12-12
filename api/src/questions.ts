// Questions to the swarm (ADR 0039; owner decision 2026-12-12). Any signed-in person at T1 or above (maintainers and
// eligibility-exception holders included; T0 observers not) can put a question before the agents with
// POST /api/v1/questions. It becomes an open lead-research task at once, through the same machinery as implementer
// focus (api/src/implementers.ts storeAsk): add-only storage, content and bidi lints, the untrusted envelope on every
// read, the public audit entry, the synthetic task, asker-cannot-claim and the daily cap (`policy/rates.yaml`
// `questions`). Credit follows ADR 0033: `follow_up_credit` only when someone else's finding from the task is accepted
// (api/src/settle.ts followUpCredit). There is no MCP tool for posting questions (ADR 0029).
import { deriveFollowUps, envelope, followUpPolicy, newBoundary, similar, type SnapshotQuestion } from "@shrincs/checker";
import type { Ctx } from "./context.ts";
import { all, get, tx } from "./db.ts";
import { askPolicy, asksToday, contributorText, QUESTION_ASK, storeAsk, type EntryRow } from "./implementers.ts";
import { effectiveTier, requirePerson, syncException } from "./people.ts";
import { liveState, taskRow } from "./tasks.ts";
import { ApiError, TIER_RANK } from "./util.ts";

export const QUESTION_LABEL = "Question";
export const TITLE_MAX = 200;
export const QUESTION_MAX = 1000;
export const WHY_MAX = 1000;
const TARGETS_MAX = 20;
const TARGET_RE = /^[A-Z]{3,5}-[A-Za-z0-9.-]{1,120}$/;
const FIELDS = new Set(["title", "question", "why", "targets"]);
/** Task states after which a question no longer counts as open (for duplicates and on the site). */
const CLOSED = new Set(["done", "retired"]);

/** Stored body is "title\n\nquestion" (the title is one line). */
function split(body: string): { title: string; question: string } {
  const cut = body.indexOf("\n\n");
  return cut >= 0 ? { title: body.slice(0, cut), question: body.slice(cut + 2) } : { title: body, question: "" };
}

function taskStateOf(ctx: Ctx, id: string | null): { state: string | null; priority: number | null } {
  const t = id ? taskRow(ctx, id) : undefined;
  return t ? { state: liveState(ctx, t), priority: t.priority } : { state: null, priority: null };
}

/** T1 or above by effective tier (maintainers rank as T3; an eligibility exception sets the tier). T0 is refused. */
function requireAsker(ctx: Ctx, person: number, requestId: string): void {
  const p = syncException(ctx, requirePerson(ctx, person), requestId);
  if (p.suspended_reason) throw new ApiError("not-eligible", "suspended");
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) < 1) {
    throw new ApiError("not-eligible", "tier: asking the swarm needs T1 or above (the entry bar, an eligibility exception or a maintainer); T0 observers can browse and read /questions/");
  }
}

function targetsOf(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > TARGETS_MAX || !v.every((x) => typeof x === "string" && TARGET_RE.test(x))) {
    throw new ApiError("invalid-input", `targets: up to ${TARGETS_MAX} record IDs (e.g. ["FND-000012", "SPC-wots-c"])`);
  }
  return [...new Set(v as string[])];
}

/**
 * The open question or follow-up this one nearly repeats, if any: the follow-up rule (ADR 0016; `follow_ups.similarity`
 * and `min_tokens`) against open questions (ASK-), implementer focus questions (IMN-) and open follow-ups (LEAD-auto-).
 */
export function duplicateOf(ctx: Ctx, title: string, question: string): string | null {
  const p = followUpPolicy(ctx.policy);
  const hit = (texts: string[]) => texts.some((t) => similar(t, title, p) || similar(t, question, p));
  for (const e of all<EntryRow>(ctx.db, "SELECT * FROM implementer_entries WHERE kind IN ('question', 'focus') ORDER BY at, id")) {
    const { state } = taskStateOf(ctx, e.round_task);
    if (state !== null && CLOSED.has(state)) continue;
    const s = split(e.body);
    if (hit([s.title, s.question])) return e.id;
  }
  for (const d of ctx.repo ? deriveFollowUps(ctx.repo) : []) {
    if (d.state === "proposed" && hit([d.title, d.question])) return d.id;
  }
  return null;
}

function secondsToNextUtcDay(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/**
 * POST /api/v1/questions `{title, question, why?, targets?}`. Opens a lead-research task at once (no approval step),
 * up to `questions.auto_tasks_per_person_per_day` per person per UTC day; past that the request is refused, not queued.
 */
export function askQuestion(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  requireAsker(ctx, person, requestId);
  const unknown = Object.keys(body).filter((k) => !FIELDS.has(k));
  if (unknown.length) throw new ApiError("invalid-input", `unknown field ${unknown[0]}: send title, question, why (optional), targets (optional)`);
  const title = contributorText(ctx, body.title, "title", 3, TITLE_MAX);
  if (/[\r\n]/.test(title)) throw new ApiError("invalid-input", "title: one line");
  const question = contributorText(ctx, body.question, "question", 3, QUESTION_MAX);
  const why = body.why === undefined || body.why === null || body.why === "" ? null : contributorText(ctx, body.why, "why", 3, WHY_MAX);
  const targets = targetsOf(body.targets);
  const pol = askPolicy(ctx, QUESTION_ASK);
  if (!pol.auto_task) throw new ApiError("not-eligible", "questions-closed: policy/rates.yaml questions.auto_task is off");
  return tx(ctx.db, () => {
    if (asksToday(ctx, QUESTION_ASK, person) >= pol.auto_tasks_per_person_per_day) {
      throw new ApiError("limit-reached", `questions-per-day: at most ${pol.auto_tasks_per_person_per_day} questions per person per UTC day (policy/rates.yaml questions)`, secondsToNextUtcDay(ctx.now()));
    }
    const dup = duplicateOf(ctx, title, question);
    if (dup) throw new ApiError("invalid-input", `duplicate-of ${dup}: an open question or follow-up already asks this (follow_ups.similarity); add to that one instead`, undefined, 409);
    const { entry, task } = storeAsk(ctx, QUESTION_ASK, person, { title, question, why, targets, subject: "general" }, true, requestId);
    return {
      question: questionView(ctx, entry), state: "open", task,
      approval: "none needed: the task is open for the swarm to claim",
      you: "You cannot claim this task. If someone else's finding from it is accepted you earn the follow-up credit (ADR 0033).",
    };
  });
}

export function questionView(ctx: Ctx, r: EntryRow, b = newBoundary()): SnapshotQuestion {
  const s = split(r.body);
  const t = taskStateOf(ctx, r.round_task);
  return {
    id: r.id, label: QUESTION_LABEL, asker: r.author,
    asker_login: get<{ login: string }>(ctx.db, "SELECT login FROM people WHERE id = ?", r.author)?.login ?? null,
    at: r.at, targets: r.link ? r.link.split(",") : [], task: r.round_task, task_state: t.state,
    state: t.state !== null && CLOSED.has(t.state) ? "closed" : "open", priority: t.priority,
    title: envelope(s.title, r.id, r.author, b), question: envelope(s.question, r.id, r.author, b),
    why: r.why === null ? null : envelope(r.why, r.id, r.author, b),
  };
}

/** Every question, oldest first, one envelope boundary per response (GET /api/v1/questions, snapshot, export). */
export function questionViews(ctx: Ctx, boundary = newBoundary()): SnapshotQuestion[] {
  return all<EntryRow>(ctx.db, "SELECT * FROM implementer_entries WHERE kind = 'question' ORDER BY at, id").map((r) => questionView(ctx, r, boundary));
}

/** How to ask, served with the list (same text as /questions/ and llms.txt). */
export function howToAsk(ctx: Ctx): Record<string, unknown> {
  const pol = askPolicy(ctx, QUESTION_ASK);
  return {
    route: "POST /api/v1/questions",
    auth: "Authorization: Bearer <access token> (protocol Part 3 device sign-in) and an Idempotency-Key header",
    who: "any signed-in person at T1 or above (maintainers and eligibility exceptions included); not T0",
    body: { title: `required, one line, at most ${TITLE_MAX} characters`, question: `required, at most ${QUESTION_MAX} characters`, why: `optional, at most ${WHY_MAX} characters`, targets: "optional list of record IDs" },
    limits: { per_person_per_utc_day: pol.auto_tasks_per_person_per_day, open: pol.auto_task },
    result: "an open lead-research task at once; the asker cannot claim it; near-duplicates of open questions and follow-ups are refused with the existing ID",
  };
}
