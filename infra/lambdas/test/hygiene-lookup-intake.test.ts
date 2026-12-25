// Recheck regressions for Dec 16 blockers 3 and 4: bounded lookup retries, a separate write budget, and
// fail-closed open-PR counts.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { fakeFetch, jsonResponse } from "../lib/fakes.ts";
import type { GitHubClient } from "../lib/github.ts";
import { TaskApiClient, TaskApiError } from "../lib/task-api.ts";
import {
  HYGIENE_API_LOOKUP_BUDGET_MS, HYGIENE_API_WRITE_BUDGET_MS, lookupDeadline, writeDeadline,
} from "../hygiene/lookup-budget.ts";
import {
  LEASE_RETRY_WAITS_MS, PeopleCache, makeTaskApiPort, verifyLeasePatientlyEffect, type TrustedConfig,
} from "../hygiene/adapters.ts";

const NOW = new Date("2026-12-16T00:00:00Z");
const trusted = { governance: { maintainers: [] } } as unknown as TrustedConfig;
const event = (kind = "pull_request.opened") => ({
  delivery: "d-1", kind, repo: "shrincsnet/shrincs.review", sender: { id: null, login: null },
  pr: { number: 5, author_id: 1, author_login: "alice" },
}) as unknown as NormalizedEvent;

describe("hygiene lookup and write budgets", () => {
  it("starts the write deadline at the first write, not at the start of the evaluation", () => {
    expect(HYGIENE_API_WRITE_BUDGET_MS).toBeGreaterThan(0);
    expect(lookupDeadline(1_000, HYGIENE_API_LOOKUP_BUDGET_MS)()).toBe(1_000 + HYGIENE_API_LOOKUP_BUDGET_MS);
    let clock = 1_000;
    const write = writeDeadline(60_000, () => clock);
    clock = 400_000; // a 400 s base-archive load before the first write
    expect(write()).toBe(460_000);
    clock = 450_000;
    expect(write()).toBe(460_000);
  });

  it("stops TaskApiClient retries at the lookup deadline without another dispatch or full backoff", async () => {
    const fetch = fakeFetch(() => jsonResponse({ error: "unavailable" }, 503));
    const deadlineAt = Date.now() + 40;
    const api = new TaskApiClient({
      base: "https://api.shrincs.test", secret: async () => "internal-test-key", fetch, now: () => NOW,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      retries: 2, deadline: () => deadlineAt,
    });
    const started = Date.now();
    await expect(api.verifyLease({ lease: "LSE-000001", holder: 1 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(700);
    expect(fetch.requests).toHaveLength(1);
    expect(api.deadlineAt()).toBeTypeOf("number");
  });

  it("stops adapter retry waits at the lookup deadline and keeps the last lookup error", async () => {
    const failure = new TaskApiError(504, "/internal/leases/verify", "http", "");
    let calls = 0;
    const started = Date.now();
    const deadlineAt = Date.now() + 40;
    await expect(Effect.runPromise(verifyLeasePatientlyEffect(async () => {
      calls++;
      throw failure;
    }, undefined, LEASE_RETRY_WAITS_MS, () => deadlineAt))).rejects.toBe(failure);
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(700);
  });

  it("does not retry after a wait the deadline cut short, even if the timer fires early", async () => {
    // A sleep that returns at once stands in for a timer firing before the clock reaches the deadline.
    const early = async () => {};
    const fetch = fakeFetch(() => jsonResponse({ error: "unavailable" }, 503));
    const deadlineAt = Date.now() + 5_000;
    const api = new TaskApiClient({
      base: "https://api.shrincs.test", secret: async () => "internal-test-key", fetch, now: () => NOW,
      sleep: early, retries: 2, deadline: () => deadlineAt,
    });
    // 5 s is longer than the first 250 ms backoff, so the first retry is not cut short and goes out.
    await expect(api.verifyLease({ lease: "LSE-000001", holder: 1 })).rejects.toBeDefined();
    expect(fetch.requests.length).toBeGreaterThan(1);

    const fetch2 = fakeFetch(() => jsonResponse({ error: "unavailable" }, 503));
    const near = Date.now() + 100;
    const api2 = new TaskApiClient({
      base: "https://api.shrincs.test", secret: async () => "internal-test-key", fetch: fetch2, now: () => NOW,
      sleep: early, retries: 2, deadline: () => near,
    });
    await expect(api2.verifyLease({ lease: "LSE-000001", holder: 1 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetch2.requests).toHaveLength(1);

    const failure = new TaskApiError(504, "/internal/leases/verify", "http", "");
    let calls = 0;
    await expect(Effect.runPromise(verifyLeasePatientlyEffect(async () => {
      calls++;
      throw failure;
    }, early, [60_000, 60_000], () => Date.now() + 100))).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it("PeopleCache does not dispatch a lookup once the shared deadline has passed", async () => {
    let calls = 0;
    const api = {
      people: async () => {
        calls++;
        return { people: [] };
      },
      deadlineAt: () => 0,
    } as unknown as TaskApiClient;
    await expect(new PeopleCache().get(api, async () => {})).rejects.toMatchObject({ name: "TimeoutError" });
    expect(calls).toBe(0);
  });

  it("keeps an unknown GitHub open-PR count as a retryable error instead of zero", async () => {
    const api = {
      publicGet: async () => ({ people: [{ id: 1, login: "alice", tier: "T2" as const }, { id: 2, login: "bad login!", tier: "T1" as const }] }),
    } as unknown as TaskApiClient;
    const gh = {
      repo: "shrincsnet/shrincs.review",
      searchIssuesCount: async () => { throw new Error("search rate limited"); },
      listOpenPrNumbers: async () => { throw new Error("issues outage"); },
    } as unknown as GitHubClient;
    const port = makeTaskApiPort(api, gh, new PeopleCache(), trusted, event());
    await expect(port.person(1)).rejects.toThrow("issues outage");
    await expect(port.person(2)).rejects.toThrow("open-pr count unavailable");
    const closedPort = makeTaskApiPort(api, gh, new PeopleCache(), trusted, event("pull_request.closed"));
    await expect(closedPort.person(1)).rejects.toThrow("issues outage");
  });
});
