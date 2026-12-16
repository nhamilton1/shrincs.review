import { describe, expect, it } from "vitest";
import { MAX_ISSUE_PAGES, parseCheckpoint, reconcile, reconcileOnce } from "../reconciler/handler.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import type { ReconcilerDeps } from "../reconciler/ports.ts";

type IssuePage = { number: number; pull_request?: unknown }[];

function setup(pages: Record<string, Record<number, IssuePage>>, config: Partial<ReconcilerDeps["config"]> = {}) {
  let nowMs = Date.parse("2026-12-16T12:00:00Z");
  let stored: string | undefined;
  const requests: { label: string; page: number }[] = [];
  const invoked: number[] = [];
  const deps: ReconcilerDeps = {
    config: { lookbackHours: 24, maxRedeliveriesPerRun: 5, maxPages: 2, maxResyncPerRun: 10, pageSize: 1, maxIssuePages: 2, ...config },
    broker: {
      listHookDeliveries: async () => ({ deliveries: [] }),
      redeliverHookDelivery: async () => {},
      listIssues: async ({ labels, page }) => {
        requests.push({ label: labels, page });
        return pages[labels]?.[page] ?? [];
      },
    },
    checkpoint: { getObject: async () => stored, putObject: async (body) => void (stored = body) },
    taskApiReachable: async () => true,
    invokeHygiene: async (ev: NormalizedEvent) => void invoked.push(ev.pr!.number),
    now: () => new Date(nowMs),
    sleep: async () => {},
    log: () => {},
  };
  return {
    deps,
    requests,
    invoked,
    stored: () => stored,
    advance: (ms: number) => void (nowMs += ms),
  };
}

