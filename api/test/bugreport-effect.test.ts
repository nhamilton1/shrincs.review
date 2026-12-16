import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { BUG_LIMITS, BugReportFiler, fileBugEffect, makeBugReportFiler, type IssueFiler } from "../src/bugreport.ts";
import { all, run } from "../src/db.ts";
import { BrokerIssueFiler, type Invoker } from "../src/issuefiler.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

const bug = { title: "Missing task", component: "api", severity: "major", steps: "Read task", expected: "200", actual: "404" };
const issue = { number: 7, url: "issue/7", title: bug.title, labels: ["bug", "component:api"] };

for (const stage of ["broker", "search", "create", "comment"]) {
  it.effect(`filing budget aborts the actual ${stage} request before falling back`, () =>
    Effect.gen(function* () {
      const { ctx } = makeEnv();
      const started = yield* Latch.make();
      let pending: AbortSignal | null | undefined;
      function stall<A>(signal?: AbortSignal | null) {
        pending = signal;
        started.openUnsafe();
        return new Promise<A>(() => {});
      }
      const invoke: Invoker["invoke"] = async (_, __, signal) => stage === "broker" ? stall(signal) : {
        token: "stub", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: { issues: "write" },
      };
      const send = vi.fn<typeof fetch>(async (url, init) => {
        if (stage === "search" || init?.method === "POST") return stall<Response>(init?.signal);
        return Response.json(stage === "comment" ? [{ ...issue, html_url: issue.url }] : []);
      });
      const filer = new BrokerIssueFiler({ invoke }, "broker", "owner/repo", { fetch: send });
      const fiber = yield* fileBugEffect(ctx, 501, bug, "req_abort").pipe(
        Effect.provideService(BugReportFiler, makeBugReportFiler(filer, { budgetMs: 100 })),
        Effect.forkScoped,
      );
      yield* started.await;
      expect(pending?.aborted).toBe(false);
      yield* TestClock.adjust(100);
      expect(yield* Fiber.join(fiber)).toMatchObject({ filed: false, reason: "issue-filer-unavailable" });
      expect(pending?.aborted).toBe(true);
      expect(send).toHaveBeenCalledTimes(stage === "broker" ? 0 : stage === "search" ? 1 : 2);
      if (stage === "comment") expect(String(send.mock.calls[1]?.[0])).toMatch(/issues\/7\/comments$/);
      if (stage === "create") expect(String(send.mock.calls[1]?.[0])).toMatch(/\/issues$/);
    }));
}

it.effect("shares the budget across search and create and ignores the late POST result", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const creating = yield* Latch.make();
    let finishSearch!: () => void, finishCreate!: () => void;
    const search = new Promise<[]>(resolve => { finishSearch = () => resolve([]); });
    const created = new Promise<typeof issue>(resolve => { finishCreate = () => resolve(issue); });
    const create = vi.fn(() => { creating.openUnsafe(); return created; });
    const filer: IssueFiler = {
      hasIssuesWrite: async () => true, searchOpenBugs: () => search, create,
      comment: async () => { throw new Error("unexpected duplicate"); },
    };
    const fiber = yield* fileBugEffect(ctx, 501, bug, "req_create").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(filer, { budgetMs: 800 })),
      Effect.forkScoped,
    );
    yield* TestClock.adjust(500);
    finishSearch();
    yield* creating.await;
    yield* TestClock.adjust(299);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const atDeadline = fiber.pollUnsafe();
    finishCreate();
    yield* TestClock.adjust(1);
    expect(atDeadline).toBeDefined();
    const result = yield* Fiber.join(fiber);
    expect(result).toMatchObject({ reason: "issue-filer-unavailable", filed: false });
    expect(create).toHaveBeenCalledOnce();
    expect(all(ctx.db, "SELECT id, outcome, issue_url FROM bug_reports")).toEqual([{ id: result.report, outcome: "manual", issue_url: null }]);
    expect(all(ctx.db, "SELECT op, object FROM audit WHERE request_id = 'req_create'")).toEqual([{ op: "report.bug.manual", object: result.report }]);
  }),
);

it.effect("a late duplicate search cannot dispatch a comment or start another report", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    let finishSearch!: () => void;
    const search = new Promise<typeof issue[]>(resolve => { finishSearch = () => resolve([issue]); });
    const filer = {
      hasIssuesWrite: async () => true, searchOpenBugs: vi.fn(() => search),
      create: vi.fn(async () => issue), comment: vi.fn(async () => ({ url: "comment/1" })),
    };
    const fiber = yield* fileBugEffect(ctx, 501, bug, "req_search").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(filer)),
      Effect.forkScoped,
    );
    yield* TestClock.adjust("8 seconds");
    expect(filer.searchOpenBugs).toHaveBeenCalledOnce();
    finishSearch();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(fiber)).toMatchObject({ reason: "issue-filer-unavailable" });
    expect(filer.create).not.toHaveBeenCalled();
    expect(filer.comment).not.toHaveBeenCalled();
    expect(all(ctx.db, "SELECT outcome FROM bug_reports")).toEqual([{ outcome: "manual" }]);
  }),
);

