// The live-state snapshot the task API exports (REQ-604, REQ-612, REQ-1303) and the site renders.
// Contract between api/ (producer: GET /api/v1/snapshot and data/api-manifest.json) and site/ (consumer at build time).
import type { AutoReviewVerdict } from "./auto-review.ts";
import type { ResearchBoard, ResearchCouncil } from "./research-whiteboard.ts";
import type { Envelope } from "./envelope.ts";
import type { FollowUpView } from "./follow-ups.ts";
import type { AgentDeclaration, FindingState, Severity, Tier, TaskState } from "./model.ts";
import type { LedgerReasonCode } from "./ledger-reasons.ts";

export interface SnapshotLease {
  id: string; // LSE-000001
  task: string;
  slot: number;
  holder: number;
  holder_login: string;
  kind: string;
  agent_declared: AgentDeclaration;
  issued_at: string;
  last_heartbeat_at: string;
  expires_at: string;
  hard_deadline: string;
  extensions_used: number;
  points_locked: number | null;
  state: "active" | "released" | "expired" | "fulfilled" | "revoked";
  release_reason?: string | null;
  reserved_ids: string[];
  submissions: string[];
  notes: { type: string; at: string; content: string }[]; // content is raw text; consumers must render as data
}

/**
 * A task as the API holds it. With the active task window on (ADR 0041) the snapshot does not list the open tasks
 * waiting in the backlog (`status.task_window.backlog` counts them): a task of `tasks/` without an entry here has
 * no lease and nothing fulfilled.
 */
export interface SnapshotTaskLive {
  id: string;
  state: TaskState;
  slots: number;
  active: number;
  fulfilled: number;
  holders: { id: number; login: string; lease: string }[];
  flagged?: boolean; // REQ-555
  // The fields below are present only on a task the API generated (no task file in the repo), so a reader that has
  // no file can still label it (issue 6058). A task with a file never carries them: the list stays small. Additive;
  // absent in older snapshots.
  title?: string;
  kind?: string;
  min_tier?: Tier;
  /** Left out when "general". */
  skill_track?: string;
  /** Left out when empty. */
  targets?: string[];
  /** Left out when 0. */
  priority?: number;
}

export interface SnapshotAuditEntry {
  seq: number;
  at: string;
  actor: string; // "u123" or component name
  op: string;
  object: string;
  prior_state: string | null;
  new_state: string | null;
  reason: string | null;
  request_id: string;
  prev_hash: string;
  hash: string;
}

export interface SnapshotLedgerEntry {
  seq: number;
  person: number;
  centipoints: number;
  event: string;
  subject: string;
  policy_version: string;
  at: string;
  agent?: AgentDeclaration | null;
  reverses?: number | null;
  /** Why a reversal or reconcile-adjust row adjusted an earlier entry; additive, absent on ordinary entries. */
  reason_code?: LedgerReasonCode;
  /** Human sentence naming the linked original entry; additive. */
  note?: string;
}

export interface SnapshotPerson {
  id: number;
  login: string;
  tier: Tier;
  tier_inputs: Record<string, number | string | boolean>;
  badge: boolean;
  maintainer: boolean;
  probation: boolean;
  /** Throughput profile in force (ADR 0020); null or absent when none. */
  throughput?: SnapshotThroughput | null;
  /** Where the tier comes from (ADR 0019). Absent in snapshots older than the field. */
  tier_source?: "computed" | "exception" | "maintainer";
  /** The exception in force, when tier_source is "exception". */
  exception?: { tier: Tier; issue: number; expires: string } | null;
  /** The public Implementer role (ADR 0025); null or absent when none. */
  implementer?: { scope: string[]; source: "roster" | "accepted"; since: string; expires: string | null; affiliation: string | null } | null;
}

export interface SnapshotThroughput {
  profile: string;
  expires: string;
  source: "governance" | "control" | "earned";
  limits: Record<string, number | null>;
}

export interface SnapshotIntake {
  id: string; // FND-id
  pr: number;
  pr_url: string;
  title: string;
  claim: string;
  finding_type: string;
  claimed_severity: Severity;
  author: number;
  author_login: string;
  received_at: string;
  state: Extract<FindingState, "intake" | "intake-rejected" | "withdrawn" | "redacted">;
}

