import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { GitHubClient } from "../lib/github.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { CHECK_NAME, evaluatePr, type HygieneDeps, type HygieneResult, type PrDetails } from "./handler.ts";
import { latestCiRun, mergeCiWorkflow, verifyMergeGroupCi } from "./merge-group-ci.ts";
import {
  markRevocationPublishedEffect, pendingQueueCorrectionsEffect, queueRevocationStatusEffect, recordQueueAttemptEffect,
  revokeQueueEntryEffect, setQueueCorrectionEffect, withQueueAttempt, type QueueAttempt, type QueueCheckpoint,
} from "./queue-attempt.ts";
import { isQueueTip, liveQueueHead, parseQueueGroup, queueGroupForPr, type QueueGroup } from "./queue-identity.ts";

interface QueueCheck {
  id: number;
  app: { id: number } | null;
  name: string;
  head_sha: string;
  external_id: string | null;
  status: string;
  conclusion?: string | null;
}

function port<A>(call: () => Promise<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: call, catch: error => error });
}

/** Effect workflow that verifies the native ci-merge-group required status check rule on main. */
export const requireNativeQueueCiEffect = Effect.fnUntraced(function* (gh: GitHubClient): Effect.fn.Return<void, unknown> {
  type Rule = { type: string; parameters?: { required_status_checks?: { context: string; integration_id: number }[] } };
  const { data } = yield* port(() => gh.request<Rule[]>("GET", `/repos/${gh.repo}/rules/branches/main`, { query: { per_page: 100 } }));
  if (!data.some(rule => rule.type === "required_status_checks" &&
    rule.parameters?.required_status_checks?.some(check => check.context === "ci-merge-group" && check.integration_id === 15368))) {
    return yield* Effect.fail(new Error("hygiene: native ci-merge-group requirement missing"));
  }
});

/** The canary cannot replace the native requirement, even if an admin changes the live ruleset. */
export async function requireNativeQueueCi(gh: GitHubClient) {
  await Effect.runPromise(requireNativeQueueCiEffect(gh));
}

// Each attempt has its own check ID. An old completion can never PATCH a newer attempt.
// Conflict detection is scoped to `queue:<branch>:` (not the mutable PR head SHA) so a moved PR head
// can still revoke/correct prior-head successes on the same synthetic merge-group SHA.
const QUEUE_HEAD_OID = /^[0-9a-f]{40}$/;

const queueChecksEffect = Effect.fnUntraced(function* (
  gh: GitHubClient,
  sha: string,
  matchPrefix: string,
  allowOtherHeadsOnBranch = false,
) {
  const { data, headers } = yield* port(() => gh.request<{ total_count: number; check_runs: QueueCheck[] }>(
    "GET", `/repos/${gh.repo}/commits/${sha}/check-runs`,
    { query: { check_name: CHECK_NAME, filter: "all", per_page: 100 } },
  ));
  if (headers.has("link") || data.check_runs.length !== data.total_count) {
    return yield* Effect.fail(new Error("hygiene: incomplete queue checks"));
  }
  const owned = data.check_runs.filter(c => c.app?.id === 6153614 && c.name === CHECK_NAME && c.head_sha === sha);
  if (owned.some(c => c.external_id?.startsWith("queue:") && !c.external_id.startsWith(matchPrefix))) {
    return yield* Effect.fail(new Error("hygiene: conflicting queue check identity"));
  }
  return yield* Effect.try({
    try: () => owned.filter(c => c.external_id?.startsWith(matchPrefix))
      .map(c => {
        const parts = c.external_id!.slice(matchPrefix.length).split(":");
        if (allowOtherHeadsOnBranch) {
          if (parts.length !== 4 || !QUEUE_HEAD_OID.test(parts[0]!) ||
            !parts.slice(1).every(p => /^[1-9]\d*$/.test(p) && Number.isSafeInteger(Number(p))) ||
            !Number.isSafeInteger(c.id) || c.id <= 0) throw new Error("hygiene: invalid queue attempt ID");
          return { ...c, number: Number(parts[1]), attempt: Number(parts[2]), runId: Number(parts[3]) };
        }
        if (parts.length !== 3 || !parts.every(p => /^[1-9]\d*$/.test(p) && Number.isSafeInteger(Number(p))) ||
          !Number.isSafeInteger(c.id) || c.id <= 0) throw new Error("hygiene: invalid queue attempt ID");
        return { ...c, number: Number(parts[0]), attempt: Number(parts[1]), runId: Number(parts[2]) };
      })
      .sort((a, b) => b.number - a.number || b.attempt - a.attempt || b.id - a.id),
    catch: error => error,
  });
});

