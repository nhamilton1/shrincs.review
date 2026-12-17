import { describe, expect, it, vi } from "vitest";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { HeadTrees, TrustedConfigLoader } from "../hygiene/adapters.ts";
import { configFromEnv, makeHygieneHandler } from "../hygiene/main.ts";
import { requireNativeQueueCi } from "../hygiene/queue-gate.ts";
import { StaticTokenSource } from "../lib/broker-client.ts";
import { FakeInvoker, StaticSecrets, fakeFetch, jsonResponse } from "../lib/fakes.ts";
import { GitHubClient } from "../lib/github.ts";

const repo = "shrincsnet/shrincs.review";
const env = {
  CONTENT_REPO: repo, TASK_API_BASE: "https://staging.shrincs.test", INTERNAL_HMAC_SECRET_ARN: "arn:hmac",
  BROKER_FUNCTION_NAME: "broker-hygiene", AWS_REGION: "us-east-1",
};
const rulesPath = `/repos/${repo}/rules/branches/main`;
const tokens = new StaticTokenSource("ghs_hygiene");
const request = {
  kind: "merge_group.checks_requested", delivery: "d-group", repo, sender: { id: null, login: null },
  merge_group: { head_sha: "a".repeat(40), head_ref: `refs/heads/gh-readonly-queue/main/pr-5-${"f".repeat(40)}` },
};
const rule = (context: string, integration_id: number | null) => ({
  type: "required_status_checks", parameters: { required_status_checks: [{ context, integration_id }] },
});

describe("merge queue CI configuration", () => {
  it.each([
    { flag: "TRUE", error: "hygiene: invalid VERIFY_MERGE_GROUP_CI" },
    { flag: "true", error: "hygiene: missing QUEUE_CI_BUCKET" },
  ])("rejects VERIFY_MERGE_GROUP_CI=$flag without a bucket at startup", ({ flag, error }) => {
    const cfg = configFromEnv({ ...env, VERIFY_MERGE_GROUP_CI: flag });
    expect(() => makeHygieneHandler(cfg, { invoker: new FakeInvoker(), secrets: new StaticSecrets({}) })).toThrow(error);
  });
});

