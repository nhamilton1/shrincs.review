import { describe, expect, it } from "vitest";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { DEFAULT_RESYNC_COOLDOWN_MS, HEALTHZ_ATTEMPTS, HEALTHZ_RETRY_DELAY_MS, MAX_ISSUE_PAGES, ReconcilerRunError, failedDeliveries, parseCheckpoint, reconcile, reconcileOnce } from "../reconciler/handler.ts";
import { REQUIRED_ENV, configFromEnv } from "../reconciler/main.ts";
import { RedeliveryRefusedError, type HookDelivery, type ReconcilerDeps } from "../reconciler/ports.ts";
import { Clock } from "./dispatcher-fakes.ts";

const d = (id: number, guid: string, status: number, at: string): HookDelivery => ({ id: String(id), guid, delivered_at: at, redelivery: false, status_code: status, event: "pull_request", action: "opened" });

function setup(deliveries: HookDelivery[], over: { reachable?: boolean; issues?: { number: number; pull_request?: unknown }[]; pageSize?: number } = {}) {
  const clock = new Clock();
  let stored: string | undefined;
  const calls = { redelivered: [] as string[], hygiene: [] as NormalizedEvent[], pages: 0 };
  const pageSize = over.pageSize ?? 100;
  const deps: ReconcilerDeps = {
    config: { lookbackHours: 24, maxRedeliveriesPerRun: 50, maxPages: 10, maxResyncPerRun: 20, pageSize },
    broker: {
      listHookDeliveries: async ({ cursor }) => {
        calls.pages++;
        const start = cursor ? Number(cursor) : 0;
        const page = deliveries.slice(start, start + pageSize);
        return { deliveries: page, ...(start + pageSize < deliveries.length ? { next_cursor: String(start + pageSize) } : {}) };
      },
      redeliverHookDelivery: async (id) => void calls.redelivered.push(id),
      listIssues: async ({ page }) => (page === 1 ? over.issues ?? [] : []),
    },
    checkpoint: { getObject: async () => stored, putObject: async (b) => void (stored = b) },
    taskApiReachable: async () => over.reachable ?? false,
    invokeHygiene: async (ev) => void calls.hygiene.push(ev),
    now: clock.now,
    sleep: async () => {},
    log: () => {},
  };
  return { deps, calls, clock, stored: () => stored };
}

