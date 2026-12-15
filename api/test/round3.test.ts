// Round 3 regressions: sign-in start limits (peek), bounded task search, and verifyLease's review subject.
import { describe, expect, it } from "vitest";
import { get, run } from "../src/db.ts";
import { searchOpenTasks } from "../src/issue-map.ts";
import { verifyLease } from "../src/ops.ts";
import { RateLimiter } from "../src/ratelimit.ts";
import { AGENT, makeEnv } from "./helpers.ts";

describe("RateLimiter.peek", () => {
  it("reports whether take would succeed without creating or spending a bucket", () => {
    const l = new RateLimiter();
    expect(l.peek("k", 2, 1 / 3_600_000, 0)).toBe(true);
    expect(l.size).toBe(0);
    l.take("k", 2, 1 / 3_600_000, 0, "r");
    expect(l.peek("k", 2, 1 / 3_600_000, 0)).toBe(true);
    expect(l.peek("k", 2, 1 / 3_600_000, 0)).toBe(true); // peeking twice spends nothing
    l.take("k", 2, 1 / 3_600_000, 0, "r");
    expect(l.peek("k", 2, 1 / 3_600_000, 0)).toBe(false);
    expect(l.size).toBe(1);
  });
});

describe("device sign-in start limits", () => {
  it("requests one address is refused for do not drain the global budget", async () => {
    const env = makeEnv();
    const rates = env.ctx.policy.rates as unknown as Record<string, number>;
    rates.signin_start_per_hour_per_address = 2;
    rates.signin_start_global_per_hour = 5;
    const start = (addr: string) => env.req("POST", "/api/v1/auth/device/start", { key: null, headers: { "x-forwarded-for": addr } });

    const flood: number[] = [];
    for (let i = 0; i < 10; i++) flood.push((await start("198.51.100.1")).status);
    expect(flood.filter((s) => s === 200)).toHaveLength(2);
    expect(flood.filter((s) => s === 429)).toHaveLength(8);

    // 3 of the 5 global tokens are left for everyone else.
    for (const addr of ["198.51.100.2", "198.51.100.3", "198.51.100.4"]) expect((await start(addr)).status).toBe(200);
    expect((await start("198.51.100.5")).status).toBe(429);
  });
});

describe("searchOpenTasks query bound", () => {
  it("a q of 2000 distinct nonsense words returns quickly", () => {
    const env = makeEnv();
    const letters = "bcdfghjklmnpqrstvwxz";
    const words: string[] = [];
    for (let i = 0; words.length < 2000; i++) {
      words.push(letters[i % 20]! + letters[Math.floor(i / 20) % 20]! + letters[Math.floor(i / 400) % 20]!);
    }
    expect(new Set(words).size).toBe(2000);
    searchOpenTasks(env.ctx, { q: "warm" }); // build the static index outside the timing
    const t0 = performance.now();
    searchOpenTasks(env.ctx, { q: words.join(" ") });
    expect(performance.now() - t0).toBeLessThan(300);
  });
});

describe("verifyLease review subject", () => {
  it("returns subject and subject_round for a lease on a synthetic review task", async () => {
    const env = makeEnv();
    await env.signIn(901, "ivan");
    const at = "2026-12-13T00:00:00.000Z";
    // The fixture may already hold the synthetic review task for this subject; seed it only if not.
    run(
      env.ctx.db,
      `INSERT OR IGNORE INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, subject_round, available_at, imported_at)
       VALUES ('TASK-900001', 'finding-review', 'Review FND-000001', 'x', 'general', 'T1', 1, 'review', 'open', 1, 'FND-000001', 1, ?, ?)`,
      at,
      at,
    );
    const task = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject = 'FND-000001' AND subject_round = 1")!.id;
    run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
       VALUES ('LSE-R3', ?, 1, 901, 'finding-review', ?, ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'active', ?)`,
      task,
      JSON.stringify(AGENT),
      at,
      at,
      at,
    );
    const v = verifyLease(env.ctx, { lease: "LSE-R3", holder: "901" });
    expect(v).toMatchObject({ task, subject: "FND-000001", subject_round: 1 });
  });
});
