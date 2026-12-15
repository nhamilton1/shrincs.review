// Regression tests for the 2026-12-15 platform audit: fulfilments that outlive a void PR link, unbounded TASK ID and
// report writes, tier inputs counted per co-author, the browser confirmation behind `human_confirmed`, pin symbols
// outside the MCP envelope, and `/healthz` and anonymous MCP work without a shared bound.
import { describe, expect, it } from "vitest";
import { TASK_ID_RESERVATIONS_PER_DAY } from "../src/leases.ts";
import { full } from "../src/mcp/views.ts";
import type { Entry } from "../src/mcp/corpus.ts";
import { REPORT_LIMITS } from "../src/ops.ts";
import { projectInputs } from "../src/people.ts";
import { WorkBudget } from "../src/ratelimit.ts";
import { deriveCtx } from "../src/tasks.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography"], tools: [] } };

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile });
  return t;
}

const leaseState = (env: TestEnv, id: string) => (env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(id) as { state: string }).state;

describe("a closing link to someone else's PR", () => {
  it("stops fulfilling the lease once GitHub names the PR's author", async () => {
    const env = makeEnv();
    const t = await contributor(env, 9_500_001, "linker");
    const claim = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "TASK-000002" } })).json()) as { lease: { id: string } };
    const lease = claim.lease.id;
    // PR 77 is not known yet, so the author check is skipped and the closing link fulfils the lease.
    expect((await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token: t, body: { pr: 77, claim: "c", evidence: "e" } })).status).toBe(200);
    expect(leaseState(env, lease)).toBe("fulfilled");
    // GitHub reports PR 77: it is another account's.
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 77, author: 9_500_002 })).status).toBe(200);
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE pr = 77").get()).toEqual({ n: 0 });
    expect(leaseState(env, lease)).toBe("active");
    const audit = env.ctx.db.prepare("SELECT op, reason FROM audit WHERE object = ? ORDER BY seq DESC LIMIT 1").get(lease);
    expect(audit).toEqual({ op: "lease.reopen", reason: "pr-author-mismatch" });
  });

  it("control: the author's own link keeps the lease fulfilled", async () => {
    const env = makeEnv();
    const t = await contributor(env, 9_500_003, "ownpr");
    const claim = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "TASK-000002" } })).json()) as { lease: { id: string } };
    await env.req("POST", `/api/v1/leases/${claim.lease.id}/submissions`, { token: t, body: { pr: 78, claim: "c", evidence: "e" } });
    await env.internal("/internal/events", { type: "pr.opened", pr: 78, author: 9_500_003 });
    expect(leaseState(env, claim.lease.id)).toBe("fulfilled");
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE pr = 78").get()).toEqual({ n: 1 });
  });
});

describe("writes that used to have no daily bound", () => {
  it("caps the TASK IDs one person reserves in a day", async () => {
    const env = makeEnv();
    const t = await contributor(env, 9_500_010, "reserver");
    for (let i = 0; i < TASK_ID_RESERVATIONS_PER_DAY / 5; i++) {
      expect((await env.req("POST", "/api/v1/ids/reserve", { token: t, body: { prefix: "TASK", count: 5 } })).status).toBe(200);
    }
    const over = await env.req("POST", "/api/v1/ids/reserve", { token: t, body: { prefix: "TASK" } });
    expect(await over.json()).toMatchObject({ error: "limit-reached", reason: "task-ids-per-day" });
    // Other prefixes are not counted against it, and the next day starts again.
    expect((await env.req("POST", "/api/v1/ids/reserve", { token: t, body: { prefix: "GRV" } })).status).toBe(200);
    env.clock.advance(24 * 3_600_000);
    const t2 = await env.signIn(9_500_010, "reserver");
    expect((await env.req("POST", "/api/v1/ids/reserve", { token: t2, body: { prefix: "TASK" } })).status).toBe(200);
  });

  it("caps the reports one person files in a day", async () => {
    const env = makeEnv();
    const t = await contributor(env, 9_500_011, "reporter");
    const insert = env.ctx.db.prepare("INSERT INTO reports (id, kind, reporter, object, url, note, at, state) VALUES (?, 'content-concern', ?, 'FND-000001', NULL, 'n', ?, 'open')");
    const now = env.ctx.now().toISOString();
    for (let i = 0; i < REPORT_LIMITS.perPersonPerDay - 1; i++) insert.run(`RPT-seed${i}`, 9_500_011, now);
    expect((await env.req("POST", "/api/v1/reports/content-concern", { token: t, body: { object: "FND-000001", note: "last one" } })).status).toBe(200);
    const over = await env.req("POST", "/api/v1/reports/content-concern", { token: t, body: { object: "FND-000001", note: "one more" } });
    expect(await over.json()).toMatchObject({ error: "limit-reached", reason: "reports-per-person-per-day" });
  });
});