describe("native merge queue CI with verification disabled", () => {
  it.each([
    { name: "missing rule", rules: [] },
    { name: "null integration ID", rules: [rule("ci-merge-group", null)] },
    { name: "wrong app", rules: [rule("ci-merge-group", 6153614)] },
    { name: "wrong context", rules: [rule("ci", 15368)] },
    { name: "rules unavailable", rules: null },
  ])("rejects before policy lookup or check writes: $name", async ({ rules }) => {
    const fetch = fakeFetch(() => rules ? jsonResponse(rules) : jsonResponse({ message: "Not Found" }, 404));
    const h = makeHygieneHandler(configFromEnv(env), {
      tokens, invoker: new FakeInvoker(), secrets: new StaticSecrets({}), fetch, sleep: async () => {},
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
    });
    await expect(h(request)).rejects.toThrow(rules ? /native ci-merge-group requirement missing/ : /404/);
    expect(fetch.requests.map(r => [r.method, r.url.pathname])).toEqual([["GET", rulesPath]]);
  });

  it("checks the configured non-default repository before dispatch", async () => {
    const contentRepo = "shrincsnet/staging";
    const fetch = fakeFetch(() => jsonResponse([]));
    const h = makeHygieneHandler(configFromEnv({ ...env, CONTENT_REPO: contentRepo }), {
      tokens, invoker: new FakeInvoker(), secrets: new StaticSecrets({}), fetch,
    });
    await expect(h({ ...request, repo: contentRepo })).rejects.toThrow("native ci-merge-group requirement missing");
    expect(fetch.requests.map(r => [r.method, r.url.pathname])).toEqual([["GET", `/repos/${contentRepo}/rules/branches/main`]]);
  });

  it("publishes exactly one successful legacy merge-group check after the native guard passes", async () => {
    const root = new URL("../../..", import.meta.url).pathname;
    const head = "b".repeat(40);
    const fetch = fakeFetch(({ url, method }) => {
      const path = url.pathname.replace(`/repos/${repo}`, "");
      if (url.pathname === rulesPath) return jsonResponse([rule("ci-merge-group", 15368)]);
      if (path === "/pulls/5") return jsonResponse({
        number: 5, state: "open", title: "FND-000005 docs: explainer wording about tree height",
        body: "## Record\n\n```\ntask: TASK-000001\nlease: 5\nfinding: FND-000005\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n",
        user: { id: 42, login: "alice" }, changed_files: 1, head: { sha: head, ref: "t/TASK-000001/5/FND-000005" },
      });
      if (path === "/pulls/5/commits") return jsonResponse([{ sha: head, commit: {
        message: "FND-000005 docs: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n",
      } }]);
      if (path === "/pulls/5/files") return jsonResponse([{ filename: "findings/FND-000005/finding.md", status: "added" }]);
      if (path === "/pulls/5/reviews") return jsonResponse([]);
      if (path === "/internal/leases/verify") return jsonResponse({
        lease: "5", valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000005"],
      });
      if (path === "/internal/people" || path === "/api/v1/snapshot") return jsonResponse({ people: [{ id: 42, login: "alice", tier: "T1" }] });
      if (path === "/check-runs" && method === "POST") return jsonResponse({ id: 1 }, 201);
      return undefined;
    });
    const h = makeHygieneHandler(configFromEnv({ ...env, VERIFY_MERGE_GROUP_CI: "false" }), {
      tokens, invoker: new FakeInvoker(), secrets: new StaticSecrets({ "arn:hmac": "hmac-test" }), fetch, sleep: async () => {},
    });
    const trusted = vi.spyOn(TrustedConfigLoader.prototype, "load").mockResolvedValue({
      sha: "f".repeat(40), policy: loadPolicy(root), governance: loadGovernance(root),
    });
    const tree = vi.spyOn(HeadTrees.prototype, "root").mockResolvedValue(`${root}/tests/fixtures/content`);
    const validation = vi.spyOn(HeadTrees.prototype, "loadValidationRepo").mockImplementation(async (_, issues, cache) =>
      loadRepo(`${root}/tests/fixtures/content`, issues, cache));
    const prepare = vi.spyOn(HeadTrees.prototype, "prepareHead").mockResolvedValue(undefined);
    try {
      await expect(h(request)).resolves.toMatchObject({ evaluated: [5] });
      expect(fetch.requests[0]?.url.pathname).toBe(rulesPath);
      expect(fetch.requests.some(r => r.url.pathname.includes("/actions/"))).toBe(false);
      const checks = fetch.requests.filter(r => r.url.pathname === `/repos/${repo}/check-runs`);
      expect(checks).toHaveLength(1);
      expect(checks[0]!.method).toBe("POST");
      expect(JSON.parse(checks[0]!.body)).toMatchObject({
        external_id: "merge-group", head_sha: request.merge_group.head_sha, status: "completed", conclusion: "success",
      });
    } finally {
      prepare.mockRestore();
      validation.mockRestore();
      tree.mockRestore();
      trusted.mockRestore();
    }
  });

  it("accepts the GitHub Actions requirement among other public branch rules", async () => {
    const fetch = fakeFetch(() => jsonResponse([{ type: "merge_queue" }, rule("ci-merge-group", 15368)]));
    await requireNativeQueueCi(new GitHubClient({ repo, tokens, fetch }));
    expect(fetch.requests.map(r => r.url.pathname)).toEqual([rulesPath]);
  });
});

describe("check events", () => {
  it.each(["check_run.created", "check_run.completed", "check_suite.requested", "check_suite.completed"])(
    "drops %s before any GitHub call", async (kind) => {
      const fetch = fakeFetch(() => jsonResponse({}));
      const h = makeHygieneHandler(configFromEnv(env), {
        tokens, invoker: new FakeInvoker(), secrets: new StaticSecrets({}), fetch, sleep: async () => {},
        logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
      });
      const res = await h({ kind, delivery: "d-check", repo, sender: { id: null, login: null } });
      expect(res).toMatchObject({ evaluated: [], skipped: "check-event" });
      expect(fetch.requests).toEqual([]);
    });
});
