import { describe, expect, it } from "vitest";
import { instanceKey, type JobRecord } from "../dispatcher/jobs.ts";
import { Reaper, makeHandler } from "../reaper/handler.ts";
import { REQUIRED_ENV, configFromEnv } from "../reaper/main.ts";
import type { Ec2Instance, ReaperDeps } from "../reaper/ports.ts";
import { Clock, FakeJobsTable } from "./dispatcher-fakes.ts";

const iid = (n: number) => `i-${String(n).padStart(17, "0")}`;
const SHA = "d".repeat(40);

async function setup(jobsIn: Partial<JobRecord>[], instances: Ec2Instance[], maxRunningVms = 4) {
  const clock = new Clock();
  const jobs = new FakeJobsTable();
  for (const [n, x] of jobsIn.entries()) {
    const j: JobRecord = {
      kind: "job", job_id: `job-${n}`, pr: n + 1, head_sha: SHA, job_type: "harness-untrusted", author_id: 1, market: "spot", attempt: 1, state: "RUNNING",
      created_at: "2026-12-10T11:00:00Z", started_at: "2026-12-10T11:50:00Z", deadline_at: "2026-12-10T12:15:00Z", day: "2026-12-10", instance_id: iid(n + 1), check_run_id: 1, expires_at: 0, ...x,
    };
    await jobs.putItem(j);
    if (j.instance_id) await jobs.putItem({ kind: "instance", job_id: instanceKey(j.instance_id), target: j.job_id, expires_at: 0 });
  }
  const calls = { terminated: [] as string[], collector: [] as Record<string, unknown>[], sent: [] as any[], metrics: [] as number[] };
  const deps: ReaperDeps = {
    config: { maxRunningVms, resultGraceSeconds: 300, checkGraceSeconds: 120, orphanGraceSeconds: 600 },
    jobs,
    ec2: { describeJobInstances: async () => instances, terminateInstances: async (ids) => void calls.terminated.push(...ids) },
    sqs: { sendMessage: async (m) => void calls.sent.push(JSON.parse(m.MessageBody)) },
    invokeCollector: async (p) => void calls.collector.push(p),
    putMetricData: async (m) => void calls.metrics.push(m[0]!.Value),
    now: clock.now,
    log: () => {},
  };
  return { r: new Reaper(deps), jobs, calls, clock, deps };
}

const inst = (n: number, state: Ec2Instance["State"]["Name"] = "running", launched = "2026-12-10T11:50:00Z"): Ec2Instance => ({ InstanceId: iid(n), State: { Name: state }, LaunchTime: launched });
const sched = { source: "aws.events", "detail-type": "Scheduled Event" };

