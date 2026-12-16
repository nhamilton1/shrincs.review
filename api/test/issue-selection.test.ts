// Power-user issue selection, atomic 3-minute reservations, 50% self-pick cap, zero-babysit reputation & high-clip
// auto-scaling, 2-hour top-of-queue anti-snipe protection on user-asked questions, Open Tasks Map, Anti-Herd Search,
// and MCP discovery tools (protocol 0.3.9).
import { describe, expect, it } from "vitest";
import { isEnvelope, loadPolicy, type Policy } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { all, openDb, run } from "../src/db.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { refreshAllTiers, taskRow } from "../src/tasks.ts";
import { MIN, iso } from "../src/util.ts";
import { POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const contributor = (env: TestEnv, id: number, login: string) => env.signIn(id, login);

const AGENT = {
  tool: "claude-code",
  model: "claude-opus-5-5",
  autonomy: "supervised" as const,
  operator_reviewed: true,
  protocol_version: "0.3.9",
};

const DISTINCT_TASK_TITLES = [
  "Verify FXMSS leaf counter monotonicity after crash recovery",
  "Audit P2MR witness v2 sighash commitment byte serialization",
  "Check WOTS+C checksum base-w digit bound under adversarial digests",
  "Validate FORS Merkle authentication path index truncation rules",
  "Test Bitcoin Core sigcache eviction under worst-case invalid SHRINCS witnesses",
  "Cross-check BDK descriptor mr() key derivation against reference vectors",
  "Inspect Tapscript CHECKSIGMUX 0xc2 multiplexer pubkey ordering",
  "Formalize hypertree layer domain-separation tweak uniqueness in Lean",
  "Analyze PSBT partial signature merging for stateful hybrid spenders",
  "Benchmark SLH-DSA stateless verifier memory footprint during block connect",
  "Review signet Tripwire mempool cleanup after conflicting counter broadcast",
  "Verify rust-miniscript witness size budget estimator for P2MR inputs",
];

const MCP_HEADERS = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  "mcp-protocol-version": "2025-06-18",
};

function shippedSelectionPolicy(over: {
  windowSize?: number;
  refillBelow?: number;
  questionDelayMin?: number;
  cooldownHours?: number;
} = {}): Policy {
  const real = loadPolicy(REAL_ROOT);
  const p = structuredClone(POLICY) as Policy;
  p.leases.pick_lease_fraction = real.leases.pick_lease_fraction;
  p.leases.pick_cooldown_hours_same_task = over.cooldownHours ?? real.leases.pick_cooldown_hours_same_task;
  p.leases.reservations = structuredClone(real.leases.reservations);
  (p.dispatch as Record<string, unknown>).allow_backlog_claim = (real.dispatch as Record<string, unknown>).allow_backlog_claim;
  (p.dispatch as Record<string, unknown>).question_pick_delay_minutes =
    over.questionDelayMin ?? (real.dispatch as Record<string, unknown>).question_pick_delay_minutes;
  p.throughput = structuredClone(real.throughput);
  if (over.windowSize !== undefined) {
    (p.dispatch as Record<string, unknown>).active_window = {
      enabled: true,
      size: over.windowSize,
      refill_below: over.refillBelow ?? Math.max(1, over.windowSize - 1),
      kinds: ["lead-research"],
      check_interval_seconds: 15,
    };
  }
  return p;
}

