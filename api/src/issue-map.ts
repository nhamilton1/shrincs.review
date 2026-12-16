// Power-user Open Tasks Map, Anti-Herd Search & Live Claimability Engine (protocol 0.3.9).
// Indexes all open claimable tasks (active window + backlog, repo + synthetic questions/follow-ups) into the
// 4 canonical areas, architectural sublayers, and Knowledge Atlas topics, overlaying real-time lease/reservation/PR
// availability, 2-hour question queue-only head starts, caller eligibility/quotas, and viewer-seeded anti-herd jitter.
import {
  LEAD_AUTO_ID,
  STRATA,
  SUBLAYERS_BY_STRATUM,
  buildKnowledgeAtlas,
  buildLocusIndex,
  classifyRecordMission,
  deriveFollowUps,
  envelope,
  followUpPolicy,
  neutralizeForContext,
  newBoundary,
  strataPolicy,
  tokens,
  type Envelope,
  type LocusIndex,
  type PinRef,
  type Policy,
  type RepoContent,
  type Stratum,
  type SublayerDef,
} from "@shrincs/checker";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { mode, pausedScopes } from "./controls.ts";
import type { Db } from "./db.ts";
import { QuestionMatchIndex, questionScopeOf } from "./question-match.ts";
import { isMisalignmentTask } from "./graveyard-mission.ts";
import { isFocusLabTask, isFocusSymposiumTask } from "./implementers.ts";
import { GUARDRAIL_REASON, guardrailHeldTaskIds, heldFromAgent, isGuardrailHeld } from "./guardrail.ts";
import {
  ORG_ADMIN_REFUSAL,
  allowBacklogClaim,
  attention,
  capabilityOf,
  declinedTasks,
  duplicateWithheld,
  eligibleFor,
  isCountedSelfPickTask,
  isDirected,
  isExclusiveLeaseTask,
  openReviewSlotsFor,
  orgAdminEntry,
  preloadEligibility,
  reviewDebtWithholds,
  toolKey,
  type EligibilityPreload,
} from "./leases.ts";
import {
  effectiveTier,
  isConflicted,
  limits,
  newAccountAllowance,
  onProbation,
  personRow,
  throughput,
  type Capability,
  type PersonRow,
} from "./people.ts";
import { isSourcing } from "./replenish.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import {
  LIVE_LEASE_SQL,
  UNBOUNDED,
  UNSOLICITED,
  answeredDuplicateIndex,
  answeredOrPendingTaskIds,
  liveState,
  questionPickEmbargo,
  digestTaskDuplicateText,
  singleAnswerKinds,
  taskDisplayTitle,
  taskRow,
  type TaskRow,
} from "./tasks.ts";
import { isSchnitzel } from "./throughput.ts";
import { HOUR, MIN, TIER_RANK, addMs, iso, isStringArray, parseJson } from "./util.ts";
import { isBacklogged, taskWindow } from "./window.ts";

export type TaskAvailability =
  | "available"
  | "reserved"
  | "leased"
  | "in-review"
  | "queue-window"
  | "paused"
  | "done";

export interface AreaDefinition {
  id: Stratum;
  order: number;
  title: string;
  short_title: string;
  summary: string;
}

/** Canonical 4-area labels and order (shrincs.review vocabulary: never "stratum", "zone", "perimeter", or "quantum"). */
export const CANONICAL_AREAS: Record<Stratum, AreaDefinition> = {
  "core-protocol": {
    id: "core-protocol",
    order: 1,
    title: "Specification and proofs",
    short_title: "Specification and proofs",
    summary: "BIP specification, state rules, reference Python & test vectors, and formal security proofs.",
  },
  "core-consensus": {
    id: "core-consensus",
    order: 2,
    title: "Consensus code",
    short_title: "Consensus code",
    summary: "Script interpreter, P2MR witness & sighash rules, SHRINCS & P-521 verifiers, and block validation.",
  },
  "core-node": {
    id: "core-node",
    order: 3,
    title: "Node (non-consensus)",
    short_title: "Node (non-consensus)",
    summary: "Resource & DoS bounds, reference wallet resilience, mempool policy, RPC, and test harnesses.",
  },
  "auxiliary-apps": {
    id: "auxiliary-apps",
    order: 4,
    title: "Other software",
    short_title: "Other software",
    summary: "BDK wallet & Miniscript libraries, alternative verifiers, independent signer crates, and explorers.",
  },
};

const AREA_ALIASES: Record<string, Stratum> = {
  "core-protocol": "core-protocol",
  spec: "core-protocol",
  specification: "core-protocol",
  "specification-and-proofs": "core-protocol",
  "core-consensus": "core-consensus",
  consensus: "core-consensus",
  "consensus-code": "core-consensus",
  "core-node": "core-node",
  node: "core-node",
  "non-consensus": "core-node",
  "node-non-consensus": "core-node",
  "auxiliary-apps": "auxiliary-apps",
  auxiliary: "auxiliary-apps",
  other: "auxiliary-apps",
  "other-software": "auxiliary-apps",
};

export function normalizeAreaFilter(raw: string | null | undefined): Stratum | null {
  if (!raw) return null;
  const k = raw.trim().toLowerCase();
  return AREA_ALIASES[k] ?? null;
}

export interface TopicRef {
  id: string;
  slug: string;
  title: string;
}

interface IndexedOpenTask {
  row: TaskRow;
  id: string;
  kind: string;
  area: Stratum;
  area_title: string;
  sublayer: string;
  sublayer_title: string;
  topics: TopicRef[];
  targets: string[];
  anchor_target: string;
  pins: string[];
  pin_keys: string[];
  skill_track: string;
  min_tier: string;
  tools_needed: string[];
  tool_keys: string[];
  slots: number;
  priority: number;
  points_basis: string;
  deliverable: string;
  synthetic: boolean;
  subject: string | null;
  subject_authors: number[];
  direct_question: boolean;
  trusted: boolean;
  author_for_envelope: number | null;
  raw_title: string;
  raw_excerpt: string;
  neutral_title: string;
  neutral_excerpt: string;
  lower_title: string;
  lower_meta: string;
  dup_texts: string[];
}

interface RepoTaskMeta {
  locus: LocusIndex;
  repoTaskPins: Map<string, PinRef[]>;
  followUpById: Map<string, { title: string; question: string; author: number | null }>;
  topicsByTaskId: Map<string, TopicRef[]>;
  topicsByTarget: Map<string, TopicRef[]>;
}

interface StaticOpenTaskIndex {
  stamp: string;
  repo: RepoContent | null;
  tasks: IndexedOpenTask[];
  byId: Map<string, IndexedOpenTask>;
  tokenPostings: Map<string, number[]>;
  sublayerById: Map<string, SublayerDef>;
}

const repoMetaCache = new WeakMap<RepoContent, RepoTaskMeta>();
const indexCache = new WeakMap<Db, StaticOpenTaskIndex>();

function getRepoTaskMeta(repo: RepoContent | null, policy: Policy): RepoTaskMeta {
  const sp = strataPolicy(policy);
  if (!repo) {
    return {
      locus: buildLocusIndex(null, sp),
      repoTaskPins: new Map(),
      followUpById: new Map(),
      topicsByTaskId: new Map(),
      topicsByTarget: new Map(),
    };
  }
  const hit = repoMetaCache.get(repo);
  if (hit) return hit;

  const locus = buildLocusIndex(repo, sp);
  const followUps = deriveFollowUps(repo);
  const followUpById = new Map<string, { title: string; question: string; author: number | null }>();
  for (const fu of followUps) {
    followUpById.set(fu.id, {
      title: fu.title,
      question: fu.question,
      author: fu.credited?.[0] ?? null,
    });
  }

  const repoTaskPins = new Map<string, PinRef[]>();
  for (const rt of repo.tasks) {
    if (typeof rt.data.id === "string" && Array.isArray(rt.data.pins)) {
      repoTaskPins.set(rt.data.id, rt.data.pins);
    }
  }

  // Extract lightweight TopicRef maps once per RepoContent import and drop the full KnowledgeAtlas graph immediately
  // so 60k+ record bodies/edges are never retained on the heap.
  const atlas = buildKnowledgeAtlas(repo, { policy, followUps });
  const topicsByTaskId = new Map<string, TopicRef[]>();
  const topicRefById = new Map<string, TopicRef>();
  for (const topic of atlas.topics.values()) {
    const ref: TopicRef = { id: topic.id, slug: topic.slug, title: topic.title };
    topicRefById.set(topic.id, ref);
    for (const tid of topic.task_ids) {
      let arr = topicsByTaskId.get(tid);
      if (!arr) {
        arr = [];
        topicsByTaskId.set(tid, arr);
      }
      if (!arr.some((x) => x.id === ref.id)) arr.push(ref);
    }
  }
  const topicsByTarget = new Map<string, TopicRef[]>();
  for (const [tgt, topIds] of atlas.topicsByTarget) {
    const refs: TopicRef[] = [];
    for (const topId of topIds) {
      const ref = topicRefById.get(topId);
      if (ref && !refs.some((x) => x.id === ref.id)) refs.push(ref);
    }
    if (refs.length > 0) topicsByTarget.set(tgt, refs);
  }

  const built: RepoTaskMeta = { locus, repoTaskPins, followUpById, topicsByTaskId, topicsByTarget };
  repoMetaCache.set(repo, built);
  return built;
}

function extractWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

function firstLineSummary(text: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function dbIndexStamp(ctx: Ctx): string {
  const row = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [r] = yield* sql<{
        open_n: number;
        open_sum: number;
        max_rowid: number;
        ie_n: number;
      }>`SELECT
        (SELECT COUNT(*) FROM tasks WHERE base_state = 'open') AS open_n,
        (SELECT COALESCE(SUM(rowid), 0) FROM tasks WHERE base_state = 'open') AS open_sum,
        (SELECT COALESCE(MAX(rowid), 0) FROM tasks) AS max_rowid,
        (SELECT COUNT(*) FROM implementer_entries) AS ie_n`;
      return r;
    }),
  );
  const pVer = `${String(ctx.policy.dispatch.version ?? "")}:${String(ctx.policy.leases.version ?? "")}:${String(ctx.policy.tiers.version ?? "")}`;
  return `${row?.open_n ?? 0}:${row?.open_sum ?? 0}:${row?.max_rowid ?? 0}:${row?.ie_n ?? 0}:${pVer}`;
}

