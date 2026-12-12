import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { BudgetExhaustedError } from "../lib/github.ts";
import { isPlatformPath } from "../../../checker/src/pr.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { CALLS_TO_ENQUEUE, CALLS_TO_UNKNOWN, MERGEABLE_WAIT_MS, MergeQueue, QUEUE_RETRY_COOLDOWN_MS, SCAN_INTERVAL_MS, makeHandler, touchesPlatform } from "../merge-queue/handler.ts";
import { REQUIRED_ENV, configFromEnv } from "../merge-queue/main.ts";
import type { CheckRun, MergeQueueDeps, PullDetail } from "../merge-queue/ports.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const sha = (n: number) => String(n).padStart(40, "0");

interface FakePr extends PullDetail {
  files: (string | { filename: string; previous_filename: string })[];
  checks: CheckRun[];
  queued?: boolean;
  removed?: string[];
}

function pr(n: number, over: Partial<FakePr> = {}): FakePr {
  return {
    number: n, node_id: `PR_${n}`, draft: false, head: { sha: sha(n), ref: `t/TASK-000001/${n}/FND-0000${10 + n}` }, base: { ref: "main" }, labels: [],
    state: "open", mergeable: true, mergeable_state: "blocked", files: [`findings/FND-0000${10 + n}/finding.md`],
    checks: [{ id: 10 + n, name: "shrincs-gate", head_sha: sha(n), status: "completed", conclusion: "success", app: { slug: "shrincs-review-bot" } }],
    ...over,
  };
}

function setup(prs: FakePr[], over: Partial<MergeQueueDeps["config"]> = {}) {
  const calls = { enqueued: [] as { pullRequestId: string; expectedHeadOid: string }[], pages: [] as number[], sleeps: [] as number[] };
  const byNum = new Map(prs.map((p) => [p.number, p]));
  const listing = { gate: true };
  const deps: MergeQueueDeps = {
    config: { baseRef: "main", gateCheckName: "shrincs-gate", gateAppSlug: "shrincs-review-bot", maxEnqueuePerRun: 50, maxApiCalls: 200, pageSize: 2, ...over },
    github: {
      listOpenPulls: async ({ first, after }) => {
        const from = Number(after ?? 0);
        calls.pages.push(from / first + 1);
        const pulls = prs.slice(from, from + first).map((p) => ({
          number: p.number, node_id: p.node_id, draft: p.draft, head: p.head, base: p.base, labels: p.labels, mergeable: p.mergeable, queued: !!p.queued, removed: p.removed ?? [],
          // As GitHub's listing gives them: every run of that name on the head commit, whichever App posted it.
          gateRuns: listing.gate ? prs.flatMap((o) => o.checks).filter((c) => c.head_sha === p.head.sha).map((c) => ({ status: c.status, conclusion: c.conclusion, completed_at: c.completed_at })) : undefined,
        }));
        return { pulls, next: from + first < prs.length ? String(from + first) : undefined };
      },
      listOpenPullNumbers: async (ref) => prs.filter((p) => p.head.sha === ref).map((p) => p.number),
      getPull: async (n) => {
        const p = byNum.get(n)!;
        return { ...p, changed_files: "changed_files" in p ? p.changed_files : p.files.length };
      },
      listPullFiles: async (n) => byNum.get(n)!.files.map((f) => (typeof f === "string" ? { filename: f } : f)),
      listCheckRunsForRef: async (ref) => prs.flatMap((p) => p.checks).filter((c) => c.head_sha === ref),
      getQueueHistory: async (id) => {
        const p = prs.find((o) => o.node_id === id);
        return { queued: !!p?.queued, removed: p?.removed ?? [] };
      },
      enqueuePullRequest: async (i) => {
        calls.enqueued.push(i);
        prs.find((p) => p.node_id === i.pullRequestId)!.queued = true;
        return "enqueued";
      },
    },
    isPlatformPath: (p) => isPlatformPath(p, policy),
    log: () => {},
    sleep: async (ms) => void calls.sleeps.push(ms),
  };
  return { deps, calls, listing, mq: new MergeQueue(deps) };
}

