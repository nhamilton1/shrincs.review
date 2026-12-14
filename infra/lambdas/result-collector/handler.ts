// result-collector (03 §2.3 B Outputs/Logs, §2.3 D step 5; 01 REQ-572, REQ-577; T-12, T-13; ADRs 5030, 5032).
// Inputs:
//   - S3 object-created on `results/<instance-id>/result.tar.zst` (results bucket);
//   - `{type: "job-started", instance_id}` from the dispatcher or reaper → open the `in_progress` check run;
//   - `{instance_id, outcome: "timed_out" | "failure" | "cancelled", reason}` from the reaper or dispatcher.
// Only the instance ID (and an enumerated reason) is taken from an invoke payload; every other fact comes from
// the DynamoDB job row. Check-run text is built only from collector-generated structured fields plus a log link.
// Phase 4 test rows (`job.test`, quarantine only, ADR 5094) are claimed and recorded exactly like real jobs, but never
// reach the checks port (GitHub) and never write to the public artifacts bucket.
import * as Effect from "effect/Effect";
import { checkName, jobByInstance, INSTANCE_ID_RE, type JobRecord, type JobState } from "../dispatcher/jobs.ts";
import type { CollectorDeps, UpdateCheckRunParams } from "./ports.ts";
import { decompress, parseManifest, readTar, ResultError } from "./result.ts";
import { sanitizeLog, wrapLog } from "./sanitize.ts";

export const REASONS = [
  "superseded", "input-too-large", "staging-failed", "timeout", "terminated-without-result", "cap-exceeded",
  "spot-interrupted", "orphaned", "fixture-mismatch",
] as const;
export type Reason = (typeof REASONS)[number];

export interface S3Event {
  Records: { eventSource?: string; s3: { bucket: { name: string }; object: { key: string; size?: number } } }[];
}

export type CollectorEvent =
  | S3Event
  | { type: "job-started"; instance_id: string }
  | { instance_id: string; outcome: "timed_out" | "failure" | "cancelled"; reason?: string };

type Conclusion = "success" | "failure" | "timed_out" | "cancelled";

// `results/<runner role unique id>:<instance id>/result.tar.zst`, the VM's `${aws:userid}` (CONTRACT §0).
const KEY_RE = /^results\/(AROA[A-Z0-9]{12,}):(i-[0-9a-f]{8,17})\/result\.tar\.zst$/;

/** Structured check-run output (REQ-577). Never includes text from the job or its log. */
export function checkOutput(job: JobRecord, conclusion: Conclusion | "in_progress"): { title: string; summary: string } {
  const lines = [`job_type: ${job.job_type}`, `job: ${job.job_id}`, `commit: ${job.head_sha}`, `attempt: ${job.attempt}`, `market: ${job.market}`];
  if (conclusion === "in_progress") lines.push("status: in_progress");
  else {
    lines.push(`conclusion: ${conclusion}`);
    if (job.result) {
      lines.push(`result: ${job.result.status}`, `exit_code: ${job.result.exit_code}`, `duration_s: ${job.result.duration_s}`);
      if (job.result.tests) lines.push(`tests: passed=${job.result.tests.passed} failed=${job.result.tests.failed} skipped=${job.result.tests.skipped}`);
    }
    if (job.reason) lines.push(`reason: ${job.reason}`);
    if (job.log_url) lines.push(`log: ${job.log_url}`);
  }
  return {
    title: `${checkName(job.job_type)}: ${conclusion}`,
    summary: "Informational isolated-runner result. The log is untrusted output (REQ-572).\n\n```\n" + lines.join("\n") + "\n```",
  };
}

function iso(d: Date): string {
  return d.toISOString();
}

function collectorIO<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (error) => error });
}

export class Collector {
  constructor(private readonly d: CollectorDeps) {}

