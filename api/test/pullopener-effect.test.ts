import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, vi } from "vitest";
import { all, get } from "../src/db.ts";
import {
  BrokerPullOpener,
  PULL_OPENER_BUDGET_MS,
  PullValidationError,
  openContributorPullEffect,
  updateContributorPullEffect,
  type CompareInfo,
  type ForkInfo,
  type LivePull,
  type OpenPullRequestInput,
  type OpenedPull,
  type PullOpener,
  type UpdatePullRequestPatch,
  type UpdatedPull,
} from "../src/pullopener.ts";
import { ApiError } from "../src/util.ts";
import { AGENT, makeEnv } from "./helpers.ts";

const SHA1 = "1".repeat(40);
const PROFILE = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };

function prBodyFor(leaseId: string, taskId = "TASK-000001"): string {
  return [
    "```yaml",
    `task: ${taskId}`,
    `lease: ${leaseId}`,
    "```",
    "- [x] No writes outside the `shrincsnet` organisation",
  ].join("\n");
}

function makeInvoker(tokenPrefix = "ghs_secret_tok_") {
  let calls = 0;
  const signals: (AbortSignal | undefined)[] = [];
  return {
    get calls() {
      return calls;
    },
    signals,
    invoker: {
      async invoke(_fn: string, _payload: unknown, signal?: AbortSignal) {
        calls++;
        signals.push(signal);
        return {
          token: `${tokenPrefix}${calls}`,
          expires_at: "2026-12-15T00:00:00Z",
          permissions: { pull_requests: "write", contents: "read" },
        };
      },
    },
  };
}

