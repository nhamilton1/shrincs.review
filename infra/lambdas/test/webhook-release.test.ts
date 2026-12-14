import { expect, it, vi } from "vitest";
import { silentLogger } from "../lib/env.ts";
import { FakeInvoker, MemoryObjectStore, MemoryQueue, StaticSecrets } from "../lib/fakes.ts";
import { bodyHash, ingest, signGithub } from "../webhook-ingest/core.ts";
import { S3Dedup } from "../webhook-ingest/dedup.ts";
import { makeWebhookHandler } from "../webhook-ingest/main.ts";

const webhookSecret = "test-only";
const body = JSON.stringify({ action: "opened", sender: { login: "private-sender" } });
const request = {
  body,
  headers: {
    "x-github-event": "issues",
    "x-github-delivery": "private-delivery",
    "x-hub-signature-256": signGithub(webhookSecret, body),
  },
};

it("warns once through the handler when cleanup fails but the done marker prevents replay", async () => {
  const store = new MemoryObjectStore();
  const remove = vi.spyOn(store, "deleteIfMatch").mockRejectedValue(new Error("private storage details"));
  const warn = vi.fn();
  const handle = makeWebhookHandler({
    WEBHOOK_SECRET_ARN: "webhook", AUDIT_BUCKET: "audit", JOB_QUEUE_URL: "jobs", ORCHESTRATOR_QUEUE_URL: "orch",
    HYGIENE_FUNCTION_NAME: "hygiene", MERGE_QUEUE_FUNCTION_NAME: "merge", SITE_DEPLOYER_FUNCTION_NAME: "site",
    TASK_API_BASE: "https://api.invalid", INTERNAL_HMAC_SECRET_ARN: "internal", CONTENT_REPO: "test/content",
    PLATFORM_REPO: "test/platform", AWS_REGION: "us-east-1",
  }, {
    store, secrets: new StaticSecrets({ webhook: webhookSecret }), queue: new MemoryQueue(),
    invoker: new FakeInvoker(), logger: { ...silentLogger, warn },
  });

  expect(await handle(request)).toMatchObject({ statusCode: 202, body: '{"outcome":"accepted"}' });
  expect(await handle(request)).toMatchObject({ statusCode: 200, body: '{"outcome":"duplicate"}' });
  expect(remove).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls).toStrictEqual([["webhook.lock-release-failed", { fanout: "completed", fallback: "lock-expiry" }]]);
});

it("preserves the send error even if cleanup and logging fail, then reports contention silently", async () => {
  const store = new MemoryObjectStore();
  const remove = vi.spyOn(store, "deleteIfMatch").mockRejectedValue(new Error("private cleanup details"));
  const failure = new Error("private route details");
  const send = vi.fn(async () => { throw failure; });
  const onFanoutFailure = vi.fn(() => { throw new Error("diagnostic unavailable"); });
  const warn = vi.fn(() => { throw new Error("sink unavailable"); });
  const deliver = () => ingest(request, {
    webhookSecret, dedup: new S3Dedup(store, "audit", 120_000, () => 1000),
    putIfAbsent: (key, raw) => store.putIfAbsent("audit", key, raw), send, logger: { warn }, onFanoutFailure,
  });

  await expect(deliver()).rejects.toBe(failure);
  expect(warn.mock.calls).toStrictEqual([["webhook.lock-release-failed", { fanout: "failed", fallback: "lock-expiry" }]]);
  expect(await deliver()).toEqual({ status: 409, outcome: "in-progress" });
  expect(onFanoutFailure.mock.calls).toStrictEqual([[{ operation: "send", route: "hygiene" }]]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

it("does not warn when a newer owner takes the lock before release", async () => {
  const store = new MemoryObjectStore();
  const remove = vi.spyOn(store, "deleteIfMatch");
  const warn = vi.fn();
  const result = await ingest(request, {
    webhookSecret, dedup: new S3Dedup(store, "audit", 120_000, () => 1000),
    putIfAbsent: (key, raw) => store.putIfAbsent("audit", key, raw),
    send: async () => {
      const next = new S3Dedup(store, "audit", 120_000, () => 121_000);
      expect(await next.acquire(bodyHash(body))).toBe(true);
    },
    logger: { warn },
  });
  expect(result.outcome).toBe("accepted");
  expect(remove).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});
