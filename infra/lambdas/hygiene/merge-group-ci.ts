import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type { GitHubClient, GhResponse } from "../lib/github.ts";
import type { QueueAttempt } from "./queue-attempt.ts";

const repositoryId = 1490990366;
/** Actions workflow identity for the reviewed CI workflow, independent of its display name. */
export const mergeCiWorkflow = { id: 448495780, path: ".github/workflows/ci.yml" } as const;
const { id: workflowId, path: workflowPath } = mergeCiWorkflow;
// Reviewed workflow blob. The verifier test hashes the checkout independently.
const workflowBlob = "73edae4ee16a52a56ff9c647a542dfaec6fc28c0";

type MergeGroup = { sha: string; branch: string };
type Repository = { id: number; full_name: string };
interface CiRun {
  id: number;
  run_number: number;
  run_attempt: number;
  workflow_id: number;
  path: string;
  event: string;
  repository: Repository;
  head_repository: Repository;
  head_sha: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
}
type CiJob = Pick<CiRun, "run_attempt" | "head_sha" | "head_branch" | "status" | "conclusion"> & {
  run_id: number;
  name: string;
};

const positiveInteger = (n: number) => Number.isSafeInteger(n) && n > 0;

function completePage(response: GhResponse<{ total_count: number }>, items: unknown[]): boolean {
  return response.status === 200 && !response.headers.has("link") && Array.isArray(items)
    && items.length <= 100 && items.length === response.data.total_count;
}

/** Never filter by conclusion: a newer failed or pending run supersedes an older success. */
export async function latestCiRun(gh: GitHubClient, group: MergeGroup): Promise<CiRun | undefined> {
  const response = await gh.request<{ total_count: number; workflow_runs: CiRun[] }>(
    "GET", `/repos/${gh.repo}/actions/workflows/${workflowId}/runs`,
    { query: { event: "merge_group", head_sha: group.sha, per_page: 100 }, manualRedirect: true },
  );
  const runs = response.data.workflow_runs;
  if (!completePage(response, runs)) throw new Error("Incomplete merge group CI run list");
  const ids = new Set<number>();
  const numbers = new Set<number>();
  let latest: CiRun | undefined;
  for (const run of runs) {
    if (
      !positiveInteger(run.id) || !positiveInteger(run.run_number) || !positiveInteger(run.run_attempt)
      || ids.has(run.id) || numbers.has(run.run_number)
      || run.workflow_id !== workflowId || run.path !== workflowPath || run.event !== "merge_group"
      || run.repository.id !== repositoryId || run.repository.full_name !== gh.repo
      || run.head_repository.id !== repositoryId || run.head_repository.full_name !== gh.repo
      || run.head_sha !== group.sha || run.head_branch !== group.branch
    ) throw new Error("Ambiguous merge group CI run identity");
    ids.add(run.id);
    numbers.add(run.run_number);
    if (!latest || run.run_number > latest.run_number) latest = run;
  }
  return latest;
}

// A rerun keeps the run ID and number but advances the attempt.
function sameAttempt(run: CiRun, expected: Pick<CiRun, "id" | "run_number" | "run_attempt">): boolean {
  return run.id === expected.id && run.run_number === expected.run_number && run.run_attempt === expected.run_attempt;
}

type CiVerification = {
  verdict: "pending" | "success" | "failure"; reason: string; runId?: number; attempt?: number;
  observed?: QueueAttempt;
};

function jobBlocker(response: GhResponse<{ total_count: number; jobs: CiJob[] }>, run: CiRun, group: MergeGroup):
  { verdict: "pending" | "failure"; reason: string } | undefined {
  const jobs = response.data.jobs;
  // Jobs can lag the completion event. The caller bounds retries for pending evidence.
  if (!completePage(response, jobs)) return { verdict: "pending", reason: "Waiting for merge group CI jobs" };
  if (jobs.some(job =>
    typeof job.name !== "string" || job.run_id !== run.id || job.run_attempt !== run.run_attempt
    || job.head_branch !== group.branch || job.head_sha !== group.sha
  )) return { verdict: "failure", reason: "Incomplete or inconsistent merge group CI jobs" };
  const matches = jobs.filter(job => job.name === "ci-merge-group");
  if (matches.length > 1) return { verdict: "failure", reason: "Duplicate ci-merge-group jobs" };
  const job = matches[0];
  if (!job || job.status !== "completed" || !job.conclusion) {
    return { verdict: "pending", reason: "Waiting for ci-merge-group job completion" };
  }
  if (job.conclusion !== "success") {
    return { verdict: "failure", reason: "Expected one successful ci-merge-group job" };
  }
}

/** When expected is supplied, only that exact attempt may settle the caller's queue check. */
export async function verifyMergeGroupCi(gh: GitHubClient, group: MergeGroup, expected?: Pick<CiRun, "id" | "run_number" | "run_attempt">): Promise<CiVerification> {
  if (!/^[0-9a-f]{40}$/.test(group.sha) || !/^gh-readonly-queue\/main\/pr-[1-9]\d*-[0-9a-f]{40}$/.test(group.branch)) {
    return { verdict: "failure", reason: "Invalid merge group identity" };
  }
  // Yielding this lazy read twice must dispatch two independent requests.
  const readLatest = Effect.tryPromise(() => latestCiRun(gh, group));
  const verify = Effect.gen(function* (): Effect.gen.Return<CiVerification, Cause.UnknownError> {
    const run = yield* readLatest;
    if (!run) return { verdict: "pending", reason: "Waiting for merge group CI" };
    if (expected && !sameAttempt(run, expected)) {
      return { verdict: "pending", observed: run, reason: "Waiting for the requested merge group CI attempt" };
    }
    const identity = { runId: run.id, attempt: run.run_attempt };
    if (run.status !== "completed") return { ...identity, verdict: "pending", reason: "Merge group CI not complete" };
    if (run.conclusion !== "success") return { ...identity, verdict: "failure", reason: "Merge group CI did not succeed" };

    const file = yield* Effect.tryPromise(() => gh.request<{ type: string; path: string; sha: string }>(
      "GET", `/repos/${gh.repo}/contents/${workflowPath}`, { query: { ref: group.sha }, manualRedirect: true, allow: [404] },
    ));
    if (file.status !== 200 || file.data.type !== "file" || file.data.path !== workflowPath
      || file.data.sha !== workflowBlob || "target" in file.data || "submodule_git_url" in file.data) {
      return { ...identity, verdict: "failure", reason: "Merge group CI workflow does not match reviewed file" };
    }

    const response = yield* Effect.tryPromise(() => gh.request<{ total_count: number; jobs: CiJob[] }>(
      "GET", `/repos/${gh.repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
      { query: { per_page: 100 }, manualRedirect: true },
    ));
    const blocker = jobBlocker(response, run, group);
    if (blocker) return { ...identity, ...blocker };

    const current = yield* readLatest;
    if (!current || !sameAttempt(current, run)
      || current.status !== "completed" || current.conclusion !== "success") {
      return { verdict: "pending", observed: current, reason: "Merge group CI changed during verification" };
    }
    return { ...identity, verdict: "success", reason: "Verified merge group CI" };
  });
  // Malformed nested evidence can throw during inspection. Fail closed just as for a rejected read.
  return Effect.runPromise(Effect.catchCause(verify, () =>
    Effect.succeed({ verdict: "pending" as const, reason: "Unable to verify merge group CI evidence" })
  ));
}