  async handle(ev: CollectorEvent): Promise<string[]> {
    if ("Records" in ev && Array.isArray(ev.Records)) {
      return Effect.runPromise(Effect.forEach(ev.Records, ({ s3 }) =>
        this.collectResult(s3.bucket.name, s3.object.key, s3.object.size), { concurrency: 1 }));
    }
    const o = ev as Record<string, unknown>;
    if (typeof o.instance_id !== "string" || !INSTANCE_ID_RE.test(o.instance_id)) return ["ignored:bad-input"];
    if (o.type === "job-started") return [await this.started(o.instance_id)];
    if (o.outcome === "timed_out" || o.outcome === "failure" || o.outcome === "cancelled") {
      const reason = REASONS.includes(o.reason as Reason) ? (o.reason as Reason) : undefined;
      return [await this.closeWithout(o.instance_id, o.outcome, reason)];
    }
    return ["ignored:bad-input"];
  }

  /** Open the `in_progress` check run (ADR 5030). A re-run reuses its parent's check run. */
  async started(instanceId: string): Promise<string> {
    const job = await jobByInstance(this.d.jobs, instanceId);
    if (!job) return "unknown-instance";
    if (job.state !== "RUNNING" || job.collected_at) return "not-running";
    if (job.test) return "test-job"; // no check run for a test row
    const out = checkOutput(job, "in_progress");
    if (job.check_run_id !== undefined) {
      if (job.attempt === 1) return "check-exists";
      await this.d.checks.updateCheckRun(job.check_run_id, { status: "in_progress", output: out });
      return `check-reused:${job.check_run_id}`;
    }
    const { id } = await this.d.checks.createCheckRun({
      name: checkName(job.job_type), head_sha: job.head_sha, external_id: job.job_id, status: "in_progress",
      started_at: job.started_at ?? iso(this.d.now()), output: out,
    });
    await this.d.jobs.updateItem(job.job_id, { check_run_id: id }, { attribute_not_exists: ["check_run_id"] });
    // A result collected meanwhile completed a different run; close this one the same way so nothing stays open.
    const after = await this.d.jobs.getItem(job.job_id);
    if (after && after.kind === "job" && after.collected_at && after.conclusion) {
      await this.d.checks.updateCheckRun(id, this.completion(after, after.conclusion as Conclusion));
    }
    return `check-created:${id}`;
  }

  private completion(job: JobRecord, conclusion: Conclusion): UpdateCheckRunParams {
    return {
      status: "completed", conclusion, completed_at: job.finished_at ?? iso(this.d.now()), output: checkOutput(job, conclusion),
      ...(job.log_url ? { details_url: job.log_url } : {}),
    };
  }

  private readonly settle = Effect.fnUntraced(function* (
    this: Collector, job: JobRecord, conclusion: Conclusion, fields: Partial<JobRecord>,
  ) {
    yield* collectorIO(() => this.d.jobs.updateItem(job.job_id, { ...fields, conclusion }));
    if (job.test) return; // test rows never touch GitHub
    const p = this.completion({ ...job, ...fields, conclusion }, conclusion);
    const id = job.check_run_id;
    if (id !== undefined) yield* collectorIO(() => this.d.checks.updateCheckRun(id, p));
    else {
      const created = yield* collectorIO(() => this.d.checks.createCheckRun({ name: checkName(job.job_type), head_sha: job.head_sha, external_id: job.job_id, ...p }));
      yield* collectorIO(() => this.d.jobs.updateItem(job.job_id, { check_run_id: created.id }, { attribute_not_exists: ["check_run_id"] }));
    }
  });

  /** Single-collection guard: the first of (result, reaper, dispatcher) to claim the row wins. */
  private readonly claim = Effect.fnUntraced(function* (this: Collector, instanceId: string, state: JobState) {
    const job = yield* collectorIO(() => jobByInstance(this.d.jobs, instanceId));
    if (!job) return "unknown-instance";
    const claimed = yield* collectorIO(() => this.d.jobs.updateItem(job.job_id, { collected_at: iso(this.d.now()) },
      { state_in: [state], attribute_not_exists: ["collected_at"] }));
    return claimed ? job : "duplicate";
  });

