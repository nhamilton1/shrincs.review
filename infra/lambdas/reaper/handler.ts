// reaper (03 §2.3 B "Lifetime & Spot recovery", "Concurrency and cost caps"; T-10; ADR 5033).
// Triggers: schedule (EventBridge), `EC2 Spot Instance Interruption Warning`, `EC2 Instance State-change
// Notification` (shutting-down/terminated). Events only mark the job row; the scheduled pass acts:
//   - RUNNING, instance gone, no result after the grace period: Spot-interrupted first attempt → FAILED+requeued and
//     one re-enqueue with market=on-demand (re-sent for 6 h until `requeue_sent_at` is recorded); terminated by this
//     reaper for its deadline (`timeout_terminated_at`) → `timed_out`; otherwise ask result-collector for `failure`;
//   - RUNNING past its deadline: terminate (tag-conditioned) and ask result-collector to mark `timed_out`;
//   - RUNNING without a check run: re-send `job-started` to the collector;
//   - tagged job instances with no RUNNING row (orphans) and any excess over the running-VM cap: terminate.
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { INSTANCE_ID_RE, jobByInstance, type JobRecord } from "../dispatcher/jobs.ts";
import type { Ec2Instance, ReaperDeps } from "./ports.ts";

export interface EventBridgeEvent {
  source?: string;
  "detail-type"?: string;
  detail?: { "instance-id"?: string; state?: string };
}

/** Re-send an unconfirmed Spot requeue only this long after the parent failed, so old rows never re-run late. */
export const REQUEUE_RESEND_WINDOW_MS = 6 * 3600_000;

const ALIVE = new Set(["pending", "running", "stopping", "stopped"]);

type JobsScanWithStatus = { jobs: JobRecord[]; truncated: boolean };

/** Prefer a table's status-reporting scan; fall back to the plain scan for simple test/fake ports. */
function scanJobsWithStatus(jobs: ReaperDeps["jobs"]): Promise<JobsScanWithStatus> {
  const statusJobs = jobs as ReaperDeps["jobs"] & { scanJobsWithStatus?: () => Promise<JobsScanWithStatus> };
  if (typeof statusJobs.scanJobsWithStatus === "function") return statusJobs.scanJobsWithStatus();
  return jobs.scanJobs().then((rows) => ({ jobs: rows, truncated: false }));
}

function iso(d: Date): string {
  return d.toISOString();
}

// Preserve the original port failure at the Promise boundary, including non-Error rejections.
function reaperPort<A>(call: () => Promise<A>) {
  return Effect.tryPromise({ try: call, catch: (cause) => cause });
}

export class Reaper {
  constructor(private readonly d: ReaperDeps) {}

  async handle(ev: EventBridgeEvent): Promise<string[]> {
    const type = ev["detail-type"];
    const iid = ev.detail?.["instance-id"];
    if (type === "EC2 Spot Instance Interruption Warning" && iid) return [await Effect.runPromise(this.mark(iid, "spot_interrupted_at"))];
    if (type === "EC2 Instance State-change Notification" && iid && (ev.detail?.state === "terminated" || ev.detail?.state === "shutting-down")) {
      return [await Effect.runPromise(this.mark(iid, "terminated_at"))];
    }
    return this.sweep();
  }

  private readonly mark = Effect.fnUntraced({ self: this }, function* (instanceId: string, field: "spot_interrupted_at" | "terminated_at") {
    if (!INSTANCE_ID_RE.test(instanceId)) return "ignored";
    const job = yield* reaperPort(() => jobByInstance(this.d.jobs, instanceId));
    if (!job) return "unknown-instance";
    const ok = yield* reaperPort(() => this.d.jobs.updateItem(job.job_id, { [field]: iso(this.d.now()) }, { state_in: ["RUNNING"], attribute_not_exists: [field] }));
    return ok ? `marked:${field}:${job.job_id}` : "no-change";
  });

  private age(at: string | undefined): number {
    return at ? (this.d.now().getTime() - Date.parse(at)) / 1000 : 0;
  }

  sweep(): Promise<string[]> {
    return Effect.runPromise(this.sweepJobs());
  }

