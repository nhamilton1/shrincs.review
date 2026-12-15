import { expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { GitHubContentFetcher } from "../src/contentsync.ts";
import { HttpGitHubClient, type ReadCredential } from "../src/github.ts";
import { brokerReadToken, ISSUE_FILER_TIMEOUT_MS, type Invoker } from "../src/issuefiler.ts";
import { ApiError } from "../src/util.ts";

const REPO = "shrincsnet/shrincs.review";
const CALLBACK = "https://example.test/callback";
const SHA = "b".repeat(40);
const FROM = new Date("2025-12-01T00:00:00Z");
const TO = new Date("2026-12-01T00:00:00Z");

function validBrokerReply(token: string) {
  return {
    token,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    permissions: { issues: "write" },
  };
}

function graphqlUserReply(login = "alice") {
  return {
    data: {
      u: {
        databaseId: 42,
        login,
        createdAt: "2020-01-01T00:00:00Z",
        contributionsCollection: {
          contributionCalendar: {
            weeks: [{ contributionDays: [{ date: "2026-10-01", contributionCount: 4 }] }],
          },
        },
      },
    },
  };
}

function commitReply(sha = SHA) {
  return { sha, commit: { committer: { date: "2026-12-14T00:00:00Z" } } };
}

it.effect("invalidates cached brokerReadToken on HTTP 401 in HttpGitHubClient and fetches a fresh token on the next call", () =>
  Effect.gen(function* () {
    let seq = 0;
    const invoke = vi.fn<Invoker["invoke"]>(async () => validBrokerReply(`ghs_broker_secret_${++seq}`));
    const credential = brokerReadToken({ invoke }, "broker");
    const authHeaders: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      authHeaders.push(String(new Headers(init?.headers).get("authorization")));
      if (authHeaders.length === 1) {
        return new Response("bad credentials ghs_broker_secret_1", { status: 401 });
      }
      return Response.json(graphqlUserReply("alice"));
    });

    const client = new HttpGitHubClient("id", "secret", CALLBACK, credential, { fetch: mockFetch });

    // First call gets token 1, hits 401, does not retry automatically, and invalidates token 1.
    const first = yield* client.fetchUserEffect("alice", FROM, TO).pipe(Effect.exit);
    expect(Exit.isFailure(first)).toBe(true);
    if (Exit.isFailure(first)) {
      const error = Cause.squash(first.cause);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ category: "unavailable", reason: "github-graphql-401", httpStatus: 503 });
      expect(String(error)).not.toContain("ghs_broker_secret_1");
      expect(JSON.stringify(error)).not.toContain("ghs_broker_secret_1");
    }
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledOnce();

    // Next call fetches token 2 from the broker and succeeds.
    const second = yield* client.fetchUserEffect("alice", FROM, TO);
    expect(second).toMatchObject({ databaseId: 42, login: "alice", contributionsByMonth: { "2026-10": 4 } });
    expect(invoke).toHaveBeenCalledTimes(2);

    // Invalidating an already-superseded token does not evict the fresh cached token.
    credential.invalidate("ghs_broker_secret_1");
    const third = yield* client.fetchUserEffect("alice", FROM, TO);
    expect(third.login).toBe("alice");
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(authHeaders).toEqual([
      "bearer ghs_broker_secret_1",
      "bearer ghs_broker_secret_2",
      "bearer ghs_broker_secret_2",
    ]);
  }),
);