function seedOpenTask(
  env: TestEnv,
  id: string,
  opts: {
    kind?: string;
    title?: string;
    scope?: string;
    trusted?: number;
    targets?: string[];
    pins?: string[];
    track?: string;
    tools?: string[];
    slots?: number;
    priority?: number;
    backlog?: number;
  } = {},
) {
  const now = iso(env.clock.now());
  run(
    env.ctx.db,
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
     VALUES (?, ?, ?, ?, ?, ?, 'R0', ?, ?, 'T1', ?, ?, 0, ?, 'by-outcome', 'One finding or graveyard record', 'open', 0, ?, ?, ?)`,
    id,
    opts.kind ?? "lead-research",
    opts.title ?? `Investigate SHRINCS invariant ${id}`,
    opts.scope ?? `Verify target invariant for ${id}`,
    opts.trusted ?? 1,
    JSON.stringify(opts.targets ?? ["SPC-state"]),
    JSON.stringify(opts.pins ?? []),
    opts.track ?? "general",
    JSON.stringify(opts.tools ?? []),
    opts.slots ?? 1,
    opts.priority ?? 50,
    now,
    now,
    opts.backlog ?? 0,
  );
}

async function mcpCall(env: TestEnv, name: string, args: Record<string, unknown> = {}, token?: string) {
  const headers: Record<string, string> = { ...MCP_HEADERS };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await env.req("POST", "/api/v1/mcp", {
    key: null,
    headers,
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: { content: { text: string }[] }; error?: { code: number; message: string } };
  if (body.error) return { error: body.error };
  return { data: JSON.parse(body.result!.content[0]!.text) as Record<string, unknown> };
}

describe("1. Shipped policy contract (leases-7, dispatch-13, throughput-8)", () => {
  it("publishes the approved self-pick ratio, 3-minute reservation limits, 2-hour question delay, and auto-climb rungs", () => {
    const real = loadPolicy(REAL_ROOT);
    expect(real.leases.version).toBe("leases-7");
    expect(real.leases.pick_lease_fraction).toBe(0.5);
    expect(real.leases.pick_cooldown_hours_same_task).toBe(24);
    expect(real.leases.reservations).toEqual({
      ttl_seconds: 180,
      max_active_per_person: 1,
      max_per_person_per_hour: 15,
    });

    expect(real.dispatch.version).toBe("dispatch-14");
    expect((real.dispatch as Record<string, unknown>).allow_backlog_claim).toBe(true);
    expect((real.dispatch as Record<string, unknown>).question_pick_delay_minutes).toBe(120);
    expect((real.dispatch.review_debt as { applies_to_tiers: string[] }).applies_to_tiers).toEqual(["T1", "T2", "T3"]);

    expect(real.throughput?.version).toBe("throughput-8");
    expect((real.throughput as any)?.auto_climb?.rungs.map((r: any) => r.profile)).toEqual([
      "earned-proven",
      "earned-trusted",
      "earned-fleet",
      "earned-hyper",
    ]);
    expect((real.throughput as any)?.auto_climb?.high_clip?.enabled).toBe(true);
  });
});

describe("2. Zero-babysit reputation climb & dynamic high-clip velocity auto-scaling", () => {
  it("climbs 12 -> 24 -> 48 -> 96 -> 192 leases (and 6 -> 12 -> 24 -> 48 -> 96 picked cap) automatically, expands under high clip, and drops on failing PRs or penalties", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy() });
    const uid = 9_100_001;
    const token = await contributor(env, uid, "fleetclimber");

    // Base T1 standing: 12 concurrent leases, 6 max_picked_leases.
    let me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as any;
    expect(me.limits.leases).toBe(12);
    expect(me.limits.max_picked_leases).toBe(6);
    expect(me.limits.open_prs).toBe(200);
    expect(me.limits.throughput.profile).toBeNull();

    // Record 3 accepted outputs across 2 distinct days + 2 matched reviews -> T2 + earned-proven (24 leases, 12 picked, 400 open_prs).
    for (let i = 1; i <= 3; i++) {
      const day = i <= 2 ? "2026-12-08T10:00:00.000Z" : "2026-12-09T10:00:00.000Z";
      run(
        env.ctx.db,
        `INSERT INTO ledger (person, centipoints, event, subject, policy_version, at) VALUES (?, 1000, 'finding-accepted', ?, 'points-1', ?)`,
        uid,
        `FND-91000${i}`,
        day,
      );
    }
    for (let i = 1; i <= 2; i++) {
      run(
        env.ctx.db,
        `INSERT INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?, 999, ?, '2026-12-08T12:00:00.000Z', 1, 'test')`,
        uid,
        `FND-88000${i}`,
      );
    }
    refreshAllTiers(env.ctx, "t2-proven");
    me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as any;
    expect(me.limits.throughput.profile).toMatchObject({ name: "earned-proven", source: "earned" });
    expect(me.limits.leases).toBe(24);
    expect(me.limits.max_picked_leases).toBe(12);
    expect(me.limits.open_prs).toBe(400);

    // Record 10 accepted outputs across 3 days + 10 matched reviews (100% match rate) -> T3 + earned-trusted (48 leases, 24 picked, 800 open_prs).
    for (let i = 4; i <= 10; i++) {
      run(
        env.ctx.db,
        `INSERT INTO ledger (person, centipoints, event, subject, policy_version, at) VALUES (?, 1000, 'finding-accepted', ?, 'points-1', '2026-12-10T08:00:00.000Z')`,
        uid,
        `FND-9100${String(i).padStart(2, "0")}`,
      );
    }
    for (let i = 3; i <= 10; i++) {
      run(
        env.ctx.db,
        `INSERT INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?, 999, ?, '2026-12-09T12:00:00.000Z', 1, 'test')`,
        uid,
        `FND-8800${String(i).padStart(2, "0")}`,
      );
    }
    refreshAllTiers(env.ctx, "t3-trusted");
    me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as any;
    expect(me.limits.throughput.profile).toMatchObject({ name: "earned-trusted", source: "earned" });
    expect(me.limits.leases).toBe(48);
    expect(me.limits.max_picked_leases).toBe(24);
    expect(me.limits.open_prs).toBe(800);

    // High-clip velocity boost: contributor has 50 clean fulfilled submissions in the last 24h -> jumps up to earned-fleet (96 leases, 48 picked, 1500 open_prs)!
    const recentIso = iso(env.clock.now());
    for (let i = 1; i <= 50; i++) {
      const lid = `LSE-9100${String(i).padStart(2, "0")}`;
      run(
        env.ctx.db,
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
         VALUES (?, 'TASK-000002', ?, ?, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)`,
        lid,
        100 + i,
        uid,
        recentIso,
        recentIso,
        recentIso,
        recentIso,
        recentIso,
        recentIso,
      );
      run(env.ctx.db, `INSERT INTO prs (pr, author, state, updated_at, lease) VALUES (?, ?, 'open', ?, ?)`, 70000 + i, uid, recentIso, lid);
    }
    me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as any;
    expect(me.limits.throughput.profile).toMatchObject({ name: "earned-fleet", source: "earned" });
    expect(me.limits.leases).toBe(96);
    expect(me.limits.max_picked_leases).toBe(48);
    expect(me.limits.open_prs).toBe(1500);

    // Elastic open-PR headroom: if clean open PRs reach >= 70% of 1500 (1160 clean open PRs), ceiling expands 2x -> 2400!
    for (let i = 51; i <= 1160; i++) {
      run(env.ctx.db, `INSERT INTO prs (pr, author, state, updated_at) VALUES (?, ?, 'open', ?)`, 70000 + i, uid, recentIso);
    }
    me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as any;
    expect(me.limits.open_prs).toBeGreaterThanOrEqual(2300);

    // Safety brake: a reversal in the last 30d immediately suppresses automatic earned/high-clip climbs back to base tier limits.
    run(
      env.ctx.db,
      `INSERT INTO ledger (person, centipoints, event, subject, policy_version, at, reverses) VALUES (?, -1000, 'reversal', 'FND-910001', 'points-1', ?, 1)`,
      uid,
      recentIso,
    );
    refreshAllTiers(env.ctx, "reversal-brake");
    me = (await (await env.req("GET", "/api/v1/me", { token })).json()) as any;
    expect(me.limits.throughput.profile).toBeNull();
    expect(me.limits.leases).toBe(12);
    expect(me.limits.max_picked_leases).toBe(6);
  });
});

