// `hygiene` handler (03 §2.3 D, 01 §5.9): turns a normalized webhook event into one `shrincs-gate` check run,
// label changes, a close with a reason code, and (for finding PRs passing submission-gate) an intake event to the
// Task API. GitHub and Task API access are injected ports so this stays testable without network or AWS SDKs.
// The handler holds no LLM key and never posts PR comments (REQ-762): output is the check run + labels only.
import { parseFrontMatter } from "../../../checker/src/frontmatter.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import type { Policy } from "../../../checker/src/policy.ts";
import { parseBranch, type CommitInput, type PrFile, type PrForm } from "../../../checker/src/pr.ts";
import type { TaskKind, Tier } from "../../../checker/src/model.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { evaluateGate, type Approval, type GateDecision, type LeaseVerification } from "./gate.ts";

export const CHECK_NAME = "shrincs-gate";
// ADR 0036: the gate on a merge group waits for this job of .github/workflows/ci.yml.
export const CI_CHECK_NAME = "ci-merge-group";
export const CI_APP_SLUG = "github-actions";
/** The App that posts `shrincs-gate`; same default as merge-queue/main.ts. */
export const GATE_APP_SLUG = "shrincs-review-bot";
/** `external_id` prefix of a gate run opened for a merge group; the queue branch follows it. */
export const MERGE_GROUP_EXTERNAL_ID = "merge-group:";
const QUEUE_PREFIX = "gh-readonly-queue/";
// The queue branch goes into check-run text, so only plain ref characters are accepted (REQ-577).
const REF_CHARS = /^[A-Za-z0-9._/-]+$/;

export interface PrDetails {
  number: number;
  head_sha: string;
  head_ref: string;
  title: string;
  body: string | null;
  author_id: number;
  author_login: string;
  /** `open` / `closed` from GitHub; review events carry no PR state, so they check this. */
  state?: string;
  /** GitHub's count of changed files; the file listing stops at 3000. Unknown counts as incomplete. */
  changed_files?: number;
}

export interface GithubPort {
  getPr(number: number): Promise<PrDetails>;
  listCommits(number: number): Promise<CommitInput[]>;
  listFiles(number: number): Promise<PrFile[]>;
  /** File text at a commit; undefined when missing or not text. */
  readFile(sha: string, path: string): Promise<string | undefined>;
  listApprovals(number: number): Promise<{ user_id: number }[]>;
  /** PRs for a head SHA in a merge_group batch. */
  prsForMergeGroup(headSha: string): Promise<number[]>;
  isMaintainer(userId: number): Promise<boolean>;
  postCheckRun(run: { name: string; head_sha: string; conclusion: "success" | "failure"; output: { title: string; summary: string } }): Promise<void>;
  /** Create the check as in_progress; resolves to its id. */
  openCheckRun(run: { name: string; head_sha: string; external_id: string; output: { title: string; summary: string } }): Promise<number>;
  completeCheckRun(id: number, r: { conclusion: "success" | "failure"; output: { title: string; summary: string } }): Promise<void>;
  /** Every check run named `name` on `sha`: all apps, all attempts. */
  listCheckRuns(sha: string, name: string): Promise<{ id: number; status: string; conclusion: string | null; app_slug: string | null; suite_id: number | null; external_id: string | null }[]>;
  /** Check suites on `sha`, all apps. `head_branch` is null for a commit pushed to a fork. */
  listCheckSuites(sha: string): Promise<{ id: number; app_slug: string | null; head_branch: string | null; status: string | null }[]>;
  /** True when `sha` is the tip of a `gh-readonly-queue/` branch of this repository. */
  isMergeQueueTip(sha: string): Promise<boolean>;
  setLabels(number: number, change: { add: string[]; remove: string[] }): Promise<void>;
  close(number: number, reason: string): Promise<void>;
}

export interface LeaseVerifyResponse {
  valid: boolean;
  reason: string;
  in_grace?: boolean;
  holder_tier?: string;
  kind?: string;
  reserved_ids?: string[];
}

