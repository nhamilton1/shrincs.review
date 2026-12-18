// Effect-level tests for merge-queue direct-merge retry, check-run pagination,
// GraphQL fallback, and handler Clock-driven policy caching & core rate-limit deferral.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { AnonymousTokenSource } from "../lib/broker-client.ts";
import { FakeInvoker, fakeFetch, jsonResponse, MemoryObjectStore } from "../lib/fakes.ts";
import type { Logger } from "../lib/env.ts";

const makeTestLogger = (overrides: Partial<Pick<Logger, "info" | "warn" | "error">> = {}): Logger => {
  const logger: Logger = {
    debug: () => {},
    info: overrides.info ?? (() => {}),
    warn: overrides.warn ?? (() => {}),
    error: overrides.error ?? (() => {}),
    child: () => logger,
  };
  return logger;
};
import { BudgetExhaustedError, GitHubClient, GitHubError, RateLimitedError } from "../lib/github.ts";
import {
  DIRECT_MERGE_RETRY_DELAYS_MS,
  DIRECT_MERGE_RETRY_JITTER_MS,
  githubPort,
  listCheckRunsForRefEffect,
  makeMergeQueueHandler,
  makeMergeQueueHandlerEffect,
  MAX_CHECK_RUN_PAGES,
  MAX_CORE_DEFER_MS,
  mergePullRequestEffect,
  POLICY_CACHE_MS,
  SCAN_CURSOR_KEY,
} from "../merge-queue/main.ts";

const REPO = "shrincsnet/shrincs.review";
const GH = "https://api.github.test";
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const BASE_ENV = {
  AWS_REGION: "us-east-1",
  CONTENT_REPO: REPO,
  BROKER_FUNCTION_NAME: "broker-merge",
  GITHUB_API_BASE: GH,
};

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
}

/** Drain Node microtasks + ReadableStream ticks from `GitHubClient` without any real-time sleep. */
const flushTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

const brokerToken = () => ({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });

function makeGh(fetchFn: ReturnType<typeof fakeFetch>, maxRetries = 0) {
  return new GitHubClient({
    repo: REPO,
    baseUrl: GH,
    tokens: new AnonymousTokenSource(),
    fetch: fetchFn,
    maxRetries,
  });
}

