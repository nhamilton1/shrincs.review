// End-to-end-ish: a signed GitHub webhook through the webhook-ingest Lambda handler with fakes, reaching a fake
// Task API that verifies the internal HMAC with the shared `verifyInternal`.
import { describe, expect, it, vi } from "vitest";
import { verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { FakeInvoker, MemoryObjectStore, MemoryQueue, StaticSecrets, fakeFetch, jsonResponse } from "../lib/fakes.ts";
import { SITE_TRIGGERS, bodyHash, signGithub, sideRoutesFor, toApiEvent } from "../webhook-ingest/core.ts";
import { S3Dedup } from "../webhook-ingest/dedup.ts";
import { ALLOWED_TRIGGERS } from "../site-deployer/attestation.ts";
import { configFromEnv, isDisabledQueue, makeWebhookHandler, parseBotSenderIds, REQUIRED_ENV } from "../webhook-ingest/main.ts";
import type { Logger } from "../lib/env.ts";

const WEBHOOK = "whsec-test";
const HMAC = "internal-hmac-test";
const NOW = new Date("2026-12-10T12:00:00Z");
const REPO = "shrincsnet/shrincs.review";

const env = {
  WEBHOOK_SECRET_ARN: "arn:webhook", AUDIT_BUCKET: "audit-bucket", JOB_QUEUE_URL: "https://sqs/jobs", ORCHESTRATOR_QUEUE_URL: "https://sqs/orch", TRAIN_QUEUE_URL: "https://sqs/train",
  HYGIENE_FUNCTION_NAME: "shrincs-review-hygiene", MERGE_QUEUE_FUNCTION_NAME: "shrincs-review-merge-queue", SITE_DEPLOYER_FUNCTION_NAME: "shrincs-review-site-deployer",
  TASK_API_BASE: "https://staging.shrincs.test", INTERNAL_HMAC_SECRET_ARN: "arn:hmac", CONTENT_REPO: REPO, PLATFORM_REPO: REPO, AWS_REGION: "us-east-1",
};

function world(apiStatus = 200, over: Partial<typeof env> = {}) {
  const received: { delivery: string; body: Record<string, unknown> }[] = [];
  const f = fakeFetch((r) => {
    if (r.url.origin !== env.TASK_API_BASE || r.url.pathname !== "/internal/events") return undefined;
    const v = verifyInternal(HMAC, { timestamp: r.headers["x-shrincs-timestamp"], delivery: r.headers["x-shrincs-delivery"], signature: r.headers["x-shrincs-signature-256"] }, r.body, NOW);
    if (!v.ok) return jsonResponse({ error: "unauthenticated", reason: v.reason }, 401);
    if (apiStatus !== 200) return jsonResponse({ error: "unavailable" }, apiStatus);
    received.push({ delivery: v.delivery, body: JSON.parse(r.body) });
    return jsonResponse({ delivery: v.delivery, result: {} });
  });
  const store = new MemoryObjectStore();
  const queue = new StrictQueue();
  const invoker = new FakeInvoker();
  const secrets = new StaticSecrets({ "arn:webhook": WEBHOOK, "arn:hmac": HMAC });
  const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const logger: Logger = {
    debug: (msg, fields) => void logs.push({ level: "debug", msg, fields }), info: (msg, fields) => void logs.push({ level: "info", msg, fields }),
    warn: (msg, fields) => void logs.push({ level: "warn", msg, fields }), error: (msg, fields) => void logs.push({ level: "error", msg, fields }),
    child() { return this; },
  };
  const h = makeWebhookHandler(configFromEnv({ ...env, ...over }), { secrets, store, queue, invoker, fetch: f, sleep: async () => {}, now: () => NOW, logger });
  return { h, received, store, queue, invoker, secrets, f, logs };
}

/** Like SQS: a queue URL that is not a URL fails (the production `Invalid URL` / `QueueDoesNotExist`). */
class StrictQueue extends MemoryQueue {
  override async send(url: string, body: string) {
    if (!/^https:\/\//.test(url)) throw new Error(`Invalid URL: ${url}`);
    return super.send(url, body);
  }
}

function event(name: string, payload: unknown, delivery: string, secret = WEBHOOK) {
  const body = JSON.stringify(payload);
  return { headers: { "X-GitHub-Event": name, "X-GitHub-Delivery": delivery, "X-Hub-Signature-256": signGithub(secret, body), "Content-Type": "application/json" }, body, isBase64Encoded: false };
}

const repository = { full_name: REPO, default_branch: "main" };
const pr = (action: string, extra: Record<string, unknown> = {}) => ({
  action, repository, sender: { id: 7, login: "alice" },
  pull_request: { number: 12, title: "FND-000001 sec: x", state: action === "closed" ? "closed" : "open", merged: false, head: { sha: "a".repeat(40), ref: "t/TASK-000001/1/FND-000001", repo: { full_name: "alice/shrincs.review" } }, base: { ref: "main" }, user: { id: 7, login: "alice" }, ...extra },
});

describe("webhook-ingest main", () => {
  it("exports REQUIRED_ENV and rejects missing configuration", () => {
    expect(REQUIRED_ENV).toContain("WEBHOOK_SECRET_ARN");
    expect(() => configFromEnv({ ...env, AUDIT_BUCKET: undefined })).toThrow(/AUDIT_BUCKET/);
  });

  it("push to main: audit marker, signed /internal/events verified by the Task API, job queued", async () => {
    const w = world();
    const r = await w.h(event("push", { ref: "refs/heads/main", before: "0".repeat(40), after: "b".repeat(40), repository, sender: { id: 1, login: "maint" } }, "11111111-2222-3333-4444-555555555555"));
    expect(r.statusCode).toBe(202);
    expect(JSON.parse(r.body)).toEqual({ outcome: "accepted" });
    expect(w.received).toEqual([{ delivery: "11111111-2222-3333-4444-555555555555", body: { type: "push", ref: "refs/heads/main", after: "b".repeat(40), repo: REPO } }]);
    expect(w.store.objects.has("audit-bucket/audit/11111111-2222-3333-4444-555555555555")).toBe(true);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
  });

  it("PR opened: hygiene invoked async, job + orchestrator queued, no intake event from ingest", async () => {
    const w = world();
    const r = await w.h(event("pull_request", pr("opened"), "d-open-1"));
    expect(r.statusCode).toBe(202);
    expect(w.invoker.calls).toEqual([{ name: env.HYGIENE_FUNCTION_NAME, payload: expect.objectContaining({ kind: "pull_request.opened", delivery: "d-open-1" }), async: true }]);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
    expect(w.queue.json(env.ORCHESTRATOR_QUEUE_URL)).toHaveLength(1);
    expect(w.received).toEqual([]);
  });


  it("invokes hygiene for manual issue opened/edited events but not other issue actions", async () => {
    const issuePayload = (action: string) => ({
      action, repository, sender: { id: 7, login: "alice" },
      issue: { number: 42, title: "bug: api: broken gate", body: "### Component\n\napi", labels: [], user: { id: 7, login: "alice", type: "User" } },
    });
    const w = world();
    expect((await w.h(event("issues", issuePayload("opened"), "d-issue-open"))).statusCode).toBe(202);
    expect((await w.h(event("issues", issuePayload("edited"), "d-issue-edit"))).statusCode).toBe(202);
    expect((await w.h(event("issues", issuePayload("labeled"), "d-issue-label"))).statusCode).toBe(202);
    expect(w.invoker.calls.map((c) => c.name)).toEqual([env.HYGIENE_FUNCTION_NAME, env.HYGIENE_FUNCTION_NAME]);
    expect(w.invoker.calls.map((c) => (c.payload as { kind: string }).kind)).toEqual(["issues.opened", "issues.edited"]);
    expect((w.invoker.calls[0]!.payload as { issue: { number: number; title: string } }).issue).toMatchObject({ number: 42, title: "bug: api: broken gate" });
  });

  it("merged PR reaches the API as pr.merged", async () => {
    const w = world();
    await w.h(event("pull_request", pr("closed", { merged: true }), "d-close-1"));
    expect(w.received[0]!.body).toMatchObject({ type: "pr.merged", pr: 12 });
  });

  it("deduplicates redeliveries and rejects a bad signature before any write", async () => {
    const w = world();
    const e = event("pull_request", pr("synchronize"), "d-dup");
    expect((await w.h(e)).statusCode).toBe(202);
    expect(JSON.parse((await w.h(e)).body).outcome).toBe("duplicate");
    expect(w.invoker.calls.length).toBe(1);
    const bad = await w.h(event("pull_request", pr("opened"), "d-bad", "wrong-secret"));
    expect(bad.statusCode).toBe(401);
    expect(w.store.objects.has("audit-bucket/audit/d-bad")).toBe(false);
    expect(w.logs).toStrictEqual([
      { level: "info", msg: "webhook", fields: { outcome: "accepted", routes: ["hygiene", "api", "jobs", "train"] } },
      { level: "info", msg: "webhook", fields: { outcome: "duplicate", routes: undefined } },
      { level: "info", msg: "webhook", fields: { outcome: "bad-signature", routes: undefined } },
    ]);
  });

  it("logs only fixed classifications when both queue send and lock release fail", async () => {
    const w = world();
    const send = vi.spyOn(w.queue, "send").mockRejectedValue(new Error("private queue details"));
    const remove = vi.spyOn(w.store, "deleteIfMatch").mockRejectedValue(new Error("private storage details"));
    const e = event("pull_request", pr("opened", { title: "private title" }), "private-delivery");
    expect(await w.h(e)).toMatchObject({ statusCode: 502, body: '{"outcome":"fanout-failed"}' });
    expect(await w.h(e)).toMatchObject({ statusCode: 409, body: '{"outcome":"in-progress"}' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(w.logs).toStrictEqual([
      { level: "warn", msg: "webhook.lock-release-failed", fields: { fanout: "failed", fallback: "lock-expiry" } },
      { level: "error", msg: "webhook.fanout-failed", fields: { operation: "send", route: "jobs" } },
      { level: "info", msg: "webhook", fields: { outcome: "in-progress", routes: undefined } },
    ]);
  });

  it("identifies a failed jobs marker after send; only the unmarked route repeats on redelivery", async () => {
    const w = world();
    const e = event("push", { ref: "refs/heads/main", after: "private-sha", repository }, "private-delivery");
    const put = w.store.putIfAbsent.bind(w.store);
    const writes = vi.spyOn(w.store, "putIfAbsent").mockImplementation(async (...args) => {
      if (args[1].endsWith("/route/jobs")) throw new Error("private marker details");
      return put(...args);
    });
    expect(await w.h(e)).toMatchObject({ statusCode: 502, body: '{"outcome":"fanout-failed"}' });
    expect(w.logs).toStrictEqual([
      { level: "error", msg: "webhook.fanout-failed", fields: { operation: "mark-route", route: "jobs" } },
    ]);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
    writes.mockRestore();
    expect((await w.h(e)).statusCode).toBe(202);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(2);
    expect(w.received).toHaveLength(1);
  });

  it("reports an audit failure without a route or unsigned headers", async () => {
    const w = world();
    const put = w.store.putIfAbsent.bind(w.store);
    vi.spyOn(w.store, "putIfAbsent").mockImplementation(async (...args) => {
      if (args[1].startsWith("audit/")) throw new Error("private audit details");
      return put(...args);
    });
    expect((await w.h(event("private-event", {}, "private-delivery"))).statusCode).toBe(502);
    expect(w.logs).toStrictEqual([{ level: "error", msg: "webhook.fanout-failed", fields: { operation: "audit" } }]);
  });

  it("413 before reading secrets for oversized bodies", async () => {
    const w = world();
    const r = await w.h({ headers: {}, body: "x".repeat(1024 * 1024 + 10) });
    expect(r.statusCode).toBe(413);
    expect(w.secrets.calls).toBe(0);
  });

  it("keeps the write-once audit copy and returns 502 when fan-out fails; no completion marker is written", async () => {
    const down = world(503);
    const e = event("push", { ref: "refs/heads/main", before: "a", after: "b", repository }, "d-retry");
    const r = await down.h(e);
    expect(r.statusCode).toBe(502);
    expect(down.store.objects.has("audit-bucket/audit/d-retry")).toBe(true);
    expect([...down.store.objects.keys()].some((k) => k.endsWith("/done"))).toBe(false);
    expect([...down.store.objects.keys()].some((k) => k.endsWith("/lock"))).toBe(false);
    expect(down.f.requests.length).toBe(3); // idempotent call, two retries
  });

  it("invokes merge-queue only on successful Actions PR check suites, and site-deployer on a successful site workflow run on main", async () => {
    const w = world();
    const suite = { head_sha: "c".repeat(40), head_branch: "m/fix-1", status: "completed", conclusion: "success", app: { slug: "github-actions" }, pull_requests: [{ number: 12 }] };
    await w.h(event("check_suite", { action: "completed", repository, check_suite: suite }, "d-cs"));
    // Non-PR suites (main pushes, merge groups) and failed/foreign suites cannot enqueue a PR.
    await w.h(event("check_suite", { action: "completed", repository, check_suite: { ...suite, head_branch: "main", pull_requests: [] } }, "d-cs-main"));
    await w.h(event("check_suite", { action: "completed", repository, check_suite: { ...suite, head_branch: "gh-readonly-queue/main/pr-12-abc", pull_requests: [] } }, "d-cs-mg"));
    await w.h(event("check_suite", { action: "completed", repository, check_suite: { ...suite, conclusion: "failure" } }, "d-cs-fail"));
    await w.h(event("check_suite", { action: "completed", repository, check_suite: { ...suite, app: { slug: "shrincs-review-bot" } } }, "d-cs-bot"));
    const run = { id: 99, path: ".github/workflows/site.yml", head_branch: "main", head_sha: "d".repeat(40), event: "push", status: "completed", conclusion: "success" };
    await w.h(event("workflow_run", { action: "completed", repository, workflow_run: run }, "d-wr"));
    await w.h(event("workflow_run", { action: "completed", repository, workflow_run: { ...run, head_branch: "feature" } }, "d-wr2"));
    await w.h(event("workflow_run", { action: "completed", repository, workflow_run: { ...run, conclusion: "failure" } }, "d-wr3"));
    const names = w.invoker.calls.map((c) => c.name);
    expect(names.filter((n) => n === env.MERGE_QUEUE_FUNCTION_NAME)).toHaveLength(1);
    expect(names.filter((n) => n === env.SITE_DEPLOYER_FUNCTION_NAME)).toHaveLength(1);
    const site = w.invoker.calls.find((c) => c.name === env.SITE_DEPLOYER_FUNCTION_NAME)!.payload as { workflow_run: { id: number; head_sha: string } };
    expect(site.workflow_run).toMatchObject({ id: 99, head_sha: "d".repeat(40) });
    const cs = w.invoker.calls.find((c) => c.name === env.MERGE_QUEUE_FUNCTION_NAME)!.payload as { check: { pull_requests: number[] } };
    expect(cs.check.pull_requests).toEqual([12]);
  });

  it("carries the gate's external_id to merge-queue: a fork check has no PR numbers", async () => {
    const w = world();
    await w.h(event("check_run", { action: "completed", repository, check_run: { name: "shrincs-gate", head_sha: "c".repeat(40), status: "completed", conclusion: "success", external_id: "pr:603", app: { slug: "shrincs-review-bot" }, pull_requests: [] } }, "d-gate"));
    const sent = w.invoker.calls.find((c) => c.name === env.MERGE_QUEUE_FUNCTION_NAME)!.payload as { kind: string; check: Record<string, unknown> };
    expect(sent.kind).toBe("check_run.completed");
    expect(sent.check).toMatchObject({ head_sha: "c".repeat(40), conclusion: "success", app_slug: "shrincs-review-bot", external_id: "pr:603", pull_requests: [] });
  });

  it("drops failed and synthetic group gates before merge-queue but preserves unrelated consumers", async () => {
    const w = world();
    const check = { name: "shrincs-gate", head_sha: "c".repeat(40), status: "completed", external_id: "pr:603", pull_requests: [] };
    await w.h(event("check_run", { action: "completed", repository, check_run: { ...check, conclusion: "failure", app: { slug: "shrincs-review-bot" } } }, "d-gate-failed"));
    await w.h(event("check_run", { action: "completed", repository, check_run: { ...check, conclusion: "success", external_id: "merge-group" } }, "d-gate-group"));
    expect(w.invoker.calls.filter((c) => c.name === env.MERGE_QUEUE_FUNCTION_NAME)).toEqual([]);
    // Hygiene ignores check_run events on entry, so webhook-ingest skips invoking it for check_run.
    expect(w.invoker.calls.filter((c) => c.name === env.HYGIENE_FUNCTION_NAME)).toHaveLength(0);
    // The audit record remains intact.
    expect(w.store.objects.has("audit-bucket/audit/d-gate-failed")).toBe(true);
    expect(w.store.objects.has("audit-bucket/audit/d-gate-group")).toBe(true);
  });

  it("does not invoke merge-queue for destroyed groups and keeps hygiene/jobs fan-out", async () => {
    const w = world();
    const r = await w.h(event("merge_group", {
      action: "destroyed", repository, sender: { id: 1, login: "github" },
      merge_group: { head_sha: "c".repeat(40), head_ref: "refs/heads/gh-readonly-queue/main/pr-12-a" },
    }, "d-group-destroyed"));
    expect(r.statusCode).toBe(202);
    expect(w.invoker.calls.map((c) => c.name)).toEqual([env.HYGIENE_FUNCTION_NAME]);
    expect(w.invoker.calls[0]!.payload).toMatchObject({ kind: "merge_group.destroyed" });
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
  });

  it.each(["in_progress", "completed"])("forwards the merge group run identity to hygiene on workflow_run.%s", async (action) => {
    const w = world();
    const run = {
      id: 17, workflow_id: 448495780, run_number: 20, run_attempt: 2, path: ".github/workflows/ci.yml",
      head_branch: `gh-readonly-queue/main/pr-12-${"a".repeat(40)}`, head_sha: "c".repeat(40),
      event: "merge_group", status: action, conclusion: action === "completed" ? "success" : null,
    };
    const r = await w.h(event("workflow_run", { action, repository, workflow_run: run }, "d-run-17"));
    expect(r.statusCode).toBe(202);
    expect(w.invoker.calls).toMatchObject([{ name: env.HYGIENE_FUNCTION_NAME, payload: { kind: `workflow_run.${action}`, workflow_run: run } }]);
  });

  it("invokes site-deployer for schedule and workflow_dispatch site runs on main, never for other triggers or branches", async () => {
    const cfg = { siteWorkflowPath: ".github/workflows/site.yml", platformRepo: REPO };
    const run = { id: 100, path: ".github/workflows/site.yml", head_branch: "main", head_sha: "e".repeat(40), event: "workflow_dispatch", status: "completed", conclusion: "success" };
    const routes = (w: Record<string, unknown>, repo: Record<string, unknown> = repository) => sideRoutesFor("workflow_run", "completed", { repository: repo, workflow_run: w }, cfg);
    expect(routes(run)).toContain("site-deployer");
    expect(routes({ ...run, event: "push" })).toContain("site-deployer");
    expect(routes({ ...run, event: "schedule" })).toContain("site-deployer");
    for (const bad of [{ event: "pull_request" }, { event: "workflow_run" }, { head_branch: "feature" }, { conclusion: "failure" }, { path: ".github/workflows/other.yml" }])
      expect(routes({ ...run, ...bad }), JSON.stringify(bad)).not.toContain("site-deployer");
    // Only main, even if the repository's default branch were something else (the attestation pins refs/heads/main).
    expect(routes({ ...run, head_branch: "integration" }, { ...repository, default_branch: "integration" })).not.toContain("site-deployer");
    expect(SITE_TRIGGERS).toEqual(ALLOWED_TRIGGERS);
    const w = world();
    await w.h(event("workflow_run", { action: "completed", repository, workflow_run: run }, "d-wd"));
    expect(w.invoker.calls.filter((c) => c.name === env.SITE_DEPLOYER_FUNCTION_NAME)).toHaveLength(1);
    await w.h(event("workflow_run", { action: "completed", repository, workflow_run: { ...run, id: 101, event: "schedule" } }, "d-schedule"));
    expect(w.invoker.calls.filter((c) => c.name === env.SITE_DEPLOYER_FUNCTION_NAME)).toHaveLength(2);
  });

  it("ignores events from repositories outside CONTENT_REPO / PLATFORM_REPO", async () => {
    const w = world();
    await w.h(event("pull_request", { ...pr("opened"), repository: { full_name: "evil/repo", default_branch: "main" } }, "d-foreign"));
    expect(w.invoker.calls).toEqual([]);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toEqual([]);
    const routes = ["hygiene", "api", "jobs", "orchestrator", "train"];
    expect(w.logs).toStrictEqual([
      ...routes.map((route) => ({ level: "warn", msg: "webhook.foreign-repo", fields: { route } })),
      { level: "info", msg: "webhook", fields: { outcome: "accepted", routes } },
    ]);
  });

  it("sends merge-train wake-ups to TRAIN_QUEUE_URL; with the queue disabled there is no train route at all (ADR 5098)", async () => {
    const w = world();
    await w.h(event("pull_request", pr("synchronize"), "d-train-1"));
    expect(w.queue.json(env.TRAIN_QUEUE_URL)).toHaveLength(1);
    expect(w.queue.json(env.TRAIN_QUEUE_URL)[0]).toMatchObject({ kind: "pull_request.synchronize", delivery: "d-train-1" });
    const off = world(200, { TRAIN_QUEUE_URL: "disabled" });
    const r = await off.h(event("pull_request", pr("synchronize"), "d-train-2"));
    expect(r.statusCode).toBe(202);
    expect(off.queue.json(env.TRAIN_QUEUE_URL)).toEqual([]);
    // Off is exactly the behaviour before the train existed: same routes, no extra dedup marker or log line.
    expect(off.logs).toStrictEqual([{ level: "info", msg: "webhook", fields: { outcome: "accepted", routes: ["hygiene", "api", "jobs"] } }]);
    expect([...off.store.objects.keys()].filter((k) => k.includes("/route/train"))).toEqual([]);
  });

  it("side routes and API mapping are pure", () => {
    const cfg = { siteWorkflowPath: ".github/workflows/site.yml", platformRepo: REPO };
    expect(sideRoutesFor("pull_request_review", "submitted", {}, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("check_run", "completed", { check_run: { name: "shrincs-gate", conclusion: "failure", app: { slug: "shrincs-review-bot" } } }, cfg)).toEqual([]);
    expect(sideRoutesFor("check_run", "completed", { check_run: { name: "shrincs-gate", conclusion: "success", app: { slug: "other" } } }, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("check_run", "completed", { check_run: { name: "shrincs-gate", conclusion: "success", app: { slug: "shrincs-review-bot" } } }, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("merge_group", "destroyed", {}, cfg)).toEqual([]);
    expect(sideRoutesFor("check_run", "completed", { check_run: { name: "shrincs-gate", conclusion: "success", external_id: "merge-group", pull_requests: [{ number: 42 }] } }, cfg)).toEqual(["merge-queue"]);
    // Only successful Actions check suites on PR branches wake merge-queue (both same-repo PRs and fork PRs).
    const okSuite = { app: { slug: "github-actions" }, conclusion: "success", head_branch: "t/TASK-1/1/FND-1", pull_requests: [] };
    expect(sideRoutesFor("check_suite", "completed", { check_suite: okSuite }, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("check_suite", "completed", { check_suite: { ...okSuite, head_branch: "m/fix", pull_requests: [{ number: 12 }] } }, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("check_suite", "completed", { check_suite: { app: { slug: "github-actions" }, conclusion: "success" } }, cfg)).toEqual(["merge-queue"]);
    for (const badSuite of [
      {},
      { ...okSuite, conclusion: "failure" },
      { ...okSuite, conclusion: "neutral" },
      { ...okSuite, app: { slug: "shrincs-review-bot" } },
      { ...okSuite, app: { slug: "other" } },
      { ...okSuite, app: null },
      { ...okSuite, head_branch: "main" },
      { ...okSuite, head_branch: "gh-readonly-queue/main/pr-12-abc" },
    ]) expect(sideRoutesFor("check_suite", "completed", { repository, check_suite: badSuite }, cfg), JSON.stringify(badSuite)).toEqual([]);
    expect(sideRoutesFor("check_suite", "requested", { check_suite: okSuite }, cfg)).toEqual([]);
    // A commented review changes no approval; approved/dismissed reviews still wake merge-queue.
    expect(sideRoutesFor("pull_request_review", "submitted", { review: { state: "commented" } }, cfg)).toEqual([]);
    expect(sideRoutesFor("pull_request_review", "submitted", { review: { state: "approved" } }, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("pull_request_review", "dismissed", {}, cfg)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("discussion", "created", {}, cfg)).toEqual(["orchestrator"]);
    expect(sideRoutesFor("push", null, {}, cfg)).toEqual([]);
    // Merge train off (no `train` in the config): no train route for any event (ADR 5098).
    for (const [e, a] of [["pull_request", "synchronize"], ["merge_group", "checks_requested"], ["check_run", "completed"]] as const) {
      expect(sideRoutesFor(e, a, { check_run: { name: "shrincs-gate" } }, cfg), `${e}.${a}`).not.toContain("train");
    }
    // Merge train on: wake-ups for PR changes, reviews, the checks it reads, merge groups and pushes to the default branch.
    const on = { ...cfg, train: true };
    for (const a of ["opened", "reopened", "synchronize", "closed", "edited", "labeled", "unlabeled", "ready_for_review", "converted_to_draft"]) {
      expect(sideRoutesFor("pull_request", a, {}, on), a).toContain("train");
    }
    for (const a of ["assigned", "review_requested", "locked"]) expect(sideRoutesFor("pull_request", a, {}, on), a).not.toContain("train");
    expect(sideRoutesFor("pull_request_review", "submitted", {}, on)).toEqual(["merge-queue", "train"]);
    expect(sideRoutesFor("pull_request_review", "edited", {}, on)).not.toContain("train");
    for (const name of ["shrincs-gate", "record-pr", "ci-merge-group"]) {
      expect(sideRoutesFor("check_run", "completed", { check_run: { name, conclusion: "failure" } }, on), name).toContain("train");
    }
    for (const name of ["check", "queue-build", "infra", undefined]) {
      expect(sideRoutesFor("check_run", "completed", { check_run: { name } }, on), String(name)).not.toContain("train");
    }
    expect(sideRoutesFor("check_run", "created", { check_run: { name: "shrincs-gate" } }, on)).not.toContain("train");
    expect(sideRoutesFor("check_suite", "completed", { check_suite: {} }, on)).toEqual([]);
    expect(sideRoutesFor("check_suite", "completed", { check_suite: okSuite }, on)).toEqual(["merge-queue"]);
    expect(sideRoutesFor("merge_group", "checks_requested", {}, on)).toEqual(["train"]);
    const repo = { default_branch: "main" };
    expect(sideRoutesFor("push", null, { ref: "refs/heads/main", repository: repo }, on)).toEqual(["train"]);
    for (const ref of ["refs/heads/gh-readonly-queue/main/pr-1-abc", "refs/heads/build/x", "refs/tags/protocol-v1", undefined]) {
      expect(sideRoutesFor("push", null, { ref, repository: repo }, on), String(ref)).toEqual([]);
    }
    expect(sideRoutesFor("push", null, { ref: "refs/heads/main" }, on)).toEqual([]);
    expect(sideRoutesFor("issue_comment", "created", {}, on)).toEqual([]);
    expect(sideRoutesFor("discussion_comment", "created", {}, on)).toEqual(["orchestrator"]);
    expect(toApiEvent({ kind: "pull_request.opened", delivery: "d", repo: null, sender: { id: null, login: null } })).toBeNull();
  });
});

// ---- security review fixes (ADR 5026)
describe("webhook-ingest dedup and replay protection", () => {
  const push = { ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), repository, sender: { id: 1, login: "maint" } };

  function flakyWorld(opts: { apiAlwaysDuplicate?: boolean; botIds?: string } = {}) {
    const apiCalls: string[] = [];
    let applied = new Set<string>();
    const f = fakeFetch((r) => {
      if (r.url.pathname !== "/internal/events") return undefined;
      const v = verifyInternal(HMAC, { timestamp: r.headers["x-shrincs-timestamp"], delivery: r.headers["x-shrincs-delivery"], signature: r.headers["x-shrincs-signature-256"] }, r.body, NOW);
      if (!v.ok) return jsonResponse({ error: "unauthenticated" }, 401);
      apiCalls.push(v.delivery);
      // The real API: a second use of a delivery ID is 409 duplicate-delivery.
      if (applied.has(v.delivery) || opts.apiAlwaysDuplicate) return jsonResponse({ error: "idempotency-conflict", reason: "duplicate-delivery" }, 409);
      applied.add(v.delivery);
      return jsonResponse({ delivery: v.delivery, result: {} });
    });
    const store = new MemoryObjectStore();
    const deletes: string[] = [];
    const del = store.delete.bind(store);
    store.delete = async (b: string, k: string) => {
      deletes.push(k);
      return del(b, k);
    };
    const queue = new MemoryQueue();
    let failJobs = 0;
    const send = queue.send.bind(queue);
    queue.send = async (url: string, body: string) => {
      if (url === env.JOB_QUEUE_URL && failJobs > 0) {
        failJobs--;
        throw new Error("SQS unavailable");
      }
      return send(url, body);
    };
    let now = NOW.getTime();
    const invoker = new FakeInvoker();
    const quietLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
    const h = makeWebhookHandler(configFromEnv({ ...env, BOT_SENDER_IDS: opts.botIds }), {
      secrets: new StaticSecrets({ "arn:webhook": WEBHOOK, "arn:hmac": HMAC }), store, queue, invoker, fetch: f, sleep: async () => {}, now: () => new Date(now), logger: quietLog,
    });
    return { h, store, queue, invoker, apiCalls, deletes, failNextJobs: (n: number) => (failJobs = n), advance: (ms: number) => (now += ms), resetApi: () => (applied = new Set()) };
  }

  it("(a) partial failure: api succeeded, jobs failed → 502; the byte-identical redelivery re-runs only jobs, then is a duplicate", async () => {
    const w = flakyWorld();
    const e = event("push", push, "aaaaaaaa-0000-0000-0000-000000000001");
    w.failNextJobs(1);
    expect((await w.h(e)).statusCode).toBe(502);
    expect(w.apiCalls).toEqual(["aaaaaaaa-0000-0000-0000-000000000001"]);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(0);
    const again = await w.h(e);
    expect(again.statusCode).toBe(202);
    expect(w.apiCalls).toHaveLength(1); // api route already complete: not re-sent
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
    expect(JSON.parse((await w.h(e)).body).outcome).toBe("duplicate");
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
  });

  it("(a) a 409 duplicate-delivery for a caller-supplied delivery ID is success, not a failure loop", async () => {
    const w = flakyWorld({ apiAlwaysDuplicate: true });
    const r = await w.h(event("push", push, "aaaaaaaa-0000-0000-0000-000000000002"));
    expect(r.statusCode).toBe(202);
    expect(w.apiCalls).toHaveLength(1);
  });

  it("(a) a Lambda timeout leaves a lock that expires; a live lock answers 409 in-progress", async () => {
    const w = flakyWorld();
    const e = event("push", push, "aaaaaaaa-0000-0000-0000-000000000003");
    const lock = `dedup/${bodyHash(e.body)}/lock`;
    await w.store.put("audit-bucket", lock, JSON.stringify({ at: NOW.getTime() }));
    const busy = await w.h(e);
    expect(busy.statusCode).toBe(409);
    expect(JSON.parse(busy.body).outcome).toBe("in-progress");
    expect(w.apiCalls).toEqual([]);
    w.advance(121_000);
    expect((await w.h(e)).statusCode).toBe(202);
    expect(w.apiCalls).toHaveLength(1);
    expect(w.store.objects.has(`audit-bucket/${lock}`)).toBe(false);
  });

  it("(b) a captured body replayed with a fresh GUID is a duplicate (dedup on sha256(body))", async () => {
    const w = flakyWorld();
    expect((await w.h(event("push", push, "aaaaaaaa-0000-0000-0000-000000000004"))).statusCode).toBe(202);
    w.resetApi();
    const replay = await w.h(event("push", push, "bbbbbbbb-0000-0000-0000-000000000005"));
    expect(JSON.parse(replay.body).outcome).toBe("duplicate");
    expect(w.apiCalls).toHaveLength(1);
    expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(1);
  });

  it("(c) dedup markers live under dedup/; audit/ is write-once and never deleted", async () => {
    const w = flakyWorld();
    const e = event("push", push, "aaaaaaaa-0000-0000-0000-000000000006");
    w.failNextJobs(1);
    await w.h(e);
    await w.h(e);
    const h = bodyHash(e.body);
    const keys = [...w.store.objects.keys()].map((k) => k.replace("audit-bucket/", "")).sort();
    expect(keys).toEqual([`audit/aaaaaaaa-0000-0000-0000-000000000006`, `dedup/${h}/done`, `dedup/${h}/route/api`, `dedup/${h}/route/jobs`, `dedup/${h}/route/train`]);
    expect(w.deletes.length).toBeGreaterThan(0);
    expect(w.deletes.every((k) => k.startsWith("dedup/"))).toBe(true);
  });

  it("(d) the label-loop filter matches numeric sender.id from BOT_SENDER_IDS, falling back to logins when unset", async () => {
    const labeled = (sender: { id: number; login: string }) => ({ ...pr("labeled"), sender });
    const withIds = flakyWorld({ botIds: "111, 222" });
    expect(JSON.parse((await withIds.h(event("pull_request", labeled({ id: 222, login: "renamed-bot[bot]" }), "c-1"))).body).outcome).toBe("ignored-bot-label");
    // An impostor using the bot's login but another id is not dropped when IDs are configured.
    expect(JSON.parse((await withIds.h(event("pull_request", labeled({ id: 999, login: "shrincs-review-bot[bot]" }), "c-2"))).body).outcome).toBe("accepted");
    const noIds = flakyWorld();
    expect(JSON.parse((await noIds.h(event("pull_request", labeled({ id: 999, login: "shrincs-review-bot[bot]" }), "c-3"))).body).outcome).toBe("ignored-bot-label");
    expect(parseBotSenderIds(undefined)).toBeUndefined();
    expect(() => parseBotSenderIds("12,abc")).toThrow(/numeric/);
  });

  it("S3Dedup reuses the original conditional create exactly once when the lock vanishes", async () => {
    const store = new MemoryObjectStore();
    const create = vi.spyOn(store, "putIfAbsent").mockResolvedValueOnce(false);
    const read = vi.spyOn(store, "getVersioned");
    const now = vi.fn(() => 100);
    const worker = new S3Dedup(store, "b", 10, now);
    const h = bodyHash("vanished");
    expect(await worker.acquire(h)).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(now).toHaveBeenCalledTimes(1);
    await worker.release(h);
    expect(store.objects.size).toBe(0);
  });

  it("S3Dedup propagates read errors without recreating the lock or repeating a failed release", async () => {
    const store = new MemoryObjectStore();
    const create = vi.spyOn(store, "putIfAbsent");
    const failure = new Error("lock read failed");
    const read = vi.spyOn(store, "getVersioned").mockRejectedValue(failure);
    const h = bodyHash("read outage");
    const holder = new S3Dedup(store, "b");
    expect(await holder.acquire(h)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    await expect(new S3Dedup(store, "b").acquire(h)).rejects.toBe(failure);
    expect(create).toHaveBeenCalledTimes(2);
    await expect(holder.release(h)).rejects.toBe(failure);
    await holder.release(h);
    expect(read).toHaveBeenCalledTimes(2);
    expect(store.objects.size).toBe(1);
  });

  it("S3Dedup checks TTL after reading and never falls back to delete when release loses its ETag race", async () => {
    const store = new MemoryObjectStore();
    const h = bodyHash("expiry");
    const key = `dedup/${h}/lock`;
    await store.put("b", key, JSON.stringify({ at: 100, owner: "old" }));
    const now = vi.fn(() => 110).mockReturnValueOnce(109);
    const worker = new S3Dedup(store, "b", 10, now);
    expect(await worker.acquire(h)).toBe(true);
    expect(now).toHaveBeenCalledTimes(2);
    const held = store.objects.get(`b/${key}`)!;
    expect(JSON.parse(held.body.toString()).at).toBe(109);
    const remove = vi.spyOn(store, "deleteIfMatch").mockResolvedValue(false);
    await worker.release(h);
    expect(remove).toHaveBeenCalledExactlyOnceWith("b", key, held.etag);
    expect(store.objects.get(`b/${key}`)).toBe(held);
  });

  it("(e) S3Dedup eliminates TOCTOU races on concurrent stale takeover, vanish-during-check, and slow-holder release", async () => {
    const h = bodyHash('{"race":1}');
    const key = `dedup/${h}/lock`;

    // Race 1: Two workers concurrently observe the same expired lock; ETag CAS admits strictly one, with zero deletes.
    let now = 1_000_000;
    const store = new MemoryObjectStore();
    let deletes = 0;
    const origDelete = store.delete.bind(store);
    store.delete = async (b, k) => {
      deletes++;
      return origDelete(b, k);
    };
    const holderA = new S3Dedup(store, "b", 120_000, () => now);
    expect(await holderA.acquire(h)).toBe(true);
    now += 130_000; // A's lock expired while A is stalled
    // Interleave B and C so both call getVersioned() before either calls putIfMatch().
    const origGetV = store.getVersioned.bind(store);
    let waiting = 2;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => (releaseBarrier = r));
    store.getVersioned = async (b, k) => {
      const res = await origGetV(b, k);
      if (--waiting === 0) releaseBarrier();
      await barrier;
      return res;
    };
    const holderB = new S3Dedup(store, "b", 120_000, () => now);
    const holderC = new S3Dedup(store, "b", 120_000, () => now);
    const [gotB, gotC] = await Promise.all([holderB.acquire(h), holderC.acquire(h)]);
    expect([gotB, gotC].filter(Boolean)).toHaveLength(1);
    expect(deletes).toBe(0); // never deletes during acquire()
    store.getVersioned = origGetV;

    // Race 3: Slow holder A wakes up and calls release() — must NOT delete the new winner's active lock.
    await holderA.release(h);
    expect(store.objects.has(`b/${key}`)).toBe(true);
    expect(deletes).toBe(0);

    // The real winner can still release its own lock cleanly.
    await (gotB ? holderB : holderC).release(h);
    expect(store.objects.has(`b/${key}`)).toBe(false);
    expect(deletes).toBe(1);

    // Race 2: Lock vanishes between putIfAbsent and getVersioned while another worker acquires it.
    const store2 = new MemoryObjectStore();
    await store2.put("b", key, JSON.stringify({ at: now, owner: "old" }));
    const workerX = new S3Dedup(store2, "b", 120_000, () => now);
    const workerY = new S3Dedup(store2, "b", 120_000, () => now);
    const origGetV2 = store2.getVersioned.bind(store2);
    store2.getVersioned = async (b, k) => {
      // Simulate A deleting right before X reads, then Y acquiring right after X sees undefined.
      await store2.delete(b, k);
      const res = await origGetV2(b, k);
      expect(res).toBeUndefined();
      expect(await workerY.acquire(h)).toBe(true);
      return res;
    };
    expect(await workerX.acquire(h)).toBe(false);
    // Y's lock must still be intact.
    expect(store2.objects.has(`b/${key}`)).toBe(true);
  });
});

// Runner fleet and orchestrator off: JOB_QUEUE_URL / ORCHESTRATOR_QUEUE_URL = "disabled" (modules/github-app-broker).
describe("webhook-ingest with disabled queues (no 502, every route still runs; ADR 5094)", () => {
  const push = { ref: "refs/heads/main", before: "0".repeat(40), after: "b".repeat(40), repository, sender: { id: 1, login: "maint" } };
  const mergeGroup = { action: "checks_requested", repository, sender: { id: 1, login: "maint" }, merge_group: { head_sha: "c".repeat(40), head_ref: "refs/heads/gh-readonly-queue/main/pr-12-" + "a".repeat(40), base_sha: "d".repeat(40), base_ref: "refs/heads/main" } };
  // Each event that routes to `jobs`, and the non-queue routes that must still run around it.
  const cases: { name: string; ev: string; payload: unknown; invoked: string[]; api: number; orchestrator: boolean }[] = [
    { name: "pull_request.opened", ev: "pull_request", payload: pr("opened"), invoked: [env.HYGIENE_FUNCTION_NAME], api: 0, orchestrator: true },
    { name: "pull_request.synchronize", ev: "pull_request", payload: pr("synchronize"), invoked: [env.HYGIENE_FUNCTION_NAME], api: 0, orchestrator: false },
    { name: "pull_request.reopened", ev: "pull_request", payload: pr("reopened"), invoked: [env.HYGIENE_FUNCTION_NAME], api: 0, orchestrator: true },
    { name: "merge_group.checks_requested", ev: "merge_group", payload: mergeGroup, invoked: [env.HYGIENE_FUNCTION_NAME], api: 0, orchestrator: false },
    { name: "push to main", ev: "push", payload: push, invoked: [], api: 1, orchestrator: false },
  ];
  const settings = [
    { name: "both disabled", over: { JOB_QUEUE_URL: "disabled", ORCHESTRATOR_QUEUE_URL: "disabled" } },
    { name: "jobs disabled", over: { JOB_QUEUE_URL: "disabled" } },
    { name: "orchestrator disabled", over: { ORCHESTRATOR_QUEUE_URL: "disabled" } },
  ];

  for (const st of settings) {
    for (const c of cases) {
      it(`${st.name}: ${c.name} is 202, logs route-disabled at info, runs the other routes`, async () => {
        const w = world(200, st.over);
        const r = await w.h(event(c.ev, c.payload, `d-case-${cases.indexOf(c)}-${settings.indexOf(st)}`));
        expect(r.statusCode, r.body).toBe(202);
        expect(JSON.parse(r.body).outcome).toBe("accepted");
        expect(w.logs.filter((l) => l.level === "error")).toEqual([]);
        expect(w.invoker.calls.map((x) => x.name)).toEqual(c.invoked);
        expect(w.received).toHaveLength(c.api);
        const jobsOn = !("JOB_QUEUE_URL" in st.over);
        const orchOn = !("ORCHESTRATOR_QUEUE_URL" in st.over);
        expect(w.queue.json(env.JOB_QUEUE_URL)).toHaveLength(jobsOn ? 1 : 0);
        expect(w.queue.json(env.ORCHESTRATOR_QUEUE_URL)).toHaveLength(c.orchestrator && orchOn ? 1 : 0);
        const disabled = w.logs.filter((l) => l.msg === "webhook.route-disabled");
        const want = [...(jobsOn ? [] : ["jobs"]), ...(c.orchestrator && !orchOn ? ["orchestrator"] : [])];
        expect(disabled).toStrictEqual(want.map((route) => ({ level: "info", msg: "webhook.route-disabled", fields: { route } })));
      });
    }
  }

  it("routes after jobs still run: PR labeled/opened side routes (merge-queue, orchestrator) after a disabled jobs queue", async () => {
    // pull_request.opened routes: hygiene, api, jobs, then orchestrator; a jobs failure used to skip orchestrator.
    const w = world(200, { JOB_QUEUE_URL: "disabled" });
    await w.h(event("pull_request", pr("opened"), "d-after-jobs"));
    expect(w.queue.json(env.ORCHESTRATOR_QUEUE_URL)).toHaveLength(1);
    // merge_group.destroyed still reaches hygiene and jobs, but it is a proven no-op for merge-queue.
    const g = world(200, { JOB_QUEUE_URL: "disabled", ORCHESTRATOR_QUEUE_URL: "disabled" });
    expect((await g.h(event("merge_group", { ...mergeGroup, action: "destroyed" }, "d-mg-destroyed"))).statusCode).toBe(202);
    expect(g.invoker.calls.map((x) => x.name)).toEqual([env.HYGIENE_FUNCTION_NAME]);
  });

  it("a disabled route counts as completed, so a redelivery is a duplicate, not a re-run", async () => {
    const w = world(200, { JOB_QUEUE_URL: "disabled", ORCHESTRATOR_QUEUE_URL: "disabled" });
    const e = event("pull_request", pr("opened"), "d-redeliver");
    expect((await w.h(e)).statusCode).toBe(202);
    expect(JSON.parse((await w.h(e)).body).outcome).toBe("duplicate");
    expect(w.invoker.calls).toHaveLength(1);
  });

  it("only the literal `disabled` (any case) is a no-op; empty or unset stays a config error; a real URL still fails loudly", async () => {
    expect(isDisabledQueue("disabled")).toBe(true);
    expect(isDisabledQueue("DISABLED")).toBe(true);
    expect(isDisabledQueue("https://sqs.us-east-1.amazonaws.com/1/q")).toBe(false);
    expect(() => configFromEnv({ ...env, JOB_QUEUE_URL: "" })).toThrow(/JOB_QUEUE_URL/);
    expect(() => configFromEnv({ ...env, ORCHESTRATOR_QUEUE_URL: undefined })).toThrow(/ORCHESTRATOR_QUEUE_URL/);
    // A misconfigured (non-disabled) value is still a failure: 502 and webhook.fanout-failed, so it gets noticed.
    const w = world(200, { JOB_QUEUE_URL: "not-a-url" });
    const r = await w.h(event("pull_request", pr("synchronize"), "d-bad-url"));
    expect(r.statusCode).toBe(502);
    expect(w.logs.some((l) => l.level === "error" && l.msg === "webhook.fanout-failed")).toBe(true);
  });
});
