import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
    expect(Object.keys(d["prs.json"].prs)).toEqual(["1", "2"]);
    expect(d["batches.json"].batches).toHaveLength(1);
    expect(d["batches.json"].batches[0]).toMatchObject({ prs: [1], pushed: { dryRun: false } });
    now += 25 * 3600_000;
    const later = book.documents({ mode: "live", eligible: 0, skips: {} }, now) as Record<string, any>;
    expect(Object.keys(later["prs.json"].prs)).toEqual(["2"]);
  });

  it("writes each document to data/api/merge-train/ with a short cache", async () => {
    const puts: { url: string; headers: Record<string, string> }[] = [];
    const awsLayer = Layer.succeed(
      TrainAws.Service,
      TrainAws.Service.of({
        region: "us-east-1",
        request: (_svc, url, _m, headers) =>
          Effect.sync(() => {
            puts.push({ url, headers });
            return { status: 200, text: "" };
          }),
        json: () => Effect.die("unused"),
        invoke: () => Effect.die("unused"),
        sqsReceive: () => Effect.die("unused"),
        sqsDelete: () => Effect.die("unused"),
        ddb: () => Effect.die("unused"),
      }),
    );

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
});