describe("mergePullRequestEffect (TestClock)", () => {
  it("steps through exact DIRECT_MERGE_RETRY_DELAYS_MS before succeeding", async () => {
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      if (calls <= DIRECT_MERGE_RETRY_DELAYS_MS.length) {
        return jsonResponse(
          { message: calls % 2 === 1 ? "Base branch was modified. Review and try the merge again." : "Merge already in progress" },
          calls % 2 === 1 ? 405 : 409,
        );
      }
      return jsonResponse({ merged: true }, 200);
    });
    const gh = makeGh(f);
    const warn = vi.fn();

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mergePullRequestEffect({
        gh,
        repo: REPO,
        pullNumber: 42,
        expectedHeadOid: SHA,
        warn,
        random: () => 0,
      }));
      yield* flushTurn;
      expect(calls).toBe(1);

      for (let i = 0; i < DIRECT_MERGE_RETRY_DELAYS_MS.length; i++) {
        const delay = DIRECT_MERGE_RETRY_DELAYS_MS[i]!;
        yield* TestClock.adjust(delay - 1);
        yield* flushTurn;
        expect(calls).toBe(i + 1);
        yield* TestClock.adjust(1);
        yield* flushTurn;
        expect(calls).toBe(i + 2);
      }

      const result = yield* Fiber.join(fiber);
      expect(result).toBe("merged");
    }));

    expect(warn).not.toHaveBeenCalled();
    expect(f.requests).toHaveLength(DIRECT_MERGE_RETRY_DELAYS_MS.length + 1);
    expect(JSON.parse(f.requests[0]!.body)).toEqual({ merge_method: "squash", sha: SHA });
  });

  it("applies bounded jitter on top of base retry delays", async () => {
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      if (calls === 1) return jsonResponse({ message: "Base branch was modified" }, 405);
      return jsonResponse({ merged: true }, 200);
    });
    const gh = makeGh(f);
    const expectedDelay = DIRECT_MERGE_RETRY_DELAYS_MS[0]! + Math.floor(0.5 * DIRECT_MERGE_RETRY_JITTER_MS);

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mergePullRequestEffect({
        gh,
        repo: REPO,
        pullNumber: 7,
        expectedHeadOid: SHA,
        random: () => 0.5,
      }));
      yield* flushTurn;
      expect(calls).toBe(1);

      yield* TestClock.adjust(expectedDelay - 1);
      yield* flushTurn;
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(calls).toBe(2);

      expect(yield* Fiber.join(fiber)).toBe("merged");
    }));
  });

  it("exhausts all transient race retries, warns once with truncated message, and returns conflict", async () => {
    const longMsg = `Base branch was modified ${"x".repeat(300)}`;
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      return jsonResponse({ message: longMsg }, 405);
    });
    const gh = makeGh(f);
    const warn = vi.fn();

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mergePullRequestEffect({
        gh,
        repo: REPO,
        pullNumber: 12,
        expectedHeadOid: SHA,
        warn,
        random: () => 0,
      }));
      yield* flushTurn;
      expect(calls).toBe(1);

      for (const delay of DIRECT_MERGE_RETRY_DELAYS_MS) {
        yield* TestClock.adjust(delay);
        yield* flushTurn;
      }

      const result = yield* Fiber.join(fiber);
      expect(result).toBe("conflict");
    }));

    expect(calls).toBe(DIRECT_MERGE_RETRY_DELAYS_MS.length + 1);
    expect(warn).toHaveBeenCalledExactlyOnceWith("merge-queue.direct-merge-rejected", {
      pr: 12,
      status: 405,
      message: longMsg.slice(0, 200),
    });
  });

  it.each([
    { label: "409 non-race", status: 409, body: { message: "Head branch was modified" }, expected: "conflict" },
    { label: "405 non-race", status: 405, body: { message: "Pull Request is not mergeable" }, expected: "unprocessable" },
    { label: "422 unprocessable", status: 422, body: { message: "Required status check expected" }, expected: "unprocessable" },
    { label: "200 merged=false", status: 200, body: { merged: false, message: "not merged" }, expected: "unprocessable" },
  ])("does not retry $label and advances zero clock time", async ({ status, body, expected }) => {
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      return jsonResponse(body, status);
    });
    const gh = makeGh(f);
    const warn = vi.fn();

    const result = await runWithTestClock(mergePullRequestEffect({
      gh,
      repo: REPO,
      pullNumber: 99,
      expectedHeadOid: SHA,
      warn,
      random: () => 0,
    }));

    expect(result).toBe(expected);
    expect(calls).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("propagates exact non-allowed errors without retrying", async () => {
    const errors = [
      new GitHubError(500, "PUT", `/repos/${REPO}/pulls/5/merge`, "internal"),
      new RateLimitedError(60_000, "core"),
      new BudgetExhaustedError(10),
    ];

    for (const expectedError of errors) {
      let calls = 0;
      const gh = makeGh(fakeFetch());
      vi.spyOn(gh, "request").mockImplementation(async () => {
        calls++;
        throw expectedError;
      });

      await runWithTestClock(Effect.gen(function* () {
        const exit = yield* Effect.exit(mergePullRequestEffect({
          gh,
          repo: REPO,
          pullNumber: 5,
          expectedHeadOid: SHA,
          random: () => 0,
        }));
        expect(calls).toBe(1);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBe(expectedError);
        }
      }));
    }
  });

  it("cancels cleanly on fiber interruption during a retry wait without issuing further PUTs", async () => {
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      return jsonResponse({ message: "Base branch was modified" }, 405);
    });
    const gh = makeGh(f);

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mergePullRequestEffect({
        gh,
        repo: REPO,
        pullNumber: 15,
        expectedHeadOid: SHA,
        random: () => 0,
      }));
      yield* flushTurn;
      expect(calls).toBe(1);

      yield* TestClock.adjust(100);
      yield* flushTurn;
      expect(calls).toBe(1);

      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(30_000);
      yield* flushTurn;
      expect(calls).toBe(1);
    }));
  });

  it("supports empty delays array and unwraps custom sleep rejections at the Promise boundary", async () => {
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      return jsonResponse({ message: "Base branch was modified" }, 405);
    });
    const warn = vi.fn();
    const res = await runWithTestClock(mergePullRequestEffect({
      gh: makeGh(f),
      repo: REPO,
      pullNumber: 18,
      expectedHeadOid: SHA,
      warn,
      delays: [],
    }));
    expect(res).toBe("conflict");
    expect(calls).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);

    const sleeps: number[] = [];
    const sleepError = new Error("sleep aborted");
    const port = githubPort(makeGh(f), REPO, () => {}, async (ms) => {
      sleeps.push(ms);
      throw sleepError;
    });
    await expect(port.mergePullRequest!({ pullNumber: 18, expectedHeadOid: SHA })).rejects.toBe(sleepError);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(DIRECT_MERGE_RETRY_DELAYS_MS[0]!);
    expect(sleeps[0]).toBeLessThan(DIRECT_MERGE_RETRY_DELAYS_MS[0]! + DIRECT_MERGE_RETRY_JITTER_MS);
  });
});