// Only a confirmed failure POST settles a revocation. Lost responses can duplicate
// the failure, but neither a retry nor a competing reservation can reopen this SHA.
const publishQueueRevocationEffect = Effect.fnUntraced(function* (
  gh: GitHubClient, group: QueueGroup, head: string, checkpoint: QueueCheckpoint,
) {
  const status = yield* queueRevocationStatusEffect(checkpoint, group.sha);
  if (status === "active") return false;
  const completedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
  const failure = {
    status: "completed", conclusion: "failure", completed_at: completedAt,
    output: { title: `${CHECK_NAME}: merge group`, summary: `PR #${group.pr}: queue eligibility lost` },
  } as const;
  if (status === "pending") {
    const check = yield* port(() => gh.createCheckRun({
      name: CHECK_NAME, head_sha: group.sha, external_id: `revoked:${group.branch}:${head}`, ...failure,
    }, { noRetry: true }));
    if (!Number.isSafeInteger(check.id) || check.id <= 0) {
      return yield* Effect.fail(new Error("hygiene: invalid revocation check ID"));
    }
    yield* markRevocationPublishedEffect(checkpoint, group.sha);
  }
  // Acknowledging the separate failure doesn't settle an older success still in flight.
  // Reconcile visible successes for any head on this queue branch on every retry, including after a rejected correction.
  const outstanding = new Set(yield* pendingQueueCorrectionsEffect(checkpoint, group.sha));
  for (const check of yield* queueChecksEffect(gh, group.sha, `queue:${group.branch}:`, true)) {
    if (!outstanding.delete(check.id) && check.conclusion !== "success") continue;
    yield* setQueueCorrectionEffect(checkpoint, group.sha, check.id, true);
    yield* port(() => gh.updateCheckRun(check.id, failure, { noRetry: true }));
    yield* setQueueCorrectionEffect(checkpoint, group.sha, check.id, false);
  }
  if (outstanding.size) return yield* Effect.fail(new Error("hygiene: queue correction not yet visible"));
  return true;
});

/** Effect workflow that reconciles merge queue eligibility and publishes pending revocations. */
export const reconcileQueueEligibilityEffect = Effect.fnUntraced(function* (
  gh: GitHubClient, pr: PrDetails, checkpoint: QueueCheckpoint, revoke: boolean,
): Effect.fn.Return<void, unknown> {
  const group = yield* port(() => queueGroupForPr(gh, pr.number));
  if (!group) return;
  if (!revoke && (yield* queueRevocationStatusEffect(checkpoint, group.sha)) === "active") return;
  if ((yield* port(() => liveQueueHead(gh, group))) !== pr.head_sha) {
    return yield* Effect.fail(new Error("hygiene: queue membership changed"));
  }
  if (revoke) yield* revokeQueueEntryEffect(checkpoint, group.sha);
  yield* publishQueueRevocationEffect(gh, group, pr.head_sha, checkpoint);
});

/** A restored approval cannot cancel a pending failure on the same synthetic SHA. */
export async function reconcileQueueEligibility(gh: GitHubClient, pr: PrDetails, checkpoint: QueueCheckpoint, revoke: boolean) {
  await Effect.runPromise(reconcileQueueEligibilityEffect(gh, pr, checkpoint, revoke));
}

/** Filter unrelated runs before loading policy, requesting a token or reading checkpoints. */
function queueWorkflowWake(event: NormalizedEvent) {
  const workflow = event.workflow_run;
  return workflow?.event === "merge_group" && workflow.path === mergeCiWorkflow.path && workflow.workflow_id === mergeCiWorkflow.id &&
    (event.kind === "workflow_run.completed" || event.kind === "workflow_run.in_progress") ? workflow : undefined;
}