it.effect("shares brokerReadToken 401 invalidation across GitHubContentFetcher and HttpGitHubClient", () =>
  Effect.gen(function* () {
    let seq = 0;
    const invoke = vi.fn<Invoker["invoke"]>(async () => validBrokerReply(`ghs_shared_${++seq}`));
    const credential = brokerReadToken({ invoke }, "broker");

    const contentHeaders: string[] = [];
    const contentFetch = vi.fn<typeof fetch>(async (_url, init) => {
      contentHeaders.push(String(new Headers(init?.headers).get("authorization")));
      if (contentHeaders.length === 1) {
        return new Response("expired ghs_shared_1", { status: 401 });
      }
      return Response.json(commitReply());
    });

    const graphqlHeaders: string[] = [];
    const graphqlFetch = vi.fn<typeof fetch>(async (_url, init) => {
      graphqlHeaders.push(String(new Headers(init?.headers).get("authorization")));
      return Response.json(graphqlUserReply("bob"));
    });

    const content = new GitHubContentFetcher(REPO, credential, 5_000, contentFetch);
    const github = new HttpGitHubClient("id", "secret", CALLBACK, credential, { fetch: graphqlFetch });

    // Content sync hits 401 with token 1 and invalidates the shared broker credential.
    const failed = yield* content.commitEffect(SHA).pipe(Effect.exit);
    expect(Exit.isFailure(failed)).toBe(true);
    if (Exit.isFailure(failed)) {
      const error = Cause.squash(failed.cause) as Error;
      expect(error.message).toBe(`commits/${SHA}: HTTP 401`);
      expect(error.message).not.toContain("ghs_shared_1");
    }
    expect(invoke).toHaveBeenCalledOnce();

    // HttpGitHubClient immediately refreshes token 2 from the broker.
    const user = yield* github.fetchUserEffect("bob", FROM, TO);
    expect(user.login).toBe("bob");
    expect(invoke).toHaveBeenCalledTimes(2);

    // GitHubContentFetcher reuses the fresh cached token 2 without another broker call.
    const commit = yield* content.commitEffect(SHA);
    expect(commit).toEqual({ sha: SHA, date: "2026-12-14T00:00:00Z" });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(contentHeaders).toEqual(["Bearer ghs_shared_1", "Bearer ghs_shared_2"]);
    expect(graphqlHeaders).toEqual(["bearer ghs_shared_2"]);
  }),
);

it.effect("dispatches brokerReadToken via native getEffect without calling the Promise adapter or nested runPromise", () =>
  Effect.gen(function* () {
    const invoke = vi.fn<Invoker["invoke"]>(async () => validBrokerReply("ghs_native_1"));
    const broker = brokerReadToken({ invoke }, "broker");
    const promiseAdapter = vi.fn((signal?: AbortSignal) => broker(signal));
    const getEffectSpy = vi.spyOn(broker, "getEffect");
    const invalidateSpy = vi.spyOn(broker, "invalidate");
    const wrapped: ReadCredential = Object.assign(promiseAdapter, {
      getEffect: () => broker.getEffect(),
      invalidate: (token: string) => broker.invalidate(token),
    });

    const graphqlFetch = vi.fn<typeof fetch>(async () => Response.json(graphqlUserReply("alice")));
    const contentFetch = vi.fn<typeof fetch>(async () => Response.json(commitReply()));

    const github = new HttpGitHubClient("id", "secret", CALLBACK, wrapped, { fetch: graphqlFetch });
    const content = new GitHubContentFetcher(REPO, wrapped, 5_000, contentFetch);

    expect((yield* github.fetchUserEffect("alice", FROM, TO)).login).toBe("alice");
    expect(yield* content.latestEffect()).toEqual({ sha: SHA, date: "2026-12-14T00:00:00Z" });

    expect(promiseAdapter).not.toHaveBeenCalled();
    expect(getEffectSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledOnce();
  }),
);

it.effect("asks broker-reporter for a token, reuses it until 5 minutes before expiry on the caller's Clock, then asks again", () =>
  Effect.gen(function* () {
    const invocations: { fn: string; payload: unknown }[] = [];
    const invoker: Invoker = {
      async invoke(fn, payload) {
        invocations.push({ fn, payload });
        // TestClock starts at the epoch: token n expires n hours after it.
        return { token: `ghs_${invocations.length}`, expires_at: new Date(invocations.length * 3_600_000).toISOString(), permissions: { issues: "write" } };
      },
    };
    const token = brokerReadToken(invoker, "shrincs-broker-reporter").getEffect();
    expect(yield* token).toBe("ghs_1");
    yield* TestClock.adjust("54 minutes");
    expect(yield* token).toBe("ghs_1");
    expect(invocations).toEqual([{ fn: "shrincs-broker-reporter", payload: { action: "token" } }]);
    yield* TestClock.adjust("2 minutes"); // 4 minutes left
    expect(yield* token).toBe("ghs_2");
    expect(invocations.length).toBe(2);
  }),
);

it.effect("runs brokerCredential timeout on the caller's TestClock (proving no nested Effect.runPromise)", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    let brokerSignal: AbortSignal | undefined;
    const invoke = vi.fn<Invoker["invoke"]>((_fn, _payload, signal) => {
      brokerSignal = signal;
      started.openUnsafe();
      return new Promise(() => {});
    });
    const credential = brokerReadToken({ invoke }, "broker");
    const mockFetch = vi.fn<typeof fetch>();

    // Outer timeouts are longer than ISSUE_FILER_TIMEOUT_MS so brokerCredential's internal timeout fires first.
    const github = new HttpGitHubClient("id", "secret", CALLBACK, credential, {
      timeoutMs: ISSUE_FILER_TIMEOUT_MS * 3,
      fetch: mockFetch,
    });
    const content = new GitHubContentFetcher(REPO, credential, ISSUE_FILER_TIMEOUT_MS * 3, mockFetch);

    const ghFiber = yield* github.fetchUserEffect("alice", FROM, TO).pipe(Effect.exit, Effect.forkScoped);
    const csFiber = yield* content.latestEffect().pipe(Effect.exit, Effect.forkScoped);

    yield* started.await;
    expect(invoke).toHaveBeenCalledOnce();
    expect(brokerSignal?.aborted).toBe(false);

    yield* TestClock.adjust(ISSUE_FILER_TIMEOUT_MS - 1);
    expect(ghFiber.pollUnsafe()).toBeUndefined();
    expect(csFiber.pollUnsafe()).toBeUndefined();
    expect(brokerSignal?.aborted).toBe(false);

    yield* TestClock.adjust(1);
    const ghExit = yield* Fiber.join(ghFiber);
    const csExit = yield* Fiber.join(csFiber);

    expect(brokerSignal?.aborted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(Exit.isFailure(ghExit)).toBe(true);
    if (Exit.isFailure(ghExit)) {
      expect(Cause.squash(ghExit.cause)).toMatchObject({
        category: "unavailable",
        reason: "github-app-credential-unavailable",
      });
    }
    expect(Exit.isFailure(csExit)).toBe(true);
    if (Exit.isFailure(csExit)) {
      expect(Cause.squash(csExit.cause)).toMatchObject({
        message: "commits/main: GitHub read credential unavailable",
      });
    }
  }),
);