describe("merge-queue", () => {
  it("enqueues PRs whose shrincs-gate passed on the head SHA, pinned to that SHA, across pages", async () => {
    const { mq, calls } = setup([pr(1), pr(2), pr(3)]);
    const r = await mq.run();
    expect(r.enqueued).toEqual([1, 2, 3]);
    expect(calls.enqueued[0]).toEqual({ pullRequestId: "PR_1", expectedHeadOid: sha(1) });
    expect(calls.pages).toEqual([1, 2]);
  });

  it("is idempotent: a second run enqueues nothing", async () => {
    const { mq, calls } = setup([pr(1)]);
    await mq.run();
    const r = await mq.run();
    expect(r.enqueued).toEqual([]);
    expect(r.skipped).toEqual({ 1: "queued" });
    expect(calls.enqueued).toHaveLength(1);
  });

  it("backs off after removal, stops after a second removal and resumes on a fresh gate", async () => {
    const p = pr(1);
    const { mq } = setup([p]);
    const removed = (p.removed = ["2026-12-12T12:01:00Z"]);
    p.checks[0]!.completed_at = "2026-12-12T12:00:00Z";
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(Date.parse("2026-12-12T12:02:00Z"));
      expect((await mq.run()).skipped).toEqual({ 1: "queue-cooldown" });
      // The wait is 15 minutes of real time, however often the scan runs.
      expect(QUEUE_RETRY_COOLDOWN_MS).toBe(15 * 60_000);
      clock.mockReturnValue(Date.parse("2026-12-12T12:15:59Z"));
      expect((await mq.run({ source: "aws.events", time: "2026-12-12T12:15:59Z" })).skipped).toEqual({ 1: "queue-cooldown" });
      clock.mockReturnValue(Date.parse("2026-12-12T12:16:00Z"));
      expect((await mq.run()).enqueued).toEqual([1]);
      removed.push("2026-12-12T12:17:00Z");
      p.queued = false;
      clock.mockReturnValue(Date.parse("2026-12-12T13:00:00Z"));
      expect((await mq.run()).skipped).toEqual({ 1: "queue-retry-limit" });
      p.checks.push({ ...p.checks[0]!, id: 99, completed_at: "2026-12-12T12:59:00Z" });
      expect((await mq.run()).enqueued).toEqual([1]);
    } finally {
      clock.mockRestore();
    }
  });

  it("targets check and review webhooks without rescanning unrelated PRs or reviving a destroyed group", async () => {
    const { mq, calls } = setup([pr(1), pr(2), pr(3)]);
    expect((await mq.run({ kind: "merge_group.destroyed" })).enqueued).toEqual([]);
    expect((await mq.run({ kind: "pull_request_review.submitted", review: { pr: 2 } })).enqueued).toEqual([2]);
    expect((await mq.run({ kind: "check_suite.completed", check: { head_sha: sha(4), pull_requests: [1] } })).enqueued).toEqual([]);
    expect(calls.pages).toEqual([]);
    // Fork checks often lack associated PR numbers. Match only the head, and still read the real gate.
    const r = await mq.run({ kind: "check_run.completed", check: { head_sha: sha(3), pull_requests: [] } });
    expect(r.enqueued).toEqual([3]);
    expect(r.skipped).toEqual({});
    expect(calls.pages).toEqual([]);
  });

  it("finds a fork PR from the gate's tag, and still reads the gate and the head from GitHub", async () => {
    const gate = (n: number) => [{ id: 10 + n, name: "shrincs-gate", head_sha: sha(n), status: "completed", conclusion: "success", external_id: `pr:${n}`, app: { slug: "shrincs-review-bot" } }];
    const { mq, deps, calls } = setup([pr(1, { checks: gate(1) }), pr(2, { checks: gate(2) }), pr(3, { checks: [{ ...gate(3)[0]!, conclusion: "failure" }] })]);
    // GitHub lists no PRs for a commit that exists only in a fork.
    const lookup = vi.fn(async () => [] as number[]);
    deps.github.listOpenPullNumbers = lookup;
    const ev = (n: number, head: number, external_id: string | null = `pr:${n}`) => ({ kind: "check_run.completed", check: { head_sha: sha(head), pull_requests: [], conclusion: "success", app_slug: "shrincs-review-bot", external_id } });
    const hit = await mq.run(ev(2, 2));
    expect(hit).toMatchObject({ enqueued: [2], skipped: {}, calls: 6 }); // the PR, gate, queue history, PR again, files, enqueue
    expect(calls.enqueued).toEqual([{ pullRequestId: "PR_2", expectedHeadOid: sha(2) }]);
    // The tag is a pointer, never proof: another head, or a gate that GitHub reports as failed, enqueues nothing.
    expect(await mq.run(ev(1, 9))).toMatchObject({ enqueued: [], skipped: { 1: "head-moved" } });
    expect(await mq.run(ev(3, 3))).toMatchObject({ enqueued: [], skipped: { 3: "gate-failed" } });
    expect(await mq.run(ev(1, 1, "pr:0"))).toMatchObject({ enqueued: [], skipped: {}, calls: 0 });
    // A merge-group gate names no PR: no call at all.
    for (const tag of ["merge-group", "queue:gh-readonly-queue/main/pr-1-abc:1", "revoked:x:y"]) expect(await mq.run(ev(1, 1, tag))).toMatchObject({ enqueued: [], skipped: {}, calls: 0 });
    expect(lookup).not.toHaveBeenCalled();
    expect(calls.pages).toEqual([]);
    // An untagged check still resolves through the commit.
    await mq.run(ev(1, 1, null));
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  const actionsSuite = (head: number) => ({
    kind: "check_suite.completed",
    check: { head_sha: sha(head), pull_requests: [], conclusion: "success", app_slug: "github-actions" },
  });
  const taggedGate = { ...pr(2).checks[0]!, external_id: "pr:2" };

  it("retries a refused fork enqueue when the empty Actions suite completes, pinned to the checked head", async () => {
    const fork = pr(2, { checks: [taggedGate] });
    const { mq, deps, calls } = setup([pr(1), fork]);
    const log = vi.spyOn(deps, "log");
    const lookup = vi.spyOn(deps.github, "listOpenPullNumbers").mockResolvedValue([]);
    const enqueue = vi.spyOn(deps.github, "enqueuePullRequest").mockResolvedValueOnce("unprocessable");
    const event = {
      kind: "check_run.completed",
      check: { ...actionsSuite(2).check, app_slug: "shrincs-review-bot", external_id: "pr:2" },
    };
    expect(await mq.run(event)).toMatchObject({ enqueued: [], skipped: { 2: "enqueue-unprocessable" } });
    expect(await mq.run(actionsSuite(2))).toMatchObject({ enqueued: [2], calls: 7 });
    expect(log).toHaveBeenCalledWith("merge-queue.suite-discovery", { outcome: "recovered", pr: 2 });
    expect(await mq.run(actionsSuite(2))).toMatchObject({ enqueued: [], skipped: { 2: "queued" } });
    const pinned = { pullRequestId: "PR_2", expectedHeadOid: sha(2) };
    expect(enqueue.mock.calls).toEqual([[pinned], [pinned]]);
    expect(lookup).not.toHaveBeenCalled();
    expect(calls.pages).toEqual([]);
  });

  it("skips a fork whose current head has moved since the Actions suite completed", async () => {
    const fork = pr(2, { checks: [taggedGate] });
    fork.head.sha = sha(3);
    const { mq, deps, calls } = setup([fork]);
    const lookup = vi.spyOn(deps.github, "listOpenPullNumbers").mockResolvedValue([]);

    expect(await mq.run(actionsSuite(2))).toMatchObject({ enqueued: [], skipped: { 2: "head-moved" } });
    expect(lookup).not.toHaveBeenCalled();
    expect(calls.enqueued).toEqual([]);
  });

  it.each([{ app_slug: "another-app" }, { conclusion: "failure" }])("keeps ordinary commit lookup for suite %j", async (change) => {
    const { mq, deps } = setup([pr(2, { checks: [taggedGate] })]);
    const lookup = vi.spyOn(deps.github, "listOpenPullNumbers").mockResolvedValue([]);
    const event = actionsSuite(2);
    Object.assign(event.check, change);
    expect(await mq.run(event)).toMatchObject({ enqueued: [], calls: 1 });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(sha(2));
  });

  it.each([
    { reason: "a noncanonical PR tag", checks: [{ ...taggedGate, external_id: "pr:02" }] },
    { reason: "a merge-group tag", checks: [{ ...taggedGate, external_id: "merge-group" }] },
    { reason: "a foreign App", checks: [{ ...taggedGate, app: { slug: "other-app" } }] },
    { reason: "a different name", checks: [{ ...taggedGate, name: "another-check" }] },
    { reason: "a different SHA", checks: [{ ...taggedGate, head_sha: sha(3) }] },
    { reason: "a newer failed gate", checks: [taggedGate, { ...taggedGate, id: 99, conclusion: "failure" }] },
    { reason: "a newer pending gate", checks: [taggedGate, { ...taggedGate, id: 99, status: "in_progress", conclusion: null }] },
    { reason: "no gate", checks: [] },
  ])("does not resolve an empty Actions suite with $reason", async ({ checks }) => {
    const { mq, deps, calls } = setup([pr(2)]);
    const gates = vi.spyOn(deps.github, "listCheckRunsForRef").mockResolvedValue(checks);
    const lookup = vi.spyOn(deps.github, "listOpenPullNumbers");
    const getPull = vi.spyOn(deps.github, "getPull");
    const log = vi.spyOn(deps, "log");

    expect(await mq.run(actionsSuite(2))).toMatchObject({ enqueued: [], calls: 1 });
    expect(log).toHaveBeenCalledWith("merge-queue.suite-discovery", { outcome: "miss", reason: expect.any(String) });
    expect(gates).toHaveBeenCalledExactlyOnceWith(sha(2), { check_name: "shrincs-gate" });
    expect(lookup).not.toHaveBeenCalled();
    expect(getPull).not.toHaveBeenCalled();
    expect(calls.pages).toEqual([]);
  });

  it("keeps the recovered PR binding when mergeability needs a second look", async () => {
    const fork = pr(2, { mergeable: null, checks: [taggedGate] });
    const { mq, deps, calls } = setup([fork]);
    deps.sleep = async () => {
      fork.mergeable = true;
      fork.checks.push({ ...taggedGate, id: 99, external_id: null });
    };
    expect(await mq.run(actionsSuite(2))).toMatchObject({ enqueued: [], skipped: { 2: "gate-missing" } });
    expect(calls.enqueued).toEqual([]);
  });

  it("rechecks the live gate after resolving the fork from an empty Actions suite", async () => {
    const { mq, deps, calls } = setup([pr(2)]);
    vi.spyOn(deps.github, "listCheckRunsForRef")
      .mockResolvedValueOnce([taggedGate])
      .mockResolvedValueOnce([{ ...taggedGate, id: 99, conclusion: "failure" }]);
    vi.spyOn(deps.github, "listOpenPullNumbers").mockResolvedValue([]);

    expect(await mq.run(actionsSuite(2))).toMatchObject({ enqueued: [], skipped: { 2: "gate-failed" } });
    expect(calls.enqueued).toEqual([]);
  });

  it("uses the commit association after finding a legacy untagged gate for an empty Actions suite", async () => {
    const { mq, deps, calls } = setup([pr(2)]);
    const gates = vi.spyOn(deps.github, "listCheckRunsForRef");
    const lookup = vi.spyOn(deps.github, "listOpenPullNumbers");

    expect((await mq.run(actionsSuite(2))).enqueued).toEqual([2]);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(sha(2));
    expect(gates.mock.invocationCallOrder[0]).toBeLessThan(lookup.mock.invocationCallOrder[0]!);
    expect(calls.enqueued).toEqual([{ pullRequestId: "PR_2", expectedHeadOid: sha(2) }]);
    expect(calls.pages).toEqual([]);
  });

  it("looks a second time, once, at PRs whose mergeability GitHub had not computed yet", async () => {
    const a = pr(1, { mergeable: null });
    const b = pr(2, { mergeable: null });
    const { mq, deps, calls } = setup([a, b, pr(3)]);
    deps.sleep = async (ms) => {
      calls.sleeps.push(ms);
      a.mergeable = true; // GitHub finished PR 1 meanwhile; PR 2 is still unknown
    };
    const r = await mq.run({ source: "aws.events", time: "2026-12-12T12:00:00Z" });
    expect(r.enqueued).toEqual([3, 1]);
    expect(r.skipped).toEqual({ 2: "mergeable-unknown" });
    expect(calls.sleeps).toEqual([MERGEABLE_WAIT_MS]);
    expect(calls.enqueued.at(-1)).toEqual({ pullRequestId: "PR_1", expectedHeadOid: sha(1) });
    // Nothing unknown: no wait.
    expect((await mq.run()).skipped).toEqual({ 1: "queued", 2: "mergeable-unknown", 3: "queued" });
    expect(calls.sleeps).toEqual([MERGEABLE_WAIT_MS, MERGEABLE_WAIT_MS]);
    a.queued = b.queued = true;
    await mq.run();
    expect(calls.sleeps).toHaveLength(2);
  });

  it("the second look repeats every check and stays inside the call budget and the enqueue cap", async () => {
    const p = pr(1, { mergeable: null });
    const world = setup([p]);
    world.deps.sleep = async () => {
      p.mergeable = true;
      p.checks.push({ ...p.checks[0]!, id: 99, conclusion: "failure" }); // the gate was revoked while we waited
    };
    expect(await world.mq.run({ pr: { number: 1 } })).toMatchObject({ enqueued: [], skipped: { 1: "gate-failed" } });

    const q = pr(1, { mergeable: null });
    const tight = setup([q], { maxApiCalls: 5 }); // the PR, gate, history, PR again; then one call left
    tight.deps.sleep = async () => void (q.mergeable = true);
    expect(await tight.mq.run({ pr: { number: 1 } })).toMatchObject({ enqueued: [], skipped: { 1: "mergeable-unknown" }, truncated: true, calls: 5 });

    const many = [pr(1), pr(2, { mergeable: null }), pr(3, { mergeable: null })];
    const capped = setup(many, { maxEnqueuePerRun: 2, pageSize: 5 });
    capped.deps.sleep = async () => void (many[1]!.mergeable = many[2]!.mergeable = true);
    expect(await capped.mq.run()).toMatchObject({ enqueued: [1, 2], skipped: { 3: "mergeable-unknown" }, truncated: true });
  });

  it("never uses another PR's gate on the same SHA to clear a retry hold", async () => {
    const a = pr(1);
    const b = pr(2, { head: a.head, checks: [{ ...a.checks[0]!, id: 100, external_id: "pr:2" }] });
    const { mq } = setup([a, b]);
    expect(await mq.run()).toMatchObject({ enqueued: [2], skipped: { 1: "gate-missing" } });
  });

  it("counts refused attempts toward the cap without fetching the next webhook target", async () => {
    const { mq, deps } = setup([pr(1)], { maxEnqueuePerRun: 1 });
    deps.github.enqueuePullRequest = async () => "unprocessable";
    const get = vi.spyOn(deps.github, "getPull");
    const r = await mq.run({ kind: "check_run.completed", check: { head_sha: sha(1), pull_requests: [1, 2] } });
    expect(r).toMatchObject({ enqueued: [], truncated: true, skipped: { 1: "enqueue-unprocessable" } });
    expect(get).not.toHaveBeenCalledWith(2);
  });

  // Production, 2026-12-12: about 60 open PRs, most of them not eligible, `main` moving every few minutes. Each
  // scan spent its 120 calls on first looks and never came back to the old green PRs (#594: 71 minutes).
  const backlog = () => {
    const prs = Array.from({ length: 70 }, (_, i) => {
      const n = i + 1;
      if (n % 7 === 0) return pr(n, { queued: true });
      if (n % 7 === 1) return pr(n, { labels: [{ name: "kind:platform" }] });
      if (n % 7 === 2) return pr(n, { checks: [] });
      if (n % 7 === 3) return pr(n, { removed: ["2026-12-12T11:00:00Z", "2026-12-12T11:30:00Z"] }); // queue-retry-limit
      return pr(n, { checks: [{ ...pr(n).checks[0]!, conclusion: "failure" }] });
    });
    return prs;
  };
  const scanAt = (i: number) => ({ source: "aws.events", time: new Date(Date.parse("2026-12-12T12:00:00Z") + i * SCAN_INTERVAL_MS).toISOString() });

  it("enqueues an old green PR in one scan of 70 open PRs, most of them not eligible", async () => {
    const prs = backlog();
    prs[9] = pr(10, { mergeable: null }); // green since long ago; `main` moved, so GitHub has to compute it again
    const { mq, deps, calls } = setup(prs, { maxApiCalls: 120, pageSize: 50 });
    deps.sleep = async () => void (prs[9]!.mergeable = true);
    const r = await mq.run(scanAt(0));
    expect(r.enqueued).toEqual([10]);
    expect(r.truncated).toBe(false);
    expect(calls.pages).toEqual([1, 2]);
    expect(r.calls).toBe(2 + 3 + 5); // two listing pages; one first look; one second look that enqueues
    expect(Object.keys(r.skipped)).toHaveLength(69);
    expect(r.skipped).toMatchObject({ 1: "held", 2: "gate-missing", 3: "queue-retry-limit", 4: "gate-failed", 7: "queued" });
  });

  it("comes back to PRs whose mergeability was unknown before the budget runs out", async () => {
    // 40 green PRs, all unknown on the first read. Before: 3 calls each used up the budget and none was enqueued.
    const prs = Array.from({ length: 40 }, (_, i) => pr(i + 1, { mergeable: null }));
    const { mq, deps } = setup(prs, { maxApiCalls: 120, pageSize: 50 });
    deps.sleep = async () => prs.forEach((p) => void (p.mergeable = true));
    const window = Math.floor((120 - 1) / (CALLS_TO_UNKNOWN + CALLS_TO_ENQUEUE));
    const enqueued: number[] = [];
    for (let i = 0; i < Math.ceil(40 / window); i++) {
      const r = await mq.run(scanAt(i));
      expect(r.calls).toBeLessThanOrEqual(120);
      expect(r.enqueued.length).toBeGreaterThanOrEqual(i < 2 ? window : 1);
      enqueued.push(...r.enqueued);
      prs.forEach((p) => void (p.mergeable = p.queued ? true : null)); // `main` moved again
    }
    expect(enqueued.toSorted((a, b) => a - b)).toEqual(prs.map((p) => p.number));
  });

  it("looks at every candidate within ceil(candidates / window) scans when none of them can go in", async () => {
    // Green, mergeable PRs that the listing cannot rule out and that never leave: each touches a platform path.
    // Four calls each, so 30 of them outlast a 60-call budget, scan after scan. One green PR sits among them.
    const prs = [...backlog(), ...Array.from({ length: 30 }, (_, i) => pr(71 + i, { files: ["api/src/app.ts"] })), pr(101)];
    const { mq, deps } = setup(prs, { maxApiCalls: 60, pageSize: 50 });
    const window = Math.floor((60 - 3) / (CALLS_TO_UNKNOWN + CALLS_TO_ENQUEUE));
    const bound = Math.ceil(31 / window);
    const looked = new Set<number>();
    const files = deps.github.listPullFiles;
    deps.github.listPullFiles = async (n) => (looked.add(n), files(n));
    const enqueued: number[] = [];
    for (let i = 0; i < bound; i++) {
      const r = await mq.run(scanAt(i));
      expect(r.calls).toBeLessThanOrEqual(60);
      enqueued.push(...r.enqueued);
    }
    expect(enqueued).toEqual([101]);
    expect(looked.size).toBe(31);
  });

  it("still covers every open PR when the listing cannot read the gate", async () => {
    const prs = backlog();
    prs[69] = pr(70);
    const { mq, listing } = setup(prs, { maxApiCalls: 40, pageSize: 50 });
    listing.gate = false;
    // 10 held and 9 queued PRs are still ruled out for free. The other 51 take one to five calls each, as before.
    const window = Math.floor((40 - 2) / (CALLS_TO_UNKNOWN + CALLS_TO_ENQUEUE));
    const enqueued: number[] = [];
    let scans = 0;
    while (!enqueued.length && scans < Math.ceil(51 / window)) {
      const r = await mq.run(scanAt(scans++));
      expect(r.calls).toBeLessThanOrEqual(40);
      enqueued.push(...r.enqueued);
    }
    expect(enqueued).toEqual([70]);
    expect(scans).toBeGreaterThan(1); // the PR is the newest of 70; one 40-call scan does not reach it
  });

  it("the listing only leaves PRs out: a passing run from another App is still refused by the gate read", async () => {
    const foreign = pr(1, { checks: [{ ...pr(1).checks[0]!, app: { slug: "evil-app" } }] });
    const stale = pr(2, { checks: [{ ...pr(2).checks[0]!, id: 1 }, { ...pr(2).checks[0]!, id: 2, conclusion: "failure" }] }); // an old pass, a newer failure
    const tagged = pr(3, { checks: [{ ...pr(3).checks[0]!, external_id: "pr:9" }] });
    const r = await setup([foreign, stale, tagged]).mq.run(scanAt(0));
    expect(r).toMatchObject({ enqueued: [], skipped: { 1: "gate-missing", 2: "gate-failed", 3: "gate-missing" } });
  });

  it("takes one rotation turn per scheduled scan: the interval equals the module's default schedule", async () => {
    const tf = readFileSync(new URL("../../modules/github-app-broker/variables.tf", import.meta.url), "utf8");
    const m = /variable "merge_queue_schedule" \{[^}]*default\s*=\s*"rate\((\d+) minutes?\)"/.exec(tf);
    expect(m, "merge_queue_schedule default").not.toBeNull();
    expect(SCAN_INTERVAL_MS).toBe(Number(m![1]) * 60_000);
    // Candidates that all fit the budget: consecutive scans start on consecutive PRs, in creation order.
    const open = Array.from({ length: 3 }, (_, i) => pr(i + 1, { files: ["api/src/app.ts"] }));
    const starts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const { mq, deps } = setup(open);
      const seen: number[] = [];
      const files = deps.github.listPullFiles;
      deps.github.listPullFiles = async (n) => (seen.push(n), files(n));
      await mq.run(scanAt(i));
      expect(seen.toSorted()).toEqual([1, 2, 3]);
      expect(seen[1]).toBe((seen[0]! % 3) + 1);
      starts.push(seen[0]!);
    }
    expect(new Set(starts.slice(0, 3)).size).toBe(3);
    expect(starts[3]).toBe(starts[0]);
  });

  it("reports truncation when file pagination exhausts the HTTP client budget", async () => {
    const { mq, deps } = setup([pr(1)]);
    deps.github.listPullFiles = async () => { throw new BudgetExhaustedError(130); };
    expect(await mq.run()).toMatchObject({ enqueued: [], truncated: true });
  });

  it("reaches the next candidate on a later scan when the physical HTTP budget ran out", async () => {
    const { mq, deps } = setup([pr(1), pr(2)]);
    const files = deps.github.listPullFiles;
    deps.github.listPullFiles = async (n) => {
      if (n === 1) throw new BudgetExhaustedError(130);
      return files(n);
    };
    const runs = [await mq.run(scanAt(0)), await mq.run(scanAt(1))];
    expect(runs.every((r) => r.truncated)).toBe(true);
    expect(runs.flatMap((r) => r.enqueued)).toEqual([2]);
  });

  it("skips failing, pending, missing, stale-SHA and foreign-App gate checks", async () => {
    const other = (n: number, c: Partial<CheckRun>) => [{ id: 50 + n, name: "shrincs-gate", head_sha: sha(n), status: "completed", conclusion: "success", app: { slug: "shrincs-review-bot" }, ...c }];
    const { mq } = setup([
      pr(1, { checks: other(1, { conclusion: "failure" }) }),
      pr(2, { checks: other(2, { status: "in_progress", conclusion: null }) }),
      pr(3, { checks: [] }),
      pr(4, { checks: other(4, { app: { slug: "evil-app" } }) }),
      pr(5, { checks: [...other(5, { id: 1 }), ...other(5, { id: 2, conclusion: "failure" })] }), // newest run failed
    ]);
    const r = await mq.run();
    expect(r.enqueued).toEqual([]);
    expect(r.skipped).toEqual({ 1: "gate-failed", 2: "gate-pending", 3: "gate-missing", 4: "gate-missing", 5: "gate-failed" });
  });

  it("never queues drafts, conflicts, held labels, moved heads or platform PRs (REQ-753)", async () => {
    const { mq } = setup([
      pr(1, { draft: true }),
      pr(2, { mergeable: false, mergeable_state: "dirty" }),
      pr(3, { labels: [{ name: "hygiene:lease-unverified" }] }),
      pr(4, { files: ["api/src/app.ts"] }),
      pr(5, { mergeable: null }),
      pr(6, { files: ["baseline/R1/PIN-R1-bip.md"] }), // CODEOWNERS-approved baseline PRs do go in (REQ-755)
      pr(7, { base: { ref: "develop" } }),
    ]);
    const r = await mq.run();
    expect(r.enqueued).toEqual([6]);
    expect(r.skipped).toEqual({ 1: "draft", 2: "not-mergeable", 3: "held", 4: "platform", 5: "mergeable-unknown", 7: "base" });
  });

  it("counts a rename's old path and skips PRs whose file list is cut short", async () => {
    const { mq } = setup([
      pr(1, { files: [{ filename: "findings/FND-000011/notes.md", previous_filename: "api/src/app.ts" }] }),
      pr(2, { files: [{ filename: "findings/FND-000012/b.md", previous_filename: "findings/FND-000012/a.md" }] }),
      pr(3, { changed_files: 3001 }), // GitHub lists at most 3000 files
      pr(4, { changed_files: undefined }),
    ]);
    const r = await mq.run();
    expect(r.enqueued).toEqual([2]);
    expect(r.skipped).toEqual({ 1: "platform", 3: "files-incomplete", 4: "files-incomplete" });
  });

  it("re-checks the head SHA before enqueueing", async () => {
    const p = pr(1);
    const { mq, deps } = setup([p]);
    const get = deps.github.getPull;
    deps.github.getPull = async (n) => ({ ...(await get(n)), head: { sha: "f".repeat(40), ref: p.head.ref } });
    expect((await mq.run()).skipped).toEqual({ 1: "head-moved" });
  });

  it("stops at the per-run API budget and the enqueue bound", async () => {
    const many = Array.from({ length: 10 }, (_, i) => pr(i + 1));
    const a = await setup(many, { maxApiCalls: 6 }).mq.run();
    expect(a.truncated).toBe(true);
    expect(a.calls).toBe(6);
    const b = await setup(many.map((p) => ({ ...p, queued: false })), { maxEnqueuePerRun: 3 }).mq.run();
    expect(b.enqueued).toEqual([1, 2, 3]);
    expect(b.truncated).toBe(true);
  });

  it("looks only at the named PR for webhook-triggered runs", async () => {
    const { deps, calls } = setup([pr(1), pr(2)]);
    const r = await makeHandler(deps)({ pr: { number: 2 } });
    expect(r.enqueued).toEqual([2]);
    expect(calls.pages).toEqual([]);
  });

  it("baseline is the only platform path the queue accepts", () => {
    const f = (p: string) => isPlatformPath(p, policy);
    expect(touchesPlatform(["baseline/R0/PIN-R0-bip.md"], f)).toBe(false);
    expect(touchesPlatform(["findings/FND-000001/finding.md", ".github/CODEOWNERS"], f)).toBe(true);
  });

  it("main parses configuration", async () => {
    expect(configFromEnv(Object.fromEntries(REQUIRED_ENV.map((k) => [k, "x"])))).toMatchObject({ gateCheckName: "shrincs-gate", maxEnqueuePerRun: 50 });
  });
});
