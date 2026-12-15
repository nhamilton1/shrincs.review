import { describe, expect, it } from "vitest";
import { loadPolicy, type Policy } from "@shrincs/checker";
import { createApp } from "../src/app.ts";
import { setControl } from "../src/controls.ts";
import { defaultConfig } from "../src/context.ts";
import { all, get, openDb, run } from "../src/db.ts";
import { appendAudit } from "../src/audit.ts";
import { refreshAllTiers, refreshTier } from "../src/people.ts";
import { issuableQuestions } from "../src/replenish.ts";
import { AGENT, FakeClock, FakeGitHub, FIXTURE, POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const PROFILE = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };

describe("cyber-guardrail disclosure on lease endpoints", () => {
  it("validates guardrail_encountered and guardrail_note on lease claims, notes, and submissions", async () => {
    const env = makeEnv();
    const token = await env.signIn(750, "guardrail-tester");
    await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE });

    // guardrail_encountered: true without guardrail_note fails with 400 on claim
    const missingNote = await env.req("POST", "/api/v1/leases/claim", {
      token,
      body: {
        task: "TASK-000001",
        agent: { ...AGENT, protocol_version: "0.3.5", guardrail_encountered: true },
      },
    });
    expect(missingNote.status).toBe(400);

    // Over-500-char guardrail_note fails with 400
    const longNote = await env.req("POST", "/api/v1/leases/claim", {
      token,
      body: {
        task: "TASK-000001",
        agent: { ...AGENT, protocol_version: "0.3.5", guardrail_encountered: true, guardrail_note: "x".repeat(501) },
      },
    });
    expect(longNote.status).toBe(400);

    // Claim with optional guardrail fields omitted, then disclose on note and submission!
    const claim = await env.req("POST", "/api/v1/leases/claim", {
      token,
      body: { task: "TASK-000001", agent: { ...AGENT, protocol_version: "0.3.5" } },
    });
    expect(claim.status).toBe(200);
    const leaseId = ((await claim.json()) as { lease: { id: string } }).lease.id;

    const noteRes = await env.req("POST", `/api/v1/leases/${leaseId}/notes`, {
      token,
      body: {
        type: "obstacle",
        content: "Hit safety refusal when testing malformed witness script generator; switched to algebraic check.",
        agent: { guardrail_encountered: true, guardrail_note: "Refused witness fuzz generator; verified algebraically." },
      },
    });
    expect(noteRes.status).toBe(200);
    expect(await noteRes.json()).toMatchObject({
      guardrail_encountered: true,
      guardrail_note: "Refused witness fuzz generator; verified algebraically.",
    });

    const subMissingNote = await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, {
      token,
      body: { pr: 88, agent: { ...AGENT, guardrail_encountered: true } },
    });
    expect(subMissingNote.status).toBe(400);

    const subOk = await env.req("POST", `/api/v1/leases/${leaseId}/submissions`, {
      token,
      body: {
        pr: 88,
        agent: {
          ...AGENT,
          protocol_version: "0.3.5",
          guardrail_encountered: true,
          guardrail_note: "Model refused dynamic fuzz harness execution; proved bound statically.",
        },
      },
    });
    expect(subOk.status).toBe(200);
    expect(await subOk.json()).toMatchObject({
      lease: leaseId,
      pr: 88,
      guardrail_encountered: true,
      guardrail_note: "Model refused dynamic fuzz harness execution; proved bound statically.",
    });
  });
});