export interface SnapshotStatus {
  generated_at: string;
  components: { name: string; state: "ok" | "degraded" | "down" | "paused" }[];
  mode: "normal" | "paused" | "degraded-no-leases";
  pauses: { scope: string; reason: string; since: string }[];
  /** minisign_signed: a signature over the current text verifies with the key valid for it (ADR 0028); minisign_key_id names that key. last_signed_version: the
   *  highest released version whose signature verifies (absent in snapshots from older API releases). */
  protocol: { version: string; sha256: string; minisign_pubkey: string | null; url: string; minisign_signed?: boolean; minisign_key_id?: string | null; last_signed_version?: string | null };
  limits: Record<string, unknown>;
  budget: { github_api: Record<string, number>; llm_month_usd: number; llm_cap_usd: number; job_hours_today: number; job_hours_cap: number };
  repo: { size_mb: number | null; commits_per_day: number | null; open_prs: number | null };
  incidents: { at: string; summary: string }[];
  audit_root?: { date: string; hash: string }[];
  /**
   * The active task window (ADR 0041). Present only while the window is on. `on_offer`: windowed tasks that can be
   * issued now; `active`: open windowed tasks in the active set, the ones held or awaiting an outcome included;
   * `backlog`: open tasks waiting, which `tasks` does not list.
   */
  task_window?: { enabled: true; size: number; refill_below: number; kinds: string[]; on_offer: number; active: number; backlog: number };
}

export interface SnapshotOrchestratorRun {
  id: string;
  at: string;
  inputs: Record<string, number>;
  actions: { type: string; object: string; inverse: string; status?: "planned" | "done" | "failed" }[];
  dry_run?: boolean;
  council?: ResearchCouncil;
  dropped: { type: string; reason: string }[];
  prs: string[];
  spend_usd: number;
}

/**
 * A follow-up question from a merged deliverable, as a derived proposed lead (ADR 0016). `title`, `question` and `why`
 * are untrusted envelopes; `points` is always 0 (credit is attribution only).
 */
export type SnapshotFollowUp = FollowUpView;

/** Ended leases of one task kind and declared model, and how many of them ended with a guardrail release (ADR 0043). */
export interface GuardrailRow { kind: string; model: string; ended: number; guardrail: number; rate: number }

/** A task on hold after guardrail releases (ADR 0043): open, but not issued to the models the hold covers. */
export interface GuardrailHeldTask {
  task: string; kind: string; subject: string | null; targets: string[]; state: string;
  /** When the first guardrail release on the task ended. */
  first_at: string;
  releases: number; people: number;
  /** Declared models that stopped on it (at most 12). */
  models: string[];
  /** Leases issued since the first stop that were fulfilled. */
  fulfilled_since: number;
}

/** GET /api/v1/guardrails and the snapshot's `guardrails` (ADR 0043). Public. */
export interface GuardrailStats {
  reason: string; centipoints: number; pay_per_person_per_day: number; note_required: boolean;
  total: { ended: number; guardrail: number };
  rows: GuardrailRow[]; truncated: boolean;
  hold_after_releases: number; held_from_model_pattern: string | null;
  held: GuardrailHeldTask[];
}

export interface SnapshotMirrorPublication {
  finding_id: string;
  mirror_key: string;
  mirror_repo: string;
  kind: "issue" | "draft-pr" | "fix-pr";
  github_number: number;
  github_url: string;
  branch: string | null;
  pinned_commit: string;
  state: "open" | "closed" | "merged";
  published_at: string;
  updated_at: string;
}

export interface SnapshotMirrorFeedbackEntry {
  id: string;
  finding_id: string;
  mirror_key: string;
  mirror_repo: string;
  github_number: number;
  actor_github_id: number;
  actor_login: string;
  actor_tier: "upstream_maintainer" | "implementer" | "shrincs_maintainer" | "trusted" | "community";
  authoritative: boolean;
  usefulness: "useful" | "not-useful" | "needs-info" | null;
  disposition: "confirmed" | "already-fixed" | "intended-behavior" | "noise" | "invalid" | "needs-repro" | null;
  severity_signal: "lower" | "higher" | null;
  body: Envelope | null;
  labels: string[];
  second_look_task: string | null;
  created_at: string;
}

export interface SnapshotMirrors {
  publications: SnapshotMirrorPublication[];
  feedback: SnapshotMirrorFeedbackEntry[];
}

