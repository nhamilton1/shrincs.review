// Effect-level tests for dispatcher/main.ts, reaper/main.ts, and reconciler/main.ts:
// TestClock integration, native *Effect S3/GitHub/TaskAPI wiring, error identity preservation, and zero secret leakage.
import { createHash } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { makeDispatcherHandler, makeDispatcherHandlerEffect } from "../dispatcher/main.ts";
import { instanceKey, jobId, type JobRecord } from "../dispatcher/jobs.ts";
import { S3OperationError, type S3ObjectStoreEffect } from "../lib/aws/s3.ts";
import { makeLogger, silentLogger } from "../lib/env.ts";
import { FakeCompute, FakeInvoker, MemoryObjectStore, MemoryQueue, MemoryTable, StaticSecrets, fakeFetch, jsonResponse } from "../lib/fakes.ts";
import type { ObjectStore, ReadableObjectStore, StreamingObjectStore } from "../lib/ports.ts";
import { makeReaperHandler, makeReaperHandlerEffect } from "../reaper/main.ts";
import { ReconcilerRunError } from "../reconciler/handler.ts";
import { makeReconcilerHandler, makeReconcilerHandlerEffect } from "../reconciler/main.ts";

const REPO = "shrincsnet/shrincs.review";
const GH = "https://github.test";
const API = "https://api.test";
const SHA = "a".repeat(40);
const ROLE = "AROAEXAMPLEROLEID0001";
const HMAC_SECRET = "super-secret-hmac-key-never-log-me";
const BROKER_TOKEN = "ghs_secret_broker_token_never_log_me";
const FIXED_TIME = Date.parse("2026-12-10T12:00:00.000Z");

const BASE_ENV = {
  AWS_REGION: "us-east-1",
  CONTENT_REPO: REPO,
  TASK_API_BASE: API,
  INTERNAL_HMAC_SECRET_ARN: "arn:hmac",
  GITHUB_API_BASE: GH,
};

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>, timeMs = FIXED_TIME) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(timeMs);
      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

