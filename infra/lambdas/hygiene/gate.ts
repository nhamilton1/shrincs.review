// `shrincs-gate` core for the `hygiene` handler (01 §5.9, REQ-212, 541, 563, 564, 576, 577, 581, 711, 721, 742, 754,
// 755, 1211, 1218; 03 §2.3 D–E). Pure decision logic: GitHub and Task API access are injected by the handler.
// The check-run output carries only structured fields generated here (REQ-577) — never free text from the PR.
import { checkPr, type CommitInput, type PrFile, type PrForm } from "../../../checker/src/pr.ts";
import { parseFrontMatter } from "../../../checker/src/frontmatter.ts";
import { SEQ_ID } from "../../../checker/src/ids.ts";
import { checkFollowUpCap, checkFollowUpCreated } from "../../../checker/src/follow-ups.ts";
import { lintContent } from "../../../checker/src/lint-content.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import type { Policy } from "../../../checker/src/policy.ts";
import type { TaskKind, Tier } from "../../../checker/src/model.ts";

export type ReasonCode =
  | "ok" | "no-form" | "tier-t0" | "no-lease" | "limit-open-prs" | "lease-unverified" | "schema" | "naming" | "trailers"
  | "paths" | "file-size" | "notification-lint" | "approval-required" | "platform-approval-required" | "superseded"
  | "id-not-reserved" | "orchestrator-identity";

export interface LeaseVerification {
  /**
   * `unreachable` when the Task API could not be asked (REQ-564: the PR is not closed for that). `unnamed` when a
   * review PR names no lease at all (no `lease:` in the PR form or the review record): a form field the author can
   * fix by editing the PR, so the PR fails `no-lease` but stays open (issue 1181).
   */
  status: "active" | "grace" | "none" | "unnamed" | "unreachable";
  lease?: string;
  owns_finding_id?: boolean;
  task_kind?: TaskKind;
  /**
   * IDs reserved to the lease or its holder (issue 1166). Undefined when the Task API did not report them (an older
   * API): the reservation check is skipped then.
   */
  reserved_ids?: string[];
}

export interface Approval {
  user_id: number;
  tier: Tier;
  maintainer: boolean;
  /** Approver authored, reviewed or is otherwise involved with the PR's subject (REQ-813 "uninvolved"). */
  involved: boolean;
}

export interface GateInput {
  event: "pull_request" | "merge_group";
  pr: { number: number; head_sha: string; branch: string; title: string; body: string; author_id: number; author_login: string };
  commits: CommitInput[];
  files: PrFile[];
  /** The file list stops short of the PR's changed-file count (GitHub lists at most 3000 files). */
  filesIncomplete?: boolean;
  /** Text of added/changed content files (path → text), for content lint. */
  contents: Record<string, string>;
  form?: PrForm;
  author: { tier: Tier; open_prs: number; maintainer: boolean; open_prs_limit?: number };
  lease: LeaseVerification;
  approvals: Approval[];
  /** Schema/link issues from `validate` on the merged tree, restricted to changed paths. */
  treeIssues: Issue[];
  sameRepository?: boolean;
  /** GitHub bot user ID, distinct from the App and installation IDs. */
  orchestratorBotUserId?: string;
  /** Gate clock (ISO 8601), for the follow-up `created` bound (ADR 0016); defaults to the current time. */
  now?: string;
}

export interface GateDecision {
  conclusion: "success" | "failure";
  reasons: ReasonCode[];
  issues: { path: string; rule: string }[]; // structured only: no messages derived from PR text
  labels: { add: string[]; remove: string[] };
  close: ReasonCode | null;
  /** Fixed-format lines for the check-run output, built from numbers and reason codes only (REQ-577). */
  notes: string[];
  /** Present for finding PRs that pass `submission-gate` (REQ-1211): the handler posts it to `/internal/events`. */
  intake: { finding_id: string; pr: number; head_sha: string; author_id: number } | null;
  summary: { status: string; reasons: ReasonCode[]; error_count: number; flag_count: number; head_sha: string };
}

/**
 * Reasons that wait on other people, not on the author: approvals (REQ-755, REQ-753) and an unreachable Task API
 * (REQ-564). A new commit cannot clear them, so a gate that fails only for these does not count as the author's
 * failing PR (protocol 5.2 attention list, 7.5 staleness; issue 1131).
 */
export const WAITING_REASONS: ReadonlySet<string> = new Set(["ok", "approval-required", "platform-approval-required", "lease-unverified"]);

/** Whether a failing gate waits only on others: its reason codes (from a decision or a check-run summary) are all waits. */
export function waitsOnOthers(reasons: readonly string[]): boolean {
  return reasons.length > 0 && reasons.every((r) => WAITING_REASONS.has(r));
}

/** Marks a PR that waits for its author to be back under the open-PR limit; it is checked again when one of the author's PRs closes. */
export const OPEN_PR_LIMIT_LABEL = "hygiene:open-pr-limit";

/** Tiers whose approval counts towards the two peer approvals on tasks/, leads/ and baseline/ (REQ-755). */
const APPROVER_TIERS: ReadonlySet<Tier> = new Set<Tier>(["T3"]);
const LAUNCH_APPROVER_TIERS: ReadonlySet<Tier> = new Set<Tier>(["T2", "T3"]);

