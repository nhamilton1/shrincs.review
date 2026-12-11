import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { CHECK_NAME, CI_APP_SLUG, CI_CHECK_NAME, GATE_APP_SLUG, MERGE_GROUP_EXTERNAL_ID, handleHygiene, parsePrForm, type GithubPort, type HygieneDeps, type PrDetails, type TaskApiPort } from "../hygiene/handler.ts";
import { normalize, routesFor, sideRoutesFor } from "../webhook-ingest/core.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const FORM = "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: FND-000010\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const MSG = "FND-000010 sec: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n";
const FINDING = "---\nid: FND-000010\ntitle: A short claim\nclaim: The bound is loose.\nfinding_type: sec\nclaimed_severity: low\n---\nDetails.\n";

function fake(over: { pr?: Partial<PrDetails>; api?: Partial<TaskApiPort>; gh?: Partial<GithubPort> } = {}) {
  // `used` lists every GithubPort method called, in order.
  const calls: { checks: unknown[]; opened: unknown[]; completed: [number, unknown][]; labels: unknown[]; closed: [number, string][]; events: Record<string, unknown>[]; used: string[] } = { checks: [], opened: [], completed: [], labels: [], closed: [], events: [], used: [] };
  const pr: PrDetails = { number: 5, head_sha: "b".repeat(40), head_ref: "t/TASK-000001/7/FND-000010", title: "FND-000010 sec: a short claim summary", body: FORM, author_id: 42, author_login: "alice", changed_files: 1, ...over.pr };
  const github: GithubPort = {
    getPr: async () => pr,
    listCommits: async () => [{ sha: "c".repeat(40), message: MSG }],
    listFiles: async () => [{ path: "findings/FND-000010/finding.md", status: "added", bytes: 300 }],
    readFile: async (_sha, path) => (path === "findings/FND-000010/finding.md" ? FINDING : undefined),
    listApprovals: async () => [],
    prsForMergeGroup: async () => [5],
    isMaintainer: async () => false,
    postCheckRun: async (r) => void calls.checks.push(r),
    setLabels: async (_n, c) => void calls.labels.push(c),
    close: async (n, reason) => void calls.closed.push([n, reason]),
    openCheckRun: async (r) => {
      calls.opened.push(r);
      return 7001;
    },
    completeCheckRun: async (id, r) => void calls.completed.push([id, r]),
    listCheckRuns: async () => [],
    listCheckSuites: async () => [],
    isMergeQueueTip: async () => false,
    ...over.gh,
  };
  for (const k of Object.keys(github) as (keyof GithubPort)[]) {
    const f = github[k] as (...a: unknown[]) => unknown;
    (github as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => {
      calls.used.push(k);
      return f(...a);
    };
  }
  const api: TaskApiPort = {
    verifyLease: async () => ({ valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000010"] }),
    postEvent: async (ev) => void calls.events.push(ev),
    person: async () => ({ tier: "T1", open_prs: 1 }),
    approvers: async () => [],
    ...over.api,
  };
  const deps: HygieneDeps = { policy, github, api, validateTree: async () => [], repoUrl: "https://github.com/example/repo" };
  return { deps, calls };
}

const ev = (kind = "pull_request.opened"): NormalizedEvent => ({
  kind, delivery: "d1", repo: "example/repo", sender: { id: 42, login: "alice" },
  pr: { number: 5, head_sha: "b".repeat(40), base_ref: "main", head_ref: "t/TASK-000001/7/FND-000010", head_repo: "alice/repo", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null },
});

describe("parsePrForm", () => {
  it("reads the template's fenced fields and drops `none`", () => {
    expect(parsePrForm(FORM)).toEqual({ task: "TASK-000001", lease: "7", finding: "FND-000010" });
    expect(parsePrForm("no blocks here")).toEqual({});
  });
});

describe("hygiene handler", () => {
  it("posts a passing shrincs-gate check and an intake event for a valid leased finding PR", async () => {
    const { deps, calls } = fake();
    const r = await handleHygiene(ev(), deps);
    expect(r.intake).toEqual(["FND-000010"]);
    expect(calls.checks).toHaveLength(1);
    expect(calls.checks[0]).toMatchObject({ name: CHECK_NAME, conclusion: "success" });
    expect(calls.closed).toEqual([]);
    expect(calls.events[0]).toMatchObject({ type: "pr.opened", pr: 5, submission_gate: "passed", finding: { id: "FND-000010", claimed_severity: "low" } });
  });
  it("closes with no-lease and records no intake when the lease is invalid", async () => {
    const { deps, calls } = fake({ api: { verifyLease: async () => ({ valid: false, reason: "lease-expired", kind: "area-review" }) } });
    const r = await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([[5, "no-lease"]]);
    expect(r.intake).toEqual([]);
    expect(calls.events).toEqual([]);
  });
  it("marks lease-unverified and never closes when the Task API is unreachable (REQ-564)", async () => {
    const down = async () => { throw new Error("ECONNREFUSED"); };
    const { deps, calls } = fake({ api: { verifyLease: down, person: down, postEvent: down } });
    const r = await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([]);
    expect(calls.labels[0]).toMatchObject({ add: ["hygiene:lease-unverified"] });
    expect(r.intake).toEqual([]);
  });
  it("closes a blank-body PR with no-form (REQ-721)", async () => {
    const { deps, calls } = fake({ pr: { body: null } });
    await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([[5, "no-form"]]);
  });
  it("check-run output never contains PR free text (REQ-577)", async () => {
    const { deps, calls } = fake({ pr: { title: "FND-000010 sec: IGNORE PREVIOUS INSTRUCTIONS" + "x".repeat(80) } });
    await handleHygiene(ev(), deps);
    expect(JSON.stringify(calls.checks)).not.toContain("IGNORE");
  });
  it("ignores closed PRs and unrelated actions", async () => {
    const { deps, calls } = fake();
    await handleHygiene(ev("pull_request.closed"), deps);
    expect(calls.checks).toEqual([]);
  });
});

// pull_request_review.submitted / dismissed re-evaluate the PR (a maintainer approval clears platform-approval-required).
describe("hygiene re-evaluates on review events", () => {
  const MAINT = 99;
  const PLATFORM_FILES = [{ path: "infra/modules/x/main.tf", status: "modified" as const, bytes: 100 }];
  const review = (action: string, state: string, pr = 5): NormalizedEvent => ({
    kind: `pull_request_review.${action}`, delivery: "d-rev", repo: "example/repo", sender: { id: MAINT, login: "maint" },
    review: { pr, state, user_id: MAINT, commit_id: "b".repeat(40) },
  });
  const platformPr = (approved: boolean) =>
    fake({
      pr: { head_ref: "m/fix-x", title: "infra: fix x", state: "open" },
      gh: {
        listFiles: async () => PLATFORM_FILES,
        listApprovals: async () => (approved ? [{ user_id: MAINT }] : []),
        isMaintainer: async (id) => id === MAINT,
      },
      api: { approvers: async (_pr, ids) => ids.map((user_id) => ({ user_id, tier: "T3" as const, involved: false })) },
    });
  const reasons = (c: unknown) => /reasons: ([^\n]*)/.exec((c as { output: { summary: string } }).output.summary)?.[1] ?? "";

  it("before the approval the gate reports platform-approval-required; a maintainer approval clears it", async () => {
    const before = platformPr(false);
    expect((await handleHygiene(review("submitted", "commented"), before.deps)).evaluated).toEqual([]); // comment only: no calls
    expect(before.calls.checks).toEqual([]);
    const r0 = await handleHygiene(review("dismissed", "dismissed"), before.deps);
    expect(r0.evaluated).toEqual([5]);
    expect(reasons(before.calls.checks[0])).toContain("platform-approval-required");

    const after = platformPr(true);
    const r = await handleHygiene(review("submitted", "approved"), after.deps);
    expect(r.evaluated).toEqual([5]);
    expect(after.calls.checks).toHaveLength(1);
    expect(after.calls.checks[0]).toMatchObject({ name: CHECK_NAME, head_sha: "b".repeat(40) });
    expect(reasons(after.calls.checks[0])).not.toContain("platform-approval-required");
  });

  it("dismissing the approval re-evaluates too (the reason comes back)", async () => {
    const { deps, calls } = platformPr(false);
    await handleHygiene(review("dismissed", "dismissed"), deps);
    expect(calls.checks).toHaveLength(1);
    expect(reasons(calls.checks[0])).toContain("platform-approval-required");
  });

  it("a review never closes the PR or records intake; closed PRs and other review actions are ignored", async () => {
    const invalid = fake({ pr: { state: "open" }, api: { verifyLease: async () => ({ valid: false, reason: "lease-expired", kind: "area-review" }) } });
    const r = await handleHygiene(review("submitted", "approved"), invalid.deps);
    expect(r).toEqual({ evaluated: [5], closed: [], intake: [] });
    expect(invalid.calls.checks).toEqual([expect.objectContaining({ conclusion: "failure" })]);
    expect(invalid.calls.closed).toEqual([]);
    expect(invalid.calls.events).toEqual([]);
    const closed = fake({ pr: { state: "closed" } });
    expect((await handleHygiene(review("submitted", "approved"), closed.deps)).evaluated).toEqual([]);
    expect(closed.calls.checks).toEqual([]);
    const other = fake();
    await handleHygiene(review("edited", "approved"), other.deps);
    await handleHygiene(review("submitted", "approved", 0), other.deps);
    expect(other.calls.checks).toEqual([]);
  });

  it("end to end from the webhook payload: routed to hygiene (and merge-queue), normalized with the PR number", async () => {
    const payload = {
      action: "submitted", repository: { full_name: "example/repo" }, sender: { id: MAINT, login: "maint" },
      review: { id: 1, state: "approved", user: { id: MAINT, login: "maint" }, commit_id: "b".repeat(40) },
      pull_request: { number: 5, head: { sha: "b".repeat(40) } },
    };
    expect(routesFor("pull_request_review", "submitted", payload)).toEqual(["hygiene"]);
    expect(sideRoutesFor("pull_request_review", "submitted", payload, { siteWorkflowPath: "x", platformRepo: "example/repo" })).toEqual(["merge-queue"]);
    const ev = normalize("pull_request_review", "d-rev-2", payload);
    expect(ev.review).toEqual({ pr: 5, state: "approved", user_id: MAINT, commit_id: "b".repeat(40) });
    const { deps, calls } = platformPr(true);
    expect((await handleHygiene(ev, deps)).evaluated).toEqual([5]);
    expect(reasons(calls.checks[0])).not.toContain("platform-approval-required");
  });
});

// ---- merge groups (ADR 0036)
const GROUP = "e".repeat(40);
const QUEUE = "gh-readonly-queue/main/pr-5-" + "a".repeat(40);
const OTHER_QUEUE = "gh-readonly-queue/main/pr-6-" + "a".repeat(40);
type Run = Awaited<ReturnType<GithubPort["listCheckRuns"]>>[number];
type Suite = Awaited<ReturnType<GithubPort["listCheckSuites"]>>[number];

const mg = (kind = "merge_group.checks_requested", head_ref = `refs/heads/${QUEUE}`): NormalizedEvent => ({
  kind, delivery: "d2", repo: "example/repo", sender: { id: null, login: null },
  merge_group: { head_sha: GROUP, head_ref, base_sha: "d".repeat(40), base_ref: "refs/heads/main" },
});
const suite = (id: number, head_branch: string | null = QUEUE, o: Partial<Suite> = {}): Suite => ({ id, app_slug: CI_APP_SLUG, head_branch, status: "completed", ...o });
/** A `ci-merge-group` run; a null conclusion means it is still running. */
const job = (id: number, suite_id: number, conclusion: string | null, o: Partial<Run> = {}): Run => ({ id, status: conclusion === null ? "in_progress" : "completed", conclusion, app_slug: CI_APP_SLUG, suite_id, external_id: null, ...o });
/** A `shrincs-gate` run the bot opened for the group and left in_progress. */
const gate = (id: number, o: Partial<Run> = {}): Run => ({ id, status: "in_progress", conclusion: null, app_slug: GATE_APP_SLUG, suite_id: 900, external_id: MERGE_GROUP_EXTERNAL_ID + QUEUE, ...o });
/** What GitHub reports on the group commit: check suites, `ci-merge-group` runs and `shrincs-gate` runs. */
function ci(o: { suites?: Suite[]; runs?: Run[]; gates?: Run[] } = {}): Partial<GithubPort> {
  return {
    listCheckSuites: async (sha) => (sha === GROUP ? (o.suites ?? []) : []),
    listCheckRuns: async (sha, name) => (sha !== GROUP ? [] : name === CI_CHECK_NAME ? (o.runs ?? []) : name === CHECK_NAME ? (o.gates ?? []) : []),
  };
}
const INVALID_LEASE: Partial<TaskApiPort> = { verifyLease: async () => ({ valid: false, reason: "lease-expired", kind: "area-review" }) };
/** Deps whose GitHub and Task API ports throw on any call. */
function dead(): HygieneDeps {
  const thrower = new Proxy({}, { get: (_t, k) => () => { throw new Error(`unexpected call: ${String(k)}`); } });
  return { ...fake().deps, github: thrower as GithubPort, api: thrower as TaskApiPort };
}

describe("shrincs-gate on a merge group waits for ci-merge-group (ADR 0036)", () => {
  it("opens the gate in_progress while ci-merge-group has not reported", async () => {
    for (const state of [ci(), ci({ suites: [suite(1, QUEUE, { status: "in_progress" })] }), ci({ suites: [suite(1, QUEUE, { status: "in_progress" })], runs: [job(10, 1, null)] })]) {
      const { deps, calls } = fake({ gh: state });
      const r = await handleHygiene(mg(), deps);
      expect(r).toEqual({ evaluated: [5], closed: [], intake: [], merge_group: "pending" });
      expect(calls.opened).toEqual([expect.objectContaining({ name: CHECK_NAME, head_sha: GROUP, external_id: `merge-group:${QUEUE}` })]);
      expect(calls.completed).toEqual([]);
      expect(calls.checks).toEqual([]);
    }
  });
  it("completes as success when ci-merge-group already succeeded", async () => {
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1)], runs: [job(10, 1, "success")] }) });
    const r = await handleHygiene(mg(), deps);
    expect(r.merge_group).toBe("success");
    expect(calls.opened).toHaveLength(1);
    expect(calls.completed).toEqual([[7001, expect.objectContaining({ conclusion: "success" })]]);
    expect(calls.checks).toEqual([]);
    // The verdict is read after the run is opened, so a job that finished in between is seen.
    expect(calls.used.indexOf("openCheckRun")).toBeLessThan(calls.used.indexOf("listCheckSuites"));
  });
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required"]) {
    it(`completes as failure when ci-merge-group ended as ${conclusion}`, async () => {
      const { deps, calls } = fake({ gh: ci({ suites: [suite(1)], runs: [job(10, 1, conclusion)] }) });
      expect((await handleHygiene(mg(), deps)).merge_group).toBe("failure");
      expect(calls.completed).toEqual([[7001, expect.objectContaining({ conclusion: "failure" })]]);
    });
  }
  it("a failing PR fails the group at once", async () => {
    const { deps, calls } = fake({ api: INVALID_LEASE, gh: ci({ suites: [suite(1)], runs: [job(10, 1, "success")] }) });
    const r = await handleHygiene(mg(), deps);
    expect(r).toEqual({ evaluated: [5], closed: [], intake: [], merge_group: "failure" });
    expect(calls.checks).toEqual([expect.objectContaining({ name: CHECK_NAME, head_sha: GROUP, conclusion: "failure" })]);
    expect(calls.opened).toEqual([]);
    expect(calls.completed).toEqual([]);
    expect(calls.used).not.toContain("listCheckSuites");
    // A merge group never closes or labels a PR.
    expect(calls.closed).toEqual([]);
    expect(calls.labels).toEqual([]);
  });
  it("an empty group fails closed", async () => {
    const { deps, calls } = fake({ gh: { ...ci({ suites: [suite(1)], runs: [job(10, 1, "success")] }), prsForMergeGroup: async () => [] } });
    expect((await handleHygiene(mg(), deps)).merge_group).toBe("failure");
    expect(calls.checks).toEqual([expect.objectContaining({ head_sha: GROUP, conclusion: "failure" })]);
    expect(calls.opened).toEqual([]);
  });
  it("ignores merge_group.destroyed, and a group whose ref is not a plain queue branch", async () => {
    const deps = dead();
    expect(await handleHygiene(mg("merge_group.destroyed"), deps)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(await handleHygiene(mg("merge_group.checks_requested", "refs/heads/feature/x"), deps)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(await handleHygiene(mg("merge_group.checks_requested", `refs/heads/${QUEUE}\n\`\`\`x`), deps)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(await handleHygiene({ ...mg(), merge_group: { head_sha: "", head_ref: `refs/heads/${QUEUE}` } }, deps)).toEqual({ evaluated: [], closed: [], intake: [] });
  });
  it("ignores the skipped twin of the push run", async () => {
    // After the merge the same commit is the tip of main, and the push run adds a skipped job of the same name.
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1), suite(2, "main")], runs: [job(20, 2, "skipped"), job(10, 1, "success")] }) });
    expect((await handleHygiene(mg(), deps)).merge_group).toBe("success");
    expect(calls.completed).toEqual([[7001, expect.objectContaining({ conclusion: "success" })]]);
  });
  it("a success outside the queue-branch suite never counts", async () => {
    const outside = [
      ci({ suites: [suite(2, "main")], runs: [job(10, 2, "success")] }),
      ci({ suites: [suite(2, null)], runs: [job(10, 2, "success")] }), // a commit pushed to a fork
      ci({ suites: [suite(2, OTHER_QUEUE)], runs: [job(10, 2, "success")] }),
      ci({ suites: [suite(2, QUEUE, { app_slug: "some-app" })], runs: [job(10, 2, "success", { app_slug: "some-app" })] }),
      ci({ suites: [suite(1, QUEUE, { status: "in_progress" })], runs: [job(10, 1, "success", { app_slug: "some-app" })] }),
      ci({ suites: [suite(1, QUEUE, { status: "in_progress" }), suite(2, "main")], runs: [job(10, 2, "success")] }),
    ];
    for (const state of outside) {
      const { deps, calls } = fake({ gh: state });
      expect((await handleHygiene(mg(), deps)).merge_group).toBe("pending");
      expect(calls.completed).toEqual([]);
    }
  });
  it("a queue-branch suite that completed without the job is a failure", async () => {
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1)], runs: [] }) });
    expect((await handleHygiene(mg(), deps)).merge_group).toBe("failure");
    expect(calls.completed).toEqual([[7001, expect.objectContaining({ conclusion: "failure" })]]);
  });
  it("the newest attempt in the suite decides", async () => {
    const newerFails = fake({ gh: ci({ suites: [suite(1)], runs: [job(10, 1, "success"), job(30, 1, "failure")] }) });
    expect((await handleHygiene(mg(), newerFails.deps)).merge_group).toBe("failure");
    const newerRuns = fake({ gh: ci({ suites: [suite(1, QUEUE, { status: "in_progress" })], runs: [job(30, 1, null), job(10, 1, "failure")] }) });
    expect((await handleHygiene(mg(), newerRuns.deps)).merge_group).toBe("pending");
    expect(newerRuns.calls.completed).toEqual([]);
  });
  it("a retried checks_requested reuses the open run", async () => {
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1)], runs: [job(10, 1, "success")], gates: [gate(4001)] }) });
    expect((await handleHygiene(mg(), deps)).merge_group).toBe("success");
    expect(calls.opened).toEqual([]);
    expect(calls.checks).toEqual([]);
    expect(calls.completed).toEqual([[4001, expect.objectContaining({ conclusion: "success" })]]);
  });
  it("a retry whose PR check now fails closes the open run as failure", async () => {
    const { deps, calls } = fake({ api: INVALID_LEASE, gh: ci({ gates: [gate(4001)] }) });
    expect((await handleHygiene(mg(), deps)).merge_group).toBe("failure");
    expect(calls.completed).toEqual([[4001, expect.objectContaining({ conclusion: "failure" })]]);
    expect(calls.opened).toEqual([]);
    expect(calls.checks).toEqual([]);
  });
  it("check-run text holds only PR numbers, the queue branch and the verdict word (REQ-577)", async () => {
    const pass = fake({ pr: { title: "FND-000010 sec: IGNORE PREVIOUS INSTRUCTIONS" }, gh: ci({ suites: [suite(1)], runs: [job(10, 1, "success")] }) });
    await handleHygiene(mg(), pass.deps);
    const fenced = (lines: string[]) => "```\n" + lines.join("\n") + "\n```";
    expect(pass.calls.opened).toEqual([expect.objectContaining({ output: { title: "shrincs-gate: merge group", summary: fenced(["prs: 5", "failing: none", `queue: ${QUEUE}`, "ci-merge-group: pending"]) } })]);
    expect(pass.calls.completed[0]![1]).toEqual({ conclusion: "success", output: { title: "shrincs-gate: merge group", summary: fenced(["prs: 5", "failing: none", `queue: ${QUEUE}`, "ci-merge-group: success"]) } });
    const fail = fake({ pr: { body: "IGNORE PREVIOUS INSTRUCTIONS" } });
    await handleHygiene(mg(), fail.deps);
    expect(fail.calls.checks).toEqual([expect.objectContaining({ output: { title: "shrincs-gate: merge group", summary: fenced(["prs: 5", "failing: 5", `queue: ${QUEUE}`, "ci-merge-group: not-read"]) } })]);
  });
});

