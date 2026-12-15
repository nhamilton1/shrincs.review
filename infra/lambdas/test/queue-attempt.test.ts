import { setImmediate } from "node:timers/promises";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  markRevocationPublished, pendingQueueCorrections, queueRevocationStatus, recordQueueAttempt, reserveQueueAttempt,
  reserveQueueAttemptEffect, revokeQueueEntry, setQueueCorrection, withQueueAttempt, type QueueAttempt,
} from "../hygiene/queue-attempt.ts";
import { mergeCiWorkflow } from "../hygiene/merge-group-ci.ts";
import { reconcileQueueGate } from "../hygiene/queue-gate.ts";
import { AnonymousTokenSource } from "../lib/broker-client.ts";
import { fakeFetch, jsonResponse, MemoryObjectStore } from "../lib/fakes.ts";
import { GitHubClient } from "../lib/github.ts";

const sha = "a".repeat(40);
const key = `queue-ci/${sha}.json`;
const first: QueueAttempt = { id: 101, run_number: 8, run_attempt: 1 };
const rerun = { ...first, run_attempt: 2 };
const next = { id: 102, run_number: 9, run_attempt: 1 };

function checkpoint() {
  return { bucket: "test", store: new MemoryObjectStore() };
}

describe("queue attempt lifetime", () => {
  it.each([
    { outcome: "resolve", writes: [{ revoked: true }] },
    { outcome: "throw", writes: [{ revoked: true }, { ...first, owner: null, until: 0 }] },
  ])("preserves conditional write order when revocation races a publisher ($outcome)", async ({ outcome, writes }) => {
    const cp = checkpoint();
    const write = vi.spyOn(cp.store, "putIfMatch");
    const error = new Error("publish failed");
    let revocation: Promise<void> | undefined;
    const result = Effect.runPromise(withQueueAttempt(cp, sha, first, () => {
      revocation = revokeQueueEntry(cp, sha);
      if (outcome === "throw") throw error;
      return Promise.resolve(1);
    }));
    if (outcome === "throw") await expect(result).rejects.toBe(error);
    else await expect(result).resolves.toBe(1);
    await revocation;
    expect(write.mock.calls.map(([, , body]) => JSON.parse(body.toString()))).toEqual(writes);
    expect(await queueRevocationStatus(cp, sha)).toBe("pending");
  });

  it("observes concurrent revocation before releasing after a rejected queue check POST", async () => {
    const cp = checkpoint();
    const repo = "shrincsnet/shrincs.review";
    const parent = { oid: "b".repeat(40) };
    const branch = `gh-readonly-queue/main/pr-42-${parent.oid}`;
    const headCommit = { oid: sha, parents: { totalCount: 1, nodes: [parent] } };
    const repository = { id: 1490990366, full_name: repo };
    const run = {
      ...first, workflow_id: mergeCiWorkflow.id, path: mergeCiWorkflow.path, event: "merge_group",
      head_branch: branch, head_sha: sha, status: "in_progress", conclusion: null, repository, head_repository: repository,
    };
    const fetch = fakeFetch(({ url }) => {
      if (url.pathname === "/graphql") return jsonResponse({ data: { repository: {
        ref: { target: { oid: sha } }, mergeQueue: { configuration: { mergeMethod: "SQUASH", mergingStrategy: "ALLGREEN" } },
        pullRequest: { state: "OPEN", baseRefName: "main", headRefOid: "c".repeat(40), mergeQueueEntry: { baseCommit: parent, headCommit } },
      } } });
      if (url.pathname.endsWith("/runs")) return jsonResponse({ total_count: 1, workflow_runs: [run] });
      if (url.pathname.endsWith("/check-runs")) return jsonResponse({ total_count: 0, check_runs: [] });
    });
    const gh = new GitHubClient({ repo, tokens: new AnonymousTokenSource(), fetch, maxRetries: 0 });
    const error = new Error("queue check POST failed");
    const write = vi.spyOn(cp.store, "putIfMatch");
    let revocation: Promise<void> | undefined;
    vi.spyOn(gh, "createCheckRun").mockImplementation(() => {
      write.mockClear();
      revocation = revokeQueueEntry(cp, sha);
      return Promise.reject(error);
    });
    await expect(reconcileQueueGate(gh, {
      repo, kind: "merge_group.checks_requested", merge_group: { head_sha: sha, head_ref: branch },
      delivery: "test", sender: { id: null, login: null },
    }, vi.fn(), cp)).rejects.toBe(error);
    await revocation;
    expect(write.mock.calls.map(([, , body]) => JSON.parse(body.toString()))).toEqual([{ revoked: true }]);
  });

  it("finishes a nested correction before releasing either lease on interruption", async () => {
    const cp = checkpoint();
    const nested = "b".repeat(40);
    const controller = new AbortController();
    const events: string[] = [];
    const write = cp.store.putIfMatch.bind(cp.store);
    vi.spyOn(cp.store, "putIfMatch").mockImplementation(async (...args) => {
      events.push(args[1] === key ? "outer release" : "inner release");
      return write(...args);
    });
    const attempt = withQueueAttempt(cp, sha, first, outer =>
      Effect.runPromise(withQueueAttempt(cp, nested, next, async inner => {
        controller.abort();
        if (await outer() && await inner()) events.push("correction");
      })));
    const exit = await Effect.runPromiseExit(attempt, { signal: controller.signal });
    expect(exit._tag).toBe("Failure");
    expect(events).toEqual(["correction", "inner release", "outer release"]);
  });

  it("joins in-flight publication before releasing on interruption", async () => {
    const cp = checkpoint();
    const controller = new AbortController();
    const events: string[] = [];
    const write = cp.store.putIfMatch.bind(cp.store);
    vi.spyOn(cp.store, "putIfMatch").mockImplementation(async (...args) => {
      events.push("release");
      return write(...args);
    });
    const exit = await Effect.runPromiseExit(withQueueAttempt(cp, sha, first, async currentOwner => {
      controller.abort();
      // Give an interruptible wrapper a chance to run its release before the port settles.
      await setImmediate();
      events.push(await currentOwner() ? "still owned" : "released early");
    }), { signal: controller.signal });
    expect(exit._tag).toBe("Failure");
    expect(events).toEqual(["still owned", "release"]);
    expect(JSON.parse((await cp.store.get(cp.bucket, key))!.toString())).toEqual({ ...first, owner: null, until: 0 });
  });

  it("preserves publication errors unless release itself fails", async () => {
    const cp = checkpoint();
    const publication = new Error("publication failed");
    const release = new Error("release failed");
    const attempt = withQueueAttempt(cp, sha, first, async () => { throw publication; });
    await expect(Effect.runPromise(attempt)).rejects.toBe(publication);
    await cp.store.delete(cp.bucket, key);
    vi.spyOn(cp.store, "putIfMatch").mockRejectedValueOnce(release);
    await expect(Effect.runPromise(attempt)).rejects.toBe(release);
  });
});

