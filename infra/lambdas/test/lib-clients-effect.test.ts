// Effect-level tests for lib/task-api.ts and lib/broker-client.ts:
// TestClock schedules, Effect.timeout, AbortSignal cleanup, single-flight Deferred deduplication,
// leader interruption handoff, 401/invalidation semantics, error identity, and zero secret leakage.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { verifyInternal } from "../../../checker/src/internal-hmac.ts";
import {
  AnonymousTokenSource,
  BrokerTimeoutError,
  BrokerTokenSource,
  StaticTokenSource,
  type BrokerToken,
} from "../lib/broker-client.ts";
import { fakeFetch, FakeInvoker, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import { HttpAttemptTimeout, HttpPortFailure } from "../lib/http-attempt.ts";
import { FunctionError, type FunctionInvoker } from "../lib/ports.ts";
import { TaskApiClient, TaskApiError } from "../lib/task-api.ts";

const HMAC_KEY = "super-secret-internal-hmac-key-0123456789";
const BASE = "https://api.shrincs.test";
const T0 = Date.parse("2026-12-10T12:00:00.000Z");

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
}

function verifyAt(r: FakeRequest, at: Date) {
  return verifyInternal(
    HMAC_KEY,
    {
      timestamp: r.headers["x-shrincs-timestamp"],
      delivery: r.headers["x-shrincs-delivery"],
      signature: r.headers["x-shrincs-signature-256"],
    },
    r.method === "GET" ? "" : r.body,
    at,
  );
}

