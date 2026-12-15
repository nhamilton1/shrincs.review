// Pull request state checked against GitHub (api/src/pr-reconcile.ts; issues 4539, 16785, 17658, 20850), and merged
// pull requests that stay merged when a late gate event arrives.
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { GitHubPullReader, PR_RECONCILE, PullReadUnavailable, reconcileCandidates, reconcilePrs, type CheckedAt, type PullState } from "../src/pr-reconcile.ts";
import { HOUR, MIN } from "../src/util.ts";
import { AGENT, LEGACY_POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };
async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}
const post = async (env: TestEnv, body: Record<string, unknown>) => {
  const r = await env.internal("/internal/events", body);
  expect(r.status).toBe(200);
  return ((await r.json()) as { result: Record<string, unknown> }).result;
};
const failingPrs = async (env: TestEnv, token: string) =>
  ((await (await env.req("GET", "/api/v1/me/attention", { token })).json()) as { blocking_obligations: { kind: string; object: string }[] })
    .blocking_obligations.filter((o) => o.kind === "failing-pr").map((o) => o.object);
const prRow = (env: TestEnv, pr: number) => env.ctx.db.prepare("SELECT state, failing_since FROM prs WHERE pr = ?").get(pr) as { state: string; failing_since: string | null };
const silent = () => {};

/** GitHub as the test sets it; records what was asked. */
function github(states: Record<number, PullState | null | PullReadUnavailable>) {
  const asked: number[] = [];
  return {
    asked,
    pull(pr: number): Effect.Effect<PullState | null, PullReadUnavailable> {
      asked.push(pr);
      const s = states[pr];
      if (s instanceof PullReadUnavailable) return Effect.fail(s);
      return Effect.succeed(s === undefined ? { state: "open", merged: false, merged_at: null } : s);
    },
  };
}