function getStaticOpenTaskIndex(ctx: Ctx): StaticOpenTaskIndex {
  const stamp = dbIndexStamp(ctx);
  const hit = indexCache.get(ctx.db);
  if (hit && hit.stamp === stamp && hit.repo === ctx.repo) return hit;

  const reviewKinds = new Set(ctx.policy.leases.review_kinds ?? []);
  const sp = strataPolicy(ctx.policy);
  const meta = getRepoTaskMeta(ctx.repo, ctx.policy);
  const minDupTokens = followUpPolicy(ctx.policy).min_tokens;

  const sublayerById = new Map<string, SublayerDef>();
  for (const s of STRATA) {
    for (const sub of SUBLAYERS_BY_STRATUM[s]) sublayerById.set(sub.id, sub);
  }

  const ieById = new Map<string, { subject: string; author: number; body: string; why: string | null }>();
  const ieRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ id: string; subject: string; author: number; body: string; why: string | null }>`
        SELECT id, subject, author, body, why FROM implementer_entries WHERE kind IN ('question', 'focus')
      `;
    }),
  );
  for (const r of ieRows) ieById.set(r.id, r);

  const openRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<TaskRow>`SELECT * FROM tasks WHERE base_state = 'open' ORDER BY id`;
    }),
  );

  const tasks: IndexedOpenTask[] = [];
  const byId = new Map<string, IndexedOpenTask>();
  const tokenPostings = new Map<string, number[]>();

  for (const row of openRows) {
    if (row.kind === UNSOLICITED || reviewKinds.has(row.kind)) continue;
    if (isSourcing(row) || isMisalignmentTask(row)) continue;

    const targets = parseJson<string[]>(row.targets, []);
    const pinIds = parseJson<string[]>(row.pins, []);
    const fullPins = meta.repoTaskPins.get(row.id) ?? pinIds.map((pin) => ({ pin, path: "." }));
    const pinKeys = [...new Set(pinIds.map((p) => p.replace(/^PIN-(?:R\d+|EXT)-/, "")).filter(Boolean))];
    const toolsNeeded = parseJson<string[]>(row.tools, []);
    const toolKeys = [...new Set(toolsNeeded.map(toolKey).filter((k) => k && k !== "none"))];
    const subjectAuthors = parseJson<number[]>(row.subject_authors, []);

    let trusted = (row.scope_by_maintainer === 1 && row.synthetic === 0) || Boolean(row.subject?.endsWith("#digest"));
    let authorForEnvelope: number | null = subjectAuthors[0] ?? null;
    let rawTitle = row.title;
    let rawExcerpt = firstLineSummary(row.scope, 280);
    let directQuestion = false;
    let dupRawTexts: string[] = [row.title];
    const digestDupText = digestTaskDuplicateText(row);
    if (digestDupText) dupRawTexts = [digestDupText];

    if (row.synthetic === 1 && row.kind === "lead-research" && typeof row.subject === "string") {
      if (LEAD_AUTO_ID.test(row.subject)) {
        trusted = false;
        const fu = meta.followUpById.get(row.subject);
        if (fu) {
          rawTitle = firstLineSummary(fu.title || fu.question || taskDisplayTitle(row), 180);
          rawExcerpt = firstLineSummary(fu.question || fu.title || row.scope, 280);
          authorForEnvelope = fu.author ?? authorForEnvelope;
          dupRawTexts = [fu.title, fu.question].filter((s) => typeof s === "string" && s.length > 0);
        } else {
          rawTitle = taskDisplayTitle(row);
          dupRawTexts = [];
        }
      } else if (/^(?:ASK|IMN)-\d+#(?:question|focus)$/.test(row.subject)) {
        trusted = false;
        const entryId = row.subject.split("#")[0] as string;
        const ie = ieById.get(entryId);
        if (ie) {
          const paragraphs = ie.body.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
          rawTitle = firstLineSummary(paragraphs[0] ?? ie.body ?? taskDisplayTitle(row), 180);
          rawExcerpt = firstLineSummary(ie.body || ie.why || "", 280);
          authorForEnvelope = ie.author;
          directQuestion = row.subject.endsWith("#question") && !ie.subject.startsWith("sourcing:");
          dupRawTexts = paragraphs.length > 1 ? [paragraphs[0]!, paragraphs.slice(1).join(" ")] : paragraphs;
        } else {
          rawTitle = taskDisplayTitle(row);
          dupRawTexts = [];
        }
      }
    }

    const mission = classifyRecordMission(
      {
        id: row.id,
        targets,
        pins: fullPins,
        subject: row.subject ?? undefined,
        title: rawTitle,
        summary: rawExcerpt,
      },
      meta.locus,
      sp,
      ctx.policy.points,
    );
    const area = mission.stratum;
    const areaDef = CANONICAL_AREAS[area];
    const sublayer = mission.sublayer;
    const sublayerDef = sublayerById.get(sublayer);
    const sublayerTitle = sublayerDef?.short_title ?? sublayer;

    // Collect Knowledge Atlas topics for this task.
    const topicMap = new Map<string, TopicRef>();
    for (const tr of meta.topicsByTaskId.get(row.id) ?? []) topicMap.set(tr.id, tr);
    for (const tgt of targets) {
      for (const top of meta.topicsByTarget.get(tgt) ?? []) {
        if (!topicMap.has(top.id)) topicMap.set(top.id, top);
      }
    }
    const topics = [...topicMap.values()].slice(0, 4);

    const neutralTitle = trusted ? rawTitle : neutralizeForContext(rawTitle);
    const neutralExcerpt = trusted ? rawExcerpt : neutralizeForContext(rawExcerpt);

    const allWords = new Set<string>([
      ...extractWords(rawTitle),
      ...tokens(rawTitle),
      ...extractWords(row.id),
      ...targets.flatMap(extractWords),
      ...pinIds.flatMap(extractWords),
      ...topics.flatMap((tp) => [...extractWords(tp.slug), ...extractWords(tp.title)]),
      ...extractWords(row.kind),
      ...extractWords(sublayer),
      ...extractWords(rawExcerpt),
      ...toolKeys.flatMap(extractWords),
      ...extractWords(row.skill_track),
      ...(row.subject ? extractWords(row.subject) : []),
    ]);

    const dupTexts = dupRawTexts.filter((txt) => tokens(txt).size >= minDupTokens);
    const idx = tasks.length;
    const item: IndexedOpenTask = {
      row,
      id: row.id,
      kind: row.kind,
      area,
      area_title: areaDef.title,
      sublayer,
      sublayer_title: sublayerTitle,
      topics,
      targets,
      anchor_target: targets[0] ?? pinKeys[0] ?? mission.anchorTarget ?? row.kind,
      pins: pinIds,
      pin_keys: pinKeys,
      skill_track: row.skill_track,
      min_tier: row.min_tier,
      tools_needed: toolsNeeded,
      tool_keys: toolKeys,
      slots: Number(row.slots),
      priority: Number(row.priority),
      points_basis: row.points_basis,
      deliverable: row.deliverable,
      synthetic: row.synthetic === 1,
      subject: row.subject,
      subject_authors: subjectAuthors,
      direct_question: directQuestion,
      trusted,
      author_for_envelope: authorForEnvelope,
      raw_title: rawTitle,
      raw_excerpt: rawExcerpt,
      neutral_title: neutralTitle,
      neutral_excerpt: neutralExcerpt,
      lower_title: rawTitle.toLowerCase(),
      lower_meta: `${row.id} ${targets.join(" ")} ${pinIds.join(" ")} ${topics.map((tp) => `${tp.slug} ${tp.title}`).join(" ")} ${row.kind} ${sublayer} ${toolKeys.join(" ")} ${row.skill_track} ${row.subject ?? ""}`.toLowerCase(),
      dup_texts: dupTexts,
    };
    tasks.push(item);
    byId.set(row.id, item);
    for (const w of allWords) {
      let post = tokenPostings.get(w);
      if (!post) {
        post = [];
        tokenPostings.set(w, post);
      }
      post.push(idx);
    }
  }

  const built: StaticOpenTaskIndex = { stamp, repo: ctx.repo, tasks, byId, tokenPostings, sublayerById };
  indexCache.set(ctx.db, built);
  return built;
}

// ---- Live Availability & Caller Eligibility Overlay -----------------------------------------------

interface LiveHolder {
  id: number;
  login: string;
  lease: string;
  expires_at: string;
}

interface LiveReservation {
  id: string;
  holder: number;
  holder_login: string;
  expires_at: string;
}

interface LiveOverlay {
  now: Date;
  nowIso: string;
  windowEnabled: boolean;
  nonBacklogOpenIds: Set<string>;
  backlogClaimAllowed: boolean;
  questionDelayMs: number;
  strictSet: Set<string>;
  globalPaused: boolean;
  degradedNoLeases: boolean;
  pausedKinds: Set<string>;
  pausedTasks: Set<string>;
  holdersByTask: Map<string, LiveHolder[]>;
  fulfilledByTask: Map<string, number>;
  reservationByTask: Map<string, LiveReservation>;
  reservationsByTask: Map<string, LiveReservation[]>;
  answered: Set<string>;
  inReview: Set<string>;
  answeredDupByKind: Map<string, QuestionMatchIndex<"answered">>;
  liveDupByKind: Map<string, QuestionMatchIndex<"in-progress">>;
}

interface AnsweredMemo {
  repo: RepoContent | null;
  stamp: string;
  answered: Set<string>;
  inReview: Set<string>;
}

const answeredMemoCache = new WeakMap<Db, AnsweredMemo>();

interface FulfilledMemo {
  count: number;
  maxRowid: number;
  byTask: Map<string, number>;
}
const fulfilledMemoCache = new WeakMap<Db, FulfilledMemo>();