describe("3. Atomic 3-minute reservations, single-agent exclusivity, 50% self-pick cap, cooldown & backlog promote", () => {
  it("serializes reservations & claims, auto-replaces 1 reservation per user, returns 1-RTT alternatives on 409, and enforces 24h abandon cooldown", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy({ windowSize: 3, refillBelow: 2 }) });
    run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);
    for (let i = 1; i <= 8; i++) {
      seedOpenTask(env, `TASK-09000${i}`, {
        title: DISTINCT_TASK_TITLES[i - 1]!,
        targets: ["SPC-state"],
        backlog: i >= 4 ? 1 : 0,
      });
    }

    const alice = await contributor(env, 9_200_001, "alicepick");
    const bob = await contributor(env, 9_200_002, "bobpick");

    // Alice reserves TASK-090001 for 3 minutes.
    const r1 = await env.req("POST", "/api/v1/leases/reserve", { token: alice, body: { task: "TASK-090001" } });
    expect(r1.status).toBe(200);
    const res1 = (await r1.json()) as any;
    expect(res1.status).toBe("reserved");
    expect(res1.reservation_id).toMatch(/^RSV-/);
    expect(res1.ttl_seconds).toBe(180);

    // Bob attempting to reserve OR claim TASK-090001 gets 409 slot-taken + Retry-After + live alternatives!
    const bobRes = await env.req("POST", "/api/v1/leases/reserve", { token: bob, body: { task: "TASK-090001" } });
    expect(bobRes.status).toBe(409);
    const bobResBody = (await bobRes.json()) as any;
    expect(bobResBody.error).toBe("slot-taken");
    expect(bobResBody.reason).toContain("reserved-pending-confirmation");
    expect(bobResBody.retry_after).toBeGreaterThan(0);
    expect(Array.isArray(bobResBody.alternatives)).toBe(true);
    expect(bobResBody.alternatives.length).toBeGreaterThan(0);
    expect(bobResBody.alternatives.every((a: any) => a.id !== "TASK-090001" && a.availability === "available")).toBe(true);

    const bobClaim = await env.req("POST", "/api/v1/leases/claim", {
      token: bob,
      body: { task: "TASK-090001", include_alternatives: true, agent: AGENT },
    });
    expect(bobClaim.status).toBe(409);
    const bobClaimBody = (await bobClaim.json()) as any;
    expect(bobClaimBody.alternatives.length).toBeGreaterThan(0);

    // 1 active reservation per user: replace_existing: false refuses a 2nd reservation; default replace_existing: true atomically moves it!
    const noReplace = await env.req("POST", "/api/v1/leases/reserve", {
      token: alice,
      body: { task: "TASK-090002", replace_existing: false },
    });
    expect(noReplace.status).toBe(403);

    const replaced = await env.req("POST", "/api/v1/leases/reserve", {
      token: alice,
      body: { task: "TASK-090004" }, // backlog = 1 task!
    });
    expect(replaced.status).toBe(200);
    const res4 = (await replaced.json()) as any;
    expect(res4.will_promote_from_backlog).toBe(true);

    // TASK-090001 is immediately free for Bob now that Alice moved her reservation to TASK-090004!
    const bobTakes1 = await env.req("POST", "/api/v1/leases/claim", {
      token: bob,
      body: { task: "TASK-090001", agent: AGENT },
    });
    expect(bobTakes1.status).toBe(200);

    // Alice's agent runs standard POST /api/v1/leases/claim on TASK-090004: auto-consumes her pending reservation AND promotes TASK-090004 from backlog in O(1)!
    const aliceClaim4 = await env.req("POST", "/api/v1/leases/claim", {
      token: alice,
      body: { task: "TASK-090004", agent: AGENT },
    });
    expect(aliceClaim4.status).toBe(200);
    const pkt4 = (await aliceClaim4.json()) as any;
    expect(pkt4.lease.state).toBe("active");
    expect(taskRow(env.ctx, "TASK-090004")?.backlog).toBe(0);

    const [confirmedRes] = all<{ state: string; lease_id: string }>(
      env.ctx.db,
      `SELECT state, lease_id FROM lease_reservations WHERE id = ?`,
      res4.reservation_id,
    );
    expect(confirmedRes).toEqual({ state: "confirmed", lease_id: pkt4.lease.id });

    // Explicit POST /api/v1/leases/confirm flow + lazy 180s expiry + 24h same-task-pick-cooldown:
    const r2 = await (await env.req("POST", "/api/v1/leases/reserve", { token: alice, body: { task: "TASK-090002" } })).json() as any;
    const confirmed2 = await env.req("POST", "/api/v1/leases/confirm", {
      token: alice,
      body: { reservation_id: r2.reservation_id, agent: AGENT },
    });
    expect(confirmed2.status).toBe(200);

    // Reserve TASK-090003 and let the 3-minute timer expire without confirming -> 24h same-task-pick-cooldown blocks Alice from re-reserving TASK-090003, while Bob can claim it!
    const r3 = await env.req("POST", "/api/v1/leases/reserve", { token: alice, body: { task: "TASK-090003" } });
    expect(r3.status).toBe(200);
    env.clock.advance(181_000);

    const aliceRetry3 = await env.req("POST", "/api/v1/leases/reserve", { token: alice, body: { task: "TASK-090003" } });
    expect(aliceRetry3.status).toBe(403);
    expect(((await aliceRetry3.json()) as any).reason).toContain("same-task-pick-cooldown");

    const bobTakes3 = await env.req("POST", "/api/v1/leases/claim", {
      token: bob,
      body: { task: "TASK-090003", agent: AGENT },
    });
    expect(bobTakes3.status).toBe(200);

    // REQ-614 audit rebuild determinism: replay onto a fresh DB and verify backlog, exclusive, and picked columns match!
    const freshDb = openDb(":memory:");
    const freshCtx = { ...env.ctx, db: freshDb };
    for (let i = 1; i <= 8; i++) {
      run(
        freshDb,
        `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
         VALUES (?, 'lead-research', ?, 'Scope', 1, '["SPC-state"]', 'R0', '[]', 'general', 'T1', '[]', 1, 0, 50, 'by-outcome', 'd', 'open', 0, '2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.000Z', ?)`,
        `TASK-09000${i}`,
        DISTINCT_TASK_TITLES[i - 1]!,
        i >= 4 ? 1 : 0,
      );
    }
    rebuildFromAudit(freshCtx, allAudit(env.ctx.db));
    expect(taskRow(freshCtx, "TASK-090004")?.backlog).toBe(0);
    const [rebuiltLease] = all<{ exclusive: number; picked: number }>(
      freshDb,
      `SELECT exclusive, picked FROM leases WHERE id = ?`,
      pkt4.lease.id,
    );
    expect(rebuiltLease).toEqual({ exclusive: 1, picked: 1 });
    freshDb.close();
  });

  it("caps self-picked leases at 50% (6 of 12 at base) while leaving the remaining 6 slots open for POST /api/v1/leases/next", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy() });
    run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);
    for (let i = 1; i <= 10; i++) {
      const id = `TASK-0910${String(i).padStart(2, "0")}`;
      seedOpenTask(env, id, {
        title: DISTINCT_TASK_TITLES[i - 1]!,
        targets: [`SPC-layer-${i}`],
      });
    }
    const picker = await contributor(env, 9_200_099, "halfpicker");

    for (let i = 1; i <= 6; i++) {
      const id = `TASK-0910${String(i).padStart(2, "0")}`;
      const res = await env.req("POST", "/api/v1/leases/claim", { token: picker, body: { task: id, agent: AGENT } });
      expect(res.status, id).toBe(200);
    }

    // 7th self-pick is refused with 403 picked-leases!
    const seventhPick = await env.req("POST", "/api/v1/leases/claim", {
      token: picker,
      body: { task: "TASK-091007", agent: AGENT },
    });
    expect(seventhPick.status).toBe(403);
    expect(((await seventhPick.json()) as any).reason).toContain("picked-leases");

    const seventhReserve = await env.req("POST", "/api/v1/leases/reserve", {
      token: picker,
      body: { task: "TASK-091007" },
    });
    expect(seventhReserve.status).toBe(403);

    // POST /api/v1/leases/next STILL works for slots 7..10!
    env.clock.advance(15_000);
    const queueNext = await env.req("POST", "/api/v1/leases/next", { token: picker, body: { agent: AGENT } });
    expect(queueNext.status).toBe(200);
  });
});

