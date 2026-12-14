// Effect-level tests for hygiene lease retry, queue-attempt leases, and queue-gate workflows.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  LEASE_RETRY_WAITS_MS, verifyLeasePatiently, verifyLeasePatientlyEffect,
} from "../hygiene/adapters.ts";
import { mergeCiWorkflow } from "../hygiene/merge-group-ci.ts";
import {
  markRevocationPublishedEffect, pendingQueueCorrectionsEffect, queueRevocationStatusEffect,
  recordQueueAttemptEffect, reserveQueueAttemptEffect, revokeQueueEntry, revokeQueueEntryEffect,
  setQueueCorrectionEffect, withQueueAttempt, type QueueAttempt,
} from "../hygiene/queue-attempt.ts";
import {
  reconcileQueueEligibilityEffect, reconcileQueueGateEffect, requireNativeQueueCiEffect,
} from "../hygiene/queue-gate.ts";
import { AnonymousTokenSource } from "../lib/broker-client.ts";
import { fakeFetch, jsonResponse, MemoryObjectStore } from "../lib/fakes.ts";
import { GitHubClient } from "../lib/github.ts";
import { TaskApiError } from "../lib/task-api.ts";

const sha = "a".repeat(40);
const parentSha = "b".repeat(40);
const headSha = "c".repeat(40);
const repo = "shrincsnet/shrincs.review";
const branch = `gh-readonly-queue/main/pr-42-${parentSha}`;
const first: QueueAttempt = { id: 101, run_number: 8, run_attempt: 1 };
const rerun: QueueAttempt = { ...first, run_attempt: 2 };

function checkpoint() {
  return { bucket: "test", store: new MemoryObjectStore() };
}

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
}

describe("verifyLeasePatientlyEffect (TestClock)", () => {
  it("steps through exact LEASE_RETRY_WAITS_MS delays before succeeding", async () => {
    const gateway = () => new TaskApiError(504, "/internal/leases/verify", "http", "");
    const outcomes: (Error | { valid: boolean })[] = [
      gateway(),
      new TaskApiError(429, "/internal/leases/verify", "rate-limited", ""),
      new TypeError("fetch failed"),
      { valid: true },
    ];
    let calls = 0;
    const lookup = async () => {
      calls++;
      const next = outcomes.shift();
      if (next instanceof Error) throw next;
      return next!;
    };

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(verifyLeasePatientlyEffect(lookup));
      yield* Effect.yieldNow;
      expect(calls).toBe(1);

      // First wait: 2_000 ms (must not retry at 1_999 ms)
      yield* TestClock.adjust(LEASE_RETRY_WAITS_MS[0]! - 1);
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      expect(calls).toBe(2);

      // Second wait: 5_000 ms (must not retry at 4_999 ms)
      yield* TestClock.adjust(LEASE_RETRY_WAITS_MS[1]! - 1);
      expect(calls).toBe(2);
      yield* TestClock.adjust(1);
      expect(calls).toBe(3);

      // Third wait: 10_000 ms (must not retry at 9_999 ms)
      yield* TestClock.adjust(LEASE_RETRY_WAITS_MS[2]! - 1);
      expect(calls).toBe(3);
      yield* TestClock.adjust(1);
      expect(calls).toBe(4);

      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({ valid: true });
    }));
  });

  it("exhausts all LEASE_RETRY_WAITS_MS (17 s total) and preserves exact last error identity", async () => {
    const lastError = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const outcomes: Error[] = [
      new TaskApiError(502, "/internal/leases/verify", "http", ""),
      new TaskApiError(503, "/internal/leases/verify", "http", ""),
      new TaskApiError(504, "/internal/leases/verify", "http", ""),
      lastError,
    ];
    let calls = 0;

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(verifyLeasePatientlyEffect(async () => {
        calls++;
        throw outcomes.shift()!;
      }));
      yield* Effect.yieldNow;
      expect(calls).toBe(1);

      for (const wait of LEASE_RETRY_WAITS_MS) {
        yield* TestClock.adjust(wait);
      }
      const exit = yield* Fiber.await(fiber);
      expect(calls).toBe(LEASE_RETRY_WAITS_MS.length + 1);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBe(lastError);
      }
    }));
  });

  it.each([400, 401, 403, 404, 409])("does not retry non-retryable HTTP %i and advances zero clock time", async (status) => {
    const answered = new TaskApiError(status, "/internal/leases/verify", "invalid-input", "");
    let calls = 0;

    await runWithTestClock(Effect.gen(function* () {
      const exit = yield* Effect.exit(verifyLeasePatientlyEffect(async () => {
        calls++;
        throw answered;
      }));
      expect(calls).toBe(1);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBe(answered);
      }
    }));
  });

  it("cancels cleanly on fiber interruption during a retry wait without issuing further lookups", async () => {
    let calls = 0;

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(verifyLeasePatientlyEffect(async () => {
        calls++;
        throw new TaskApiError(504, "/internal/leases/verify", "http", "");
      }));
      yield* Effect.yieldNow;
      expect(calls).toBe(1);

      yield* TestClock.adjust(1_000);
      expect(calls).toBe(1);

      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(30_000);
      expect(calls).toBe(1);
    }));
  });

  it("supports empty waits array and unwraps custom sleep rejection at the Promise boundary", async () => {
    const lookupError = new TaskApiError(504, "/internal/leases/verify", "http", "");
    let calls = 0;
    await expect(verifyLeasePatiently(async () => {
      calls++;
      throw lookupError;
    }, undefined, [])).rejects.toBe(lookupError);
    expect(calls).toBe(1);

    const sleepError = new Error("sleep aborted");
    await expect(verifyLeasePatiently(async () => {
      throw lookupError;
    }, async () => {
      throw sleepError;
    }, [100])).rejects.toBe(sleepError);
  });
});