const publishQueueAttemptEffect = Effect.fnUntraced(function* (
  gh: GitHubClient, loadDeps: () => Promise<HygieneDeps>, group: QueueGroup, head: string,
  attempt: QueueAttempt, checkpoint: QueueCheckpoint,
  currentOwner: () => Promise<boolean>, request: boolean, completed: boolean,
): Effect.fn.Return<HygieneResult, unknown> {
  const result: HygieneResult = { evaluated: [], closed: [], intake: [] };
  const { id, run_number, run_attempt } = attempt;
  const prefix = `queue:${group.branch}:${head}:`;
  const checks = yield* queueChecksEffect(gh, group.sha, prefix);
  const latest = checks[0];
  // A live, fully bound queue entry can recover a lost initial request on any matching wake.
  if (latest && (latest.number > run_number || (latest.number === run_number && latest.attempt > run_attempt))) {
    yield* recordQueueAttemptEffect(checkpoint, group.sha, { id: latest.runId, run_number: latest.number, run_attempt: latest.attempt });
    return result;
  }
  if (latest?.number === run_number && latest.runId !== id) {
    return yield* Effect.fail(new Error("hygiene: conflicting queue CI run IDs"));
  }
  const externalId = `${prefix}${run_number}:${run_attempt}:${id}`;

  const pending = checks.some(c => c.external_id === externalId && c.status === "in_progress");
  if (latest?.external_id === externalId && !pending) return result;
  let created: number | undefined;
  if (!pending) {
    if (!(yield* port(currentOwner))) return result;
    created = (yield* port(() => gh.createCheckRun({
      name: CHECK_NAME, head_sha: group.sha, external_id: externalId, status: "in_progress",
      output: { title: `${CHECK_NAME}: merge group`, summary: `PR #${group.pr}: waiting for ci-merge-group, run ${id}, attempt ${run_attempt}` },
    }, { noRetry: true }))).id;
    if (!Number.isSafeInteger(created) || created <= 0) {
      return yield* Effect.fail(new Error("hygiene: invalid queue check ID"));
    }
  } else if (!request && !completed) return { ...result, merge_group: "pending" };

  // Check mutable PR authorization after the potentially slow Actions reads.
  const ci = yield* port(() => verifyMergeGroupCi(gh, group, attempt));
  if (ci.observed) {
    yield* recordQueueAttemptEffect(checkpoint, group.sha, ci.observed);
    if (!(yield* port(currentOwner))) return yield* Effect.fail(new Error("hygiene: queue CI changed during verification"));
  }
  const deps = yield* port(loadDeps);
  const { pr, decision } = yield* port(() => evaluatePr(deps, "merge_group", group.pr, group.sha));
  result.evaluated.push(pr.number);
  if (pr.head_sha !== head || pr.number !== group.pr || pr.state !== "open") {
    return yield* Effect.fail(new Error("hygiene: queue PR changed"));
  }
  // Lease lookup also provides the task kind used for record path validation.
  if (decision.reasons.includes("lease-unverified")) {
    return yield* Effect.fail(new Error("hygiene: queued PR lease unverified"));
  }
  if (decision.reasons.includes("author-unverified")) {
    return yield* Effect.fail(new Error("hygiene: queued PR author unverified"));
  }
  const { verdict, reason } = decision.conclusion === "failure"
    ? { verdict: "failure" as const, reason: decision.summary.reasons.join(", ") }
    : ci;
  if ((yield* port(() => liveQueueHead(gh, group))) !== head) {
    return yield* Effect.fail(new Error("hygiene: queue membership changed"));
  }
  result.merge_group = verdict;
  result.reason = reason;
  if (verdict === "pending") {
    // An Actions completion can arrive before its REST view converges. Retry via the existing
    // asynchronous invocation policy; missing evidence stays blocking through queue timeout.
    if (completed) {
      return yield* Effect.fail(new Error(`hygiene: merge group CI pending after completion: ${reason}`));
    }
    return result;
  }
  if (verdict === "success") yield* requireNativeQueueCiEffect(gh);
  const current = yield* queueChecksEffect(gh, group.sha, prefix);
  if (!(yield* port(currentOwner))) return { ...result, skipped: "inactive-group", merge_group: undefined };
  if (current[0]?.external_id !== externalId || (created && !current.some(c => c.id === created && c.external_id === externalId))) {
    const observed = current[0];
    if (observed) yield* recordQueueAttemptEffect(checkpoint, group.sha, { id: observed.runId, run_number: observed.number, run_attempt: observed.attempt });
    return yield* Effect.fail(new Error("hygiene: new queue check not yet visible"));
  }
  for (const check of current) {
    if (check.external_id !== externalId || check.status !== "in_progress") continue;
    if (verdict === "success") {
      const final = yield* port(() => latestCiRun(gh, group));
      if (final?.id !== id || final.run_number !== run_number || final.run_attempt !== run_attempt ||
        final.status !== "completed" || final.conclusion !== "success") {
        if (final) yield* recordQueueAttemptEffect(checkpoint, group.sha, final);
        return yield* Effect.fail(new Error("hygiene: queue CI changed before publication"));
      }
    }
    if (!(yield* port(currentOwner))) return { ...result, skipped: "inactive-group", merge_group: undefined };
    let superseded = false;
    const completedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const patchExit = yield* Effect.exit(port(() => gh.updateCheckRun(check.id, {
      status: "completed", conclusion: verdict, completed_at: completedAt,
      output: { title: `${CHECK_NAME}: merge group`, summary: `PR #${group.pr}: ${reason} (run ${id}, attempt ${run_attempt})` },
    }, { noRetry: true })));
    // A lost response can mask an applied PATCH. Correct only our own superseded
    // success, and let the original error trigger fresh reconciliation.
    if (verdict === "success" && !(yield* port(currentOwner))) {
      superseded = true;
      const revoked = (yield* queueRevocationStatusEffect(checkpoint, group.sha)) !== "active";
      if (revoked) yield* setQueueCorrectionEffect(checkpoint, group.sha, check.id, true);
      const correctionAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      yield* port(() => gh.updateCheckRun(check.id, {
        status: "completed", conclusion: "failure", completed_at: correctionAt,
        output: { title: `${CHECK_NAME}: merge group`, summary: `PR #${group.pr}: verification superseded` },
      }, { noRetry: true }));
      if (revoked) yield* setQueueCorrectionEffect(checkpoint, group.sha, check.id, false);
    }
    yield* patchExit;
    if (superseded) return { ...result, skipped: "inactive-group", merge_group: undefined };
  }
  return result;
});

