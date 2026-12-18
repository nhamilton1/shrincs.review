import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DELIVERY_ID_RE } from "../../../checker/src/internal-hmac.ts";
import { writeSafeCloneFile } from "../../../scripts/ops/mirror-proposals.ts";
import { createGitHubMirrorAdapter, isMirrorBotAuthor } from "../../mirror-worker/src/runtime.ts";
import { Broker } from "../broker/core.ts";
import {
  buildFeedbackDeliveryId,
  buildFeedbackGithubEventId,
  translateMirrorFeedback,
} from "../mirror-feedback-translator/core.ts";
import { configFromEnv as syncConfigFromEnv, REQUIRED_ENV as SYNC_REQUIRED_ENV, shouldExtractMirrorPath } from "../mirror-sync/main.ts";
import {
  DEFAULT_MIRROR_BOT_LOGINS,
  extractFindingIdsFromBody,
  extractTrustedFindingIds,
  handleMirrorWebhook,
  type MirrorFeedbackQueueMessage,
} from "../mirror-webhook/core.ts";

describe("mirror bridge: multi-repo KMS broker, webhook ingest, and feedback translator", () => {
  it("multi-repo broker mints tokens ONLY for allowlisted shrincsnet/* repos and blocks everything else", async () => {
    const mintedRepos: string[] = [];
    const broker = new Broker(
      {
        app: "mirror",
        mode: "installation-token",
        scope: { contents: "write", pull_requests: "write", issues: "write" },
        keyId: "kms-key-1",
        appId: "12345",
        installationId: "67890",
        contentRepo: "shrincsnet/review-libshrincs",
        allowedRepos: ["shrincsnet/review-libshrincs", "shrincsnet/review-bitcoin-dev"],
      },
      {
        signer: { signRs256: async () => Buffer.from("sig") },
        fetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { repositories?: string[] };
          mintedRepos.push(...(parsed.repositories ?? []));
          return new Response(
            JSON.stringify({
              token: `ghs_tok_${parsed.repositories?.[0]}`,
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              permissions: { contents: "write", pull_requests: "write", issues: "write", metadata: "read" },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        },
      },
    );

    const t1 = await broker.installationToken("shrincsnet/review-bitcoin-dev");
    expect(t1.token).toBe("ghs_tok_review-bitcoin-dev");
    expect(mintedRepos).toEqual(["review-bitcoin-dev"]);

    await expect(broker.installationToken("shrincsnet/shrincs.review")).rejects.toThrow(/ALLOWED_REPOS/);
    await expect(broker.installationToken("SHRINCS/libshrincs")).rejects.toThrow(/ALLOWED_REPOS/);
  });

  it("broker rejects non-shrincsnet repos in ALLOWED_REPOS at startup (Protocol F4)", () => {
    expect(
      () =>
        new Broker(
          {
            app: "mirror",
            mode: "installation-token",
            scope: { issues: "write" },
            keyId: "kms-key-1",
            appId: "12345",
            installationId: "67890",
            contentRepo: "shrincsnet/review-libshrincs",
            allowedRepos: ["SHRINCS/libshrincs"],
          },
          { signer: { signRs256: async () => Buffer.from("sig") } },
        ),
    ).toThrow(/shrincsnet/);
  });

  it("mirror webhook verifies HMAC, enforces shrincsnet allowlist, drops bot loops, and extracts finding_id", async () => {
    const secret = "test-mirror-webhook-secret";
    const queued: MirrorFeedbackQueueMessage[] = [];
    const payload = JSON.stringify({
      action: "labeled",
      repository: { full_name: "shrincsnet/review-libshrincs" },
      sender: { id: 4242, login: "upstream-maint", type: "User" },
      issue: {
        number: 12,
        user: { login: "shrincs-mirror-bot[bot]" },
        body: "Finding details...\n\n<!-- shrincs-finding-id: FND-024664 -->",
        labels: [{ name: "intended-behavior" }],
      },
    });
    const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;

    // Bad signature rejected
    const bad = await handleMirrorWebhook(
      { headers: { "x-hub-signature-256": "sha256=deadbeef", "x-github-event": "issues" }, rawBody: payload },
      { webhookSecret: secret, allowedRepos: ["shrincsnet/review-libshrincs"] },
      { enqueue: async (m) => void queued.push(m) },
    );
    expect(bad.statusCode).toBe(401);

    // Valid signature enqueues normalized message
    const ok = await handleMirrorWebhook(
      { headers: { "x-hub-signature-256": sig, "x-github-event": "issues", "x-github-delivery": "deliv-1" }, rawBody: payload },
      { webhookSecret: secret, allowedRepos: ["shrincsnet/review-libshrincs"] },
      { enqueue: async (m) => void queued.push(m) },
    );
    expect(ok.statusCode).toBe(200);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.finding_id).toBe("FND-024664");
    expect(queued[0]!.labels).toEqual(["intended-behavior"]);

    // Translator signs HMAC-v2 request to /internal/events and posts F5-clean ack comment when second-look queues
    const comments: Array<{ repo: string; num: number; body: string }> = [];
    let postedHeaders: Record<string, string> = {};
    const tr = await translateMirrorFeedback(
      queued[0]!,
      {
        apiBase: "http://10.42.1.10:8080",
        internalHmacSecret: "internal-secret",
        siteOrigin: "https://shrincs.review",
        mirrorKeyByRepo: new Map([["shrincsnet/review-libshrincs", "libshrincs"]]),
        postAckComments: true,
      },
      {
        fetch: (async (_url, init) => {
          postedHeaders = (init?.headers ?? {}) as Record<string, string>;
          return new Response(
            JSON.stringify({
              delivery: "mirror-deliv-1",
              result: { recorded: true, authoritative: true, disposition: "intended-behavior", second_look_task: "TASK-914002" },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
        lookupRepoPermission: async () => "maintain",
        postMirrorComment: async (repo, num, body) => void comments.push({ repo, num, body }),
      },
    );
    expect(tr).toEqual({
      forwarded: true,
      finding_id: "FND-024664",
      finding_ids: ["FND-024664"],
      second_look_task: "TASK-914002",
      results: [{ finding_id: "FND-024664", second_look_task: "TASK-914002" }],
    });
    expect(postedHeaders["x-shrincs-signature-v2-256"]).toBeTruthy();
    expect(postedHeaders["x-shrincs-delivery"]).toBe("mirror-deliv-1-FND-024664");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("TASK-914002");
  });

  it("ignores spoofed finding_id markers on non-bot issues and foreign-fork PRs (SEC-13)", async () => {
    const secret = "test-mirror-webhook-secret";
    const queued: MirrorFeedbackQueueMessage[] = [];

    const sign = (raw: string) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;

    // 1. External user opens an issue embedding a spoofed finding_id marker
    const spoofedIssue = JSON.stringify({
      action: "created",
      repository: { full_name: "shrincsnet/review-libshrincs" },
      sender: { id: 9001, login: "evil-user", type: "User" },
      issue: {
        number: 77,
        user: { login: "evil-user" },
        body: "Spoofed issue\n<!-- shrincs-finding-id: FND-999999 -->",
        labels: [{ name: "invalid" }],
      },
      comment: { body: "/invalid" },
    });
    const r1 = await handleMirrorWebhook(
      { headers: { "x-hub-signature-256": sign(spoofedIssue), "x-github-event": "issue_comment", "x-github-delivery": "deliv-spoof-1" }, rawBody: spoofedIssue },
      { webhookSecret: secret, allowedRepos: ["shrincsnet/review-libshrincs"] },
      { enqueue: async (m) => void queued.push(m) },
    );
    expect(r1.statusCode).toBe(200);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.finding_id).toBeNull();

    // Translator drops it as unlinked-mirror-thread when no authoritative publication exists
    const tr1 = await translateMirrorFeedback(
      queued[0]!,
      {
        apiBase: "http://10.42.1.10:8080",
        internalHmacSecret: "internal-secret",
        siteOrigin: "https://shrincs.review",
        mirrorKeyByRepo: new Map([["shrincsnet/review-libshrincs", "libshrincs"]]),
      },
      {
        fetch: (async () => {
          throw new Error("should not POST unlinked spoofed thread");
        }) as typeof fetch,
      },
    );
    expect(tr1).toEqual({ forwarded: false, reason: "unlinked-mirror-thread" });

    // 2. Issue with missing user object must also fail closed (finding_id = null)
    const missingAuthor = JSON.stringify({
      action: "labeled",
      repository: { full_name: "shrincsnet/review-libshrincs" },
      sender: { id: 4242, login: "upstream-maint", type: "User" },
      issue: {
        number: 78,
        body: "<!-- shrincs-finding-id: FND-888888 -->",
        labels: [{ name: "invalid" }],
      },
    });
    const r2 = await handleMirrorWebhook(
      { headers: { "x-hub-signature-256": sign(missingAuthor), "x-github-event": "issues", "x-github-delivery": "deliv-spoof-2" }, rawBody: missingAuthor },
      { webhookSecret: secret, allowedRepos: ["shrincsnet/review-libshrincs"] },
      { enqueue: async (m) => void queued.push(m) },
    );
    expect(r2.statusCode).toBe(200);
    expect(queued[1]!.finding_id).toBeNull();

    // 3. External fork PR must not trust body finding_id even if bot login were matched
    const forkPr = JSON.stringify({
      action: "labeled",
      repository: { full_name: "shrincsnet/review-libshrincs" },
      sender: { id: 4242, login: "upstream-maint", type: "User" },
      pull_request: {
        number: 79,
        user: { login: "shrincs-mirror-bot[bot]" },
        head: { repo: { full_name: "attacker/review-libshrincs" } },
        body: "<!-- shrincs-finding-id: FND-777777 -->",
        labels: [{ name: "useful" }],
      },
    });
    const r3 = await handleMirrorWebhook(
      { headers: { "x-hub-signature-256": sign(forkPr), "x-github-event": "pull_request", "x-github-delivery": "deliv-spoof-3" }, rawBody: forkPr },
      { webhookSecret: secret, allowedRepos: ["shrincsnet/review-libshrincs"] },
      { enqueue: async (m) => void queued.push(m) },
    );
    expect(r3.statusCode).toBe(200);
    expect(queued[2]!.finding_id).toBeNull();
    expect(queued.map((q) => q.finding_ids)).toEqual([[], [], []]);

    // The translator's own lookup applies the same rule, so it cannot bring a refused marker back.
    const body = "<!-- shrincs-finding-ids: FND-777777, FND-777778 -->";
    const repo = "shrincsnet/review-libshrincs";
    const bot = { login: "shrincs-mirror-bot[bot]" };
    const trusted = (item: Parameters<typeof extractTrustedFindingIds>[0], pullHeadRequired: boolean) =>
      extractTrustedFindingIds(item, repo, { botLogins: new Set(DEFAULT_MIRROR_BOT_LOGINS), pullHeadRequired });
    expect(trusted({ body, user: { login: "evil-user" } }, false)).toEqual([]);
    expect(trusted({ body, user: bot, head: { repo: null } }, true)).toEqual([]);
    expect(trusted({ body, user: bot, head: { repo: { full_name: "ShrincsNet/review-libshrincs" } } }, true)).toEqual(["FND-777777", "FND-777778"]);
  });

  it("extracts ALL finding IDs from multi-finding curated PRs/Issues and fans out feedback with distinct per-finding dedup keys", async () => {
    const secret = "test-multi-secret";
    const queued: MirrorFeedbackQueueMessage[] = [];
    const multiPrPayload = JSON.stringify({
      action: "labeled",
      repository: { full_name: "shrincsnet/review-libshrincs" },
      sender: { id: 4242, login: "upstream-maint", type: "User" },
      pull_request: {
        number: 27,
        user: { login: "shrincs-mirror-bot[bot]" },
        head: { repo: { full_name: "shrincsnet/review-libshrincs" } },
        body: [
          "Grouped draft PR addressing 3 related findings.",
          "",
          "<!-- shrincs-finding-ids: FND-024664, FND-024665, FND-024666 -->",
          "<!-- shrincs-finding-id: FND-024664 -->",
          "<!-- shrincs-proposal-slug: proposal/header-checks -->",
        ].join("\n"),
        labels: [{ name: "intended-behavior" }],
        merged: false,
      },
    });
    const sig = `sha256=${createHmac("sha256", secret).update(multiPrPayload).digest("hex")}`;

    // Also verify plural-only marker (no singular shrincs-finding-id comment).
    expect(extractFindingIdsFromBody("<!-- shrincs-finding-ids: FND-090001, FND-090002 -->")).toEqual([
      "FND-090001",
      "FND-090002",
    ]);

    const res = await handleMirrorWebhook(
      {
        headers: {
          "x-hub-signature-256": sig,
          "x-github-event": "pull_request",
          "x-github-delivery": "multi-deliv-99",
        },
        rawBody: multiPrPayload,
      },
      { webhookSecret: secret, allowedRepos: ["shrincsnet/review-libshrincs"] },
      { enqueue: async (m) => void queued.push(m) },
    );
    expect(res.statusCode).toBe(200);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.finding_id).toBe("FND-024664");
    expect(queued[0]!.finding_ids).toEqual(["FND-024664", "FND-024665", "FND-024666"]);

    const posted: Array<{ delivery: string; body: Record<string, unknown> }> = [];
    const comments: Array<{ repo: string; num: number; body: string }> = [];
    let permissionLookups = 0;

    const tr = await translateMirrorFeedback(
      queued[0]!,
      {
        apiBase: "http://10.42.1.10:8080",
        internalHmacSecret: "internal-secret",
        siteOrigin: "https://shrincs.review",
        mirrorKeyByRepo: new Map([["shrincsnet/review-libshrincs", "libshrincs"]]),
        postAckComments: true,
      },
      {
        fetch: (async (_url, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const delivery = headers["x-shrincs-delivery"] ?? "";
          posted.push({ delivery, body });
          const fid = String(body.finding_id);
          return new Response(
            JSON.stringify({
              delivery,
              result: {
                recorded: true,
                authoritative: true,
                disposition: "intended-behavior",
                second_look_task: `TASK-SL-${fid}`,
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
        lookupRepoPermission: async () => {
          permissionLookups++;
          return "maintain";
        },
        postMirrorComment: async (repo, num, body) => void comments.push({ repo, num, body }),
      },
    );

    expect(tr.forwarded).toBe(true);
    expect(tr.finding_ids).toEqual(["FND-024664", "FND-024665", "FND-024666"]);
    expect(permissionLookups).toBe(1);
    expect(posted).toHaveLength(3);
    expect(posted.map((p) => p.body.finding_id)).toEqual(["FND-024664", "FND-024665", "FND-024666"]);

    // Every finding gets a unique, deterministic, DELIVERY_ID_RE-valid delivery header and github_event_id.
    const deliveries = posted.map((p) => p.delivery);
    const eventIds = posted.map((p) => String(p.body.github_event_id));
    expect(new Set(deliveries).size).toBe(3);
    expect(new Set(eventIds).size).toBe(3);
    for (const d of deliveries) expect(DELIVERY_ID_RE.test(d)).toBe(true);
    expect(deliveries).toEqual([
      buildFeedbackDeliveryId("multi-deliv-99", "FND-024664"),
      buildFeedbackDeliveryId("multi-deliv-99", "FND-024665"),
      buildFeedbackDeliveryId("multi-deliv-99", "FND-024666"),
    ]);
    expect(eventIds).toEqual([
      buildFeedbackGithubEventId("multi-deliv-99", "pull_request", "labeled", "FND-024664"),
      buildFeedbackGithubEventId("multi-deliv-99", "pull_request", "labeled", "FND-024665"),
      buildFeedbackGithubEventId("multi-deliv-99", "pull_request", "labeled", "FND-024666"),
    ]);

    // Single combined ack comment covering all 3 findings.
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("TASK-SL-FND-024664");
    expect(comments[0]!.body).toContain("TASK-SL-FND-024665");
    expect(comments[0]!.body).toContain("TASK-SL-FND-024666");

    // Partial retry idempotency: if finding #1 returns 409 duplicate-delivery, findings #2 and #3 still succeed.
    const retriedFindings: string[] = [];
    const retryRes = await translateMirrorFeedback(
      queued[0]!,
      {
        apiBase: "http://10.42.1.10:8080",
        internalHmacSecret: "internal-secret",
        siteOrigin: "https://shrincs.review",
        mirrorKeyByRepo: new Map([["shrincsnet/review-libshrincs", "libshrincs"]]),
      },
      {
        fetch: (async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { finding_id: string };
          retriedFindings.push(body.finding_id);
          if (body.finding_id === "FND-024664") {
            return new Response(JSON.stringify({ error: "duplicate-delivery" }), { status: 409 });
          }
          return new Response(JSON.stringify({ result: { recorded: true, second_look_task: null } }), { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(retryRes.forwarded).toBe(true);
    expect(retriedFindings).toEqual(["FND-024664", "FND-024665", "FND-024666"]);
    expect(retryRes.results?.[0]?.duplicate).toBe(true);

    // Long / punctuated delivery IDs hash cleanly into DELIVERY_ID_RE-compliant deterministic per-finding keys.
    const longId = "deliv.with.dots." + "a".repeat(95);
    const d1 = buildFeedbackDeliveryId(longId, "FND-024664");
    const d2 = buildFeedbackDeliveryId(longId, "FND-024665");
    expect(DELIVERY_ID_RE.test(d1)).toBe(true);
    expect(DELIVERY_ID_RE.test(d2)).toBe(true);
    expect(d1).not.toBe(d2);
    expect(buildFeedbackDeliveryId(longId, "FND-024664")).toBe(d1);
  });

  it("mirror-sync exports REQUIRED_ENV, parses defaults, and filters tarball paths to mirror inputs only", () => {
    expect(SYNC_REQUIRED_ENV).toContain("STATE_TABLE");
    expect(SYNC_REQUIRED_ENV).toContain("BROKER_FUNCTION_NAME");
    const cfg = syncConfigFromEnv({
      AWS_REGION: "us-east-1",
      CONTENT_REPO: "shrincsnet/shrincs.review",
      TASK_API_BASE: "https://shrincs.review",
      SITE_ORIGIN: "https://shrincs.review",
      INTERNAL_HMAC_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:123456789012:secret:hmac",
      BROKER_FUNCTION_NAME: "shrincs-review-broker-mirror",
      STATE_TABLE: "shrincs-review-mirror-state",
    });
    expect(cfg.maxNewPerRun).toBe(120);
    expect(cfg.maxNewPerMirror).toBe(30);
    expect(shouldExtractMirrorPath("config/mirrors.yaml")).toBe(true);
    expect(shouldExtractMirrorPath("baseline/R4/PIN-R4-bip-src.md")).toBe(true);
    expect(shouldExtractMirrorPath("findings/FND-000001/finding.md")).toBe(true);
    expect(shouldExtractMirrorPath("tasks/TASK-000001.md")).toBe(false);
    expect(shouldExtractMirrorPath("graveyard/GRV-000001.md")).toBe(false);
  });

  it("trusts mirror markers only on items authored by the mirror bot", async () => {
    expect(isMirrorBotAuthor("shrincs-mirror-bot")).toBe(true);
    expect(isMirrorBotAuthor("shrincs-mirror-bot[bot]")).toBe(true);
    expect(isMirrorBotAuthor("SHRINCS-MIRROR-BOT[BOT]")).toBe(true);
    expect(isMirrorBotAuthor("some-user")).toBe(false);
    expect(isMirrorBotAuthor("shrincs-mirror-bot-extra")).toBe(false);
    expect(isMirrorBotAuthor("someone-shrincs-mirror-bot")).toBe(false);
    expect(isMirrorBotAuthor("")).toBe(false);
    expect(isMirrorBotAuthor(undefined)).toBe(false);
    expect(isMirrorBotAuthor(null)).toBe(false);

    const issues = [
      {
        number: 1,
        title: "User issue",
        state: "open",
        html_url: "https://github.com/o/r/issues/1",
        body: "<!-- shrincs-finding-id: FND-000001 -->\n<!-- shrincs-proposal-slug: proposal/user -->",
        user: { login: "some-user" },
        labels: [],
      },
      {
        number: 2,
        title: "Bot issue",
        state: "open",
        html_url: "https://github.com/o/r/issues/2",
        body: "<!-- shrincs-finding-id: FND-000002 -->",
        user: { login: "shrincs-mirror-bot[bot]" },
        labels: [],
      },
    ];
    const adapter = createGitHubMirrorAdapter({
      getToken: async () => "tok",
      fetchFn: (async () =>
        new Response(JSON.stringify(issues), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const published = await adapter.listPublishedFindingIds("shrincsnet/example");
    expect([...published.keys()]).toEqual(["FND-000002"]);
    expect(published.get("FND-000002")?.number).toBe(2);
  });

  it("writeSafeCloneFile stays within the clone root and rejects symlink components", () => {
    const root = mkdtempSync(join(tmpdir(), "mirror-bridge-root-"));
    const outside = mkdtempSync(join(tmpdir(), "mirror-bridge-outside-"));
    try {
      writeSafeCloneFile(root, "review/nested/a.md", "ok");
      expect(readFileSync(join(root, "review/nested/a.md"), "utf8")).toBe("ok");

      expect(() => writeSafeCloneFile(root, "/tmp/abs.md", "x")).toThrow();
      expect(() => writeSafeCloneFile(root, "../escape.md", "x")).toThrow();
      expect(() => writeSafeCloneFile(root, "review/../../escape.md", "x")).toThrow();

      writeFileSync(join(outside, "target.md"), "original");
      symlinkSync(outside, join(root, "linked-dir"));
      expect(() => writeSafeCloneFile(root, "linked-dir/target.md", "x")).toThrow();
      expect(readFileSync(join(outside, "target.md"), "utf8")).toBe("original");

      symlinkSync(join(outside, "target.md"), join(root, "linked-file.md"));
      expect(() => writeSafeCloneFile(root, "linked-file.md", "x")).toThrow();
      expect(readFileSync(join(outside, "target.md"), "utf8")).toBe("original");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
