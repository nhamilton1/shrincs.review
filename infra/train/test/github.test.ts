// Incident 2026-12-15: a 403 mid-scan (secondary rate limit, App shared with the merge-queue Lambda) restarted the
// whole scan every 15 s. The client now waits as GitHub asks and retries the same request.
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { rateLimitWaitMs, TrainGitHub } from "../src/github.ts";
import { TrainTokenSource } from "../src/token-source.ts";

const h = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });

describe("GitHub client rate limits", () => {
  it("waits Retry-After, else until the reset when nothing remains, else a minute; never under 30 s or over 10 min", () => {
    expect(rateLimitWaitMs(h({ "retry-after": "90" }), 0)).toBe(90_000);
    expect(rateLimitWaitMs(h({ "retry-after": "1" }), 0)).toBe(30_000);
    expect(rateLimitWaitMs(h({ "retry-after": "99999" }), 0)).toBe(600_000);
    expect(rateLimitWaitMs(h({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "200" }), 100_000)).toBe(101_000);
    expect(rateLimitWaitMs(h({ "x-ratelimit-remaining": "5", "x-ratelimit-reset": "200" }), 100_000)).toBe(60_000);
    expect(rateLimitWaitMs(h({}), 0)).toBe(60_000);
  });

  it("retries the same request after a 403 and a 429, then succeeds", async () => {
    const bodies: string[] = [];
    const seen: string[] = [];
    const waits: number[] = [];
    const answers = [
      new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), { status: 403, headers: { "retry-after": "60" } }),
      new Response("{}", { status: 429 }),
      new Response(JSON.stringify({ data: { rateLimit: { cost: 12, remaining: 100, resetAt: "x" }, ok: true } }), { status: 200 }),
    ];
    const fetchImpl = (async (_u: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      return answers.shift()!;
    }) as unknown as typeof fetch;

    const ghLayer = TrainGitHub.layer({
      fetchImpl,
      onRateLimit: (e) => Effect.sync(() => {
        seen.push(`${e.status}:${e.message}`);
        waits.push(e.waitMs);
      }),
    }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));

    const program = Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("query", { after: "cursor-7" }));
      yield* TestClock.adjust(Duration.seconds(60));
      yield* TestClock.adjust(Duration.seconds(60));
      const res = yield* Fiber.join(fiber);
      const stats = yield* gh.stats();
      return { res, stats };
    }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), ghLayer)));

    const { res, stats } = await Effect.runPromise(program);
    expect(res).toMatchObject({ ok: true });
    expect(new Set(bodies).size).toBe(1); // the same request three times: the scan keeps its cursor
    expect(waits).toEqual([60_000, 60_000]);
    expect(seen).toEqual(["403:You have exceeded a secondary rate limit.", "429:"]);
    expect(stats.spent).toBe(12);
    expect(stats.rateLimitWaits).toBe(2);
  });

  it("gives up after 8 rate-limit waits with GitHub's message in the error", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: "secondary rate limit" }), { status: 403 })) as unknown as typeof fetch;
    const ghLayer = TrainGitHub.layer({
      fetchImpl,
      onRateLimit: () => Effect.void,
    }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));

    const program = Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(Effect.exit(gh.graphql("q", {})));
      for (let i = 0; i < 8; i++) {
        yield* TestClock.adjust(Duration.seconds(60));
      }
      const exit = yield* Fiber.join(fiber);
      const stats = yield* gh.stats();
      return { exit, stats };
    }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), ghLayer)));

    const { exit, stats } = await Effect.runPromise(program);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.findError(exit.cause);
      expect(Result.isSuccess(err)).toBe(true);
      if (Result.isSuccess(err)) {
        expect(err.success).toMatchObject({
          _tag: "TrainGitHub.HttpError",
          status: 403,
          message: "secondary rate limit",
        });
      }
    }
    expect(stats.rateLimitWaits).toBe(8);
  });

  it("does not retry non-rate-limit 403 permission errors", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
    }) as unknown as typeof fetch;
    const ghLayer = TrainGitHub.layer({ fetchImpl }).pipe(
      Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))),
    );
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const gh = yield* TrainGitHub.Service;
        return yield* gh.graphql("q", {});
      }).pipe(Effect.provide(ghLayer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toBe(1);
  });

  it("retries once on 401 after invalidating the token and backs off on 502", async () => {
    let invalidations = 0;
    const answers = [
      new Response("{}", { status: 401 }),
      new Response("{}", { status: 502 }),
      new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
    ];
    const fetchImpl = (async () => answers.shift()!) as unknown as typeof fetch;
    const tokenLayer = Layer.succeed(
      TrainTokenSource.Service,
      TrainTokenSource.Service.of({
        token: () => Effect.succeed(Redacted.make(`tok-${invalidations}`)),
        invalidate: () => Effect.sync(() => { invalidations++; }),
      }),
    );
    const ghLayer = TrainGitHub.layer({ fetchImpl }).pipe(Layer.provide(tokenLayer));

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* TrainGitHub.Service;
        const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("q", {}));
        yield* TestClock.adjust(Duration.seconds(2));
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), ghLayer))),
    );
    expect(res).toEqual({ ok: true });
    expect(invalidations).toBe(1);
  });
});