describe("TaskApiClient (*Effect + TestClock)", () => {
  it("retries idempotent calls on exact Schedule.exponential(250ms) cadence using TestClock signing time", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let secretReads = 0;
      let sends = 0;
      const f = fakeFetch(() => {
        sends++;
        if (sends < 3) return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse({ result: { accepted: true } });
      });
      const api = new TaskApiClient({
        base: BASE,
        secret: async () => { secretReads++; return HMAC_KEY; },
        fetch: f,
        retries: 2,
      });

      const fiber = yield* Effect.forkChild(api.postEventEffect({ type: "push", ref: "refs/heads/main" }, "deliv-1"));
      yield* TestClock.adjust(0);
      expect(sends).toBe(1);

      // First backoff: 250ms
      yield* TestClock.adjust(249);
      expect(sends).toBe(1);
      yield* TestClock.adjust(1);
      expect(sends).toBe(2);

      // Second backoff: 500ms
      yield* TestClock.adjust(499);
      expect(sends).toBe(2);
      yield* TestClock.adjust(1);
      expect(sends).toBe(3);

      const res = yield* Fiber.join(fiber);
      expect(res).toEqual({ duplicate: false, result: { accepted: true } });
      expect(secretReads).toBe(1);
      expect(f.requests).toHaveLength(3);
      for (const req of f.requests) {
        expect(verifyAt(req, new Date(T0)).ok).toBe(true);
        expect(req.headers["x-shrincs-delivery"]).toBe("deliv-1");
        expect(req.headers["x-shrincs-signature-256"]).toBe(f.requests[0]!.headers["x-shrincs-signature-256"]);
      }
    }));
  });

  it("enforces per-attempt timeout on TestClock, aborts signal, cancels body, and reports exact onPostEventTimeout", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const signals: AbortSignal[] = [];
      let cancelled = 0;
      const reported: Array<{ phase: string; retryCount: number; timeoutMs: number; elapsedMs: number }> = [];
      const api = new TaskApiClient({
        base: BASE,
        secret: async () => HMAC_KEY,
        timeoutMs: 1000,
        retries: 1,
        onPostEventTimeout: (ev) => { reported.push(ev); },
        fetch: async (_url, init) => {
          signals.push(init!.signal!);
          if (signals.length === 1) {
            return new Response(new ReadableStream({ cancel() { cancelled++; } }));
          }
          return new Promise<Response>(() => {});
        },
      });

      const fiber = yield* Effect.forkChild(Effect.exit(api.postEventEffect({ type: "pr.opened" }, "deliv-timeout")));
      yield* TestClock.adjust(0);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);

      // First attempt times out at 1000ms (reading_body)
      yield* TestClock.adjust(1000);
      expect(signals[0]!.aborted).toBe(true);
      expect(cancelled).toBe(1);
      expect(signals).toHaveLength(1);

      // Exponential backoff 250ms before second attempt
      yield* TestClock.adjust(249);
      expect(signals).toHaveLength(1);
      yield* TestClock.adjust(1);
      expect(signals).toHaveLength(2);

      // Second attempt times out at +1000ms (waiting_headers)
      yield* TestClock.adjust(1000);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(HttpAttemptTimeout);
      }
      expect(signals[1]!.aborted).toBe(true);
      expect(reported).toEqual([{ phase: "waiting_headers", retryCount: 1, timeoutMs: 1000, elapsedMs: 2250 }]);
    }));
  });

  it("does not retry 401/403/400 or non-replayable routes, and never leaks secrets in errors", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      for (const status of [400, 401, 403]) {
        const f = fakeFetch(() => jsonResponse({ error: "denied", reason: "bad-auth" }, status));
        const api = new TaskApiClient({ base: BASE, secret: async () => HMAC_KEY, fetch: f, retries: 2 });
        const exit = yield* Effect.exit(api.postEventEffect({ type: "push" }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = Cause.squash(exit.cause);
          expect(err).toBeInstanceOf(TaskApiError);
          const apiErr = err as TaskApiError;
          expect(apiErr._tag).toBe("Lambda.TaskApiError");
          expect(apiErr.status).toBe(status);
          expect(apiErr.message).not.toContain(HMAC_KEY);
          expect(apiErr.message).not.toContain("sha256=");
        }
        expect(f.requests).toHaveLength(1);
      }

      const fCred = fakeFetch(() => jsonResponse({ error: "unavailable" }, 503));
      const apiCred = new TaskApiClient({ base: BASE, secret: async () => HMAC_KEY, fetch: fCred, retries: 2 });
      const credExit = yield* Effect.exit(apiCred.orchestratorCredentialEffect("run-42"));
      expect(Exit.isFailure(credExit)).toBe(true);
      expect(fCred.requests).toHaveLength(1);
    }));
  });

  it("interrupting a sleeping retry cancels cleanly without dispatching further attempts", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let sends = 0;
      const f = fakeFetch(() => {
        sends++;
        return jsonResponse({ error: "busy" }, 429);
      });
      const api = new TaskApiClient({ base: BASE, secret: async () => HMAC_KEY, fetch: f, retries: 3 });

      const fiber = yield* Effect.forkChild(api.peopleEffect());
      yield* TestClock.adjust(0);
      expect(sends).toBe(1);

      // Interrupt while sleeping for the 250ms backoff
      yield* TestClock.adjust(100);
      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(10_000);
      expect(sends).toBe(1);
    }));
  });

  it("supports allReassignableLeasesEffect pagination, consumeQuotaEffect recovery, publicGetEffect guard, and healthzEffect", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const f = fakeFetch((r) => {
        if (r.url.pathname === "/internal/leases/reassignable") {
          const after = r.url.searchParams.get("after");
          return after === "p1"
            ? jsonResponse({ leases: [{ id: "L2" }] })
            : jsonResponse({ leases: [{ id: "L1" }], next_after: "p1" });
        }
        if (r.url.pathname === "/internal/quotas/consume") {
          return r.headers["x-shrincs-delivery"] === "quota-j-1"
            ? jsonResponse({ error: "conflict", reason: "duplicate-delivery" }, 409)
            : jsonResponse({ job_id: "j-1", allowed: true, reason: "ok", remaining: 3, replayed: true });
        }
        if (r.url.pathname === "/api/v1/snapshot") return jsonResponse({ ok: 1 });
        if (r.url.pathname === "/healthz") return jsonResponse({ ok: true });
        return jsonResponse({}, 404);
      });
      const api = new TaskApiClient({ base: BASE, secret: async () => HMAC_KEY, fetch: f });

      const leases = yield* api.allReassignableLeasesEffect({ limit: 1 });
      expect(leases.map((l) => l.id)).toEqual(["L1", "L2"]);

      const quota = yield* api.consumeQuotaEffect({ job_id: "j-1", person: 7 });
      expect(quota).toMatchObject({ allowed: true, replayed: true });

      expect(yield* api.publicGetEffect<{ ok: number }>("/api/v1/snapshot")).toEqual({ ok: 1 });
      const badPublic = yield* Effect.exit(api.publicGetEffect("/internal/people"));
      expect(Exit.isFailure(badPublic)).toBe(true);

      expect(yield* api.healthzEffect()).toBe(true);

      const brokenApi = new TaskApiClient({
        base: BASE,
        secret: async () => HMAC_KEY,
        fetch: async () => { throw new Error("ECONNREFUSED"); },
      });
      expect(yield* brokenApi.healthzEffect()).toBe(false);
    }));
  });

  it("wraps secret failure in HttpPortFailure('token') in Effect and preserves original Error identity in Promise", async () => {
    const boom = new Error("kms denied");
    const api = new TaskApiClient({
      base: BASE,
      secret: async () => { throw boom; },
      fetch: fakeFetch(),
    });
    const exit = await runWithTestClock(Effect.exit(api.peopleEffect()));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause);
      expect(err).toBeInstanceOf(HttpPortFailure);
      expect((err as HttpPortFailure).phase).toBe("token");
      expect((err as HttpPortFailure).cause).toBe(boom);
    }
    await expect(api.people()).rejects.toBe(boom);
  });
});