describe("listCheckRunsForRefEffect and githubPort GraphQL fallback", () => {
  it("paginates check runs and fails when total_count exceeds MAX_CHECK_RUN_PAGES pages", async () => {
    const f = fakeFetch((req) => {
      const page = Number(req.url.searchParams.get("page") ?? "1");
      const check_runs = Array.from({ length: 100 }, (_, i) => ({
        id: (page - 1) * 100 + i + 1,
        name: "job",
        head_sha: SHA,
        status: "completed",
        conclusion: "success",
        app: { slug: "github-actions" },
      }));
      return jsonResponse({ total_count: 1200, check_runs });
    });
    const gh = makeGh(f);

    await runWithTestClock(Effect.gen(function* () {
      const exit = yield* Effect.exit(listCheckRunsForRefEffect(gh, REPO, SHA, {}));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect((Cause.squash(exit.cause) as Error).message).toBe("merge-queue: check-runs truncated (1000/1200)");
      }
    }));
    expect(f.requests).toHaveLength(MAX_CHECK_RUN_PAGES);
  });

  it("falls back for one page on RESOURCE_LIMITS_EXCEEDED without latching withGate=false", async () => {
    const queries: boolean[] = [];
    let failNextWithResourceLimit = true;
    const f = fakeFetch((req) => {
      const { query } = JSON.parse(req.body);
      const hasGate = query.includes("checkSuites");
      queries.push(hasGate);
      if (hasGate && failNextWithResourceLimit) {
        failNextWithResourceLimit = false;
        return jsonResponse({ errors: [{ type: "RESOURCE_LIMITS_EXCEEDED", message: "RESOURCE_LIMITS_EXCEEDED" }] });
      }
      return jsonResponse({
        data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
      });
    });
    const warn = vi.fn();
    const port = githubPort(makeGh(f), REPO, warn);

    await port.listOpenPulls({ base: "main", gateCheckName: "shrincs-gate", first: 50 });
    await port.listOpenPulls({ base: "main", gateCheckName: "shrincs-gate", first: 50 });

    expect(queries).toEqual([true, false, true]);
    expect(warn).toHaveBeenCalledExactlyOnceWith("merge-queue.listing-without-gate", {
      detail: expect.stringContaining("RESOURCE_LIMITS_EXCEEDED"),
    });
  });

  it("guards GraphQL responses with no data and nullable checkSuite/checkRun nodes instead of throwing TypeError", async () => {
    // Production TypeErrors: `{}` GraphQL answers made `page.repository` throw; nullable suite nodes made `s.checkRuns` throw.
    const noData = githubPort(makeGh(fakeFetch(() => jsonResponse({}))), REPO);
    await expect(noData.listOpenPulls({ base: "main", gateCheckName: "shrincs-gate", first: 50 }))
      .rejects.toThrow(`merge-queue: repository ${REPO} not found`);
    await expect(noData.getQueueHistory("PR_1")).resolves.toBeNull();
    await expect(noData.listQueueGroups!({ base: "main", first: 3, gateCheckName: "shrincs-gate", gateAppSlug: "shrincs-review-bot" }))
      .resolves.toEqual([]);

    const listing = {
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              number: 12, id: "PR_12", isDraft: false, baseRefName: "main", headRefName: "t/x", headRefOid: SHA, mergeable: "MERGEABLE",
              updatedAt: "2026-12-17T00:00:00Z", labels: { nodes: [null, { name: "kind:task" }] }, mergeQueueEntry: null,
              timelineItems: { nodes: [null] }, changedFiles: 1, files: { nodes: [{ path: "tasks/T.md", changeType: "ADDED" }] },
              commits: { nodes: [{ commit: { oid: SHA, checkSuites: {
                pageInfo: { hasNextPage: false },
                nodes: [null, { checkRuns: { pageInfo: { hasNextPage: false }, nodes: [{ status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-17T00:00:00Z" }] } }],
              } } }] },
            }],
          },
        },
      },
    };
    // A null suite makes the listing incomplete: gateRuns must be undefined (fall back to REST), never a crash.
    const nullable = githubPort(makeGh(fakeFetch(() => jsonResponse(listing))), REPO);
    const page = await nullable.listOpenPulls({ base: "main", gateCheckName: "shrincs-gate", first: 50, recordFiles: true });
    expect(page.pulls).toHaveLength(1);
    expect(page.pulls[0]).toMatchObject({ number: 12, gateRuns: undefined, labels: [{ name: "kind:task" }], removed: [] });
    expect(page.pulls[0]!.files).toEqual([{ filename: "tasks/T.md", status: "added" }]);

    // Nullable check-run nodes and check-suite nodes in the queue-groups query likewise degrade safely.
    const queue = githubPort(makeGh(fakeFetch((req) => {
      if (req.url.pathname !== "/graphql") return undefined;
      const body = JSON.parse(req.body) as { query: string };
      if (!body.query.includes("mergeQueue(branch")) return jsonResponse({ data: { node: { mergeQueueEntry: null, timelineItems: { nodes: [null] } } } });
      return jsonResponse({
        data: { repository: { mergeQueue: { entries: { totalCount: 1, nodes: [{
          pullRequest: { number: 7 }, baseCommit: { oid: BASE }, headCommit: { oid: SHA, checkSuites: { pageInfo: { hasNextPage: false }, nodes: [null] } },
        }] } } } },
      });
    })), REPO);
    await expect(queue.getQueueHistory("PR_7")).resolves.toEqual({ queued: false, removed: [] });
    const groups = await queue.listQueueGroups!({ base: "main", first: 3, gateCheckName: "shrincs-gate", gateAppSlug: "shrincs-review-bot" });
    expect(groups).toHaveLength(0);
    expect(groups.totalCount).toBe(1);
  });
});