const LEASE_FREE_KINDS = new Set(["withdrawal", "amendment", "proposal", "maintainer", "orchestrator"]);

/** Rule of a new record whose sequential ID is not reserved to the PR's lease or author (issue 1166). */
export const ID_NOT_RESERVED = "gate.id-not-reserved";
/** Prefixes of the sequential IDs the Task API hands out per lease or person (`POST /ids/reserve`, lease issue). */
const RESERVED_PREFIXES = new Set(["FND", "REV", "GRV", "LEAD", "TASK", "PRF", "TVS", "ADP", "QST"]);

/**
 * New records (added or renamed files) whose front-matter `id` is a sequential ID of a reserved prefix that is not in
 * `reserved`. Two PRs that pick the same unreserved number both pass review and collide at merge (issue 1166:
 * GRV-000057 was reserved to one lease and used, unreserved, by another PR).
 */
export function unreservedRecordIds(files: PrFile[], contents: Record<string, string>, reserved: ReadonlySet<string>): { path: string; id: string }[] {
  const out: { path: string; id: string }[] = [];
  for (const f of files) {
    if (f.status !== "added" && f.status !== "renamed") continue;
    const text = contents[f.path];
    if (text === undefined) continue;
    let id: unknown;
    try {
      id = parseFrontMatter(text, f.path).data.id;
    } catch {
      continue; // not a record (evidence, notes); the validator reports broken records
    }
    if (typeof id !== "string" || !SEQ_ID.test(id) || !RESERVED_PREFIXES.has(id.split("-")[0] ?? "")) continue;
    if (!reserved.has(id)) out.push({ path: f.path, id });
  }
  return out;
}

function reasonFor(rule: string): ReasonCode {
  if (rule === ID_NOT_RESERVED) return "id-not-reserved";
  if (rule.startsWith("pr.trailer") || rule === "pr.commit-count") return "trailers";
  if (rule.startsWith("pr.")) return "naming";
  if (rule.startsWith("paths.")) return "paths";
  if (rule.startsWith("size.")) return "file-size";
  if (rule.startsWith("notify.")) return "notification-lint";
  return "schema";
}

