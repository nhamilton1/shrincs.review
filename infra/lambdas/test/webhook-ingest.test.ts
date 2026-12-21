import { createHmac } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { ingest, normalize, routesFor, signGithub, signInternal, sideRoutesFor, verifyGithubSignature, type NormalizedEvent, type Route } from "../webhook-ingest/core.ts";
import { makeHandler } from "../webhook-ingest/handler.ts";

const secret = `test-${Math.random()}`;

function deps() {
  const store = new Map<string, string>();
  const sent: { route: Route; ev: NormalizedEvent }[] = [];
  return {
    store, sent,
    d: {
      webhookSecret: secret,
      putIfAbsent: async (k: string, b: string) => (store.has(k) ? false : (store.set(k, b), true)),
      send: async (route: Route, ev: NormalizedEvent) => { sent.push({ route, ev }); },
    },
  };
}

function req(event: string, payload: unknown, delivery = "d-1", sig?: string) {
  const body = JSON.stringify(payload);
  return { headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sig ?? signGithub(secret, body) }, body };
}

const pr = {
  action: "opened",
  repository: { full_name: "shrincs-review/shrincs.review", default_branch: "main" },
  sender: { id: 7, login: "alice" },
  pull_request: { number: 12, title: "FND-000001 sec: x", state: "open", merged: false, head: { sha: "a".repeat(40), ref: "t/TASK-000001/1/FND-000001", repo: { full_name: "alice/shrincs.review" } }, base: { ref: "main" }, user: { id: 7, login: "alice" } },
};