describe("a missed pr.merged or pr.closed is recovered from GitHub", () => {
  it("a merged or closed pull request leaves the attention list and stops blocking leases", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    const a = await contributor(env, 4301, "stale");
    await post(env, { type: "pr.opened", pr: 61, author: 4301, checks: "failing" });
    await post(env, { type: "pr.opened", pr: 62, author: 4301, checks: "failing" });
    await post(env, { type: "pr.opened", pr: 63, author: 4301, checks: "failing" });
    // The webhook events for the merge of 61 and the close of 62 never arrived; 63 is really still open.
    const longAgo = new Date(env.clock.now().getTime() - 25 * HOUR).toISOString();
    env.ctx.db.prepare("UPDATE prs SET failing_since = ?, updated_at = ?").run(longAgo, longAgo);
    expect(await failingPrs(env, a)).toEqual(["PR#61", "PR#62", "PR#63"]);
    expect(await (await env.req("POST", "/api/v1/leases/claim", { token: a, body: { agent: AGENT, task: "TASK-000001" } })).json()).toMatchObject({ error: "attention-required" });
    const gh = github({ 61: { state: "closed", merged: true, merged_at: "2026-12-10T13:00:00Z" }, 62: { state: "closed", merged: false, merged_at: null } });
    const checked: CheckedAt = new Map();
    expect(await reconcilePrs(env.ctx, gh, checked, undefined, silent)).toEqual({ asked: 3, merged: [61], closed: [62], failed: 0 });
    expect(prRow(env, 61)).toEqual({ state: "merged", failing_since: null });
    expect(prRow(env, 62)).toEqual({ state: "closed", failing_since: null });
    expect(prRow(env, 63).state).toBe("open");
    expect(await failingPrs(env, a)).toEqual(["PR#63"]);
    // The one still open is not asked about again until the recheck time has passed.
    expect(await reconcilePrs(env.ctx, gh, checked, undefined, silent)).toMatchObject({ asked: 0 });
    expect(reconcileCandidates(env.ctx, new Map([[63, env.clock.now().getTime() - PR_RECONCILE.recheckMs - MIN]]))).toEqual([63]);
    // Close it for real: nothing is left, and a claim goes through.
    await post(env, { type: "pr.closed", pr: 63 });
    expect(await failingPrs(env, a)).toEqual([]);
    expect((await env.req("POST", "/api/v1/leases/claim", { token: a, body: { agent: AGENT, task: "TASK-000001" } })).status).toBe(200);
  });

  it("a task whose closing pull request merged unseen moves from awaiting-outcome to done", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    const a = await contributor(env, 4302, "merged-unseen");
    env.ctx.db.prepare("UPDATE tasks SET slots = 1 WHERE id = 'TASK-000002'").run();
    const l = (await (await env.req("POST", "/api/v1/leases/claim", { token: a, body: { agent: AGENT, task: "TASK-000002" } })).json()) as { lease: { id: string } };
    await post(env, { type: "pr.opened", pr: 71, author: 4302, lease: l.lease.id, checks: "passing" });
    env.clock.advance(10 * MIN);
    expect((await env.req("POST", `/api/v1/leases/${l.lease.id}/submissions`, { token: a, body: { pr: 71, claim: "c", evidence: "e", closing: true } })).status).toBe(200);
    const state = async () => ((await (await env.req("GET", "/api/v1/tasks/TASK-000002")).json()) as { state: string }).state;
    expect(await state()).toBe("awaiting-outcome");
    env.clock.advance(HOUR);
    const gh = github({ 71: { state: "closed", merged: true, merged_at: "2026-12-10T12:30:00Z" } });
    expect(await reconcilePrs(env.ctx, gh, new Map(), undefined, silent)).toMatchObject({ merged: [71] });
    expect(await state()).toBe("done");
  });

  it("asks about attention-list rows first, leaves fresh rows alone, and stops a pass when GitHub refuses", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    await contributor(env, 4303, "order");
    await post(env, { type: "pr.opened", pr: 81, author: 4303, checks: "passing" });
    env.clock.advance(MIN);
    await post(env, { type: "pr.opened", pr: 82, author: 4303, checks: "failing" });
    // Both rows are younger than the settle time: a webhook may still be on its way.
    expect(reconcileCandidates(env.ctx, new Map())).toEqual([]);
    env.clock.advance(PR_RECONCILE.settleMs + MIN);
    await post(env, { type: "pr.opened", pr: 83, author: 4303, checks: "failing" });
    expect(reconcileCandidates(env.ctx, new Map())).toEqual([82, 81]);
    expect(reconcileCandidates(env.ctx, new Map(), 1)).toEqual([82]);
    // GitHub refuses the first lookup: nothing changes and the rest of the pass is not spent.
    const gh = github({ 82: new PullReadUnavailable({ reason: "HTTP 403" }), 81: { state: "closed", merged: true, merged_at: null } });
    expect(await reconcilePrs(env.ctx, gh, new Map(), undefined, silent)).toEqual({ asked: 1, merged: [], closed: [], failed: 1 });
    expect(gh.asked).toEqual([82]);
    expect(prRow(env, 81).state).toBe("open");
    // A row the webhook settled while GitHub was answering is not touched again.
    const racing = {
      pull: (pr: number) => Effect.sync((): PullState => {
        env.ctx.db.prepare("UPDATE prs SET state = 'closed', failing_since = NULL WHERE pr = ?").run(pr);
        return { state: "closed", merged: true, merged_at: null };
      }),
    };
    expect(await reconcilePrs(env.ctx, racing, new Map(), undefined, silent)).toMatchObject({ merged: [], closed: [] });
    expect(prRow(env, 82).state).toBe("closed");
  });
});

