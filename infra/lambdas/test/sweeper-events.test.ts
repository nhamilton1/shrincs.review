import { expect, it, vi } from "vitest";
import { CONFLICT, Sweeper } from "../sweeper/handler.ts";
import type { SweeperDeps } from "../sweeper/ports.ts";

function conflictSweep() {
  const checkpoint = { version: 1, day: "2026-12-10", phase: "prs", cursor: "2", conflict_since: { 7: "2026-12-06" } };
  const unexpected = async (): Promise<never> => { throw new Error("unexpected sweeper call"); };
  const close = vi.fn<SweeperDeps["github"]["closePull"]>().mockResolvedValue(undefined);
  const post = vi.fn<SweeperDeps["postEvent"]>().mockResolvedValue(undefined);
  const log = vi.fn<SweeperDeps["log"]>();
  const save = vi.fn<SweeperDeps["state"]["putObject"]>().mockResolvedValue(undefined);
  const pulls = [{ number: 7, draft: false, head: { sha: "abc", ref: "other" }, labels: [{ name: CONFLICT }] }];
  const deps: SweeperDeps = {
    config: {
      gateCheckName: "shrincs-gate", gateAppSlug: "shrincs-review-bot", findingsCategory: "findings",
      staleWarnDays: 3, staleCloseDays: 7, conflictCloseDays: 3, pageSize: 2, maxApiCalls: 4,
    },
    now: () => new Date(checkpoint.day),
    timeLeftMs: () => 600_000,
    state: { getObject: async () => JSON.stringify(checkpoint), putObject: save },
    loadMain: unexpected,
    github: {
      listPulls: async () => pulls,
      listCheckRunsForRef: async () => [],
      getPull: async () => ({ mergeable: false, mergeable_state: "dirty" }),
      closePull: close, addLabels: unexpected, removeLabel: unexpected,
      listDiscussions: unexpected, addLabelsToLabelable: unexpected, removeLabelsFromLabelable: unexpected,
    },
    postEvent: post, log,
  };
  return { deps, pulls, close, post, log, save, run: () => new Sweeper(deps).run() };
}

it.each(["throw", "reject"])("does not scan or checkpoint when the initial state read fails (%s)", async (mode) => {
  const { deps, save, run } = conflictSweep();
  const list = vi.spyOn(deps.github, "listPulls");
  const failure = mode === "throw" ? null : undefined;
  deps.state.getObject = () => {
    if (mode === "throw") throw failure;
    return Promise.reject(failure);
  };
  await expect(run()).rejects.toBe(failure);
  expect(list).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it.each(["throw", "reject"])("stops at the current PR when close event diagnostics %s", async (mode) => {
  const { deps, pulls, post, log, save, run } = conflictSweep();
  deps.config.maxApiCalls = 10;
  deps.config.pageSize = 3;
  pulls.push({ number: 8, draft: false, head: { sha: "def", ref: "other" }, labels: [] });
  const checks = vi.spyOn(deps.github, "listCheckRunsForRef");
  const failure = mode === "throw" ? { _tag: "Sweeper.OutOfBudget" } : false;
  post.mockRejectedValue(undefined);
  log.mockImplementation(() => {
    if (mode === "throw") throw failure;
    return Promise.reject(failure);
  });
  await expect(run()).rejects.toBe(failure);
  expect(checks.mock.calls.map(([sha]) => sha)).toEqual(["abc"]);
  expect(log).toHaveBeenCalledBefore(save);
  expect(save.mock.calls.map(([body]) => JSON.parse(body))).toEqual([
    { version: 1, day: "2026-12-10", phase: "prs", cursor: "2", conflict_since: {} },
  ]);
});

it("finishes after logging a rejected close event without spending another GitHub call", async () => {
  const { close, post, log, save, run } = conflictSweep();
  post.mockRejectedValue(undefined);
  expect(await run()).toMatchObject({ done: true, calls: 4, closed: [{ pr: 7, reason: "conflict-unresolved" }] });
  expect(close).toHaveBeenCalledBefore(post);
  expect(post.mock.calls).toEqual([[{ type: "pr.closed", pr: 7, reason: "conflict-unresolved", lease: null }]]);
  expect(log.mock.calls).toEqual([["sweeper: pr.closed event failed", { pr: 7 }]]);
  expect(log).toHaveBeenCalledBefore(save);
  expect(save.mock.calls.map(([body]) => JSON.parse(body))).toEqual([
    { version: 1, day: "2026-12-10", phase: "done", conflict_since: {} },
  ]);
});

it("checkpoints the close but rejects a synchronous event port throw without treating it as a rejection", async () => {
  const { post, log, save, run } = conflictSweep();
  const failure = new Error("event port threw");
  post.mockImplementation(() => { throw failure; });
  await expect(run()).rejects.toBe(failure);
  expect(log).not.toHaveBeenCalled();
  expect(JSON.parse(save.mock.calls[0]![0])).toMatchObject({ phase: "prs", cursor: "2", conflict_since: {} });
});

it("saves after a scan defect and gives a falsey final checkpoint rejection precedence", async () => {
  const { deps, save, run } = conflictSweep();
  deps.timeLeftMs = () => { throw new Error("deadline unavailable"); };
  save.mockRejectedValue(null);
  await expect(run()).rejects.toBeNull();
  expect(save).toHaveBeenCalledTimes(1);
});

it("does not post or clear conflict state when the close rejects", async () => {
  const { close, post, save, run } = conflictSweep();
  close.mockRejectedValue(false);
  await expect(run()).rejects.toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(JSON.parse(save.mock.calls[0]![0])).toMatchObject({ phase: "prs", cursor: "2", conflict_since: { 7: "2026-12-06" } });
});