describe("reaper", () => {
  it("leaves healthy running jobs alone and publishes the RunningVMs metric", async () => {
    const { r, calls } = await setup([{}], [inst(1)]);
    expect(await r.handle(sched)).toEqual([]);
    expect(calls.terminated).toEqual([]);
    expect(calls.metrics).toEqual([1]);
  });

  it("terminates an overdue VM and asks the collector (never a broker) to mark timed_out", async () => {
    const { r, calls } = await setup([{ deadline_at: "2026-12-10T11:59:00Z" }], [inst(1)]);
    expect(await r.handle(sched)).toEqual(["timed-out:job-0"]);
    expect(calls.terminated).toEqual([iid(1)]);
    expect(calls.collector).toEqual([{ instance_id: iid(1), outcome: "timed_out", reason: "timeout" }]);
  });

  it("re-enqueues a Spot-interrupted job once with market=on-demand after the result grace", async () => {
    const { r, calls, jobs, clock, deps } = await setup([{}], [inst(1)]);
    expect(await r.handle({ "detail-type": "EC2 Spot Instance Interruption Warning", detail: { "instance-id": iid(1) } })).toEqual(["marked:spot_interrupted_at:job-0"]);
    expect(await r.handle({ "detail-type": "EC2 Instance State-change Notification", detail: { "instance-id": iid(1), state: "terminated" } })).toEqual(["marked:terminated_at:job-0"]);
    deps.ec2.describeJobInstances = async () => [inst(1, "terminated")];
    expect(await r.handle(sched)).toEqual([]); // still inside the grace window for a late upload
    clock.advance(301_000);
    expect(await r.handle(sched)).toEqual(["requeued:job-0"]);
    expect(calls.sent).toEqual([{ type: "requeue", job_id: "job-0", market: "on-demand" }]);
    expect(jobs.job("job-0")).toMatchObject({ state: "FAILED", requeued: true, reason: "spot-interrupted" });
    expect(calls.collector).toEqual([]); // the re-run reuses the check run
    expect(await r.handle(sched)).toEqual([]);
    expect(calls.sent).toHaveLength(1);
  });

  const interrupted = { spot_interrupted_at: "2026-12-10T11:54:00Z", terminated_at: "2026-12-10T11:55:00Z" };

  it("skips a lost Spot claim and processes the next job at the exact grace boundary", async () => {
    const { r, jobs, deps, calls } = await setup([interrupted, interrupted], []);
    deps.ec2.describeJobInstances = async () => {
      await jobs.updateItem("job-0", { collected_at: deps.now().toISOString() });
      return [];
    };
    expect(await r.sweep()).toEqual(["no-change", "requeued:job-1"]);
    expect(calls.sent).toEqual([{ type: "requeue", job_id: "job-1", market: "on-demand" }]);
  });

  it("propagates a failed send before claiming another job or enforcing the cap", async () => {
    const { r, jobs, deps, calls } = await setup([interrupted, interrupted], [inst(9, "running", "2026-12-10T11:00:00Z")]);
    const failure = { code: "queue-unavailable" };
    deps.sqs.sendMessage = async () => { throw failure; };
    await expect(r.handle(sched)).rejects.toBe(failure);
    expect(jobs.job("job-0")).toMatchObject({ state: "FAILED", requeued: true });
    expect(jobs.job("job-0").requeue_sent_at).toBeUndefined();
    expect(jobs.job("job-1").state).toBe("RUNNING");
    expect(calls.terminated).toEqual([]);
    expect(calls.metrics).toEqual([]);
  });

  it("re-sends a requeue whose send failed on the next sweep, exactly once", async () => {
    const { r, jobs, deps, calls } = await setup([interrupted], []);
    const send = deps.sqs.sendMessage;
    deps.sqs.sendMessage = async () => { throw new Error("queue unavailable"); };
    await expect(r.sweep()).rejects.toThrow("queue unavailable");
    expect(jobs.job("job-0")).toMatchObject({ state: "FAILED", requeued: true });
    deps.sqs.sendMessage = send;
    expect(await r.sweep()).toEqual(["requeue-resent:job-0"]);
    expect(calls.sent).toEqual([{ type: "requeue", job_id: "job-0", market: "on-demand" }]);
    expect(jobs.job("job-0").requeue_sent_at).toEqual(expect.any(String));
    expect(await r.sweep()).toEqual([]);
    expect(calls.sent).toHaveLength(1);
  });

  it("re-sends a requeue whose sent marker failed to record (the dispatcher dedupes the second message)", async () => {
    const { r, jobs, calls } = await setup([interrupted], []);
    const update = jobs.updateItem.bind(jobs);
    let fail = true;
    jobs.updateItem = async (id, set, cond) => {
      if (fail && "requeue_sent_at" in set) {
        fail = false;
        throw new Error("throttled");
      }
      return update(id, set, cond);
    };
    await expect(r.sweep()).rejects.toThrow("throttled");
    expect(calls.sent).toHaveLength(1);
    expect(await r.sweep()).toEqual(["requeue-resent:job-0"]);
    expect(calls.sent).toHaveLength(2);
    expect(await r.sweep()).toEqual([]);
    expect(calls.sent).toHaveLength(2);
  });

  it("marks failure for an on-demand re-run that is interrupted or a VM that died without a result", async () => {
    const { r, calls, clock } = await setup([{ market: "on-demand", attempt: 2, spot_interrupted_at: "2026-12-10T11:55:00Z" }, {}], [inst(1, "terminated")]);
    await r.handle(sched); // notices both instances are gone (2 is missing from EC2 entirely)
    clock.advance(301_000);
    const out = await r.handle(sched);
    expect(out.sort()).toEqual(["failed:job-0", "failed:job-1"]);
    expect(calls.collector).toContainEqual({ instance_id: iid(1), outcome: "failure", reason: "spot-interrupted" });
    expect(calls.collector).toContainEqual({ instance_id: iid(2), outcome: "failure", reason: "terminated-without-result" });
    expect(calls.sent).toEqual([]);
  });

  it("reports timed_out, not terminated-without-result, when the timeout report failed after termination", async () => {
    const { r, calls, deps, clock } = await setup([{ deadline_at: "2026-12-10T11:59:00Z" }], [inst(1)]);
    deps.invokeCollector = async () => { throw new Error("invoke unavailable"); };
    await expect(r.handle(sched)).rejects.toThrow("invoke unavailable");
    expect(calls.terminated).toEqual([iid(1)]);
    deps.invokeCollector = async (p) => void calls.collector.push(p);
    expect(await r.handle({ "detail-type": "EC2 Instance State-change Notification", detail: { "instance-id": iid(1), state: "terminated" } })).toEqual(["marked:terminated_at:job-0"]);
    deps.ec2.describeJobInstances = async () => [inst(1, "terminated")];
    clock.advance(301_000);
    expect(await r.handle(sched)).toEqual(["timed-out:job-0"]);
    expect(calls.collector).toEqual([{ instance_id: iid(1), outcome: "timed_out", reason: "timeout" }]);
  });

  it("reports a VM that died unnoticed past its deadline as failure, not timeout (the reaper did not time it out)", async () => {
    const { r, calls, clock } = await setup([{ deadline_at: "2026-12-10T11:59:00Z" }], []);
    expect(await r.handle(sched)).toEqual([]); // first noticed gone now, after the deadline
    clock.advance(301_000);
    expect(await r.handle(sched)).toEqual(["failed:job-0"]);
    expect(calls.collector).toEqual([{ instance_id: iid(1), outcome: "failure", reason: "terminated-without-result" }]);
  });

  it("isolates a failed requeue re-send: the cap and the metric still run, then the sweep fails", async () => {
    const failed = { state: "FAILED" as const, requeued: true, finished_at: "2026-12-10T11:58:00Z" };
    const { r, deps, calls } = await setup([failed, failed, {}], [inst(3), inst(9, "running", "2026-12-10T11:00:00Z")]);
    const logs: string[] = [];
    deps.log = (m) => void logs.push(m);
    const failure = new Error("queue unavailable");
    let n = 0;
    deps.sqs.sendMessage = async (m) => {
      if (n++ === 0) throw failure;
      calls.sent.push(JSON.parse(m.MessageBody));
    };
    await expect(r.sweep()).rejects.toBe(failure);
    expect(calls.sent).toEqual([{ type: "requeue", job_id: "job-1", market: "on-demand" }]);
    expect(calls.terminated).toEqual([iid(9)]); // orphan still terminated
    expect(calls.metrics).toEqual([2]);
    expect(logs).toEqual(["reaper: requeue resend failed"]);
    expect(await r.sweep()).toEqual(["requeue-resent:job-0", `orphan:${iid(9)}`]);
  });

  it("never re-sends the requeue of an old parent (e.g. rows from before requeue_sent_at existed)", async () => {
    const { r, calls } = await setup([{ state: "FAILED", requeued: true, finished_at: "2026-12-10T05:59:00Z" }], []);
    expect(await r.sweep()).toEqual([]);
    expect(calls.sent).toEqual([]);
  });

  it("does nothing for a job already collected", async () => {
    const { r, calls, clock } = await setup([{ collected_at: "2026-12-10T11:58:00Z", terminated_at: "2026-12-10T11:58:00Z" }], []);
    clock.advance(3_600_000);
    expect(await r.handle(sched)).toEqual([]);
    expect(calls.collector).toEqual([]);
  });

  it("re-sends job-started when the check run is missing", async () => {
    const { r, calls } = await setup([{ check_run_id: undefined, started_at: "2026-12-10T11:55:00Z" }], [inst(1)]);
    expect(await r.handle(sched)).toEqual(["check-resent:job-0"]);
    expect(calls.collector).toEqual([{ type: "job-started", instance_id: iid(1) }]);
  });

  it("terminates orphaned tagged VMs and the newest VMs over the cap", async () => {
    const instances = [inst(1, "running", "2026-12-10T11:40:00Z"), inst(2, "running", "2026-12-10T11:45:00Z"), inst(3, "running", "2026-12-10T11:50:00Z"), inst(9, "running", "2026-12-10T10:00:00Z"), inst(10, "pending", "2026-12-10T11:59:00Z")];
    const { r, calls } = await setup([{}, {}, {}], instances, 2);
    const out = await r.handle(sched);
    expect(out).toEqual([`orphan:${iid(9)}`, "over-cap:job-2"]);
    expect(calls.terminated).toEqual([iid(9), iid(3)]); // iid(10) is too young to call an orphan
    expect(calls.collector).toEqual([{ instance_id: iid(3), outcome: "failure", reason: "cap-exceeded" }]);
  });

  it("skips orphan termination when the job scan is truncated (a live job past the cap is not an orphan)", async () => {
    const { r, jobs, calls, deps } = await setup([{}, {}], [inst(1, "running", "2026-12-10T11:00:00Z"), inst(2, "running", "2026-12-10T11:00:00Z")]);
    const scan = jobs.scanJobs.bind(jobs);
    const logs: string[] = [];
    deps.log = (m) => void logs.push(m);
    Object.assign(jobs, {
      scanJobsWithStatus: async () => ({ jobs: (await scan()).slice(0, 1), truncated: true }),
    });
    expect(await r.handle(sched)).toEqual([]);
    expect(calls.terminated).toEqual([]);
    expect(calls.collector).toEqual([]);
    expect(calls.metrics).toEqual([2]);
    expect(logs).toContain("reaper: job scan truncated; skipping orphan termination");
  });

  it("terminates orphans when the job scan reports completion", async () => {
    const { r, jobs, calls } = await setup([{}], [inst(1, "running", "2026-12-10T11:00:00Z"), inst(2, "running", "2026-12-10T11:00:00Z")]);
    const scan = jobs.scanJobs.bind(jobs);
    Object.assign(jobs, {
      scanJobsWithStatus: async () => ({ jobs: await scan(), truncated: false }),
    });
    expect(await r.handle(sched)).toEqual([`orphan:${iid(2)}`]);
    expect(calls.terminated).toEqual([iid(2)]);
  });

  it("ignores malformed instance IDs and unknown instances", async () => {
    const { r } = await setup([], []);
    expect(await r.handle({ "detail-type": "EC2 Spot Instance Interruption Warning", detail: { "instance-id": "x; rm" } })).toEqual(["ignored"]);
    expect(await r.handle({ "detail-type": "EC2 Spot Instance Interruption Warning", detail: { "instance-id": iid(5) } })).toEqual(["unknown-instance"]);
  });

  // Phase 4 test rows (ADR 5094): the reaper is unchanged and treats them exactly like real jobs.
  const T = { pr: 0, head_sha: "0".repeat(40), author_id: 0, check_run_id: undefined } as const;
  it("test rows: a hung VM past its (overridden) deadline is terminated and closed timed_out", async () => {
    const { r, calls } = await setup([{ ...T, job_id: "test-p4-hang-1", test: { scenario: "hang", selftest: ["hang-host"], hold_seconds: 0, deadline_minutes: 5 }, started_at: "2026-12-10T11:50:00Z", deadline_at: "2026-12-10T11:55:00Z" }], [inst(1)]);
    expect(await r.handle(sched)).toEqual(["timed-out:test-p4-hang-1"]);
    expect(calls.terminated).toEqual([iid(1)]);
    expect(calls.collector).toEqual([{ instance_id: iid(1), outcome: "timed_out", reason: "timeout" }]);
  });

  it("test rows: a Spot interruption re-queues once as on-demand", async () => {
    const { r, calls, jobs, clock, deps } = await setup([{ ...T, test: { scenario: "spot-requeue", selftest: [], hold_seconds: 0 } }], [inst(1)]);
    await r.handle({ "detail-type": "EC2 Spot Instance Interruption Warning", detail: { "instance-id": iid(1) } });
    deps.ec2.describeJobInstances = async () => [inst(1, "terminated")];
    await r.handle(sched);
    clock.advance(301_000);
    expect(await r.handle(sched)).toEqual(["requeued:job-0"]);
    expect(calls.sent).toEqual([{ type: "requeue", job_id: "job-0", market: "on-demand" }]);
    expect(jobs.job("job-0")).toMatchObject({ state: "FAILED", requeued: true, reason: "spot-interrupted", test: { scenario: "spot-requeue" } });
    expect(await r.handle(sched)).toEqual([]);
    expect(calls.sent).toHaveLength(1);
  });

  it("test rows: no job-started re-send (they never get a check run)", async () => {
    const { r, calls } = await setup([{ check_run_id: undefined, started_at: "2026-12-10T11:55:00Z", test: { scenario: "ok", selftest: [], hold_seconds: 0 } }], [inst(1)]);
    expect(await r.handle(sched)).toEqual([]);
    expect(calls.collector).toEqual([]);
  });

  it("test rows: a tracked test VM is no orphan and counts toward the cap", async () => {
    const { r, calls } = await setup([{ ...T, check_run_id: 1, test: { scenario: "ok", selftest: [], hold_seconds: 0 } }, {}], [inst(1, "running", "2026-12-10T11:00:00Z"), inst(2, "running", "2026-12-10T11:30:00Z")], 1);
    expect(await r.handle(sched)).toEqual(["over-cap:job-1"]);
    expect(calls.terminated).toEqual([iid(2)]);
  });

  it("handler and main", async () => {
    const { deps } = await setup([], []);
    expect(await makeHandler(deps)(sched)).toEqual({ out: [] });
    expect(configFromEnv(Object.fromEntries(REQUIRED_ENV.map((k) => [k, "4"])))).toMatchObject({ maxRunningVms: 4, resultGraceSeconds: 300 });
  });
});