export interface TaskApiPort {
  /** GET /internal/leases/verify (HMAC). Throws when the API is unreachable. */
  verifyLease(q: { lease: string; holder: number; finding?: string }): Promise<LeaseVerifyResponse>;
  /** POST /internal/events (HMAC). */
  postEvent(ev: Record<string, unknown>): Promise<void>;
  /** Contributor tier and open PR count, from the API's people/prs tables. Throws when unreachable. */
  /** `open_prs_limit`: the per-person limit when a throughput profile raises it (ADR 0020); else the tier default. */
  person(id: number): Promise<{ tier: Tier; open_prs: number; open_prs_limit?: number }>;
  /** Tier and involvement of each approver with this PR's subject (REQ-813). */
  approvers(pr: number, ids: number[], subject?: { author: number; commits: CommitInput[] }): Promise<{ user_id: number; tier: Tier; involved: boolean }[]>;
}

export interface HygieneDeps {
  policy: Policy;
  github: GithubPort;
  api: TaskApiPort;
  /** `validate` on the merged tree, restricted to changed paths. */
  validateTree(headSha: string, paths: string[]): Promise<Issue[]>;
  repoUrl: string; // https://github.com/<CONTENT_REPO>, from configuration (ADR 0001)
}

/**
 * Parse the fenced `key: value` blocks of the PR template (.github/pull_request_template.md).
 * `none` and empty values are treated as absent. Unknown keys are ignored.
 */
export function parsePrForm(body: string): PrForm {
  const out: PrForm = {};
  const keys = new Set<keyof PrForm>(["task", "lease", "finding", "review", "subject"]);
  for (const block of body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const ln of (block[1] ?? "").split("\n")) {
      const m = /^\s*([a-z_]+)\s*:\s*(\S*)\s*$/.exec(ln);
      if (!m) continue;
      const k = m[1] as keyof PrForm;
      const v = m[2] ?? "";
      if (keys.has(k) && v !== "" && v !== "none") out[k] = v;
    }
  }
  return out;
}

async function verify(deps: HygieneDeps, pr: PrDetails): Promise<LeaseVerification> {
  const b = parseBranch(pr.head_ref);
  if (!b?.lease) return { status: "none" };
  let r: LeaseVerifyResponse;
  try {
    r = await deps.api.verifyLease({ lease: b.lease, holder: pr.author_id, finding: b.finding });
  } catch {
    return { status: "unreachable" };
  }
  const kind = r.kind as TaskKind | undefined;
  if (r.reason === "finding-id-not-reserved") return { status: "active", lease: b.lease, owns_finding_id: false, task_kind: kind };
  if (!r.valid) return { status: "none", lease: b.lease, task_kind: kind };
  return { status: r.in_grace ? "grace" : "active", lease: b.lease, owns_finding_id: b.finding ? true : undefined, task_kind: kind };
}

const TEXT = /\.(?:md|ya?ml|json|txt|lean|v|toml|csv)$/;

async function evaluatePr(deps: HygieneDeps, event: "pull_request" | "merge_group", number: number): Promise<{ pr: PrDetails; decision: GateDecision }> {
  const gh = deps.github;
  const pr = await gh.getPr(number);
  const [commits, files, rawApprovals, lease] = await Promise.all([gh.listCommits(number), gh.listFiles(number), gh.listApprovals(number), verify(deps, pr)]);
  const maintainer = await gh.isMaintainer(pr.author_id);
  let author: { tier: Tier; open_prs: number; open_prs_limit?: number };
  try {
    author = await deps.api.person(pr.author_id);
  } catch {
    // Unknown tier when the API is down: treat as T1 so the PR is marked (lease-unverified) rather than closed.
    author = { tier: "T1", open_prs: 0 };
  }
  const ids = rawApprovals.map((a) => a.user_id);
  let approvals: Approval[] = [];
  if (ids.length > 0) {
    // Fails closed: when the API cannot answer, no approval counts.
    const info = await deps.api.approvers(number, ids, { author: pr.author_id, commits }).catch(() => []);
    approvals = await Promise.all(info.map(async (a) => ({ ...a, maintainer: await gh.isMaintainer(a.user_id) })));
  }
  const changed = files.filter((f) => f.status !== "removed");
  const contents: Record<string, string> = {};
  for (const f of changed) {
    if (!TEXT.test(f.path)) continue;
    const t = await gh.readFile(pr.head_sha, f.path);
    if (t !== undefined) contents[f.path] = t;
  }
  const treeIssues = await deps.validateTree(pr.head_sha, changed.map((f) => f.path));
  const body = pr.body ?? "";
  const decision = evaluateGate({
    event,
    pr: { number, head_sha: pr.head_sha, branch: pr.head_ref, title: pr.title, body, author_id: pr.author_id, author_login: pr.author_login },
    commits, files, filesIncomplete: pr.changed_files === undefined || files.length < pr.changed_files,
    contents, form: parsePrForm(body), author: { ...author, maintainer }, lease, approvals, treeIssues,
    orchestrator: pr.head_ref.startsWith("orchestrator/"),
  }, deps.policy);
  return { pr, decision };
}