describe("queue entry revocation", () => {
  it("preserves concurrent corrections across publication and independent acknowledgments", async () => {
    const cp = checkpoint();
    await revokeQueueEntry(cp, sha);
    await Promise.all([markRevocationPublished(cp, sha), setQueueCorrection(cp, sha, 1, true), setQueueCorrection(cp, sha, 2, true)]);
    expect(await queueRevocationStatus(cp, sha)).toBe("published");
    await setQueueCorrection(cp, sha, 1, false);
    expect(await pendingQueueCorrections(cp, sha)).toEqual([2]);
    expect(await reserveQueueAttempt(cp, sha, next)).toBeUndefined();
  });

  it("initializes a missing key before reading and preserves subsequent ownership", async () => {
    const cp = checkpoint();
    const read = cp.store.getVersioned.bind(cp.store);
    vi.spyOn(cp.store, "getVersioned").mockImplementation(async (...args) => {
      const object = await read(...args);
      if (!object) throw new Error("AccessDenied");
      return object;
    });
    expect(await queueRevocationStatus(cp, sha)).toBe("active");
    expect(JSON.parse((await cp.store.get(cp.bucket, key))!.toString())).toEqual({ empty: true });
    await expect(markRevocationPublished(cp, sha)).rejects.toThrow("not revoked");
    const lease = await reserveQueueAttempt(cp, sha, first);
    expect(await queueRevocationStatus(cp, sha)).toBe("active");
    await expect(markRevocationPublished(cp, sha)).rejects.toThrow("not revoked");
    expect(await lease!.current()).toBe(true);
    await cp.store.delete(cp.bucket, key);
    expect(await queueRevocationStatus(cp, sha)).toBe("active");
    expect(await lease!.current()).toBe(false);
    await lease!.release();
    expect(await reserveQueueAttempt(cp, sha, first)).toBeDefined();
  });

  it("acknowledges a pending failure once even when another publisher wins the CAS", async () => {
    const cp = checkpoint();
    await queueRevocationStatus(cp, sha);
    await revokeQueueEntry(cp, sha);
    expect(await queueRevocationStatus(cp, sha)).toBe("pending");
    const write = cp.store.putIfMatch.bind(cp.store);
    const replace = vi.spyOn(cp.store, "putIfMatch").mockImplementationOnce(async (...args) => {
      await markRevocationPublished(cp, sha);
      return write(...args);
    });
    await markRevocationPublished(cp, sha);
    await markRevocationPublished(cp, sha);
    await revokeQueueEntry(cp, sha);
    await recordQueueAttempt(cp, sha, next);
    expect(await reserveQueueAttempt(cp, sha, next)).toBeUndefined();
    expect(await queueRevocationStatus(cp, sha)).toBe("published");
    expect(replace).toHaveBeenCalledTimes(2);
  });

  it("keeps the fence pending on storage failure or repeated CAS conflicts", async () => {
    const cp = checkpoint();
    const lease = await reserveQueueAttempt(cp, sha, first);
    await revokeQueueEntry(cp, sha);
    const replace = vi.spyOn(cp.store, "putIfMatch").mockRejectedValueOnce(new Error("write failed")).mockResolvedValue(false);
    await expect(markRevocationPublished(cp, sha)).rejects.toThrow("write failed");
    await expect(markRevocationPublished(cp, sha)).rejects.toThrow("queue revocation changed");
    expect(await queueRevocationStatus(cp, sha)).toBe("pending");
    replace.mockRestore();
    await markRevocationPublished(cp, sha);
    expect(await lease!.current()).toBe(false);
    await lease!.release();
    expect(await queueRevocationStatus(cp, sha)).toBe("published");
  });

  it("fails closed on missing objects and initialization failures", async () => {
    const cp = checkpoint();
    await expect(markRevocationPublished(cp, sha)).rejects.toThrow("missing queue reservation");
    vi.spyOn(cp.store, "putIfAbsent").mockRejectedValueOnce(new Error("init failed")).mockResolvedValueOnce(false);
    await expect(queueRevocationStatus(cp, sha)).rejects.toThrow("init failed");
    await expect(queueRevocationStatus(cp, sha)).rejects.toThrow("missing queue reservation");
    expect(cp.store.objects.size).toBe(0);
    vi.spyOn(cp.store, "getVersioned").mockRejectedValueOnce(new Error("read denied"));
    await expect(queueRevocationStatus(cp, sha)).rejects.toThrow("read denied");
  });

  it("creates a terminal checkpoint before any run and never rewrites it", async () => {
    const cp = checkpoint();
    await revokeQueueEntry(cp, sha);
    expect(JSON.parse((await cp.store.get(cp.bucket, key))!.toString())).toEqual({ revoked: true });
    const replace = vi.spyOn(cp.store, "putIfMatch");
    await revokeQueueEntry(cp, sha);
    await recordQueueAttempt(cp, sha, next);
    expect(await reserveQueueAttempt(cp, sha, next)).toBeUndefined();
    expect(replace).not.toHaveBeenCalled();
  });

  it("retries revocation when a rerun wins the conditional write", async () => {
    const cp = checkpoint();
    await recordQueueAttempt(cp, sha, first);
    const write = cp.store.putIfMatch.bind(cp.store);
    vi.spyOn(cp.store, "putIfMatch").mockImplementationOnce(async (...args) => {
      await reserveQueueAttempt(cp, sha, rerun);
      return write(...args);
    });
    await revokeQueueEntry(cp, sha);
    expect(await reserveQueueAttempt(cp, sha, next)).toBeUndefined();
  });

  it.each(["release", "record", "reserve"])("fences a concurrent %s and invalidates the active lease", async operation => {
    const cp = checkpoint();
    const lease = await reserveQueueAttempt(cp, sha, first);
    expect(await lease!.current()).toBe(true);
    const write = cp.store.putIfMatch.bind(cp.store);
    vi.spyOn(cp.store, "putIfMatch").mockImplementationOnce(async (...args) => {
      await revokeQueueEntry(cp, sha);
      return write(...args);
    });
    if (operation === "release") await lease!.release();
    if (operation === "record") await recordQueueAttempt(cp, sha, rerun);
    if (operation === "reserve") expect(await reserveQueueAttempt(cp, sha, rerun)).toBeUndefined();
    expect(await lease!.current()).toBe(false);
    await lease!.release();
    expect(await reserveQueueAttempt(cp, sha, rerun)).toBeUndefined();
    expect(await reserveQueueAttempt(cp, sha, next)).toBeUndefined();
    expect(JSON.parse((await cp.store.get(cp.bucket, key))!.toString())).toEqual({ revoked: true });
  });
});