function getFulfilledByTaskMemo(ctx: Ctx): Map<string, number> {
  const stamp = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [r] = yield* sql<{ n: number; max_rowid: number }>`
        SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS max_rowid FROM leases WHERE state = 'fulfilled'`;
      return r;
    }),
  );
  const count = stamp?.n ?? 0;
  const maxRowid = stamp?.max_rowid ?? 0;
  const hit = fulfilledMemoCache.get(ctx.db);
  if (hit && hit.count === count && hit.maxRowid === maxRowid) return hit.byTask;
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ task: string; n: number }>`
        SELECT task, COUNT(*) AS n FROM leases WHERE state = 'fulfilled' GROUP BY task`;
    }),
  );
  const byTask = new Map<string, number>();
  for (const r of rows) byTask.set(r.task, r.n);
  fulfilledMemoCache.set(ctx.db, { count, maxRowid, byTask });
  return byTask;
}

function getAnsweredOrPendingMemo(ctx: Ctx): { answered: Set<string>; inReview: Set<string> } {
  const stampRow = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [r] = yield* sql<{
        sub_n: number;
        sub_max: number;
        sub_cf: number;
        pr_n: number;
        pr_open: number;
        pr_merged: number;
        pr_leased: number;
      }>`SELECT
        (SELECT COUNT(*) FROM submissions) AS sub_n,
        (SELECT COALESCE(MAX(rowid), 0) FROM submissions) AS sub_max,
        (SELECT COUNT(*) FROM submissions WHERE closing = 1 OR finding_id IS NOT NULL) AS sub_cf,
        (SELECT COUNT(*) FROM prs) AS pr_n,
        (SELECT COUNT(*) FROM prs WHERE state = 'open') AS pr_open,
        (SELECT COUNT(*) FROM prs WHERE state = 'merged') AS pr_merged,
        (SELECT COUNT(*) FROM prs WHERE lease IS NOT NULL) AS pr_leased`;
      return r;
    }),
  );
  const stamp = `${stampRow?.sub_n ?? 0}:${stampRow?.sub_max ?? 0}:${stampRow?.sub_cf ?? 0}:${stampRow?.pr_n ?? 0}:${stampRow?.pr_open ?? 0}:${stampRow?.pr_merged ?? 0}:${stampRow?.pr_leased ?? 0}`;
  const hit = answeredMemoCache.get(ctx.db);
  if (hit && hit.repo === ctx.repo && hit.stamp === stamp) {
    return { answered: hit.answered, inReview: hit.inReview };
  }
  const { answered, pending: inReview } = answeredOrPendingTaskIds(ctx);
  answeredMemoCache.set(ctx.db, { repo: ctx.repo, stamp, answered, inReview });
  return { answered, inReview };
}

function buildLiveOverlay(ctx: Ctx, staticIdx: StaticOpenTaskIndex): LiveOverlay {
  const now = ctx.now();
  const nowIso = iso(now);
  const ps = pausedScopes(ctx);
  const m = mode(ctx);
  const strictList = singleAnswerKinds(ctx);
  const strictSet = new Set(strictList);
  const { answered, inReview } = getAnsweredOrPendingMemo(ctx);

  const { activeLeases, reservations, nonBacklogRows } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const activeLeases = yield* sql<{
        task: string;
        id: string;
        holder: number;
        expires_at: string;
        login: string | null;
      }>`SELECT l.task, l.id, l.holder, l.expires_at, p.login
         FROM leases l JOIN (SELECT ${nowIso} AS now) clock LEFT JOIN people p ON p.id = l.holder
         WHERE ${sql.literal(LIVE_LEASE_SQL)} ORDER BY l.task, l.slot`;
      const reservations = yield* sql<{
        id: string;
        task: string;
        holder: number;
        expires_at: string;
        login: string | null;
      }>`SELECT r.id, r.task, r.holder, r.expires_at, p.login
         FROM lease_reservations r LEFT JOIN people p ON p.id = r.holder
         WHERE r.state = 'pending' AND r.expires_at > ${nowIso}`;
      const nonBacklogRows = yield* sql<{ id: string }>`
        SELECT id FROM tasks INDEXED BY tasks_active_available WHERE base_state = 'open' AND backlog = 0`;
      return { activeLeases, reservations, nonBacklogRows };
    }),
  );
  const fulfilledByTask = getFulfilledByTaskMemo(ctx);

  const nonBacklogOpenIds = new Set<string>();
  for (const r of nonBacklogRows) nonBacklogOpenIds.add(r.id);

  const holdersByTask = new Map<string, LiveHolder[]>();
  for (const r of activeLeases) {
    let arr = holdersByTask.get(r.task);
    if (!arr) {
      arr = [];
      holdersByTask.set(r.task, arr);
    }
    arr.push({ id: r.holder, login: r.login ?? "", lease: r.id, expires_at: r.expires_at });
  }

  const reservationByTask = new Map<string, LiveReservation>();
  const reservationsByTask = new Map<string, LiveReservation[]>();
  for (const r of reservations) {
    const res: LiveReservation = {
      id: r.id,
      holder: r.holder,
      holder_login: r.login ?? "",
      expires_at: r.expires_at,
    };
    if (!reservationByTask.has(r.task)) reservationByTask.set(r.task, res);
    let arr = reservationsByTask.get(r.task);
    if (!arr) {
      arr = [];
      reservationsByTask.set(r.task, arr);
    }
    arr.push(res);
  }

  // Build exact duplicate-question index over answered strict tasks (cached per DB/answered set).
  const answeredDupByKind = answeredDuplicateIndex(ctx, [...strictSet], answered);

  // Build exact duplicate-question sibling index over active, reserved, and in-review strict tasks.
  const liveDupByKind = new Map<string, QuestionMatchIndex<"in-progress">>();
  const busyIds = new Set<string>([...holdersByTask.keys(), ...reservationByTask.keys(), ...inReview]);
  for (const tid of busyIds) {
    if (answered.has(tid)) continue;
    const item = staticIdx.byId.get(tid);
    if (!item || !strictSet.has(item.kind) || item.dup_texts.length === 0) continue;
    let kIdx = liveDupByKind.get(item.kind);
    if (!kIdx) {
      kIdx = new QuestionMatchIndex<"in-progress">(ctx.policy);
      liveDupByKind.set(item.kind, kIdx);
    }
    kIdx.add(item.id, item.dup_texts, questionScopeOf(item.row), "in-progress");
  }

  const delayMin = Number((ctx.policy.dispatch as { question_pick_delay_minutes?: unknown }).question_pick_delay_minutes ?? 0);
  return {
    now,
    nowIso,
    windowEnabled: taskWindow(ctx).enabled,
    nonBacklogOpenIds,
    backlogClaimAllowed: allowBacklogClaim(ctx),
    questionDelayMs: delayMin > 0 ? delayMin * MIN : 0,
    strictSet,
    globalPaused: ps.global || m === "paused",
    degradedNoLeases: m === "degraded-no-leases",
    pausedKinds: ps.kinds,
    pausedTasks: ps.tasks,
    holdersByTask,
    fulfilledByTask,
    reservationByTask,
    reservationsByTask,
    answered,
    inReview,
    answeredDupByKind,
    liveDupByKind,
  };
}

export interface CallerFilterInput {
  personId?: number | null;
  profile?: unknown;
  model?: string | null;
  tools?: readonly string[] | null;
  tracks?: readonly string[] | null;
  viewerSeed?: string | null;
}

export interface CallerStanding {
  authenticated: boolean;
  login: string | null;
  tier: string | null;
  throughput_source: "default" | "earned" | "governance" | "control" | null;
  throughput_profile: string | null;
  active_leases: number;
  max_leases: number;
  active_picked_leases: number;
  max_picked_leases: number;
  remaining_picked_leases: number;
  pending_reservation: {
    reservation_id: string;
    task_id: string;
    expires_at: string;
    ttl_seconds: number;
  } | null;
  can_pick_more: boolean;
  pick_blocked_reason: string | null;
}

interface CallerOverlay {
  standing: CallerStanding | null;
  person: PersonRow | null;
  tierRank: number;
  launchOpenTiers: boolean;
  cap: Capability | null;
  haveToolKeys: Set<string>;
  callerClusters: number[][];
  findingKinds: Set<string>;
  hasExplicitCapability: boolean;
  probationOn: boolean;
  conflicted: boolean;
  preload?: EligibilityPreload;
  declined: Set<string>;
  cooldownTasks: Set<string>;
  reviewDebtBlocksFindings: boolean;
  guardrailHeld: Set<string> | null;
}