describe("queue-attempt Effect workflows (TestClock)", () => {
  it("enforces exact 360 s lease expiry via TestClock and fences the expired owner's release", async () => {
    const cp = checkpoint();

    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const lease = yield* reserveQueueAttemptEffect(cp, sha, first);
      expect(lease).toBeDefined();

      // 1 ms before expiry: lease is still owned and blocks replacement
      yield* TestClock.adjust(359_999);
      expect(yield* Effect.promise(() => lease!.current())).toBe(true);
      const blocked = yield* Effect.exit(reserveQueueAttemptEffect(cp, sha, first));
      expect(Exit.isFailure(blocked)).toBe(true);
      if (Exit.isFailure(blocked)) {
        expect((Cause.squash(blocked.cause) as Error).message).toContain("already being verified");
      }

      // At exact 360_000 ms: expired, replacement succeeds, old owner's release is fenced
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => lease!.current())).toBe(false);
      const replacement = yield* reserveQueueAttemptEffect(cp, sha, first);
      expect(replacement).toBeDefined();
      yield* Effect.promise(() => lease!.release());
      expect(yield* Effect.promise(() => replacement!.current())).toBe(true);
    }));
  });

  it("runs Effect-native revocation, publication, correction, and attempt recording workflows", async () => {
    const cp = checkpoint();

    await runWithTestClock(Effect.gen(function* () {
      expect(yield* queueRevocationStatusEffect(cp, sha)).toBe("active");
      yield* recordQueueAttemptEffect(cp, sha, first);
      yield* revokeQueueEntryEffect(cp, sha);
      expect(yield* queueRevocationStatusEffect(cp, sha)).toBe("pending");

      yield* markRevocationPublishedEffect(cp, sha);
      expect(yield* queueRevocationStatusEffect(cp, sha)).toBe("published");

      yield* setQueueCorrectionEffect(cp, sha, 77, true);
      yield* setQueueCorrectionEffect(cp, sha, 88, true);
      expect(yield* pendingQueueCorrectionsEffect(cp, sha)).toEqual([77, 88]);

      yield* setQueueCorrectionEffect(cp, sha, 77, false);
      expect(yield* pendingQueueCorrectionsEffect(cp, sha)).toEqual([88]);

      // Revoked entry refuses any newer reservation
      expect(yield* reserveQueueAttemptEffect(cp, sha, rerun)).toBeUndefined();
    }));
  });

  it("preserves revocation race ordering under withQueueAttempt", async () => {
    const cp = checkpoint();
    const write = vi.spyOn(cp.store, "putIfMatch");
    let revocation: Promise<void> | undefined;

    const result = await Effect.runPromise(withQueueAttempt(cp, sha, first, () => {
      revocation = revokeQueueEntry(cp, sha);
      return Promise.resolve("ok");
    }));
    await revocation;

    expect(result).toBe("ok");
    expect(write.mock.calls.map(([, , body]) => JSON.parse(body.toString()))).toEqual([{ revoked: true }]);
    expect(await Effect.runPromise(queueRevocationStatusEffect(cp, sha))).toBe("pending");
  });
});