  private readonly sweepJobs = Effect.fnUntraced({ self: this }, function* () {
    const out: string[] = [];
    const now = this.d.now();
    const scan = yield* reaperPort(() => scanJobsWithStatus(this.d.jobs));
    const jobs = scan.jobs;
    if (scan.truncated) this.d.log("reaper: job scan truncated; skipping orphan termination");
    const instances = yield* reaperPort(() => this.d.ec2.describeJobInstances());
    const byId = new Map(instances.map((i) => [i.InstanceId, i]));
    const running = jobs.filter((j) => j.state === "RUNNING" && j.instance_id);
    const tracked = new Set<string>();

    for (const j of running) {
      const iid = j.instance_id!;
      const inst = byId.get(iid);
      const alive = !!inst && ALIVE.has(inst.State.Name);
      if (alive) tracked.add(iid);
      if (j.collected_at) continue;
      let terminatedAt = j.terminated_at;
      if (!alive && !terminatedAt) {
        // Missed state-change event (or instance already gone from DescribeInstances).
        terminatedAt = iso(now);
        yield* reaperPort(() => this.d.jobs.updateItem(j.job_id, { terminated_at: terminatedAt }, { state_in: ["RUNNING"], attribute_not_exists: ["terminated_at"] }));
      }
      if (!alive) {
        if (this.age(terminatedAt) < this.d.config.resultGraceSeconds) continue;
        out.push(yield* this.gone(j));
        continue;
      }
      if (j.deadline_at && now.getTime() > Date.parse(j.deadline_at)) {
        // Recorded before terminating, so a failed collector call below is still reported as a timeout once the
        // instance is gone (gone()), not as a VM that died without a result.
        yield* reaperPort(() => this.d.jobs.updateItem(j.job_id, { timeout_terminated_at: iso(now) }, { state_in: ["RUNNING"], attribute_not_exists: ["timeout_terminated_at"] }));
        yield* reaperPort(() => this.d.ec2.terminateInstances([iid]));
        yield* reaperPort(() => this.d.invokeCollector({ instance_id: iid, outcome: "timed_out", reason: "timeout" }));
        tracked.delete(iid);
        out.push(`timed-out:${j.job_id}`);
        continue;
      }
      // Test rows (quarantine) never get a check run, so there is nothing to re-send for them.
      if (j.check_run_id === undefined && !j.test && this.age(j.started_at) > this.d.config.checkGraceSeconds) {
        yield* reaperPort(() => this.d.invokeCollector({ type: "job-started", instance_id: iid }));
        out.push(`check-resent:${j.job_id}`);
      }
    }

    // A recent Spot re-run whose requeue message was never confirmed sent (the send or its record failed): send it
    // again. The dispatcher's re-run is keyed by the parent job, so a second message only finds `exists`. Each row is
    // isolated so the cap and the metric still run; the sweep then fails with the first error so it stays visible.
    const resendFailures: unknown[] = [];
    for (const j of jobs) {
      if (j.state !== "FAILED" || j.requeued !== true || j.attempt !== 1 || j.requeue_sent_at !== undefined) continue;
      if (!j.finished_at || now.getTime() - Date.parse(j.finished_at) >= REQUEUE_RESEND_WINDOW_MS) continue;
      const sent = yield* Effect.result(this.sendRequeue(j, "requeue-resent"));
      if (Result.isSuccess(sent)) out.push(sent.success);
      else {
        this.d.log("reaper: requeue resend failed", { job_id: j.job_id });
        out.push(`requeue-resend-failed:${j.job_id}`);
        resendFailures.push(sent.failure);
      }
    }
    out.push(...(yield* this.enforceCap(instances, tracked, running, !scan.truncated)));
    const aliveCount = instances.filter((i) => ALIVE.has(i.State.Name)).length;
    yield* reaperPort(() => this.d.putMetricData([{ MetricName: "RunningVMs", Value: aliveCount, Unit: "Count" }]));
    if (resendFailures.length) return yield* Effect.fail(resendFailures[0]);
    return out;
  });

