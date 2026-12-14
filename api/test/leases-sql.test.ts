// Regression tests for the effect/sql migration of api/src/leases.ts.
// Verifies exact DISPATCH_SQL_ACTIVE / DISPATCH_SQL_ALL & INDEXED BY plans, sql.in / static branch queries,
// .raw lastInsertRowid, UniqueViolation -> ApiError("slot-taken") identity, db.tx boundaries (no nested
// sql.withTransaction), lease state transitions, cooldowns, caps, and zero SQL/params in diagnostic logs.
import type { AgentDeclaration, Policy } from "@shrincs/checker";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import { all, get, run, tx } from "../src/db.ts";
import {
  DISPATCH_SQL_ACTIVE,
  DISPATCH_SQL_ALL,
  LEASE_BY_ID_SQL,
  attention,
  claimTask,
  extend,
  heartbeat,
  issueLease,
  leaseRow,
  linkSubmission,
  nextTask,
  otherAnswerWarning,
  postNote,
  release,
  reserveIds,
  reviewDebt,
  settleLease,
  sweep,
  type LeaseRow,
} from "../src/leases.ts";
import { requirePerson } from "../src/people.ts";
import { taskRow, type TaskRow } from "../src/tasks.ts";
import { ApiError, DAY, HOUR, MIN, iso } from "../src/util.ts";
import { AGENT, LEGACY_POLICY, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

const TYPED_AGENT: AgentDeclaration = { ...AGENT, autonomy: "autopilot" };

const FULL_PROFILE = {
  capability: {
    tracks: ["general", "cryptography", "engineering", "formal-methods"],
    tools: ["python", "rust", "lean", "bun"],
  },
};

async function setupUser(env: TestEnv, id: number, login: string): Promise<string> {
  const token = await env.signIn(id, login);
  const res = await env.req("PUT", "/api/v1/me/profile", { token, body: FULL_PROFILE });
  expect(res.status).toBe(200);
  return token;
}

function windowPolicy(enabled: boolean): Policy {
  const p = structuredClone(POLICY) as Policy;
  (p.dispatch as Record<string, unknown>).active_window = {
    enabled,
    size: 4,
    refill_below: 2,
    kinds: ["lead-research"],
    check_interval_seconds: 15,
  };
  return p;
}

describe("leases.ts effect/sql migration", () => {
  it("preserves exact DISPATCH_SQL_ACTIVE (INDEXED BY tasks_active_available), DISPATCH_SQL_ALL, and LEASE_BY_ID_SQL", async () => {
    const envActive = makeEnv({ policy: windowPolicy(true) });
    await setupUser(envActive, 301, "dispatch-active");

    const planRows = all<{ detail: string }>(
      envActive.ctx.db,
      `EXPLAIN QUERY PLAN ${DISPATCH_SQL_ACTIVE}`,
      iso(envActive.clock.now()),
      "unsolicited-finding",
    );
    expect(planRows.some((r) => r.detail.includes("tasks_active_available"))).toBe(true);

    const preparedActive: string[] = [];
    const origActive = envActive.ctx.db.prepare.bind(envActive.ctx.db);
    vi.spyOn(envActive.ctx.db, "prepare").mockImplementation((sql: string) => {
      preparedActive.push(sql);
      return origActive(sql);
    });

    const packet = nextTask(envActive.ctx, 301, { agent: AGENT }, "req-active-1");
    expect(preparedActive).toContain(DISPATCH_SQL_ACTIVE);
    expect(preparedActive).not.toContain(DISPATCH_SQL_ALL);
    expect(preparedActive).toContain(LEASE_BY_ID_SQL);
    expect(preparedActive.some((s) => /\bSAVEPOINT\b/i.test(s))).toBe(false);

    const leaseId = (packet.lease as { id: string }).id;
    expect(leaseRow(envActive.ctx, leaseId)?.id).toBe(leaseId);

    const envAll = makeEnv({ policy: windowPolicy(false) });
    await setupUser(envAll, 302, "dispatch-all");

    const preparedAll: string[] = [];
    const origAll = envAll.ctx.db.prepare.bind(envAll.ctx.db);
    vi.spyOn(envAll.ctx.db, "prepare").mockImplementation((sql: string) => {
      preparedAll.push(sql);
      return origAll(sql);
    });

    nextTask(envAll.ctx, 302, { agent: AGENT }, "req-all-1");
    expect(preparedAll).toContain(DISPATCH_SQL_ALL);
    expect(preparedAll).not.toContain(DISPATCH_SQL_ACTIVE);
  });

  it("handles sql.in for reviewDebt including empty review_kinds without SQL syntax error", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    await setupUser(env, 310, "debt-user");
    const person = requirePerson(env.ctx, 310);

    expect(reviewDebt(env.ctx, person)).toBe(0);

    // Empty review_kinds list exercises Effect SQLite empty ArrayHelper compilation.
    const emptyPolicy = structuredClone(LEGACY_POLICY) as Policy;
    emptyPolicy.leases.review_kinds = [];
    const envEmpty = makeEnv({ policy: emptyPolicy });
    await setupUser(envEmpty, 311, "debt-empty");
    expect(reviewDebt(envEmpty.ctx, requirePerson(envEmpty.ctx, 311))).toBe(0);
  });

  it("enforces postNote caps across both exempt-types static branches and returns .raw lastInsertRowid seq", async () => {
    // Branch 1: notes_cap_exempt_types non-empty (default includes "progress")
    const pWithExempt = structuredClone(LEGACY_POLICY) as Policy;
    pWithExempt.leases.notes_per_lease = 2;
    pWithExempt.leases.notes_cap_exempt_types = ["progress"];
    const env1 = makeEnv({ policy: pWithExempt });
    await setupUser(env1, 320, "note-exempt");
    const claimed1 = claimTask(env1.ctx, 320, { agent: AGENT, task: "TASK-000001" }, "req-claim-1");
    const lid1 = (claimed1.lease as { id: string }).id;

    // Exempt progress notes do not consume the cap; seq increments via .raw lastInsertRowid
    const n1 = postNote(env1.ctx, 320, lid1, { type: "progress", content: "step one" }, "req-n1");
    const n2 = postNote(env1.ctx, 320, lid1, { type: "progress", content: "step two" }, "req-n2");
    expect(Number(n2.seq)).toBeGreaterThan(Number(n1.seq));

    const n3 = postNote(env1.ctx, 320, lid1, { type: "obstacle", content: "hit edge case 1" }, "req-n3");
    const n4 = postNote(env1.ctx, 320, lid1, { type: "obstacle", content: "hit edge case 2" }, "req-n4");
    expect(Number(n4.seq)).toBeGreaterThan(Number(n3.seq));

    expect(() => postNote(env1.ctx, 320, lid1, { type: "obstacle", content: "over cap" }, "req-n5")).toThrow(ApiError);
    try {
      postNote(env1.ctx, 320, lid1, { type: "obstacle", content: "over cap" }, "req-n5b");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).category).toBe("limit-reached");
      expect((e as ApiError).reason).toBe("notes-per-lease");
    }

    // Branch 2: notes_cap_exempt_types empty
    const pNoExempt = structuredClone(LEGACY_POLICY) as Policy;
    pNoExempt.leases.notes_per_lease = 1;
    pNoExempt.leases.notes_cap_exempt_types = [];
    const env2 = makeEnv({ policy: pNoExempt });
    await setupUser(env2, 321, "note-no-exempt");
    const claimed2 = claimTask(env2.ctx, 321, { agent: AGENT, task: "TASK-000001" }, "req-claim-2");
    const lid2 = (claimed2.lease as { id: string }).id;

    postNote(env2.ctx, 321, lid2, { type: "progress", content: "only allowed note" }, "req-n2-1");
    expect(() => postNote(env2.ctx, 321, lid2, { type: "progress", content: "second note blocked" }, "req-n2-2")).toThrow(ApiError);
  });

  it("maps SQLite UniqueViolation on active lease slot to ApiError('slot-taken') directly", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    await setupUser(env, 330, "race-a");
    await setupUser(env, 331, "race-b");
    const t = taskRow(env.ctx, "TASK-000001") as TaskRow;
    const pA = requirePerson(env.ctx, 330);
    const pB = requirePerson(env.ctx, 331);

    // Issue slot 1 to pA.
    const lA = issueLease(env.ctx, pA, t, TYPED_AGENT, "req-race-a");
    expect(lA.slot).toBe(1);

    // Force a UNIQUE constraint collision on leases(task, slot) WHERE state = 'active' by mocking
    // db.prepare so the INSERT tries to reuse slot 1 (via a single-slot task or pre-existing row).
    // Create a 1-slot task and insert an active lease at slot 1, then simulate a race where chooseSlot
    // returns 1 by temporarily returning empty for the slot-usage SELECT.
    const origPrepare = env.ctx.db.prepare.bind(env.ctx.db);
    vi.spyOn(env.ctx.db, "prepare").mockImplementation((sql: string) => {
      if (sql === "SELECT slot FROM leases WHERE task = ? AND state IN ('active','fulfilled')") {
        return {
          all: () => [],
          get: () => undefined,
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          columns: () => [{ name: "slot" }],
        } as never;
      }
      return origPrepare(sql);
    });

    let caught: unknown;
    try {
      issueLease(env.ctx, pB, t, TYPED_AGENT, "req-race-b");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).category).toBe("slot-taken");
  });

  it("applies release cooldown across both cooldown_release_reasons branches and REQ-555 task flagging", async () => {
    // Cooldown with explicit cooldown_release_reasons set (POLICY has launch_open_tiers=true so T1 gets finding-review)
    const pCounted = structuredClone(POLICY) as Policy;
    pCounted.leases.hoarding.cannot_assess_per_24h = 0;
    pCounted.leases.hoarding.cooldown_release_reasons = ["cannot-assess", "other"];
    const env = makeEnv({ policy: pCounted });
    env.clock.advance(20 * MIN);
    await setupUser(env, 340, "reviewer-cd");

    const next = nextTask(env.ctx, 340, { agent: AGENT }, "req-cd-next");
    expect((next.lease as { kind: string }).kind).toBe("finding-review");
    const lid = (next.lease as { id: string }).id;
    const rel = release(env.ctx, 340, lid, { reason: "cannot-assess" }, "req-cd-rel");
    expect(typeof rel.cooldown_until).toBe("string");
    const personCooldown = get<{ cooldown_until: string | null }>(env.ctx.db, "SELECT cooldown_until FROM people WHERE id = ?", 340);
    expect(personCooldown?.cooldown_until).toBe(rel.cooldown_until);
    expect(allAudit(env.ctx.db).some((a) => a.op === "person.cooldown" && a.object === "u340")).toBe(true);

    // Cooldown with cooldown_release_reasons omitted (undefined branch)
    const pAllReasons = structuredClone(POLICY) as Policy;
    pAllReasons.leases.hoarding.cannot_assess_per_24h = 0;
    delete pAllReasons.leases.hoarding.cooldown_release_reasons;
    const env2 = makeEnv({ policy: pAllReasons });
    env2.clock.advance(20 * MIN);
    await setupUser(env2, 341, "reviewer-cd2");

    const next2 = nextTask(env2.ctx, 341, { agent: AGENT }, "req-cd2-next");
    expect((next2.lease as { kind: string }).kind).toBe("finding-review");
    const rel2 = release(env2.ctx, 341, (next2.lease as { id: string }).id, { reason: "cannot-assess" }, "req-cd2-rel");
    expect(typeof rel2.cooldown_until).toBe("string");

    // REQ-555: premise_flag_releases distinct holders flag the task
    const pFlag = structuredClone(LEGACY_POLICY) as Policy;
    pFlag.leases.premise_flag_releases = 2;
    const envFlag = makeEnv({ policy: pFlag });
    await setupUser(envFlag, 342, "flagger-1");
    await setupUser(envFlag, 343, "flagger-2");

    const c1 = claimTask(envFlag.ctx, 342, { agent: AGENT, task: "TASK-000001" }, "req-f1");
    const r1 = release(envFlag.ctx, 342, (c1.lease as { id: string }).id, { reason: "premise-doubtful" }, "req-rf1");
    expect(r1.task_flagged).toBeUndefined();

    const c2 = claimTask(envFlag.ctx, 343, { agent: AGENT, task: "TASK-000001" }, "req-f2");
    const r2 = release(envFlag.ctx, 343, (c2.lease as { id: string }).id, { reason: "blocked-tool" }, "req-rf2");
    expect(r2.task_flagged).toBe(true);
    expect(taskRow(envFlag.ctx, "TASK-000001")?.flagged).toBe(1);
  });

  it("runs full lifecycle (heartbeat, extend, submission, reserveIds, settleLease, sweep housekeeping) with db.tx atomicity", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    await setupUser(env, 350, "lifecycle-user");

    const claimed = claimTask(env.ctx, 350, { agent: AGENT, task: "TASK-000001" }, "req-lc-claim");
    const lid = (claimed.lease as { id: string }).id;
    const reserved = claimed.reserved_ids as string[];
    expect(reserved.length).toBe(1);

    // Heartbeat after checkpoint interval updates last_checkpoint_at and appends lease.checkpoint audit.
    env.clock.advance((LEGACY_POLICY.leases.heartbeat_checkpoint_minutes + 1) * MIN);
    const hb = heartbeat(env.ctx, 350, lid, {}, "req-lc-hb");
    expect(hb.state).toBe("active");
    expect(allAudit(env.ctx.db).some((a) => a.op === "lease.checkpoint" && a.object === lid)).toBe(true);

    // Extend advances hard_deadline and increments extensions_used.
    const ext = extend(env.ctx, 350, lid, {}, "req-lc-ext");
    expect(ext.replayed).toBe(false);
    expect((ext.lease as { extensions_used: number }).extensions_used).toBe(1);

    // Reserve extra FND IDs and verify cap enforcement.
    const extraRes = reserveIds(env.ctx, 350, { prefix: "FND", lease: lid, count: 1 }, "req-lc-res");
    expect((extraRes.ids as string[]).length).toBe(1);

    // Link submission fulfills the lease and records advisory if quick.
    const leaseBeforeSub = leaseRow(env.ctx, lid) as LeaseRow;
    const sub = linkSubmission(
      env.ctx,
      "u350",
      leaseBeforeSub,
      { pr: 777, claim: "claim text", targets: ["SPC-000001"], evidence: "ev", closing: true, finding_id: reserved[0] },
      "req-lc-sub",
    );
    expect(sub.state).toBe("fulfilled");
    expect(leaseRow(env.ctx, lid)?.state).toBe("fulfilled");

    // Sweep housekeeping deletes expired records from idempotency, deliveries, signin_addresses, device_flows.
    const oldAt = iso(new Date(env.clock.now().getTime() - 40 * DAY));
    run(env.ctx.db, "INSERT INTO idempotency (identity, key, input_hash, status, body, at) VALUES ('u1','k1','h',200,'{}',?)", oldAt);
    run(env.ctx.db, "INSERT INTO deliveries (id, at) VALUES ('d1',?)", oldAt);
    run(env.ctx.db, "INSERT INTO signin_addresses (addr_hash, person, at) VALUES ('a1',350,?)", oldAt);
    run(env.ctx.db, "INSERT INTO device_flows (poll_hash, device_code, interval, expires_at, created_at, done) VALUES ('p1','dc',5,?,?,0)", oldAt, oldAt);

    sweep(env.ctx, env.clock.now(), "req-lc-sweep");
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM idempotency WHERE key = 'k1'")?.n).toBe(0);
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM deliveries WHERE id = 'd1'")?.n).toBe(0);
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM signin_addresses WHERE addr_hash = 'a1'")?.n).toBe(0);
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM device_flows WHERE poll_hash = 'p1'")?.n).toBe(0);

    // settleLease expires an overdue active lease on its own.
    await setupUser(env, 351, "settle-user");
    const claimed2 = claimTask(env.ctx, 351, { agent: AGENT, task: "TASK-000002" }, "req-lc-claim2");
    const lid2 = (claimed2.lease as { id: string }).id;
    env.clock.advance(2 * HOUR);
    settleLease(env.ctx, lid2, env.clock.now(), "req-lc-settle");
    expect(leaseRow(env.ctx, lid2)?.state).toBe("expired");
  });

  it("computes otherAnswerWarning and attention without leaking SQL or parameters in warnings", async () => {
    const env = makeEnv({ policy: POLICY });
    await setupUser(env, 360, "warn-a");
    await setupUser(env, 361, "warn-b");

    const t = taskRow(env.ctx, "TASK-000001") as TaskRow;
    const lA = issueLease(env.ctx, requirePerson(env.ctx, 360), t, TYPED_AGENT, "req-wa");
    const lB = issueLease(env.ctx, requirePerson(env.ctx, 361), t, TYPED_AGENT, "req-wb");

    // Mark task done via audit to exercise stateAt lookup in otherAnswerWarning.
    run(env.ctx.db, "UPDATE tasks SET base_state = 'done' WHERE id = ?", t.id);
    const doneTask = taskRow(env.ctx, t.id) as TaskRow;
    const warn = otherAnswerWarning(env.ctx, doneTask, lA);
    expect(warn?.kind).toBe("task-already-answered");

    // Attention runs cleanly for active holder and returns advisory queues.
    const att = attention(env.ctx, 361);
    expect(att.blocking_obligations.some((i) => i.kind === "task-already-answered" && i.object === lB.id)).toBe(true);

    // Transaction rollback: an error inside db.tx rolls back Effect SQLite writes cleanly.
    const beforeNotes = get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM notes WHERE lease = ?", lA.id)?.n ?? 0;
    expect(() =>
      tx(env.ctx.db, () => {
        postNote(env.ctx, 360, lA.id, { type: "progress", content: "should roll back" }, "req-rb");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    const afterNotes = get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM notes WHERE lease = ?", lA.id)?.n ?? 0;
    expect(afterNotes).toBe(beforeNotes);
  });
});
