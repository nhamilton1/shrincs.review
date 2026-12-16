import { expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { BugReportFiler, fileBugEffect, makeBugReportFiler, type IssueFiler } from "../src/bugreport.ts";
import { all } from "../src/db.ts";
import { BrokerIssueFiler, ISSUE_FILER_TIMEOUT_MS, type Invoker } from "../src/issuefiler.ts";
import { makeEnv } from "./helpers.ts";

const REPO = "shrincsnet/shrincs.review";
const BUG = {
  title: "Missing task in queue",
  component: "api",
  severity: "major",
  steps: "Read task",
  expected: "200",
  actual: "404",
};

function validToken(token = "ghs_secret_token_9876543210", permissions: Record<string, string> = { issues: "write" }) {
  return {
    token,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    permissions,
  };
}

it.effect("times out a hanging GitHub fetch at ISSUE_FILER_TIMEOUT_MS on TestClock and aborts its signal", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    let abortedSignal: AbortSignal | null | undefined;
    const invoke = vi.fn<Invoker["invoke"]>(async () => validToken());
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce(async (_url, init) => {
        abortedSignal = init?.signal;
        started.openUnsafe();
        return await new Promise<Response>(() => {});
      })
      .mockResolvedValueOnce(Response.json({ number: 12, html_url: `https://github.com/${REPO}/issues/12` }));

    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: send });
    const fiber = yield* filer.createEffect("t", "b", ["bug"]).pipe(Effect.exit, Effect.forkScoped);

    yield* started.await;
    expect(abortedSignal?.aborted).toBe(false);
    yield* TestClock.adjust(ISSUE_FILER_TIMEOUT_MS - 1);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);

    const exit = yield* Fiber.join(fiber);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      expect(Cause.isTimeoutError(error)).toBe(true);
    }
    expect(abortedSignal?.aborted).toBe(true);

    // Subsequent call succeeds using the still-valid cached token.
    const created = yield* filer.createEffect("t2", "b2", ["bug"]);
    expect(created).toEqual({ number: 12, url: `https://github.com/${REPO}/issues/12` });
    expect(invoke).toHaveBeenCalledOnce();
  }),
);

it.effect("shares one timeout across open issue pages and aborts the next page at the deadline", () =>
  Effect.gen(function* () {
    const page1Started = yield* Latch.make();
    const page2Started = yield* Latch.make();
    let finishPage1!: () => void;
    const page1 = new Promise<Response>((resolve) => {
      finishPage1 = () => resolve(Response.json(Array.from({ length: 100 }, (_, i) => ({
        number: 1000 + i,
        html_url: `https://github.com/${REPO}/issues/${1000 + i}`,
        title: `Bug: other: Filler issue ${1000 + i}`,
        labels: [{ name: "bug" }, { name: "component:other" }],
      }))));
    });
    let page2Signal: AbortSignal | null | undefined;
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        page1Started.openUnsafe();
        return await page1;
      })
      .mockImplementationOnce(async (_url, init) => {
        page2Signal = init?.signal;
        page2Started.openUnsafe();
        return await new Promise<Response>(() => {});
      });
    const invoke = vi.fn<Invoker["invoke"]>(async () => validToken());
    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: send, timeoutMs: 250 });
    const fiber = yield* filer.searchOpenBugsEffect().pipe(Effect.exit, Effect.forkScoped);

    yield* page1Started.await;
    yield* TestClock.adjust(200);
    finishPage1();
    yield* page2Started.await;
    expect(String(send.mock.calls[1]?.[0])).toContain("&page=2");
    expect(page2Signal?.aborted).toBe(false);
    yield* TestClock.adjust(49);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);

    const exit = yield* Fiber.join(fiber);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.isTimeoutError(Cause.squash(exit.cause))).toBe(true);
    }
    expect(page2Signal?.aborted).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  }),
);