it.effect("returns validation failures as typed ApiErrors before filing or charging a report", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const error = yield* fileBugEffect(ctx, 501, { ...bug, extra: true }, "req_invalid").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(undefined)),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.toJSON()).toEqual({ error: "invalid-input", reason: "unknown field: extra" });
    expect(all(ctx.db, "SELECT id FROM bug_reports")).toEqual([]);
  }),
);

it("replays a failed comment byte for byte without another write or audit charge", async () => {
  const env = makeEnv();
  const token = await env.signIn(501, "reporter1");
  const comment = vi.fn(async () => { throw new Error("private provider detail"); });
  const create = vi.fn(async () => issue);
  env.ctx.issueFiler = { hasIssuesWrite: async () => true, searchOpenBugs: async () => [issue], create, comment };
  const post = () => env.req("POST", "/api/v1/reports/bug", { token, body: bug, key: "same-report" });
  const first = await (await post()).text();
  const replay = await post();
  expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
  expect(await replay.text()).toBe(first);
  expect(first).not.toContain("private provider detail");
  expect(JSON.parse(first)).toMatchObject({ reason: "issue-filer-unavailable", filed: false });
  expect(comment).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(all(env.ctx.db, "SELECT outcome FROM bug_reports")).toEqual([{ outcome: "manual" }]);
  expect(all(env.ctx.db, "SELECT op FROM audit WHERE op LIKE 'report.bug.%'")).toEqual([{ op: "report.bug.manual" }]);
});

it("enforces per-person and global daily quotas under concurrent filing without TOCTOU over-filing", async () => {
  const { ctx } = makeEnv();
  let created = 0;
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => { releaseAll = resolve; });
  const filer: IssueFiler = {
    hasIssuesWrite: async () => true,
    searchOpenBugs: async () => [],
    create: async () => {
      await gate;
      const number = ++created;
      return { number, url: `https://github.com/shrincsnet/shrincs.review/issues/${number}` };
    },
    comment: async () => ({ url: "comment/1" }),
  };

  // Concurrent calls for one person must never exceed perPersonPerDay.
  const burst = BUG_LIMITS.perPersonPerDay + 5;
  const calls = Array.from({ length: burst }, (_, i) =>
    Effect.runPromise(Effect.result(fileBugEffect(
      ctx, 501, { ...bug, title: `Concurrent bug ${i} in distinct area ${"abc".repeat((i % 12) + 1)}_${i}` }, `req_conc_${i}`,
    ).pipe(Effect.provideService(BugReportFiler, makeBugReportFiler(filer))))),
  );
  releaseAll();
  const outcomes = await Promise.all(calls);
  const filed = outcomes.filter((r) => r._tag === "Success");
  const rejected = outcomes.filter((r) => r._tag === "Failure");
  expect(filed).toHaveLength(BUG_LIMITS.perPersonPerDay);
  expect(rejected).toHaveLength(burst - BUG_LIMITS.perPersonPerDay);
  expect(created).toBe(BUG_LIMITS.perPersonPerDay);
  for (const r of rejected) {
    expect(r.failure).toBeInstanceOf(ApiError);
    expect((r.failure as ApiError).reason).toBe("bug-reports-per-person-per-day");
  }

  // Seed up to globalPerDay - 2 across other reporters, then fire 6 concurrent calls from distinct people.
  const day = ctx.now().toISOString().slice(0, 10);
  for (let i = BUG_LIMITS.perPersonPerDay; i < BUG_LIMITS.globalPerDay - 2; i++) {
    run(ctx.db, "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, issue_url, at) VALUES (?,?,?,?,?,?,?,?,?)",
      `BUG-seed-${i}`, 600 + i, day, "api", "minor", `seed ${i}`, "filed", `https://example.test/${i}`, ctx.now().toISOString());
  }
  let releaseGlobal!: () => void;
  const globalGate = new Promise<void>((resolve) => { releaseGlobal = resolve; });
  let globalCreated = 0;
  const globalFiler: IssueFiler = {
    hasIssuesWrite: async () => true,
    searchOpenBugs: async () => [],
    create: async () => {
      await globalGate;
      const number = 100 + ++globalCreated;
      return { number, url: `https://github.com/shrincsnet/shrincs.review/issues/${number}` };
    },
    comment: async () => ({ url: "comment/1" }),
  };
  const globalCalls = Array.from({ length: 6 }, (_, i) =>
    Effect.runPromise(Effect.result(fileBugEffect(
      ctx, 600 + BUG_LIMITS.globalPerDay + 100 + i, { ...bug, title: `Global burst ${i} area ${"def".repeat(i + 1)}` }, `req_global_${i}`,
    ).pipe(Effect.provideService(BugReportFiler, makeBugReportFiler(globalFiler))))),
  );
  releaseGlobal();
  const globalOutcomes = await Promise.all(globalCalls);
  expect(globalOutcomes.filter((r) => r._tag === "Success")).toHaveLength(2);
  const globalRejected = globalOutcomes.filter((r) => r._tag === "Failure");
  expect(globalRejected).toHaveLength(4);
  expect(globalCreated).toBe(2);
  for (const r of globalRejected) {
    expect((r.failure as ApiError).reason).toBe("bug-reports-global-per-day");
  }
  ctx.db.close();
});

