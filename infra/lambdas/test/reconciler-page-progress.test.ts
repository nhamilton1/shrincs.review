import { describe, expect, it } from "vitest";
import { MAX_ISSUE_PAGES, parseCheckpoint, reconcile } from "../reconciler/handler.ts";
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
});