it.effect("propagates native fiber interruption through brokerReadToken.getEffect without abandoning shared waiters", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    const bothEntered = yield* Latch.make();
    let entered = 0;
    let brokerSignal: AbortSignal | undefined;
    const invoke = vi.fn<Invoker["invoke"]>()
      .mockImplementationOnce((_fn, _payload, signal) => {
        brokerSignal = signal;
        started.openUnsafe();
        return new Promise(() => {});
      })
      .mockResolvedValueOnce(validBrokerReply("ghs_after_interrupt"));
    const broker = brokerReadToken({ invoke }, "broker");
    const credential: ReadCredential = Object.assign(
      (signal?: AbortSignal) => broker(signal),
      {
        getEffect: () => Effect.suspend(() => {
          if (++entered === 2) bothEntered.openUnsafe();
          return broker.getEffect();
        }),
        invalidate: (token: string) => broker.invalidate(token),
      },
    );
    const mockFetch = vi.fn<typeof fetch>(async () => Response.json(graphqlUserReply("alice")));

    const github = new HttpGitHubClient("id", "secret", CALLBACK, credential, { fetch: mockFetch });
    const content = new GitHubContentFetcher(REPO, credential, 5_000, mockFetch);

    const f1 = yield* github.fetchUserEffect("alice", FROM, TO).pipe(Effect.forkScoped);
    const f2 = yield* content.commitEffect(SHA).pipe(Effect.forkScoped);
    yield* started.await;
    yield* bothEntered.await;
    yield* Effect.yieldNow;

    // Interrupting the first reader leaves the shared broker invoke alive for the second reader.
    yield* Fiber.interrupt(f1);
    expect(brokerSignal?.aborted).toBe(false);

    // Interrupting the last reader aborts the underlying broker invoke.
    yield* Fiber.interrupt(f2);
    expect(brokerSignal?.aborted).toBe(true);

    // Next call starts a fresh invoke and succeeds.
    const viewer = yield* github.fetchUserEffect("alice", FROM, TO);
    expect(viewer.login).toBe("alice");
    expect(invoke).toHaveBeenCalledTimes(2);
  }),
);

