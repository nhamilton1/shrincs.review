import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { TrainAws } from "../src/aws.ts";
import { publish, StatusBook } from "../src/publish.ts";
import type { CycleReport } from "../src/train.ts";

const report = (at: string, prs: number[]): CycleReport => ({
  at, candidates: prs.length, graphqlPoints: 3, ms: { fetch: 1, build: 1, checks: 1, verify: 1, verdict: 1, push: 1, total: 6 },
  batch: { base: "b".repeat(40), tip: "c".repeat(40), prs, dropped: [{ number: 9, reason: "conflict" }], checks: [{ name: "validate", ok: true, ms: 1 }], rebuilds: 0, verdict: "passed" },
  pushed: { tip: "c".repeat(40), prs, dryRun: false },
});

describe("status documents (ADR 5098)", () => {
  it("status, prs and batches; final states age out after a day", () => {
    let now = Date.parse("2026-12-14T10:00:00Z");
    const book = new StatusBook();
    book.set(1, { state: "merged", tip: "c".repeat(40) }, now);
    book.set(2, { state: "skipped", reason: "gate-failed" }, now);
    book.cycle(report("2026-12-14T10:00:00Z", [1]));
    book.cycle({ ...report("2026-12-14T10:01:00Z", []), batch: undefined, pushed: undefined, held: "github-queue-has-2-entries" });
    const d = book.documents({ mode: "live", eligible: 5, skips: { "gate-failed": 1 } }, now) as Record<string, any>;
    expect(d["status.json"]).toMatchObject({ mode: "live", eligible: 5, last_cycle: { held: "github-queue-has-2-entries", batch: 0, pushed: null } });
    expect(d["status.json"].last_cycle).toMatchObject({ base_failure: null, checks_timed_out: null });
    expect(Object.keys(d["prs.json"].prs)).toEqual(["1", "2"]);
    expect(d["batches.json"].batches).toHaveLength(1);
    expect(d["batches.json"].batches[0]).toMatchObject({ prs: [1], pushed: { dryRun: false } });
    now += 25 * 3600_000;
    const later = book.documents({ mode: "live", eligible: 0, skips: {} }, now) as Record<string, any>;
    expect(Object.keys(later["prs.json"].prs)).toEqual(["2"]);
  });

  it("reports a check timeout apart from a base failure (2027-01-01)", () => {
    const now = Date.parse("2027-01-01T14:00:00Z");
    const book = new StatusBook();
    const r = report("2027-01-01T14:00:00Z", []);
    book.cycle({ ...r, pushed: undefined, batch: { ...r.batch!, checksTimedOut: "validate: step timed out after 1500 s" } });
    const d = book.documents({ mode: "live", eligible: 5, skips: {} }, now) as Record<string, any>;
    expect(d["status.json"].last_cycle).toMatchObject({ base_failure: null, checks_timed_out: "validate: step timed out after 1500 s" });
  });

  it("reports the installed release in status.json so a staleness check can compare it to main", () => {
    const now = Date.parse("2027-01-01T14:00:00Z");
    const release = { version: "ab18cd1a", commit: "a".repeat(40) };
    const d = new StatusBook().documents({ mode: "live", eligible: 1, skips: {}, release }, now) as Record<string, any>;
    expect(d["status.json"].release).toEqual(release);
    const none = new StatusBook().documents({ mode: "live", eligible: 0, skips: {} }, now) as Record<string, any>;
    expect(none["status.json"].release).toBeNull();
  });

  it("writes each document to data/api/merge-train/ with a short cache", async () => {
    const puts: { url: string; headers: Record<string, string> }[] = [];
    const awsLayer = TrainAws.testLayer({
      request: (_svc, url, _m, headers) =>
        Effect.sync(() => {
          puts.push({ url, headers });
          return { status: 200, text: "" };
        }),
    });

    await Effect.runPromise(
      publish("shrincs-review-site-123456789012", { "status.json": {}, "prs.json": {} }).pipe(
        Effect.provide(awsLayer),
      ),
    );
    expect(puts.map((p) => p.url)).toEqual([
      "https://shrincs-review-site-123456789012.s3.us-east-1.amazonaws.com/data/api/merge-train/status.json",
      "https://shrincs-review-site-123456789012.s3.us-east-1.amazonaws.com/data/api/merge-train/prs.json",
    ]);
    expect(puts[0]!.headers["cache-control"]).toBe("public, max-age=15");
  });

  it("preserves shrincs-merge-train-status/1 and state=skipped while exposing additive waiting and checked_at (#100431)", () => {
    const pubNow = Date.parse("2026-12-19T16:50:00Z");
    const checkedAt = "2026-12-19T16:42:00.000Z";
    const book = new StatusBook();
    book.set(10, { state: "skipped", reason: "gate-missing", waiting: true, checked_at: checkedAt }, pubNow);
    book.set(11, { state: "skipped", reason: "draft", checked_at: checkedAt }, pubNow);
    book.set(12, { state: "eligible", head: "a".repeat(40), checked_at: checkedAt }, pubNow);
    const docs = book.documents({ mode: "live", eligible: 1, skips: { "gate-missing": 1, draft: 1 } }, pubNow) as Record<string, any>;
    expect(docs["prs.json"].schema).toBe("shrincs-merge-train-status/1");
    expect(docs["prs.json"].prs["10"]).toEqual({
      state: "skipped",
      reason: "gate-missing",
      waiting: true,
      checked_at: checkedAt,
      at: "2026-12-19T16:50:00.000Z",
    });
    expect(docs["prs.json"].prs["11"]).toEqual({
      state: "skipped",
      reason: "draft",
      checked_at: checkedAt,
      at: "2026-12-19T16:50:00.000Z",
    });
    expect(docs["prs.json"].prs["11"].waiting).toBeUndefined();
    expect(docs["prs.json"].prs["12"]).toEqual({
      state: "eligible",
      head: "a".repeat(40),
      checked_at: checkedAt,
      at: "2026-12-19T16:50:00.000Z",
    });
  });
});