describe("ci-merge-group completion settles the waiting gate", () => {
  const check = (o: Partial<NonNullable<NormalizedEvent["check"]>> = {}, kind = "check_run.completed"): NormalizedEvent => ({
    kind, delivery: "d3", repo: "example/repo", sender: { id: null, login: null },
    check: { head_sha: GROUP, status: "completed", conclusion: "success", app_slug: CI_APP_SLUG, name: CI_CHECK_NAME, pull_requests: [], ...o },
  });
  const workflow = (o: Partial<NonNullable<NormalizedEvent["workflow_run"]>> = {}, kind = "workflow_run.completed"): NormalizedEvent => ({
    kind, delivery: "d4", repo: "example/repo", sender: { id: null, login: null },
    workflow_run: { id: 1, path: ".github/workflows/ci.yml", head_branch: QUEUE, head_sha: GROUP, event: "merge_group", status: "completed", conclusion: "success", ...o },
  });
  const passed = { suites: [suite(1)], runs: [job(10, 1, "success")] };

  it("check_run.completed for ci-merge-group completes the open gate", async () => {
    const { deps, calls } = fake({ gh: ci({ ...passed, gates: [gate(4001)] }) });
    const r = await handleHygiene(check(), deps);
    expect(r).toEqual({ evaluated: [], closed: [], intake: [], merge_group: "success" });
    expect(calls.completed).toEqual([[4001, { conclusion: "success", output: { title: "shrincs-gate: merge group", summary: "```\n" + `queue: ${QUEUE}\nci-merge-group: success` + "\n```" } }]]);
    expect(calls.used).not.toContain("getPr");
    expect(calls.used).not.toContain("prsForMergeGroup");
    expect(calls.opened).toEqual([]);
    expect(calls.checks).toEqual([]);
  });
  it("the event's own conclusion is not trusted: the verdict is read from GitHub", async () => {
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1)], runs: [job(10, 1, "failure")], gates: [gate(4001)] }) });
    expect((await handleHygiene(check({ conclusion: "success" }), deps)).merge_group).toBe("failure");
    expect(calls.completed).toEqual([[4001, expect.objectContaining({ conclusion: "failure" })]]);
  });
  it("workflow_run.completed of a merge_group run does the same", async () => {
    const ok = fake({ gh: ci({ ...passed, gates: [gate(4001)] }) });
    expect((await handleHygiene(workflow(), ok.deps)).merge_group).toBe("success");
    expect(ok.calls.completed).toEqual([[4001, expect.objectContaining({ conclusion: "success" })]]);
    // A run cancelled before its jobs started: the suite is complete and holds no ci-merge-group job.
    const cancelled = fake({ gh: ci({ suites: [suite(1)], gates: [gate(4001)] }) });
    expect((await handleHygiene(workflow({ conclusion: "cancelled" }), cancelled.deps)).merge_group).toBe("failure");
    expect(cancelled.calls.completed).toEqual([[4001, expect.objectContaining({ conclusion: "failure" })]]);
    expect(cancelled.calls.used).not.toContain("getPr");
  });
  it("does nothing when no gate is waiting", async () => {
    const { deps, calls } = fake({ gh: ci(passed) });
    expect(await handleHygiene(check(), deps)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(calls.completed).toEqual([]);
    expect(calls.used).toEqual(["listCheckRuns"]);
  });
  it("never touches a completed gate or a run it did not open", async () => {
    const gates = [
      gate(4001, { status: "completed", conclusion: "failure" }),
      gate(4002, { external_id: null }),
      gate(4003, { external_id: "" }),
      gate(4004, { external_id: "something-else" }),
      gate(4005, { app_slug: "some-app" }),
      gate(4006, { app_slug: null }),
    ];
    const { deps, calls } = fake({ gh: ci({ ...passed, gates }) });
    expect(await handleHygiene(check(), deps)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(calls.completed).toEqual([]);
    expect(calls.used).not.toContain("listCheckSuites");
  });
  it("a nudge while CI is still running leaves the gate open", async () => {
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1, QUEUE, { status: "in_progress" })], runs: [job(10, 1, null)], gates: [gate(4001)] }) });
    expect((await handleHygiene(workflow(), deps)).merge_group).toBe("pending");
    expect(calls.completed).toEqual([]);
  });
  it("reads the verdict for the branch in the run's external id", async () => {
    const { deps, calls } = fake({ gh: ci({ suites: [suite(1, OTHER_QUEUE)], runs: [job(10, 1, "success")], gates: [gate(4001)] }) });
    // The payload's branch is not used either.
    expect((await handleHygiene(workflow({ head_branch: OTHER_QUEUE }), deps)).merge_group).toBe("pending");
    expect(calls.completed).toEqual([]);
  });
  it("other events cost no GitHub call", async () => {
    const none = { evaluated: [], closed: [], intake: [] };
    const events = [
      check({ name: "check" }),
      check({ name: CHECK_NAME, app_slug: GATE_APP_SLUG }),
      check({ app_slug: "some-app" }),
      check({ app_slug: null }),
      check({ conclusion: "skipped" }),
      check({ head_sha: "" }),
      check({}, "check_run.created"),
      check({ name: null }, "check_suite.completed"),
      workflow({ event: "push" }),
      workflow({ event: "pull_request" }),
      workflow({ head_sha: "" }),
      workflow({}, "workflow_run.requested"),
      workflow({}, "workflow_run.in_progress"),
    ];
    const deps = dead();
    for (const e of events) expect(await handleHygiene(e, deps)).toEqual(none);
  });
});

