// Throughput profiles (ADR 0020): per-person capacity, audited apply/expiry, and no effect on anything but throughput.
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultContext, deriveAll, loadRepo, type Tier } from "@shrincs/checker";
import { all } from "../src/db.ts";
import { reviewDebt } from "../src/leases.ts";
import { effectiveTier, limits, probation, publicPerson, refreshTier, requirePerson } from "../src/people.ts";
import { consumeQuota } from "../src/ops.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { AGENT, MIN, POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const capability = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };

function grant(id: number, over: Record<string, unknown> = {}) {
  return { id, login: `u${id}`, profile: "partner", reason: "test partner", granted_by: "Rob1Ham", granted_at: "2026-12-01", expires: "2027-01-01", ...over };
}

function setTier(env: TestEnv, id: number, tier: string): void {
  // Tiers outside the computed rule come only from governance/exceptions.yaml (ADR 0019).
  const list = env.ctx.governance.exceptions.filter((e) => e.id !== id);
  list.push({ id, login: `u${id}`, tier: tier as Tier, reason: "test", issue: 1, granted_by: "u1", granted_at: "2000-01-01", expires: "2999-01-01" });
  env.ctx.governance.exceptions = list;
  refreshTier(env.ctx, id);
}

async function contributor(env: TestEnv, id: number, login: string, body: unknown = capability): Promise<string> {
  const t = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body })).status).toBe(200);
  return t;
}

/** Mutations until the first 429, up to `max`. Unknown lease IDs fail inside the handler after the rate limit. */
async function mutationsUntilLimited(env: TestEnv, token: string, max: number, address = "203.0.113.7"): Promise<number> {
  for (let i = 0; i < max; i++) {
    const r = await env.req("POST", "/api/v1/leases/LSE-999999/heartbeat", { token, body: {}, headers: { "x-forwarded-for": address } });
    if (r.status === 429) return i;
  }
  return max;
}

const partner = POLICY.throughput.profiles.partner!;