describe("tier inputs from review_history", () => {
  const row = (env: TestEnv, reviewer: number, author: number, subject: string, violation = 0) =>
    env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (?, ?, ?, ?, 1, ?, 'lease')")
      .run(reviewer, author, subject, "2026-12-10T00:00:00.000Z", violation);

  it("counts one matched review per subject, however many authors the subject lists", () => {
    const env = makeEnv();
    for (const author of [1, 2, 3, 4, 5]) row(env, 9_500_020, author, "FND-000001");
    row(env, 9_500_020, 1, "FND-000002");
    expect(projectInputs(env.ctx, 9_500_020, env.ctx.now())).toMatchObject({ matched_reviews: 2, match_rate: 1 });
  });

  it("does not count a review of an author the reviewer is linked to", () => {
    const env = makeEnv();
    row(env, 9_500_021, 1, "FND-000001");
    row(env, 9_500_021, 7, "FND-000002", 1); // a recorded independence violation links the reviewer to author 7
    row(env, 9_500_021, 7, "FND-000003");
    expect(projectInputs(env.ctx, 9_500_021, env.ctx.now())).toMatchObject({ matched_reviews: 1, independence_violations: 1 });
  });
});

describe("the human expert review", () => {
  it("needs the badge holder's browser confirmation, not only the review's own front matter", () => {
    const env = makeEnv();
    const ctx = deriveCtx(env.ctx, env.ctx.repo!);
    expect(ctx.humanConfirmed?.("REV-000900", 2)).toBe(false);
    env.ctx.db.prepare("INSERT INTO human_confirmations (review, person, at) VALUES ('REV-000900', 2, '2026-12-10T00:00:00.000Z')").run();
    const fresh = deriveCtx(env.ctx, env.ctx.repo!);
    expect(fresh.humanConfirmed?.("REV-000900", 2)).toBe(true);
    expect(fresh.humanConfirmed?.("REV-000900", 3)).toBe(false);
  });
});

describe("MCP pin references", () => {
  it("wrap a contributor's pin symbol in the untrusted envelope", () => {
    const env = makeEnv();
    const symbol = "free text a record author wrote in the symbol field";
    const entry = {
      id: "FND-000001", kind: "finding", type: "finding", path: null, baseline: null, state: null, severity: null, created: "2026-12-10",
      updated: "2026-12-10", authors: [42], targets: [], links: [], pins: [{ pin: "PIN-R0-spec", path: "SHRINCS.md", symbol }], text: {}, trusted: false, facts: {},
    } as unknown as Entry;
    const pins = full(env.ctx, entry, { boundary: "b0undary", full: true }).pins as { symbol: unknown }[];
    expect(typeof pins[0]!.symbol).toBe("object");
    expect(JSON.stringify(pins[0]!.symbol)).toContain("b0undary");
    const trusted = full(env.ctx, { ...entry, trusted: true }, { boundary: "b0undary", full: true }).pins as { symbol: unknown }[];
    expect(trusted[0]!.symbol).toBe(symbol);
  });
});

describe("shared bounds", () => {
  it("limits /healthz per address through the CDN and never limits the host's own probe", () => {
    const env = makeEnv();
    const viewer = new Headers({ "x-forwarded-for": "203.0.113.9" });
    const allowed = Array.from({ length: 30 }, () => env.healthzAllowed(viewer)).filter(Boolean).length;
    expect(allowed).toBe(20);
    expect(env.healthzAllowed(new Headers({ "x-forwarded-for": "203.0.113.10" }))).toBe(true);
    expect(Array.from({ length: 100 }, () => env.healthzAllowed(new Headers())).every(Boolean)).toBe(true);
  });

  it("WorkBudget lets work through until the burst is spent, then only at its share of the time", () => {
    const b = new WorkBudget();
    const [burst, share] = [10_000, 0.5];
    expect(b.retryAfter(burst, share, 0)).toBe(0);
    b.charge(9_000, burst, share, 0);
    expect(b.retryAfter(burst, share, 0)).toBe(0);
    b.charge(3_000, burst, share, 0); // 2,000 ms over
    expect(b.retryAfter(burst, share, 0)).toBe(5); // 2,001 ms of allowance at 0.5 ms per ms
    expect(b.retryAfter(burst, share, 3_000)).toBe(2);
    expect(b.retryAfter(burst, share, 4_100)).toBe(0);
    expect(b.retryAfter(burst, share, 10_000_000)).toBe(0); // never refills past the burst
    b.charge(10_001, burst, share, 10_000_000);
    expect(b.retryAfter(burst, share, 10_000_000)).toBeGreaterThan(0);
  });
});