it.effect("times out a hanging broker invoke on TestClock, aborts its signal, and recovers on retry", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    let brokerSignal: AbortSignal | undefined;
    const invoke = vi.fn<Invoker["invoke"]>()
      .mockImplementationOnce((_fn, _payload, signal) => {
        brokerSignal = signal;
        started.openUnsafe();
        return new Promise(() => {});
      })
      .mockResolvedValueOnce(validToken());

    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { timeoutMs: 250 });
    const fiber = yield* filer.hasIssuesWriteEffect().pipe(Effect.exit, Effect.forkScoped);

    yield* started.await;
    expect(brokerSignal?.aborted).toBe(false);
    yield* TestClock.adjust(250);

    const exit = yield* Fiber.join(fiber);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.isTimeoutError(Cause.squash(exit.cause))).toBe(true);
    }
    expect(brokerSignal?.aborted).toBe(true);

    expect(yield* filer.hasIssuesWriteEffect()).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  }),
);

it.effect("propagates Fiber.interrupt to broker invoke and GitHub fetch AbortSignals without poisoning state", () =>
  Effect.gen(function* () {
    const brokerStarted = yield* Latch.make();
    let brokerSignal: AbortSignal | undefined;
    const invoke = vi.fn<Invoker["invoke"]>()
      .mockImplementationOnce((_fn, _payload, signal) => {
        brokerSignal = signal;
        brokerStarted.openUnsafe();
        return new Promise(() => {});
      })
      .mockResolvedValueOnce(validToken());

    const fetchStarted = yield* Latch.make();
    let fetchSignal: AbortSignal | null | undefined;
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce((_url, init) => {
        fetchSignal = init?.signal;
        fetchStarted.openUnsafe();
        return new Promise<Response>(() => {});
      })
      .mockResolvedValueOnce(Response.json({ html_url: `https://github.com/${REPO}/issues/5#issuecomment-1` }));

    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: send });

    // 1) Interrupt during broker invoke.
    const brokerFiber = yield* filer.hasIssuesWriteEffect().pipe(Effect.forkScoped);
    yield* brokerStarted.await;
    expect(brokerSignal?.aborted).toBe(false);
    yield* Fiber.interrupt(brokerFiber);
    const brokerExit = yield* Fiber.await(brokerFiber);
    expect(Exit.hasInterrupts(brokerExit)).toBe(true);
    expect(brokerSignal?.aborted).toBe(true);

    // 2) Broker refresh now succeeds; interrupt during GitHub POST.
    const postFiber = yield* filer.commentEffect(5, "+1").pipe(Effect.forkScoped);
    yield* fetchStarted.await;
    expect(fetchSignal?.aborted).toBe(false);
    yield* Fiber.interrupt(postFiber);
    const postExit = yield* Fiber.await(postFiber);
    expect(Exit.hasInterrupts(postExit)).toBe(true);
    expect(fetchSignal?.aborted).toBe(true);

    // 3) Cached credential remains usable for the next request.
    expect(yield* filer.commentEffect(5, "+1 retry")).toEqual({
      url: `https://github.com/${REPO}/issues/5#issuecomment-1`,
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  }),
);

it.effect("invalidates cached credentials on 401 without retrying the write and refreshes on the next call", () =>
  Effect.gen(function* () {
    let tokenSeq = 0;
    const invoke = vi.fn<Invoker["invoke"]>(async () => validToken(`ghs_token_${++tokenSeq}`));
    const authHeaders: string[] = [];
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      authHeaders.push(String(new Headers(init?.headers).get("authorization")));
      if (authHeaders.length === 1) return new Response(null, { status: 401 });
      return Response.json({ html_url: `https://github.com/${REPO}/issues/9#issuecomment-2` });
    });

    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: send });
    expect(yield* filer.hasIssuesWriteEffect()).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();

    const first = yield* filer.commentEffect(9, "body").pipe(Effect.exit);
    expect(Exit.isFailure(first)).toBe(true);
    if (Exit.isFailure(first)) {
      expect(String(Cause.squash(first.cause))).toContain("github: POST /repos/shrincsnet/shrincs.review/issues/9/comments -> 401");
    }
    expect(send).toHaveBeenCalledOnce();

    // Next call refreshes from the broker and sends the new token.
    const second = yield* filer.commentEffect(9, "body");
    expect(second).toEqual({ url: `https://github.com/${REPO}/issues/9#issuecomment-2` });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(authHeaders).toEqual(["Bearer ghs_token_1", "Bearer ghs_token_2"]);
  }),
);