describe("reconciler resync page progress", () => {
  it("spends the listing budget once per page when the forward scan meets a revisit", async () => {
    const lease = "hygiene:lease-unverified";
    const { deps, requests, advance } = setup({
      [lease]: { 1: [{ number: 1, pull_request: {} }, { number: 2, pull_request: {} }] },
    }, { pageSize: 3, maxIssuePages: 8, maxResyncPerRun: 1 });
    expect((await reconcile(deps)).resynced).toEqual([1]);
    requests.length = 0;
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([2]);
    expect(requests.filter((r) => r.label === lease)).toEqual([{ label: lease, page: 1 }]);
  });

  it("reaches pages past one run's shared page budget across runs instead of restarting at page 1", async () => {
    const lease = "hygiene:lease-unverified";
    const author = "hygiene:author-unverified";
    const { deps, invoked, advance, stored } = setup({
      [lease]: {
        1: [{ number: 1, pull_request: {} }],
        2: [{ number: 2, pull_request: {} }],
        3: [{ number: 3, pull_request: {} }],
        4: [{ number: 4, pull_request: {} }],
      },
      [author]: {
        1: [{ number: 101, pull_request: {} }],
        2: [{ number: 102, pull_request: {} }],
        3: [{ number: 103, pull_request: {} }],
      },
    });
    const batches: number[][] = [];
    for (let run = 0; run < 4; run++) {
      batches.push((await reconcile(deps)).resynced);
      advance(15 * 60_000);
    }
    expect(batches).toEqual([[1, 101], [2, 102], [3, 103], [4]]);
    expect(invoked.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 101, 102, 103]);
    expect(parseCheckpoint(stored()).resync_pages).toEqual({ [lease]: 5 });
  });

  it("rotates labels under a one-page shared budget so the second label is not starved", async () => {
    const lease = "hygiene:lease-unverified";
    const author = "hygiene:author-unverified";
    const { deps, requests, invoked, advance } = setup({
      [lease]: {
        1: [{ number: 1, pull_request: {} }],
        2: [],
      },
      [author]: {
        1: [{ number: 101, pull_request: {} }],
        2: [{ number: 102, pull_request: {} }],
        3: [{ number: 103, pull_request: {} }],
        4: [{ number: 104, pull_request: {} }],
      },
    }, { maxIssuePages: 1 });
    for (let run = 0; run < 6; run++) {
      await reconcile(deps);
      advance(15 * 60_000);
    }
    expect(requests).toEqual([
      { label: lease, page: 1 },
      { label: author, page: 1 },
      { label: lease, page: 2 },
      { label: author, page: 2 },
      { label: lease, page: 1 },
      { label: author, page: 3 },
    ]);
    expect(invoked).toEqual([1, 101, 102, 1, 103]);
  });

  it("wraps at the broker's page clamp instead of requesting page 11 forever", async () => {
    const lease = "hygiene:lease-unverified";
    const byPage: Record<number, IssuePage> = {};
    for (let page = 1; page <= MAX_ISSUE_PAGES + 2; page++) byPage[page] = [{ number: page, pull_request: {} }];
    const { deps, requests, invoked, advance } = setup({ [lease]: byPage }, { maxIssuePages: 3 });
    for (let run = 0; run < 5; run++) {
      await reconcile(deps);
      advance(15 * 60_000);
    }
    expect(Math.max(...requests.map((r) => r.page))).toBeLessThanOrEqual(MAX_ISSUE_PAGES);
    expect(invoked.sort((a, b) => a - b)).toEqual(Array.from({ length: MAX_ISSUE_PAGES }, (_, i) => i + 1));
    requests.length = 0;
    await reconcile(deps);
    expect(requests).toContainEqual({ label: lease, page: 1 });
  });

  it("resets a label to page 1 after its final short page so new holds are seen", async () => {
    const lease = "hygiene:lease-unverified";
    const leasePages: Record<number, IssuePage> = {
      1: [{ number: 1, pull_request: {} }],
      2: [{ number: 2, pull_request: {} }],
    };
    const { deps, requests, invoked, advance } = setup({ [lease]: leasePages }, { maxIssuePages: 1 });
    const leaseRequests = () => requests.filter((r) => r.label === lease).map((r) => r.page);
    expect((await reconcile(deps)).resynced).toEqual([1]);
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([]); // author-unverified turn
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([2]);
    expect(leaseRequests()).toEqual([1, 2]);
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([]); // author-unverified turn
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([]);
    expect(requests.at(-1)).toEqual({ label: lease, page: 3 });
    expect(leaseRequests()).toEqual([1, 2, 3]);
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([]); // author-unverified turn
    leasePages[1] = [{ number: 99, pull_request: {} }];
    advance(15 * 60_000);
    expect((await reconcile(deps)).resynced).toEqual([99]);
    expect(requests.at(-1)).toEqual({ label: lease, page: 1 });
    expect(leaseRequests()).toEqual([1, 2, 3, 1]);
    expect(invoked).toEqual([1, 2, 99]);
  });

  it.each(["removed label", "closed PR"])(
    "revalidates deferred work from the current open+held listing before retrying (%s)",
    async () => {
      const lease = "hygiene:lease-unverified";
      const leasePages: Record<number, IssuePage> = {
        1: [{ number: 1, pull_request: {} }, { number: 2, pull_request: {} }],
        2: [],
      };
      const { deps, requests, invoked, advance, stored } = setup({
        [lease]: leasePages,
      }, { maxIssuePages: 2, maxResyncPerRun: 1, pageSize: 2 });
      expect((await reconcile(deps)).resynced).toEqual([1]);
      expect(parseCheckpoint(stored()).resync_pages?.[lease]).toBe(2);
      expect(parseCheckpoint(stored()).resync_revisit_pages?.[lease]).toEqual([1]);
      // PR 2 no longer appears in the fresh open+label listing: its label was removed or the PR was closed.
      leasePages[1] = [{ number: 1, pull_request: {} }];
      requests.length = 0;
      advance(15 * 60_000);
      const second = await reconcile(deps);
      expect(second.resynced).toEqual([]);
      expect(invoked).toEqual([1]);
      expect(requests).toContainEqual({ label: lease, page: 1 });
      expect(parseCheckpoint(stored()).resync_revisit_pages).toBeUndefined();
    },
  );

  it("re-lists deferred work after a run stops on the Lambda time budget", async () => {
    const lease = "hygiene:lease-unverified";
    const { deps, invoked, advance, stored } = setup({
      [lease]: {
        1: [{ number: 1, pull_request: {} }, { number: 2, pull_request: {} }, { number: 3, pull_request: {} }],
        2: [],
      },
    }, { maxIssuePages: 2, maxResyncPerRun: 10, pageSize: 3 });
    let remaining = 120_000;
    deps.remainingMs = () => remaining;
    const baseInvoke = deps.invokeHygiene;
    deps.invokeHygiene = async (ev: NormalizedEvent) => {
      await baseInvoke(ev);
      if (ev.pr?.number === 1) remaining = 9_999;
    };
    const first = await reconcile(deps);
    expect(first.resynced).toEqual([1]);
    expect(first.truncated).toBe(true);
    expect(parseCheckpoint(stored()).resync_pages?.[lease]).toBe(2);
    expect(parseCheckpoint(stored()).resync_revisit_pages?.[lease]).toEqual([1]);
    remaining = 120_000;
    advance(15 * 60_000);
    const second = await reconcile(deps);
    expect(second.resynced).toEqual([2, 3]);
    expect(invoked).toEqual([1, 2, 3]);
  });

  it("counts failed dispatches toward the cap, scans forward, rotates and backs them off, then recovers on success", async () => {
    const lease = "hygiene:lease-unverified";
    const { deps, invoked, advance, stored } = setup({
      [lease]: {
        1: [{ number: 1, pull_request: {} }, { number: 2, pull_request: {} }],
        2: [{ number: 3, pull_request: {} }],
      },
    }, { maxIssuePages: 2, maxResyncPerRun: 1, pageSize: 2 });
    let failOne = true;
    deps.invokeHygiene = async (ev: NormalizedEvent) => {
      const pr = ev.pr!.number;
      invoked.push(pr);
      if (pr === 1 && failOne) throw new Error("dispatch unavailable");
    };

    const first = await reconcileOnce(deps);
    expect(invoked).toEqual([1]);
    expect(first.resynced).toEqual([]);
    expect(first.truncated).toBe(true); // the failed attempt consumed the run's cap
    let cp = parseCheckpoint(stored());
    expect(cp.resync_failures?.["1"]).toMatchObject({ attempts: 1 });
    expect(cp.resync_failures?.["1"]?.retry_at).toBeUndefined();
    expect(cp.resync_pages?.[lease]).toBe(2);
    expect(cp.resync_revisit_pages?.[lease]).toEqual([1]);

    advance(15 * 60_000);
    const second = await reconcile(deps);
    expect(invoked).toEqual([1, 2]); // PR 2 rotates ahead of the still-failing PR 1 on the revisit turn
    expect(second.resynced).toEqual([2]);
    cp = parseCheckpoint(stored());
    expect(cp.resync_failures?.["1"]).toMatchObject({ attempts: 1 });
    expect(cp.resync_revisit_pages?.[lease]).toEqual([1]); // PR 1 is still deferred

    advance(15 * 60_000);
    const third = await reconcile(deps);
    expect(invoked).toEqual([1, 2, 3]); // the forward scan reaches page 2 despite the pending revisit
    expect(third.resynced).toEqual([3]);
    cp = parseCheckpoint(stored());
    expect(cp.resync_failures?.["1"]).toMatchObject({ attempts: 1 });
    expect(cp.resync_pages?.[lease]).toBeUndefined(); // short final page wraps the forward scan to page 1
    expect(cp.resync_revisit_pages?.[lease]).toEqual([1]);

    advance(15 * 60_000);
    const fourth = await reconcileOnce(deps);
    expect(invoked).toEqual([1, 2, 3, 1]);
    expect(fourth.resynced).toEqual([]);
    cp = parseCheckpoint(stored());
    expect(cp.resync_failures?.["1"]).toMatchObject({
      attempts: 2,
      retry_at: "2026-12-16T13:15:00.000Z",
    });
    expect(cp.resync_revisit_pages?.[lease]).toEqual([1]); // PR 2 was deferred by the cap
    failOne = false;

    advance(15 * 60_000);
    const fifth = await reconcile(deps);
    expect(invoked).toEqual([1, 2, 3, 1, 2]); // the backed-off PR 1 yields to PR 2
    expect(fifth.resynced).toEqual([2]);

    advance(15 * 60_000);
    const sixth = await reconcile(deps);
    expect(invoked).toEqual([1, 2, 3, 1, 2, 3]);
    expect(sixth.resynced).toEqual([3]);

    advance(15 * 60_000);
    const seventh = await reconcile(deps);
    expect(invoked).toEqual([1, 2, 3, 1, 2, 3, 1]);
    expect(seventh.resynced).toEqual([1]);
    expect(parseCheckpoint(stored()).resync_failures).toBeUndefined();
  });

  it("keeps scanning forward through a sustained backlog so later held pages are never starved", async () => {
    const lease = "hygiene:lease-unverified";
    const author = "hygiene:author-unverified";
    const leasePages: Record<number, IssuePage> = {
      1: [{ number: 1, pull_request: {} }, { number: 2, pull_request: {} }, { number: 3, pull_request: {} }],
      2: [{ number: 4, pull_request: {} }],
    };
    const { deps, requests, invoked, advance } = setup({ [lease]: leasePages, [author]: {} }, {
      maxIssuePages: 2,
      maxResyncPerRun: 1,
      pageSize: 3,
    });
    const lastDispatchedAt = new Map<number, number>();
    const batches: number[][] = [];
    for (let run = 0; run < 12; run++) {
      const now = deps.now().getTime();
      const result = await reconcile(deps);
      expect(result.errors).toEqual([]);
      expect(result.resynced.length).toBeLessThanOrEqual(1);
      for (const pr of result.resynced) {
        const prev = lastDispatchedAt.get(pr);
        if (prev !== undefined) expect(now - prev).toBeGreaterThanOrEqual(30 * 60_000);
        lastDispatchedAt.set(pr, now);
      }
      batches.push(result.resynced);
      advance(15 * 60_000);
    }
    // Every held page gets a turn in bounded time even though all dispatch invocations succeed and hold labels persist.
    expect(batches.slice(0, 4)).toEqual([[1], [2], [4], [3]]);
    expect(new Set(invoked)).toEqual(new Set([1, 2, 3, 4]));
    expect(requests.filter((r) => r.label === lease).map((r) => r.page)).toContain(2);
    expect(requests.length).toBeLessThanOrEqual(12 * 2);
    expect(invoked.length).toBe(12);
  });
});