export interface ApiSnapshot {
  schema: "shrincs-api-snapshot/1";
  generated_at: string;
  /** Number of ledger entries included in this snapshot (the public ledger watermark). */
  ledger_entry_count: number;
  /** Highest ledger sequence number in this snapshot, or null when the ledger is empty. */
  ledger_max_seq: number | null;
  status: SnapshotStatus;
  tasks: SnapshotTaskLive[];
  leases: SnapshotLease[];
  audit: SnapshotAuditEntry[];
  ledger: SnapshotLedgerEntry[];
  people: SnapshotPerson[];
  intake: SnapshotIntake[];
  orchestrator_runs: SnapshotOrchestratorRun[];
  research?: ResearchBoard;
  /** Derived follow-up leads from the last imported main (ADR 0016). Additive; absent in older snapshots. */
  follow_ups?: SnapshotFollowUp[];
  /** Implementer roster and add-only entries (ADR 0025). Public; additive; absent in older snapshots. */
  implementer?: SnapshotImplementer;
  /** Guardrail releases by task kind and model, and the tasks on hold (ADR 0043). Additive; absent in older snapshots. */
  guardrails?: GuardrailStats;
  /** Automatic AI designations (ADR 0035). Public; additive; absent in older snapshots. */
  designations?: SnapshotDesignation[];
  /** Signed offline runner execution attestations. Public; additive; absent in older snapshots. */
  execution_attestations?: SnapshotExecutionAttestation[];
  /** Questions put to the swarm through POST /api/v1/questions (ADR 0039). Public; additive; absent in older snapshots. */
  questions?: SnapshotQuestion[];
  /**
   * Findings whose escalation slots have closed for a review round (01 §5.11 step 4, ADR 1002 item 4): every slot
   * has a submitted review that is on `main`. Additive; absent in older snapshots (nothing closed).
   */
  escalations_closed?: SnapshotEscalationClosed[];
  /**
   * Whether two-stage automatic review is active on the API (reviews filed before a designation are input to
   * automatic review and do not settle a finding on their own). Additive; absent in older snapshots.
   */
  require_final_auto_review?: boolean;
  /** Clean organizational mirror publications and maintainer/trusted feedback (additive; absent in older snapshots). */
  mirrors?: SnapshotMirrors;
  /**
   * Resolved recorded time for each merged review, keyed by review ID (issue #56650): latest submission time for the
   * reserved review ID, else the lease end, else reviewer/subject history. Additive; absent in older snapshots. For a
   * snapshot that carries this field, a missing review ID means unresolved and must not fall back to the lease issue time.
   */
  review_recorded_at?: Record<string, string>;
}

export interface SnapshotEscalationClosed {
  finding: string;
  round: number;
}

/**
 * `DeriveContext.escalationClosed` from a snapshot, so a consumer of the snapshot (the site) derives the same finding
 * states as the API. Tolerates a snapshot without the field and malformed entries.
 */
export function escalationClosedFromSnapshot(snapshot: { escalations_closed?: unknown }): (findingId: string, round: number) => boolean {
  const list = Array.isArray(snapshot.escalations_closed) ? (snapshot.escalations_closed as Partial<SnapshotEscalationClosed>[]) : [];
  const closed = new Set(list.filter((e) => e && typeof e.finding === "string" && Number.isInteger(e.round)).map((e) => `${e.finding}#${e.round}`));
  return (findingId, round) => closed.has(`${findingId}#${round}`);
}

/**
 * `DeriveContext.requireFinalAutoReview` from a snapshot, so the site derives the same finding states as the API.
 * Uses the explicit flag when present; for older snapshots without it, treats any designation as two-stage mode.
 */
export function requireFinalAutoReviewFromSnapshot(snapshot: { require_final_auto_review?: unknown; designations?: unknown }): boolean {
  if (typeof snapshot.require_final_auto_review === "boolean") return snapshot.require_final_auto_review;
  return Array.isArray(snapshot.designations) && snapshot.designations.some((d) => d && typeof (d as { object?: unknown }).object === "string");
}