describe("API event-loop unfreeze & startup rollback protections", () => {
  it("issuableQuestions() over 2,000 open lead-research rows runs in <50ms with exact liveState & answerOf semantics", () => {
    const policy = structuredClone(loadPolicy(REAL_ROOT)) as Policy;
    const env = makeEnv({ policy });
    const insertTask = env.ctx.db.prepare(
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, available_at, imported_at)
       VALUES (?, 'lead-research', 'q', 's', 1, 'general', 'T1', 2, 50, 'by-outcome', 'open', 1, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    );
    const beforeCount = issuableQuestions(env.ctx);
    for (let i = 1; i <= 2000; i++) {
      const id = `TASK-${String(100_000 + i).padStart(6, "0")}`;
      const subj = i === 2000 ? "SPC-a#sourcing" : `ASK-${i}#question`;
      insertTask.run(id, subj);
    }
    // Exclude 1 by full slots (2 active leases), 1 by pending open PR submission, 1 by task pause.
    run(env.ctx.db, "INSERT INTO people (id, login, created_at, tier, updated_at) VALUES (801, 'p1', '2020-01-01T00:00:00Z', 'T1', '2026-12-10T00:00:00Z')");
    run(env.ctx.db, "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES ('LSE-900001', 'TASK-100001', 1, 801, 'lead-research', '{}', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z', 'active', '2026-12-10T00:00:00Z')");
    run(env.ctx.db, "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES ('LSE-900002', 'TASK-100001', 2, 801, 'lead-research', '{}', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z', 'active', '2026-12-10T00:00:00Z')");
    run(env.ctx.db, "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES ('LSE-900003', 'TASK-100002', 1, 801, 'lead-research', '{}', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z', 'fulfilled', '2026-12-10T00:00:00Z')");
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (901, 801, 'open', 'LSE-900003', '2026-12-10T00:00:00Z')");
    setControl(env.ctx, "pause:task:TASK-100003", { paused: true }, "test", "u1");

    const t0 = performance.now();
    const count = issuableQuestions(env.ctx);
    const elapsedMs = performance.now() - t0;

    // 2000 inserted minus 1 sourcing (2000), minus 1 full (100001), minus 1 pending PR (100002), minus 1 paused (100003) = 1996 + beforeCount.
    expect(count).toBe(1996 + beforeCount);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("refreshAllTiers() over 600 people runs in <50ms and matches individual refreshTier() results", () => {
    const env = makeEnv();
    const insertPerson = env.ctx.db.prepare(
      "INSERT INTO people (id, login, created_at, tier, tier_inputs, updated_at) VALUES (?, ?, '2022-01-01T00:00:00Z', 'T1', ?, '2026-12-10T00:00:00Z')",
    );
    const insertLedger = env.ctx.db.prepare(
      "INSERT INTO ledger (person, centipoints, event, subject, policy_version, at) VALUES (?, ?, ?, ?, 'points-1', ?)",
    );
    const baseInputs = JSON.stringify({ account_age_days: 400, public_contributions: 15 });
    for (let i = 1; i <= 600; i++) {
      const pid = 10_000 + i;
      insertPerson.run(pid, `user_${i}`, baseInputs);
      if (i % 20 === 0) {
        for (let d = 1; d <= 12; d++) {
          insertLedger.run(pid, 1000, "finding_accepted", `FND-${i}-${d}`, `2026-11-${String((d % 9) + 10)}T12:00:00Z`);
        }
      }
    }

    const t0 = performance.now();
    refreshAllTiers(env.ctx, "perf-1");
    const firstMs = performance.now() - t0;
    expect(firstMs).toBeLessThan(100);

    // Second pass (unchanged rows skipped!) runs even faster.
    const t1 = performance.now();
    refreshAllTiers(env.ctx, "perf-2");
    const secondMs = performance.now() - t1;
    expect(secondMs).toBeLessThan(50);

    for (const sample of [10_001, 10_020, 10_040, 10_599]) {
      const bulkTier = get<{ tier: string; tier_inputs: string }>(env.ctx.db, "SELECT tier, tier_inputs FROM people WHERE id = ?", sample)!;
      const single = refreshTier(env.ctx, sample, undefined, "verify");
      expect(bulkTier.tier).toBe(single.tier);
    }
  });

  it("createApp skips startup settleLedger when bootSha was already superseded by a newer content.sync", () => {
    const db = openDb(":memory:");
    const clock = new FakeClock();
    const gh = new FakeGitHub();
    const secrets = { internalHmacKey: "h", addressHashKey: "a", botRequestKey: "b" };
    // Simulate a DB that already synced from SHA_OLD -> SHA_NEW and posted credit on a finding present only in SHA_NEW.
    const SHA_OLD = "a".repeat(40);
    const SHA_NEW = "b".repeat(40);
    const first = createApp({ db, clock, github: gh, repoRoot: FIXTURE, config: defaultConfig(), secrets, policy: POLICY, bootSha: SHA_NEW });
    run(db, "INSERT INTO people (id, login, created_at, tier, updated_at) VALUES (901, 'credited', '2021-01-01T00:00:00Z', 'T1', '2026-12-10T00:00:00Z')");
    run(db, "INSERT INTO ledger (person, centipoints, event, subject, policy_version, at) VALUES (901, 100, 'finding_accepted', 'FND-999999', 'points-1', '2026-12-14T15:30:00Z')");
    appendAudit(db, {
      at: "2026-12-14T15:30:00Z",
      actor: "system:content-sync",
      op: "content.sync",
      object: SHA_NEW,
      prior_state: SHA_OLD,
      new_state: "imported",
      request_id: "content-sync",
    });
    void first;

    // Now simulate restarting with bootSha = SHA_OLD (e.g. missing state.json before ContentSync catches up):
    // startup import must NOT post any reversal rows!
    createApp({ db, clock, github: gh, repoRoot: FIXTURE, config: defaultConfig(), secrets, policy: POLICY, bootSha: SHA_OLD });
    const reversals = all(db, "SELECT * FROM ledger WHERE event = 'reversal'");
    expect(reversals).toEqual([]);
    db.close();
  });

  it("createApp skips startup settleLedger when contentSync is configured so initial sync runs first", () => {
    const db = openDb(":memory:");
    const clock = new FakeClock();
    const gh = new FakeGitHub();
    const secrets = { internalHmacKey: "h", addressHashKey: "a", botRequestKey: "b" };
    createApp({
      db,
      clock,
      github: gh,
      repoRoot: FIXTURE,
      config: defaultConfig(),
      secrets,
      policy: POLICY,
      contentSync: { trigger: (sha) => ({ scheduled: true, sha: sha ?? null }) },
    });
    expect(all(db, "SELECT * FROM ledger")).toEqual([]);
    db.close();
  });
});