it("rejects immediately with exact signal.reason for pre-aborted signals across all Promise adapters", async () => {
  const invoke = vi.fn<Invoker["invoke"]>(async () => validToken());
  const send = vi.fn<typeof fetch>(async () => Response.json([]));
  const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: send });

  const customReason = new Error("caller-cancelled-before-start");
  const customController = new AbortController();
  customController.abort(customReason);

  await expect(filer.hasIssuesWrite(customController.signal)).rejects.toBe(customReason);
  await expect(filer.searchOpenIssues("enhancement", customController.signal)).rejects.toBe(customReason);
  await expect(filer.searchOpenBugs(customController.signal)).rejects.toBe(customReason);
  await expect(filer.create("t", "b", ["bug"], customController.signal)).rejects.toBe(customReason);
  await expect(filer.comment(1, "b", customController.signal)).rejects.toBe(customReason);

  const defaultController = new AbortController();
  defaultController.abort();
  await expect(filer.hasIssuesWrite(defaultController.signal)).rejects.toBe(defaultController.signal.reason);
  await expect(filer.searchOpenBugs(defaultController.signal)).rejects.toBe(defaultController.signal.reason);

  expect(invoke).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.effect("leaks zero secrets in errors or fallbacks, disables trace propagation, and isolates per-instance Fetch", () =>
  Effect.gen(function* () {
    const secretToken = "ghs_super_secret_broker_token_abcdef123456";
    const capturedHeaders: Headers[] = [];
    const invoke = vi.fn<Invoker["invoke"]>(async () => validToken(secretToken));

    const sendStatus = vi.fn<typeof fetch>(async (_url, init) => {
      capturedHeaders.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ message: "forbidden" }), { status: 403 });
    });
    const sendTransport = vi.fn<typeof fetch>(async (_url, init) => {
      capturedHeaders.push(new Headers(init?.headers));
      throw new Error("socket hang up");
    });

    const filerA = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: sendStatus });
    const filerB = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: sendTransport });

    const errA = yield* filerA.searchOpenBugsEffect().pipe(Effect.flip);
    const errB = yield* filerB.createEffect("t", "b", ["bug"]).pipe(Effect.flip);

    for (const err of [errA, errB]) {
      expect(String(err)).not.toContain(secretToken);
      expect(JSON.stringify(err)).not.toContain(secretToken);
    }

    // Both instances used their own Fetch service and emitted no W3C/B3 trace headers.
    expect(sendStatus).toHaveBeenCalledOnce();
    expect(sendTransport).toHaveBeenCalledOnce();
    expect(capturedHeaders).toHaveLength(2);
    for (const headers of capturedHeaders) {
      expect(headers.get("authorization")).toBe(`Bearer ${secretToken}`);
      expect(headers.get("traceparent")).toBeNull();
      expect(headers.get("b3")).toBeNull();
    }

    // End-to-end fileBugEffect manual fallback also carries zero secret material.
    const { ctx } = makeEnv();
    const res = yield* fileBugEffect(ctx, 501, BUG, "req_no_secret").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(filerA)),
    );
    expect(res).toMatchObject({ filed: false, reason: "issue-filer-unavailable" });
    expect(JSON.stringify(res)).not.toContain(secretToken);
    expect(JSON.stringify(all(ctx.db, "SELECT * FROM audit"))).not.toContain(secretToken);
    ctx.db.close();
  }),
);