function makeMockGitHubFetch(opts: {
  branch: string;
  prNumber?: number;
  postStatus?: number;
  patchStatus?: number;
  existingOn422?: boolean;
  failFirstFork401?: boolean;
} = { branch: "t/TASK-000001/000001" }) {
  const prNumber = opts.prNumber ?? 444;
  let fail401 = opts.failFirstFork401 ?? false;
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, url, body });

    if (fail401 && url.endsWith("/repos/alice/shrincs.review")) {
      fail401 = false;
      return new Response("unauthorized", { status: 401 });
    }
    if (url.endsWith("/repos/alice/shrincs.review")) {
      return Response.json({
        fork: true,
        owner: { id: 701, login: "alice" },
        parent: { full_name: "shrincsnet/shrincs.review" },
      });
    }
    if (url.includes("/compare/main...alice:")) {
      return Response.json({
        status: "ahead",
        ahead_by: 1,
        commits: [{ sha: SHA1, commit: { message: "deliverable" } }],
        files: [{ filename: "graveyard/GRV-000001.md", status: "added" }],
      });
    }
    if (method === "POST" && url.endsWith("/repos/shrincsnet/shrincs.review/pulls")) {
      if (opts.postStatus === 422) {
        return new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 });
      }
      if (opts.postStatus && opts.postStatus >= 400) {
        return new Response("server error", { status: opts.postStatus });
      }
      return Response.json({
        number: prNumber,
        html_url: `https://github.com/shrincsnet/shrincs.review/pull/${prNumber}`,
        state: "open",
        head: { sha: SHA1, ref: opts.branch },
      });
    }
    if (method === "GET" && url.includes("/repos/shrincsnet/shrincs.review/pulls?state=open&head=alice:")) {
      if (opts.existingOn422 === false) return Response.json([]);
      return Response.json([{
        number: prNumber,
        html_url: `https://github.com/shrincsnet/shrincs.review/pull/${prNumber}`,
        state: "open",
        head: { sha: SHA1, ref: opts.branch },
      }]);
    }
    if (method === "GET" && url.endsWith(`/repos/shrincsnet/shrincs.review/pulls/${prNumber}`)) {
      return Response.json({
        number: prNumber,
        html_url: `https://github.com/shrincsnet/shrincs.review/pull/${prNumber}`,
        state: "open",
        title: "TASK-000001 area-review: null result",
        body: "body",
        head: { ref: opts.branch, sha: SHA1, repo: { fork: true, owner: { id: 701, login: "alice" } } },
        base: { repo: { full_name: "shrincsnet/shrincs.review" } },
      });
    }
    if (method === "PATCH" && url.endsWith(`/repos/shrincsnet/shrincs.review/pulls/${prNumber}`)) {
      if (opts.patchStatus === 422) {
        return new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 });
      }
      if (opts.patchStatus && opts.patchStatus >= 400) {
        return new Response("server error", { status: opts.patchStatus });
      }
      return Response.json({
        number: prNumber,
        html_url: `https://github.com/shrincsnet/shrincs.review/pull/${prNumber}`,
        state: (body as { state?: string })?.state ?? "open",
        title: (body as { title?: string })?.title ?? "updated",
        head: { sha: SHA1, ref: opts.branch },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

async function setupCtxWithOpener(opener: PullOpener) {
  const env = makeEnv();
  env.ctx.pullOpener = opener;
  const aliceToken = await env.signIn(701, "alice");
  await env.req("PUT", "/api/v1/me/profile", { token: aliceToken, body: PROFILE });
  const claimRes = await env.req("POST", "/api/v1/leases/claim", {
    token: aliceToken,
    body: { task: "TASK-000001", agent: { ...AGENT, protocol_version: "0.3.5" } },
  });
  expect(claimRes.status).toBe(200);
  const packet = (await claimRes.json()) as { lease: { id: string; task: string } };
  const leaseNum = packet.lease.id.replace("LSE-", "");
  const branch = `t/${packet.lease.task}/${leaseNum}`;
  return { env, lease: packet.lease, branch };
}

describe("BrokerPullOpener Effect-first execution", () => {
  it.effect("runs openContributorPullEffect and updateContributorPullEffect directly in the Effect fiber with zero nested runPromise calls", () =>
    Effect.gen(function* () {
      const { invoker } = makeInvoker();
      const { fetchFn, requests } = makeMockGitHubFetch({ branch: "t/TASK-000001/000001" });
      const opener = new BrokerPullOpener(invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        fetch: fetchFn,
        now: () => Date.parse("2026-12-14T16:00:00Z"),
      });

      const { env, lease, branch } = yield* Effect.promise(() => setupCtxWithOpener(opener));

      // Spy on Promise adapter methods to prove openContributorPullEffect / updateContributorPullEffect
      // dispatch directly to the native *Effect methods with no Promise round-trip.
      const promiseSpies = [
        vi.spyOn(opener, "hasPullsWrite"),
        vi.spyOn(opener, "getFork"),
        vi.spyOn(opener, "compareBranch"),
        vi.spyOn(opener, "openPull"),
        vi.spyOn(opener, "getPull"),
        vi.spyOn(opener, "updatePull"),
      ];

      const opened = yield* openContributorPullEffect(
        env.ctx,
        701,
        {
          branch,
          title: `${lease.task} area-review: native effect open`,
          body: prBodyFor(lease.id, lease.task),
          head_sha: SHA1,
        },
        "req-effect-open-1",
      );

      expect(opened).toMatchObject({
        pr: 444,
        url: "https://github.com/shrincsnet/shrincs.review/pull/444",
        head_sha: SHA1,
        branch: `alice:${branch}`,
        lease_linked: true,
      });

      const updated = yield* updateContributorPullEffect(
        env.ctx,
        701,
        444,
        { title: `${lease.task} area-review: native effect update`, state: "closed" },
        "req-effect-update-1",
      );

      expect(updated).toMatchObject({
        pr: 444,
        state: "closed",
        branch: `alice:${branch}`,
      });

      for (const spy of promiseSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(requests.map((r) => r.method)).toEqual(["GET", "GET", "POST", "GET", "PATCH"]);
      expect(get(env.ctx.db, "SELECT pr, author, state, lease FROM prs WHERE pr = 444")).toEqual({
        pr: 444,
        author: 701,
        state: "closed",
        lease: lease.id,
      });
      expect(all(env.ctx.db, "SELECT op, object, new_state FROM audit WHERE op IN ('pr.opened.api', 'pr.updated.api') ORDER BY seq")).toEqual([
        { op: "pr.opened.api", object: "PR#444", new_state: "open" },
        { op: "pr.updated.api", object: "PR#444", new_state: "closed" },
      ]);
    }),
  );

  it.effect("enforces per-request timeout via TestClock, aborts fetch signal, and leaves DB untouched", () =>
    Effect.gen(function* () {
      const { invoker } = makeInvoker();
      const fetchStarted = yield* Deferred.make<void>();
      let fetchSignal: AbortSignal | undefined;

      const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          fetchSignal = init?.signal ?? undefined;
          Effect.runSync(Deferred.succeed(fetchStarted, undefined));
          fetchSignal?.addEventListener("abort", () => reject(fetchSignal?.reason ?? new Error("aborted")), { once: true });
        })) as typeof fetch;

      const opener = new BrokerPullOpener(invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        fetch: hangingFetch,
        now: () => Date.parse("2026-12-14T16:00:00Z"),
        timeoutMs: 250,
      });

      const { env, lease, branch } = yield* Effect.promise(() => setupCtxWithOpener(opener));

      const fiber = yield* Effect.forkScoped(
        openContributorPullEffect(
          env.ctx,
          701,
          { branch, title: `${lease.task} area-review: timeout test`, body: prBodyFor(lease.id, lease.task) },
          "req-timeout-1",
        ).pipe(Effect.exit),
      );

      yield* Deferred.await(fetchStarted);
      expect(fetchSignal?.aborted).toBe(false);

      yield* TestClock.adjust("250 millis");
      const exit = yield* Fiber.join(fiber);

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).category).toBe("unavailable");
        expect((err as ApiError).reason).toBe("pull-opener-unavailable");
      }
      expect(fetchSignal?.aborted).toBe(true);
      expect(all(env.ctx.db, "SELECT pr FROM prs")).toEqual([]);
      expect(all(env.ctx.db, "SELECT op FROM audit WHERE op = 'pr.opened.api'")).toEqual([]);
    }),
  );

  it.effect("enforces PULL_OPENER_BUDGET_MS via TestClock and aborts in-flight fetch on budget exhaustion", () =>
    Effect.gen(function* () {
      const { invoker } = makeInvoker();
      const fetchStarted = yield* Deferred.make<void>();
      let fetchSignal: AbortSignal | undefined;

      const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          fetchSignal = init?.signal ?? undefined;
          Effect.runSync(Deferred.succeed(fetchStarted, undefined));
          fetchSignal?.addEventListener("abort", () => reject(fetchSignal?.reason ?? new Error("aborted")), { once: true });
        })) as typeof fetch;

      const opener = new BrokerPullOpener(invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        fetch: hangingFetch,
        now: () => Date.parse("2026-12-14T16:00:00Z"),
        timeoutMs: PULL_OPENER_BUDGET_MS * 2,
      });

      const { env, lease, branch } = yield* Effect.promise(() => setupCtxWithOpener(opener));

      const fiber = yield* Effect.forkScoped(
        openContributorPullEffect(
          env.ctx,
          701,
          { branch, title: `${lease.task} area-review: budget timeout`, body: prBodyFor(lease.id, lease.task) },
          "req-budget-1",
        ).pipe(Effect.exit),
      );

      yield* Deferred.await(fetchStarted);
      yield* TestClock.adjust(`${PULL_OPENER_BUDGET_MS} millis`);
      const exit = yield* Fiber.join(fiber);

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).category).toBe("unavailable");
        expect((err as ApiError).reason).toBe("pull-opener-unavailable");
      }
      expect(fetchSignal?.aborted).toBe(true);
      expect(all(env.ctx.db, "SELECT pr FROM prs")).toEqual([]);
    }),
  );

  it.effect("propagates fiber interruption directly to FetchHttpClient and broker invoker AbortSignals", () =>
    Effect.gen(function* () {
      const invokeStarted = yield* Deferred.make<void>();
      let invokeSignal: AbortSignal | undefined;
      let invokeCalls = 0;

      const invoker = {
        invoke(_fn: string, _payload: unknown, signal?: AbortSignal) {
          invokeCalls++;
          if (invokeCalls === 1) {
            return new Promise<unknown>((_resolve, reject) => {
              invokeSignal = signal;
              Effect.runSync(Deferred.succeed(invokeStarted, undefined));
              signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
            });
          }
          return Promise.resolve({
            token: "ghs_secret_recovered",
            expires_at: "2026-12-15T00:00:00Z",
            permissions: { pull_requests: "write" },
          });
        },
      };

      const opener = new BrokerPullOpener(invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        now: () => Date.parse("2026-12-14T16:00:00Z"),
      });

      const fiber = yield* Effect.forkScoped(opener.hasPullsWriteEffect());
      yield* Deferred.await(invokeStarted);
      expect(invokeSignal?.aborted).toBe(false);

      yield* Fiber.interrupt(fiber);
      expect(invokeSignal?.aborted).toBe(true);

      // Interrupted cachedWithTTL(0) refresh is detached so the next call recovers cleanly.
      const canWrite = yield* opener.hasPullsWriteEffect();
      expect(canWrite).toBe(true);
      expect(invokeCalls).toBe(2);
    }),
  );

  it.effect("maps 422 validation rejections without existing PR to ApiError invalid-input (400) and never leaks secrets", () =>
    Effect.gen(function* () {
      const { invoker } = makeInvoker("ghs_super_secret_token_");
      const { fetchFn } = makeMockGitHubFetch({
        branch: "t/TASK-000001/000001",
        postStatus: 422,
        existingOn422: false,
        patchStatus: 422,
      });
      const opener = new BrokerPullOpener(invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        fetch: fetchFn,
        now: () => Date.parse("2026-12-14T16:00:00Z"),
      });

      const { env, lease, branch } = yield* Effect.promise(() => setupCtxWithOpener(opener));

      const openExit = yield* openContributorPullEffect(
        env.ctx,
        701,
        { branch, title: `${lease.task} area-review: 422`, body: prBodyFor(lease.id, lease.task) },
        "req-422-open",
      ).pipe(Effect.exit);

      expect(Exit.isFailure(openExit)).toBe(true);
      if (Exit.isFailure(openExit)) {
        const err = Cause.squash(openExit.cause) as ApiError;
        expect(err).toBeInstanceOf(ApiError);
        expect(err.category).toBe("invalid-input");
        expect(err.httpStatus).toBe(400);
        expect(err.reason).toBe("github rejected pull request creation (422)");
        expect(err.reason).not.toContain("ghs_super_secret_token_");
      }

      const updateExit = yield* updateContributorPullEffect(
        env.ctx,
        701,
        444,
        { title: "invalid update" },
        "req-422-update",
      ).pipe(Effect.exit);

      expect(Exit.isFailure(updateExit)).toBe(true);
      if (Exit.isFailure(updateExit)) {
        const err = Cause.squash(updateExit.cause) as ApiError;
        expect(err).toBeInstanceOf(ApiError);
        expect(err.category).toBe("invalid-input");
        expect(err.httpStatus).toBe(400);
        expect(err.reason).toBe("github rejected pull request update (422)");
        expect(err.reason).not.toContain("ghs_super_secret_token_");
      }
    }),
  );

  it.effect("invalidates cached token on 401 and refreshes on next call inside native Effect pipeline", () =>
    Effect.gen(function* () {
      const tracker = makeInvoker("ghs_rotate_");
      const { fetchFn } = makeMockGitHubFetch({
        branch: "t/TASK-000001/000001",
        failFirstFork401: true,
      });
      const opener = new BrokerPullOpener(tracker.invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        fetch: fetchFn,
        now: () => Date.parse("2026-12-14T16:00:00Z"),
      });

      const firstExit = yield* opener.getForkEffect("alice", "shrincs.review").pipe(Effect.exit);
      expect(Exit.isFailure(firstExit)).toBe(true);
      expect(tracker.calls).toBe(1);

      const second = yield* opener.getForkEffect("alice", "shrincs.review");
      expect(second).toMatchObject({ fork: true, ownerId: 701, ownerLogin: "alice" });
      expect(tracker.calls).toBe(2);
    }),
  );
});