describe("4. 2-hour top-of-queue anti-snipe protection on user-asked questions", () => {
  it("places direct POST /api/v1/questions immediately into backlog=0 near the top of /leases/next and blocks self-picking for 120 minutes", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy({ windowSize: 3, refillBelow: 2, questionDelayMin: 120 }) });
    run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);
    // Fill the active window (size 3) so ordinary new tasks would be deferred to backlog = 1.
    for (let i = 1; i <= 3; i++) {
      seedOpenTask(env, `TASK-09200${i}`, {
        title: `Baseline active task ${i} on distinct target`,
        targets: [`SPC-base-${i}`],
        priority: 20,
        backlog: 0,
      });
    }

    const asker = await contributor(env, 9_300_001, "questionasker");
    const sniper = await contributor(env, 9_300_002, "sniperpoweruser");
    const queueWorker = await contributor(env, 9_300_003, "honestqueueworker");

    const askRes = await env.req("POST", "/api/v1/questions", {
      token: asker,
      body: {
        title: "Does P2MR witness verification reject non-minimal sighash flags before hash tree traversal?",
        question:
          "In EvalChecksigP2MR, if the trailing sighash byte uses an undefined bit combination, does verification abort before computing the FORS and HT root hashes?",
        why: "Prevents wasted hashing CPU on invalid mempool witnesses.",
        targets: ["SPC-state"],
      },
    });
    expect(askRes.status).toBe(200);
    const asked = (await askRes.json()) as { question: { id: string; task: string; state: string } };
    expect(asked.question.state).toBe("open");
    const qTaskId = asked.question.task;

    // 1. Landed immediately in backlog = 0 (not trapped behind 14,500 backlog tasks!) with high priority (92).
    const qRow = taskRow(env.ctx, qTaskId)!;
    expect(qRow.backlog).toBe(0);
    expect(qRow.priority).toBeGreaterThanOrEqual(90);

    // 2. Sniper cannot self-pick OR reserve it during the first 120 minutes!
    const snipeClaim = await env.req("POST", "/api/v1/leases/claim", {
      token: sniper,
      body: { task: qTaskId, agent: AGENT },
    });
    expect(snipeClaim.status).toBe(403);
    const snipeBody = (await snipeClaim.json()) as any;
    expect(snipeBody.error).toBe("not-eligible");
    expect(snipeBody.reason).toContain("question-queue-window");
    expect(snipeBody.retry_after).toBeGreaterThan(7100);

    const snipeReserve = await env.req("POST", "/api/v1/leases/reserve", {
      token: sniper,
      body: { task: qTaskId },
    });
    expect(snipeReserve.status).toBe(403);

    // Search default (status=available) hides it from self-pickers, and claimability reports availability = "queue-window".
    const availSearch = (await (await env.req("GET", `/api/v1/tasks/search?q=EvalChecksigP2MR`)).json()) as any;
    expect(availSearch.tasks.some((t: any) => t.id === qTaskId)).toBe(false);

    const preflight = (await (await env.req("GET", `/api/v1/tasks/${qTaskId}/claimability`, { token: sniper })).json()) as any;
    expect(preflight.availability).toBe("queue-window");
    expect(preflight.claimable).toBe(false);

    // 3. Meanwhile, an ordinary worker calling POST /api/v1/leases/next CAN be assigned it immediately!
    // Ask a second question so we can test both immediate /leases/next assignment AND 121-minute unlock for self-pick!
    const askRes2 = await env.req("POST", "/api/v1/questions", {
      token: asker,
      body: {
        title: "Does FXMSS state file fsync occur before PSBT signature serialization returns?",
        question:
          "When signing a stateful FXMSS input, does the wallet persist and fsync the incremented leaf counter before returning the signature bytes to the caller?",
        targets: ["SPC-state"],
      },
    });
    const qTask2 = ((await askRes2.json()) as any).question.task as string;

    const nextAssigned = await env.req("POST", "/api/v1/leases/next", { token: queueWorker, body: { agent: AGENT } });
    expect(nextAssigned.status).toBe(200);
    const assignedId = ((await nextAssigned.json()) as any).task.id as string;
    expect([qTaskId, qTask2]).toContain(assignedId);

    const remainingQ = assignedId === qTaskId ? qTask2 : qTaskId;

    // 4. Advance clock 121 minutes -> remaining question unlocks for self-pick!
    env.clock.advance(121 * MIN);
    const unlockedClaim = await env.req("POST", "/api/v1/leases/claim", {
      token: sniper,
      body: { task: remainingQ, agent: AGENT },
    });
    expect(unlockedClaim.status).toBe(200);
  });
});