export function evaluateGate(input: GateInput, policy: Policy): GateDecision {
  const reasons = new Set<ReasonCode>();
  const add = new Set<string>();
  const remove = new Set<string>();
  let close: ReasonCode | null = null;
  const notes: string[] = [];

  // Blank PR body → no-form (REQ-721). Owner decision 2026-12-12 (launch phase, issue 1181): the author can fill
  // in the form by editing the PR, so the gate fails and the PR stays open; it is checked again on the edit.
  if (input.pr.body.trim() === "") {
    reasons.add("no-form");
    if (input.event === "pull_request") notes.push("no-form: the pull request body is blank. Fill in the PR form of your task-kind template and edit the pull request; it stays open and is checked again on the edit.");
  }

  const r = checkPr(
    {
      branch: input.pr.branch, title: input.pr.title, body: input.pr.body, commits: input.commits, files: input.files,
      form: input.form, taskKind: input.lease.task_kind, filesIncomplete: input.filesIncomplete,
      leaseFreeGraphCuration: input.author.tier === "T2" || input.author.tier === "T3",
    },
    policy,
  );
  // ADR 0016: at most `follow_ups.per_pr` follow-up questions across the PR's changed records.
  const errors = [...r.issues, ...checkFollowUpCap(input.contents, policy), ...checkFollowUpCreated(input.contents, input.files, input.now ?? new Date().toISOString()), ...input.treeIssues].filter((i) => i.level === "error");
  for (const e of errors) reasons.add(reasonFor(e.rule));

  const kind = r.branch?.kind;
  const isRecordPr = !r.platform && kind !== "maintainer";

  // Tier and open-PR limits (REQ-212, §7.5).
  if (isRecordPr && input.author.tier === "T0" && !input.author.maintainer) {
    reasons.add("tier-t0");
    close ??= "tier-t0";
  }
  const tierLimit = policy.tiers.tiers[input.author.tier]?.open_prs ?? 0;
  // A throughput profile (ADR 0020) may raise, never lower, the open-PR limit.
  const limit = Math.max(tierLimit, input.author.open_prs_limit ?? 0);
  // Enforcing the cap on merge groups would block the very merges that bring the author back under the limit.
  // Owner decision 2026-12-12: over the cap the gate fails, but the PR is never closed for it. It stays open with
  // a label and passes when it is evaluated again with the author back under the cap.
  if (input.event === "pull_request" && isRecordPr && !input.author.maintainer && input.author.tier !== "T0" && input.author.open_prs > limit) {
    reasons.add("limit-open-prs");
    add.add(OPEN_PR_LIMIT_LABEL);
    notes.push(`limit-open-prs: the author has ${input.author.open_prs} open pull requests and the limit is ${limit}. This pull request stays open. It is checked again when one of the author's pull requests is merged or closed, and on any push or edit.`);
  } else if (input.event === "pull_request") remove.add(OPEN_PR_LIMIT_LABEL);

  // Lease (REQ-564: an unreachable API marks the PR, never closes it).
  const needsLease = isRecordPr && kind !== undefined && !LEASE_FREE_KINDS.has(kind) && !(kind === "deliverable" && input.lease.task_kind === "graph-curation" && (input.author.tier === "T2" || input.author.tier === "T3") && input.lease.status === "none");
  if (needsLease) {
    if (input.lease.status === "unreachable") {
      reasons.add("lease-unverified");
      add.add("hygiene:lease-unverified");
    } else if (input.lease.status === "unnamed") {
      // A missing form field, not a foreign or missing lease: fail, keep the PR open (issue 1181).
      reasons.add("no-lease");
      if (input.event === "pull_request") notes.push("no-lease: the PR form names no lease. Add the line `lease: LSE-<digits>` to the PR form and edit the pull request; it stays open and is checked again on the edit.");
    } else if (input.lease.status === "none" || (kind === "finding" && input.lease.owns_finding_id === false)) {
      reasons.add("no-lease");
      close ??= "no-lease";
    } else remove.add("hygiene:lease-unverified");
  }

  // Issue 1166: a new record's ID must be reserved to this PR's lease or its author. Fails, never closes: the author
  // reserves an ID, renames the record and pushes again.
  if (needsLease && (input.lease.status === "active" || input.lease.status === "grace") && input.lease.reserved_ids !== undefined) {
    for (const u of unreservedRecordIds(input.files, input.contents, new Set(input.lease.reserved_ids))) {
      const message = `${u.id} is not reserved to lease ${input.lease.lease ?? "?"} or to the pull request's author`;
      errors.push({ path: u.path, rule: ID_NOT_RESERVED, message, level: "error" });
      reasons.add("id-not-reserved");
      const prefix = u.id.split("-")[0] ?? "";
      notes.push(`id-not-reserved: ${u.id} is not reserved to lease ${input.lease.lease ?? "?"} or to the author of this pull request, so another pull request may use the same ID. Reserve one with POST /api/v1/ids/reserve {"prefix":"${prefix}","lease":"${input.lease.lease ?? "<LSE-id>"}"}, use the ID it returns for the record's file name and id, and push again.`);
    }
  }

  // Approval gate (REQ-755, REQ-813). Platform PRs rely on CODEOWNERS; we still report the state.
  if (r.branch?.kind === "orchestrator" && (input.sameRepository !== true || !Number.isSafeInteger(input.pr.author_id)
    || input.pr.author_id <= 0 || String(input.pr.author_id) !== input.orchestratorBotUserId)) {
    reasons.add("orchestrator-identity");
    notes.push("Orchestrator proposals require a verified orchestrator bot author and a head in this repository.");
  }
  if (r.approvalGated) {
    const humans = input.approvals.filter((a) => a.user_id !== input.pr.author_id && !a.involved);
    // Owner decision 2026-12-12 (ADR 0032 amendment): while `launch_open_tiers` is on, two uninvolved approvals
    // from T2 or above suffice; with the switch off the rule is two uninvolved T3 again.
    const peerTiers = policy.tiers.launch_open_tiers === true ? LAUNCH_APPROVER_TIERS : APPROVER_TIERS;
    const ok = humans.some((a) => a.maintainer) || humans.filter((a) => peerTiers.has(a.tier)).length >= 2;
    if (!ok) reasons.add("approval-required");
  }
  if (r.platform && !input.approvals.some((a) => a.maintainer && a.user_id !== input.pr.author_id)) reasons.add("platform-approval-required");

  // Content lint flags (REQ-576): label, never reject.
  let flags = 0;
  for (const [path, text] of Object.entries(input.contents)) flags += lintContent(text, path, policy.contentLint).filter((i) => i.level !== "error").length;
  if (flags > 0) add.add("hygiene:content-flag");
  else remove.add("hygiene:content-flag");

  const failing = [...reasons].filter((x) => x !== "lease-unverified");
  const conclusion = failing.length === 0 ? "success" : "failure";

  // submission-gate for findings (REQ-1211, 03 §2.3 A): T1+, valid lease owning the ID, lint clean.
  let intake: GateDecision["intake"] = null;
  const fid = r.branch?.finding;
  if (input.event === "pull_request" && kind === "finding" && fid && close === null && errors.length === 0
      && (input.lease.status === "active" || input.lease.status === "grace") && input.lease.owns_finding_id === true) {
    intake = { finding_id: fid, pr: input.pr.number, head_sha: input.pr.head_sha, author_id: input.pr.author_id };
  }

  const reasonList = conclusion === "success" ? (["ok", ...reasons] as ReasonCode[]) : ([...reasons] as ReasonCode[]);
  return {
    conclusion,
    reasons: reasonList,
    issues: errors.map((e) => ({ path: e.path, rule: e.rule })),
    labels: { add: [...add], remove: [...remove].filter((l) => !add.has(l)) },
    close,
    notes,
    intake,
    summary: { status: conclusion, reasons: reasonList, error_count: errors.length, flag_count: flags, head_sha: input.pr.head_sha },
  };
}