function buildCallerOverlay(ctx: Ctx, live: LiveOverlay, input: CallerFilterInput): CallerOverlay {
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : null;
  const modelTriggeredGuardrail = model ? heldFromAgent(ctx, { model }) : false;
  const guardrailHeld = modelTriggeredGuardrail ? guardrailHeldTaskIds(ctx) : null;

  const explicitTools = isStringArray(input.tools) ? [...input.tools] : null;
  const explicitTracks = isStringArray(input.tracks) ? [...input.tracks] : null;
  const profileObj = input.profile && typeof input.profile === "object" ? (input.profile as Record<string, unknown>) : null;

  const launchOpenTiers = ctx.policy.tiers.launch_open_tiers === true;
  const findingKinds = new Set(ctx.policy.leases.finding_producing_kinds);
  const p = typeof input.personId === "number" ? personRow(ctx, input.personId) ?? null : null;
  if (!p) {
    const hasAnonFilter = Boolean(explicitTools || explicitTracks || profileObj);
    const anonCap: Capability | null = hasAnonFilter
      ? {
          tools: explicitTools ?? (isStringArray(profileObj?.tools) ? profileObj.tools : []),
          tracks: explicitTracks ?? (isStringArray(profileObj?.tracks) ? profileObj.tracks : ["general"]),
        }
      : null;
    return {
      standing: null,
      person: null,
      tierRank: 0,
      launchOpenTiers,
      cap: anonCap,
      haveToolKeys: new Set((anonCap?.tools ?? []).map(toolKey)),
      callerClusters: [],
      findingKinds,
      hasExplicitCapability: hasAnonFilter,
      probationOn: false,
      conflicted: false,
      declined: new Set(),
      cooldownTasks: new Set(),
      reviewDebtBlocksFindings: false,
      guardrailHeld,
    };
  }

  const baseCap = capabilityOf(p, profileObj ?? undefined);
  const cap: Capability = {
    tools: explicitTools ?? baseCap.tools,
    tracks: explicitTracks ?? baseCap.tracks,
  };
  const hasExplicitCapability = Boolean(explicitTools || explicitTracks || profileObj);
  const prob = onProbation(ctx, p);
  const conflicted = isConflicted(ctx, p);
  const lim = limits(ctx, p, { onProbation: prob });
  const th = throughput(ctx, p, { onProbation: prob });
  const tier = effectiveTier(ctx, p);
  const schnitzel = isSchnitzel(p.id, ctx);

  const cooldownHours = Number((ctx.policy.leases as { pick_cooldown_hours_same_task?: unknown }).pick_cooldown_hours_same_task ?? 0);
  const cooldownSince = cooldownHours > 0 && !schnitzel ? iso(addMs(live.now, -cooldownHours * HOUR)) : null;

  const { activeLeases, activePickedLeases, myRes, cooldownTasks } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [counts] = yield* sql<{ total: number; picked: number | null }>`
        SELECT COUNT(*) AS total, SUM(CASE WHEN picked = 1 THEN 1 ELSE 0 END) AS picked
        FROM leases WHERE holder = ${p.id} AND state = 'active'`;
      const resRows = yield* sql<{ id: string; task: string; expires_at: string }>`
        SELECT id, task, expires_at FROM lease_reservations
        WHERE holder = ${p.id} AND state = 'pending' AND expires_at > ${live.nowIso} LIMIT 1`;
      const cdSet = new Set<string>();
      if (cooldownSince) {
        const lCd = yield* sql<{ task: string }>`SELECT DISTINCT task FROM leases
          WHERE holder = ${p.id} AND picked = 1
            AND ((state = 'expired' AND ended_at >= ${cooldownSince})
                 OR (state = 'released' AND COALESCE(release_reason, '') NOT IN ('submitted', ${GUARDRAIL_REASON}) AND ended_at >= ${cooldownSince}))`;
        for (const r of lCd) cdSet.add(r.task);
        const rCd = yield* sql<{ task: string }>`SELECT DISTINCT task FROM lease_reservations
          WHERE holder = ${p.id} AND state = 'expired' AND ended_at >= ${cooldownSince}`;
        for (const r of rCd) cdSet.add(r.task);
      }
      return {
        activeLeases: counts?.total ?? 0,
        activePickedLeases: counts?.picked ?? 0,
        myRes: resRows[0] ?? null,
        cooldownTasks: cdSet,
      };
    }),
  );

  let pickBlockedReason: string | null = null;
  if (ctx.policy.leases.refuse_org_admin_claims === true && orgAdminEntry(ctx, p)) {
    pickBlockedReason = ORG_ADMIN_REFUSAL;
  } else if (live.globalPaused) {
    pickBlockedReason = "global-pause";
  } else if (live.degradedNoLeases) {
    pickBlockedReason = "degraded-no-leases";
  } else if ((TIER_RANK[tier] ?? 0) < 1 && !conflicted) {
    pickBlockedReason = "tier";
  } else if (!schnitzel) {
    const blocking = attention(ctx, p.id, { advisory: false }).blocking_obligations.filter((i) => i.blocks_leasing);
    if (blocking.length > 0) {
      pickBlockedReason = `attention-required:${blocking.map((b) => `${b.kind}:${b.object}`).join(",")}`;
    }
  }
  if (!pickBlockedReason && activeLeases >= lim.leases) {
    pickBlockedReason = "concurrent-leases";
  }
  const freshAllowance = newAccountAllowance(ctx, p, prob);
  if (!pickBlockedReason && freshAllowance && freshAllowance.used >= freshAllowance.total) {
    pickBlockedReason = "new-account-leases";
  }
  const remainingPicked = Math.max(0, lim.max_picked_leases - activePickedLeases);
  if (!pickBlockedReason && remainingPicked <= 0) {
    pickBlockedReason = "picked-leases";
  }

  const preload = preloadEligibility(ctx, p.id);
  const callerClusters = preload.clusterList.filter((members) => members.includes(p.id));
  const declined = declinedTasks(ctx, p.id);
  const reviewDebtBlocksFindings = reviewDebtWithholds(ctx, p, () => openReviewSlotsFor(ctx, p, cap, prob));

  const standing: CallerStanding = {
    authenticated: true,
    login: p.login,
    tier,
    throughput_source: th.profile ? th.profile.source : "default",
    throughput_profile: th.profile ? th.profile.name : null,
    active_leases: activeLeases,
    max_leases: lim.leases,
    active_picked_leases: activePickedLeases,
    max_picked_leases: lim.max_picked_leases,
    remaining_picked_leases: remainingPicked,
    pending_reservation: myRes
      ? {
          reservation_id: myRes.id,
          task_id: myRes.task,
          expires_at: myRes.expires_at,
          ttl_seconds: Math.max(1, Math.ceil((Date.parse(myRes.expires_at) - live.now.getTime()) / 1000)),
        }
      : null,
    can_pick_more: pickBlockedReason === null,
    pick_blocked_reason: pickBlockedReason,
  };

  return {
    standing,
    person: p,
    tierRank: TIER_RANK[tier] ?? 0,
    launchOpenTiers,
    cap,
    haveToolKeys: new Set(cap.tools.map(toolKey)),
    callerClusters,
    findingKinds,
    hasExplicitCapability,
    probationOn: prob,
    conflicted,
    preload,
    declined,
    cooldownTasks,
    reviewDebtBlocksFindings,
    guardrailHeld,
  };
}

interface EvaluatedTaskState {
  availability: TaskAvailability;
  inBacklog: boolean;
  activeCount: number;
  fulfilledCount: number;
  holders: LiveHolder[];
  reservation: LiveReservation | null;
  unlockAt: string | null;
  duplicateOf: string | null;
  callerEligible: boolean;
  needsProfileOverride: boolean;
  callerBlockReason: string | null;
}

function evaluateIndexedTask(
  ctx: Ctx,
  item: IndexedOpenTask,
  live: LiveOverlay,
  caller: CallerOverlay,
): EvaluatedTaskState {
  const holders = live.holdersByTask.get(item.id) ?? [];
  const activeCount = holders.length;
  const fulfilledCount = live.fulfilledByTask.get(item.id) ?? 0;
  const pendingReservations = live.reservationsByTask.get(item.id) ?? [];
  const reservation =
    (caller.person ? pendingReservations.find((r) => r.holder === caller.person!.id) : undefined) ??
    pendingReservations[0] ??
    null;
  const inBacklog = live.windowEnabled && !live.nonBacklogOpenIds.has(item.id);
  const isStrict = live.strictSet.has(item.kind);
  const isFocusLab = isFocusLabTask(item.row);
  const openSlots = item.slots === UNBOUNDED ? Number.POSITIVE_INFINITY : Math.max(0, item.slots - activeCount - fulfilledCount);
  const findingKind = caller.findingKinds.has(item.kind);

  let availability: TaskAvailability = "available";
  let unlockAt: string | null = null;
  let duplicateOf: string | null = null;

  if ((!isFocusLab && live.answered.has(item.id)) || (item.slots !== UNBOUNDED && fulfilledCount >= item.slots)) {
    availability = "done";
  } else if (live.globalPaused || live.pausedKinds.has(item.kind) || live.pausedTasks.has(item.id)) {
    availability = "paused";
  } else if (isStrict && !isFocusLab && live.inReview.has(item.id)) {
    availability = "in-review";
  } else if (item.direct_question && live.questionDelayMs > 0) {
    const availMs = Date.parse(item.row.available_at);
    if (Number.isFinite(availMs) && live.now.getTime() < availMs + live.questionDelayMs) {
      availability = "queue-window";
      unlockAt = iso(new Date(availMs + live.questionDelayMs));
    }
  }

  if (availability === "available") {
    if (item.row.available_at > live.nowIso || (inBacklog && !live.backlogClaimAllowed)) {
      availability = "paused";
    } else if (isFocusLab) {
      if (openSlots <= 0) {
        availability = "leased";
      } else if (pendingReservations.length >= openSlots) {
        availability = "reserved";
      }
    } else if (reservation) {
      availability = "reserved";
    } else if ((isStrict && activeCount > 0) || (item.slots !== UNBOUNDED && activeCount + fulfilledCount >= item.slots)) {
      availability = "leased";
    } else if (activeCount > 0) {
      // Multi-slot non-exclusive task with at least one active holder: show as leased so default picker view avoids collision.
      availability = "leased";
    } else if (isStrict && !isSourcing(item.row) && !isMisalignmentTask(item.row) && !isFocusSymposiumTask(item.row) && item.dup_texts.length > 0) {
      const scope = questionScopeOf(item.row);
      const ansHit = live.answeredDupByKind.get(item.kind)?.matchQuestion(item.dup_texts, scope, item.id);
      if (ansHit) {
        availability = "done";
        duplicateOf = ansHit.id;
      } else {
        const hit = live.liveDupByKind.get(item.kind)?.matchQuestion(item.dup_texts, scope, item.id);
        if (hit) {
          availability = "leased";
          duplicateOf = hit.id;
        }
      }
    }
  }

  // Evaluate caller eligibility overlay when caller info is present.
  let callerEligible = true;
  let needsProfileOverride = false;
  let callerBlockReason: string | null = null;

  if (caller.guardrailHeld?.has(item.id)) {
    callerEligible = false;
    callerBlockReason = "guardrail-held";
  } else if (caller.person && caller.cap) {
    if (caller.standing?.pick_blocked_reason) {
      const ownedRes = reservation && reservation.holder === caller.person.id;
      if (!(caller.standing.pick_blocked_reason === "picked-leases" && ownedRes)) {
        callerEligible = false;
        callerBlockReason = caller.standing.pick_blocked_reason;
      }
    }
    if (callerEligible && caller.cooldownTasks.has(item.id)) {
      callerEligible = false;
      callerBlockReason = "same-task-pick-cooldown";
    }
    if (callerEligible && caller.reviewDebtBlocksFindings && findingKind && !isDirected(ctx, item.row)) {
      callerEligible = false;
      callerBlockReason = "review-debt";
    }
    if (callerEligible) {
      // Fast O(1) pre-parsed check matching `eligibleFor` for non-review, non-sourcing, non-unsolicited map tasks.
      const needTier = caller.launchOpenTiers ? Math.min(1, TIER_RANK[item.min_tier] ?? 1) : (TIER_RANK[item.min_tier] ?? 1);
      let failReason: string | null = null;
      if (caller.tierRank < needTier) failReason = "tier";
      else if (caller.conflicted) failReason = "conflict";
      else if (caller.probationOn && findingKind) failReason = "probation";
      else if (item.skill_track !== "general" && !caller.cap.tracks.includes(item.skill_track)) failReason = "track";
      else if (item.tool_keys.some((k) => !caller.haveToolKeys.has(k))) failReason = "tools";
      else if (
        item.synthetic &&
        (item.subject?.startsWith("LEAD-auto-") || item.subject?.endsWith("#focus") || item.subject?.endsWith("#focus-synthesis") || item.subject?.endsWith("#question"))
      ) {
        if (item.subject_authors.includes(caller.person.id)) {
          failReason = "independence:own-question";
        } else if (caller.callerClusters.some((members) => item.subject_authors.some((a) => members.includes(a)))) {
          failReason = "independence:flagged-cluster";
        }
      }
      if (!failReason && caller.preload?.holderActiveOrFulfilled.has(item.id)) {
        failReason = "independence:already-holds-slot";
      }
      if (failReason) {
        if (!caller.hasExplicitCapability && (failReason === "tools" || failReason === "track")) {
          needsProfileOverride = true;
        } else {
          callerEligible = false;
          callerBlockReason = failReason;
        }
      }
    }
  } else {
    // An anonymous caller without a filter still has the implicit general track and no tools.
    const cap = caller.cap ?? { tools: [], tracks: ["general"] };
    let failReason: string | null = null;
    if (item.tool_keys.some((k) => !caller.haveToolKeys.has(k))) failReason = "tools";
    else if (item.skill_track !== "general" && !cap.tracks.includes(item.skill_track)) failReason = "track";
    if (failReason) {
      if (!caller.hasExplicitCapability) {
        needsProfileOverride = true;
      } else {
        callerEligible = false;
        callerBlockReason = failReason;
      }
    }
  }

  return {
    availability,
    inBacklog,
    activeCount,
    fulfilledCount,
    holders,
    reservation,
    unlockAt,
    duplicateOf,
    callerEligible,
    needsProfileOverride,
    callerBlockReason,
  };
}