const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/** A full ISO-8601 instant with a timezone and a real calendar date/time (not a date alone or a rolled-over date). */
function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day > monthDays) return false;
  const zone = match[8]!;
  if (zone !== "Z") {
    const zoneHour = Number(zone.slice(1, 3));
    const zoneMinute = Number(zone.slice(4, 6));
    if (zoneHour > 23 || zoneMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

interface ParsedReviewRecordedAt {
  present: boolean;
  byReview: ReadonlyMap<string, string>;
  problems: string[];
}

function parseReviewRecordedAt(snapshot: { review_recorded_at?: unknown }): ParsedReviewRecordedAt {
  const absent: ParsedReviewRecordedAt = { present: false, byReview: new Map(), problems: [] };
  if (!Object.hasOwn(snapshot, "review_recorded_at") || snapshot.review_recorded_at === undefined) return absent;
  const raw = snapshot.review_recorded_at;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { present: true, byReview: new Map(), problems: ["review_recorded_at is not an object"] };
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    return { present: true, byReview: new Map(), problems: ["review_recorded_at is not a plain object"] };
  }
  const byReview = new Map<string, string>();
  const problems: string[] = [];
  for (const id of Object.keys(raw)) {
    if (!id) {
      problems.push("review_recorded_at has an empty review ID");
      continue;
    }
    const value = (raw as Record<string, unknown>)[id];
    if (!isIsoTimestamp(value)) {
      problems.push(`review_recorded_at entry ${JSON.stringify(id)} is not an ISO timestamp`);
      continue;
    }
    byReview.set(id, value);
  }
  return { present: true, byReview, problems };
}

/** Problems with the optional `review_recorded_at` snapshot field; absent (legacy) and valid maps have none. */
export function reviewRecordedAtProblems(snapshot: { review_recorded_at?: unknown }): string[] {
  return parseReviewRecordedAt(snapshot).problems;
}

/**
 * `DeriveContext.reviewRecordedAt` from a snapshot (issue #56650). Returns `undefined` only when the field is absent
 * (older snapshot: the caller may keep its claim-time fallback). When present, returns a validated read-only lookup:
 * an unresolved review ID is `undefined` and must not fall back. A malformed map or timestamp throws.
 */
export function reviewRecordedAtFromSnapshot(snapshot: { review_recorded_at?: unknown }): ((reviewId: string) => string | undefined) | undefined {
  const parsed = parseReviewRecordedAt(snapshot);
  if (parsed.problems.length > 0) throw new Error(`malformed snapshot review_recorded_at: ${parsed.problems.join("; ")}`);
  if (!parsed.present) return undefined;
  const byReview = parsed.byReview;
  return (reviewId) => byReview.get(reviewId);
}

export interface SnapshotExecutionAttestation {
  object: string;
  content_hash: string;
  job_type: string;
  status: "passed" | "failed" | "skipped" | "timeout" | "error";
  exit_code: number;
  duration_s: number;
  toolchain_digest: string | null;
  log_excerpt: string;
  check_url: string | null;
  at: string;
  delivery_key: string;
}

export interface SnapshotDesignation {
  object: string;
  kind: "finding" | "object";
  verdict: AutoReviewVerdict;
  severity: string | null;
  confidence: number;
  duplicate_of: string | null;
  citations: { pin: string; path: string; lines?: string; check: string; note?: string; panel_counts?: Record<"supports" | "contradicts" | "not-found", number> }[];
  reasoning: string;
  model: string;
  cost_usd: number;
  effect: "decides" | "provisional";
  status: "decided" | "provisional" | "confirmed";
  confirmed_by: string | null;
  confirmed_at: string | null;
  at: string;
  automatic: true;
}

/**
 * A question put to the swarm by a signed-in person at T1 or above (ADR 0039). `title`, `question` and `why` are
 * untrusted envelopes (protocol Part 8). Each one opened a lead-research task (`task`) that the asker cannot claim.
 */
export interface SnapshotQuestion {
  id: string;
  label: "Question";
  asker: number;
  asker_login: string | null;
  at: string;
  targets: string[];
  /** The lead-research task the question opened (subject `<id>#question`). */
  task: string | null;
  /** The task's live state (open, full, awaiting-outcome, done, ...). */
  task_state: string | null;
  /** open until the task is done or retired. */
  state: "open" | "closed";
  priority: number | null;
  title: Envelope;
  question: Envelope;
  why: Envelope | null;
}

/** Public implementer data. Reservations are never in a snapshot (ADR 0025). */
export interface SnapshotImplementer {
  roster: { id: number; login: string | null; label: string; scope: string[]; source: "roster" | "accepted"; since: string; expires: string | null; affiliation: string | null }[];
  entries: SnapshotImplementerEntry[];
}

export interface SnapshotImplementerEntry {
  id: string;
  label: string;
  kind: "context" | "addressed" | "second-look" | "focus" | "answer" | "verified-fixed";
  subject: string;
  author: number;
  author_login: string | null;
  version: number;
  supersedes: string | null;
  superseded_by: string | null;
  category: string | null;
  link: string | null;
  round_task: string | null;
  at: string;
  body: Envelope;
}

export function emptySnapshot(now = new Date().toISOString()): ApiSnapshot {
  return {
    schema: "shrincs-api-snapshot/1",
    generated_at: now,
    ledger_entry_count: 0,
    ledger_max_seq: null,
    status: {
      generated_at: now,
      components: [],
      mode: "normal",
      pauses: [],
      protocol: { version: "unknown", sha256: "", minisign_pubkey: null, url: "" },
      limits: {},
      budget: { github_api: {}, llm_month_usd: 0, llm_cap_usd: 1000, job_hours_today: 0, job_hours_cap: 40 },
      repo: { size_mb: null, commits_per_day: null, open_prs: null },
      incidents: [],
    },
    tasks: [],
    leases: [],
    audit: [],
    ledger: [],
    people: [],
    intake: [],
    orchestrator_runs: [],
    follow_ups: [],
  };
}