/** Check-run text is built only from structured fields (REQ-577): reason codes, rule IDs and paths. */
export function checkOutput(d: GateDecision): { title: string; summary: string } {
  const lines = [`status: ${d.summary.status}`, `reasons: ${d.summary.reasons.join(", ")}`, `errors: ${d.summary.error_count}`, `flags: ${d.summary.flag_count}`];
  for (const i of d.issues.slice(0, 50)) lines.push(`- ${i.rule} ${JSON.stringify(i.path)}`);
  if (d.issues.length > 50) lines.push(`- (+${d.issues.length - 50} more)`);
  return { title: `${CHECK_NAME}: ${d.conclusion}`, summary: "```\n" + lines.join("\n") + "\n```" };
}

async function intakeEvent(deps: HygieneDeps, pr: PrDetails, d: GateDecision): Promise<Record<string, unknown>> {
  const ev: Record<string, unknown> = {
    type: "pr.opened", pr: pr.number, author: pr.author_id, author_login: pr.author_login,
    lease: parseBranch(pr.head_ref)?.lease ?? null, checks: d.conclusion === "success" ? "passing" : "failing",
    pr_url: `${deps.repoUrl}/pull/${pr.number}`,
  };
  if (d.intake) {
    const text = await deps.github.readFile(pr.head_sha, `findings/${d.intake.finding_id}/finding.md`);
    if (text !== undefined) {
      try {
        const { data, body } = parseFrontMatter(text);
        ev.submission_gate = "passed";
        ev.finding = {
          id: d.intake.finding_id, title: String(data.title ?? ""), claim: String(data.claim ?? ""), body,
          finding_type: String(data.finding_type ?? ""), claimed_severity: String(data.claimed_severity ?? ""),
        };
      } catch {
        ev.submission_gate = "failed";
      }
    }
  }
  return ev;
}

export interface HygieneResult {
  evaluated: number[];
  closed: number[];
  intake: string[];
  /**
   * Set when nothing could be evaluated: `base-missing` before the default branch exists (ADR 5062);
   * `merge-queue-commit` when the PR's head is a merge-queue commit (ADR 0036).
   */
  skipped?: "base-missing" | "merge-queue-commit";
  /** State of `shrincs-gate` on a merge group after this event (ADR 0036). */
  merge_group?: "pending" | "success" | "failure";
}

type Verdict = "pending" | "success" | "failure";