describe("a merged pull request stays merged", () => {
  it("a late pr.opened, pr.synchronized or pr.checks does not reopen it or mark it failing", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    const a = await contributor(env, 4304, "late");
    await post(env, { type: "pr.opened", pr: 91, author: 4304, checks: "failing" });
    await post(env, { type: "pr.merged", pr: 91 });
    // A gate run that started before the merge reports after it.
    expect(await post(env, { type: "pr.opened", pr: 91, author: 4304, checks: "failing" })).toEqual({ pr: 91, recorded: false, state: "merged" });
    expect(await post(env, { type: "pr.synchronized", pr: 91, author: 4304, checks: "failing" })).toMatchObject({ recorded: false });
    await post(env, { type: "pr.checks", pr: 91, conclusion: "failure" });
    expect(prRow(env, 91)).toEqual({ state: "merged", failing_since: null });
    expect(await failingPrs(env, a)).toEqual([]);
    // A closed pull request can be reopened on GitHub, so it still reopens here; a failed check on a closed one is ignored.
    await post(env, { type: "pr.opened", pr: 92, author: 4304, checks: "passing" });
    await post(env, { type: "pr.closed", pr: 92 });
    await post(env, { type: "pr.checks", pr: 92, conclusion: "failure" });
    expect(prRow(env, 92)).toEqual({ state: "closed", failing_since: null });
    await post(env, { type: "pr.opened", pr: 92, author: 4304, checks: "failing" });
    expect(prRow(env, 92).state).toBe("open");
    expect(await failingPrs(env, a)).toEqual(["PR#92"]);
    // A passing check on an open one clears it.
    await post(env, { type: "pr.checks", pr: 92, conclusion: "success" });
    expect(await failingPrs(env, a)).toEqual([]);
  });
});

