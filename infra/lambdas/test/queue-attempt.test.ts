import { describe, expect, it, vi } from "vitest";
import {
  markRevocationPublished, pendingQueueCorrections, queueRevocationStatus, recordQueueAttempt, reserveQueueAttempt,
  revokeQueueEntry, setQueueCorrection, type QueueAttempt,
} from "../hygiene/queue-attempt.ts";
import { MemoryObjectStore } from "../lib/fakes.ts";

const sha = "a".repeat(40);
const key = `queue-ci/${sha}.json`;
const first: QueueAttempt = { id: 101, run_number: 8, run_attempt: 1 };
const rerun = { ...first, run_attempt: 2 };
const next = { id: 102, run_number: 9, run_attempt: 1 };

function checkpoint() {
  return { bucket: "test", store: new MemoryObjectStore() };
}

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
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const old = await reserveQueueAttempt(cp, sha, first);
      now.mockReturnValue(90_999);
      await expect(reserveQueueAttempt(cp, sha, first)).rejects.toThrow("already being verified");
      now.mockReturnValue(91_000);
      expect(await old!.current()).toBe(false);
      const results = await Promise.allSettled([reserveQueueAttempt(cp, sha, first), reserveQueueAttempt(cp, sha, first)]);
      expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
      await old!.release();
      const winner = results.find(r => r.status === "fulfilled");
      expect(await winner?.value?.current()).toBe(true);
    } finally {
      now.mockRestore();
    }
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