describe("reconciler", () => {
  it("finds guids with no 2xx attempt inside the window", () => {
    const since = Date.parse("2026-12-10T00:00:00Z");
    const ds = [
      d(5, "g1", 500, "2026-12-10T10:00:00Z"), d(4, "g1", 0, "2026-12-10T09:00:00Z"),
      d(3, "g2", 500, "2026-12-10T08:00:00Z"), d(2, "g2", 202, "2026-12-10T08:30:00Z"),
      d(1, "g3", 401, "2026-12-09T10:00:00Z"),
    ];
    expect(failedDeliveries(ds, since)).toEqual([{ guid: "g1", id: "5" }]);
  });

  it("redelivers each failed delivery once across runs (checkpoint)", async () => {
    const { deps, calls, stored } = setup([d(2, "g1", 502, "2026-12-10T11:00:00Z"), d(1, "g2", 200, "2026-12-10T10:00:00Z")]);
    expect((await reconcile(deps)).redelivered).toEqual(["g1"]);
    expect(calls.redelivered).toEqual(["2"]);
    expect(JSON.parse(stored()!).redelivered.g1).toBe("2026-12-10T12:00:00.000Z");
    expect((await reconcile(deps)).redelivered).toEqual([]);
    expect(calls.redelivered).toEqual(["2"]);
  });

  it("pages until the window ends and bounds redeliveries per run", async () => {
    const ds = Array.from({ length: 30 }, (_, i) => d(100 - i, `g${i}`, 500, new Date(Date.parse("2026-12-10T11:59:00Z") - i * 3_600_000).toISOString()));
    const { deps, calls } = setup(ds, { pageSize: 10 });
    deps.config.maxRedeliveriesPerRun = 5;
    const r = await reconcile(deps);
    expect(calls.pages).toBe(3); // the third page reaches past 24 h
    expect(r.redelivered).toHaveLength(5);
    expect(r.redelivered[0]).toBe("g23"); // oldest failure inside the window first
    expect(r.truncated).toBe(true);
  });

  it("checks new arrivals before resuming history and remembers successful retries across batches", async () => {
    const { deps, calls, clock } = setup([]);
    deps.config.maxPages = 2;
    const seen: (string | undefined)[] = [];
    deps.broker.listHookDeliveries = async ({ cursor }) => {
      seen.push(cursor);
      if (cursor === "older") return {
        deliveries: [d(2, "recovered", 502, "2026-12-10T10:00:00Z"), d(1, "missed", 502, "2026-12-10T09:00:00Z")],
      };
      if (cursor === "middle") return { deliveries: [d(3, "ok", 200, "2026-12-10T11:30:00Z")], next_cursor: "older" };
      return {
        deliveries: [
          ...(seen.length > 1 ? [d(5, "fresh", 502, "2026-12-10T12:05:00Z")] : []),
          { ...d(4, "recovered", 200, "2026-12-10T11:55:00Z"), redelivery: true },
        ],
        next_cursor: "middle",
      };
    };
    expect(await reconcile(deps)).toMatchObject({ truncated: true, delivery_scan_truncated: true, redelivered: [] });
    clock.advance(900_000);
    expect(await reconcile(deps)).toMatchObject({ truncated: false, redelivered: ["missed", "fresh"] });
    expect(seen).toEqual([undefined, "middle", undefined, "older"]);
    expect(calls.redelivered).toEqual(["1", "5"]);
  });

  it("saves the continuation and pending work when the Lambda runtime runs low", async () => {
    const { deps, calls, stored } = setup([d(2, "a", 502, "2026-12-10T11:50:00Z"), d(1, "b", 502, "2026-12-10T11:40:00Z")], { pageSize: 1 });
    deps.remainingMs = () => 40_000;
    expect(await reconcile(deps)).toMatchObject({ pending_redeliveries: 1, delivery_scan_truncated: true });
    expect(parseCheckpoint(stored()).backfill_cursor).toBe("1");
    expect(calls.redelivered).toEqual([]);
    deps.remainingMs = () => 240_000;
    expect(await reconcile(deps)).toMatchObject({ pending_redeliveries: 0, redelivered: ["b", "a"] });
  });

  it("keeps overflow after the listing moves on and cancels a pending retry after a 2xx", async () => {
    const rows = [d(3, "fixed", 502, "2026-12-10T11:50:00Z"), d(2, "pending", 502, "2026-12-10T11:40:00Z"), d(1, "old", 502, "2026-12-10T11:30:00Z")];
    const { deps, calls } = setup(rows);
    deps.config.maxRedeliveriesPerRun = 1;
    expect(await reconcile(deps)).toMatchObject({ pending_redeliveries: 2, redelivered: ["old"] });
    rows.splice(0, rows.length, { ...d(4, "fixed", 200, "2026-12-10T11:59:00Z"), redelivery: true });
    expect(await reconcile(deps)).toMatchObject({ pending_redeliveries: 0, redelivered: ["pending"] });
    expect(calls.redelivered).toEqual(["1", "2"]);
  });

  it("stops dispatching as the budget falls and checkpoints only settled work", async () => {
    const { deps, calls, stored } = setup([
      d(1, "first", 500, "2026-12-10T10:00:00Z"), d(2, "later", 500, "2026-12-10T11:00:00Z"),
    ], { reachable: true, issues: [7, 8].map((number) => ({ number, pull_request: {} })) });
    let remaining = 50_000;
    deps.remainingMs = () => remaining;
    deps.broker.redeliverHookDelivery = async (id) => {
      calls.redelivered.push(id);
      await Promise.resolve();
      remaining = 45_000;
    };
    deps.invokeHygiene = async (ev) => {
      calls.hygiene.push(ev);
      await Promise.resolve();
      remaining = 9_999;
    };
    expect(await reconcile(deps)).toMatchObject({ truncated: true, pending_redeliveries: 1, resynced: [7] });
    expect(calls.redelivered).toEqual(["1"]);
    expect(calls.hygiene).toHaveLength(1);
    expect(parseCheckpoint(stored()).pending?.map((row) => row.guid)).toEqual(["later"]);
    expect(Object.keys(parseCheckpoint(stored()).resynced!)).toEqual(["7"]);
  });

  it("propagates the original checkpoint error without replaying mutations or saving after a failed read", async () => {
    const { deps, calls } = setup([d(1, "first", 500, "2026-12-10T10:00:00Z")]);
    const failure = new Error("checkpoint unavailable");
    let writes = 0;
    deps.checkpoint.putObject = async () => { writes++; throw failure; };
    await expect(reconcile(deps)).rejects.toBe(failure);
    deps.checkpoint.getObject = () => { throw failure; };
    await expect(reconcile(deps)).rejects.toBe(failure);
    expect(writes).toBe(1);
    expect(calls.redelivered).toEqual(["1"]);
  });

  it("saves the checkpoint even when a redelivery call fails", async () => {
    const { deps, stored } = setup([d(3, "a", 500, "2026-12-10T10:00:00Z"), d(2, "b", 500, "2026-12-10T11:00:00Z")]);
    let n = 0;
    deps.broker.redeliverHookDelivery = async () => { if (++n === 2) throw new Error("502"); };
    await expect(reconcile(deps)).rejects.toThrow("502");
    expect(Object.keys(JSON.parse(stored()!).redelivered)).toEqual(["a"]);
  });

  it("logs and counts per-delivery failures, finishes the run (re-sync too) and only then fails it (ADR 5061)", async () => {
    const ds = [d(4, "gone", 500, "2026-12-10T09:00:00Z"), d(3, "busy", 500, "2026-12-10T10:00:00Z"), d(2, "ok", 500, "2026-12-10T11:00:00Z")];
    const { deps, calls, stored } = setup(ds, { reachable: true, issues: [{ number: 7, pull_request: {} }] });
    const lines: { msg: string; data?: Record<string, unknown> }[] = [];
    deps.warn = (msg, data) => void lines.push({ msg, data });
    deps.error = (msg, data) => void lines.push({ msg, data });
    deps.broker.redeliverHookDelivery = async (id) => {
      if (id === "4") throw new RedeliveryRefusedError(id, 422); // too old: never again
      if (id === "3") throw new RedeliveryRefusedError(id, 502); // transient: next run
      calls.redelivered.push(id);
    };
    const r = await reconcileOnce(deps);
    expect(r).toMatchObject({ redelivered: ["ok"], resynced: [7], redeliver_refused: 1, redeliver_failed: 1 });
    expect(r.errors).toHaveLength(1);
    expect(lines.map((l) => l.msg)).toEqual(["reconciler.redeliver-refused", "reconciler.redeliver-failed"]);
    expect(Object.keys(JSON.parse(stored()!).redelivered).sort()).toEqual(["gone", "ok"]);
    await expect(reconcile(deps)).rejects.toBeInstanceOf(ReconcilerRunError); // busy is retried and fails again
    deps.broker.redeliverHookDelivery = async () => {};
    expect((await reconcile(deps)).redelivered).toEqual(["busy"]);
  });

  it("stops redelivering when the broker itself fails, but still saves, re-syncs and reports", async () => {
    const ds = [d(3, "a", 500, "2026-12-10T10:00:00Z"), d(2, "b", 500, "2026-12-10T11:00:00Z")];
    const { deps, calls } = setup(ds, { reachable: true, issues: [{ number: 7, pull_request: {} }] });
    let n = 0;
    deps.broker.redeliverHookDelivery = async () => {
      n++;
      throw new Error("lambda broker-reconciler failed: Unhandled");
    };
    const err = await reconcile(deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReconcilerRunError);
    expect((err as ReconcilerRunError).result).toMatchObject({ redelivered: [], resynced: [7], redeliver_failed: 1 });
    expect(n).toBe(1);
    expect(calls.hygiene).toHaveLength(1);
  });

  it("a failed delivery listing is reported but does not skip the re-sync", async () => {
    const { deps, calls } = setup([], { reachable: true, issues: [{ number: 8, pull_request: {} }] });
    deps.broker.listHookDeliveries = async () => {
      throw new Error("boom");
    };
    const r = await reconcileOnce(deps);
    expect(r.errors).toEqual(["list-deliveries: Error: boom"]);
    expect(calls.hygiene.map((e) => e.pr?.number)).toEqual([8]);
  });

  it("re-runs hygiene on lease-unverified PRs only when the Task API is back (REQ-564)", async () => {
    const issues = [{ number: 5, pull_request: {} }, { number: 6 }];
    const down = setup([], { reachable: false, issues });
    expect((await reconcile(down.deps)).resynced).toEqual([]);
    const up = setup([], { reachable: true, issues });
    const r = await reconcile(up.deps);
    expect(r.resynced).toEqual([5]);
    expect(up.calls.hygiene[0]).toMatchObject({ kind: "pull_request.edited", pr: { number: 5, state: "open" } });
    expect(up.calls.hygiene[0]!.delivery).toMatch(/^[A-Za-z0-9-]{1,100}$/);
  });

  it("replaces a corrupt checkpoint and prunes old entries", async () => {
    expect(parseCheckpoint("{nope")).toEqual({ version: 1, redelivered: {}, resynced: {} });
    const { deps, stored } = setup([]);
    deps.checkpoint.getObject = async () => JSON.stringify({ version: 1, redelivered: { old: "2026-12-01T00:00:00Z", recent: "2026-12-10T01:00:00Z" } });
    await reconcile(deps);
    expect(Object.keys(JSON.parse(stored()!).redelivered)).toEqual(["recent"]);
  });

  it("propagates broker-reported truncation even without next_cursor and logs a warning", async () => {
    const { deps } = setup([]);
    const warns: string[] = [];
    deps.warn = (m) => void warns.push(m);
    deps.broker.listHookDeliveries = async () => ({
      deliveries: [d(1, "g1", 200, "2026-12-10T11:00:00Z")],
      truncated: true,
    });
    const r = await reconcile(deps);
    expect(r.truncated).toBe(true);
    expect(warns).toContain("reconciler.deliveries-truncated");
  });

  it("stops listIssues pagination at MAX_ISSUE_PAGES to avoid an infinite loop on broker page clamping", async () => {
    const { deps } = setup([], { reachable: true, pageSize: 2 });
    const seen: { label: string; page: number }[] = [];
    const warns: string[] = [];
    deps.warn = (m) => void warns.push(m);
    // Simulate a clamped broker returning 2 non-PR issues forever.
    deps.broker.listIssues = async ({ labels, page }) => {
      seen.push({ label: labels, page });
      return [{ number: 1000 + page }, { number: 2000 + page }];
    };
    const r = await reconcile(deps);
    expect(seen).toHaveLength(MAX_ISSUE_PAGES);
    expect(seen.filter((s) => s.label === "hygiene:lease-unverified").map((s) => s.page)).toEqual([1, 2, 3, 4, 5]);
    expect(seen.filter((s) => s.label === "hygiene:author-unverified").map((s) => s.page)).toEqual([1, 2, 3, 4, 5]);
    expect(r.resynced).toEqual([]);
    expect(r.truncated).toBe(true);
    expect(warns).toContain("reconciler.resync-pages-capped");
  });

  it("does not let a full lease-unverified backlog starve author-unverified holds", async () => {
    const { deps, calls } = setup([], { reachable: true, pageSize: 1 });
    deps.config.maxIssuePages = 2;
    const requested: { label: string; page: number }[] = [];
    deps.broker.listIssues = async ({ labels, page }) => {
      requested.push({ label: labels, page });
      if (labels === "hygiene:lease-unverified") return page <= 2 ? [{ number: page, pull_request: {} }] : [];
      return page === 1 ? [{ number: 99, pull_request: {} }] : [];
    };
    const r = await reconcile(deps);
    expect(requested.slice(0, 2)).toEqual([
      { label: "hygiene:lease-unverified", page: 1 },
      { label: "hygiene:author-unverified", page: 1 },
    ]);
    expect(calls.hygiene.map((e) => e.pr?.number)).toEqual([1, 99]);
    expect(r.resynced).toEqual([1, 99]);
  });

  it("reports the skipped author-unverified label when a short lease-unverified page uses the last page", async () => {
    const { deps, calls } = setup([], { reachable: true, pageSize: 10 });
    deps.config.maxIssuePages = 1;
    const events: { msg: string; data?: Record<string, unknown> }[] = [];
    deps.warn = (msg, data) => void events.push({ msg, data });
    deps.broker.listIssues = async ({ labels }) => labels === "hygiene:lease-unverified" ? [{ number: 7, pull_request: {} }] : [{ number: 8, pull_request: {} }];
    const r = await reconcile(deps);
    expect(calls.hygiene.map((e) => e.pr?.number)).toEqual([7]);
    expect(r).toMatchObject({ truncated: true, resynced: [7] });
    expect(events).toContainEqual({ msg: "reconciler.resync-pages-capped", data: { max_issue_pages: 1 } });
    expect(events).toContainEqual({
      msg: "reconciler.resync-label-skipped",
      data: { label: "hygiene:author-unverified", reason: "pages-capped", max_issue_pages: 1 },
    });
  });

  it("isolates failed hygiene calls and keeps successful cooldowns through a later page failure", async () => {
    const { deps, calls, stored } = setup([], { reachable: true, pageSize: 3 });
    deps.broker.listIssues = async ({ page }) => {
      if (page === 2) throw new Error("page unavailable");
      return [1, 1, 2].map((number) => ({ number, pull_request: {} }));
    };
    deps.invokeHygiene = async (ev) => {
      calls.hygiene.push(ev);
      if (ev.pr?.number === 1) throw new Error("invoke failed");
    };
    expect((await reconcileOnce(deps)).errors).toEqual(["resync pr 1: Error: invoke failed", "resync: Error: page unavailable"]);
    expect(Object.keys(parseCheckpoint(stored()).resynced!)).toEqual(["2"]);
    await reconcileOnce(deps);
    expect(calls.hygiene.map((ev) => ev.pr?.number)).toEqual([1, 2, 1]);
  });

  it("caps lease-unverified resyncs per run and avoids starving later PRs across runs via cooldown", async () => {
    const issues = [1, 2, 3, 4].map((number) => ({ number, pull_request: {} }));
    const { deps, clock } = setup([], { reachable: true, issues });
    deps.config.maxResyncPerRun = 2;
    const r1 = await reconcile(deps);
    expect(r1.resynced).toEqual([1, 2]);
    expect(r1.truncated).toBe(true);
    // 15 minutes later (< 30m cooldown): PRs 1 & 2 are skipped, so PRs 3 & 4 get their turn.
    clock.advance(15 * 60_000);
    const r2 = await reconcile(deps);
    expect(r2.resynced).toEqual([3, 4]);
    expect(r2.truncated).toBe(false);
    // Once cooldown expires, still-unverified PRs 1 & 2 are retried again.
    clock.advance(DEFAULT_RESYNC_COOLDOWN_MS);
    const r3 = await reconcile(deps);
    expect(r3.resynced).toEqual([1, 2]);
  });

  it("gives every held PR a turn before any PR is asked a second time (issue 13252)", async () => {
    // Five PRs stay labelled, the cap is two, and a run starts every 15 minutes: the reported case.
    const issues = [1, 2, 3, 4, 5].map((number) => ({ number, pull_request: {} }));
    const { deps, clock } = setup([], { reachable: true, issues });
    deps.config.maxResyncPerRun = 2;
    const lastAt = new Map<number, number>();
    const batches: number[][] = [];
    for (let run = 0; run < 8; run++) {
      const r = await reconcile(deps);
      expect(r.resynced.length).toBeLessThanOrEqual(2);
      for (const pr of r.resynced) {
        const prev = lastAt.get(pr);
        if (prev !== undefined) expect(clock.now().getTime() - prev).toBeGreaterThanOrEqual(DEFAULT_RESYNC_COOLDOWN_MS);
        lastAt.set(pr, clock.now().getTime());
      }
      batches.push(r.resynced);
      clock.advance(15 * 60_000);
    }
    // PR 5 runs at minute 30, before PRs 1 and 2 run again; after that the PR asked longest ago goes first.
    expect(batches.slice(0, 5)).toEqual([[1, 2], [3, 4], [5, 1], [2, 3], [4, 1]]);
    expect(new Set(batches.slice(0, 3).flat())).toEqual(new Set([1, 2, 3, 4, 5]));
  });

  it("chooses across pages: a PR on a later page that was never asked goes before one asked earlier", async () => {
    const { deps, clock } = setup([], { reachable: true, pageSize: 2 });
    deps.config.maxResyncPerRun = 2;
    const all = [1, 2, 3].map((number) => ({ number, pull_request: {} }));
    deps.broker.listIssues = async ({ page }) => all.slice((page - 1) * 2, page * 2);
    expect((await reconcile(deps)).resynced).toEqual([1, 2]);
    clock.advance(DEFAULT_RESYNC_COOLDOWN_MS);
    expect((await reconcile(deps)).resynced).toEqual([3, 1]);
  });

  it("main parses configuration with raised throughput defaults (maxResyncPerRun 150, maxRedeliveriesPerRun 200)", async () => {
    const env = Object.fromEntries(REQUIRED_ENV.map((k) => [k, "x"]));
    expect(configFromEnv(env)).toMatchObject({
      lookbackHours: 24,
      maxRedeliveriesPerRun: 200,
      maxResyncPerRun: 150,
      checkpointKey: "reconciler/checkpoint.json",
    });
    expect(configFromEnv({ ...env, MAX_RESYNC_PER_RUN: "25", MAX_REDELIVERIES_PER_RUN: "50" })).toMatchObject({
      maxRedeliveriesPerRun: 50,
      maxResyncPerRun: 25,
    });
  });

  it("retries taskApiReachable up to 3 times with 2 s sleeps before skipping resync", async () => {
    const issues = [{ number: 11, pull_request: {} }];
    const sleeps: number[] = [];
    let checks = 0;
    const { deps } = setup([], { issues });
    deps.sleep = async (ms) => void sleeps.push(ms);
    deps.taskApiReachable = async () => ++checks === 3;
    const r = await reconcile(deps);
    expect(checks).toBe(HEALTHZ_ATTEMPTS);
    expect(sleeps).toEqual([HEALTHZ_RETRY_DELAY_MS, HEALTHZ_RETRY_DELAY_MS]);
    expect(r.api_reachable).toBe(true);
    expect(r.resynced).toEqual([11]);
  });
});