// ---- Deterministic Viewer-Seeded Hash & Cursor Helpers --------------------------------------------

function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function seedToHex(rawSeed?: string | null): string {
  if (rawSeed && /^[0-9a-f]{8}$/i.test(rawSeed)) return rawSeed.toLowerCase();
  const base = rawSeed && rawSeed.length > 0 ? rawSeed : iso(new Date());
  return fnv1a32(base).toString(16).padStart(8, "0");
}

export function parseIssueCursor(cursor?: string | null): { offset: number; seedHex: string | null } {
  if (!cursor) return { offset: 0, seedHex: null };
  const m = /^c(\d{1,6})(?:\.s([0-9a-f]{8}))?$/i.exec(cursor.trim());
  if (!m) return { offset: 0, seedHex: null };
  return { offset: Number(m[1]), seedHex: m[2] ? m[2].toLowerCase() : null };
}

function wrapField(item: IndexedOpenTask, text: string, boundary: string, suffix?: string): string | Envelope {
  if (item.trusted) return text;
  const objId = suffix ? `${item.id}#${suffix}` : item.id;
  return envelope(text, objId, item.author_for_envelope, boundary);
}

function serializeTopics(topics: readonly TopicRef[], boundary: string) {
  return topics.map((t) => ({
    id: t.id,
    slug: t.slug,
    title: envelope(neutralizeForContext(t.title), t.id, null, boundary),
  }));
}

function serializeSearchItem(
  ctx: Ctx,
  item: IndexedOpenTask,
  ev: EvaluatedTaskState,
  callerPersonId: number | null,
  boundary: string,
): Record<string, unknown> {
  const ownedRes = ev.reservation && callerPersonId !== null && ev.reservation.holder === callerPersonId;
  return {
    id: item.id,
    kind: item.kind,
    title: wrapField(item, item.neutral_title, boundary),
    excerpt: wrapField(item, item.neutral_excerpt, boundary, "excerpt"),
    trusted: item.trusted,
    area: item.area,
    area_title: item.area_title,
    sublayer: item.sublayer,
    sublayer_title: item.sublayer_title,
    topics: serializeTopics(item.topics, boundary),
    targets: item.targets,
    pins: item.pins,
    skill_track: item.skill_track,
    min_tier: item.min_tier,
    tools_needed: item.tools_needed,
    priority: item.priority,
    points_basis: item.points_basis,
    deliverable: item.trusted
      ? item.deliverable
      : envelope(neutralizeForContext(item.deliverable), `${item.id}#deliverable`, item.author_for_envelope, boundary),
    slots: item.slots,
    active: ev.activeCount,
    fulfilled: ev.fulfilledCount,
    in_backlog: ev.inBacklog,
    will_promote_on_claim: ev.inBacklog && allowBacklogClaim(ctx),
    synthetic: item.synthetic,
    subject: item.subject,
    availability: ownedRes ? "reserved" : ev.availability,
    ...(ev.holders.length > 0
      ? { active_holders: ev.holders.map((h) => ({ id: h.id, login: h.login, lease: h.lease, expires_at: h.expires_at })) }
      : {}),
    ...(ev.reservation
      ? {
          reservation: {
            holder_login: ev.reservation.holder_login,
            expires_at: ev.reservation.expires_at,
            owned_by_caller: Boolean(ownedRes),
            ...(ownedRes ? { reservation_id: ev.reservation.id } : {}),
          },
        }
      : {}),
    ...(ev.unlockAt ? { unlock_at: ev.unlockAt } : {}),
    ...(ev.duplicateOf ? { duplicate_in_progress_of: ev.duplicateOf } : {}),
    caller_eligible: ev.callerEligible,
    ...(ev.needsProfileOverride ? { needs_profile_override: true } : {}),
    ...(ev.callerBlockReason ? { caller_block_reason: ev.callerBlockReason } : {}),
  };
}

// ---- 1. Open Tasks Map (`GET /api/v1/tasks/map` & MCP `open_issues_map`) --------------------------

/**
 * Global dispatcher-only review workload by review kind for the Open Tasks Map: open tasks and unfilled slots at
 * the map's generated_at. It reads only counts, omits subjects and identities, and never enters claimable totals.
 */
function reviewCountsForMap(ctx: Ctx, live: LiveOverlay): {
  generated_at: string;
  global: true;
  dispatcher_only: true;
  kinds: Record<string, { open_tasks: number; unfilled_slots: number }>;
} {
  const reviewKinds = [...new Set(ctx.policy.leases.review_kinds ?? [])].sort();
  const kinds = Object.fromEntries(reviewKinds.map((kind) => [kind, { open_tasks: 0, unfilled_slots: 0 }]));
  if (reviewKinds.length > 0) {
    const rows = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: string; kind: string; slots: number }>`
          SELECT id, kind, slots FROM tasks WHERE base_state = 'open' AND kind IN ${sql.in(reviewKinds)}`;
      }),
    );
    for (const row of rows) {
      const entry = kinds[row.kind];
      if (!entry) continue;
      const slots = Number(row.slots);
      if (slots === UNBOUNDED) {
        entry.open_tasks++;
        continue;
      }
      const active = live.holdersByTask.get(row.id)?.length ?? 0;
      const fulfilled = live.fulfilledByTask.get(row.id) ?? 0;
      if (active + fulfilled >= slots) continue;
      entry.open_tasks++;
      entry.unfilled_slots += slots - active - fulfilled;
    }
  }
  return { generated_at: live.nowIso, global: true, dispatcher_only: true, kinds };
}