it("still adds a +1 to an open issue once the day's new-issue limit is reached, and refuses only a new issue", async () => {
  const { ctx } = makeEnv();
  const day = ctx.now().toISOString().slice(0, 10);
  for (let i = 0; i < BUG_LIMITS.globalPerDay; i++) {
    run(ctx.db, "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, issue_url, at) VALUES (?,?,?,?,?,?,?,?,?)",
      `BUG-full-${i}`, 600 + i, day, "api", "minor", `seed ${i}`, "filed", `https://example.test/${i}`, ctx.now().toISOString());
  }
  const create = vi.fn(async () => ({ number: 99, url: "issue/99" }));
  const comment = vi.fn(async () => ({ url: "comment/1" }));
  const filer: IssueFiler = { hasIssuesWrite: async () => true, searchOpenBugs: async () => [issue], create, comment };
  const file = (person: number, body: Record<string, unknown>, req: string) =>
    Effect.runPromise(Effect.result(fileBugEffect(ctx, person, body, req).pipe(Effect.provideService(BugReportFiler, makeBugReportFiler(filer)))));

  // The same problem as the open issue: a +1, from two different people, with the day's limit already used.
  const base = 600 + BUG_LIMITS.globalPerDay + 100;
  for (const person of [base + 1, base + 2]) {
    const r = await file(person, bug, `req_plus_${person}`);
    expect(r._tag).toBe("Success");
    expect(r._tag === "Success" && r.success).toMatchObject({ filed: false, duplicate_of: issue.url, comment_url: "comment/1" });
  }
  expect(comment).toHaveBeenCalledTimes(2);

  // A different problem would be a new issue: refused as before, nothing created and nothing recorded for it.
  const fresh = await file(base + 3, { ...bug, title: "Completely unrelated export failure in snapshots" }, "req_new");
  expect(fresh._tag).toBe("Failure");
  expect(fresh._tag === "Failure" && (fresh.failure as ApiError).reason).toBe("bug-reports-global-per-day");
  expect(fresh._tag === "Failure" && (fresh.failure as ApiError).category).toBe("rate-limited");
  expect(fresh._tag === "Failure" && (fresh.failure as ApiError).retryAfter).toBe(43200);
  expect(create).not.toHaveBeenCalled();
  expect(all(ctx.db, `SELECT outcome FROM bug_reports WHERE reporter >= ${base} ORDER BY reporter`)).toEqual([{ outcome: "plus-one" }, { outcome: "plus-one" }]);
  ctx.db.close();
});