describe("BrokerTokenSource, StaticTokenSource, AnonymousTokenSource (*Effect + TestClock)", () => {
  it("caches tokens using TestClock until expires_at - marginMs and refreshes after expiry", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let n = 0;
      const invoker = new FakeInvoker({
        "broker-fn": async () => ({
          token: `ghs_tok_${++n}_aaaaaaaaaaaaaaaa`,
          expires_at: new Date(T0 + (n === 1 ? 60 : 120) * 60_000).toISOString(),
          permissions: { contents: "read" },
        }),
      });
      const src = new BrokerTokenSource(invoker, "broker-fn", undefined, 5 * 60_000);

      const t1 = yield* src.tokenEffect();
      expect(t1).toBe("ghs_tok_1_aaaaaaaaaaaaaaaa");
      expect(invoker.calls).toHaveLength(1);

      // 1ms before refresh boundary (55m - 1ms): still cached
      yield* TestClock.adjust(55 * 60_000 - 1);
      expect(yield* src.tokenEffect()).toBe(t1);
      expect(invoker.calls).toHaveLength(1);

      // At exact refresh boundary (expires_at - marginMs === now): refreshes
      yield* TestClock.adjust(1);
      const t2 = yield* src.tokenEffect();
      expect(t2).toBe("ghs_tok_2_aaaaaaaaaaaaaaaa");
      expect(invoker.calls).toHaveLength(2);
    }));
  });

  it("deduplicates concurrent getEffect() fibers into a single broker invoke via Deferred", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let resolveInvoke!: (tok: BrokerToken) => void;
      let invokeCount = 0;
      const invoker: FunctionInvoker = {
        invoke: <T>() => {
          invokeCount++;
          return new Promise<T>((resolve) => {
            resolveInvoke = resolve as unknown as (tok: BrokerToken) => void;
          });
        },
        invokeAsync: async () => {},
      };
      const src = new BrokerTokenSource(invoker, "broker-fn");

      const f1 = yield* Effect.forkChild(src.getEffect());
      const f2 = yield* Effect.forkChild(src.getEffect());
      yield* TestClock.adjust(0);
      expect(invokeCount).toBe(1);

      const minted: BrokerToken = {
        token: "ghs_shared_token_aaaaaaaaaaaaaa",
        expires_at: new Date(T0 + 3600_000).toISOString(),
        permissions: { checks: "write" },
      };
      resolveInvoke(minted);

      const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
      expect(r1).toBe(minted);
      expect(r2).toBe(minted);
      expect(invokeCount).toBe(1);
    }));
  });

  it("shares invoke failure identity across concurrent waiters and recovers on subsequent call", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let rejectInvoke!: (err: unknown) => void;
      let calls = 0;
      const invoker: FunctionInvoker = {
        invoke: <T>() => {
          calls++;
          if (calls === 1) {
            return new Promise<T>((_res, rej) => { rejectInvoke = rej; });
          }
          return Promise.resolve({
            token: "ghs_recovered_aaaaaaaaaaaaaaaaa",
            expires_at: new Date(T0 + 3600_000).toISOString(),
            permissions: {},
          } as T);
        },
        invokeAsync: async () => {},
      };
      const src = new BrokerTokenSource(invoker, "broker-fn");

      const f1 = yield* Effect.forkChild(Effect.exit(src.getEffect()));
      const f2 = yield* Effect.forkChild(Effect.exit(src.getEffect()));
      yield* TestClock.adjust(0);

      const fnErr = new FunctionError("broker-fn", "Unhandled", { errorMessage: "boom" });
      rejectInvoke(fnErr);

      const [e1, e2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
      expect(Exit.isFailure(e1) && Cause.squash(e1.cause)).toBe(fnErr);
      expect(Exit.isFailure(e2) && Cause.squash(e2.cause)).toBe(fnErr);

      // Next call retries fresh and succeeds
      const recovered = yield* src.tokenEffect();
      expect(recovered).toBe("ghs_recovered_aaaaaaaaaaaaaaaaa");
      expect(calls).toBe(2);
    }));
  });

  it("hands off to a waiting follower if the leader fiber is interrupted", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let calls = 0;
      const invoker: FunctionInvoker = {
        invoke: <T>() => {
          calls++;
          if (calls === 1) return new Promise<T>(() => {}); // stalls forever for leader
          return Promise.resolve({
            token: "ghs_follower_won_aaaaaaaaaaaaaa",
            expires_at: new Date(T0 + 3600_000).toISOString(),
            permissions: {},
          } as T);
        },
        invokeAsync: async () => {},
      };
      const src = new BrokerTokenSource(invoker, "broker-fn");

      const leader = yield* Effect.forkChild(src.tokenEffect());
      yield* TestClock.adjust(0);
      const follower = yield* Effect.forkChild(src.tokenEffect());
      yield* TestClock.adjust(0);
      expect(calls).toBe(1);

      yield* Fiber.interrupt(leader);
      const token = yield* Fiber.join(follower);
      expect(token).toBe("ghs_follower_won_aaaaaaaaaaaaaa");
      expect(calls).toBe(2);
    }));
  });

  it("invalidates cached token and ignores stale pre-invalidation in-flight response", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let resolveFirst!: (tok: BrokerToken) => void;
      let calls = 0;
      const invoker: FunctionInvoker = {
        invoke: <T>() => {
          calls++;
          if (calls === 1) {
            return new Promise<T>((res) => { resolveFirst = res as unknown as (tok: BrokerToken) => void; });
          }
          return Promise.resolve({
            token: `ghs_fresh_${calls}_aaaaaaaaaaaaaaaa`,
            expires_at: new Date(T0 + 3600_000).toISOString(),
            permissions: {},
          } as T);
        },
        invokeAsync: async () => {},
      };
      const src = new BrokerTokenSource(invoker, "broker-fn");

      const staleFiber = yield* Effect.forkChild(src.tokenEffect());
      yield* TestClock.adjust(0);

      // Invalidate mid-flight (e.g. caller observed a 401)
      yield* src.invalidateEffect();

      // Stale invoke finishes after invalidation: must NOT populate cache
      resolveFirst({
        token: "ghs_stale_token_aaaaaaaaaaaaaaa",
        expires_at: new Date(T0 + 3600_000).toISOString(),
        permissions: {},
      });
      expect(yield* Fiber.join(staleFiber)).toBe("ghs_stale_token_aaaaaaaaaaaaaaa");

      // Next call must fetch a fresh token rather than reusing the stale one
      const fresh = yield* src.tokenEffect();
      expect(fresh).toBe("ghs_fresh_2_aaaaaaaaaaaaaaaa");
      expect(calls).toBe(2);

      // Subsequent invalidation forces another refresh
      yield* src.invalidateEffect();
      expect(yield* src.tokenEffect()).toBe("ghs_fresh_3_aaaaaaaaaaaaaaaa");
      expect(calls).toBe(3);
    }));
  });

  it("enforces timeoutMs via Effect.timeout on TestClock with BrokerTimeoutError and zero secret leakage", async () => {
    await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let calls = 0;
      const invoker: FunctionInvoker = {
        invoke: <T>() => {
          calls++;
          if (calls === 1) return new Promise<T>(() => {});
          return Promise.resolve({
            token: "ghs_after_timeout_aaaaaaaaaaaaa",
            expires_at: new Date(T0 + 3600_000).toISOString(),
            permissions: {},
          } as T);
        },
        invokeAsync: async () => {},
      };
      const src = new BrokerTokenSource(invoker, "broker-timeout-fn", undefined, 5 * 60_000, 3000);

      const fiber = yield* Effect.forkChild(Effect.exit(src.tokenEffect()));
      yield* TestClock.adjust(2999);
      expect(Option.isNone(yield* Fiber.await(fiber).pipe(Effect.timeout(0), Effect.option))).toBe(true);

      yield* TestClock.adjust(1);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(BrokerTimeoutError);
        const timeoutErr = err as BrokerTimeoutError;
        expect(timeoutErr._tag).toBe("Lambda.BrokerTimeoutError");
        expect(timeoutErr.functionName).toBe("broker-timeout-fn");
        expect(timeoutErr.timeoutMs).toBe(3000);
        expect(timeoutErr.message).not.toMatch(/ghs_|Bearer/);
      }

      // Subsequent call recovers cleanly
      expect(yield* src.tokenEffect()).toBe("ghs_after_timeout_aaaaaaaaaaaaa");
      expect(calls).toBe(2);
    }));
  });

  it("rejects malformed broker responses without leaking payload contents", async () => {
    await runWithTestClock(Effect.gen(function* () {
      const secretPayload = { token: "", expires_at: "2026-12-10T13:00:00Z", leak: "ghs_should_never_appear" };
      const invoker = new FakeInvoker({ "broker-fn": async () => secretPayload });
      const src = new BrokerTokenSource(invoker, "broker-fn");
      const exit = yield* Effect.exit(src.getEffect());
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause) as Error;
        expect(err.message).toBe("broker: malformed token response");
        expect(err.message).not.toContain("ghs_should_never_appear");
      }
    }));
  });

  it("StaticTokenSource and AnonymousTokenSource expose Effect and Promise adapters preserving error identity", async () => {
    const fixed = new StaticTokenSource("ghs_fixed");
    expect(await runWithTestClock(fixed.tokenEffect())).toBe("ghs_fixed");
    expect(await fixed.token()).toBe("ghs_fixed");

    const boom = new Error("jwt-sign-failed");
    const failing = new StaticTokenSource(async () => { throw boom; });
    const exit = await runWithTestClock(Effect.exit(failing.tokenEffect()));
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(boom);
    await expect(failing.token()).rejects.toBe(boom);

    const anon = new AnonymousTokenSource();
    expect(await runWithTestClock(anon.tokenEffect())).toBe("");
    expect(await anon.token()).toBe("");
  });
});