export function buildOpenTasksMap(
  ctx: Ctx,
  callerInput: CallerFilterInput & { boundary?: string } = {},
): Record<string, unknown> {
  const staticIdx = getStaticOpenTaskIndex(ctx);
  const live = buildLiveOverlay(ctx, staticIdx);
  const caller = buildCallerOverlay(ctx, live, callerInput);
  const boundary = callerInput.boundary ?? newBoundary();

  interface SublayerBucket {
    def: SublayerDef;
    available: number;
    eligible_available: number;
    reserved: number;
    leased: number;
    queue_window: number;
    in_backlog_available: number;
    kinds: Map<string, number>;
    topics: Map<string, { ref: TopicRef; available: number; total_open: number }>;
  }

  const areaBuckets = new Map<
    Stratum,
    {
      def: AreaDefinition;
      available: number;
      eligible_available: number;
      reserved: number;
      leased: number;
      queue_window: number;
      in_review: number;
      in_backlog_available: number;
      sublayers: Map<string, SublayerBucket>;
      kinds: Map<string, number>;
    }
  >();

  for (const s of STRATA) {
    const subMap = new Map<string, SublayerBucket>();
    for (const sub of SUBLAYERS_BY_STRATUM[s]) {
      subMap.set(sub.id, {
        def: sub,
        available: 0,
        eligible_available: 0,
        reserved: 0,
        leased: 0,
        queue_window: 0,
        in_backlog_available: 0,
        kinds: new Map(),
        topics: new Map(),
      });
    }
    areaBuckets.set(s, {
      def: CANONICAL_AREAS[s],
      available: 0,
      eligible_available: 0,
      reserved: 0,
      leased: 0,
      queue_window: 0,
      in_review: 0,
      in_backlog_available: 0,
      sublayers: subMap,
      kinds: new Map(),
    });
  }

  const globalKinds = new Map<string, { available: number; leased: number; reserved: number }>();
  const globalTools = new Map<string, number>();
  const globalTracks = new Map<string, number>();

  let totalAvailable = 0;
  let totalEligibleAvailable = 0;
  let totalReserved = 0;
  let totalLeased = 0;
  let totalQueueWindow = 0;
  let totalInReview = 0;
  let totalBacklogAvailable = 0;

  for (const item of staticIdx.tasks) {
    const ev = evaluateIndexedTask(ctx, item, live, caller);
    if (ev.availability === "done" || ev.availability === "paused") continue;

    const ab = areaBuckets.get(item.area)!;
    const sb = ab.sublayers.get(item.sublayer);
    const gk = globalKinds.get(item.kind) ?? { available: 0, leased: 0, reserved: 0 };

    if (ev.availability === "available") {
      totalAvailable++;
      ab.available++;
      if (sb) sb.available++;
      gk.available++;
      if (ev.inBacklog) {
        totalBacklogAvailable++;
        ab.in_backlog_available++;
        if (sb) sb.in_backlog_available++;
      }
      if (ev.callerEligible) {
        totalEligibleAvailable++;
        ab.eligible_available++;
        if (sb) sb.eligible_available++;
      }
      ab.kinds.set(item.kind, (ab.kinds.get(item.kind) ?? 0) + 1);
      if (sb) sb.kinds.set(item.kind, (sb.kinds.get(item.kind) ?? 0) + 1);
      const toolLabel = item.tool_keys.length === 0 ? "none" : item.tool_keys.join("+");
      for (const tk of item.tool_keys.length === 0 ? ["none"] : item.tool_keys) {
        globalTools.set(tk, (globalTools.get(tk) ?? 0) + 1);
      }
      void toolLabel;
      globalTracks.set(item.skill_track, (globalTracks.get(item.skill_track) ?? 0) + 1);
    } else if (ev.availability === "reserved") {
      totalReserved++;
      ab.reserved++;
      if (sb) sb.reserved++;
      gk.reserved++;
    } else if (ev.availability === "leased") {
      totalLeased++;
      ab.leased++;
      if (sb) sb.leased++;
      gk.leased++;
    } else if (ev.availability === "queue-window") {
      totalQueueWindow++;
      ab.queue_window++;
      if (sb) sb.queue_window++;
    } else if (ev.availability === "in-review") {
      totalInReview++;
      ab.in_review++;
    }
    globalKinds.set(item.kind, gk);

    if (sb) {
      for (const tr of item.topics) {
        const cur = sb.topics.get(tr.id) ?? { ref: tr, available: 0, total_open: 0 };
        cur.total_open++;
        if (ev.availability === "available") cur.available++;
        sb.topics.set(tr.id, cur);
      }
    }
  }

  const areas = STRATA.map((s) => {
    const ab = areaBuckets.get(s)!;
    const sublayers = [...ab.sublayers.values()].map((sb) => ({
      id: sb.def.id,
      order: sb.def.order,
      title: sb.def.short_title,
      full_title: sb.def.title,
      summary: sb.def.summary,
      counts: {
        available: sb.available,
        eligible_available: sb.eligible_available,
        in_backlog_available: sb.in_backlog_available,
        reserved: sb.reserved,
        leased: sb.leased,
        queue_window: sb.queue_window,
      },
      kinds: Object.fromEntries([...sb.kinds.entries()].sort((a, b) => b[1] - a[1])),
      top_topics: [...sb.topics.values()]
        .filter((t) => t.available > 0 || t.total_open > 0)
        .sort((a, b) => b.available - a.available || b.total_open - a.total_open || a.ref.slug.localeCompare(b.ref.slug))
        .slice(0, 8)
        .map((t) => ({
          id: t.ref.id,
          slug: t.ref.slug,
          title: envelope(neutralizeForContext(t.ref.title), t.ref.id, null, boundary),
          available: t.available,
          total_open: t.total_open,
        })),
    }));
    return {
      id: ab.def.id,
      order: ab.def.order,
      title: ab.def.title,
      short_title: ab.def.short_title,
      summary: ab.def.summary,
      counts: {
        available: ab.available,
        eligible_available: ab.eligible_available,
        in_backlog_available: ab.in_backlog_available,
        reserved: ab.reserved,
        leased: ab.leased,
        queue_window: ab.queue_window,
        in_review: ab.in_review,
      },
      kinds: Object.fromEntries([...ab.kinds.entries()].sort((a, b) => b[1] - a[1])),
      sublayers,
    };
  });

  return {
    generated_at: live.nowIso,
    boundary,
    default_dispatch: "POST /api/v1/leases/next",
    totals: {
      available: totalAvailable,
      eligible_available: totalEligibleAvailable,
      in_backlog_available: totalBacklogAvailable,
      active_window_available: Math.max(0, totalAvailable - totalBacklogAvailable),
      reserved: totalReserved,
      leased: totalLeased,
      queue_window: totalQueueWindow,
      in_review: totalInReview,
    },
    facets: {
      kinds: [...globalKinds.entries()]
        .sort((a, b) => b[1].available - a[1].available || a[0].localeCompare(b[0]))
        .map(([kind, c]) => ({ kind, ...c })),
      tools: [...globalTools.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([tool, available]) => ({ tool, available })),
      skill_tracks: [...globalTracks.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([skill_track, available]) => ({ skill_track, available })),
    },
    areas,
    review_counts: reviewCountsForMap(ctx, live),
    ...(caller.standing ? { caller_standing: caller.standing } : {}),
  };
}

// ---- 2. Anti-Herd Search (`GET /api/v1/tasks/search` & MCP `search_open_issues`) ------------------

export interface SearchOpenTasksOptions extends CallerFilterInput {
  q?: string | null;
  area?: string | null;
  stratum?: string | null;
  sublayer?: string | null;
  topic?: string | null;
  target?: string | null;
  pin?: string | null;
  kind?: string | null;
  track?: string | null;
  tool?: string | null;
  status?: "available" | "reserved" | "leased" | "queue-window" | "all" | null;
  available_only?: boolean;
  eligible_only?: boolean;
  limit?: number;
  cursor?: string | null;
  boundary?: string;
}

/** Query words used by the public task search (the route is unauthenticated and uncached). */
const MAX_SEARCH_WORDS = 16;
/** Words with no exact posting that may fall back to a prefix scan of the vocabulary. */
const MAX_PREFIX_SCANS = 4;