function runExitWithTestClock<A, E>(effect: Effect.Effect<A, E>, timeMs = FIXED_TIME) {
  return Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* TestClock.setTime(timeMs);
      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

function makeEffectStore(backing: MemoryObjectStore, opts: { failOn?: Partial<Record<"get" | "put" | "getStream" | "putStream", unknown>> } = {}) {
  const nativeCalls: string[] = [];
  const wrapErr = (op: string, bucket: string, key: string, cause: unknown) =>
    new S3OperationError({ operation: op, bucket, key, kind: "unknown", cause });

  const store: StreamingObjectStore & ReadableObjectStore & ObjectStore & Pick<S3ObjectStoreEffect, "getEffect" | "putEffect" | "getStreamEffect" | "putStreamEffect"> = {
    get: (b, k) => backing.get(b, k),
    put: (b, k, body, o) => backing.put(b, k, body, o),
    putIfAbsent: (b, k, body, o) => backing.putIfAbsent(b, k, body, o),
    delete: (b, k) => backing.delete(b, k),
    list: (b, p, l) => backing.list(b, p, l),
    getStream: (b, k) => backing.getStream(b, k),
    putStream: (b, k, body, o) => backing.putStream(b, k, body, o),
    getEffect: (bucket, key) => {
      nativeCalls.push(`getEffect:${bucket}/${key}`);
      if (opts.failOn?.get !== undefined) return Effect.fail(wrapErr("S3ObjectStore.get", bucket, key, opts.failOn.get));
      return Effect.tryPromise({
        try: () => backing.get(bucket, key),
        catch: (cause) => wrapErr("S3ObjectStore.get", bucket, key, cause),
      });
    },
    putEffect: (bucket, key, body, o) => {
      nativeCalls.push(`putEffect:${bucket}/${key}`);
      if (opts.failOn?.put !== undefined) return Effect.fail(wrapErr("S3ObjectStore.put", bucket, key, opts.failOn.put));
      return Effect.tryPromise({
        try: () => backing.put(bucket, key, body, o),
        catch: (cause) => wrapErr("S3ObjectStore.put", bucket, key, cause),
      });
    },
    getStreamEffect: (bucket, key) => {
      nativeCalls.push(`getStreamEffect:${bucket}/${key}`);
      if (opts.failOn?.getStream !== undefined) return Effect.fail(wrapErr("S3ObjectStore.getStream", bucket, key, opts.failOn.getStream));
      return Effect.tryPromise({
        try: () => backing.getStream(bucket, key),
        catch: (cause) => wrapErr("S3ObjectStore.getStream", bucket, key, cause),
      });
    },
    putStreamEffect: (bucket, key, body, o) => {
      nativeCalls.push(`putStreamEffect:${bucket}/${key}`);
      if (opts.failOn?.putStream !== undefined) return Effect.fail(wrapErr("S3ObjectStore.putStream", bucket, key, opts.failOn.putStream));
      return Effect.tryPromise({
        try: () => backing.putStream(bucket, key, body, o),
        catch: (cause) => wrapErr("S3ObjectStore.putStream", bucket, key, cause),
      });
    },
  };
  return { store, nativeCalls };
}

describe("dispatcher/main Effect wiring", () => {
  const dispatcherEnv = {
    ...BASE_ENV,
    BROKER_FUNCTION_NAME: "broker-dispatcher",
    COLLECTOR_FUNCTION_NAME: "result-collector",
    JOBS_TABLE: "jobs",
    JOB_QUEUE_URL: "https://sqs/jobs",
    STAGING_BUCKET: "staging",
    LAUNCH_TEMPLATES: '{"harness-untrusted":"lt-1"}',
    RUNNER_SUBNETS: "subnet-1",
    RUNNER_SECURITY_GROUP_IDS: "sg-runner",
    MAX_RUNNING_VMS: "4",
    MAX_JOB_HOURS_PER_DAY: "40",
    PUSH_DEBOUNCE_SECONDS: "120",
    TARBALL_MAX_MIB: "200",
    DISPATCH_MODE: "live",
    RUNNER_ROLE_ID: ROLE,
  };

  it("uses TestClock when ports.now is omitted, calls native S3 *Effect methods, and leaks no secrets in logs", async () => {
    const table = new MemoryTable({ jobs: ["job_id"] });
    const compute = new FakeCompute();
    const backing = new MemoryObjectStore();
    const { store, nativeCalls } = makeEffectStore(backing);
    const queue = new MemoryQueue();
    const invoker = new FakeInvoker({
      "broker-dispatcher": () => ({ token: BROKER_TOKEN, expires_at: new Date(FIXED_TIME + 3_600_000).toISOString() }),
    });
    const logLines: string[] = [];
    const logger = makeLogger({ fn: "dispatcher" }, (line) => logLines.push(line));
    const f = fakeFetch(
      (req) => {
        if (req.url.origin === GH && req.url.pathname === `/repos/${REPO}/compare/main...${SHA}`) {
          return jsonResponse({ status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: [{ filename: "findings/FND-000010/evidence/poc.py", status: "added" }] });
        }
        if (req.url.origin === GH && req.url.pathname === `/repos/${REPO}/tarball/${SHA}`) {
          return new Response(new Uint8Array(512), { status: 200, headers: { "content-length": "512" } });
        }
        if (req.url.origin === API && req.url.pathname === "/internal/quotas/consume") {
          return jsonResponse({ job_id: JSON.parse(req.body).job_id, allowed: true, reason: "ok", remaining: 3 });
        }
        return undefined;
      },
    );

    const handleEffect = makeDispatcherHandlerEffect(dispatcherEnv, {
      secrets: new StaticSecrets({ "arn:hmac": HMAC_SECRET }),
      invoker,
      table,
      compute,
      store,
      queue,
      fetch: f,
      sleep: async () => {},
      logger,
    });

    const ev = {
      kind: "pull_request.synchronize",
      delivery: "d-clock",
      repo: REPO,
      sender: { id: 42, login: "alice" },
      pr: { number: 7, head_sha: SHA, base_ref: "main", head_ref: "t/TASK-000001/3/FND-000010", head_repo: "alice/x", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null },
    };

    const res1 = await runWithTestClock(handleEffect({ Records: [{ messageId: "m1", body: JSON.stringify(ev) }] }));
    expect(res1).toEqual({ batchItemFailures: [] });
    const latest = await table.get("jobs", { job_id: "latest#7" });
    expect(latest?.at).toBe("2026-12-10T12:00:00.000Z");

    const [delayed] = await queue.receive("https://sqs/jobs");
    const res2 = await runWithTestClock(
      handleEffect({ Records: [{ messageId: "m2", body: delayed!.body }] }),
      FIXED_TIME + 120_000,
    );
    expect(res2).toEqual({ batchItemFailures: [] });

    const [inst] = [...compute.instances.values()];
    const row = await table.get("jobs", { job_id: jobId(7, "harness-untrusted", SHA) });
    expect(row).toMatchObject({
      state: "RUNNING",
      created_at: "2026-12-10T12:02:00.000Z",
      started_at: "2026-12-10T12:02:00.000Z",
      instance_id: inst!.id,
    });
    expect(nativeCalls).toEqual([
      `putStreamEffect:staging/jobs/${ROLE}:${inst!.id}/input.tar.gz`,
      `putEffect:staging/jobs/${ROLE}:${inst!.id}/job.json`,
    ]);

    const allLogs = logLines.join("\n");
    expect(allLogs).not.toContain(HMAC_SECRET);
    expect(allLogs).not.toContain(BROKER_TOKEN);
    expect(logLines.map((l) => JSON.parse(l)).some((l) => l.msg === "dispatcher.github" && l.github_calls === 2)).toBe(true);
  });

  it("uses native getStreamEffect in quarantine mode and surfaces staging failure cleanly", async () => {
    const table = new MemoryTable({ jobs: ["job_id"] });
    const compute = new FakeCompute();
    const backing = new MemoryObjectStore();
    const fixture = Buffer.from("fixture-data");
    const sha = createHash("sha256").update(fixture).digest("hex");
    await backing.put("staging", `test-fixtures/${sha}.tar.gz`, fixture);
    const { store, nativeCalls } = makeEffectStore(backing, { failOn: { putStream: new Error("s3-write-denied") } });
    const invoker = new FakeInvoker();

    const h = makeDispatcherHandler(
      { ...dispatcherEnv, DISPATCH_MODE: "quarantine" },
      {
        secrets: new StaticSecrets({}),
        invoker,
        table,
        compute,
        store,
        queue: new MemoryQueue(),
        fetch: fakeFetch(),
        sleep: async () => {},
        logger: silentLogger,
      },
    );

    const body = JSON.stringify({ type: "test", test_id: "p4-s3-fail", scenario: "isolation", job_type: "harness-untrusted", fixture_sha256: sha });
    expect(await h({ Records: [{ messageId: "t1", body }] })).toEqual({ batchItemFailures: [] });
    expect(nativeCalls[0]).toBe(`getStreamEffect:staging/test-fixtures/${sha}.tar.gz`);
    expect(nativeCalls[1]).toMatch(/^putStreamEffect:staging\/jobs\//);
    const [inst] = [...compute.instances.values()];
    expect(inst!.state).toBe("terminated");
    expect(invoker.calls.some((c) => c.name === "result-collector" && (c.payload as { reason?: string }).reason === "staging-failed")).toBe(true);
  });
});

describe("reaper/main Effect wiring", () => {
  const reaperEnv = {
    AWS_REGION: "us-east-1",
    JOBS_TABLE: "jobs",
    JOB_QUEUE_URL: "https://sqs/jobs",
    COLLECTOR_FUNCTION_NAME: "result-collector",
    MAX_RUNNING_VMS: "4",
  };

  function makeRunningJob(iid: string, extra: Partial<JobRecord> = {}): JobRecord {
    return {
      kind: "job",
      job_id: "j1",
      pr: 7,
      head_sha: SHA,
      job_type: "harness-untrusted",
      author_id: 42,
      market: "spot",
      attempt: 1,
      state: "RUNNING",
      created_at: "2026-12-10T11:00:00.000Z",
      started_at: "2026-12-10T11:50:00.000Z",
      deadline_at: "2026-12-10T11:59:00.000Z",
      day: "2026-12-10",
      instance_id: iid,
      check_run_id: 1,
      expires_at: 0,
      ...extra,
    };
  }

  it("uses TestClock for deadline evaluation and EMF timestamp when ports.now is omitted", async () => {
    const compute = new FakeCompute();
    const iid = await compute.runInstance({ launchTemplate: { id: "lt-1" }, tags: { "shrincs:role": "job" } });
    compute.instances.get(iid)!.state = "running";
    const table = new MemoryTable({ jobs: ["job_id"] });
    await table.put("jobs", { ...makeRunningJob(iid) });
    await table.put("jobs", { kind: "instance", job_id: instanceKey(iid), target: "j1", expires_at: 0 });
    const invoker = new FakeInvoker();
    const lines: string[] = [];

    const handleEffect = makeReaperHandlerEffect(reaperEnv, {
      invoker,
      table,
      compute,
      queue: new MemoryQueue(),
      logger: silentLogger,
      emit: (l) => lines.push(l),
    });

    const result = await runWithTestClock(handleEffect({ source: "aws.events", "detail-type": "Scheduled Event" }));
    expect(result).toEqual({ out: ["timed-out:j1"] });
    expect(compute.instances.get(iid)!.state).toBe("terminated");
    expect(lines).toHaveLength(1);
    const emf = JSON.parse(lines[0]!);
    expect(emf._aws.Timestamp).toBe(FIXED_TIME);
    expect(emf.RunningVMs).toBe(1);
  });

  it("preserves exact error identity when emit throws synchronously or a port rejects with a non-Error", async () => {
    const table = new MemoryTable({ jobs: ["job_id"] });
    const emitFailure = { code: "stdout-broken" };
    const h = makeReaperHandler(reaperEnv, {
      invoker: new FakeInvoker(),
      table,
      compute: new FakeCompute(),
      queue: new MemoryQueue(),
      logger: silentLogger,
      emit: () => {
        throw emitFailure;
      },
    });
    await expect(h({ source: "aws.events", "detail-type": "Scheduled Event" })).rejects.toBe(emitFailure);

    const ec2Failure = { code: "ec2-throttled" };
    const failingCompute = new FakeCompute();
    failingCompute.describe = async () => {
      throw ec2Failure;
    };
    const h2 = makeReaperHandlerEffect(reaperEnv, {
      invoker: new FakeInvoker(),
      table,
      compute: failingCompute,
      queue: new MemoryQueue(),
      logger: silentLogger,
      emit: () => {},
    });
    const exit = await runExitWithTestClock(h2({ source: "aws.events", "detail-type": "Scheduled Event" }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBe(ec2Failure);
    }
  });
});

describe("reconciler/main Effect wiring", () => {
  const reconcilerEnv = {
    ...BASE_ENV,
    BROKER_FUNCTION_NAME: "broker-reconciler",
    HYGIENE_FUNCTION_NAME: "hygiene",
    CHECKPOINT_BUCKET: "audit",
  };

  it("uses TestClock for lookback since & checkpoint timestamps, native S3 *Effect, and native healthzEffect", async () => {
    const backing = new MemoryObjectStore();
    const { store, nativeCalls } = makeEffectStore(backing);
    const seenPayloads: unknown[] = [];
    const broker = new FakeInvoker({
      "broker-reconciler": (p: { action: string; ids?: string[]; since?: string }) => {
        seenPayloads.push(p);
        if (p.action === "list-deliveries") {
          return {
            deliveries: [{ id: "42", guid: "g-42", delivered_at: "2026-12-10T11:30:00Z", redelivery: false, status_code: 502, event: "pull_request", action: "opened" }],
            truncated: false,
          };
        }
        if (p.action === "list-lease-unverified") {
          return { issues: [{ number: 9, pull_request: true }] };
        }
        return { results: (p.ids ?? []).map((id) => ({ id, ok: true })) };
      },
    });
    const logLines: string[] = [];
    const logger = makeLogger({ fn: "reconciler" }, (line) => logLines.push(line));
    const f = fakeFetch((req) => (req.url.origin === API && req.url.pathname === "/healthz" ? jsonResponse({ ok: true }) : undefined));

    const handleEffect = makeReconcilerHandlerEffect(reconcilerEnv, {
      secrets: new StaticSecrets({ "arn:hmac": HMAC_SECRET }),
      invoker: broker,
      store,
      fetch: f,
      sleep: async () => {},
      logger,
    });

    const res = await runWithTestClock(handleEffect());
    expect(res).toMatchObject({ redelivered: ["g-42"], resynced: [9], api_reachable: true, errors: [] });
    expect(seenPayloads[0]).toMatchObject({
      action: "list-deliveries",
      since: "2026-12-09T12:00:00.000Z",
    });
    expect(nativeCalls).toEqual([
      "getEffect:audit/reconciler/checkpoint.json",
      "putEffect:audit/reconciler/checkpoint.json",
    ]);
    const cp = JSON.parse((await backing.get("audit", "reconciler/checkpoint.json"))!.toString("utf8"));
    expect(cp.last_run).toBe("2026-12-10T12:00:00.000Z");
    expect(cp.redelivered["g-42"]).toBe("2026-12-10T12:00:00.000Z");
    expect(logLines.join("\n")).not.toContain(HMAC_SECRET);
  });

  it("preserves S3 error cause identity and ReconcilerRunError on refused redelivery", async () => {
    const backing = new MemoryObjectStore();
    const s3Cause = new Error("kms-access-denied");
    const { store } = makeEffectStore(backing, { failOn: { get: s3Cause } });
    const h = makeReconcilerHandler(reconcilerEnv, {
      secrets: new StaticSecrets({ "arn:hmac": HMAC_SECRET }),
      invoker: new FakeInvoker(),
      store,
      fetch: fakeFetch(),
      sleep: async () => {},
      logger: silentLogger,
    });
    await expect(h()).rejects.toBe(s3Cause);

    const broker = new FakeInvoker({
      "broker-reconciler": (p: { action: string; ids?: string[] }) => {
        if (p.action === "list-deliveries") {
          return {
            deliveries: [{ id: "77", guid: "g-77", delivered_at: "2026-12-10T11:30:00Z", redelivery: false, status_code: 500, event: "push", action: null }],
            truncated: false,
          };
        }
        return { results: [] }; // empty result triggers broker-returned-no-result error
      },
    });
    const h2 = makeReconcilerHandlerEffect(reconcilerEnv, {
      secrets: new StaticSecrets({ "arn:hmac": HMAC_SECRET }),
      invoker: broker,
      store: new MemoryObjectStore(),
      fetch: fakeFetch((req) => (req.url.pathname === "/healthz" ? jsonResponse({ ok: false }, 503) : undefined)),
      sleep: async () => {},
      logger: silentLogger,
    });
    const exit = await runExitWithTestClock(h2());
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause);
      expect(err).toBeInstanceOf(ReconcilerRunError);
      expect((err as ReconcilerRunError).result.errors[0]).toContain("broker returned no result for 77");
    }
  });
});
