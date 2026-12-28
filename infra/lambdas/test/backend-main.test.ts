// Wiring tests: each backend main.ts factory runs end to end against the lib fakes (fakeFetch for GitHub and the
// Task API, MemoryTable / MemoryObjectStore / MemoryQueue / FakeCompute / FakeInvoker for AWS).
import { gzipSync, zstdCompressSync } from "node:zlib";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { hashRecordMarkdown } from "../../../checker/src/auto-review.ts";
import { verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { silentLogger } from "../lib/env.ts";
import { runHttpClient } from "../lib/http-attempt.ts";
import { FakeCompute, FakeInvoker, FakeKmsSigner, MemoryObjectStore, MemoryQueue, MemoryTable, StaticSecrets, fakeFetch, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import { makeDispatcherHandler } from "../dispatcher/main.ts";
import { makeCollectorHandler } from "../result-collector/main.ts";
import { makeReaperHandler } from "../reaper/main.ts";
import { makeMergeQueueHandler, makeMergeQueueHandlerEffect, PR_GATE_BACKOFF_KEY, SCAN_CURSOR_KEY } from "../merge-queue/main.ts";
import type { MergeQueueEvent } from "../merge-queue/handler.ts";
import { makeReconcilerHandler } from "../reconciler/main.ts";
import { brokerFromEnv } from "../broker/main.ts";
import { RESYNC_LABEL, RESYNC_SCOPE } from "../broker/core.ts";
import { makeSweeperHandler } from "../sweeper/main.ts";
import { writeTar } from "../result-collector/result.ts";
import { instanceKey, jobId, type JobRecord } from "../dispatcher/jobs.ts";
import { normalize, sideRoutesFor } from "../webhook-ingest/core.ts";

const REPO = "shrincsnet/shrincs.review";
const GH = "https://api.github.test";
const API = "https://staging.shrincs.test";
const HMAC = "hmac-test";
const ROLE = "AROAEXAMPLEROLEID0001";
const SHA = "a".repeat(40);
const NOW = new Date("2026-12-10T12:00:00Z");
const now = () => NOW;
const base = { AWS_REGION: "us-east-1", CONTENT_REPO: REPO, TASK_API_BASE: API, INTERNAL_HMAC_SECRET_ARN: "arn:hmac", GITHUB_API_BASE: GH };
const brokerToken = () => ({ token: "ghs_test", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: {} });
const gh = (method: string, path: string | RegExp, reply: (r: FakeRequest) => Response) => (r: FakeRequest) =>
  r.url.origin === GH && r.method === method && (typeof path === "string" ? r.url.pathname === path : path.test(r.url.pathname)) ? reply(r) : undefined;
const api = (method: string, path: string, reply: (r: FakeRequest) => Response) => (r: FakeRequest) =>
  r.url.origin === API && r.method === method && r.url.pathname === path ? reply(r) : undefined;
const signed = (r: FakeRequest) => verifyInternal(HMAC, { timestamp: r.headers["x-shrincs-timestamp"], delivery: r.headers["x-shrincs-delivery"], signature: r.headers["x-shrincs-signature-256"] }, r.body, NOW).ok;

describe("dispatcher main", () => {
  it("debounces via SQS, then launches a Spot VM through EC2, streams the tarball to S3 and asks the collector", async () => {
    const table = new MemoryTable({ jobs: ["job_id"] });
    const compute = new FakeCompute();
    const store = new MemoryObjectStore();
    const queue = new MemoryQueue();
    const invoker = new FakeInvoker({ "broker-dispatcher": brokerToken });
    const quota: boolean[] = [];
    const findingMd = "---\nid: FND-000010\ntype: finding\ntitle: Example\nclaim: Claim\n---\nBody text.\n";
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/pulls/7`, () => jsonResponse({ number: 7, state: "open", head: { sha: SHA }, base: { ref: "main" } })),
      gh("GET", `/repos/${REPO}/compare/main...${SHA}`, () => jsonResponse({ status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: [{ filename: "findings/FND-000010/evidence/poc.py", status: "added" }] })),
      gh("GET", `/repos/${REPO}/contents/findings/FND-000010/finding.md`, () => jsonResponse({ encoding: "base64", content: Buffer.from(findingMd).toString("base64") })),
      gh("GET", `/repos/${REPO}/tarball/${SHA}`, () => new Response(new Uint8Array(4096), { status: 200, headers: { "content-length": "4096" } })),
      api("POST", "/internal/quotas/consume", (r) => {
        quota.push(signed(r));
        return jsonResponse({ job_id: JSON.parse(r.body).job_id, allowed: true, reason: "ok", remaining: 4 });
      }),
    );
    const h = makeDispatcherHandler({
      ...base, BROKER_FUNCTION_NAME: "broker-dispatcher", COLLECTOR_FUNCTION_NAME: "result-collector", JOBS_TABLE: "jobs", JOB_QUEUE_URL: "https://sqs/jobs",
      STAGING_BUCKET: "staging", LAUNCH_TEMPLATES: '{"harness-untrusted":"lt-1"}', RUNNER_SUBNETS: "subnet-1", RUNNER_SECURITY_GROUP_IDS: "sg-runner", MAX_RUNNING_VMS: "4", MAX_JOB_HOURS_PER_DAY: "40",
      PUSH_DEBOUNCE_SECONDS: "120", TARBALL_MAX_MIB: "200", DISPATCH_MODE: "live", RUNNER_ROLE_ID: ROLE,
    }, { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker, table, compute, store, queue, fetch: f, sleep: async () => {}, now, logger: silentLogger });
    const ev = { kind: "pull_request.synchronize", delivery: "d-1", repo: REPO, sender: { id: 42, login: "alice" }, pr: { number: 7, head_sha: SHA, base_ref: "main", head_ref: "t/TASK-000001/3/FND-000010", head_repo: "alice/x", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null } };
    expect(await h({ Records: [{ messageId: "m1", body: JSON.stringify(ev) }] })).toEqual({ batchItemFailures: [] });
    const [delayed] = await queue.receive("https://sqs/jobs");
    expect(JSON.parse(delayed!.body)).toMatchObject({ type: "debounced" });
    expect(await h({ Records: [{ messageId: "m2", body: delayed!.body }] })).toEqual({ batchItemFailures: [] });
    const [inst] = [...compute.instances.values()];
    expect(inst!.input).toMatchObject({ launchTemplate: { id: "lt-1" }, market: "spot", tags: { "shrincs:role": "job", "shrincs:pr": "7" } });
    expect(inst!.input.networkInterface).toEqual({ subnetId: "subnet-1", securityGroupIds: ["sg-runner"] });
    expect(inst!.input.subnetId).toBeUndefined();
    expect((await store.get("staging", `jobs/${ROLE}:${inst!.id}/input.tar.gz`))?.length).toBe(4096);
    expect(invoker.calls.filter((c) => c.async)).toEqual([{ name: "result-collector", payload: { type: "job-started", instance_id: inst!.id }, async: true }]);
    expect(await table.get("jobs", { job_id: jobId(7, "harness-untrusted", SHA) })).toMatchObject({ state: "RUNNING", instance_id: inst!.id });
    expect(quota).toEqual([true]);
    const jobJson = JSON.parse((await store.get("staging", `jobs/${ROLE}:${inst!.id}/job.json`))!.toString());
    expect(jobJson).toEqual({
      schema: "shrincs-job-1",
      job_id: jobId(7, "harness-untrusted", SHA),
      instance_id: inst!.id,
      job_type: "harness-untrusted",
      timeout_minutes: 15,
      evidence_dirs: ["findings/FND-000010/evidence"],
      object_id: "FND-000010",
      content_hash: hashRecordMarkdown("findings/FND-000010/finding.md", findingMd),
      test: null,
    });
  });

  it("quarantine: a test message streams the fixture from S3 (no GitHub, no Task API) and writes job.json", async () => {
    const { createHash } = await import("node:crypto");
    const table = new MemoryTable({ jobs: ["job_id"] });
    const compute = new FakeCompute();
    const store = new MemoryObjectStore();
    const fixture = Buffer.from("tarball-bytes");
    const sha = createHash("sha256").update(fixture).digest("hex");
    await store.put("staging", `test-fixtures/${sha}.tar.gz`, fixture);
    const f = fakeFetch(); // any GitHub or Task API call would fail the test
    const h = makeDispatcherHandler({
      ...base, BROKER_FUNCTION_NAME: "broker-dispatcher", COLLECTOR_FUNCTION_NAME: "result-collector", JOBS_TABLE: "jobs", JOB_QUEUE_URL: "https://sqs/jobs",
      STAGING_BUCKET: "staging", LAUNCH_TEMPLATES: '{"harness-untrusted":"lt-1"}', RUNNER_SUBNETS: "subnet-1", RUNNER_SECURITY_GROUP_IDS: "sg-runner", MAX_RUNNING_VMS: "4", MAX_JOB_HOURS_PER_DAY: "40",
      PUSH_DEBOUNCE_SECONDS: "120", TARBALL_MAX_MIB: "200", DISPATCH_MODE: "quarantine", RUNNER_ROLE_ID: ROLE,
    }, { secrets: new StaticSecrets({}), invoker: new FakeInvoker({}), table, compute, store, queue: new MemoryQueue(), fetch: f, sleep: async () => {}, now, logger: silentLogger });
    const body = JSON.stringify({ type: "test", test_id: "p4-wiring", scenario: "isolation", job_type: "harness-untrusted", fixture_sha256: sha, selftest: ["host-isolation"] });
    expect(await h({ Records: [{ messageId: "t1", body }] })).toEqual({ batchItemFailures: [] });
    const [inst] = [...compute.instances.values()];
    expect(inst!.input.tags).toMatchObject({ "shrincs:test": "true", "shrincs:test-scenario": "isolation", "shrincs:role": "job" });
    expect((await store.get("staging", `jobs/${ROLE}:${inst!.id}/input.tar.gz`))?.equals(fixture)).toBe(true);
    expect(JSON.parse((await store.get("staging", `jobs/${ROLE}:${inst!.id}/job.json`))!.toString())).toMatchObject({ job_id: "test-p4-wiring", instance_id: inst!.id, test: { scenario: "isolation", selftest: ["host-isolation"], hold_seconds: 0 } });
    expect(await table.get("jobs", { job_id: "test-p4-wiring" })).toMatchObject({ state: "RUNNING", pr: 0, test: { scenario: "isolation" } });
    // A PR event in quarantine is dropped.
    const ev = { kind: "pull_request.synchronize", delivery: "d-2", repo: REPO, sender: { id: 42, login: "alice" }, pr: { number: 8, head_sha: SHA, base_ref: "main", head_ref: "x", head_repo: "alice/x", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null } };
    expect(await h({ Records: [{ messageId: "t2", body: JSON.stringify(ev) }] })).toEqual({ batchItemFailures: [] });
    expect(await table.get("jobs", { job_id: "latest#8" })).toBeUndefined();
  });
});

function job(extra: Partial<JobRecord> = {}): JobRecord {
  return { kind: "job", job_id: "j1", pr: 7, head_sha: SHA, job_type: "harness-untrusted", author_id: 42, market: "spot", attempt: 1, state: "RUNNING", created_at: NOW.toISOString(), started_at: "2026-12-10T11:50:00Z", deadline_at: "2026-12-10T12:15:00Z", day: "2026-12-10", expires_at: 0, ...extra };
}

describe("result-collector main", () => {
  it("collects a result object, publishes the sanitized log and completes the check through broker-collector", async () => {
    const iid = "i-0123456789abcdef0";
    const table = new MemoryTable({ jobs: ["job_id"] });
    await table.put("jobs", { ...job({ instance_id: iid, check_run_id: 55 }) });
    await table.put("jobs", { kind: "instance", job_id: instanceKey(iid), target: "j1", expires_at: 0 });
    const store = new MemoryObjectStore();
    const manifest = { schema: "shrincs-result-1", instance_id: iid, job_type: "harness-untrusted", status: "passed", exit_code: 0, duration_s: 3 };
    await store.put("results", `results/${ROLE}:${iid}/result.tar.zst`, zstdCompressSync(writeTar([["manifest.json", Buffer.from(JSON.stringify(manifest))], ["log.txt", Buffer.from("ok\x1b[31m\n")]])));
    const patches: unknown[] = [];
    const f = fakeFetch(gh("PATCH", `/repos/${REPO}/check-runs/55`, (r) => (patches.push(JSON.parse(r.body)), jsonResponse({ id: 55 }))));
    const h = makeCollectorHandler({ ...base, BROKER_FUNCTION_NAME: "broker-collector", JOBS_TABLE: "jobs", RESULTS_BUCKET: "results", ARTIFACTS_BUCKET: "artifacts", ARTIFACTS_BASE_URL: "https://artifacts.shrincs.review", RUNNER_ROLE_ID: ROLE, RESULT_MAX_MIB: "100" },
      { invoker: new FakeInvoker({ "broker-collector": brokerToken }), table, store, fetch: f, sleep: async () => {}, now, logger: silentLogger });
    expect(await h({ Records: [{ s3: { bucket: { name: "results" }, object: { key: `results/${ROLE}:${iid}/result.tar.zst`, size: 100 } } }] })).toEqual({ out: ["collected:j1"] });
    const log = store.objects.get(`artifacts/logs/j1/${iid}.txt`)!;
    expect(log.contentType).toBe("text/plain; charset=utf-8");
    expect(log.body.toString()).not.toContain("\x1b");
    expect(patches[0]).toMatchObject({ status: "completed", conclusion: "success", details_url: `https://artifacts.shrincs.review/logs/j1/${iid}.txt` });
    expect(await table.get("jobs", { job_id: "j1" })).toMatchObject({ state: "DONE" });
  });

  it("refuses an object whose HeadObject size exceeds RESULT_MAX_MIB without ever buffering it", async () => {
    const iid = "i-0123456789abcdef0";
    const table = new MemoryTable({ jobs: ["job_id"] });
    await table.put("jobs", { ...job({ instance_id: iid, check_run_id: 55 }) });
    await table.put("jobs", { kind: "instance", job_id: instanceKey(iid), target: "j1", expires_at: 0 });
    const store = new MemoryObjectStore();
    await store.put("results", `results/${ROLE}:${iid}/result.tar.zst`, Buffer.alloc(1024 * 1024 + 1));
    store.gets = 0;
    const patches: unknown[] = [];
    const f = fakeFetch(gh("PATCH", `/repos/${REPO}/check-runs/55`, (r) => (patches.push(JSON.parse(r.body)), jsonResponse({ id: 55 }))));
    const h = makeCollectorHandler({ ...base, BROKER_FUNCTION_NAME: "broker-collector", JOBS_TABLE: "jobs", RESULTS_BUCKET: "results", ARTIFACTS_BUCKET: "artifacts", ARTIFACTS_BASE_URL: "https://artifacts.shrincs.review", RUNNER_ROLE_ID: ROLE, RESULT_MAX_MIB: "1" },
      { invoker: new FakeInvoker({ "broker-collector": brokerToken }), table, store, fetch: f, sleep: async () => {}, now, logger: silentLogger });
    // The event claims a small size; only HeadObject reveals the real one.
    expect(await h({ Records: [{ s3: { bucket: { name: "results" }, object: { key: `results/${ROLE}:${iid}/result.tar.zst`, size: 10 } } }] })).toEqual({ out: ["result-too-large:j1"] });
    expect(store.gets).toBe(0);
    expect(patches[0]).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(await table.get("jobs", { job_id: "j1" })).toMatchObject({ state: "FAILED", reason: "result-too-large" });
  });
});

describe("reaper main", () => {
  it("terminates an overdue job VM via EC2, asks the collector, and emits the RunningVMs EMF metric", async () => {
    const compute = new FakeCompute();
    const iid = await compute.runInstance({ launchTemplate: { id: "lt-1" }, tags: { "shrincs:role": "job" } });
    compute.instances.get(iid)!.state = "running";
    const table = new MemoryTable({ jobs: ["job_id"] });
    await table.put("jobs", { ...job({ instance_id: iid, deadline_at: "2026-12-10T11:59:00Z", check_run_id: 1 }) });
    await table.put("jobs", { kind: "instance", job_id: instanceKey(iid), target: "j1", expires_at: 0 });
    const invoker = new FakeInvoker();
    const lines: string[] = [];
    const h = makeReaperHandler({ AWS_REGION: "us-east-1", JOBS_TABLE: "jobs", JOB_QUEUE_URL: "https://sqs/jobs", COLLECTOR_FUNCTION_NAME: "result-collector", MAX_RUNNING_VMS: "4" },
      { invoker, table, compute, queue: new MemoryQueue(), now, logger: silentLogger, emit: (l) => lines.push(l) });
    expect(await h({ source: "aws.events", "detail-type": "Scheduled Event" })).toEqual({ out: ["timed-out:j1"] });
    expect(compute.instances.get(iid)!.state).toBe("terminated");
    expect(invoker.calls).toEqual([{ name: "result-collector", payload: { instance_id: iid, outcome: "timed_out", reason: "timeout" }, async: true }]);
    const emf = JSON.parse(lines[0]!);
    expect(emf._aws.CloudWatchMetrics[0].Namespace).toBe("Shrincs/Runners");
    expect(emf.RunningVMs).toBe(1); // DescribeInstances ran before the termination
  });
});

/** The scan's GraphQL listing of open PRs, as GitHub answers it. */
function openPullsPage(pulls: { number: number; node_id: string; head: { sha: string; ref: string }; labels?: { name: string }[] }[]) {
  const nodes = pulls.map((p) => ({
    number: p.number, id: p.node_id, isDraft: false, baseRefName: "main", headRefName: p.head.ref, headRefOid: p.head.sha, mergeable: "MERGEABLE",
    labels: { nodes: p.labels ?? [] }, mergeQueueEntry: null, timelineItems: { nodes: [] },
    commits: { nodes: [{ commit: { oid: p.head.sha, checkSuites: { pageInfo: { hasNextPage: false }, nodes: [
      { checkRuns: { pageInfo: { hasNextPage: false }, nodes: [] } },
      { checkRuns: { pageInfo: { hasNextPage: false }, nodes: [{ status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-12T12:00:00Z" }] } },
    ] } } }] },
  }));
  return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "c1" }, nodes } } } };
}

/** The merge-queue handler with its Effect Clock (a TestClock) read through `clock.now` (epoch ms) on every call. */
function mergeQueueAt(env: Parameters<typeof makeMergeQueueHandlerEffect>[0], ports: Parameters<typeof makeMergeQueueHandlerEffect>[1], now: number) {
  const handle = makeMergeQueueHandlerEffect(env, ports);
  const clock = { now };
  const h = (ev: MergeQueueEvent) => runHttpClient(Effect.gen(function* () {
    yield* TestClock.setTime(clock.now);
    return yield* handle(ev);
  }).pipe(Effect.provide(TestClock.layer())));
  return Object.assign(h, { clock });
}

describe("merge-queue main", () => {
  it.each(["core", "graphql", "unknown"])("defers webhook hints only for exhausted REST core quota (%s)", async (resource) => {
    const f = fakeFetch(gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () =>
      jsonResponse({ message: "rate limited" }, 403, {
        "x-ratelimit-resource": resource, "x-ratelimit-remaining": "0", "retry-after": "60",
      })));
    const h = mergeQueueAt({ ...base, BROKER_FUNCTION_NAME: "broker-merge" },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, logger: silentLogger }, NOW.getTime());
    const hint = { kind: "pull_request.labeled", pr: { number: 42 } };
    await expect(h(hint)).rejects.toMatchObject({ name: "RateLimitedError" });
    if (resource === "core") {
      expect(await h(hint)).toMatchObject({ truncated: true, calls: 0, enqueued: [] });
      expect(f.requests).toHaveLength(1);
      await expect(h({ source: "aws.events" })).rejects.toMatchObject({ name: "RateLimitedError" });
      expect(f.requests).toHaveLength(2);
      h.clock.now = NOW.getTime() + 60_001;
    }
    await expect(h(hint)).rejects.toMatchObject({ name: "RateLimitedError" });
    expect(f.requests).toHaveLength(resource === "core" ? 3 : 2);
  });

  it("ignores failed gates, foreign repositories and destroyed groups before any reads", async () => {
    const f = fakeFetch();
    const h = makeMergeQueueHandler({ ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH },
      { invoker: new FakeInvoker(), fetch: f, logger: silentLogger });
    const check = { head_sha: SHA, pull_requests: [], conclusion: "failure", app_slug: "shrincs-review-bot" };
    await h({ kind: "check_run.completed", check });
    await h({ kind: "check_run.completed", check: { ...check, conclusion: "success", app_slug: "other" } });
    await h({ kind: "merge_group.destroyed" });
    await h({ repo: "other/repo", pr: { number: 1 } });
    expect(f.requests).toHaveLength(0);
  });

  it("continues past a typed enqueue refusal, but propagates errors outside that narrow case", async () => {
    const pulls = [1, 2].map((number) => ({
      number, node_id: `PR_${number}`, draft: false, state: "open", mergeable: true, changed_files: 1,
      head: { sha: String(number).repeat(40), ref: `t/TASK-000001/${number}` }, base: { ref: "main" }, labels: [],
    }));
    let errors: { type?: string; message: string }[] = [{ type: "UNPROCESSABLE", message: "blocked" }];
    let rejectLookup = false;
    let removals: { createdAt: string }[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      ...pulls.flatMap((p) => [
        gh("GET", `/repos/${REPO}/pulls/${p.number}`, () => jsonResponse(p)),
        gh("GET", `/repos/${REPO}/pulls/${p.number}/files`, () => jsonResponse([{ filename: "reviews/REV-000001.md" }])),
        gh("GET", `/repos/${REPO}/commits/${p.head.sha}/check-runs`, () => jsonResponse({ check_runs: [
          { id: 9, name: "shrincs-gate", head_sha: p.head.sha, status: "completed", conclusion: "success", app: { slug: "shrincs-review-bot" } },
        ] })),
      ]),
      gh("POST", "/graphql", (r) => {
        const { query, variables } = JSON.parse(r.body);
        if (rejectLookup) return jsonResponse({ errors });
        if (query.includes("pullRequests(")) return jsonResponse(openPullsPage(pulls));
        if (query.includes("mergeQueueEntry") && !query.includes("enqueuePullRequest")) {
          return jsonResponse({ data: { node: { mergeQueueEntry: null, timelineItems: { nodes: removals } } } });
        }
        return variables.id === "PR_1" ? jsonResponse({ errors }) : jsonResponse({ data: { enqueuePullRequest: { mergeQueueEntry: { position: 1, state: "QUEUED" } } } });
      }),
    );
    const h = makeMergeQueueHandler({ ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, sleep: async () => {}, logger: silentLogger });
    expect(await h({})).toMatchObject({ enqueued: [2], skipped: { 1: "enqueue-unprocessable" } });
    removals = [{ createdAt: "2026-12-11T01:00:00Z" }, { createdAt: "2026-12-11T02:00:00Z" }];
    expect(await h({ pr: { number: 1 } })).toMatchObject({ enqueued: [], skipped: { 1: "queue-retry-limit" } });
    removals = [];
    rejectLookup = true;
    await expect(h({})).rejects.toThrow(/UNPROCESSABLE/);
    rejectLookup = false;
    errors.push({ type: "FORBIDDEN", message: "denied" });
    await expect(h({})).rejects.toThrow(/FORBIDDEN/);
    errors = [{ message: "UNPROCESSABLE" }];
    await expect(h({})).rejects.toThrow(/UNPROCESSABLE/);
  });

  it("with HYGIENE_FUNCTION_NAME, a scan asks hygiene for the gate of a head merge group that has none", async () => {
    const group = (n: number, suites: unknown) => ({ pullRequest: { number: n }, baseCommit: { oid: `${n}`.repeat(40).slice(0, 40) }, headCommit: { oid: `${n + 1}`.repeat(40).slice(0, 40), checkSuites: suites } });
    const old = "2026-12-12T23:29:39Z";
    const actions = { createdAt: old, app: { slug: "github-actions" }, checkRuns: { totalCount: 0 } };
    const entries = [
      // No gate run from the bot: asked.
      group(1, { pageInfo: { hasNextPage: false }, nodes: [actions, { createdAt: "2026-12-12T23:29:41Z", app: { slug: "shrincs-review-bot" }, checkRuns: { totalCount: 0 } }] }),
      // The bot's gate is there, a gate-named run from another App is not the gate, more suites than a page is unknown, no suite yet is too new.
      group(3, { pageInfo: { hasNextPage: false }, nodes: [actions, { createdAt: old, app: { slug: "shrincs-review-bot" }, checkRuns: { totalCount: 1 } }] }),
      group(5, { pageInfo: { hasNextPage: false }, nodes: [{ createdAt: old, app: { slug: "other-app" }, checkRuns: { totalCount: 1 } }] }),
      group(7, { pageInfo: { hasNextPage: true }, nodes: [actions] }),
      group(8, { pageInfo: { hasNextPage: false }, nodes: [] }),
    ];
    const seen: Record<string, unknown>[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      gh("POST", "/graphql", (r) => {
        const { query, variables } = JSON.parse(r.body);
        if (query.includes("mergeQueue(branch:")) {
          seen.push(variables);
          return jsonResponse({ data: { repository: { mergeQueue: { entries: { nodes: entries } } } } });
        }
        return jsonResponse(openPullsPage([]));
      }),
    );
    const invoker = new FakeInvoker({ "broker-merge": brokerToken });
    const env = { AWS_REGION: "us-east-1", CONTENT_REPO: REPO, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH };
    const at = Date.parse("2026-12-12T23:43:00Z");
    const h = mergeQueueAt({ ...env, HYGIENE_FUNCTION_NAME: "hygiene-fn" }, { invoker, fetch: f, sleep: async () => {}, logger: silentLogger }, at);
    expect(await h({})).toMatchObject({ enqueued: [], gate_requested: [1, 5] });
    expect(seen).toEqual([{ owner: REPO.split("/")[0], name: REPO.split("/")[1], base: "main", gate: "shrincs-gate", first: 3 }]);
    expect(invoker.calls.filter((c) => c.async)).toEqual([1, 5].map((n) => ({
      name: "hygiene-fn", async: true,
      payload: {
        kind: "merge_group.checks_requested", delivery: `merge-queue-gate-${`${n + 1}`.repeat(40)}`, repo: REPO, sender: { id: null, login: null },
        merge_group: { head_sha: `${n + 1}`.repeat(40), head_ref: `refs/heads/gh-readonly-queue/main/pr-${n}-${`${n}`.repeat(40)}`, base_sha: `${n}`.repeat(40), base_ref: "refs/heads/main" },
      },
    })));
    // A webhook-driven run does not look, and without the variable the scan does not either.
    await h({ kind: "pull_request.labeled", pr: { number: 99 } }).catch(() => {});
    const plain = mergeQueueAt(env, { invoker, fetch: f, sleep: async () => {}, logger: silentLogger }, at);
    expect((await plain({})).gate_requested).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it.each([
    { trigger: "scheduled scan", fork: false },
    { trigger: "unassociated GitHub Actions suite for a fork", fork: true },
  ])("reads platform policy and enqueues the checked head after $trigger", async ({ fork }) => {
    const headRepo = fork ? `alice/${REPO.split("/")[1]}` : REPO;
    const pr = { number: 1, node_id: "PR_1", draft: false, state: "open", mergeable: true, mergeable_state: "blocked", changed_files: 1, head: { sha: SHA, ref: "t/TASK-000001/3/FND-000010", repo: { full_name: headRepo } }, base: { ref: "main" }, labels: [] };
    const gql: string[] = [];
    const checkRunsPath = `/repos/${REPO}/commits/${SHA}/check-runs`;
    const commitPullsPath = `/repos/${REPO}/commits/${SHA}/pulls`;
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform:\n  - \"rust-api/**\"\n", { status: 200, headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } })),
      gh("GET", `/repos/${REPO}/pulls/1`, () => jsonResponse(pr)),
      gh("GET", `/repos/${REPO}/pulls/1/files`, () => jsonResponse([{ filename: "findings/FND-000010/finding.md", status: "added", additions: 1, deletions: 0, changes: 1 }])),
      gh("GET", checkRunsPath, () => jsonResponse({ check_runs: [{
        id: 9, name: "shrincs-gate", head_sha: SHA, status: "completed", conclusion: "success",
        app: { slug: "shrincs-review-bot" }, external_id: fork ? "pr:1" : null,
      }] })),
      gh("GET", commitPullsPath, () => jsonResponse([])),
      gh("POST", "/graphql", (r) => {
        const { query: q, variables } = JSON.parse(r.body);
        if (q.includes("pullRequests(")) {
          gql.push("list");
          return jsonResponse(openPullsPage([pr]));
        }
        if (q.includes("enqueuePullRequest")) {
          gql.push("enqueue");
          expect(variables).toEqual({ id: pr.node_id, oid: SHA });
          expect(q).toContain("expectedHeadOid: $oid");
          return jsonResponse({ data: { enqueuePullRequest: { mergeQueueEntry: { position: 1, state: "QUEUED" } } } });
        }
        gql.push("entry");
        return jsonResponse({ data: { node: { mergeQueueEntry: null, timelineItems: { nodes: [] } } } });
      }),
    );
    const h = makeMergeQueueHandler({ AWS_REGION: "us-east-1", CONTENT_REPO: REPO, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, sleep: async () => {}, logger: silentLogger });
    const event = fork ? normalize("check_suite", "actions-suite", {
      action: "completed",
      repository: { full_name: REPO },
      check_suite: { head_sha: SHA, status: "completed", conclusion: "success", app: { slug: "github-actions" }, pull_requests: [] },
    }) : {};
    const r = await h(event);
    expect(r.enqueued).toEqual([1]);
    expect(gql).toEqual(fork ? ["entry", "enqueue"] : ["list", "entry", "enqueue"]);
    if (fork) {
      const paths = f.requests.map((request) => request.url.pathname);
      expect(paths).not.toContain(commitPullsPath);
      expect(paths.filter((path) => path === checkRunsPath)).toHaveLength(2);
    }
    expect(f.requests.every((q) => q.url.origin !== GH || q.headers.authorization === "Bearer ghs_test")).toBe(true);
  });

  it("a scan lists every open PR in one query and spends per-PR calls only on PRs the listing does not rule out", async () => {
    const mk = (number: number, labels: { name: string }[] = []) => ({
      number, node_id: `PR_${number}`, draft: false, state: "open", mergeable: true, changed_files: 1,
      head: { sha: String(number).repeat(40), ref: `t/TASK-000001/${number}` }, base: { ref: "main" }, labels,
    });
    const pulls = [mk(1), mk(2), mk(3), mk(4, [{ name: "kind:platform" }]), mk(5), mk(6)];
    const failed = { pageInfo: { hasNextPage: false }, nodes: [{ checkRuns: { pageInfo: { hasNextPage: false }, nodes: [{ status: "COMPLETED", conclusion: "FAILURE", completedAt: null }] } }] };
    const page = openPullsPage(pulls);
    const nodes = page.data.repository.pullRequests.nodes as Record<string, unknown>[];
    nodes[0]!.commits = { nodes: [{ commit: { oid: pulls[0]!.head.sha, checkSuites: failed } }] };
    nodes[1]!.mergeQueueEntry = { state: "QUEUED" };
    nodes[2]!.mergeable = "CONFLICTING";
    // More suites than one page: the listing cannot tell, so the PR goes to the REST gate read (which fails it here).
    nodes[4]!.commits = { nodes: [{ commit: { oid: pulls[4]!.head.sha, checkSuites: { ...failed, pageInfo: { hasNextPage: true } } } }] };
    let allowChecks = true;
    const warned: string[] = [];
    const seen: { gate: boolean; variables: Record<string, unknown> }[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      ...pulls.flatMap((p) => [
        gh("GET", `/repos/${REPO}/pulls/${p.number}`, () => jsonResponse(p)),
        gh("GET", `/repos/${REPO}/pulls/${p.number}/files`, () => jsonResponse([{ filename: "reviews/REV-000001.md" }])),
        gh("GET", `/repos/${REPO}/commits/${p.head.sha}/check-runs`, () => jsonResponse({ check_runs: [
          { id: 9, name: "shrincs-gate", head_sha: p.head.sha, status: "completed", conclusion: p.number === 6 ? "success" : "failure", app: { slug: "shrincs-review-bot" } },
        ] })),
      ]),
      gh("POST", "/graphql", (r) => {
        const { query, variables } = JSON.parse(r.body);
        if (query.includes("pullRequests(")) {
          const gate = query.includes("checkSuites");
          seen.push({ gate, variables });
          if (gate && !allowChecks) return jsonResponse({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
          if (gate) return jsonResponse(page);
          const bare = nodes.map((n) => ({ ...n, commits: undefined }));
          return jsonResponse({ data: { repository: { pullRequests: { ...page.data.repository.pullRequests, nodes: bare } } } });
        }
        if (query.includes("enqueuePullRequest")) return jsonResponse({ data: { enqueuePullRequest: { mergeQueueEntry: { position: 1, state: "QUEUED" } } } });
        return jsonResponse({ data: { node: { mergeQueueEntry: null, timelineItems: { nodes: [] } } } });
      }),
    );
    const h = makeMergeQueueHandler({ ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, sleep: async () => {}, logger: { ...silentLogger, warn: (m: string) => void warned.push(m) } });
    const r = await h({ source: "aws.events", time: "2026-12-12T12:00:00Z" });
    expect(r).toMatchObject({ enqueued: [6], skipped: { 1: "gate-failed", 2: "queued", 3: "not-mergeable", 4: "held", 5: "gate-failed" }, truncated: false });
    expect(r.calls).toBe(1 + 1 + 5); // the listing, PR 5's gate, PR 6 all the way
    expect(seen).toEqual([{ gate: true, variables: { owner: REPO.split("/")[0], name: REPO.split("/")[1], base: "main", gate: "shrincs-gate", first: 50, after: null } }]);
    expect(warned).toEqual([]);

    // A token that may not read checks through GraphQL: the listing is read again without them, and each gate
    // comes from REST. Same decisions.
    allowChecks = false;
    seen.length = 0;
    const again = await h({ source: "aws.events", time: "2026-12-12T12:05:00Z" });
    expect(again).toMatchObject({ enqueued: [6], skipped: { 1: "gate-failed", 2: "queued", 3: "not-mergeable", 4: "held", 5: "gate-failed" } });
    expect(again.calls).toBe(1 + 1 + 1 + 5); // PR 1's gate is now a call too
    expect(seen.map((q) => q.gate)).toEqual([true, false]);
    expect(warned).toEqual(["merge-queue.listing-without-gate"]);
  });

  it("before main exists: merge-queue.base-missing and a clean empty run (ADR 5062)", async () => {
    const lines: string[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => jsonResponse({ message: "No commit found for the ref main" }, 404)),
      gh("GET", `/repos/${REPO}/git/ref/heads/main`, () => jsonResponse({ message: "Git Repository is empty." }, 409)),
    );
    const h = makeMergeQueueHandler({ AWS_REGION: "us-east-1", CONTENT_REPO: REPO, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, sleep: async () => {}, logger: { ...silentLogger, warn: (m: string) => void lines.push(m) } });
    expect(await h({})).toEqual({ enqueued: [], skipped: {}, calls: 2, truncated: false, base_missing: true });
    expect(lines).toEqual(["merge-queue.base-missing"]);
  });

  it("paginates check runs past 100 and blocks enqueue when a failing check sits on page 2", async () => {
    const p = { number: 1, node_id: "PR_1", draft: false, state: "open", mergeable: true, mergeable_state: "clean", changed_files: 1, head: { sha: SHA, ref: "t/TASK-000001/1" }, base: { ref: "main" }, labels: [] };
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1, name: i === 0 ? "shrincs-gate" : `job-${i}`, head_sha: SHA, status: "completed", conclusion: "success",
      app: { slug: i === 0 ? "shrincs-review-bot" : "github-actions" },
    }));
    const page2 = Array.from({ length: 20 }, (_, i) => ({
      id: 101 + i, name: i === 14 ? "check" : `job-${100 + i}`, head_sha: SHA, status: "completed", conclusion: i === 14 ? "failure" : "success",
      app: { slug: "github-actions" },
    }));
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      gh("GET", `/repos/${REPO}/pulls/1`, () => jsonResponse(p)),
      gh("GET", `/repos/${REPO}/commits/${SHA}/check-runs`, (r) => {
        const pg = Number(r.url.searchParams.get("page") ?? "1");
        return jsonResponse({ total_count: 120, check_runs: pg === 1 ? page1 : page2 });
      }),
    );
    const h = makeMergeQueueHandler({ ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, sleep: async () => {}, logger: silentLogger });
    expect(await h({ pr: { number: 1 } })).toMatchObject({ enqueued: [], skipped: { 1: "check-failed" } });
  });

  it("persists and resumes the scheduled scan cursor across cold-start Lambda instances via S3", async () => {
    const store = new MemoryObjectStore();
    await store.put("audit-bucket", SCAN_CURSOR_KEY, JSON.stringify({ cursor: "c-saved", cycle: 3 }));
    const seenAfter: (string | null)[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      gh("POST", "/graphql", (r) => {
        const { query, variables } = JSON.parse(r.body);
        if (query.includes("pullRequests(")) {
          seenAfter.push(variables.after);
          return jsonResponse({
            data: {
              repository: {
                pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          });
        }
        return jsonResponse({ data: {} });
      }),
    );
    // Cold-start instance 1 loads { cursor: "c-saved", cycle: 3 } from S3, hits end of scan, increments cycle to 4, and saves.
    const h1 = makeMergeQueueHandler(
      { ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH, QUEUE_CI_BUCKET: "audit-bucket" },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), store, fetch: f, sleep: async () => {}, logger: silentLogger },
    );
    await h1({ source: "aws.events", time: "2026-12-12T12:00:00Z" });
    expect(seenAfter).toEqual(["c-saved"]);
    expect(JSON.parse((await store.get("audit-bucket", SCAN_CURSOR_KEY))!.toString("utf8"))).toEqual({ cycle: 4 });

    // Cold-start instance 2 loads { cycle: 4 } (no cursor), starts from page 1, and advances cycle to 5 on single-window completion.
    const h2 = makeMergeQueueHandler(
      { ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH, QUEUE_CI_BUCKET: "audit-bucket" },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), store, fetch: f, sleep: async () => {}, logger: silentLogger },
    );
    await h2({ source: "aws.events", time: "2026-12-12T12:05:00Z" });
    expect(seenAfter).toEqual(["c-saved", null]);
    expect(JSON.parse((await store.get("audit-bucket", SCAN_CURSOR_KEY))!.toString("utf8"))).toEqual({ cycle: 5 });
  });

  it("persists the missing-gate backoff next to the scan cursor, and a corrupt file means ask again", async () => {
    const store = new MemoryObjectStore();
    const pull = { number: 7, id: "PR_7", isDraft: false, baseRefName: "main", headRefName: "t/x", headRefOid: SHA, mergeable: "MERGEABLE", updatedAt: "2026-12-28T00:00:00Z",
      labels: { nodes: [] }, mergeQueueEntry: null, timelineItems: { nodes: [] },
      commits: { nodes: [{ commit: { oid: SHA, checkSuites: { pageInfo: { hasNextPage: false }, nodes: [] } } }] } };
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      gh("POST", "/graphql", (r) => {
        const { query } = JSON.parse(r.body);
        if (query.includes("mergeQueue(branch:")) return jsonResponse({ data: { repository: { mergeQueue: { entries: { nodes: [] } } } } });
        return jsonResponse({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pull] } } } });
      }),
    );
    const invoker = new FakeInvoker({ "broker-merge": brokerToken });
    const warns: string[] = [];
    const logger = { ...silentLogger, warn: (m: string) => void warns.push(m) };
    const t0 = Date.parse("2026-12-28T12:00:00Z");
    const h = mergeQueueAt({ ...base, BROKER_FUNCTION_NAME: "broker-merge", GITHUB_API_BASE: GH, QUEUE_CI_BUCKET: "audit-bucket", HYGIENE_FUNCTION_NAME: "hygiene-fn" },
      { invoker, store, fetch: f, sleep: async () => {}, logger }, t0);
    const asked = () => invoker.calls.filter((c) => c.name === "hygiene-fn").length;
    expect(await h({ source: "aws.events" })).toMatchObject({ pr_gate_requested: [7] });
    const saved = JSON.parse((await store.get("audit-bucket", PR_GATE_BACKOFF_KEY))!.toString("utf8"));
    expect(PR_GATE_BACKOFF_KEY).toBe("merge-queue/pr-gate-backoff.json");
    expect(saved).toEqual({ [`7:${SHA}`]: { first: t0, last: t0, count: 1 } });
    h.clock.now = t0 + 5 * 60_000;
    expect(await h({ source: "aws.events" })).toMatchObject({ pr_gate_backoff: [7] });
    expect(asked()).toBe(1);
    await store.put("audit-bucket", PR_GATE_BACKOFF_KEY, "not json{");
    expect(await h({ source: "aws.events" })).toMatchObject({ pr_gate_requested: [7] });
    expect(asked()).toBe(2);
    expect(warns).toEqual(["merge-queue.pr-gate-backoff-load-failed"]);
  });

  it("fetches maxQueueRemovals * 3 removals in getQueueHistory and enforces the cumulative cap of 15 (#58384)", async () => {
    const pull = {
      number: 1, node_id: "PR_1", draft: false, state: "open", mergeable: true, changed_files: 1,
      head: { sha: SHA, ref: "t/TASK-000001/1" }, base: { ref: "main" }, labels: [],
    };
    const gateCompletedAt = "2026-12-12T08:00:00Z";
    const newerGreenAt = "2026-12-12T11:30:00Z";
    const removals = Array.from({ length: 15 }, (_, i) => ({
      createdAt: new Date(Date.parse(gateCompletedAt) + (i + 1) * 10 * 60_000).toISOString(),
      reason: "FAILED_CHECKS",
    }));
    const historyQueries: string[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/contents/policy/paths.yaml`, () => new Response("platform: ['rust-api/**']")),
      gh("GET", `/repos/${REPO}/pulls/1`, () => jsonResponse(pull)),
      gh("GET", `/repos/${REPO}/commits/${SHA}/check-runs`, () => jsonResponse({
        check_runs: [
          { id: 1, name: "shrincs-gate", head_sha: SHA, status: "completed", conclusion: "success", completed_at: gateCompletedAt, app: { slug: "shrincs-review-bot" } },
          { id: 2, name: "record-pr", head_sha: SHA, status: "completed", conclusion: "success", completed_at: newerGreenAt, app: { slug: "github-actions" } },
        ],
      })),
      gh("POST", "/graphql", (r) => {
        const { query } = JSON.parse(r.body);
        if (query.includes("node(id: $id)")) {
          historyQueries.push(query);
          return jsonResponse({ data: { node: { mergeQueueEntry: null, timelineItems: { nodes: removals } } } });
        }
        return jsonResponse({ data: {} });
      }),
    );
    const h = mergeQueueAt(
      { ...base, BROKER_FUNCTION_NAME: "broker-merge", MAX_QUEUE_REMOVALS: "5" },
      { invoker: new FakeInvoker({ "broker-merge": brokerToken }), fetch: f, sleep: async () => {}, logger: silentLogger },
      Date.parse("2026-12-12T12:00:00Z"),
    );
    const r = await h({ pr: { number: 1 } });
    expect(historyQueries).toHaveLength(1);
    expect(historyQueries[0]).toContain("timelineItems(last: 15, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT])");
    expect(r).toMatchObject({ enqueued: [], skipped: { 1: "queue-failed-checks" } });
  });
});

describe("reconciler main", () => {
  it("lists and redelivers through broker-reconciler, checkpoints in S3, and re-syncs once the Task API answers", async () => {
    const broker = new FakeInvoker({
      "broker-reconciler": (p: { action: string; ids?: string[] }) => p.action === "list-deliveries"
        ? { deliveries: [{ id: "3", guid: "g-1", delivered_at: "2026-12-10T11:00:00Z", redelivery: false, status_code: 502, event: "pull_request", action: "opened" }], truncated: false }
        : p.action === "list-lease-unverified" ? { issues: [{ number: 5, pull_request: true }, { number: 6, pull_request: false }] }
        : { results: (p.ids ?? []).map((id) => ({ id, ok: true })) },
    });
    const store = new MemoryObjectStore();
    const f = fakeFetch(api("GET", "/healthz", () => jsonResponse({ ok: true })));
    const h = makeReconcilerHandler({ ...base, BROKER_FUNCTION_NAME: "broker-reconciler", HYGIENE_FUNCTION_NAME: "hygiene", CHECKPOINT_BUCKET: "audit" },
      { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: broker, store, fetch: f, sleep: async () => {}, now, logger: silentLogger });
    const r = await h();
    expect(r).toMatchObject({ redelivered: ["g-1"], resynced: [5], api_reachable: true, errors: [] });
    expect(broker.calls.map((c) => (c.payload as { action?: string }).action ?? c.name)).toEqual(["list-deliveries", "redeliver", "list-lease-unverified", "list-author-unverified", "hygiene"]);
    expect(JSON.parse((await store.get("audit", "reconciler/checkpoint.json"))!.toString()).redelivered).toHaveProperty("g-1");
    expect((await h()).redelivered).toEqual([]);
  });

  // Regression (staging, session 3): GitHub delivery IDs are int64. Through the real broker, an ID above 2^53 was
  // rounded by JSON.parse, the broker then refused it ("ids must be positive integers") and the run failed unhandled.
  it("redelivers an int64 delivery ID exactly, end to end through the real broker, and re-syncs via the same broker", async () => {
    const BIG = "9007199254740993"; // 2^53 + 1: a JS number would become ...992
    const ghCalls: string[] = [];
    const minted: Record<string, string>[] = [];
    const ghFetch = fakeFetch(
      gh("GET", "/app/hook/deliveries", (r) => {
        // A full interval of successful deliveries precedes the failure, across multiple broker calls.
        const start = Number(r.url.searchParams.get("cursor") ?? 0);
        if (start < 8600) {
          const rows = Array.from({ length: 100 }, (_, i) => ({
            id: start + i + 1, guid: `ok-${start + i}`, delivered_at: "2026-12-10T11:59:00Z",
            redelivery: false, status: "OK", status_code: 200, event: "push", action: null,
          }));
          return new Response(JSON.stringify(rows), { headers: { link: `<${GH}/app/hook/deliveries?cursor=${start + 100}>; rel="next"` } });
        }
        return new Response(
        `[{"id":${BIG},"guid":"0b989ba4-242f-11e5-81e1-c7b6966d2516","delivered_at":"2026-12-10T11:00:00Z","redelivery":false,"duration":0.27,"status":"Invalid HTTP Response: 502","status_code":502,"event":"pull_request","action":"opened","installation_id":1,"repository_id":2,"throttled_at":null},` +
        `{"id":9007199254740995,"guid":"1c989ba4-242f-11e5-81e1-c7b6966d2516","delivered_at":"2026-12-10T10:00:00Z","redelivery":false,"duration":0.1,"status":"OK","status_code":200,"event":"push","action":null}]`,
        { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
      }),
      gh("POST", /^\/app\/hook\/deliveries\/\d+\/attempts$/, (r) => (ghCalls.push(r.url.pathname), jsonResponse({}, 202))),
      gh("POST", "/app/installations/42/access_tokens", (r) => {
        const body = JSON.parse(r.body) as { permissions: Record<string, string> };
        minted.push(body.permissions);
        return jsonResponse({ token: "ghs_internal", expires_at: new Date(NOW.getTime() + 3600_000).toISOString(), permissions: { ...body.permissions, metadata: "read" } }, 201);
      }),
      gh("GET", `/repos/${REPO}/issues`, (r) => (ghCalls.push(`${r.url.pathname}?labels=${r.url.searchParams.get("labels")} ${r.headers.authorization}`), jsonResponse([{ number: 5, pull_request: {} }]))),
      api("GET", "/healthz", () => jsonResponse({ ok: true })),
    );
    const real = brokerFromEnv({ BROKER_APP: "bot", BROKER_MODE: "reconciler", KMS_KEY_ID: "alias/bot", GITHUB_APP_ID: "12345", GITHUB_INSTALLATION_ID: "42", CONTENT_REPO: REPO, AWS_REGION: "us-east-1", GITHUB_API_BASE: GH },
      { signer: new FakeKmsSigner(), fetch: ghFetch, sleep: async () => {}, now: () => NOW.getTime() });
    const invoker = new FakeInvoker({ "broker-reconciler": (p) => real.handle(p) }); // JSON round trip, like Lambda
    const h = makeReconcilerHandler({ ...base, BROKER_FUNCTION_NAME: "broker-reconciler", HYGIENE_FUNCTION_NAME: "hygiene", CHECKPOINT_BUCKET: "audit" },
      { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker, store: new MemoryObjectStore(), fetch: ghFetch, sleep: async () => {}, now, logger: silentLogger });
    const r = await h();
    expect(r).toMatchObject({ redelivered: ["0b989ba4-242f-11e5-81e1-c7b6966d2516"], resynced: [5], errors: [] });
    expect(invoker.calls.map((call) => call.payload)).toContainEqual({ action: "redeliver", ids: [BIG] });
    expect(ghCalls).toEqual([
      `/app/hook/deliveries/${BIG}/attempts`,
      `/repos/${REPO}/issues?labels=${RESYNC_LABEL} Bearer ghs_internal`,
      `/repos/${REPO}/issues?labels=hygiene:author-unverified Bearer ghs_internal`,
    ]);
    expect(minted).toEqual([RESYNC_SCOPE]);
    // The read-only token never leaves the broker.
    expect(JSON.stringify(invoker.calls)).not.toContain("ghs_internal");
  });

  it("a redelivery GitHub refuses is counted, and the run fails only after finishing (Errors alarm)", async () => {
    const broker = new FakeInvoker({
      "broker-reconciler": (p: { action: string; ids?: string[] }) => p.action === "list-deliveries"
        ? { deliveries: ["1", "2"].map((id) => ({ id, guid: `g-${id}`, delivered_at: "2026-12-10T11:00:00Z", redelivery: false, status_code: 502, event: "push", action: null })), truncated: false }
        : p.action === "list-lease-unverified" ? { issues: [] }
        : { results: (p.ids ?? []).map((id) => (id === "1" ? { id, ok: false, status: 503 } : { id, ok: true })) },
    });
    const f = fakeFetch(api("GET", "/healthz", () => jsonResponse({ ok: true })));
    const h = makeReconcilerHandler({ ...base, BROKER_FUNCTION_NAME: "broker-reconciler", HYGIENE_FUNCTION_NAME: "hygiene", CHECKPOINT_BUCKET: "audit" },
      { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: broker, store: new MemoryObjectStore(), fetch: f, sleep: async () => {}, now, logger: silentLogger });
    await expect(h()).rejects.toThrow(/ReconcilerRunError|1 error/);
    expect(broker.calls.filter((c) => (c.payload as { action?: string }).action === "redeliver").map((c) => (c.payload as { ids: string[] }).ids)).toEqual([["1"], ["2"]]);
  });

  it("pages past 500 deliveries via broker next_cursor and skips resync when /healthz reports ok: false", async () => {
    const ghFetch = fakeFetch(
      gh("GET", "/app/hook/deliveries", (r) => {
        const page = Number(r.url.searchParams.get("cursor") ?? "1");
        const next = page < 6 ? `<${GH}/app/hook/deliveries?per_page=100&cursor=${page + 1}>; rel="next"` : "";
        return jsonResponse(
          [{ id: 1000 - page, guid: `g-${page}`, delivered_at: "2026-12-10T11:00:00Z", redelivery: false, status: "ERR", status_code: page === 6 ? 502 : 200, event: "push", action: null }],
          200,
          next ? { link: next } : {},
        );
      }),
      gh("POST", /^\/app\/hook\/deliveries\/\d+\/attempts$/, () => jsonResponse({}, 202)),
      api("GET", "/healthz", () => jsonResponse({ ok: false }, 503)),
    );
    const real = brokerFromEnv(
      { BROKER_APP: "bot", BROKER_MODE: "reconciler", KMS_KEY_ID: "alias/bot", GITHUB_APP_ID: "12345", GITHUB_INSTALLATION_ID: "42", CONTENT_REPO: REPO, AWS_REGION: "us-east-1", GITHUB_API_BASE: GH },
      { signer: new FakeKmsSigner(), fetch: ghFetch, sleep: async () => {}, now: () => NOW.getTime() },
    );
    const invoker = new FakeInvoker({ "broker-reconciler": (p) => real.handle(p) });
    const h = makeReconcilerHandler(
      { ...base, BROKER_FUNCTION_NAME: "broker-reconciler", HYGIENE_FUNCTION_NAME: "hygiene", CHECKPOINT_BUCKET: "audit" },
      { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker, store: new MemoryObjectStore(), fetch: ghFetch, sleep: async () => {}, now, logger: silentLogger },
    );
    const r = await h();
    expect(r).toMatchObject({ redelivered: ["g-6"], resynced: [], api_reachable: false, truncated: false, errors: [] });
    expect(invoker.calls.filter((c) => c.name === "hygiene")).toHaveLength(0);
  });
});

describe("sweeper main", () => {
  it("loads records at main from the tarball, sweeps PRs over REST and Discussions over GraphQL, and saves its state", async () => {
    const root = new URL("../../..", import.meta.url).pathname;
    const policyFiles = readdirSync(join(root, "policy")).filter((n) => n.endsWith(".yaml")).map((n): [string, Buffer] => [`repo-${SHA.slice(0, 7)}/policy/${n}`, readFileSync(join(root, "policy", n))]);
    const tarball = gzipSync(writeTar([[`repo-${SHA.slice(0, 7)}/README.md`, Buffer.from("# x\n")], ...policyFiles]));
    const labels: unknown[] = [];
    const f = fakeFetch(
      gh("GET", `/repos/${REPO}/git/ref/heads/main`, () => jsonResponse({ object: { sha: SHA } })),
      gh("GET", `/repos/${REPO}/tarball/${SHA}`, () => new Response(tarball, { status: 200 })),
      gh("POST", "/graphql", (r) => {
        const q = JSON.parse(r.body).query as string;
        if (q.includes("discussionCategories")) return jsonResponse({ data: { repository: { id: "R", discussionCategories: { nodes: [{ id: "C1", slug: "findings" }] } } } });
        return jsonResponse({ data: { repository: { discussions: { nodes: [], pageInfo: { endCursor: null, hasNextPage: false } } } } });
      }),
      gh("GET", `/repos/${REPO}/pulls`, () => jsonResponse([{ number: 4, draft: false, head: { sha: SHA, ref: "p/new-task" }, labels: [{ name: "triage:needs-info" }] }])),
      gh("GET", `/repos/${REPO}/pulls/4`, () => jsonResponse({ number: 4, mergeable: false, mergeable_state: "dirty" })),
      gh("GET", `/repos/${REPO}/commits/${SHA}/check-runs`, () => jsonResponse({ check_runs: [] })),
      gh("POST", `/repos/${REPO}/issues/4/labels`, (r) => (labels.push(JSON.parse(r.body)), jsonResponse([]))),
    );
    const store = new MemoryObjectStore();
    const h = makeSweeperHandler({ ...base, BROKER_FUNCTION_NAME: "broker-sweeper", CHECKPOINT_BUCKET: "audit" },
      { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker({ "broker-sweeper": brokerToken }), store, fetch: f, sleep: async () => {}, now, logger: silentLogger, scratchDir: mkdtempSync(join(tmpdir(), "sweep-")) });
    const r = await h({}, { getRemainingTimeInMillis: () => 600_000 });
    expect(r).toMatchObject({ done: true, relabelled: 1 });
    expect(labels).toEqual([{ labels: ["kind:proposal", "hygiene:conflict"] }]);
    const st = JSON.parse((await store.get("audit", "sweeper/state.json"))!.toString());
    expect(st).toMatchObject({ phase: "done", main_sha: SHA, conflict_since: { 4: NOW.toISOString() } });
  });

  it("before main exists: sweeper.base-missing, no error, and the day's sweep is not marked done (ADR 5062)", async () => {
    const lines: string[] = [];
    const f = fakeFetch(gh("GET", `/repos/${REPO}/git/ref/heads/main`, () => jsonResponse({ message: "Not Found" }, 404)));
    const store = new MemoryObjectStore();
    const h = makeSweeperHandler({ ...base, BROKER_FUNCTION_NAME: "broker-sweeper", CHECKPOINT_BUCKET: "audit" },
      { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker({ "broker-sweeper": brokerToken }), store, fetch: f, sleep: async () => {}, now, logger: { ...silentLogger, warn: (m: string) => void lines.push(m) }, scratchDir: mkdtempSync(join(tmpdir(), "sweep-")) });
    expect(await h({}, { getRemainingTimeInMillis: () => 600_000 })).toMatchObject({ done: false, skipped: "base-missing" });
    expect(lines).toEqual(["sweeper.base-missing"]);
    expect(JSON.parse((await store.get("audit", "sweeper/state.json"))!.toString())).toMatchObject({ phase: "discussions" });
  });
});

describe("webhook-ingest merge-queue routing", () => {
  const cfg = { platformRepo: REPO, siteWorkflowPath: ".github/workflows/site.yml" };
  it("routes only shrincs-gate check_run completions and successful Actions PR check_suite completions to merge-queue", () => {
    expect(sideRoutesFor("check_run", "completed", { check_run: { name: "shrincs-gate", conclusion: "success" } }, cfg)).toContain("merge-queue");
    expect(sideRoutesFor("check_run", "completed", { check_run: { name: "shrincs-job/harness-untrusted" } }, cfg)).not.toContain("merge-queue");
    expect(sideRoutesFor("check_run", "created", { check_run: { name: "shrincs-gate" } }, cfg)).not.toContain("merge-queue");
    expect(sideRoutesFor("check_suite", "completed", { check_suite: { app: { slug: "github-actions" }, conclusion: "success", head_branch: "m/fix" } }, cfg)).toContain("merge-queue");
    expect(sideRoutesFor("check_suite", "completed", {}, cfg)).not.toContain("merge-queue");
    expect(sideRoutesFor("check_suite", "completed", { check_suite: { app: { slug: "shrincs-review-bot" }, conclusion: "success" } }, cfg)).not.toContain("merge-queue");
    expect(sideRoutesFor("check_suite", "completed", { check_suite: { app: { slug: "github-actions" }, conclusion: "success", head_branch: "main" } }, cfg)).not.toContain("merge-queue");
    expect(sideRoutesFor("check_suite", "completed", { check_suite: { app: { slug: "github-actions" }, conclusion: "success", head_branch: "gh-readonly-queue/main/pr-1-abc" } }, cfg)).not.toContain("merge-queue");
  });
});
