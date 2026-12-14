import { zstdCompressSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { instanceKey, type JobRecord } from "../dispatcher/jobs.ts";
import { Collector, makeHandler } from "../result-collector/handler.ts";
import type { CollectorDeps } from "../result-collector/ports.ts";
import { ResultError, writeTar } from "../result-collector/result.ts";
import { Clock, FakeJobsTable } from "./dispatcher-fakes.ts";

const start = { type: "job-started", instance_id: "i-0123456789abcdef0" } as const;
const role = "AROAEXAMPLEROLEID0001";
const key = `results/${role}:${start.instance_id}/result.tar.zst`;
const result = { Records: [{ s3: { bucket: { name: "results" }, object: { key } } }] };
const zeroCounts = {
  collected: 0, invalid: 0, duplicate: 0, ignored: 0, unknown_instance: 0, not_running: 0, test_job: 0,
  check_created: 0, check_reused: 0, check_exists: 0, timed_out: 0, failure: 0, cancelled: 0, other: 0,
};
const archive = zstdCompressSync(writeTar([["manifest.json", Buffer.from(JSON.stringify({
  schema: "shrincs-result-1", instance_id: start.instance_id, job_type: "harness-untrusted",
  status: "passed", exit_code: 0, duration_s: 1,
}))]]));

async function setup() {
  const jobs = new FakeJobsTable();
  const job: JobRecord = {
    kind: "job", job_id: "private-job", instance_id: start.instance_id, state: "RUNNING", attempt: 1,
    job_type: "harness-untrusted", market: "spot", head_sha: "a".repeat(40), pr: 1, author_id: 42,
    day: "2026-12-10", created_at: "2026-12-10T11:00:00Z", expires_at: 0,
  };
  await jobs.putItem(job);
  await jobs.putItem({ kind: "instance", job_id: instanceKey(start.instance_id), target: job.job_id, expires_at: 0 });
  const deps = {
    jobs, now: new Clock().now, log: vi.fn<CollectorDeps["log"]>(),
    checks: {
      createCheckRun: vi.fn<CollectorDeps["checks"]["createCheckRun"]>().mockResolvedValue({ id: 501 }),
      updateCheckRun: vi.fn<CollectorDeps["checks"]["updateCheckRun"]>().mockResolvedValue(undefined),
    },
    s3: { getObject: vi.fn<CollectorDeps["s3"]["getObject"]>(), putObject: vi.fn<CollectorDeps["s3"]["putObject"]>() },
    config: {
      runnerRoleId: role, resultsBucket: "results", artifactsBucket: "artifacts", artifactsBaseUrl: "https://example.invalid",
      repo: "test/repo", resultMaxBytes: 1000, unpackedMaxBytes: 4096, logMaxBytes: 500,
    },
  } satisfies CollectorDeps;
  return { deps, jobs, job, handle: makeHandler(deps) };
}

it("closes only the late check when another collector wins the conditional ID write", async () => {
  const { deps, jobs, job, handle } = await setup();
  const finished = "2026-12-10T11:59:00Z";
  deps.checks.createCheckRun.mockImplementationOnce(async () => {
    await jobs.updateItem(job.job_id, {
      state: "TIMED_OUT", conclusion: "timed_out", finished_at: finished, collected_at: finished, check_run_id: 777,
    });
    return { id: 501 };
  });
  await expect(handle(start)).resolves.toEqual({ out: ["check-created:501"] });
  expect(jobs.job(job.job_id).check_run_id).toBe(777);
  expect(deps.checks.updateCheckRun).toHaveBeenCalledExactlyOnceWith(501, expect.objectContaining({
    status: "completed", conclusion: "timed_out", completed_at: finished,
  }));
  expect(deps.log.mock.calls).toEqual([["result-collector: done", { outcomes: { ...zeroCounts, check_created: 1 } }]]);
});

it("stops at a failed check ID write and preserves the original rejection even if logging throws", async () => {
  const { deps, jobs, handle } = await setup();
  const error = new Error("private storage error");
  const reads = vi.spyOn(jobs, "getItem");
  vi.spyOn(jobs, "updateItem").mockRejectedValueOnce(error);
  deps.log.mockImplementation(() => { throw new Error("logging unavailable"); });
  await expect(handle(start)).rejects.toBe(error);
  expect(reads).toHaveBeenCalledTimes(2); // pointer and job only
  expect(deps.checks.createCheckRun).toHaveBeenCalledTimes(1);
  expect(deps.checks.updateCheckRun).not.toHaveBeenCalled();
  expect(deps.log.mock.calls).toEqual([["result-collector: failed", { stage: "store-check" }]]);
});

it("releases a transient read, then settles an adapter size rejection without another release", async () => {
  const { deps, jobs, job, handle } = await setup();
  const error = new Error("private object key");
  deps.s3.getObject.mockRejectedValueOnce(error).mockRejectedValueOnce(new ResultError("too-large"));
  await expect(handle(result)).rejects.toBe(error);
  expect(jobs.job(job.job_id).collected_at).toBeUndefined();
  await expect(handle(result)).resolves.toEqual({ out: ["result-too-large:private-job"] });
  expect(jobs.job(job.job_id)).toMatchObject({ state: "FAILED", collected_at: expect.any(String), reason: "result-too-large" });
  expect(deps.s3.putObject).not.toHaveBeenCalled();
  expect(deps.log.mock.calls).toEqual([
    ["result-collector: failed", { stage: "read-result" }],
    ["result-collector: done", { outcomes: { ...zeroCounts, invalid: 1 } }],
  ]);
});

it("reports duplicate redelivery after log publication fails with the claim retained", async () => {
  const { deps, jobs, job, handle } = await setup();
  const error = new Error("private publication error");
  deps.s3.getObject.mockResolvedValueOnce(archive);
  deps.s3.putObject.mockRejectedValueOnce(error);
  await expect(handle(result)).rejects.toBe(error);
  expect(jobs.job(job.job_id)).toMatchObject({ state: "RUNNING", collected_at: expect.any(String) });
  await expect(handle(result)).resolves.toEqual({ out: ["duplicate"] });
  expect(deps.s3.getObject).toHaveBeenCalledTimes(1);
  expect(deps.s3.putObject).toHaveBeenCalledTimes(1);
  expect(deps.checks.createCheckRun).not.toHaveBeenCalled();
  expect(deps.log.mock.calls).toEqual([
    ["result-collector: failed", { stage: "publish-log" }],
    ["result-collector: done", { outcomes: { ...zeroCounts, duplicate: 1 } }],
  ]);
});

it("counts mixed records once per completion without logging IDs", async () => {
  const { deps, handle } = await setup();
  deps.s3.getObject.mockResolvedValueOnce(archive);
  deps.s3.putObject.mockResolvedValueOnce(undefined);
  const Records = [...result.Records, ...result.Records, ...result.Records];
  await expect(handle({ Records })).resolves.toEqual({ out: ["collected:private-job", "duplicate", "duplicate"] });
  expect(deps.log.mock.calls).toEqual([
    ["result-collector: done", { outcomes: { ...zeroCounts, collected: 1, duplicate: 2 } }],
  ]);
});

it("surfaces only the release failure when a read fails and the claim cannot be cleared", async () => {
  const { deps, jobs, job } = await setup();
  const error = new Error("private release error");
  deps.s3.getObject.mockImplementationOnce(async () => {
    vi.spyOn(jobs, "updateItem").mockRejectedValueOnce(error);
    throw new Error("private read error");
  });
  await expect(new Collector(deps).fromS3("results", key, undefined)).rejects.toBe(error);
  expect(jobs.job(job.job_id).collected_at).toBeDefined();
  expect(deps.checks.createCheckRun).not.toHaveBeenCalled();
  expect(deps.log.mock.calls).toEqual([["result-collector: failed", { stage: "release-claim" }]]);
});
