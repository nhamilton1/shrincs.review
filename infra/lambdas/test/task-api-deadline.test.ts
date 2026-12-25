// Shared Task API deadline: a hygiene evaluation must fail fast once its lookup budget is spent, not time out the
// invocation (2026-12-16 00:00 and 00:15 UTC resync waves).
import { describe, expect, it } from "vitest";
import { fakeFetch, jsonResponse } from "../lib/fakes.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { HYGIENE_API_LOOKUP_BUDGET_MS, lookupDeadline } from "../hygiene/lookup-budget.ts";

const NOW = new Date("2026-12-16T00:00:00Z");

describe("TaskApiClient shared lookup deadline", () => {
  it("fails immediately without dispatch once the deadline has passed", async () => {
    const fetch = fakeFetch();
    const api = new TaskApiClient({
      base: "https://api.shrincs.test",
      secret: async () => "internal-test-key",
      fetch,
      sleep: async () => {},
      now: () => NOW,
      deadline: () => Date.now() - 1,
    });
    await expect(api.verifyLease({ lease: "LSE-000001", holder: 1 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetch.requests).toHaveLength(0);
  });

  it("bounds an in-flight attempt to the remaining budget and does not dispatch another after it", async () => {
    const signals: AbortSignal[] = [];
    const started = Date.now();
    const fetch = async (_input: string, init: RequestInit = {}) => {
      signals.push(init.signal!);
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("HTTP request timed out", "TimeoutError")));
      });
    };
    const api = new TaskApiClient({
      base: "https://api.shrincs.test",
      secret: async () => "internal-test-key",
      fetch,
      sleep: async () => {},
      now: () => NOW,
      timeoutMs: 5_000,
      retries: 1,
      deadline: () => started + 80,
    });
    await expect(api.verifyLease({ lease: "LSE-000001", holder: 1 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(signals.length).toBeLessThanOrEqual(1);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("leaves a healthy call inside the budget unchanged", async () => {
    const fetch = fakeFetch(() => jsonResponse({ lease: "7", valid: true, reason: "ok", in_grace: false }));
    const api = new TaskApiClient({
      base: "https://api.shrincs.test",
      secret: async () => "internal-test-key",
      fetch,
      sleep: async () => {},
      now: () => NOW,
      deadline: () => Date.now() + HYGIENE_API_LOOKUP_BUDGET_MS,
    });
    expect((await api.verifyLease({ lease: "7", holder: 42 })).valid).toBe(true);
    expect(fetch.requests).toHaveLength(1);
  });

  it("keeps the hygiene lookup budget well below the 300 s Lambda timeout and shares one deadline", () => {
    // Must still cover the lease lookup's retry waits (2 + 5 + 10 s) against a healthy API.
    expect(HYGIENE_API_LOOKUP_BUDGET_MS).toBeGreaterThan(20_000);
    expect(HYGIENE_API_LOOKUP_BUDGET_MS).toBeLessThan(150_000);
    const deadline = lookupDeadline(1_000, 50);
    expect(deadline()).toBe(1_050);
    expect(deadline()).toBe(1_050);
  });
});