/** Effect workflow that reconciles one ALLGREEN merge queue entry from live GitHub reads. */
export const reconcileQueueGateEffect = Effect.fnUntraced(function* (
  gh: GitHubClient, event: NormalizedEvent, loadDeps: () => Promise<HygieneDeps>, checkpoint: QueueCheckpoint,
): Effect.fn.Return<HygieneResult, unknown> {
  const result: HygieneResult = { evaluated: [], closed: [], intake: [] };
  if (event.repo !== gh.repo) return result;
  const request = event.kind === "merge_group.checks_requested" ? event.merge_group : undefined;
  const wake = queueWorkflowWake(event);
  const group = request ? parseQueueGroup(request.head_sha, request.head_ref) : wake && parseQueueGroup(wake.head_sha, wake.head_branch);
  if (!group) return result;

  // Fence a signed notification before any eventual-consistency or availability failure.
  if (wake?.run_number && wake.run_attempt) {
    yield* recordQueueAttemptEffect(checkpoint, group.sha, { id: wake.id, run_number: wake.run_number, run_attempt: wake.run_attempt });
  }
  const head = yield* port(() => liveQueueHead(gh, group));
  if (!head) {
    // Distinguish an entry already removed from a single incomplete membership read.
    if (wake && !(yield* port(() => isQueueTip(gh, group.sha)))) return { ...result, skipped: "inactive-group" };
    return yield* Effect.fail(new Error("hygiene: queue request not yet visible"));
  }
  if (yield* publishQueueRevocationEffect(gh, group, head, checkpoint)) {
    return { ...result, merge_group: "failure", reason: "queue eligibility lost" };
  }
  // A delayed webhook can be the only wakeup after a missed rerun. REST may be ahead of
  // the delivery or behind it: take the newer identity, never the webhook conclusion.
  // During an Actions outage a rerun notification must still replace the previous green
  // check with a pending one. Only verifyMergeGroupCi can subsequently certify this attempt.
  const live = wake
    ? yield* port(() => latestCiRun(gh, group)).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : yield* port(() => latestCiRun(gh, group));
  if (live && wake && live.run_number === wake.run_number && live.id !== wake.id) {
    return yield* Effect.fail(new Error("hygiene: conflicting queue CI run IDs"));
  }
  const run = live && (!wake || live.run_number > (wake.run_number ?? 0) ||
    (live.run_number === wake.run_number && live.run_attempt >= (wake.run_attempt ?? 0))) ? live : wake;
  if (!run?.id || !run.run_number || !run.run_attempt || ![run.id, run.run_number, run.run_attempt].every(n => Number.isSafeInteger(n) && n > 0)) {
    return yield* Effect.fail(new Error("hygiene: queue CI attempt not yet visible"));
  }
  const { id, run_number, run_attempt } = run;
  const attempt = { id, run_number, run_attempt };
  const clock = yield* Clock.Clock;
  const published = yield* withQueueAttempt(checkpoint, group.sha, attempt, currentOwner => {
    const completed = run.status === "completed" || (event.kind === "workflow_run.completed" &&
      wake?.id === id && wake.run_number === run_number && wake.run_attempt === run_attempt);
    return Effect.runPromise(
      publishQueueAttemptEffect(gh, loadDeps, group, head, attempt, checkpoint, currentOwner, !!request, completed)
        .pipe(Effect.provideService(Clock.Clock, clock)),
    );
  });
  if (published) return published;
  if (request) return yield* Effect.fail(new Error("hygiene: waiting for latest queue attempt"));
  return result;
});

/** Reconcile one ALLGREEN queue entry. Webhooks wake the gate; only live GitHub reads decide it. */
export async function reconcileQueueGate(gh: GitHubClient, event: NormalizedEvent, loadDeps: () => Promise<HygieneDeps>, checkpoint: QueueCheckpoint): Promise<HygieneResult> {
  return Effect.runPromise(reconcileQueueGateEffect(gh, event, loadDeps, checkpoint));
}
