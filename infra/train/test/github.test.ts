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
import { describe, expect, it } from "@effect/vitest";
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

  it.effect("retries the same request after a 403 and a 429, then succeeds", () => Effect.gen(function* () {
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

    const { res, stats } = yield* Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("query", { after: "cursor-7" }));
      yield* TestClock.adjust(Duration.seconds(60));
      yield* TestClock.adjust(Duration.seconds(60));
      const res = yield* Fiber.join(fiber);
      const stats = yield* gh.stats();
      return { res, stats };
    }).pipe(Effect.provide(ghLayer));
    expect(res).toMatchObject({ ok: true });
    expect(new Set(bodies).size).toBe(1); // the same request three times: the scan keeps its cursor
    expect(waits).toEqual([60_000, 60_000]);
    expect(seen).toEqual(["403:You have exceeded a secondary rate limit.", "429:HTTP 429"]);
    expect(stats.spent).toBe(12);
    expect(stats.rateLimitWaits).toBe(2);
  }));

  it.effect("gives up after 8 rate-limit waits with GitHub's message in the error", () => Effect.gen(function* () {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: "secondary rate limit" }), { status: 403 })) as unknown as typeof fetch;
    const ghLayer = TrainGitHub.layer({
      fetchImpl,
      onRateLimit: () => Effect.void,
    }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));

    const { exit, stats } = yield* Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(Effect.exit(gh.graphql("q", {})));
      for (let i = 0; i < 8; i++) {
        yield* TestClock.adjust(Duration.seconds(60));
      }
      const exit = yield* Fiber.join(fiber);
      const stats = yield* gh.stats();
      return { exit, stats };
    }).pipe(Effect.provide(ghLayer));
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
  }));

  it.effect("retries transient empty 200 GraphQL bodies and turns exhausted empty bodies into a typed GraphQL error", () => Effect.gen(function* () {
    const recoveryAnswers = [
      new Response("", { status: 200 }),
      new Response(JSON.stringify({ data: null, errors: [{ type: "INTERNAL", message: "Something went wrong" }] }), { status: 200 }),
      new Response(JSON.stringify({ data: { rateLimit: { cost: 5, remaining: 4995, resetAt: "x" }, ok: true } }), { status: 200 }),
    ];
    const recoverLayer = TrainGitHub.layer({
      fetchImpl: (async () => recoveryAnswers.shift()!) as unknown as typeof fetch,
      onRateLimit: () => Effect.void,
    }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));

    const recovered = yield* Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("q", {}));
      yield* TestClock.adjust(Duration.seconds(2));
      yield* TestClock.adjust(Duration.seconds(4));
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(recoverLayer));
    expect(recovered).toMatchObject({ ok: true });

    const exhaust = (body: () => Response) =>
      Effect.gen(function* () {
        let calls = 0;
        const ghLayer = TrainGitHub.layer({
          fetchImpl: (async () => {
            calls++;
            return body();
          }) as unknown as typeof fetch,
          onRateLimit: () => Effect.void,
        }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));
        const err = yield* Effect.gen(function* () {
          const gh = yield* TrainGitHub.Service;
          const fiber = yield* Effect.forkChild(Effect.flip(gh.graphql("q", {})));
          yield* TestClock.adjust(Duration.seconds(2));
          yield* TestClock.adjust(Duration.seconds(4));
          yield* TestClock.adjust(Duration.seconds(6));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(ghLayer));
        return { err, calls };
      });

    const r1 = yield* exhaust(() => new Response("null", { status: 200 }));
    const r2 = yield* exhaust(() => new Response(JSON.stringify({ data: null, errors: null }), { status: 200 }));
    const r3 = yield* exhaust(() => new Response(JSON.stringify({ errors: [null] }), { status: 200 }));
    const r4 = yield* exhaust(() => new Response("{\"data\":", { status: 200 }));
    const r5 = yield* exhaust(() => new Response(JSON.stringify({ errors: [{ type: "SERVICE_UNAVAILABLE" }] }), { status: 200 }));
    expect([r1, r2, r3, r4, r5]).toMatchObject([
      { calls: 4, err: { _tag: "TrainGitHub.GraphQLError", message: "empty GraphQL response" } },
      { calls: 4, err: { _tag: "TrainGitHub.GraphQLError", message: "empty GraphQL response" } },
      { calls: 4, err: { _tag: "TrainGitHub.GraphQLError", message: "empty GraphQL response" } },
      { calls: 4, err: { _tag: "TrainGitHub.GraphQLError", message: "empty GraphQL response" } },
      { calls: 4, err: { _tag: "TrainGitHub.GraphQLError", message: "SERVICE_UNAVAILABLE" } },
    ]);
  }));

  it.effect("retries HTTP 200 GraphQL RATE_LIMITED errors under the rate-limit policy without retrying syntax errors", () => Effect.gen(function* () {
    const waits: number[] = [];
    const answers = [
      new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }), {
        status: 200,
        headers: { "retry-after": "45" },
      }),
      new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
    ];
    const ghLayer = TrainGitHub.layer({
      fetchImpl: (async () => answers.shift()!) as unknown as typeof fetch,
      onRateLimit: (e) => Effect.sync(() => void waits.push(e.waitMs)),
    }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));

    const res = yield* Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("q", {}));
      yield* TestClock.adjust(Duration.seconds(45));
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(ghLayer));
    expect(res).toEqual({ ok: true });
    expect(waits).toEqual([45_000]);

    let syntaxCalls = 0;
    const syntaxLayer = TrainGitHub.layer({
      fetchImpl: (async () => {
        syntaxCalls++;
        return new Response(JSON.stringify({ errors: [{ type: "PARSE_ERROR", message: "bad query" }] }), { status: 200 });
      }) as unknown as typeof fetch,
    }).pipe(Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))));
    const err = yield* Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      return yield* Effect.flip(gh.graphql("q", {}));
    }).pipe(Effect.provide(syntaxLayer));
    expect(err).toMatchObject({ _tag: "TrainGitHub.GraphQLError", message: "PARSE_ERROR" });
    expect(syntaxCalls).toBe(1);
  }));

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

  it("waits out a 403 without a message as a rate limit, and names the status of a GraphQL failure", async () => {
    const answers = [
      () => new Response("<html>slow down</html>", { status: 403 }),
      () => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
      () => new Response("", { status: 400 }),
    ];
    const fetchImpl = (async () => answers.shift()!()) as unknown as typeof fetch;
    const ghLayer = TrainGitHub.layer({ fetchImpl, onRateLimit: () => Effect.void }).pipe(
      Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))),
    );
    const { res, stats, failed } = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* TrainGitHub.Service;
        const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("q", {}));
        yield* TestClock.adjust(Duration.seconds(60));
        const res = yield* Fiber.join(fiber);
        const failed = yield* Effect.flip(gh.graphql("q", {}));
        return { res, stats: yield* gh.stats(), failed };
      }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), ghLayer))),
    );
    expect(res).toEqual({ ok: true });
    expect(stats.rateLimitWaits).toBe(1);
    expect(failed).toMatchObject({ _tag: "TrainGitHub.HttpError", status: 400, path: "/graphql", message: "HTTP 400" });
  });

  describe("REST under the shared retry policy", () => {
    const restClient = (answers: (() => Response)[], seen: string[] = []) => {
      const fetchImpl = (async (_u: unknown, init: RequestInit) => {
        seen.push(String(init.method));
        return answers.shift()!();
      }) as unknown as typeof fetch;
      return TrainGitHub.layer({ fetchImpl, onRateLimit: () => Effect.void }).pipe(
        Layer.provide(TrainTokenSource.envLayer(Redacted.make("t"))),
      );
    };
    const PATH = "/repos/o/r/commits/abc/check-runs?check_name=shrincs-gate";
    const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });

    it("sends a GET again after a 5xx (2, then 4 s later) and counts every attempt", async () => {
      const layer = restClient([() => new Response("{}", { status: 502 }), () => new Response("{}", { status: 503 }), ok]);
      const { res, stats, early } = await Effect.runPromise(
        Effect.gen(function* () {
          const gh = yield* TrainGitHub.Service;
          const fiber = yield* Effect.forkChild(gh.rest<{ ok: boolean }>(PATH));
          yield* TestClock.adjust(Duration.millis(1999));
          const early = (yield* gh.stats()).restCalls;
          yield* TestClock.adjust(Duration.millis(1));
          yield* TestClock.adjust(Duration.seconds(4));
          const res = yield* Fiber.join(fiber);
          return { res, stats: yield* gh.stats(), early };
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), layer))),
      );
      expect(res).toEqual({ ok: true });
      expect(early).toBe(1);
      expect(stats.restCalls).toBe(3);
    });

    it("waits out a REST rate limit as long as GitHub asks", async () => {
      const layer = restClient([() => new Response("{}", { status: 429, headers: { "retry-after": "90" } }), ok]);
      const { res, stats } = await Effect.runPromise(
        Effect.gen(function* () {
          const gh = yield* TrainGitHub.Service;
          const fiber = yield* Effect.forkChild(gh.rest<{ ok: boolean }>(PATH));
          yield* TestClock.adjust(Duration.seconds(89));
          expect((yield* gh.stats()).restCalls).toBe(1);
          yield* TestClock.adjust(Duration.seconds(1));
          const res = yield* Fiber.join(fiber);
          return { res, stats: yield* gh.stats() };
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), layer))),
      );
      expect(res).toEqual({ ok: true });
      expect(stats).toMatchObject({ restCalls: 2, rateLimitWaits: 1 });
    });

    it("gives up after 3 retries of a 5xx with the HTTP status in the error", async () => {
      const layer = restClient(Array.from({ length: 4 }, () => () => new Response("{}", { status: 500 })));
      const { exit, stats } = await Effect.runPromise(
        Effect.gen(function* () {
          const gh = yield* TrainGitHub.Service;
          const fiber = yield* Effect.forkChild(Effect.exit(gh.rest(PATH)));
          yield* TestClock.adjust(Duration.seconds(12));
          return { exit: yield* Fiber.join(fiber), stats: yield* gh.stats() };
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), layer))),
      );
      expect(stats.restCalls).toBe(4);
      expect(Exit.isFailure(exit) && Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({
        _tag: "TrainGitHub.HttpError",
        status: 500,
        path: "/repos/o/r/commits/abc/check-runs",
        message: "HTTP 500",
      });
    });

    it("sends an idempotent PATCH again, but never a POST", async () => {
      const seen: string[] = [];
      const layer = restClient([() => new Response("{}", { status: 502 }), ok, () => new Response("{}", { status: 502 })], seen);
      const { patched, posted } = await Effect.runPromise(
        Effect.gen(function* () {
          const gh = yield* TrainGitHub.Service;
          const fiber = yield* Effect.forkChild(gh.rest("/repos/o/r/pulls/1", { method: "PATCH", body: { state: "closed" }, idempotent: true }));
          yield* TestClock.adjust(Duration.seconds(2));
          const patched = yield* Fiber.join(fiber);
          const posted = yield* Effect.exit(gh.rest("/repos/o/r/pulls/1/reviews", { method: "POST", body: { event: "COMMENT", body: "x" } }));
          return { patched, posted };
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), layer))),
      );
      expect(patched).toEqual({ ok: true });
      expect(Exit.isFailure(posted)).toBe(true);
      expect(seen).toEqual(["PATCH", "PATCH", "POST"]);
    });
  });

  it.effect("retries once on 401 after invalidating the token and backs off on 502", () => Effect.gen(function* () {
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

    const res = yield* Effect.gen(function* () {
      const gh = yield* TrainGitHub.Service;
      const fiber = yield* Effect.forkChild(gh.graphql<{ ok: boolean }>("q", {}));
      yield* TestClock.adjust(Duration.seconds(2));
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(ghLayer));
    expect(res).toEqual({ ok: true });
    expect(invalidations).toBe(1);
  }));
});