  closeWithout(instanceId: string, outcome: "timed_out" | "failure" | "cancelled", reason: Reason | undefined): Promise<string> {
    return Effect.runPromise(Effect.gen({ self: this }, function* () {
      const job = yield* this.claim(instanceId, outcome === "cancelled" ? "CANCELLED" : "RUNNING");
      if (typeof job === "string") return job;
      yield* this.settle(job, outcome, {
        state: outcome === "cancelled" ? "CANCELLED" : outcome === "timed_out" ? "TIMED_OUT" : "FAILED",
        reason: reason ?? (outcome === "timed_out" ? "timeout" : job.reason),
        finished_at: job.finished_at ?? iso(this.d.now()),
      });
      return `${outcome}:${job.job_id}`;
    }));
  }

  fromS3(bucket: string, rawKey: string, size: number | undefined): Promise<string> {
    return Effect.runPromise(this.collectResult(bucket, rawKey, size));
  }

  private readonly collectResult = Effect.fnUntraced(function* (this: Collector, bucket: string, rawKey: string, size: number | undefined) {
    const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    const m = KEY_RE.exec(key);
    if (bucket !== this.d.config.resultsBucket || !m || m[1] !== this.d.config.runnerRoleId) return "ignored:key";
    const instanceId = m[2]!;
    const job = yield* this.claim(instanceId, "RUNNING");
    if (typeof job === "string") return job;
    const { manifest, logBytes, invalid } = yield* collectorIO(async () => {
      if (size !== undefined && size > this.d.config.resultMaxBytes) throw new ResultError("too-large");
      const obj = await this.d.s3.getObject({ Bucket: bucket, Key: key, maxBytes: this.d.config.resultMaxBytes });
      if (obj.byteLength > this.d.config.resultMaxBytes) throw new ResultError("too-large");
      const files = readTar(decompress(obj, this.d.config.unpackedMaxBytes));
      const manifest = parseManifest(files.get("manifest.json"), { instance_id: instanceId, job_type: job.job_type });
      return { manifest, logBytes: files.get("log.txt"), invalid: undefined };
    }).pipe(Effect.catch((error) => {
      if (error instanceof ResultError) return Effect.succeed({ manifest: undefined, logBytes: undefined, invalid: `result-${error.code}` });
      // Release only transient read failures, never failures after publication begins.
      return collectorIO(() => this.d.jobs.updateItem(job.job_id, { collected_at: undefined }, { state_in: ["RUNNING"] }))
        .pipe(Effect.andThen(Effect.fail(error)));
    }));
    const now = iso(this.d.now());
    let log_url: string | undefined;
    if (manifest && !job.test) {
      const { text, truncated } = sanitizeLog(logBytes ?? new Uint8Array(), this.d.config.logMaxBytes);
      const logKey = `logs/${job.job_id}/${instanceId}.txt`;
      yield* collectorIO(() => this.d.s3.putObject({
        Bucket: this.d.config.artifactsBucket, Key: logKey, Body: wrapLog(text, { job_id: job.job_id, job_type: job.job_type, pr: job.pr, head_sha: job.head_sha, repo: this.d.config.repo }, truncated),
        ContentType: "text/plain; charset=utf-8", CacheControl: "public, max-age=300", ContentDisposition: "inline",
      }));
      log_url = `${this.d.config.artifactsBaseUrl}/${logKey}`;
    }
    const conclusion: Conclusion = manifest?.status === "passed" ? "success" : "failure";
    const state: JobState = manifest && manifest.status !== "error" ? "DONE" : "FAILED";
    const result = manifest ? { status: manifest.status, exit_code: manifest.exit_code, duration_s: manifest.duration_s, ...(manifest.tests ? { tests: manifest.tests } : {}) } : job.result;
    yield* this.settle(job, conclusion, {
      state, finished_at: now, ...(result ? { result } : {}),
      ...(invalid ? { reason: invalid } : {}),
      ...(log_url ? { log_url } : {}),
    });
    return `${invalid ?? "collected"}:${job.job_id}`;
  });
}

export function makeHandler(deps: CollectorDeps) {
  const c = new Collector(deps);
  return async (event: CollectorEvent) => {
    const out = await c.handle(event);
    deps.log("result-collector: done", { out });
    return { out };
  };
}
