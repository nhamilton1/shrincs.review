import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ingest, sideRoutesFor, signGithub, signInternal, verifyGithubSignature, type NormalizedEvent, type Route } from "../webhook-ingest/core.ts";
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

  it("normalizes and fans out a PR event, deduplicating deliveries", async () => {
    const { d, sent } = deps();
    const r1 = await ingest(req("pull_request", pr), d);
    expect(r1.outcome).toBe("accepted");
    expect(r1.routes).toEqual(["hygiene", "api", "jobs"]);
    expect(sent[0]!.ev.pr?.author_id).toBe(7);
    expect(sent[0]!.ev.kind).toBe("pull_request.opened");
    const r2 = await ingest(req("pull_request", pr), d);
    expect(r2.outcome).toBe("duplicate");
    expect(sent.length).toBe(3);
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

  // ADR 0036: hygiene completes `shrincs-gate` on a merge group from these two events.
  it("routes a finished ci-merge-group job and a finished merge_group run to hygiene only", async () => {
    const { d, sent } = deps();
    const repository = { full_name: "shrincs-review/shrincs.review", default_branch: "main" };
    const sha = "e".repeat(40);
    const branch = `gh-readonly-queue/main/pr-12-${"a".repeat(40)}`;
    const check = { action: "completed", repository, sender: { id: 1, login: "github-actions[bot]" }, check_run: { name: "ci-merge-group", head_sha: sha, status: "completed", conclusion: "success", app: { id: 15368, slug: "github-actions" }, pull_requests: [] } };
    const run = { action: "completed", repository, sender: { id: 1, login: "github-actions[bot]" }, workflow_run: { id: 77, path: ".github/workflows/ci.yml", head_branch: branch, head_sha: sha, event: "merge_group", status: "completed", conclusion: "success" } };
    expect((await ingest(req("check_run", check, "c-1"), d)).routes).toEqual(["hygiene"]);
    expect((await ingest(req("workflow_run", run, "w-1"), d)).routes).toEqual(["hygiene"]);
    expect(sent.map((x) => x.route)).toEqual(["hygiene", "hygiene"]);
    const side = { siteWorkflowPath: ".github/workflows/site.yml", platformRepo: repository.full_name };
    expect([sideRoutesFor("check_run", "completed", check, side), sideRoutesFor("workflow_run", "completed", run, side)]).toEqual([[], []]);
    expect(sent[0]!.ev).toMatchObject({ kind: "check_run.completed", check: { name: "ci-merge-group", app_slug: "github-actions", conclusion: "success", head_sha: sha } });
    expect(sent[1]!.ev).toMatchObject({ kind: "workflow_run.completed", workflow_run: { event: "merge_group", head_sha: sha, head_branch: branch, conclusion: "success" } });
  });

  it("signs internal events over timestamp.delivery.body", () => {
    const h = signInternal("k", "1700000000", "d-9", "{}");
    const expected = createHmac("sha256", "k").update("1700000000.d-9.{}").digest("hex");
    expect(h["x-shrincs-signature-256"]).toBe(`sha256=${expected}`);
  });

  it("lambda handler lower-cases headers, decodes base64 and never echoes the body", async () => {
    const { d } = deps();
    const r = req("pull_request", pr, "d-77");
    const h = makeHandler(d);
    const out = await h({ headers: { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "d-77", "X-Hub-Signature-256": r.headers["x-hub-signature-256"] }, body: Buffer.from(r.body).toString("base64"), isBase64Encoded: true });
    expect(out.statusCode).toBe(202);
    expect(out.body).not.toContain("FND-000001");
  });
});