/** `refs/heads/` stripped; undefined unless the branch is under gh-readonly-queue/. */
function queueBranch(headRef: string): string | undefined {
  const b = headRef.replace(/^refs\/heads\//, "");
  return b.startsWith(QUEUE_PREFIX) && REF_CHARS.test(b) ? b : undefined;
}

/** The bot's own runs still waiting for CI on `sha`. */
async function openGates(gh: GithubPort, sha: string): Promise<{ id: number; branch: string }[]> {
  const out: { id: number; branch: string }[] = [];
  for (const c of await gh.listCheckRuns(sha, CHECK_NAME)) {
    if (c.app_slug !== GATE_APP_SLUG || c.status === "completed" || !c.external_id?.startsWith(MERGE_GROUP_EXTERNAL_ID)) continue;
    const branch = queueBranch(c.external_id.slice(MERGE_GROUP_EXTERNAL_ID.length));
    if (branch) out.push({ id: c.id, branch });
  }
  return out;
}

/**
 * Verdict of the real `ci-merge-group` job of the merge_group run for `branch` on `sha` (ADR 0036).
 * Only a run in a github-actions check suite of the queue branch counts: after the merge the same commit also
 * carries a skipped run of that name from the push to main. The newest run in those suites decides.
 */
async function mergeGroupCiVerdict(gh: GithubPort, sha: string, branch: string): Promise<Verdict> {
  const suites = (await gh.listCheckSuites(sha)).filter((s) => s.app_slug === CI_APP_SLUG && s.head_branch === branch);
  if (suites.length === 0) return "pending";
  const ids = new Set(suites.map((s) => s.id));
  const runs = (await gh.listCheckRuns(sha, CI_CHECK_NAME)).filter((c) => c.app_slug === CI_APP_SLUG && c.suite_id !== null && ids.has(c.suite_id));
  const run = runs.sort((a, b) => b.id - a.id)[0];
  if (run) {
    if (run.status !== "completed") return "pending";
    return run.conclusion === "success" ? "success" : "failure"; // skipped, cancelled, timed_out, neutral, ...: not a pass
  }
  // No job at all: a run cancelled before its jobs started leaves a completed suite without the check.
  return suites.every((s) => s.status === "completed") ? "failure" : "pending";
}

/** Merge-group check text: PR numbers, the queue branch and fixed words only (REQ-577). */
function mergeGroupOutput(branch: string, ci: Verdict | "not-read", prs?: { nums: number[]; failing: number[] }): { title: string; summary: string } {
  const lines: string[] = [];
  if (prs) lines.push(`prs: ${prs.nums.join(", ") || "none"}`, `failing: ${prs.failing.join(", ") || "none"}`);
  lines.push(`queue: ${branch}`, `${CI_CHECK_NAME}: ${ci}`);
  return { title: `${CHECK_NAME}: merge group`, summary: "```\n" + lines.join("\n") + "\n```" };
}

/** Review actions that change which approvals count, so the gate (e.g. `platform-approval-required`) is re-run. */
export const REVIEW_REEVALUATE = /^pull_request_review\.(?:submitted|dismissed)$/;

/**
 * Entry point for `pull_request.*`, `pull_request_review.submitted|dismissed`, `merge_group.checks_requested`,
 * `check_run.completed` (the `ci-merge-group` job) and `workflow_run.completed` (a merge_group run) events routed to
 * `hygiene`. `merge_group.destroyed` and every other event are ignored.
 */
export async function handleHygiene(event: NormalizedEvent, deps: HygieneDeps): Promise<HygieneResult> {
  const res: HygieneResult = { evaluated: [], closed: [], intake: [] };
  if (event.review && REVIEW_REEVALUATE.test(event.kind)) {
    // A maintainer approval (or a dismissal) changes the approvals the gate counts: re-post `shrincs-gate` and the
    // labels for the PR's current head. No close and no intake here; those stay on pull_request events.
    const n = event.review.pr;
    if (!Number.isInteger(n) || n <= 0) return res;
    // A plain comment review changes no approval (listApprovals ignores COMMENTED), so it costs no API calls.
    if (event.kind === "pull_request_review.submitted" && event.review.state.toLowerCase() === "commented") return res;
    const current = await deps.github.getPr(n);
    if (current.state !== undefined && current.state !== "open") return res;
    // ADR 0036: a merge-queue commit carries the group's gate; a PR pointing at it must not overwrite that run.
    if (await deps.github.isMergeQueueTip(current.head_sha)) {
      res.skipped = "merge-queue-commit";
      return res;
    }
    const { pr, decision } = await evaluatePr(deps, "pull_request", n);
    res.evaluated.push(pr.number);
    await deps.github.postCheckRun({ name: CHECK_NAME, head_sha: pr.head_sha, conclusion: decision.conclusion, output: checkOutput(decision) });
    if (decision.labels.add.length || decision.labels.remove.length) await deps.github.setLabels(pr.number, decision.labels);
    return res;
  }
  if (event.merge_group) {
    // ADR 0036. Only `checks_requested` is acted on; `destroyed` costs no call.
    if (event.kind !== "merge_group.checks_requested") return res;
    const sha = event.merge_group.head_sha;
    const branch = queueBranch(event.merge_group.head_ref);
    if (!sha || !branch) return res;
    const nums = await deps.github.prsForMergeGroup(sha);
    const decisions = await Promise.all(nums.map((n) => evaluatePr(deps, "merge_group", n)));
    const failing = decisions.filter((x) => x.decision.conclusion === "failure").map((x) => x.pr.number);
    res.evaluated = nums;
    const open = await openGates(deps.github, sha); // a retried invocation finds the run it opened earlier
    if (nums.length === 0 || failing.length > 0) {
      // A failing PR, or a group with no PR found, fails the gate at once without waiting for CI.
      const failure = { conclusion: "failure" as const, output: mergeGroupOutput(branch, "not-read", { nums, failing }) };
      if (open.length > 0) for (const g of open) await deps.github.completeCheckRun(g.id, failure);
      else await deps.github.postCheckRun({ name: CHECK_NAME, head_sha: sha, ...failure });
      res.merge_group = "failure";
      return res;
    }
    // Every PR passes: the gate stays in_progress until the group's own ci-merge-group job has succeeded.
    const ids = open.length > 0 ? open.map((g) => g.id) : [await deps.github.openCheckRun({ name: CHECK_NAME, head_sha: sha, external_id: MERGE_GROUP_EXTERNAL_ID + branch, output: mergeGroupOutput(branch, "pending", { nums, failing }) })];
    // Read after opening, so a job that finished before this point is still seen.
    const v = await mergeGroupCiVerdict(deps.github, sha, branch);
    if (v !== "pending") for (const id of ids) await deps.github.completeCheckRun(id, { conclusion: v, output: mergeGroupOutput(branch, v, { nums, failing }) });
    res.merge_group = v;
    return res;
  }
  // ADR 0036: a finished ci-merge-group job settles the gate waiting on its commit. The payload only decides whether
  // to look; the verdict is read from GitHub. No run is created and no completed run is touched.
  const nudge =
    event.kind === "check_run.completed" && event.check?.name === CI_CHECK_NAME && event.check.app_slug === CI_APP_SLUG && event.check.conclusion !== "skipped" ? event.check.head_sha
    : event.kind === "workflow_run.completed" && event.workflow_run?.event === "merge_group" ? event.workflow_run.head_sha
    : undefined;
  if (nudge !== undefined) {
    for (const g of nudge ? await openGates(deps.github, nudge) : []) {
      const v = await mergeGroupCiVerdict(deps.github, nudge, g.branch);
      if (v !== "pending") await deps.github.completeCheckRun(g.id, { conclusion: v, output: mergeGroupOutput(g.branch, v) });
      res.merge_group = v;
    }
    return res;
  }
  if (!event.pr || !/^pull_request\.(?:opened|reopened|synchronize|edited|ready_for_review|labeled|unlabeled)$/.test(event.kind)) return res;
  if (event.pr.state !== "open") return res;
  // ADR 0036: same guard as on the review path. The head is read from GitHub: a re-sync event carries no SHA.
  if (await deps.github.isMergeQueueTip((await deps.github.getPr(event.pr.number)).head_sha)) {
    res.skipped = "merge-queue-commit";
    return res;
  }
  const { pr, decision } = await evaluatePr(deps, "pull_request", event.pr.number);
  res.evaluated.push(pr.number);
  await deps.github.postCheckRun({ name: CHECK_NAME, head_sha: pr.head_sha, conclusion: decision.conclusion, output: checkOutput(decision) });
  if (decision.labels.add.length || decision.labels.remove.length) await deps.github.setLabels(pr.number, decision.labels);
  if (decision.close) {
    await deps.github.close(pr.number, decision.close);
    res.closed.push(pr.number);
  }
  // Record the PR with the Task API (REQ-1211 intake only once submission-gate passed; never for closed PRs).
  if (!decision.close && /^pull_request\.(?:opened|reopened|synchronize|edited)$/.test(event.kind)) {
    const ev = await intakeEvent(deps, pr, decision);
    if (event.kind === "pull_request.synchronize") ev.type = "pr.synchronized";
    try {
      await deps.api.postEvent(ev);
      if (ev.submission_gate === "passed") res.intake.push(decision.intake!.finding_id);
    } catch {
      // The reconciler sweeper retries from GitHub state (REQ-741); never fail the check for this.
    }
  }
  return res;
}