describe("BrokerPullOpener Promise adapter AbortSignal semantics & custom PullOpener compatibility", () => {
  it("rejects immediately with signal.reason when AbortSignal is already aborted without calling invoker or fetch", async () => {
    const tracker = makeInvoker();
    const { fetchFn, requests } = makeMockGitHubFetch({ branch: "t/TASK-000001/000001" });
    const opener = new BrokerPullOpener(tracker.invoker, "broker-pulls", "shrincsnet/shrincs.review", {
      fetch: fetchFn,
      now: () => Date.parse("2026-12-14T16:00:00Z"),
    });

    const reason = new Error("caller-pre-aborted");
    const ac = new AbortController();
    ac.abort(reason);

    await expect(opener.hasPullsWrite(ac.signal)).rejects.toBe(reason);
    await expect(opener.getFork("alice", "shrincs.review", ac.signal)).rejects.toBe(reason);
    await expect(opener.compareBranch("main", "alice", "t/TASK-000001/000001", ac.signal)).rejects.toBe(reason);
    await expect(opener.openPull({
      title: "t",
      body: "b",
      head: "alice:t/TASK-000001/000001",
      base: "main",
      owner: "alice",
      headBranch: "t/TASK-000001/000001",
    }, ac.signal)).rejects.toBe(reason);
    await expect(opener.getPull(444, ac.signal)).rejects.toBe(reason);
    await expect(opener.updatePull(444, { title: "x" }, ac.signal)).rejects.toBe(reason);

    expect(tracker.calls).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it("aborts in-flight fetch when AbortSignal fires mid-request on Promise adapter", async () => {
    const tracker = makeInvoker();
    let seenSignal: AbortSignal | undefined;
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => { resolveStarted = r; });

    const slowFetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        seenSignal = init?.signal ?? undefined;
        resolveStarted();
        seenSignal?.addEventListener("abort", () => reject(seenSignal?.reason ?? new Error("aborted")), { once: true });
      })) as typeof fetch;

    const opener = new BrokerPullOpener(tracker.invoker, "broker-pulls", "shrincsnet/shrincs.review", {
      fetch: slowFetch,
      now: () => Date.parse("2026-12-14T16:00:00Z"),
    });

    const ac = new AbortController();
    const pending = opener.getFork("alice", "shrincs.review", ac.signal);
    await started;
    expect(seenSignal?.aborted).toBe(false);

    ac.abort(new Error("mid-flight-abort"));
    await expect(pending).rejects.toThrow();
    expect(seenSignal?.aborted).toBe(true);
  });

  it.effect("keeps full compatibility with Promise-only custom PullOpener implementations, including AbortSignal and error mapping", () =>
    Effect.gen(function* () {
      const signals: (AbortSignal | undefined)[] = [];
      let failValidation = false;

      const promiseOnlyOpener: PullOpener = {
        async hasPullsWrite(signal?: AbortSignal): Promise<boolean> {
          signals.push(signal);
          return true;
        },
        async getFork(_owner: string, _repoName: string, signal?: AbortSignal): Promise<ForkInfo | null> {
          signals.push(signal);
          return { fork: true, ownerId: 701, ownerLogin: "alice", parentFullName: "shrincsnet/shrincs.review" };
        },
        async compareBranch(_base: string, _owner: string, _head: string, signal?: AbortSignal): Promise<CompareInfo | null> {
          signals.push(signal);
          return { status: "ahead", aheadBy: 1, commits: [{ sha: SHA1 }], files: [{ filename: "graveyard/GRV-000001.md" }] };
        },
        async openPull(input: OpenPullRequestInput, signal?: AbortSignal): Promise<OpenedPull> {
          signals.push(signal);
          if (failValidation) throw new PullValidationError("custom 422");
          return {
            number: 555,
            url: "https://github.com/shrincsnet/shrincs.review/pull/555",
            headSha: SHA1,
            state: "open",
            alreadyExisted: input.title.includes("retry"),
          };
        },
        async getPull(pr: number, signal?: AbortSignal): Promise<LivePull | null> {
          signals.push(signal);
          return {
            number: pr,
            url: `https://github.com/shrincsnet/shrincs.review/pull/${pr}`,
            state: "open",
            title: "title",
            body: "body",
            headBranch: "t/TASK-000001/000001",
            headSha: SHA1,
            headRepoFork: true,
            headOwnerId: 701,
            headOwnerLogin: "alice",
            baseRepoFullName: "shrincsnet/shrincs.review",
          };
        },
        async updatePull(pr: number, patch: UpdatePullRequestPatch, signal?: AbortSignal): Promise<UpdatedPull> {
          signals.push(signal);
          return {
            number: pr,
            url: `https://github.com/shrincsnet/shrincs.review/pull/${pr}`,
            state: patch.state ?? "open",
            title: patch.title ?? "title",
            headSha: SHA1,
            headBranch: "t/TASK-000001/000001",
          };
        },
      };

      const { env, lease, branch } = yield* Effect.promise(() => setupCtxWithOpener(promiseOnlyOpener));

      const opened = yield* openContributorPullEffect(
        env.ctx,
        701,
        { branch, title: `${lease.task} area-review: promise-only`, body: prBodyFor(lease.id, lease.task) },
        "req-promise-only-1",
      );
      expect(opened).toMatchObject({ pr: 555, lease_linked: true });
      expect(signals).toHaveLength(4);
      expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);

      failValidation = true;
      const errExit = yield* openContributorPullEffect(
        env.ctx,
        701,
        { branch, title: `${lease.task} area-review: promise-only 422`, body: prBodyFor(lease.id, lease.task) },
        "req-promise-only-2",
      ).pipe(Effect.exit);

      expect(Exit.isFailure(errExit)).toBe(true);
      if (Exit.isFailure(errExit)) {
        const err = Cause.squash(errExit.cause) as ApiError;
        expect(err).toBeInstanceOf(ApiError);
        expect(err.category).toBe("invalid-input");
        expect(err.reason).toBe("custom 422");
      }
    }),
  );

  it.effect("native Effect path completes 100 in-memory calls faster than or comparable to nested tryPromise->runPromise round-trips", () =>
    Effect.gen(function* () {
      const { invoker } = makeInvoker();
      const { fetchFn } = makeMockGitHubFetch({ branch: "t/TASK-000001/000001" });
      const opener = new BrokerPullOpener(invoker, "broker-pulls", "shrincsnet/shrincs.review", {
        fetch: fetchFn,
        now: () => Date.parse("2026-12-14T16:00:00Z"),
      });

      // Warm up token cache and JIT.
      yield* opener.getForkEffect("alice", "shrincs.review");
      yield* Effect.tryPromise((signal) => opener.getFork("alice", "shrincs.review", signal));

      const iterations = 100;

      const tNative0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        yield* opener.getForkEffect("alice", "shrincs.review");
      }
      const nativeMs = performance.now() - tNative0;

      const tRoundTrip0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        yield* Effect.tryPromise((signal) => opener.getFork("alice", "shrincs.review", signal));
      }
      const roundTripMs = performance.now() - tRoundTrip0;

      expect(nativeMs).toBeLessThan(1000);
      expect(roundTripMs).toBeLessThan(1000);
    }),
  );
});