it("coalesces concurrent identical Idempotency-Key POSTs and rejects conflicting concurrent payloads", async () => {
  const env = makeEnv();
  const token = await env.signIn(501, "reporter1");
  let releaseCreate!: () => void;
  let createStarted!: () => void;
  const started = new Promise<void>((resolve) => { createStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  const create = vi.fn(async () => {
    createStarted();
    await gate;
    return { number: 77, url: "https://github.com/shrincsnet/shrincs.review/issues/77" };
  });
  env.ctx.issueFiler = {
    hasIssuesWrite: async () => true,
    searchOpenBugs: async () => [],
    create,
    comment: async () => ({ url: "comment/1" }),
  };

  const p1 = env.req("POST", "/api/v1/reports/bug", { token, body: bug, key: "idem-concurrent-01" });
  await started;
  const p2 = env.req("POST", "/api/v1/reports/bug", { token, body: bug, key: "idem-concurrent-01" });
  const conflict = await env.req("POST", "/api/v1/reports/bug", {
    token, body: { ...bug, title: "Different title" }, key: "idem-concurrent-01",
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: "idempotency-conflict" });

  releaseCreate();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1.status).toBe(200);
  expect(r2.status).toBe(200);
  expect(r1.headers.get("Idempotent-Replayed")).toBeNull();
  expect(r2.headers.get("Idempotent-Replayed")).toBe("true");
  const body1 = await r1.text();
  const body2 = await r2.text();
  expect(body2).toBe(body1);
  expect(JSON.parse(body1)).toMatchObject({ filed: true, issue_number: 77 });
  expect(create).toHaveBeenCalledOnce();
  await env.app.dispose();
  env.ctx.db.close();
});

it("aborts BrokerIssueFiler GitHub fetch and broker invoke when the filing budget expires", async () => {
  const { ctx } = makeEnv();
  let fetchSignal: AbortSignal | undefined;
  let fetchAborted = false;
  let createCompletedAfterBudget = false;
  const tokenInvoker: Invoker = {
    invoke: async () => ({
      token: "ghs_test",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: { issues: "write" },
    }),
  };
  const fetchStub = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "GET") return Response.json([]);
    fetchSignal = init?.signal ?? undefined;
    return await new Promise<Response>((_resolve, reject) => {
      fetchSignal?.addEventListener("abort", () => {
        fetchAborted = true;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
      setTimeout(() => { createCompletedAfterBudget = true; }, 5_000).unref();
    });
  }) as unknown as typeof fetch;

  const filer = new BrokerIssueFiler(tokenInvoker, "broker-fn", "shrincsnet/shrincs.review", {
    fetch: fetchStub,
    timeoutMs: 10_000,
  });
  const result = await Effect.runPromise(fileBugEffect(ctx, 501, bug, "req_abort_fetch").pipe(
    Effect.provideService(BugReportFiler, makeBugReportFiler(filer, { budgetMs: 80 })),
  ));
  expect(result).toMatchObject({ filed: false, reason: "issue-filer-unavailable" });
  expect(fetchSignal).toBeDefined();
  expect(fetchAborted).toBe(true);
  expect(createCompletedAfterBudget).toBe(false);

  // Also verify signal propagation into Invoker.invoke when the broker itself stalls.
  let brokerSignal: AbortSignal | undefined;
  let brokerAborted = false;
  const stallingInvoker: Invoker = {
    invoke: (_fn, _payload, signal) => new Promise((_resolve, reject) => {
      brokerSignal = signal;
      signal?.addEventListener("abort", () => {
        brokerAborted = true;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    }),
  };
  const stallingFiler = new BrokerIssueFiler(stallingInvoker, "broker-fn", "shrincsnet/shrincs.review");
  const brokerResult = await Effect.runPromise(fileBugEffect(ctx, 501, bug, "req_abort_broker").pipe(
    Effect.provideService(BugReportFiler, makeBugReportFiler(stallingFiler, { budgetMs: 80 })),
  ));
  expect(brokerResult).toMatchObject({ filed: false, reason: "issue-filer-unavailable" });
  expect(brokerSignal).toBeDefined();
  expect(brokerAborted).toBe(true);
  ctx.db.close();
});

it("does not fall back to manual() when post-create DB recording fails after GitHub issue creation", async () => {
  const { ctx } = makeEnv();
  const createdIssue = { number: 777, url: "https://github.com/shrincsnet/shrincs.review/issues/777" };
  const filer: IssueFiler = {
    hasIssuesWrite: async () => true,
    searchOpenBugs: async () => [],
    create: async () => createdIssue,
    comment: async () => ({ url: "comment/1" }),
  };

  // Fail both local settlement attempts after reservation and GitHub success.
  const origPrepare = ctx.db.prepare.bind(ctx.db);
  let settlementAttempts = 0;
  const prepareSpy = vi.spyOn(ctx.db, "prepare").mockImplementation(((sql: string) => {
    const stmt = origPrepare(sql);
    if (sql.includes("UPDATE bug_reports SET outcome")) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = ((...args: Parameters<typeof origRun>) => {
        settlementAttempts++;
        if (settlementAttempts <= 2) {
          const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
          throw busy;
        }
        return origRun(...args);
      }) as typeof stmt.run;
    }
    return stmt;
  }) as typeof ctx.db.prepare);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  try {
    const result = await Effect.runPromise(fileBugEffect(ctx, 501, bug, "req_post_create_busy").pipe(
      Effect.provideService(BugReportFiler, makeBugReportFiler(filer)),
    ));
    expect(result).toMatchObject({ filed: true, issue_url: createdIssue.url, issue_number: 777 });
    expect(result).not.toHaveProperty("form_url");
    expect(settlementAttempts).toBe(2);
    expect(all(ctx.db, "SELECT outcome, issue_url FROM bug_reports")).toEqual([{ outcome: "pending", issue_url: null }]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("ALERT bug-report-record-failed"));
  } finally {
    prepareSpy.mockRestore();
    errorSpy.mockRestore();
    ctx.db.close();
  }
});