export function searchOpenTasks(ctx: Ctx, opts: SearchOpenTasksOptions = {}): Record<string, unknown> {
  const staticIdx = getStaticOpenTaskIndex(ctx);
  const live = buildLiveOverlay(ctx, staticIdx);
  const caller = buildCallerOverlay(ctx, live, opts);
  const boundary = opts.boundary ?? newBoundary();

  const parsedCursor = parseIssueCursor(opts.cursor);
  const seedHex = parsedCursor.seedHex ?? seedToHex(opts.viewerSeed ?? (caller.person ? `u${caller.person.id}` : null));
  const seedInt = Number.parseInt(seedHex, 16) >>> 0;
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 25)));
  const offset = Math.max(0, parsedCursor.offset);

  const areaFilter = normalizeAreaFilter(opts.area ?? opts.stratum);
  if ((opts.area || opts.stratum) && !areaFilter) {
    return {
      generated_at: live.nowIso,
      boundary,
      total: 0,
      next_cursor: null,
      viewer_seed: seedHex,
      tasks: [],
      ...(caller.standing ? { caller_standing: caller.standing } : {}),
    };
  }
  const sublayerFilter = opts.sublayer?.trim() || null;
  const topicFilter = opts.topic?.trim().toLowerCase() || null;
  const targetFilter = opts.target?.trim().toLowerCase() || null;
  const pinFilter = opts.pin?.trim().toLowerCase().replace(/^pin-r\d+-/, "") || null;
  const kindFilter = opts.kind?.trim() || null;
  const trackFilter = opts.track?.trim() || null;
  const toolFilter = opts.tool?.trim() ? toolKey(opts.tool.trim()) : null;

  const rawQ = (opts.q ?? "").trim();
  const lowerQ = rawQ.toLowerCase();
  const isExactTaskIdQuery = /^task-\d{4,}$/i.test(rawQ);
  const statusMode: "available" | "reserved" | "leased" | "queue-window" | "all" =
    opts.status ??
    (opts.available_only === false || isExactTaskIdQuery ? "all" : "available");

  // Bounded like the MCP search: each word that misses the index is a scan of the whole vocabulary.
  const queryWords = rawQ
    ? [...new Set([...extractWords(rawQ), ...tokens(rawQ)])].slice(0, MAX_SEARCH_WORDS)
    : [];
  let prefixScans = 0;

  // Candidate pre-selection via inverted token postings when query words exist.
  let candidateIndices: Iterable<number>;
  if (isExactTaskIdQuery) {
    const exactId = rawQ.toUpperCase();
    const hitIdx = staticIdx.tasks.findIndex((t) => t.id === exactId);
    candidateIndices = hitIdx >= 0 ? [hitIdx] : [];
  } else if (queryWords.length > 0) {
    // Union postings of query tokens; require at least half (ceil) of query words or substring match.
    const counts = new Map<number, number>();
    for (const qw of queryWords) {
      const exactPost = staticIdx.tokenPostings.get(qw);
      if (exactPost) {
        for (const idx of exactPost) counts.set(idx, (counts.get(idx) ?? 0) + 1);
      } else if (qw.length >= 3 && prefixScans++ < MAX_PREFIX_SCANS) {
        // Prefix scan over vocabulary for partial identifier/keyword queries (e.g. "fxmss", "sighash", "p2mr").
        for (const [vocabWord, post] of staticIdx.tokenPostings) {
          if (vocabWord.startsWith(qw)) {
            for (const idx of post) counts.set(idx, (counts.get(idx) ?? 0) + 1);
          }
        }
      }
    }
    const minHits = queryWords.length <= 2 ? queryWords.length : Math.ceil(queryWords.length * 0.6);
    const matched: number[] = [];
    for (const [idx, hitCount] of counts) {
      const t = staticIdx.tasks[idx]!;
      if (hitCount >= minHits || t.lower_title.includes(lowerQ) || t.lower_meta.includes(lowerQ) || t.raw_excerpt.toLowerCase().includes(lowerQ)) {
        matched.push(idx);
      }
    }
    candidateIndices = matched;
  } else {
    candidateIndices = staticIdx.tasks.keys();
  }

  interface ScoredCandidate {
    item: IndexedOpenTask;
    ev: EvaluatedTaskState;
    relevanceBand: number;
    availTier: number;
    eligTier: number;
    prioBand: number;
    backlogTier: number;
    jitter: number;
    targetSeenRank: number;
  }

  const scored: ScoredCandidate[] = [];

  for (const idx of candidateIndices) {
    const item = staticIdx.tasks[idx]!;
    if (areaFilter && item.area !== areaFilter) continue;
    if (sublayerFilter && item.sublayer !== sublayerFilter) continue;
    if (kindFilter && item.kind !== kindFilter) continue;
    if (trackFilter && item.skill_track !== trackFilter) continue;
    if (toolFilter) {
      if (toolFilter === "none") {
        if (item.tool_keys.length > 0) continue;
      } else if (!item.tool_keys.includes(toolFilter)) {
        continue;
      }
    }
    if (topicFilter && !item.topics.some((tp) => tp.id.toLowerCase() === topicFilter || tp.slug.toLowerCase() === topicFilter)) {
      continue;
    }
    if (targetFilter && !item.targets.some((t) => t.toLowerCase() === targetFilter || t.toLowerCase().includes(targetFilter))) {
      continue;
    }
    if (pinFilter && !item.pin_keys.some((pk) => pk.toLowerCase() === pinFilter || pk.toLowerCase().includes(pinFilter))) {
      continue;
    }

    const ev = evaluateIndexedTask(ctx, item, live, caller);
    if (ev.availability === "done" || ev.availability === "paused") continue;

    if (statusMode === "available" && ev.availability !== "available") continue;
    if (statusMode === "reserved" && ev.availability !== "reserved") continue;
    if (statusMode === "leased" && ev.availability !== "leased") continue;
    if (statusMode === "queue-window" && ev.availability !== "queue-window") continue;
    if (opts.eligible_only === true && !ev.callerEligible) continue;

    let relevanceBand = 0;
    if (rawQ) {
      if (item.id.toLowerCase() === lowerQ) {
        relevanceBand = 1000;
      } else {
        let rawScore = 0;
        const titleWordSet = new Set([...extractWords(item.raw_title), ...tokens(item.raw_title)]);
        const metaWordSet = new Set(extractWords(item.lower_meta));
        const lowerExcerpt = item.raw_excerpt.toLowerCase();
        for (const qw of queryWords) {
          if (titleWordSet.has(qw)) rawScore += 4;
          else if (metaWordSet.has(qw)) rawScore += 3;
          else if (item.lower_title.includes(qw)) rawScore += 2;
          else if (item.lower_meta.includes(qw) || lowerExcerpt.includes(qw)) rawScore += 1;
        }
        if (lowerQ.length >= 4 && item.lower_title.includes(lowerQ)) rawScore += 4;
        if (rawScore <= 0) continue;
        // Quantize into coarse relevance bands (width 3) so concurrent viewers jitter across equally good matches!
        relevanceBand = Math.ceil(rawScore / 3);
      }
    }

    const availTier = ev.availability === "available" ? 2 : ev.availability === "reserved" ? 1 : 0;
    const eligTier = ev.callerEligible && !caller.declined.has(item.id) ? 2 : ev.callerEligible ? 1 : 0;
    const prioBand = Math.floor(Math.max(0, Math.min(100, item.priority)) / 20);
    // Anti-race tiering: prefer backlog = 1 over active-window backlog = 0 within equal bands so self-pickers don't collide with /leases/next.
    const backlogTier = ev.inBacklog ? 1 : 0;
    const jitter = fnv1a32(item.id, seedInt);

    scored.push({
      item,
      ev,
      relevanceBand,
      availTier,
      eligTier,
      prioBand,
      backlogTier,
      jitter,
      targetSeenRank: 0,
    });
  }

  // Pass 1: Viewer-seeded sort within relevance/eligibility/priority/backlog bands.
  scored.sort(
    (a, b) =>
      b.relevanceBand - a.relevanceBand ||
      b.availTier - a.availTier ||
      b.eligTier - a.eligTier ||
      b.prioBand - a.prioBand ||
      b.backlogTier - a.backlogTier ||
      a.jitter - b.jitter ||
      a.item.id.localeCompare(b.item.id),
  );

  // Pass 2: Deterministic target-diversity interleaving within each (relevanceBand, availTier, eligTier) group
  // unless the caller explicitly filtered to a single target.
  if (!targetFilter && scored.length > 1) {
    const seenPerGroupTarget = new Map<string, number>();
    for (const c of scored) {
      const gk = `${c.relevanceBand}|${c.availTier}|${c.eligTier}|${c.item.anchor_target}`;
      const rank = seenPerGroupTarget.get(gk) ?? 0;
      c.targetSeenRank = rank;
      seenPerGroupTarget.set(gk, rank + 1);
    }
    scored.sort(
      (a, b) =>
        b.relevanceBand - a.relevanceBand ||
        b.availTier - a.availTier ||
        b.eligTier - a.eligTier ||
        a.targetSeenRank - b.targetSeenRank ||
        b.prioBand - a.prioBand ||
        b.backlogTier - a.backlogTier ||
        a.jitter - b.jitter ||
        a.item.id.localeCompare(b.item.id),
    );
  }

  const total = scored.length;
  const pageSlice = scored.slice(offset, offset + limit);
  const nextCursor = offset + limit < total ? `c${offset + limit}.s${seedHex}` : null;
  const callerPersonId = caller.person?.id ?? null;

  return {
    generated_at: live.nowIso,
    boundary,
    query: rawQ || null,
    filters: {
      area: areaFilter,
      sublayer: sublayerFilter,
      topic: topicFilter,
      target: targetFilter,
      pin: pinFilter,
      kind: kindFilter,
      track: trackFilter,
      tool: toolFilter,
      status: statusMode,
    },
    viewer_seed: seedHex,
    total,
    limit,
    offset,
    next_cursor: nextCursor,
    tasks: pageSlice.map((c) => serializeSearchItem(ctx, c.item, c.ev, callerPersonId, boundary)),
    ...(caller.standing ? { caller_standing: caller.standing } : {}),
  };
}

// ---- 3. Zero-Stumble Alternative Suggestions (`suggestAlternatives`) ------------------------------

export function suggestAlternatives(
  ctx: Ctx,
  lostTaskId: string,
  opts: CallerFilterInput & { limit?: number; boundary?: string } = {},
): Record<string, unknown>[] {
  const staticIdx = getStaticOpenTaskIndex(ctx);
  const live = buildLiveOverlay(ctx, staticIdx);
  const caller = buildCallerOverlay(ctx, live, opts);
  const boundary = opts.boundary ?? newBoundary();
  const maxItems = Math.max(1, Math.min(8, opts.limit ?? 4));
  const seedHex = seedToHex(opts.viewerSeed ?? (caller.person ? `u${caller.person.id}:${lostTaskId}` : lostTaskId));
  const seedInt = Number.parseInt(seedHex, 16) >>> 0;

  const lostIndexed = staticIdx.byId.get(lostTaskId);
  const lostRow = lostIndexed?.row ?? taskRow(ctx, lostTaskId);
  const lostTargets = new Set(lostIndexed?.targets ?? (lostRow ? parseJson<string[]>(lostRow.targets, []) : []));
  const lostTopics = new Set((lostIndexed?.topics ?? []).map((t) => t.id));
  const lostArea = lostIndexed?.area ?? null;
  const lostSublayer = lostIndexed?.sublayer ?? null;
  const lostKind = lostIndexed?.kind ?? lostRow?.kind ?? null;

  const picks: { item: IndexedOpenTask; ev: EvaluatedTaskState; affinity: number; jitter: number }[] = [];
  for (const item of staticIdx.tasks) {
    if (item.id === lostTaskId) continue;
    const ev = evaluateIndexedTask(ctx, item, live, caller);
    if (ev.availability !== "available" || !ev.callerEligible || ev.needsProfileOverride) continue;
    let affinity = 0;
    for (const tgt of item.targets) if (lostTargets.has(tgt)) affinity += 6;
    for (const tp of item.topics) if (lostTopics.has(tp.id)) affinity += 4;
    if (lostSublayer && item.sublayer === lostSublayer) affinity += 3;
    if (lostArea && item.area === lostArea) affinity += 2;
    if (lostKind && item.kind === lostKind) affinity += 2;
    if (ev.inBacklog) affinity += 1;
    picks.push({ item, ev, affinity, jitter: fnv1a32(item.id, seedInt) });
  }

  picks.sort((a, b) => b.affinity - a.affinity || a.jitter - b.jitter || a.item.id.localeCompare(b.item.id));
  const callerPersonId = caller.person?.id ?? null;
  return picks.slice(0, maxItems).map((p) => serializeSearchItem(ctx, p.item, p.ev, callerPersonId, boundary));
}

// ---- 4. Single-Task Live Claimability Preflight (`GET /api/v1/tasks/:id/claimability`) ------------

