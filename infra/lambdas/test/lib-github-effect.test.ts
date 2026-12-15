// Effect-level tests for GitHubClient: TestClock-driven backoff, rate-limit waits,
// timeouts, interruption, reader failover, pagination, GraphQL, downloads, and typed errors.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { StaticTokenSource } from "../lib/broker-client.ts";
import { fakeFetch, jsonResponse, type FakeRoute } from "../lib/fakes.ts";
import {
  BaseBranchMissingError,
  BudgetExhaustedError,
  GitHubClient,
  GitHubError,
  RateLimitedError,
} from "../lib/github.ts";
import { HttpAttemptTimeout, HttpPortFailure } from "../lib/http-attempt.ts";

const API = "https://api.github.test";
const REPO = "shrincsnet/shrincs.review";
const SECRET_TOKEN = "ghs_super_secret_token_never_log";

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
}

/** Drain Node microtasks + ReadableStream ticks without any real-time sleep. */
const flushTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

function makeClient(routes: FakeRoute[], o: Partial<ConstructorParameters<typeof GitHubClient>[0]> = {}) {
  const f = fakeFetch(...routes);
  const gh = new GitHubClient({
    tokens: new StaticTokenSource(SECRET_TOKEN),
    repo: REPO,
    baseUrl: API,
    fetch: f,
    random: () => 1,
    ...o,
  });
  return { gh, f };
}