  /**
   * Instance gone without a collected result: one on-demand re-run after a Spot interruption, else failure. A VM
   * this reaper terminated for its deadline (`timeout_terminated_at`) is reported as timed out: its first collector
   * call failed.
   */
  private readonly gone = Effect.fnUntraced({ self: this }, function* (j: JobRecord) {
    const iid = j.instance_id!;
    if (j.spot_interrupted_at && j.market === "spot" && j.attempt === 1 && !j.requeued) {
      // Claim first: the dispatcher only re-runs a `requeued` parent, so the message must not arrive before this
      // write. A failed send is retried by the next sweep until `requeue_sent_at` is recorded (sendRequeue).
      const ok = yield* reaperPort(() => this.d.jobs.updateItem(j.job_id, { state: "FAILED", requeued: true, reason: "spot-interrupted", finished_at: iso(this.d.now()) },
        { state_in: ["RUNNING"], attribute_not_exists: ["collected_at"] }));
      if (!ok) return "no-change";
      return yield* this.sendRequeue(j, "requeued");
    }
    if (j.timeout_terminated_at) {
      yield* reaperPort(() => this.d.invokeCollector({ instance_id: iid, outcome: "timed_out", reason: "timeout" }));
      return `timed-out:${j.job_id}`;
    }
    yield* reaperPort(() => this.d.invokeCollector({ instance_id: iid, outcome: "failure", reason: j.spot_interrupted_at ? "spot-interrupted" : "terminated-without-result" }));
    return `failed:${j.job_id}`;
  });

  /** Send the on-demand `requeue` message for a `requeued` parent, then record that it was sent. */
  private readonly sendRequeue = Effect.fnUntraced({ self: this }, function* (j: JobRecord, outcome: "requeued" | "requeue-resent") {
    yield* reaperPort(() => this.d.sqs.sendMessage({ MessageBody: JSON.stringify({ type: "requeue", job_id: j.job_id, market: "on-demand" }), DelaySeconds: 0 }));
    yield* reaperPort(() => this.d.jobs.updateItem(j.job_id, { requeue_sent_at: iso(this.d.now()) }, { state_in: ["FAILED"], attribute_not_exists: ["requeue_sent_at"] }));
    return `${outcome}:${j.job_id}`;
  });

  /** Re-check the running-VM cap against EC2 itself (T-10): orphans first, then the newest excess. */
  private readonly enforceCap = Effect.fnUntraced({ self: this }, function* (instances: Ec2Instance[], tracked: Set<string>, running: JobRecord[], scanComplete: boolean) {
    const out: string[] = [];
    const alive = instances.filter((i) => ALIVE.has(i.State.Name));
    // A partial jobs scan cannot prove an instance is untracked, so orphan termination is skipped.
    if (scanComplete) {
      const orphans = alive.filter((i) => !tracked.has(i.InstanceId) && this.age(i.LaunchTime) > this.d.config.orphanGraceSeconds);
      if (orphans.length) {
        yield* reaperPort(() => this.d.ec2.terminateInstances(orphans.map((i) => i.InstanceId)));
        out.push(...orphans.map((i) => `orphan:${i.InstanceId}`));
      }
    }
    const live = alive.filter((i) => tracked.has(i.InstanceId)).sort((a, b) => Date.parse(a.LaunchTime) - Date.parse(b.LaunchTime));
    const excess = live.slice(this.d.config.maxRunningVms);
    if (excess.length) {
      yield* reaperPort(() => this.d.ec2.terminateInstances(excess.map((i) => i.InstanceId)));
      for (const i of excess) {
        yield* reaperPort(() => this.d.invokeCollector({ instance_id: i.InstanceId, outcome: "failure", reason: "cap-exceeded" }));
        const j = running.find((r) => r.instance_id === i.InstanceId);
        out.push(`over-cap:${j?.job_id ?? i.InstanceId}`);
      }
    }
    return out;
  });
}

export function makeHandler(deps: ReaperDeps) {
  const r = new Reaper(deps);
  return async (event: EventBridgeEvent) => {
    const out = await r.handle(event ?? {});
    deps.log("reaper: done", { out });
    return { out };
  };
}