describe("throughput profiles: limits", () => {
  it("raises open_prs, submissions_per_day and the API limits for the person, and shows name + expiry", async () => {
    const env = makeEnv();
    const pat = await env.signIn(500, "pat");
    await env.signIn(501, "dee");
    env.ctx.governance.throughput = [grant(500)];
    const p = requirePerson(env.ctx, 500);
    const d = requirePerson(env.ctx, 501);
    const lp = limits(env.ctx, p);
    expect(lp.open_prs).toBe(partner.open_prs);
    expect(lp.submissions_per_day).toBe(partner.submissions_per_day);
    expect(lp.throughput.profile).toEqual({ name: "partner", expires: "2027-01-01", source: "governance" });
    expect(lp.throughput.limits.contributor_mutations_per_minute).toBe(partner.contributor_mutations_per_minute);
    const ld = limits(env.ctx, d);
    expect(ld.open_prs).toBe(POLICY.tiers.tiers.T1!.open_prs);
    expect(ld.throughput.profile).toBeNull();
    expect(publicPerson(env.ctx, p).throughput).toMatchObject({ profile: "partner", expires: "2027-01-01" });
    expect(publicPerson(env.ctx, d).throughput).toBeNull();
    // the API person object (snapshot people[]) and /me carry it
    expect(buildSnapshot(env.ctx).people.find((x) => x.id === 500)?.throughput).toMatchObject({ profile: "partner", expires: "2027-01-01", source: "governance" });
    const me = (await (await env.req("GET", "/api/v1/me", { token: pat })).json()) as Record<string, any>;
    expect(me.limits.throughput.profile.name).toBe("partner");
  });

  it("has no effect at T0 (never grants eligibility) and never lowers a limit", async () => {
    const env = makeEnv();
    await env.signIn(502, "newbie", { ageDays: 10, contributions: 0 });
    env.ctx.governance.throughput = [grant(502)];
    const p = requirePerson(env.ctx, 502);
    expect(p.tier).toBe("T0");
    const l = limits(env.ctx, p);
    expect(l.throughput.profile).toBeNull();
    expect(l.open_prs).toBe(0);
    expect(l.submissions_per_day).toBe(0);
    // M has unlimited submissions; a profile must not turn null (unlimited) into a number
    env.ctx.policy = { ...env.ctx.policy, throughput: { version: "t", profiles: { low: { open_prs: 1, submissions_per_day: 1, next_task_min_interval_seconds: 999 } } } };
    env.ctx.governance.throughput = [grant(503, { profile: "low" })];
    await env.signIn(503, "low");
    const low = limits(env.ctx, requirePerson(env.ctx, 503));
    expect(low.open_prs).toBe(POLICY.tiers.tiers.T1!.open_prs);
    expect(low.throughput.limits.next_task_min_interval_seconds).toBe(POLICY.rates.next_task_min_interval_seconds);
  });

  it("authenticated mutation buckets are per person: a partner's higher limit does not help others on the same address", async () => {
    const env = makeEnv();
    const pat = await env.signIn(510, "pat");
    const dee = await env.signIn(511, "dee");
    env.ctx.governance.throughput = [grant(510)];
    const base = Number(POLICY.rates.contributor_mutations_per_minute);
    const high = partner.contributor_mutations_per_minute!;
    expect(high).toBeGreaterThan(base);
    expect(await mutationsUntilLimited(env, dee, base + 5)).toBe(base);
    expect(await mutationsUntilLimited(env, pat, high + 5)).toBe(high); // same address, own bucket
    // a person's bucket follows the person across addresses
    expect(await mutationsUntilLimited(env, dee, 3, "198.51.100.9")).toBe(0);
  });

  it("unauthenticated per-address limits are unchanged for a partner", async () => {
    const env = makeEnv();
    const pat = await env.signIn(520, "pat");
    env.ctx.governance.throughput = [grant(520)];
    const burst = Number(POLICY.rates.public_burst);
    let ok = 0;
    for (let i = 0; i < burst + 5; i++) {
      const r = await env.req("GET", `/api/v1/tasks?x=${i}`, { token: pat, headers: { "x-forwarded-for": "192.0.2.50" } });
      if (r.status === 429) break;
      ok++;
    }
    expect(ok).toBe(burst);
  });

  it("next-task interval and heartbeat gap shorten with a profile", async () => {
    const env = makeEnv();
    env.clock.advance(16 * MIN);
    const pat = await contributor(env, 530, "pat");
    const dee = await contributor(env, 531, "dee");
    const hbp = await contributor(env, 532, "hbp");
    env.ctx.governance.throughput = [grant(530), grant(532)];
    const next = (t: string) => env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } });
    expect((await next(pat)).status).not.toBe(429);
    expect((await next(dee)).status).not.toBe(429);
    env.clock.advance((partner.next_task_min_interval_seconds! + 1) * 1000);
    expect((await next(pat)).status).not.toBe(429);
    expect((await next(dee)).status).toBe(429);
    // heartbeat: partner may beat every heartbeat_min_interval_seconds
    const claim = (await (await env.req("POST", "/api/v1/leases/claim", { token: hbp, body: { agent: AGENT, task: "unsolicited-finding" } })).json()) as Record<string, any>;
    const id = claim.lease.id as string;
    const hb = (seq: number) => env.req("POST", `/api/v1/leases/${id}/heartbeat`, { token: hbp, body: { seq } });
    expect((await hb(1)).status).toBe(200);
    env.clock.advance((partner.heartbeat_min_interval_seconds! + 1) * 1000);
    expect((await hb(2)).status).toBe(200);
    env.clock.advance(30_000);
    expect((await hb(3)).status).toBe(429);
  });

  const partnerQuota = partner.job_quota_per_day!;
  it.each([[2, partnerQuota], [partnerQuota + 1, partnerQuota + 1]])("runner quota never drops below the host default of %i", (hostQuota, expectedPartnerQuota) => {
    const env = makeEnv({ config: { jobQuotaPerDay: hostQuota } });
    for (const id of [540, 541]) env.ctx.db.prepare("INSERT INTO people (id, login, created_at, tier, updated_at) VALUES (?, ?, '2020-01-01', 'T1', '2026-12-10')").run(id, `u${id}`);
    env.ctx.governance.throughput = [grant(540)];
    const run = (person: number) => {
      let n = 0;
      for (let i = 0; i <= expectedPartnerQuota; i++) {
        if (!consumeQuota(env.ctx, { job_id: `j-${person}-${i}`, person }, `r${i}`).allowed) break;
        n++;
      }
      return n;
    };
    expect(run(541)).toBe(hostQuota);
    expect(run(540)).toBe(expectedPartnerQuota);
  });
});