export function checkTaskClaimability(
  ctx: Ctx,
  taskId: string,
  callerInput: CallerFilterInput & { boundary?: string } = {},
): Record<string, unknown> | null {
  const row = taskRow(ctx, taskId);
  if (!row) return null;

  const staticIdx = getStaticOpenTaskIndex(ctx);
  const live = buildLiveOverlay(ctx, staticIdx);
  const caller = buildCallerOverlay(ctx, live, callerInput);
  const boundary = callerInput.boundary ?? newBoundary();
  const indexed = staticIdx.byId.get(row.id);
  const reviewKinds = new Set(ctx.policy.leases.review_kinds ?? []);

  const holders = live.holdersByTask.get(row.id) ?? [];
  const fulfilledCount = live.fulfilledByTask.get(row.id) ?? 0;
  const isFocusLab = isFocusLabTask(row);
  const pendingReservations = live.reservationsByTask.get(row.id) ?? [];
  const reservation =
    (caller.person ? pendingReservations.find((r) => r.holder === caller.person!.id) : undefined) ??
    pendingReservations[0] ??
    null;
  const ownedRes = Boolean(reservation && caller.person && reservation.holder === caller.person.id);
  const otherReservations = caller.person
    ? pendingReservations.filter((r) => r.holder !== caller.person!.id)
    : pendingReservations;
  const openSlots = Number(row.slots) === UNBOUNDED ? Number.POSITIVE_INFINITY : Math.max(0, Number(row.slots) - holders.length - fulfilledCount);
  const callerLease = caller.person ? holders.find((h) => h.id === caller.person!.id) ?? null : null;
  const inBacklog = isBacklogged(ctx, row);
  const willPromote = inBacklog && live.backlogClaimAllowed;

  const reasons: string[] = [];
  let availability: TaskAvailability = "available";
  let unlockAt: string | null = null;
  let retryAfterSeconds: number | null = null;

  const st = liveState(ctx, row, { active: holders.length, fulfilled: fulfilledCount });
  if (reviewKinds.has(row.kind)) {
    reasons.push("review-tasks-are-assigned-only");
  }
  if (row.kind === UNSOLICITED) {
    // Unsolicited finding is claimable by ID, though not in the browse map.
    availability = "available";
  } else if (row.base_state === "paused" || live.globalPaused || live.pausedKinds.has(row.kind) || live.pausedTasks.has(row.id)) {
    availability = "paused";
    reasons.push("task-paused");
  } else if (row.base_state !== "open" || st === "done" || (!isFocusLab && live.answered.has(row.id))) {
    availability = "done";
    reasons.push("answered");
  } else if (st === "awaiting-outcome" || (live.strictSet.has(row.kind) && !isFocusLab && live.inReview.has(row.id))) {
    availability = "in-review";
    reasons.push("answer-in-review");
  } else {
    const embargo = questionPickEmbargo(ctx, row, live.now);
    const blockedByOtherRes = isFocusLab
      ? !ownedRes && otherReservations.length >= openSlots && otherReservations.length > 0
      : Boolean(reservation && !ownedRes);
    const blockingRes = isFocusLab ? otherReservations[0] ?? null : reservation;
    if (embargo) {
      availability = "queue-window";
      unlockAt = embargo.unlockAt;
      retryAfterSeconds = embargo.retryAfterSeconds;
      reasons.push("question-queue-window");
    } else if (blockedByOtherRes && blockingRes) {
      availability = "reserved";
      retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(blockingRes.expires_at) - live.now.getTime()) / 1000));
      reasons.push("reserved-pending-confirmation");
    } else if (st === "full" || (isExclusiveLeaseTask(ctx, row) && holders.length > 0)) {
      availability = "leased";
      if (!callerLease) reasons.push("in-progress");
      else reasons.push("already-leased-by-caller");
    } else if (row.available_at > live.nowIso) {
      availability = "paused";
      reasons.push("not-yet-available");
    } else if (inBacklog && !live.backlogClaimAllowed) {
      availability = "paused";
      reasons.push("backlog");
    } else {
      const dup = duplicateWithheld(ctx, row);
      if (dup) {
        availability = dup.kind === "duplicate-answered" ? "done" : "leased";
        reasons.push(`${dup.kind}: ${dup.otherId}`);
      } else if (ownedRes) {
        availability = "reserved";
      } else if (holders.length > 0 && !isFocusLab) {
        availability = "leased";
      }
    }
  }

  let needsProfileOverride = false;
  const overrideReasons: string[] = [];
  const noteCapabilityGap = (reason: string, overridable: boolean) => {
    if (overridable) {
      needsProfileOverride = true;
      if (!overrideReasons.includes(reason)) overrideReasons.push(reason);
    }
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  if (caller.guardrailHeld?.has(row.id) || (callerInput.model && heldFromAgent(ctx, { model: callerInput.model }) && isGuardrailHeld(ctx, row.id))) {
    reasons.push("guardrail-held");
  }
  if (caller.person && caller.cap) {
    if (caller.standing?.pick_blocked_reason) {
      if (!(caller.standing.pick_blocked_reason === "picked-leases" && (ownedRes || !isCountedSelfPickTask(row)))) {
        reasons.push(caller.standing.pick_blocked_reason);
      }
    }
    if (isCountedSelfPickTask(row) && caller.cooldownTasks.has(row.id)) {
      reasons.push("same-task-pick-cooldown");
    }
    if (
      ctx.policy.leases.finding_producing_kinds.includes(row.kind) &&
      !isDirected(ctx, row) &&
      caller.reviewDebtBlocksFindings
    ) {
      reasons.push("review-debt");
    }
    const e = eligibleFor(ctx, caller.person, row, caller.cap, {
      probation: caller.probationOn,
      conflicted: caller.conflicted,
      preload: caller.preload,
    });
    if (!e.ok && e.reason) {
      const overridable = !caller.hasExplicitCapability && (e.reason === "tools" || e.reason === "track");
      noteCapabilityGap(e.reason, overridable);
    }
  } else {
    // An anonymous caller with no filter still has no declared tools and only the always-eligible general track.
    const cap = caller.cap ?? { tools: [], tracks: ["general"] };
    const haveTools = new Set(cap.tools.map(toolKey));
    const needTools = parseJson<string[]>(row.tools, []).map(toolKey).filter((k) => k && k !== "none");
    const overridable = !caller.hasExplicitCapability;
    if (needTools.some((k) => !haveTools.has(k))) noteCapabilityGap("tools", overridable);
    if (row.skill_track !== "general" && !cap.tracks.includes(row.skill_track)) noteCapabilityGap("track", overridable);
  }

  const claimable = reasons.length === 0 && !needsProfileOverride;
  // Browser reservations without a profile may still reserve a tool/track task so the agent can pass a profile at claim.
  const reservableInBrowser = reasons.length === 0 || (needsProfileOverride && reasons.every((r) => overrideReasons.includes(r)));

  const targets = indexed?.targets ?? parseJson<string[]>(row.targets, []);
  const pins = indexed?.pins ?? parseJson<string[]>(row.pins, []);
  const toolsNeeded = indexed?.tools_needed ?? parseJson<string[]>(row.tools, []);
  const trusted = indexed
    ? indexed.trusted
    : (row.scope_by_maintainer === 1 && row.synthetic === 0) || Boolean(row.subject?.endsWith("#digest"));
  const rawTitle = indexed ? indexed.neutral_title : trusted ? taskDisplayTitle(row) : neutralizeForContext(row.title);
  const rawExcerpt = indexed
    ? indexed.neutral_excerpt
    : trusted
      ? firstLineSummary(row.scope, 280)
      : neutralizeForContext(firstLineSummary(row.scope, 280));
  const authorId = indexed?.author_for_envelope ?? (parseJson<number[]>(row.subject_authors, [])[0] ?? null);

  const includeAlts = !claimable && !callerLease;
  const alternatives = includeAlts
    ? suggestAlternatives(ctx, row.id, { ...callerInput, boundary, limit: 4 })
    : [];

  return {
    generated_at: live.nowIso,
    boundary,
    task_id: row.id,
    kind: row.kind,
    availability,
    claimable,
    reservable_in_browser: reservableInBrowser,
    needs_profile_override: needsProfileOverride,
    reasons,
    ...(retryAfterSeconds !== null ? { retry_after: retryAfterSeconds } : {}),
    ...(unlockAt ? { unlock_at: unlockAt } : {}),
    ...(callerLease ? { caller_active_lease_id: callerLease.lease } : {}),
    active_holders: holders.map((h) => ({ id: h.id, login: h.login, lease: h.lease, expires_at: h.expires_at })),
    reservation: reservation
      ? {
          holder_login: reservation.holder_login,
          expires_at: reservation.expires_at,
          ttl_seconds: Math.max(1, Math.ceil((Date.parse(reservation.expires_at) - live.now.getTime()) / 1000)),
          owned_by_caller: ownedRes,
          ...(ownedRes ? { reservation_id: reservation.id } : {}),
        }
      : null,
    requirements: {
      min_tier: row.min_tier,
      skill_track: row.skill_track,
      tools_needed: toolsNeeded,
      points_basis: row.points_basis,
      deliverable: trusted
        ? row.deliverable
        : envelope(neutralizeForContext(row.deliverable), `${row.id}#deliverable`, authorId, boundary),
      slots: Number(row.slots),
      active: holders.length,
      fulfilled: fulfilledCount,
      in_backlog: inBacklog,
      will_promote_on_claim: willPromote,
    },
    classification: indexed
      ? {
          area: indexed.area,
          area_title: indexed.area_title,
          sublayer: indexed.sublayer,
          sublayer_title: indexed.sublayer_title,
          topics: serializeTopics(indexed.topics, boundary),
          targets,
          pins,
        }
      : {
          area: null,
          area_title: null,
          sublayer: null,
          sublayer_title: null,
          topics: [],
          targets,
          pins,
        },
    preview: {
      trusted,
      title: trusted ? rawTitle : envelope(rawTitle, row.id, authorId, boundary),
      excerpt: trusted ? rawExcerpt : envelope(rawExcerpt, `${row.id}#excerpt`, authorId, boundary),
    },
    claim_command: `Get ${ctx.config.siteOrigin}/protocol.txt and claim ${row.id} for me (confirm the active lease with the Task API before starting any investigation).`,
    ...(alternatives.length > 0 ? { alternatives } : {}),
    ...(caller.standing ? { caller_standing: caller.standing } : {}),
  };
}
