import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyMergeGroupCi } from "../hygiene/merge-group-ci.ts";
import { fakeFetch, jsonResponse } from "../lib/fakes.ts";
import { GitHubClient } from "../lib/github.ts";

const repo = "shrincsnet/shrincs.review";
const repository = { id: 1490990366, full_name: repo };
const group = { sha: "a".repeat(40), branch: `gh-readonly-queue/main/pr-23-${"b".repeat(40)}` };
const workflow = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url));
const blob = createHash("sha1").update(`blob ${workflow.length}\0`).update(workflow).digest("hex");
const file = { type: "file", path: ".github/workflows/ci.yml", sha: blob };
const attempt = { head_sha: group.sha, head_branch: group.branch, run_attempt: 2, status: "completed", conclusion: "success" };
const run = {
  ...attempt, id: 123, run_number: 8, workflow_id: 448495780, path: file.path,
  event: "merge_group", repository, head_repository: repository,
};
const job = { ...attempt, run_id: run.id, name: "ci-merge-group" };
const runs = (...workflow_runs: unknown[]) => ({ total_count: workflow_runs.length, workflow_runs });
const jobs = (...items: unknown[]) => ({ total_count: items.length, jobs: items });

function verify(overrides: {
  initial?: unknown; workflow?: unknown; attemptJobs?: unknown; final?: unknown;
  expected?: Pick<typeof run, "id" | "run_number" | "run_attempt">;
} = {}, requests: string[] = []) {
  let reads = 0;
  const fetch = fakeFetch(({ method, url }) => {
    requests.push(`${method} ${url.pathname}${url.search}`);
    if (method !== "GET") return;
    const respond = (body: unknown) => body instanceof Response ? body : jsonResponse(body);
    switch (url.pathname + url.search) {
      case `/repos/${repo}/actions/workflows/448495780/runs?event=merge_group&head_sha=${group.sha}&per_page=100`:
        return respond((reads++ ? overrides.final : undefined) ?? overrides.initial ?? runs(run));
      case `/repos/${repo}/contents/.github/workflows/ci.yml?ref=${group.sha}`:
        return respond(overrides.workflow ?? file);
      case `/repos/${repo}/actions/runs/123/attempts/2/jobs?per_page=100`:
        return respond(overrides.attemptJobs ?? jobs(job));
    }
  });
  const gh = new GitHubClient({ repo, fetch, tokens: { token: async () => "" }, maxRetries: 0 });
  return verifyMergeGroupCi(gh, group, overrides.expected);
}