describe("webhook-ingest", () => {
  it("verifies signatures in constant time and rejects wrong ones", () => {
    expect(verifyGithubSignature(secret, "x", signGithub(secret, "x"))).toBe(true);
    expect(verifyGithubSignature(secret, "x", signGithub("other", "x"))).toBe(false);
    expect(verifyGithubSignature(secret, "x", undefined)).toBe(false);
    expect(verifyGithubSignature(secret, "x", "sha256=short")).toBe(false);
  });

  it("rejects a bad signature before any write", async () => {
    const { d, store } = deps();
    const r = await ingest(req("pull_request", pr, "d-1", "sha256=" + "0".repeat(64)), d);
    expect(r.outcome).toBe("bad-signature");
    expect(store.size).toBe(0);
  });

  it("rejects bodies over 1 MiB", async () => {
    const { d } = deps();
    const r = await ingest({ headers: {}, body: "x".repeat(1024 * 1024 + 1) }, d);
    expect(r.status).toBe(413);
  });

  it("normalizes an issues event and fans it out to hygiene only", async () => {
    const { d, sent } = deps();
    const r = await ingest(req("issues", {
      action: "opened",
      repository: { full_name: "shrincsnet/shrincs.review", default_branch: "main" },
      sender: { id: 7, login: "alice" },
      issue: {
        number: 42, title: "bug: api: broken gate", body: "### Component\n\napi", labels: [{ name: "kind:platform" }],
        user: { id: 7, login: "alice", type: "User" },
      },
    }, "d-issue-1"), d);
    expect(r.routes).toEqual(["hygiene"]);
    expect(sent[0]!.route).toBe("hygiene");
    expect(sent[0]!.ev).toMatchObject({
      kind: "issues.opened",
      issue: { number: 42, title: "bug: api: broken gate", body: "### Component\n\napi", labels: ["kind:platform"], author_id: 7, author_login: "alice", author_type: "User" },
    });
  });

  it("normalizes and fans out a PR event, deduplicating deliveries", async () => {
    const { d, sent } = deps();
    const r1 = await ingest(req("pull_request", pr), d);
    expect(r1.outcome).toBe("accepted");
    expect(r1.routes).toEqual(["hygiene", "jobs"]);
    expect(sent[0]!.ev.pr?.author_id).toBe(7);
    expect(sent[0]!.ev.kind).toBe("pull_request.opened");
    const r2 = await ingest(req("pull_request", pr), d);
    expect(r2.outcome).toBe("duplicate");
    expect(sent.length).toBe(2);
  });

  it("drops self-triggered bot label events", async () => {
    const { d, sent } = deps();
    const r = await ingest(req("pull_request", { ...pr, action: "labeled", sender: { id: 1, login: "shrincs-review-bot[bot]" } }), d);
    expect(r.outcome).toBe("ignored-bot-label");
    expect(sent.length).toBe(0);
  });

  it("routes pushes to the default branch only", async () => {
    const { d } = deps();
    const base = { repository: { full_name: "o/r", default_branch: "main" }, before: "a", after: "b" };
    expect((await ingest(req("push", { ...base, ref: "refs/heads/main" }, "p1"), d)).routes).toEqual(["api", "jobs"]);
    expect((await ingest(req("push", { ...base, ref: "refs/heads/other" }, "p2"), d)).outcome).toBe("ignored-event");
  });

  it("signs internal events over timestamp.delivery.body", () => {
    const h = signInternal("k", "1700000000", "d-9", "{}");
    const expected = createHmac("sha256", "k").update("1700000000.d-9.{}").digest("hex");
    expect(h["x-shrincs-signature-256"]).toBe(`sha256=${expected}`);
  });

  it("authenticates malformed JSON before parsing or writing and returns only the rejection outcome", async () => {
    const { d, store, sent } = deps();
    const h = makeHandler(d);
    const { headers } = req("pull_request", pr);
    const body = "{";
    expect(await h({ headers, body })).toEqual({ statusCode: 401, body: '{"outcome":"bad-signature"}' });
    headers["x-hub-signature-256"] = signGithub(secret, body);
    expect(await h({ headers, body })).toEqual({ statusCode: 400, body: '{"outcome":"bad-request"}' });
    expect(store.size).toBe(0);
    expect(sent).toEqual([]);
  });

  it("joins each send and lock release before propagating the original route failure", async () => {
    const { d } = deps();
    const failure = new Error("api unavailable");
    const steps: string[] = [];
    const h = makeHandler({
      ...d,
      dedup: {
        isDone: async () => false,
        acquire: async () => true,
        routeDone: async () => false,
        markRoute: async (_, route) => { steps.push(`marked ${route}`); },
        finish: async () => { steps.push("finished"); },
        release: async () => { await setImmediate(); steps.push("released"); },
      },
      send: async (route) => {
        steps.push(route);
        await setImmediate();
        if (route === "api") throw failure;
        steps.push(`sent ${route}`);
      },
    });
    await expect(h(req("pull_request", { ...pr, action: "closed" }))).rejects.toBe(failure);
    expect(steps).toEqual(["hygiene", "sent hygiene", "marked hygiene", "api", "released"]);
  });

  it("lambda handler lower-cases headers, decodes base64 and never echoes the body", async () => {
    const { d } = deps();
    const r = req("pull_request", pr, "d-77");
    const h = makeHandler(d);
    const out = await h({ headers: { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "d-77", "X-Hub-Signature-256": r.headers["x-hub-signature-256"] }, body: Buffer.from(r.body).toString("base64"), isBase64Encoded: true });
    expect(out.statusCode).toBe(202);
    expect(out.body).not.toContain("FND-000001");
  });

  it("attributes allowlisted broker-bot fork PR webhooks to head.repo.owner while rejecting third-party bots and preserving same-repo bot authors (SEC-31)", () => {
    const forkPayload = {
      action: "opened",
      repository: { full_name: "shrincs-review/shrincs.review", default_branch: "main" },
      sender: { id: 999, login: "shrincs-review-bot[bot]" },
      pull_request: {
        number: 50,
        title: "FND-000050 sec: x",
        state: "open",
        merged: false,
        user: { id: 999, login: "shrincs-review-bot[bot]", type: "Bot" },
        head: {
          sha: "b".repeat(40),
          ref: "t/TASK-000001/1/FND-000050",
          repo: { full_name: "alice/shrincs.review", owner: { id: 7, login: "alice" } },
        },
        base: { ref: "main" },
      },
    };
    const forkBot = normalize("pull_request", "d-bot-fork", forkPayload, { prBrokerBotUserIds: new Set([999]) });
    expect(forkBot.pr?.author_id).toBe(7);
    expect(forkBot.pr?.author_login).toBe("alice");

    // Non-allowlisted bot fails closed to pr.user rather than inheriting fork owner identity.
    const unallowlisted = normalize("pull_request", "d-bot-untrusted", forkPayload, { prBrokerBotUserIds: new Set([12345]) });
    expect(unallowlisted.pr?.author_id).toBe(999);
    expect(unallowlisted.pr?.author_login).toBe("shrincs-review-bot[bot]");

    const sameRepoBot = normalize("pull_request", "d-bot-same", {
      action: "opened",
      repository: { full_name: "shrincs-review/shrincs.review", default_branch: "main" },
      sender: { id: 888, login: "shrincs-review-orchestrator[bot]" },
      pull_request: {
        number: 51,
        title: "orchestrator sched: proposal",
        state: "open",
        merged: false,
        user: { id: 888, login: "shrincs-review-orchestrator[bot]", type: "Bot" },
        head: {
          sha: "c".repeat(40),
          ref: "orchestrator/sched/1",
          repo: { full_name: "shrincs-review/shrincs.review", owner: { id: 1, login: "shrincs-review" } },
        },
        base: { ref: "main" },
      },
    }, { prBrokerBotUserIds: new Set([999, 888]) });
    expect(sameRepoBot.pr?.author_id).toBe(888);
    expect(sameRepoBot.pr?.author_login).toBe("shrincs-review-orchestrator[bot]");
    expect(sameRepoBot.pr).not.toHaveProperty("updated_at");
  });

  it("rejects valid JSON payloads that are not non-null plain objects with 400 bad-request (SEC-31)", async () => {
    for (const body of ["null", "[]", "123", '"hello"', "true"]) {
      const { d, store, sent } = deps();
      const headers = {
        "x-github-event": "pull_request",
        "x-github-delivery": "d-non-obj",
        "x-hub-signature-256": signGithub(secret, body),
      };
      expect(await ingest({ headers, body }, d)).toEqual({ status: 400, outcome: "bad-request" });
      expect(store.size).toBe(0);
      expect(sent).toEqual([]);
    }
  });

  it("carries the PR's updated_at so the dispatcher can order pushes", () => {
    const ev = normalize("pull_request", "d-sync", {
      action: "synchronize",
      repository: { full_name: "shrincsnet/shrincs.review" },
      sender: { id: 7, login: "alice" },
      pull_request: { number: 52, state: "open", user: { id: 7, login: "alice" }, head: { sha: "d".repeat(40) }, base: { ref: "main" }, updated_at: "2026-12-10T11:05:00Z" },
    });
    expect(ev.pr?.updated_at).toBe("2026-12-10T11:05:00Z");
  });

  it("normalizes issue_comment, pull_request_review_comment, issues, discussion, and discussion_comment for spam-guard", async () => {
    const { d, sent } = deps();
    const repo = { full_name: "shrincsnet/shrincs.review", default_branch: "main" };

    const r1 = await ingest(req("issue_comment", {
      action: "edited",
      repository: repo,
      sender: { id: 90, login: "burner" },
      issue: { number: 77, user: { id: 10, login: "op" }, pull_request: { url: "https://api.github.com/repos/shrincsnet/shrincs.review/pulls/77" } },
      comment: { id: 1234, node_id: "IC_1234", body: "hello", author_association: "NONE", user: { id: 90, login: "burner", type: "User" } },
    }, "d-ic-1"), d);
    expect(r1.routes).toEqual(["hygiene"]);
    expect(sent[0]!.ev.issue_comment).toEqual({
      id: 1234,
      node_id: "IC_1234",
      body: "hello",
      author_id: 90,
      author_login: "burner",
      author_type: "User",
      author_association: "NONE",
      issue_number: 77,
      issue_author_id: 10,
      is_pr: true,
    });

    const r2 = await ingest(req("pull_request_review_comment", {
      action: "created",
      repository: repo,
      sender: { id: 91, login: "burner2" },
      pull_request: { number: 88, user: { id: 11, login: "author" } },
      comment: { id: 5678, node_id: "PRRC_5678", body: "review body", author_association: "NONE", user: { id: 91, login: "burner2", type: "User" } },
    }, "d-prrc-1"), d);
    expect(r2.routes).toEqual(["hygiene"]);
    expect(sent[1]!.ev.pull_request_review_comment).toEqual({
      id: 5678,
      node_id: "PRRC_5678",
      body: "review body",
      author_id: 91,
      author_login: "burner2",
      author_type: "User",
      author_association: "NONE",
      pr_number: 88,
      pr_author_id: 11,
    });

    const evIssue = normalize("issues", "d-iss-assoc", {
      action: "opened",
      repository: repo,
      sender: { id: 92, login: "newbie" },
      issue: { number: 99, title: "t", body: "b", labels: [], author_association: "NONE", user: { id: 92, login: "newbie", type: "User" } },
    });
    expect(evIssue.issue?.author_association).toBe("NONE");

    const evDisc = normalize("discussion", "d-disc-1", {
      action: "created",
      repository: repo,
      sender: { id: 93, login: "disc-op" },
      discussion: {
        number: 5,
        node_id: "D_5",
        title: "Disc title",
        body: "Disc body",
        author_association: "NONE",
        category: { slug: "general" },
        user: { id: 93, login: "disc-op", type: "User" },
      },
    });
    expect(evDisc.discussion).toMatchObject({
      number: 5,
      category: "general",
      node_id: "D_5",
      title: "Disc title",
      body: "Disc body",
      author_id: 93,
      author_login: "disc-op",
      author_type: "User",
      author_association: "NONE",
      comment_node_id: null,
    });

    const evDiscComment = normalize("discussion_comment", "d-dc-1", {
      action: "edited",
      repository: repo,
      sender: { id: 94, login: "disc-comm" },
      discussion: {
        number: 5,
        node_id: "D_5",
        title: "Disc title",
        body: "Disc body",
        author_association: "MEMBER",
        category: { slug: "general" },
        user: { id: 1, login: "maint", type: "User" },
      },
      comment: {
        node_id: "DC_55",
        body: "Edited comment",
        author_association: "NONE",
        user: { id: 94, login: "disc-comm", type: "User" },
      },
    });
    expect(evDiscComment.discussion).toMatchObject({
      number: 5,
      body: "Edited comment",
      comment_body: "Edited comment",
      comment_node_id: "DC_55",
      comment_author_id: 94,
      comment_author_login: "disc-comm",
      comment_author_type: "User",
      comment_author_association: "NONE",
      author_id: 1,
    });

    // Deleted comment events are ignored so spam-guard's own deletions never cause feedback invocations.
    const rDel = await ingest(req("issue_comment", {
      action: "deleted",
      repository: repo,
      sender: { id: 1, login: "shrincs-review-bot[bot]" },
      issue: { number: 77, user: { id: 10, login: "op" } },
      comment: { id: 1234, node_id: "IC_1234", body: "gone", author_association: "NONE", user: { id: 90, login: "burner", type: "User" } },
    }, "d-ic-del"), d);
    expect(rDel.outcome).toBe("ignored-event");
  });

  it("tightens the pure route table for noisy check/workflow/issue events", () => {
    const recordPr = { name: "record-pr", conclusion: "failure", app: { slug: "github-actions" }, pull_requests: [{ number: 12 }] };
    expect(routesFor("check_run", "completed", { check_run: recordPr })).toEqual(["hygiene"]);
    expect(routesFor("check_run", "completed", { check_run: { ...recordPr, pull_requests: [] } })).toEqual([]);
    expect(routesFor("check_run", "completed", { check_run: { ...recordPr, conclusion: "success" } })).toEqual([]);
    expect(routesFor("check_run", "completed", { check_run: { ...recordPr, app: { slug: "other" } } })).toEqual([]);
    expect(routesFor("check_run", "created", { check_run: recordPr })).toEqual([]);
    expect(routesFor("check_suite", "completed", {})).toEqual([]);
    expect(routesFor("workflow_run", "completed", {})).toEqual([]);
    expect(routesFor("issues", "opened", {})).toEqual(["hygiene"]);
    expect(routesFor("issues", "edited", {})).toEqual(["hygiene"]);
    expect(routesFor("issues", "reopened", {})).toEqual(["hygiene"]);
    expect(routesFor("issues", "labeled", {})).toEqual([]);
    expect(routesFor("discussion", "created", {})).toEqual(["hygiene"]);
    expect(routesFor("discussion", "edited", {})).toEqual(["hygiene"]);
    expect(routesFor("discussion", "deleted", {})).toEqual([]);
    expect(routesFor("discussion_comment", "created", {})).toEqual(["hygiene"]);
    expect(routesFor("discussion_comment", "edited", {})).toEqual(["hygiene"]);
    expect(routesFor("discussion_comment", "deleted", {})).toEqual([]);
    expect(routesFor("pull_request", "opened", pr)).toEqual(["hygiene", "jobs"]);
    expect(routesFor("pull_request", "closed", pr)).toEqual(["hygiene", "api"]);
    expect(routesFor("pull_request", "converted_to_draft", pr)).toEqual([]);
    expect(routesFor("pull_request_review", "submitted", { review: { state: "commented" } })).toEqual(["hygiene"]);
    expect(routesFor("pull_request_review", "submitted", { review: { state: "approved" } })).toEqual(["hygiene"]);
    expect(routesFor("pull_request_review", "dismissed", {})).toEqual(["hygiene"]);
    expect(routesFor("pull_request_review", "edited", {})).toEqual(["hygiene"]);
    expect(routesFor("pull_request_review", "unknown", {})).toEqual([]);
    const cfg = { siteWorkflowPath: ".github/workflows/site.yml", platformRepo: "o/r" };
    const wf = { repository: { full_name: "o/r" }, workflow_run: { event: "merge_group", path: ".github/workflows/ci.yml" } };
    expect(sideRoutesFor("workflow_run", "completed", wf, cfg)).toEqual([]);
    expect(sideRoutesFor("workflow_run", "completed", wf, { ...cfg, verifyMergeGroupCi: true })).toEqual(["hygiene"]);
    expect(sideRoutesFor("workflow_run", "in_progress", wf, { ...cfg, verifyMergeGroupCi: true })).toEqual(["hygiene"]);
    expect(sideRoutesFor("workflow_run", "requested", wf, { ...cfg, verifyMergeGroupCi: true })).toEqual([]);
    expect(sideRoutesFor("workflow_run", "completed", { ...wf, workflow_run: { event: "merge_group", path: ".github/workflows/other.yml" } }, { ...cfg, verifyMergeGroupCi: true })).toEqual([]);
    expect(sideRoutesFor("workflow_run", "completed", { ...wf, workflow_run: { event: "push" } }, { ...cfg, verifyMergeGroupCi: true })).toEqual([]);
    expect(sideRoutesFor("pull_request_review", "submitted", { review: { state: "commented" } }, { ...cfg, train: true })).toEqual([]);
    expect(sideRoutesFor("pull_request_review", "edited", { review: { state: "commented" } }, { ...cfg, train: true })).toEqual([]);
  });

  it("returns ignored-event before any audit, dedup or send work when no route remains", async () => {
    let s3Calls = 0;
    let sends = 0;
    const d = {
      webhookSecret: secret,
      putIfAbsent: async () => { s3Calls++; return true; },
      send: async () => { sends++; },
      dedup: {
        isDone: async () => { s3Calls++; return false; },
        acquire: async () => { s3Calls++; return true; },
        release: async () => { s3Calls++; },
        routeDone: async () => { s3Calls++; return false; },
        markRoute: async () => { s3Calls++; },
        finish: async () => { s3Calls++; },
      },
      sideRoutes: { siteWorkflowPath: ".github/workflows/site.yml", platformRepo: "shrincs-review/shrincs.review" },
      disabledRoutes: new Set<Route>(["jobs"]),
    };
    const ignored = [
      req("check_run", { action: "created", repository: { full_name: "shrincs-review/shrincs.review" }, check_run: { name: "ci" } }, "ign-1"),
      req("check_run", { action: "completed", repository: { full_name: "shrincs-review/shrincs.review" }, check_run: { name: "record-pr", conclusion: "skipped", app: { slug: "github-actions" }, pull_requests: [{ number: 1 }] } }, "ign-2"),
      req("check_run", { action: "completed", repository: { full_name: "shrincs-review/shrincs.review" }, check_run: { name: "ci", conclusion: "success", app: { slug: "github-actions" }, pull_requests: [{ number: 1 }] } }, "ign-3"),
      req("check_suite", { action: "completed", repository: { full_name: "shrincs-review/shrincs.review" }, check_suite: { conclusion: "success", app: { slug: "shrincs-review-bot" }, head_branch: "main" } }, "ign-4"),
      req("workflow_run", { action: "completed", repository: { full_name: "shrincs-review/shrincs.review" }, workflow_run: { path: ".github/workflows/ci.yml", event: "pull_request", head_branch: "feature", conclusion: "success" } }, "ign-5"),
      req("push", { repository: { full_name: "shrincs-review/shrincs.review", default_branch: "main" }, ref: "refs/heads/other" }, "ign-6"),
    ];
    for (const r of ignored) expect(await ingest(r, d)).toEqual({ status: 202, outcome: "ignored-event" });
    expect(s3Calls).toBe(0);
    expect(sends).toBe(0);
    expect(await ingest(req("pull_request_review", { action: "submitted", repository: { full_name: "shrincs-review/shrincs.review" }, sender: { id: 1, login: "shrincs-review-bot[bot]" }, review: { state: "commented" } }, "ign-7"), d)).toEqual({ status: 202, outcome: "ignored-bot-review" });
    expect(s3Calls).toBe(0);
    expect(sends).toBe(0);
  });
});