it.effect("suppresses throwing invalidate callbacks in HttpGitHubClient without masking 401 or leaking secrets", () =>
  Effect.gen(function* () {
    const stale = "ghs_stale_throwing_secret";
    const fresh = "ghs_fresh_after_throw";
    let current = stale;
    const invalidated: string[] = [];
    const credential: ReadCredential = Object.assign(
      async () => { throw new Error("Promise adapter should not be called"); },
      {
        getEffect: () => Effect.succeed(current),
        invalidate: (used: string) => {
          invalidated.push(used);
          if (current === used) current = fresh;
          throw new Error(`invalidate leaked ${used}`);
        },
      },
    );

    const mockFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(graphqlUserReply("alice")));
    const github = new HttpGitHubClient("id", "secret", CALLBACK, credential, { fetch: mockFetch });

    const first = yield* github.fetchUserEffect("alice", FROM, TO).pipe(Effect.exit);
    expect(Exit.isFailure(first)).toBe(true);
    if (Exit.isFailure(first)) {
      const error = Cause.squash(first.cause);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ category: "unavailable", reason: "github-graphql-401", httpStatus: 503 });
      expect(String(error)).not.toContain(stale);
      expect(JSON.stringify(error)).not.toContain(stale);
    }
    expect(invalidated).toEqual([stale]);

    const second = yield* github.fetchUserEffect("alice", FROM, TO);
    expect(second.login).toBe("alice");
    expect(new Headers(mockFetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(`bearer ${fresh}`);
  }),
);

it.effect("preserves full compatibility with Promise-only ReadCredential fakes and direct Promise calls", () =>
  Effect.gen(function* () {
    const signals: (AbortSignal | undefined)[] = [];
    let calls = 0;
    const promiseOnly: ReadCredential = async (signal?: AbortSignal) => {
      signals.push(signal);
      calls++;
      if (calls === 1) return "ghs_promise_1";
      if (calls === 2) return "";
      if (calls === 3) throw new Error("secret upstream failure");
      return "ghs_promise_ok";
    };

    const mockFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(commitReply()));

    const github = new HttpGitHubClient("id", "secret", CALLBACK, promiseOnly, { fetch: mockFetch });
    const content = new GitHubContentFetcher(REPO, promiseOnly, 5_000, mockFetch);

    // 1) 401 with no invalidate method fails cleanly with github-graphql-401.
    const unauthorized = yield* github.fetchUserEffect("alice", FROM, TO).pipe(Effect.exit);
    expect(Exit.isFailure(unauthorized)).toBe(true);
    if (Exit.isFailure(unauthorized)) {
      expect(Cause.squash(unauthorized.cause)).toMatchObject({ reason: "github-graphql-401" });
    }

    // 2) Empty token maps to github-app-credential-unavailable.
    const empty = yield* github.fetchUserEffect("alice", FROM, TO).pipe(Effect.exit);
    expect(Exit.isFailure(empty)).toBe(true);
    if (Exit.isFailure(empty)) {
      expect(Cause.squash(empty.cause)).toMatchObject({ reason: "github-app-credential-unavailable" });
    }

    // 3) Rejected Promise-only credential sanitizes error in GitHubContentFetcher.
    const rejected = yield* content.commitEffect(SHA).pipe(Effect.exit);
    expect(Exit.isFailure(rejected)).toBe(true);
    if (Exit.isFailure(rejected)) {
      const error = Cause.squash(rejected.cause) as Error;
      expect(error.message).toBe(`commits/${SHA}: GitHub read credential unavailable`);
      expect(error.message).not.toContain("secret upstream failure");
    }

    // 4) Subsequent Promise-only credential succeeds and receives AbortSignals.
    const commit = yield* content.commitEffect(SHA);
    expect(commit).toEqual({ sha: SHA, date: "2026-12-14T00:00:00Z" });
    expect(signals).toHaveLength(4);
    for (const signal of signals) {
      expect(signal).toBeInstanceOf(AbortSignal);
    }

    // 5) brokerReadToken itself stays directly callable as a Promise function with AbortSignal support.
    const directInvoke = vi.fn<Invoker["invoke"]>(async () => validBrokerReply("ghs_direct_promise"));
    const direct = brokerReadToken({ invoke: directInvoke }, "broker");
    const aborted = AbortSignal.abort(new Error("already-aborted"));
    const abortedErr = yield* Effect.tryPromise({ try: () => direct(aborted), catch: (cause) => cause }).pipe(Effect.flip);
    expect(abortedErr).toBe(aborted.reason);
    expect(directInvoke).not.toHaveBeenCalled();
    expect(yield* Effect.tryPromise(() => direct())).toBe("ghs_direct_promise");
    expect(directInvoke).toHaveBeenCalledOnce();
  }),
);
