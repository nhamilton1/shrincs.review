// ADR 0019: sign-in result (tier, eligible, tier_source, missing_requirements, recheck_after, next_action),
// eligibility exceptions from governance/exceptions.yaml, and the capability-only profile.
import { describe, expect, it } from "vitest";
import { all } from "../src/db.ts";
import { sweep } from "../src/leases.ts";
import { importRepo } from "../src/tasks.ts";
import { DAY, HOUR } from "../src/util.ts";
import { POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const EXCEPTION_URL = "https://github.com/shrincsnet/shrincs.review/issues/new?template=eligibility-exception.yml";

async function poll(env: TestEnv, id: number, login: string, o: { ageDays?: number; contributions?: number } = {}): Promise<Record<string, any>> {
  env.gh.next = env.gh.addUser(id, login, o);
  const s = (await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json()) as { poll_token: string };
  const r = (await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json()) as Record<string, any>;
  env.gh.next = null;
  return r;
}

const me = async (env: TestEnv, token: string) => (await (await env.req("GET", "/api/v1/me", { token })).json()) as Record<string, any>;
const requireInputs = (env: TestEnv, id: number) => JSON.parse(all<{ tier_inputs: string }>(env.ctx.db, "SELECT tier_inputs FROM people WHERE id = ?", id)[0]!.tier_inputs) as Record<string, unknown>;
const audits = (env: TestEnv, object: string) =>
  all<{ op: string; prior_state: string | null; new_state: string | null }>(env.ctx.db, "SELECT op, prior_state, new_state FROM audit WHERE object = ? AND op LIKE 'person.tier-exception.%' ORDER BY seq", object);

describe("sign-in standing (ADR 0019)", () => {
  it("T0 observer: missing requirements, request-exception next action, same fields on /me", async () => {
    const env = makeEnv();
    const r = await poll(env, 7001, "newbie", { ageDays: 10, contributions: 1 });
    expect(r.status).toBe("ok");
    expect(r).toMatchObject({
      tier: "T0", eligible: false, tier_source: "computed", recheck_after: null,
      next_action: { code: "request-exception", url: EXCEPTION_URL, questions_url: "https://shrincs.review/questions/" },
      person: { login: "newbie" },
    });
    // tiers-3 (owner decision 2026-12-12): only the account age is in force; the contribution rule is never listed.
    expect(r.missing_requirements).toEqual([{ requirement: "account_age_days", current: 10, required: 90 }]);
    const m = await me(env, r.access_token);
    for (const k of ["tier", "eligible", "tier_source", "missing_requirements", "recheck_after", "next_action"]) expect(m[k]).toEqual(r[k]);
    expect(m).not.toHaveProperty("employers");
    expect(m).not.toHaveProperty("funders");
    expect(m).not.toHaveProperty("shrincs_author_ties");
  });

  it("lists only the unmet requirement", async () => {
    const env = makeEnv();
    const r = await poll(env, 7002, "young", { ageDays: 30, contributions: 12 });
    expect(r.missing_requirements).toEqual([{ requirement: "account_age_days", current: 30, required: 90 }]);
  });

  it("account age is the only gate: an old account with no public contributions is eligible (tiers-3, kept by tiers-7)", async () => {
    const env = makeEnv();
    expect(POLICY.tiers.version).toBe("tiers-7");
    expect(POLICY.tiers.entry_bar).toMatchObject({ account_age_days: 90 });
    const r = await poll(env, 7030, "quiet", { ageDays: 4000, contributions: 0 });
    expect(r).toMatchObject({ tier: "T1", eligible: true, tier_source: "computed", missing_requirements: [] });
    // The counts are still collected and shown, as information.
    expect(requireInputs(env, 7030)).toMatchObject({ account_age_days: 4000, contributions: 0, distinct_months: 0, window_days: 365, entry_bar_met: true });
    const edge = await poll(env, 7031, "edge", { ageDays: 90, contributions: 0 });
    expect(edge).toMatchObject({ tier: "T1", eligible: true });
    const young = await poll(env, 7032, "young2", { ageDays: 89, contributions: 500 });
    expect(young).toMatchObject({ tier: "T0", eligible: false });
    expect(young.missing_requirements).toEqual([{ requirement: "account_age_days", current: 89, required: 90 }]);
  });

  it("requirements absent from the policy are not in force either; ones put back in force gate and are listed", async () => {
    const absent = structuredClone(POLICY);
    absent.tiers.entry_bar = { account_age_days: 90 };
    const env = makeEnv({ policy: absent });
    expect(await poll(env, 7040, "old", { ageDays: 400, contributions: 0 })).toMatchObject({ tier: "T1", missing_requirements: [] });
    const r = await poll(env, 7041, "new", { ageDays: 10, contributions: 0 });
    expect(r.missing_requirements).toEqual([{ requirement: "account_age_days", current: 10, required: 90 }]);

    const strict = structuredClone(POLICY);
    strict.tiers.entry_bar = { account_age_days: 90, min_contributions: 5, min_distinct_months: 2, window_days: [60, 365] };
    const env2 = makeEnv({ policy: strict });
    const s = await poll(env2, 7042, "quiet", { ageDays: 400, contributions: 1 });
    expect(s).toMatchObject({ tier: "T0", eligible: false });
    expect(s.missing_requirements).toEqual([
      { requirement: "min_contributions", current: 1, required: 5 },
      { requirement: "min_distinct_months", current: 1, required: 2 },
    ]);
  });

  it("people held at T0 by the old contribution rule are lifted on the next import, without a new sign-in", async () => {
    const strict = structuredClone(POLICY);
    strict.tiers.entry_bar = { account_age_days: 90, min_contributions: 5, min_distinct_months: 2, window_days: [60, 365] };
    const env = makeEnv({ policy: strict });
    const old = await poll(env, 7050, "decade", { ageDays: 4000, contributions: 1 });
    const young = await poll(env, 7051, "fresh", { ageDays: 80, contributions: 1 });
    expect([old.tier, young.tier]).toEqual(["T0", "T0"]);
    env.ctx.policy = POLICY; // content sync brings tiers-3 (ADR 0031)
    importRepo(env.ctx, "test");
    expect(await me(env, old.access_token)).toMatchObject({ tier: "T1", eligible: true, tier_source: "computed", missing_requirements: [] });
    expect(all<{ reason: string; prior_state: string; new_state: string }>(env.ctx.db, "SELECT reason, prior_state, new_state FROM audit WHERE object = 'u7050' AND op = 'person.tier' ORDER BY seq DESC LIMIT 1"))
      .toEqual([{ reason: "import", prior_state: "T0", new_state: "T1" }]);
    const y = await me(env, young.access_token);
    expect(y).toMatchObject({ tier: "T0", eligible: false });
    expect(y.missing_requirements).toEqual([{ requirement: "account_age_days", current: 80, required: 90 }]);
    // The young account reaches 90 days: the next import lifts it from the stored GitHub creation date.
    env.clock.advance(10 * DAY);
    importRepo(env.ctx, "test");
    expect(requireInputs(env, 7051)).toMatchObject({ account_age_days: 90, entry_bar_met: true });
    expect(all<{ tier: string }>(env.ctx.db, "SELECT tier FROM people WHERE id = 7051")).toEqual([{ tier: "T1" }]);
  });

  it("recheck_after stays null until recheck_per_day is exhausted, then returns next UTC midnight (#37442)", async () => {
    const env = makeEnv();
    const limit = Number(POLICY.tiers.recheck_per_day);
    expect(limit).toBe(10);
    const r = await poll(env, 7003, "waiting", { ageDays: 10, contributions: 1 });
    for (let i = 1; i < limit; i++) {
      const rc = (await (await env.req("POST", "/api/v1/auth/recheck-tier", { token: r.access_token })).json()) as Record<string, any>;
      expect(rc).toMatchObject({ tier: "T0", eligible: false, recheck_after: null });
    }
    expect((await me(env, r.access_token)).recheck_after).toBeNull();
    const last = (await (await env.req("POST", "/api/v1/auth/recheck-tier", { token: r.access_token })).json()) as Record<string, any>;
    expect(last).toMatchObject({ tier: "T0", eligible: false, recheck_after: "2026-12-11T00:00:00.000Z" });
    expect((await me(env, r.access_token)).recheck_after).toBe("2026-12-11T00:00:00.000Z");
    env.clock.advance(13 * HOUR);
    expect((await me(env, r.access_token)).recheck_after).toBeNull();
  });

  it("eligible: first-task points at a graph-curation task page without taking a lease", async () => {
    const env = makeEnv();
    const r = await poll(env, 7004, "ready");
    expect(r).toMatchObject({ tier: "T1", eligible: true, tier_source: "computed", missing_requirements: [] });
    expect(r.next_action).toEqual({ code: "first-task", url: "https://shrincs.review/node/TASK-000002/", task: "TASK-000002", kind: "graph-curation" });
    expect(all(env.ctx.db, "SELECT id FROM leases WHERE holder = 7004")).toEqual([]);
    expect((await me(env, r.access_token)).next_action.code).toBe("first-task");
  });

  it("eligible with nothing to lease: next-task points at the board", async () => {
    const env = makeEnv();
    env.ctx.db.prepare("UPDATE tasks SET base_state = 'paused'").run();
    const r = await poll(env, 7005, "idle");
    expect(r.next_action).toEqual({ code: "next-task", url: "https://shrincs.review/board/" });
  });

  it("pending and expired poll statuses are unchanged", async () => {
    const env = makeEnv();
    const s = (await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json()) as { poll_token: string };
    expect(await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json()).toEqual({ status: "pending", interval: 5 });
    env.clock.advance(901_000);
    expect(await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json()).toEqual({ status: "expired" });
  });

  it("maintainers report tier_source maintainer", async () => {
    const env = makeEnv();
    const id = env.ctx.governance.maintainers[0]?.id ?? 5;
    if (!env.ctx.governance.maintainers.length) env.ctx.governance.maintainers.push({ id, login: "m", since: "2026-12-01", reason: "r", granted_by: "o" });
    const r = await poll(env, id, "maint", { ageDays: 10, contributions: 0 });
    expect(r).toMatchObject({ eligible: true, tier_source: "maintainer", missing_requirements: [] });
  });
});

describe("eligibility exceptions (governance/exceptions.yaml)", () => {
  const grant = (env: TestEnv, id: number, expires: string) => {
    env.ctx.governance.exceptions = [{ id, login: "excepted", tier: "T1", reason: "known reviewer", issue: 12, granted_by: "Rob1Ham", granted_at: "2026-12-01", expires }];
  };

  it("applies at sign-in, shows tier by exception, audits apply and expiry, falls back to the computed tier", async () => {
    const env = makeEnv();
    grant(env, 7010, "2026-12-11");
    const r = await poll(env, 7010, "excepted", { ageDays: 10, contributions: 1 });
    expect(r).toMatchObject({ tier: "T1", eligible: true, tier_source: "exception", missing_requirements: [] });
    expect((await me(env, r.access_token)).exception).toEqual({ tier: "T1", issue: 12, expires: "2026-12-11" });
    expect(audits(env, "u7010")).toEqual([{ op: "person.tier-exception.applied", prior_state: null, new_state: "T1" }]);
    // The public person object (snapshot) says so too.
    const snap = (await (await env.req("GET", "/api/v1/snapshot")).json()) as { people?: { id: number; tier_source?: string; exception?: unknown }[] };
    if (snap.people) expect(snap.people.find((p) => p.id === 7010)).toMatchObject({ tier_source: "exception", exception: { issue: 12 } });

    env.clock.advance(13 * HOUR); // 2026-12-11T01:00Z: expired
    const after = await me(env, r.access_token);
    expect(after).toMatchObject({ tier: "T0", eligible: false, tier_source: "computed", exception: null, next_action: { code: "request-exception" } });
    expect(audits(env, "u7010").map((a) => a.op)).toEqual(["person.tier-exception.applied", "person.tier-exception.expired"]);
    // No repeat entries once settled.
    await me(env, r.access_token);
    expect(audits(env, "u7010")).toHaveLength(2);
  });

  it("applies a newly granted exception on the next request, without a new sign-in", async () => {
    const env = makeEnv();
    const r = await poll(env, 7011, "later", { ageDays: 10, contributions: 1 });
    expect(r.tier).toBe("T0");
    grant(env, 7011, "2027-03-01");
    expect(await me(env, r.access_token)).toMatchObject({ tier: "T1", tier_source: "exception" });
    expect(audits(env, "u7011").map((a) => a.op)).toEqual(["person.tier-exception.applied"]);
  });
});

describe("eligibility exceptions expire without GET /me (review fix)", () => {
  const grant = (env: TestEnv, id: number, expires: string) => {
    env.ctx.governance.exceptions = [{ id, login: "x", tier: "T1", reason: "r", issue: 12, granted_by: "Rob1Ham", granted_at: "2026-12-01", expires }];
  };
  const tierOf = (env: TestEnv, id: number) => all<{ tier: string }>(env.ctx.db, "SELECT tier FROM people WHERE id = ?", id)[0]?.tier;

  it("on any authenticated call", async () => {
    const env = makeEnv();
    grant(env, 7020, "2026-12-11");
    const r = await poll(env, 7020, "x", { ageDays: 10, contributions: 1 });
    expect(tierOf(env, 7020)).toBe("T1");
    env.clock.advance(13 * HOUR);
    await env.req("GET", "/api/v1/me/attention", { token: r.access_token });
    expect(tierOf(env, 7020)).toBe("T0");
    expect(audits(env, "u7020").map((a) => a.op)).toEqual(["person.tier-exception.applied", "person.tier-exception.expired"]);
  });

  it("on the timer sweep, for a person who makes no calls", async () => {
    const env = makeEnv();
    grant(env, 7021, "2026-12-11");
    await poll(env, 7021, "x", { ageDays: 10, contributions: 1 });
    env.clock.advance(13 * HOUR);
    sweep(env.ctx);
    expect(tierOf(env, 7021)).toBe("T0");
    sweep(env.ctx);
    expect(audits(env, "u7021").map((a) => a.op)).toEqual(["person.tier-exception.applied", "person.tier-exception.expired"]);
  });
});

describe("capability-only profile", () => {
  it("rejects employer, funder and author-tie fields and stores capability", async () => {
    const env = makeEnv();
    const t = await env.signIn(7020, "prof");
    const bad = await env.req("PUT", "/api/v1/me/profile", { token: t, body: { employers: [], capability: { tracks: [], tools: [] } } });
    expect(bad.status).toBe(400);
    const ok = await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["writing"], tools: [], time_budget_minutes: 60, languages: ["en"] } } });
    expect(await ok.json()).toEqual({ capability: { tracks: ["writing"], tools: [], time_budget_minutes: 60, languages: ["en"] } });
  });

  it("the v4 migration drops the self-declaration columns", () => {
    const env = makeEnv();
    const cols = all<{ name: string }>(env.ctx.db, "PRAGMA table_info(people)").map((c) => c.name);
    for (const c of ["employers", "funders", "author_ties", "profile_declared"]) expect(cols).not.toContain(c);
  });
});