describe("queue attempt high-water mark", () => {
  it("records an unowned observation and preserves the high-water mark after release", async () => {
    const cp = checkpoint();
    await recordQueueAttempt(cp, sha, rerun);
    expect(JSON.parse((await cp.store.get(cp.bucket, key))!.toString())).toEqual({ ...rerun, owner: null, until: 0 });
    const lease = await reserveQueueAttempt(cp, sha, rerun);
    expect(await lease!.current()).toBe(true);
    await lease!.release();
    expect(await lease!.current()).toBe(false);
    expect(await reserveQueueAttempt(cp, sha, first)).toBeUndefined();
    expect(await reserveQueueAttempt(cp, sha, rerun)).toBeDefined();
  });

  it("supersedes an active writer but leaves same and newer writers untouched", async () => {
    const cp = checkpoint();
    const old = await reserveQueueAttempt(cp, sha, first);
    await recordQueueAttempt(cp, sha, rerun);
    expect(await old!.current()).toBe(false);
    const latest = await reserveQueueAttempt(cp, sha, next);
    const before = await cp.store.getVersioned(cp.bucket, key);
    await recordQueueAttempt(cp, sha, rerun);
    await recordQueueAttempt(cp, sha, next);
    await old!.release();
    expect(await cp.store.getVersioned(cp.bucket, key)).toEqual(before);
    expect(await latest!.current()).toBe(true);
  });

  it("retries an observation that loses a conditional write to a release", async () => {
    const cp = checkpoint();
    const lease = await reserveQueueAttempt(cp, sha, first);
    const write = cp.store.putIfMatch.bind(cp.store);
    vi.spyOn(cp.store, "putIfMatch").mockImplementationOnce(async (...args) => {
      await lease!.release();
      return write(...args);
    });
    await recordQueueAttempt(cp, sha, rerun);
    expect(await reserveQueueAttempt(cp, sha, first)).toBeUndefined();
    expect(await reserveQueueAttempt(cp, sha, rerun)).toBeDefined();
  });

  it("rechecks ordering when a newer writer wins the observation CAS", async () => {
    const cp = checkpoint();
    await recordQueueAttempt(cp, sha, first);
    const write = cp.store.putIfMatch.bind(cp.store);
    vi.spyOn(cp.store, "putIfMatch").mockImplementationOnce(async (...args) => {
      await reserveQueueAttempt(cp, sha, next);
      return write(...args);
    });
    await recordQueueAttempt(cp, sha, rerun);
    expect(await reserveQueueAttempt(cp, sha, rerun)).toBeUndefined();
    await expect(reserveQueueAttempt(cp, sha, next)).rejects.toThrow("already being verified");
  });

  it("allows only one replacement at expiry and fences the expired owner's release", async () => {
    const cp = checkpoint();
    await Effect.runPromise(Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const old = yield* reserveQueueAttemptEffect(cp, sha, first);
      yield* TestClock.setTime(360_999);
      const early = yield* Effect.flip(reserveQueueAttemptEffect(cp, sha, first));
      expect(early).toMatchObject({ message: expect.stringContaining("already being verified") });
      yield* TestClock.setTime(361_000);
      expect(yield* Effect.promise(() => old!.current())).toBe(false);
      const results = yield* Effect.all([reserveQueueAttemptEffect(cp, sha, first), reserveQueueAttemptEffect(cp, sha, first)].map(Effect.result), { concurrency: 2 });
      expect(results.filter(Result.isFailure)).toHaveLength(1);
      yield* Effect.promise(() => old!.release());
      const winner = results.find(Result.isSuccess);
      expect(yield* Effect.promise(async () => winner?.success?.current())).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())));
  });

  it.each([{ ...rerun, id: next.id }, { ...next, id: first.id }])("rejects conflicting run identity %j", async conflict => {
    const cp = checkpoint();
    const lease = await reserveQueueAttempt(cp, sha, first);
    await expect(recordQueueAttempt(cp, sha, conflict)).rejects.toThrow("conflicting queue run IDs");
    await expect(reserveQueueAttempt(cp, sha, conflict)).rejects.toThrow("conflicting queue run IDs");
    expect(await lease!.current()).toBe(true);
  });

  it("rejects invalid identities before creating an object", async () => {
    const cp = checkpoint();
    for (const operation of [revokeQueueEntry, queueRevocationStatus, markRevocationPublished]) {
      await expect(operation(cp, "../invalid")).rejects.toThrow("invalid queue attempt");
    }
    for (const operation of [recordQueueAttempt, reserveQueueAttempt]) {
      await expect(operation(cp, "../invalid", first)).rejects.toThrow("invalid queue attempt");
      for (const field of ["id", "run_number", "run_attempt"]) {
        for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
          await expect(operation(cp, sha, { ...first, [field]: value })).rejects.toThrow("invalid queue attempt");
        }
      }
    }
    expect(cp.store.objects.size).toBe(0);
  });

  it("fails closed on corrupt checkpoints even for a newer attempt", async () => {
    const cp = checkpoint();
    const lease = await reserveQueueAttempt(cp, sha, first);
    const released = { ...first, owner: null, until: 0 };
    const corrupt = [
      { revoked: false }, { revoked: true }, { empty: true }, { published: true },
      { id: 0 }, { run_number: "8" }, { run_attempt: 1.5 }, { owner: true }, { owner: "" },
      { owner: "invalid" }, { owner: undefined }, { until: -1 }, { until: 1 }, { until: "0" },
    ];
    const invalidMarkers = [
      { empty: false }, { empty: true, extra: 1 }, { published: true },
      { revoked: true, corrections: [-1] }, { revoked: true, corrections: "1" },
      { revoked: true, published: false }, { revoked: true, published: "true" }, { revoked: true, published: true, extra: 1 },
    ];
    for (const body of ["{", "null", ...invalidMarkers.map(marker => JSON.stringify(marker)),
      ...corrupt.map(fields => JSON.stringify({ ...released, ...fields }))]) {
      await cp.store.put(cp.bucket, key, body);
      await expect(queueRevocationStatus(cp, sha)).rejects.toThrow();
      await expect(markRevocationPublished(cp, sha)).rejects.toThrow();
      await expect(revokeQueueEntry(cp, sha)).rejects.toThrow();
      await expect(recordQueueAttempt(cp, sha, next)).rejects.toThrow();
      await expect(reserveQueueAttempt(cp, sha, next)).rejects.toThrow();
      await expect(lease!.current()).rejects.toThrow();
      await expect(lease!.release()).rejects.toThrow();
      expect((await cp.store.get(cp.bucket, key))!.toString()).toBe(body);
    }
  });
});