describe("verifyMergeGroupCi", () => {
  const runLookup = `GET /repos/${repo}/actions/workflows/448495780/runs?event=merge_group&head_sha=${group.sha}&per_page=100`;
  const lookups = [
    runLookup,
    `GET /repos/${repo}/contents/.github/workflows/ci.yml?ref=${group.sha}`,
    `GET /repos/${repo}/actions/runs/123/attempts/2/jobs?per_page=100`,
    runLookup,
  ];

  it.each([
    { evidence: { initial: runs() }, count: 1, expected: { verdict: "pending", reason: "Waiting for merge group CI" } },
    { evidence: { workflow: { ...file, sha: group.sha } }, count: 2,
      expected: { verdict: "failure", reason: "Merge group CI workflow does not match reviewed file", runId: 123, attempt: 2 } },
    { evidence: { attemptJobs: jobs() }, count: 3,
      expected: { verdict: "pending", reason: "Waiting for ci-merge-group job completion", runId: 123, attempt: 2 } },
    { evidence: { attemptJobs: jobs(null) }, count: 3,
      expected: { verdict: "pending", reason: "Unable to verify merge group CI evidence" } },
    { evidence: { final: runs() }, count: 4,
      expected: { verdict: "pending", observed: undefined, reason: "Merge group CI changed during verification" } },
  ])("stops reads at $expected.reason", async ({ evidence, count, expected }) => {
    const requests: string[] = [];
    const result = await verify(evidence, requests);
    expect(requests).toEqual(lookups.slice(0, count));
    expect(result).toStrictEqual(expected);
  });

  it("pins the Git blob of the reviewed workflow on disk", async () => {
    const requests: string[] = [];
    expect(await verify({ expected: run }, requests)).toEqual({
      verdict: "success", reason: "Verified merge group CI", runId: 123, attempt: 2,
    });
    expect(requests).toEqual(lookups);
  });

  it.each([{ id: 124 }, { run_number: 9 }, { run_attempt: 1 }, { run_attempt: 3 }])(
    "keeps a different requested attempt pending %j", async change => {
      expect((await verify({ expected: { ...run, ...change } })).verdict).toBe("pending");
    },
  );

  it("uses the highest run number and its exact attempt, allowing unrelated skipped jobs", async () => {
    const old = { ...run, id: 999, run_number: 7, conclusion: "failure" };
    expect(await verify({ initial: runs(old, run), attemptJobs: jobs({ ...job, name: "check", conclusion: "skipped" }, job) }))
      .toMatchObject({ verdict: "success", runId: 123, attempt: 2 });
  });

  it("waits for a run and never falls back to an older success", async () => {
    expect((await verify({ initial: runs() })).verdict).toBe("pending");
    const newer = { ...run, id: 124, run_number: 9 };
    expect((await verify({ initial: runs(run, { ...newer, status: "queued", conclusion: null }) })).verdict).toBe("pending");
    expect((await verify({ initial: runs(run, { ...newer, conclusion: "cancelled" }) })).verdict).toBe("failure");
  });

  it.each([
    { id: 0 }, { run_number: undefined }, { run_attempt: undefined }, { run_attempt: 1.5 },
    { workflow_id: 7 }, { path: "other.yml" }, { event: "push" }, { head_sha: "c".repeat(40) }, { head_branch: "main" },
    { repository: { ...repository, id: 1 } }, { repository: { ...repository, full_name: "other/repo" } },
    { head_repository: { ...repository, id: 1 } }, { head_repository: { ...repository, full_name: "other/repo" } },
  ])("rejects inconsistent run identity %j", async change => {
    expect((await verify({ initial: runs({ ...run, ...change }) })).verdict).not.toBe("success");
  });

  it.each([
    { type: "symlink" }, { target: "elsewhere" }, { submodule_git_url: "elsewhere" }, { sha: group.sha }, { path: "other" },
  ])("rejects an unreviewed workflow %j", async change => {
    expect((await verify({ workflow: { ...file, ...change } })).verdict).toBe("failure");
  });

  it.each([
    { run_id: 1 }, { run_attempt: 1 }, { run_attempt: undefined }, { head_sha: "other" }, { head_branch: "main" },
    { conclusion: "skipped" }, { conclusion: "failure" },
  ])("rejects an invalid attempt job %j", async change => {
    expect((await verify({ attemptJobs: jobs({ ...job, ...change }) })).verdict).toBe("failure");
  });

  it.each([
    jobs(), jobs({ ...job, name: "check" }), jobs({ ...job, status: "in_progress", conclusion: null }),
    jobs({ ...job, conclusion: null }), { ...jobs(job), total_count: 2 },
    jsonResponse(jobs(job), 200, { link: '<next>; rel="next"' }),
  ])("keeps incomplete current-attempt jobs pending %#", async attemptJobs => {
    expect(await verify({ expected: run, attemptJobs })).toMatchObject({ verdict: "pending", runId: 123, attempt: 2 });
  });

  it.each([
    { initial: runs(run, { ...run, id: 124 }) }, { initial: runs(run, { ...run, run_number: 7 }) },
    { initial: { ...runs(run), total_count: 2 } }, { final: { ...runs(run), total_count: 0 } },
    { initial: jsonResponse(runs(run), 200, { link: '<next>; rel="next"' }) },
    { attemptJobs: jobs(job, job) },
  ])("rejects ambiguous or truncated evidence %#", async evidence => {
    expect((await verify(evidence)).verdict).not.toBe("success");
  });

  it.each([
    { run_attempt: 3 }, { id: 124, run_number: 9 }, { conclusion: "failure" }, { status: "queued" }, { event: "push" },
  ])("rechecks the latest run before success %j", async change => {
    expect((await verify({ final: runs({ ...run, ...change }) })).verdict).not.toBe("success");
  });

  it("keeps GitHub error text out of the verdict", async () => {
    const result = await verify({ final: jsonResponse({ message: "untrusted" }, 403) });
    expect(result.verdict).toBe("pending");
    expect(result.reason).not.toContain("untrusted");
  });

  it("rejects a missing reviewed workflow while treating API outages as temporary", async () => {
    expect((await verify({ workflow: jsonResponse({}, 404) })).verdict).toBe("failure");
    expect((await verify({ workflow: jsonResponse({}, 503) })).verdict).toBe("pending");
  });
});