it.effect("fileBugEffect uses native *Effect methods when present without calling Promise adapters", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const promiseCalled = vi.fn();
    const hasIssuesWriteEffect = vi.fn(() => Effect.succeed(true));
    const searchOpenBugsEffect = vi.fn(() => Effect.succeed([]));
    const searchOpenIssuesEffect = vi.fn(() =>
      Effect.succeed([{ number: 8, url: `https://github.com/${REPO}/issues/8`, title: "feature: api: Better pagination", labels: ["enhancement", "component:api"] }]),
    );
    const createEffect = vi.fn((title: string, _body: string, _labels: string[]) =>
      Effect.succeed({ number: 33, url: `https://github.com/${REPO}/issues/33`, title }),
    );
    const commentEffect = vi.fn(() =>
      Effect.succeed({ url: `https://github.com/${REPO}/issues/8#issuecomment-1` }),
    );

    const filer: IssueFiler = {
      hasIssuesWrite: async () => { promiseCalled("hasIssuesWrite"); return true; },
      searchOpenBugs: async () => { promiseCalled("searchOpenBugs"); return []; },
      searchOpenIssues: async () => { promiseCalled("searchOpenIssues"); return []; },
      create: async () => { promiseCalled("create"); return { number: 0, url: "" }; },
      comment: async () => { promiseCalled("comment"); return { url: "" }; },
      hasIssuesWriteEffect,
      searchOpenBugsEffect,
      searchOpenIssuesEffect,
      createEffect: (title, body, labels) => createEffect(title, body, labels).pipe(Effect.map(({ number, url }) => ({ number, url }))),
      commentEffect,
    };

    const created = yield* fileBugEffect(ctx, 501, BUG, "req_native_bug").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(filer)),
    );
    expect(created).toMatchObject({ filed: true, issue_number: 33 });

    const featureDup = yield* fileBugEffect(
      ctx,
      501,
      { kind: "feature", title: "Better pagination", component: "api", severity: "minor", suggestion: "Add cursors" },
      "req_native_feature",
    ).pipe(Effect.provideService(BugReportFiler, makeBugReportFiler(filer)));
    expect(featureDup).toMatchObject({
      filed: false,
      duplicate_of: `https://github.com/${REPO}/issues/8`,
      comment_url: `https://github.com/${REPO}/issues/8#issuecomment-1`,
    });

    expect(promiseCalled).not.toHaveBeenCalled();
    expect(hasIssuesWriteEffect).toHaveBeenCalledTimes(2);
    expect(searchOpenBugsEffect).toHaveBeenCalledOnce();
    expect(searchOpenIssuesEffect).toHaveBeenCalledWith("enhancement");
    expect(createEffect).toHaveBeenCalledOnce();
    expect(commentEffect).toHaveBeenCalledOnce();
    ctx.db.close();
  }),
);

it.effect("fileBugEffect preserves full compatibility with Promise-only IssueFiler fakes", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const openIssues: { number: number; url: string; title: string; labels: string[] }[] = [];
    const searchOpenIssues = vi.fn(async (label: "bug" | "enhancement") =>
      openIssues.filter((i) => i.labels.includes(label)),
    );
    const promiseOnlyFiler: IssueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => openIssues.filter((i) => i.labels.includes("bug")),
      searchOpenIssues,
      create: async (title, _body, labels) => {
        const number = openIssues.length + 1;
        const url = `https://github.com/${REPO}/issues/${number}`;
        openIssues.push({ number, url, title, labels });
        return { number, url };
      },
      comment: async (issue) => ({ url: `https://github.com/${REPO}/issues/${issue}#issuecomment-1` }),
    };

    const created = yield* fileBugEffect(ctx, 501, BUG, "req_fake_create").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(promiseOnlyFiler)),
    );
    expect(created).toMatchObject({ filed: true, issue_number: 1 });

    const duplicate = yield* fileBugEffect(ctx, 501, BUG, "req_fake_dup").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(promiseOnlyFiler)),
    );
    expect(duplicate).toMatchObject({
      filed: false,
      duplicate_of: `https://github.com/${REPO}/issues/1`,
      comment_url: `https://github.com/${REPO}/issues/1#issuecomment-1`,
    });

    const feature = yield* fileBugEffect(
      ctx,
      501,
      { kind: "feature", title: "Faster search", component: "api", severity: "minor", suggestion: "Add index" },
      "req_fake_feature",
    ).pipe(Effect.provideService(BugReportFiler, makeBugReportFiler(promiseOnlyFiler)));
    expect(feature).toMatchObject({ filed: true, issue_number: 2 });
    expect(searchOpenIssues).toHaveBeenCalledWith("enhancement", expect.any(AbortSignal));

    // Read-only Promise-only fake falls back with github-app-lacks-issues-write.
    const readOnlyFiler: IssueFiler = {
      hasIssuesWrite: async () => false,
      searchOpenBugs: async () => [],
      create: async () => ({ number: 99, url: "unused" }),
      comment: async () => ({ url: "unused" }),
    };
    const fallback = yield* fileBugEffect(ctx, 501, { ...BUG, title: "Another bug" }, "req_fake_ro").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(readOnlyFiler)),
    );
    expect(fallback).toMatchObject({ filed: false, reason: "github-app-lacks-issues-write" });
    ctx.db.close();
  }),
);