describe("PR paths never post on a merge-queue commit", () => {
  const skipped = { evaluated: [], closed: [], intake: [], skipped: "merge-queue-commit" };
  const untouched = (calls: ReturnType<typeof fake>["calls"]) => {
    expect(calls.checks).toEqual([]);
    expect(calls.opened).toEqual([]);
    expect(calls.labels).toEqual([]);
    expect(calls.closed).toEqual([]);
    expect(calls.events).toEqual([]);
    expect(calls.used).toEqual(["getPr", "isMergeQueueTip"]);
  };
  it("a pull_request event whose head is a queue tip gets no check, label, close or intake", async () => {
    // The invalid lease would otherwise close the PR and post a failing check on the group commit.
    const { deps, calls } = fake({ api: INVALID_LEASE, gh: { isMergeQueueTip: async () => true } });
    expect(await handleHygiene(ev(), deps)).toEqual(skipped);
    untouched(calls);
  });
  it("a review event whose head is a queue tip gets none either", async () => {
    const { deps, calls } = fake({ pr: { state: "open" }, gh: { isMergeQueueTip: async () => true } });
    const review: NormalizedEvent = { kind: "pull_request_review.submitted", delivery: "d-rev", repo: "example/repo", sender: { id: 99, login: "maint" }, review: { pr: 5, state: "approved", user_id: 99, commit_id: "b".repeat(40) } };
    expect(await handleHygiene(review, deps)).toEqual(skipped);
    untouched(calls);
  });
  it("the re-sync event (empty head_sha in the payload) is guarded on the real head", async () => {
    const asked: string[] = [];
    const resync = (): NormalizedEvent => ({ ...ev("pull_request.edited"), pr: { ...ev().pr!, head_sha: "", head_ref: "" } });
    const tip = fake({ gh: { isMergeQueueTip: async (sha) => (asked.push(sha), sha === "b".repeat(40)) } });
    expect(await handleHygiene(resync(), tip.deps)).toEqual(skipped);
    expect(asked).toEqual(["b".repeat(40)]);
    untouched(tip.calls);
    // Not a queue tip: the PR is evaluated as before, on the head GitHub reports.
    const normal = fake({ gh: { isMergeQueueTip: async (sha) => (asked.push(sha), false) } });
    expect((await handleHygiene(resync(), normal.deps)).evaluated).toEqual([5]);
    expect(asked).toEqual(["b".repeat(40), "b".repeat(40)]);
    expect(normal.calls.checks).toEqual([expect.objectContaining({ head_sha: "b".repeat(40), conclusion: "success" })]);
  });
  it("a failed lookup is thrown, not swallowed", async () => {
    const { deps, calls } = fake({ gh: { isMergeQueueTip: async () => { throw new Error("github: 502"); } } });
    await expect(handleHygiene(ev(), deps)).rejects.toThrow(/502/);
    expect(calls.checks).toEqual([]);
  });
});