describe("throughput profiles: expiry and audit", () => {
  it("expires at read time, falls back to defaults, and audits apply and expiry once each", async () => {
    const env = makeEnv();
    await env.signIn(550, "pat");
    env.ctx.governance.throughput = [grant(550, { expires: "2026-12-12" })];
    const p = requirePerson(env.ctx, 550);
    expect(limits(env.ctx, p).throughput.profile?.name).toBe("partner");
    limits(env.ctx, p);
    env.clock.advance(2 * 24 * 60 * MIN); // 2026-12-12T12:00Z: expired
    const after = limits(env.ctx, p);
    expect(after.throughput.profile).toBeNull();
    expect(after.open_prs).toBe(POLICY.tiers.tiers.T1!.open_prs);
    limits(env.ctx, p);
    publicPerson(env.ctx, p);
    const rows = all<{ op: string; prior_state: string; new_state: string; object: string }>(env.ctx.db, "SELECT op, prior_state, new_state, object FROM audit WHERE op LIKE 'throughput.%' ORDER BY seq");
    expect(rows).toEqual([
      { op: "throughput.apply", prior_state: "default", new_state: "partner until 2026-12-12", object: "u550" },
      { op: "throughput.expire", prior_state: "partner until 2026-12-12", new_state: "default", object: "u550" },
    ]);
  });

  it("a grant not yet started has no effect", async () => {
    const env = makeEnv();
    await env.signIn(551, "pat");
    env.ctx.governance.throughput = [grant(551, { granted_at: "2026-12-20", expires: "2027-01-20" })];
    expect(limits(env.ctx, requirePerson(env.ctx, 551)).throughput.profile).toBeNull();
  });

  it("maintainer emergency control: at most 7 days, audited, expires", async () => {
    const env = makeEnv();
    await env.signIn(552, "pat");
    const { control } = await import("../src/ops.ts");
    expect(() => control(env.ctx, 1, { action: "throughput", person: 552, profile: "partner", days: 8, reason: "burst" }, "r1")).toThrow(/days/);
    expect(() => control(env.ctx, 1, { action: "throughput", person: 552, profile: "nope", days: 3, reason: "burst" }, "r2")).toThrow(/profile/);
    control(env.ctx, 1, { action: "throughput", person: 552, profile: "partner", days: 3, reason: "burst" }, "r3");
    const p = requirePerson(env.ctx, 552);
    expect(limits(env.ctx, p).throughput.profile).toMatchObject({ name: "partner", source: "control" });
    env.clock.advance(3 * 24 * 60 * MIN + MIN);
    expect(limits(env.ctx, p).throughput.profile).toBeNull();
    limits(env.ctx, p);
    const ops = all<{ op: string }>(env.ctx.db, "SELECT op FROM audit WHERE object = 'u552' AND (op LIKE 'throughput.%' OR op = 'control.throughput') ORDER BY seq").map((r) => r.op);
    expect(ops).toEqual(["control.throughput", "throughput.expire"]);
  });
});