describe("makeMergeQueueHandlerEffect (TestClock)", () => {
  it("caches policy/paths.yaml for exact POLICY_CACHE_MS via TestClock", async () => {
    let policyReads = 0;
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/contents/policy/paths.yaml`) {
        policyReads++;
        return new Response("platform:\n  - \"rust-api/**\"\n");
      }
      if (req.url.pathname === "/graphql") {
        return jsonResponse({
          data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
        });
      }
    });
    const handle = makeMergeQueueHandlerEffect(BASE_ENV, {
      invoker: new FakeInvoker({ "broker-merge": brokerToken }),
      fetch: f,
      logger: makeTestLogger(),
    });

    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-14T00:00:00Z"));
      yield* handle({});
      expect(policyReads).toBe(1);

      // 1 ms before TTL expiry: served from cache
      yield* TestClock.adjust(POLICY_CACHE_MS - 1);
      yield* handle({});
      expect(policyReads).toBe(1);

      // At exact POLICY_CACHE_MS: cache expired, re-fetched
      yield* TestClock.adjust(1);
      yield* handle({});
      expect(policyReads).toBe(2);
    }));
  });

  it("defers webhook hints on core RateLimitedError via TestClock and caps at MAX_CORE_DEFER_MS", async () => {
    const f = fakeFetch(() =>
      jsonResponse({ message: "rate limited" }, 403, {
        "x-ratelimit-resource": "core",
        "x-ratelimit-remaining": "0",
        "retry-after": "7200", // 2 hours -> capped to MAX_CORE_DEFER_MS (1 hour)
      }),
    );
    const infoLogs: [string, Record<string, unknown> | undefined][] = [];
    const warnLogs: [string, Record<string, unknown> | undefined][] = [];
    const handle = makeMergeQueueHandlerEffect(BASE_ENV, {
      invoker: new FakeInvoker({ "broker-merge": brokerToken }),
      fetch: f,
      logger: makeTestLogger({
        info: (m, d) => void infoLogs.push([m, d]),
        warn: (m, d) => void warnLogs.push([m, d]),
      }),
    });
    const hint = { kind: "pull_request.labeled", pr: { number: 42 } };
    const startMs = Date.parse("2026-12-14T10:00:00Z");

    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(startMs);

      const firstExit = yield* Effect.exit(handle(hint));
      expect(Exit.isFailure(firstExit)).toBe(true);
      if (Exit.isFailure(firstExit)) {
        expect(Cause.squash(firstExit.cause)).toBeInstanceOf(RateLimitedError);
      }
      expect(f.requests).toHaveLength(1);
      expect(warnLogs).toEqual([["merge-queue.core-exhausted", { reset_at_ms: startMs + MAX_CORE_DEFER_MS, github_calls: 1 }]]);

      // 1 ms before cap expiry: webhook hint is deferred with zero GitHub calls
      yield* TestClock.adjust(MAX_CORE_DEFER_MS - 1);
      const deferred = yield* handle(hint);
      expect(deferred).toEqual({ enqueued: [], skipped: {}, calls: 0, truncated: true });
      expect(f.requests).toHaveLength(1);
      expect(infoLogs).toContainEqual(["merge-queue.deferred", { kind: "pull_request.labeled", reset_at_ms: startMs + MAX_CORE_DEFER_MS, github_calls: 0 }]);

      // Scheduled scan (no event.kind) is never suppressed during core deferral
      const scanExit = yield* Effect.exit(handle({ source: "aws.events" }));
      expect(Exit.isFailure(scanExit)).toBe(true);
      expect(f.requests).toHaveLength(2);

      // Advance past the second core-exhausted reset window -> webhook hint runs again
      yield* TestClock.adjust(MAX_CORE_DEFER_MS);
      const resumedExit = yield* Effect.exit(handle(hint));
      expect(Exit.isFailure(resumedExit)).toBe(true);
      expect(f.requests).toHaveLength(3);
    }));
  });

  it("isolates scan cursor load/save errors without failing the scan", async () => {
    const brokenStore = new MemoryObjectStore();
    await brokenStore.put("cursor-bucket", SCAN_CURSOR_KEY, "not-valid-json{{{");
    vi.spyOn(brokenStore, "put").mockRejectedValue(new Error("S3 put denied"));
    const warnLogs: string[] = [];
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/contents/policy/paths.yaml`) {
        return new Response("platform:\n  - \"rust-api/**\"\n");
      }
      if (req.url.pathname === "/graphql") {
        return jsonResponse({
          data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
        });
      }
    });

    const handle = makeMergeQueueHandler(
      { ...BASE_ENV, SCAN_CURSOR_BUCKET: "cursor-bucket" },
      {
        invoker: new FakeInvoker({ "broker-merge": brokerToken }),
        store: brokenStore,
        fetch: f,
        logger: makeTestLogger({ warn: (m) => void warnLogs.push(m) }),
      },
    );

    const res = await handle({ source: "aws.events", time: "2026-12-14T12:00:00Z" });
    expect(res).toMatchObject({ enqueued: [], skipped: {}, truncated: false });
    expect(warnLogs).toEqual(["merge-queue.scan-cursor-load-failed", "merge-queue.scan-cursor-save-failed"]);
  });
});