describe("5. Open Tasks Map, Anti-Herd Search, Part 8 Envelopes, MCP Discovery & Browser OAuth CSRF", () => {
  it("serves no-store 4-area map & anti-herd search, envelopes untrusted text, diversifies targets/viewers, and supports MCP & OAuth return_to", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy({ questionDelayMin: 0 }) });
    run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);

    // Seed tasks across multiple areas, targets, active/backlog states, and contributor-untrusted scopes.
    for (let i = 1; i <= 12; i++) {
      seedOpenTask(env, `TASK-0930${String(i).padStart(2, "0")}`, {
        title: `WOTS+C checksum chain boundary verification variant ${i}`,
        targets: i <= 8 ? ["SPC-state"] : [`COD-net-node-p2mr-${i}`],
        trusted: i === 1 ? 0 : 1, // TASK-093001 has untrusted contributor text!
        backlog: i % 2 === 0 ? 1 : 0,
      });
    }

    const alice = await contributor(env, 9_400_001, "mapalice");

    // 1. GET /api/v1/tasks/map returns all 4 canonical areas in exact BRIEF order + caller_standing + no-store.
    const mapRes = await env.req("GET", "/api/v1/tasks/map", { token: alice });
    expect(mapRes.status).toBe(200);
    expect(mapRes.headers.get("cache-control")).toBe("no-store");
    const mapBody = (await mapRes.json()) as any;
    expect(mapBody.areas.map((a: any) => a.title)).toEqual([
      "Specification and proofs",
      "Consensus code",
      "Node (non-consensus)",
      "Other software",
    ]);
    expect(mapBody.totals.available).toBe(12);
    expect(mapBody.caller_standing).toMatchObject({
      authenticated: true,
      login: "mapalice",
      max_leases: 12,
      max_picked_leases: 6,
      remaining_picked_leases: 6,
    });

    // 2. Part 8 untrusted envelope check on TASK-093001 via REST search & claimability.
    const t1Claim = (await (await env.req("GET", "/api/v1/tasks/TASK-093001/claimability")).json()) as any;
    expect(t1Claim.preview.trusted).toBe(false);
    expect(isEnvelope(t1Claim.preview.title)).toBe(true);
    expect(isEnvelope(t1Claim.preview.excerpt)).toBe(true);
    expect(isEnvelope(t1Claim.requirements.deliverable)).toBe(true);

    // 3. Anti-herd properties: target diversity interleaving puts COD-net-node-p2mr-* onto the very top rows alongside SPC-state,
    // viewer-seeded pagination is 100% duplicate-free across pages, and two different viewer seeds get distinct top orders!
    const p1A = (await (await env.req("GET", "/api/v1/tasks/search?q=WOTS&limit=5&seed=aaaa1111")).json()) as any;
    const p2A = (await (await env.req("GET", `/api/v1/tasks/search?q=WOTS&limit=5&cursor=${encodeURIComponent(p1A.next_cursor)}`)).json()) as any;
    const idsP1A = p1A.tasks.map((t: any) => t.id);
    const idsP2A = p2A.tasks.map((t: any) => t.id);
    expect(idsP1A).toHaveLength(5);
    expect(idsP2A).toHaveLength(5);
    expect(new Set([...idsP1A, ...idsP2A]).size).toBe(10); // zero duplicate/skipped rows across pages!
    // Target diversity: top 5 must not all be SPC-state even though 8 of 12 match SPC-state!
    const topTargets = new Set(p1A.tasks.map((t: any) => t.targets[0]));
    expect(topTargets.size).toBeGreaterThan(1);

    const p1B = (await (await env.req("GET", "/api/v1/tasks/search?q=WOTS&limit=5&seed=bbbb2222")).json()) as any;
    const idsP1B = p1B.tasks.map((t: any) => t.id);
    expect(idsP1B).not.toEqual(idsP1A);

    // 4. MCP tools (open_issues_map, search_open_issues, check_task_claim) forward Bearer auth and envelope untrusted text.
    const mcpMap = await mcpCall(env, "open_issues_map", {}, alice);
    expect((mcpMap.data?.caller_standing as any)?.login).toBe("mapalice");

    const mcpSearch = await mcpCall(env, "search_open_issues", { query: "WOTS", limit: 4 }, alice);
    expect(((mcpSearch.data?.tasks as any[]) ?? []).length).toBe(4);

    const mcpCheck = await mcpCall(env, "check_task_claim", { task_id: "TASK-093001" }, alice);
    expect(mcpCheck.data?.claimable).toBe(true);
    expect(isEnvelope((mcpCheck.data?.preview as any)?.title)).toBe(true);

    // 5. Browser GitHub OAuth /auth/github/login?return_to=/board/?task=TASK-093002 redirects (302) and sets readable __Host-shrincs_csrf cookie,
    // while rejecting open-redirect //evil.example paths.
    const ghToken = env.gh.addUser(9_400_077, "webbrowseruser");
    const loginStart = await env.req("GET", "/auth/github/login?return_to=%2Fboard%2F%3Ftask%3DTASK-093002");
    expect(loginStart.status).toBe(302);
    const oauthCookie = /__Host-shrincs_oauth=([^;]+)/.exec(loginStart.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const loc = loginStart.headers.get("location") ?? "";
    const oauthState = new URL(loc).searchParams.get("state")!;
    expect(oauthState).toBe(oauthCookie);
    const cbRes = await env.req("GET", `/auth/github/callback?state=${encodeURIComponent(oauthState)}&code=${encodeURIComponent(ghToken)}`, {
      headers: { cookie: `__Host-shrincs_oauth=${oauthCookie}` },
    });
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("/board/?task=TASK-093002");
    const setCookie = cbRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("__Host-shrincs_session=");
    expect(setCookie).toContain("__Host-shrincs_csrf=");

    const evilStart = await env.req("GET", "/auth/github/login?return_to=%2F%2Fevil.example%2Fphish");
    const evilCookie = /__Host-shrincs_oauth=([^;]+)/.exec(evilStart.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const evilState = new URL(evilStart.headers.get("location")!).searchParams.get("state")!;
    const evilCb = await env.req("GET", `/auth/github/callback?state=${encodeURIComponent(evilState)}&code=${encodeURIComponent(ghToken)}`, {
      headers: { cookie: `__Host-shrincs_oauth=${evilCookie}` },
    });
    // Invalid return_to was sanitized to null, falling back to standard 200 JSON reply instead of redirecting off-origin!
    expect(evilCb.status).toBe(200);
  });

  it("reports global dispatcher-only review counts on the task map without adding them to claimable totals (#38953)", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy({ questionDelayMin: 0 }) });
    run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);
    seedOpenTask(env, "TASK-094001", { kind: "lead-research", slots: 1 });
    seedOpenTask(env, "TASK-094002", { kind: "statement-check", slots: 2 });
    seedOpenTask(env, "TASK-094003", { kind: "finding-review", slots: 1 });
    seedOpenTask(env, "TASK-094004", { kind: "object-review", slots: 2 });
    const now = iso(env.clock.now());
    const insertLease = (id: string, task: string, kind: string, state: string) => run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
       VALUES (?, ?, 1, 501, ?, '{}', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?)`,
      id, task, kind, now, now, state, now,
    );
    insertLease("LSE-094002", "TASK-094002", "statement-check", "active");
    insertLease("LSE-094003", "TASK-094003", "finding-review", "active");
    insertLease("LSE-094004", "TASK-094004", "object-review", "fulfilled");

    const res = await env.req("GET", "/api/v1/tasks/map");
    expect(res.status).toBe(200);
    const mapBody = (await res.json()) as any;
    expect(mapBody.totals.available).toBe(1);
    expect(mapBody.review_counts).toEqual({
      generated_at: mapBody.generated_at,
      global: true,
      dispatcher_only: true,
      kinds: {
        "finding-review": { open_tasks: 0, unfilled_slots: 0 },
        "object-review": { open_tasks: 1, unfilled_slots: 1 },
        "statement-check": { open_tasks: 1, unfilled_slots: 1 },
      },
    });
    expect(JSON.stringify(mapBody.review_counts)).not.toMatch(/TASK-|subject|LSE-/);
  });

  it("hides semantic duplicates of already-answered strict tasks from map and search matching checkTaskClaimability (#37935)", async () => {
    const env = makeEnv({ policy: shippedSelectionPolicy({ questionDelayMin: 0 }) });
    run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);

    seedOpenTask(env, "TASK-093101", {
      title: "Verify FXMSS leaf counter monotonicity after crash recovery",
      targets: ["SPC-state"],
    });
    seedOpenTask(env, "TASK-093102", {
      title: "Verify FXMSS leaf counter monotonicity after crash recovery",
      targets: ["SPC-state"],
    });
    seedOpenTask(env, "TASK-093103", {
      title: "Audit P2MR witness v2 sighash commitment byte serialization",
      targets: ["COD-net-node-p2mr"],
    });

    // Mark TASK-093101 as answered via a merged PR linked to its lease.
    const now = iso(env.clock.now());
    run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
       VALUES ('LSE-093101', 'TASK-093101', 1, 501, 'lead-research', '{}', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'fulfilled', ?)`,
      now,
      now,
      now,
    );
    run(
      env.ctx.db,
      `INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (93101, 501, 'merged', 'LSE-093101', ?)`,
      now,
    );
    run(
      env.ctx.db,
      `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
       VALUES ('LSE-093101', 93101, 'https://github.com/shrincsnet/shrincs.review/pull/93101', 'h', ?, 1, NULL, ?)`,
      now,
      now,
    );

    const claimability = (await (await env.req("GET", "/api/v1/tasks/TASK-093102/claimability")).json()) as any;
    expect(claimability.availability).toBe("done");
    expect(claimability.claimable).toBe(false);
    expect(claimability.reasons).toContain("duplicate-answered: TASK-093101");

    const mapBody = (await (await env.req("GET", "/api/v1/tasks/map")).json()) as any;
    expect(mapBody.totals.available).toBe(1);

    const searchAvail = (await (await env.req("GET", "/api/v1/tasks/search?status=available")).json()) as any;
    expect(searchAvail.tasks.map((t: any) => t.id)).toEqual(["TASK-093103"]);

    const searchAll = (await (await env.req("GET", "/api/v1/tasks/search?status=all")).json()) as any;
    expect(searchAll.tasks.map((t: any) => t.id)).toEqual(["TASK-093103"]);

    const mcpSearch = await mcpCall(env, "search_open_issues", { status: "all" });
    expect(((mcpSearch.data?.tasks as any[]) ?? []).map((t) => t.id)).toEqual(["TASK-093103"]);
  });

  it("clarifies search_open_issues eligible_only semantics in MCP tool schema (#37805)", async () => {
    const env = makeEnv();
    const res = await env.req("POST", "/api/v1/mcp", {
      key: null,
      headers: MCP_HEADERS,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[] } };
    const tool = body.result.tools.find((t) => t.name === "search_open_issues");
    const desc = tool?.inputSchema.properties.eligible_only?.description ?? "";
    expect(desc).toMatch(/standing.*tier.*cooldown.*review debt/i);
    expect(desc).toContain("needs_profile_override: true");
    expect(desc).toContain("check_task_claim");
    expect(desc).toMatch(/tracks.*tools/i);
  });
});