describe("GitHubClient Effect mechanics (TestClock)", () => {
  it("retries 502 with exact Schedule backoff on TestClock without custom sleep", async () => {
    let calls = 0;
    const { gh } = makeClient([() => {
      calls++;
      if (calls < 3) return new Response("bad gateway", { status: 502 });
      return jsonResponse({ number: 11 }, 200, {
        etag: '"abc123"',
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4997",
      });
    }], { backoffMs: 100, maxRetries: 3 });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(gh.requestEffect<{ number: number }>("GET", `/repos/${REPO}/pulls/11`));
      yield* flushTurn;
      expect(calls).toBe(1);

      // First retry delay is 100 ms (random = 1 -> 100 * 2^0 * 1.0 = 100)
      yield* TestClock.adjust(99);
      yield* flushTurn;
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(calls).toBe(2);

      // Second retry delay is 200 ms (100 * 2^1 * 1.0 = 200)
      yield* TestClock.adjust(199);
      yield* flushTurn;
      expect(calls).toBe(2);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(calls).toBe(3);

      const res = yield* Fiber.join(fiber);
      expect(res.status).toBe(200);
      expect(res.data).toEqual({ number: 11 });
      expect(res.headers.get("etag")).toBe('"abc123"');
    }));

    expect(gh.used).toBe(3);
    expect(gh.callsBy).toEqual({ read: 0, main_read: 3, main_write: 0 });
    expect(gh.rateLimit).toEqual({ limit: 5000, remaining: 4997 });
  });

  it("computes HTTP-date Retry-After and x-ratelimit-reset from Effect Clock and sleeps on TestClock", async () => {
    const baseMs = 1_700_000_000_000;
    const httpDate = new Date(baseMs + 3_000).toUTCString();
    let calls = 0;
    const { gh } = makeClient([() => {
      calls++;
      if (calls === 1) return jsonResponse({ message: "secondary" }, 429, { "retry-after": httpDate });
      if (calls === 2) {
        return jsonResponse({ message: "primary" }, 403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor((baseMs + 3_000) / 1000) + 4),
        });
      }
      return jsonResponse({ ok: true }, 200);
    }], { maxWaitMs: 8_000 });

    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(baseMs);
      const fiber = yield* Effect.forkChild(gh.requestEffect<{ ok: boolean }>("GET", `/repos/${REPO}/pulls/1`));
      yield* flushTurn;
      expect(calls).toBe(1);

      // HTTP-date wait is exactly 3000 ms from TestClock
      yield* TestClock.adjust(2_999);
      yield* flushTurn;
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(calls).toBe(2);

      // x-ratelimit-reset is 4 s ahead + 1 s safety padding = 5000 ms
      yield* TestClock.adjust(4_999);
      yield* flushTurn;
      expect(calls).toBe(2);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(calls).toBe(3);

      const res = yield* Fiber.join(fiber);
      expect(res.data).toEqual({ ok: true });
    }));
  });

  it("fails immediately with typed RateLimitedError (catchTag) when wait exceeds maxWaitMs", async () => {
    const baseMs = 1_700_000_000_000;
    const { gh } = makeClient([() => jsonResponse({ message: "API rate limit exceeded" }, 403, {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(baseMs / 1000) + 60),
      "x-ratelimit-resource": "core",
    })], { maxWaitMs: 8_000 });

    const caught = await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(baseMs);
      return yield* gh.requestEffect("GET", `/repos/${REPO}/pulls/1`).pipe(
        Effect.catchTag("Lambda.RateLimitedError", (e) => Effect.succeed(e)),
      );
    }));

    expect(caught).toBeInstanceOf(RateLimitedError);
    if (caught instanceof RateLimitedError) {
      expect(caught.waitMs).toBe(61_000);
      expect(caught.exhaustedResource).toBe("core");
      expect(caught.message).not.toContain(SECRET_TOKEN);
    }
    expect(gh.used).toBe(1);
  });

  it("aborts timed-out attempts on TestClock, retries with backoff, and succeeds", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    let calls = 0;
    const { gh } = makeClient([], {
      timeoutMs: 500,
      backoffMs: 200,
      maxRetries: 1,
      fetch: (_url, init) => {
        calls++;
        signals.push(init?.signal);
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
          });
        }
        return Promise.resolve(jsonResponse({ number: 99 }));
      },
    });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(gh.requestEffect<{ number: number }>("GET", `/repos/${REPO}/pulls/99`));
      yield* flushTurn;
      expect(calls).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      // Timeout fires at 500 ms
      yield* TestClock.adjust(499);
      yield* flushTurn;
      expect(signals[0]?.aborted).toBe(false);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(signals[0]?.aborted).toBe(true);
      expect(calls).toBe(1);

      // Backoff fires at +200 ms
      yield* TestClock.adjust(199);
      yield* flushTurn;
      expect(calls).toBe(1);
      yield* TestClock.adjust(1);
      yield* flushTurn;
      expect(calls).toBe(2);

      const res = yield* Fiber.join(fiber);
      expect(res.data).toEqual({ number: 99 });
    }));
  });

  it("surfaces HttpAttemptTimeout as Lambda.HttpPortFailure when maxRetries is 0", async () => {
    const { gh } = makeClient([], {
      timeoutMs: 250,
      maxRetries: 0,
      fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    });

    const err = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        gh.requestEffect("GET", `/repos/${REPO}/pulls/1`).pipe(
          Effect.catchTag("Lambda.HttpPortFailure", (e) => Effect.succeed(e)),
        ),
      );
      yield* flushTurn;
      yield* TestClock.adjust(250);
      yield* flushTurn;
      return yield* Fiber.join(fiber);
    }));

    expect(err).toBeInstanceOf(HttpAttemptTimeout);
    expect(err).toBeInstanceOf(HttpPortFailure);
    if (err instanceof HttpPortFailure) {
      expect(err.phase).toBe("fetch");
    }
  });

  it("cancels pending retry sleep cleanly on fiber interruption without issuing another attempt", async () => {
    let calls = 0;
    const { gh } = makeClient([() => {
      calls++;
      return new Response("bad gateway", { status: 502 });
    }], { backoffMs: 1_000, maxRetries: 3 });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(gh.requestEffect("GET", `/repos/${REPO}/pulls/1`));
      yield* flushTurn;
      expect(calls).toBe(1);

      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(10_000);
      yield* flushTurn;
      expect(calls).toBe(1);
    }));

    expect(gh.used).toBe(1);
  });

  it("fails over across reader tokens immediately with zero TestClock delay and preserves reader on /search/* limit", async () => {
    const { gh, f } = makeClient([(r) => {
      if (r.url.pathname === "/search/issues") {
        return r.headers.authorization === "Bearer ghs_reader_a"
          ? jsonResponse({ message: "secondary rate limit" }, 403, { "retry-after": "60" })
          : jsonResponse({ total_count: 4 });
      }
      if (r.url.pathname === `/repos/${REPO}/pulls/1`) {
        return jsonResponse({ number: 1 });
      }
      return undefined;
    }], { readTokens: new StaticTokenSource("ghs_reader_a") });

    const count = await runWithTestClock(Effect.gen(function* () {
      // /search/* rate limit falls back to main for this call only, without sleeping or evicting reader
      const search = yield* gh.requestEffect<{ total_count: number }>("GET", "/search/issues", { query: { q: "is:pr", per_page: 1 } });
      // Next core REST read still uses ghs_reader_a
      yield* gh.requestEffect("GET", `/repos/${REPO}/pulls/1`);
      return search.data.total_count;
    }));

    expect(count).toBe(4);
    expect(f.requests.map((r) => r.headers.authorization)).toEqual([
      "Bearer ghs_reader_a",
      `Bearer ${SECRET_TOKEN}`,
      "Bearer ghs_reader_a",
    ]);
    expect(gh.readRefused).toEqual({ "limited /search/issues": 1 });
  });

  it("paginateEffect follows Link headers, retries transient page failures on TestClock, and enforces budget", async () => {
    const path = `/repos/${REPO}/pulls/7/files`;
    let page2Calls = 0;
    const { gh } = makeClient([(r) => {
      if (r.url.pathname !== path) return undefined;
      const page = Number(r.url.searchParams.get("page") ?? 1);
      if (page === 1) {
        return jsonResponse([{ filename: "a.md" }], 200, { link: `<${API}${path}?per_page=100&page=2>; rel="next"` });
      }
      page2Calls++;
      if (page2Calls === 1) return new Response("unavailable", { status: 503 });
      return jsonResponse([{ filename: "b.md" }], 200);
    }], { backoffMs: 150, budget: 5 });

    const files = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(gh.paginateEffect<{ filename: string }>(path));
      yield* flushTurn;
      expect(page2Calls).toBe(1);
      yield* TestClock.adjust(150);
      yield* flushTurn;
      return yield* Fiber.join(fiber);
    }));

    expect(files.map((x) => x.filename)).toEqual(["a.md", "b.md"]);
    expect(gh.used).toBe(3);

    // Exhaust remaining budget (2 calls left)
    const exhausted = await runWithTestClock(Effect.gen(function* () {
      yield* gh.requestEffect("GET", path);
      yield* gh.requestEffect("GET", path);
      return yield* gh.requestEffect("GET", path).pipe(
        Effect.catchTag("Lambda.BudgetExhaustedError", (e) => Effect.succeed(e)),
      );
    }));
    expect(exhausted).toBeInstanceOf(BudgetExhaustedError);
    if (exhausted instanceof BudgetExhaustedError) {
      expect(exhausted.budget).toBe(5);
      expect(exhausted.message).not.toContain(SECRET_TOKEN);
    }
  });

  it("supports typed BaseBranchMissingError via catchTag on getBranchShaEffect and branchExistsEffect", async () => {
    const { gh } = makeClient([(r) => {
      if (r.url.pathname.endsWith("/git/ref/heads/main")) return jsonResponse({ object: { sha: "a".repeat(40) } });
      if (r.url.pathname.endsWith("/git/ref/heads/empty")) return jsonResponse({ message: "Git Repository is empty." }, 409);
      return jsonResponse({ message: "Not Found" }, 404);
    }]);

    await runWithTestClock(Effect.gen(function* () {
      expect(yield* gh.getBranchShaEffect("main")).toBe("a".repeat(40));
      expect(yield* gh.branchExistsEffect("main")).toBe(true);
      expect(yield* gh.branchExistsEffect("missing")).toBe(false);

      const err = yield* gh.getBranchShaEffect("empty").pipe(
        Effect.catchTag("Lambda.BaseBranchMissingError", (e) => Effect.succeed(e)),
      );
      expect(err).toBeInstanceOf(BaseBranchMissingError);
      if (err instanceof BaseBranchMissingError) {
        expect(err.branch).toBe("empty");
        expect(err.status).toBe(409);
      }
    }));
  });

  it("graphqlEffect retries queries on TestClock, surfaces GraphQL errors with graphqlType, and never retries mutations", async () => {
    let queryCalls = 0;
    let mutationCalls = 0;
    const { gh } = makeClient([(r) => {
      if (r.url.pathname !== "/graphql") return undefined;
      const parsed = JSON.parse(r.body) as { query: string };
      if (parsed.query.startsWith("query")) {
        queryCalls++;
        if (queryCalls === 1) return new Response("err", { status: 503 });
        if (queryCalls === 2) return jsonResponse({ data: { viewer: { login: "bot" } } });
        return jsonResponse({ errors: [{ type: "NOT_FOUND", message: "missing" }] });
      }
      mutationCalls++;
      return new Response("err", { status: 503 });
    }], { backoffMs: 100, maxRetries: 2 });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(gh.graphqlEffect<{ viewer: { login: string } }>("query { viewer { login } }"));
      yield* flushTurn;
      expect(queryCalls).toBe(1);
      yield* TestClock.adjust(100);
      yield* flushTurn;
      expect(yield* Fiber.join(fiber)).toEqual({ viewer: { login: "bot" } });

      const gqlErr = yield* gh.graphqlEffect("query { node(id: \"x\") { id } }").pipe(
        Effect.catchTag("Lambda.GitHubError", (e) => Effect.succeed(e)),
      );
      expect(gqlErr).toBeInstanceOf(GitHubError);
      if (gqlErr instanceof GitHubError) {
        expect(gqlErr.graphqlType).toBe("NOT_FOUND");
        expect(gqlErr.message).not.toContain(SECRET_TOKEN);
      }

      const mutExit = yield* Effect.exit(gh.graphqlEffect("mutation { noop }"));
      expect(Exit.isFailure(mutExit)).toBe(true);
      if (Exit.isFailure(mutExit)) expect(Cause.squash(mutExit.cause)).toBeInstanceOf(GitHubError);
      expect(mutationCalls).toBe(1);
    }));
  });

  it("replays idempotent check completions and labels via *Effect methods on TestClock", async () => {
    let calls = 0;
    const { gh } = makeClient([(r) => {
      calls++;
      if (calls % 2 === 1) return new Response("err", { status: 502 });
      return jsonResponse({}, r.method === "DELETE" ? 404 : 200);
    }], { backoffMs: 50, maxRetries: 1 });

    await runWithTestClock(Effect.gen(function* () {
      const f1 = yield* Effect.forkChild(gh.updateCheckRunEffect(1, { status: "completed", conclusion: "success" }));
      yield* flushTurn;
      yield* TestClock.adjust(50);
      yield* flushTurn;
      yield* Fiber.join(f1);

      const f2 = yield* Effect.forkChild(gh.addLabelsEffect(2, ["kind:finding"]));
      yield* flushTurn;
      yield* TestClock.adjust(50);
      yield* flushTurn;
      yield* Fiber.join(f2);

      const f3 = yield* Effect.forkChild(gh.removeLabelEffect(2, "kind:finding"));
      yield* flushTurn;
      yield* TestClock.adjust(50);
      yield* flushTurn;
      yield* Fiber.join(f3);
    }));

    expect(calls).toBe(6);
  });

  it("downloadArchiveEffect strips Authorization on redirect hop and honors downloadTimeoutMs on TestClock", async () => {
    const sha = "d".repeat(40);
    const { gh, f } = makeClient([(r) => {
      if (r.url.pathname === `/repos/${REPO}/tarball/${sha}`) {
        return new Response(null, { status: 302, headers: { location: "https://codeload.github.test/archive.tar.gz" } });
      }
      if (r.url.host === "codeload.github.test") {
        return new Response("ARCHIVE_DATA", { headers: { "content-length": "12" } });
      }
      return undefined;
    }]);

    const dl = await runWithTestClock(gh.downloadArchiveEffect(sha));
    expect(dl.length).toBe(12);
    expect(await new Response(dl.body).text()).toBe("ARCHIVE_DATA");
    expect(f.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(f.requests[1]!.headers.authorization).toBeUndefined();

    // Hung redirect hop times out via downloadTimeoutMs on TestClock
    const { gh: slowGh } = makeClient([], {
      downloadTimeoutMs: 300,
      fetch: (url, init) => {
        if (url.includes("/tarball/")) {
          return Promise.resolve(new Response(null, { status: 302, headers: { location: "https://codeload.github.test/slow.tar.gz" } }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });

    const timeoutErr = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        slowGh.downloadArchiveEffect(sha).pipe(
          Effect.catchTag("Lambda.HttpPortFailure", (e) => Effect.succeed(e)),
        ),
      );
      yield* flushTurn;
      yield* TestClock.adjust(300);
      yield* flushTurn;
      return yield* Fiber.join(fiber);
    }));
    expect(timeoutErr).toBeInstanceOf(HttpAttemptTimeout);
  });

  it("preserves custom sleep error identity at Promise boundary and HttpPortFailure at Effect boundary", async () => {
    const sleepBoom = new Error("sleep aborted by harness");
    const { gh } = makeClient([() => new Response("err", { status: 502 })], {
      sleep: async () => { throw sleepBoom; },
      maxRetries: 2,
    });

    await expect(gh.getPr(1)).rejects.toBe(sleepBoom);

    const effErr = await runWithTestClock(
      gh.requestEffect("GET", `/repos/${REPO}/pulls/1`).pipe(
        Effect.catchTag("Lambda.HttpPortFailure", (e) => Effect.succeed(e)),
      ),
    );
    expect(effErr).toBeInstanceOf(HttpPortFailure);
    if (effErr instanceof HttpPortFailure) {
      expect(effErr.phase).toBe("sleep");
      expect(effErr.cause).toBe(sleepBoom);
    }
  });
});