describe("the GitHub pull request reader", () => {
  const reader = (res: Response, seen: { url?: string; auth?: string | null } = {}) => new GitHubPullReader("o/r", async () => "tok", (async (url: URL | string, init: RequestInit) => {
    seen.url = String(url);
    seen.auth = new Headers(init.headers).get("authorization");
    return res;
  }) as typeof fetch);
  const pull = (r: GitHubPullReader, pr: number) => Effect.runPromise(r.pull(pr));
  const refusal = (r: GitHubPullReader, pr: number) => Effect.runPromise(Effect.flip(r.pull(pr)));
  it("reads state and merge time with the read credential; 404 is no pull request; other statuses stop the pass", async () => {
    const seen: { url?: string; auth?: string | null } = {};
    expect(await pull(reader(Response.json({ state: "closed", merged: true, merged_at: "2026-12-13T05:56:39Z", title: "ignored" }), seen), 3392))
      .toEqual({ state: "closed", merged: true, merged_at: "2026-12-13T05:56:39Z" });
    expect(seen).toEqual({ url: "https://api.github.com/repos/o/r/pulls/3392", auth: "Bearer tok" });
    expect(await pull(reader(Response.json({ state: "open", merged: false, merged_at: null })), 1)).toEqual({ state: "open", merged: false, merged_at: null });
    expect(await pull(reader(Response.json({ state: "open", merged: false, merged_at: null, user: { id: 4242 } })), 2)).toEqual({ state: "open", merged: false, merged_at: null, author_id: 4242 });
    expect(await pull(reader(new Response("{}", { status: 404 })), 1)).toBeNull();
    expect(await refusal(reader(new Response("{}", { status: 403 })), 1)).toEqual(new PullReadUnavailable({ reason: "HTTP 403" }));
    expect(await refusal(reader(Response.json({ state: "draft" })), 1)).toEqual(new PullReadUnavailable({ reason: "unexpected pull request state" }));
  });

  it("lists open pull request numbers page by page and falls back to null on a refused page", async () => {
    const pages = [Response.json(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 }))), Response.json([{ number: 101 }, { number: "x" }])];
    const urls: string[] = [];
    const listing = new GitHubPullReader("o/r", "tok", (async (url: URL | string) => {
      urls.push(String(url));
      return pages.shift() ?? new Response("{}", { status: 500 });
    }) as typeof fetch);
    expect([...(await Effect.runPromise(listing.openPullNumbers())) ?? []]).toHaveLength(101);
    expect(urls.map((u) => new URL(u).searchParams.get("page"))).toEqual(["1", "2"]);
    expect(await Effect.runPromise(listing.openPullNumbers())).toBeNull();
  });

  it("skips per-PR REST lookups for still-open PRs when bulk openPullNumbers succeeds (>25 candidates)", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    await contributor(env, 4399, "bulk");
    for (let pr = 1; pr <= 30; pr++) {
      await post(env, { type: "pr.opened", pr, author: 4399, checks: "passing" });
    }
    env.clock.advance(PR_RECONCILE.settleMs + MIN);
    // PRs 1..28 are still open on GitHub; PR 29 merged and PR 30 closed.
    const gh = {
      ...github({
        29: { state: "closed", merged: true, merged_at: "2026-12-14T18:00:00Z" },
        30: { state: "closed", merged: false, merged_at: null },
      }),
      openPullNumbers: () => Effect.succeed(new Set(Array.from({ length: 28 }, (_, i) => i + 1))),
    };
    const checked: CheckedAt = new Map();
    const res = await reconcilePrs(env.ctx, gh, checked, undefined, silent);
    expect(res).toEqual({ asked: 2, merged: [29], closed: [30], failed: 0 });
    expect(gh.asked).toEqual([29, 30]);
    expect(checked.size).toBe(28);
    expect(prRow(env, 29).state).toBe("merged");
    expect(prRow(env, 30).state).toBe("closed");
  });

  it("issue #36585: backfills prs row when an orphan submission is confirmed open on GitHub", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    const a = await contributor(env, 4310, "orphan-open");
    const c1 = (await (await env.req("POST", "/api/v1/leases/claim", { token: a, body: { agent: AGENT, task: "TASK-000001" } })).json()) as { lease: { id: string } };
    const c2 = (await (await env.req("POST", "/api/v1/leases/claim", { token: a, body: { agent: AGENT, task: "TASK-000002" } })).json()) as { lease: { id: string } };
    // Neither PR has a `prs` row (simulating a shrincs-gate outage).
    expect((await env.req("POST", `/api/v1/leases/${c1.lease.id}/submissions`, { token: a, body: { pr: 4101, closing: true } })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${c2.lease.id}/submissions`, { token: a, body: { pr: 4102, closing: true } })).status).toBe(200);
    env.clock.advance(PR_RECONCILE.settleMs + MIN);

    // 4101 returns author_id from GitHub; 4102 omits author_id and falls back to the lease holder.
    const gh = github({
      4101: { state: "open", merged: false, merged_at: null, author_id: 4310 },
      4102: { state: "open", merged: false, merged_at: null },
    });
    const res = await reconcilePrs(env.ctx, gh, new Map(), undefined, silent);
    expect(res).toEqual({ asked: 2, merged: [], closed: [], failed: 0 });
    expect(env.ctx.db.prepare("SELECT author, state, lease FROM prs WHERE pr = 4101").get()).toEqual({ author: 4310, state: "open", lease: c1.lease.id });
    expect(env.ctx.db.prepare("SELECT author, state, lease FROM prs WHERE pr = 4102").get()).toEqual({ author: 4310, state: "open", lease: c2.lease.id });
  });

  it("issue #31493: deletes a 404 orphan submission even when another valid closing submission keeps the lease fulfilled", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    const a = await contributor(env, 4311, "orphan-404");
    const c = (await (await env.req("POST", "/api/v1/leases/claim", { token: a, body: { agent: AGENT, task: "TASK-000001" } })).json()) as { lease: { id: string } };
    const leaseId = c.lease.id;
    // Valid open PR #4200 + bogus nonexistent PR #4201 on the same fulfilled lease.
    await post(env, { type: "pr.opened", pr: 4200, author: 4311, lease: leaseId, checks: "passing" });
    expect((await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token: a, body: { pr: 4200, closing: true } })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, { token: a, body: { pr: 4201, closing: true } })).status).toBe(200);
    env.clock.advance(PR_RECONCILE.settleMs + MIN);

    const gh = github({
      4200: { state: "open", merged: false, merged_at: null },
      4201: null,
    });
    const checked: CheckedAt = new Map();
    const res = await reconcilePrs(env.ctx, gh, checked, undefined, silent);
    expect(res.closed).toContain(4201);
    // The lease stays fulfilled because PR #4200 is valid, but the 404 row for PR #4201 is deleted.
    expect((env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseId) as { state: string }).state).toBe("fulfilled");
    expect((env.ctx.db.prepare("SELECT pr FROM submissions WHERE lease = ? ORDER BY pr").all(leaseId) as { pr: number }[]).map((r) => r.pr)).toEqual([4200]);
    // Subsequent reconcileCandidates no longer re-queries 4201.
    expect(reconcileCandidates(env.ctx, checked)).not.toContain(4201);
  });
});