describe("throughput profiles never change anything but throughput", () => {
  /** One scenario: eligibility, independence exclusions, conflicts, tier gating, lease caps, review debt, probation. */
  async function scenario(withProfile: boolean): Promise<unknown[]> {
    const env = makeEnv();
    const ids = [9001, 300, 301, 666, 220, 222];
    if (withProfile) env.ctx.governance.throughput = ids.map((id) => grant(id));
    env.clock.advance(16 * MIN);
    const out: unknown[] = [];
    const finder = await contributor(env, 9001, "finder", capability);
    setTier(env, 9001, "T2");
    const colleague = await contributor(env, 300, "colleague", capability);
    setTier(env, 300, "T2");
    const reviewer = await contributor(env, 301, "rev");
    setTier(env, 301, "T2");
    const next = async (t: string) => {
      const j = (await (await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } })).json()) as Record<string, any>;
      return j.task ? { kind: j.task.kind, id: j.task.id } : { error: j.error, reason: j.reason };
    };
    out.push(await next(finder), await next(colleague), await next(reviewer));
    const author = await contributor(env, 666, "author");
    out.push(await (await env.req("POST", "/api/v1/leases/claim", { token: author, body: { agent: AGENT, task: "TASK-000001" } })).json());
    const t1 = await contributor(env, 220, "d");
    const claim = async (t: string, task: string) => {
      const j = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task } })).json()) as Record<string, any>;
      return j.lease ? { kind: j.lease.kind, task: j.lease.task } : { error: j.error, reason: j.reason };
    };
    out.push(await claim(t1, "TASK-000003")); // tier-gated
    const c = await contributor(env, 222, "e");
    out.push(await claim(c, "TASK-000001"), await claim(c, "unsolicited-finding"), await claim(c, "TASK-000002")); // T1 lease cap
    for (const id of ids) {
      const p = requirePerson(env.ctx, id);
      const { throughput: _t, open_prs: _o, submissions_per_day: _s, ...rest } = limits(env.ctx, p);
      out.push({ id, tier: p.tier, effective: effectiveTier(env.ctx, p), probation: probation(env.ctx, p), debt: reviewDebt(env.ctx, p), rest });
    }
    return out;
  }

  it("same people with and without a profile: identical eligibility, review assignment, exclusions and caps", async () => {
    const a = await scenario(false);
    const b = await scenario(true);
    expect(b).toEqual(a);
    expect(JSON.stringify(a)).toContain("finding-review"); // the scenario does exercise review assignment
    expect(JSON.stringify(a)).toContain("not-eligible");
  });

  it("identical points and derived outcomes (quorum, independence) with every author on a profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "throughput-"));
    cpSync(CONTENT, dir, { recursive: true });
    const plain = makeEnv({ root: CONTENT });
    const repo = loadRepo(CONTENT);
    const everyone = new Set<number>();
    for (const b of repo.findings) {
      for (const id of b.finding.data.authors ?? []) everyone.add(id);
      for (const r of b.reviews) for (const id of r.data.authors ?? []) everyone.add(id);
    }
    expect(everyone.size).toBeGreaterThan(0);
    const lines = [...everyone].map((id) => `  - { id: ${id}, profile: partner, reason: test, granted_by: Rob1Ham, granted_at: "2026-12-01", expires: "2027-01-01" }`);
    writeFileSync(join(dir, "governance", "throughput.yaml"), `throughput:\n${lines.join("\n")}\n`);
    const profiled = makeEnv({ root: dir });
    expect(profiled.ctx.governance.throughput?.length).toBe(everyone.size);
    const ledger = (e: TestEnv) => all(e.ctx.db, "SELECT person, event, subject, centipoints FROM ledger ORDER BY seq");
    expect(ledger(profiled)).toEqual(ledger(plain));
    expect(ledger(plain).length).toBeGreaterThan(0);
    const repo2 = loadRepo(dir);
    expect(deriveAll(repo2, defaultContext(POLICY, repo2))).toEqual(deriveAll(repo, defaultContext(POLICY, repo)));
  });
});