describe("queue-gate Effect workflows (TestClock)", () => {
  it("requireNativeQueueCiEffect succeeds with native rule and fails closed when missing", async () => {
    const okGh = new GitHubClient({
      repo,
      tokens: new AnonymousTokenSource(),
      fetch: fakeFetch(() => jsonResponse([
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-merge-group", integration_id: 15368 }] } },
      ])),
      maxRetries: 0,
    });
    await expect(Effect.runPromise(requireNativeQueueCiEffect(okGh))).resolves.toBeUndefined();

    const missingGh = new GitHubClient({
      repo,
      tokens: new AnonymousTokenSource(),
      fetch: fakeFetch(() => jsonResponse([])),
      maxRetries: 0,
    });
    await expect(Effect.runPromise(requireNativeQueueCiEffect(missingGh))).rejects.toThrow(
      "hygiene: native ci-merge-group requirement missing",
    );
  });

  it("reconcileQueueEligibilityEffect revokes and stamps completed_at from TestClock", async () => {
    const cp = checkpoint();
    const fixedTime = Date.parse("2026-12-14T12:34:56.000Z");
    const createdBodies: Record<string, unknown>[] = [];
    const gh = new GitHubClient({
      repo,
      tokens: new AnonymousTokenSource(),
      fetch: fakeFetch(({ url, method, body }) => {
        if (url.pathname === "/graphql") {
          return jsonResponse({
            data: {
              repository: {
                ref: { target: { oid: sha } },
                mergeQueue: { configuration: { mergeMethod: "SQUASH", mergingStrategy: "ALLGREEN" } },
                pullRequest: {
                  state: "OPEN",
                  baseRefName: "main",
                  headRefOid: headSha,
                  mergeQueueEntry: {
                    baseCommit: { oid: parentSha },
                    headCommit: { oid: sha, parents: { totalCount: 1, nodes: [{ oid: parentSha }] } },
                  },
                },
              },
            },
          });
        }
        if (method === "POST" && url.pathname.endsWith("/check-runs")) {
          createdBodies.push(JSON.parse(body));
          return jsonResponse({ id: 501 });
        }
        if (method === "GET" && url.pathname.endsWith("/check-runs")) {
          return jsonResponse({ total_count: 0, check_runs: [] });
        }
      }),
      maxRetries: 0,
    });

    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(fixedTime);
      yield* reconcileQueueEligibilityEffect(gh, {
        number: 42,
        head_sha: headSha,
        head_ref: "t/TASK-000001/42/FND-000001",
        title: "test",
        body: "",
        author_id: 1,
        author_login: "alice",
        state: "open",
      }, cp, true);
      expect(yield* queueRevocationStatusEffect(cp, sha)).toBe("published");
    }));

    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]).toMatchObject({
      head_sha: sha,
      conclusion: "failure",
      completed_at: "2026-12-14T12:34:56.000Z",
    });
  });

  it("reconcileQueueGateEffect preserves revocation race ordering on rejected check-run POST", async () => {
    const cp = checkpoint();
    const repository = { id: 1490990366, full_name: repo };
    const run = {
      ...first,
      workflow_id: mergeCiWorkflow.id,
      path: mergeCiWorkflow.path,
      event: "merge_group",
      head_branch: branch,
      head_sha: sha,
      status: "in_progress",
      conclusion: null,
      repository,
      head_repository: repository,
    };
    const gh = new GitHubClient({
      repo,
      tokens: new AnonymousTokenSource(),
      fetch: fakeFetch(({ url }) => {
        if (url.pathname === "/graphql") {
          return jsonResponse({
            data: {
              repository: {
                ref: { target: { oid: sha } },
                mergeQueue: { configuration: { mergeMethod: "SQUASH", mergingStrategy: "ALLGREEN" } },
                pullRequest: {
                  state: "OPEN",
                  baseRefName: "main",
                  headRefOid: headSha,
                  mergeQueueEntry: {
                    baseCommit: { oid: parentSha },
                    headCommit: { oid: sha, parents: { totalCount: 1, nodes: [{ oid: parentSha }] } },
                  },
                },
              },
            },
          });
        }
        if (url.pathname.endsWith("/runs")) return jsonResponse({ total_count: 1, workflow_runs: [run] });
        if (url.pathname.endsWith("/check-runs")) return jsonResponse({ total_count: 0, check_runs: [] });
      }),
      maxRetries: 0,
    });
    const postError = new Error("check POST failed");
    const write = vi.spyOn(cp.store, "putIfMatch");
    let revocation: Promise<void> | undefined;
    vi.spyOn(gh, "createCheckRun").mockImplementation(() => {
      write.mockClear();
      revocation = revokeQueueEntry(cp, sha);
      return Promise.reject(postError);
    });

    await expect(runWithTestClock(reconcileQueueGateEffect(gh, {
      repo,
      kind: "merge_group.checks_requested",
      merge_group: { head_sha: sha, head_ref: branch },
      delivery: "test",
      sender: { id: null, login: null },
    }, vi.fn(), cp))).rejects.toBe(postError);
    await revocation;

    expect(write.mock.calls.map(([, , body]) => JSON.parse(body.toString()))).toEqual([{ revoked: true }]);
  });
});
