// Regression tests for the effect/sql migration of the 10 domain-tail modules:
// settle.ts, controls.ts, guardrail.ts, throughput.ts, mutation-boundary.ts,
// audit.ts, internal.ts, pr-reconcile.ts, snapshot.ts, implementers.ts.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepo, type Policy } from "@shrincs/checker";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit, appendAudit, auditTail, verifyDbChain } from "../src/audit.ts";
import { clusters, deleteControl, getControl, isPaused, mode, pausedScopes, pauses, setControl } from "../src/controls.ts";
import { openDb, run, tx } from "../src/db.ts";
import {
  GUARDRAIL_EVENT,
  GUARDRAIL_REASON,
  guardrailHeldTaskIds,
  guardrailHeldTasks,
  guardrailStats,
  isGuardrailHeld,
  settleGuardrailRelease,
} from "../src/guardrail.ts";
import {
  addContext,
  asksToday,
  FOCUS_ASK,
  offerFor,
  operatorAuditEntries,
  pendingRoster,
  proposeFocus,
  reservations,
  reserve,
  respond,
  snapshotSection,
  watchItems,
} from "../src/implementers.ts";
import { approverInvolvement, RING_REASON, reassignableLeases, releaseOnClose } from "../src/internal.ts";
import { reconcileCandidates, reconcilePrs } from "../src/pr-reconcile.ts";
import { acceptedSince, settleLedger } from "../src/settle.ts";
import { buildSnapshot, exportData, rebuildFromAudit, renderIntake, statusObject } from "../src/snapshot.ts";
import { importRepo } from "../src/tasks.ts";
import { throughputOf } from "../src/throughput.ts";
import { ApiError, iso } from "../src/util.ts";
import { AGENT, FIXTURE, POLICY, makeEnv } from "./helpers.ts";

const OWNED_MODULES = [
  "settle.ts",
  "controls.ts",
  "guardrail.ts",
  "throughput.ts",
  "mutation-boundary.ts",
  "audit.ts",
  "internal.ts",
  "pr-reconcile.ts",
  "snapshot.ts",
  "implementers.ts",
] as const;

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("domain-tail effect/sql migration guard", () => {
  it("removes raw all/get/run imports and direct db.prepare calls from all 10 modules", () => {
    const srcDir = join(import.meta.dirname, "../src");
    for (const file of OWNED_MODULES) {
      const text = readFileSync(join(srcDir, file), "utf8");
      expect(text, `${file} still imports all/get/run from ./db.ts`).not.toMatch(
        /import\s*\{[^}]*\b(?:all|get|run)\b[^}]*\}\s*from\s*["']\.\/db\.ts["']/,
      );
      expect(text, `${file} still calls .prepare(`).not.toMatch(/\.prepare\(/);
    }
  });
});

describe("audit.ts effect/sql", () => {
  it("maintains hash chain, scrubs forbidden keys, slices tail, and rolls back cleanly inside db.tx", () => {
    const db = openDb(":memory:");
    const e1 = tx(db, () =>
      appendAudit(db, {
        at: "2026-12-10T00:00:00.000Z",
        actor: "u1",
        op: "test.one",
        object: "OBJ-1",
        request_id: "req-1",
        data: { ok: true, access_token: "secret-should-be-scrubbed" },
      }),
    );
    expect(e1.seq).toBe(1);
    expect(e1.data).toEqual({ ok: true });

    expect(() =>
      tx(db, () => {
        appendAudit(db, {
          at: "2026-12-10T00:01:00.000Z",
          actor: "u1",
          op: "test.aborted",
          object: "OBJ-2",
          request_id: "req-2",
        });
        throw new Error("rollback-me");
      }),
    ).toThrow("rollback-me");

    const e2 = tx(db, () =>
      appendAudit(db, {
        at: "2026-12-10T00:02:00.000Z",
        actor: "u2",
        op: "test.two",
        object: "OBJ-3",
        request_id: "req-3",
      }),
    );
    expect(e2.seq).toBe(2);
    expect(e2.prev_hash).toBe(e1.hash);
    expect(allAudit(db).map((e) => e.op)).toEqual(["test.one", "test.two"]);
    expect(auditTail(db, 1).map((e) => e.seq)).toEqual([2]);
    expect(verifyDbChain(db).ok).toBe(true);
    db.close();
  });
});

describe("controls.ts effect/sql", () => {
  it("reads, upserts, deletes controls and derives mode, pauses, pausedScopes, and clusters", () => {
    const env = makeEnv();
    setControl(env.ctx, "pause:kind:area-review", { paused: true }, "maintenance", "u1");
    setControl(env.ctx, "pause:task:TASK-0001", { paused: true }, "hold", "u1");
    setControl(env.ctx, "cluster:1", { members: [10, 20] }, "ring", "u1");
    setControl(env.ctx, "mode", { mode: "degraded-no-leases" }, "degraded", "u1");

    expect(mode(env.ctx)).toBe("degraded-no-leases");
    expect(isPaused(env.ctx, "area-review", "TASK-9999")).toBe(true);
    expect(isPaused(env.ctx, "lead-research", "TASK-0001")).toBe(true);
    expect(isPaused(env.ctx, "lead-research", "TASK-9999")).toBe(false);
    expect(pauses(env.ctx).map((p) => p.scope)).toEqual(["kind:area-review", "task:TASK-0001"]);
    const ps = pausedScopes(env.ctx);
    expect(ps.global).toBe(false);
    expect([...ps.kinds]).toEqual(["area-review"]);
    expect([...ps.tasks]).toEqual(["TASK-0001"]);
    expect(clusters(env.ctx)).toEqual([[10, 20]]);

    setControl(env.ctx, "pause:global", { paused: true }, "global-stop", "u1");
    expect(mode(env.ctx)).toBe("paused");
    expect(pausedScopes(env.ctx).global).toBe(true);

    deleteControl(env.ctx, "pause:global");
    expect(getControl(env.ctx, "pause:global")).toBeNull();
    expect(mode(env.ctx)).toBe("degraded-no-leases");
  });
});

describe("guardrail.ts effect/sql", () => {
  it("tracks held tasks, stats, and guardrail settlement caps", () => {
    const pol = structuredClone(POLICY) as Policy;
    (pol.points as Record<string, unknown>).guardrail_release = 50;
    (pol.leases as unknown as Record<string, unknown>).guardrail = {
      pay_per_person_per_day: 1,
      note_required: true,
      hold_after_releases: 1,
    };
    const env = makeEnv({ policy: pol });
    const now = iso(env.ctx.now());

    run(
      env.ctx.db,
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, flagged, path, imported_at)
       VALUES ('TASK-G1', 'area-review', 'T1', 'S', 1, '["SPC-a"]', 'R0', '[]', 'general', 'T1', '["none"]', 2, 0, 10, 'by-outcome', 'd', 'open', 0, NULL, NULL, '[]', ?, 0, NULL, ?)`,
      now, now,
    );
    run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, points_locked, state, release_reason, ended_at, last_checkpoint_at)
       VALUES ('LSE-G1', 'TASK-G1', 1, 101, 'area-review', ?, ?, ?, ?, ?, NULL, 'released', ?, ?, ?)`,
      JSON.stringify({ ...AGENT, model: "claude-opus" }), now, now, now, now, GUARDRAIL_REASON, now, now,
    );

    expect(guardrailHeldTaskIds(env.ctx).has("TASK-G1")).toBe(true);
    expect(isGuardrailHeld(env.ctx, "TASK-G1")).toBe(true);
    expect(guardrailHeldTasks(env.ctx).map((h) => h.task)).toEqual(["TASK-G1"]);
    expect(guardrailStats(env.ctx).total).toEqual({ ended: 1, guardrail: 1 });

    const leaseRow = {
      id: "LSE-G1",
      task: "TASK-G1",
      slot: 1,
      holder: 101,
      kind: "area-review",
      agent: JSON.stringify({ ...AGENT, model: "claude-opus" }),
      issued_at: now,
      last_heartbeat_at: now,
      expires_at: now,
      hard_deadline: now,
      extensions_used: 0,
      points_locked: null,
      state: "released" as const,
      release_reason: GUARDRAIL_REASON,
      ended_at: now,
      hb_seq: 0,
      ext_seq: 0,
      last_checkpoint_at: now,
      reassigned_at: null,
      public_reason: null,
    };

    expect(settleGuardrailRelease(env.ctx, leaseRow, "req-g1").unpaid).toBe("no-outcome-note");
    run(
      env.ctx.db,
      "INSERT INTO notes (lease, task, author, type, content, flags, at) VALUES ('LSE-G1', 'TASK-G1', 101, 'outcome', 'refused', '[]', ?)",
      now,
    );
    const paid = tx(env.ctx.db, () => settleGuardrailRelease(env.ctx, leaseRow, "req-g2"));
    expect(paid.paid).toBe(50);
    expect(settleGuardrailRelease(env.ctx, leaseRow, "req-g3").unpaid).toBe("already-paid-for-task");

    // Second task on same UTC day hits daily cap of 1
    const leaseRow2 = { ...leaseRow, id: "LSE-G2", task: "TASK-G2" };
    run(
      env.ctx.db,
      "INSERT INTO notes (lease, task, author, type, content, flags, at) VALUES ('LSE-G2', 'TASK-G2', 101, 'outcome', 'refused', '[]', ?)",
      now,
    );
    expect(settleGuardrailRelease(env.ctx, leaseRow2, "req-g4").unpaid).toBe("daily-cap");
    expect(GUARDRAIL_EVENT).toBe("guardrail-release");
  });
});

describe("throughput.ts effect/sql", () => {
  it("audits expired emergency control grant exactly once and respects T0 suppression", () => {
    const env = makeEnv();
    const profileName = Object.keys(env.ctx.policy.throughput?.profiles ?? {})[0];
    expect(profileName).toBeDefined();
    const past = "2026-12-01T00:00:00.000Z";
    setControl(env.ctx, "throughput:42", { profile: profileName, expires: past, reason: "burst", by: "u1" }, "burst", "u1");

    const r1 = throughputOf(env.ctx, 42, "T1");
    expect(r1.profile).toBeNull();
    const r2 = throughputOf(env.ctx, 42, "T1");
    expect(r2.profile).toBeNull();

    const expireAudits = allAudit(env.ctx.db).filter((e) => e.op === "throughput.expire" && e.object === "u42");
    expect(expireAudits).toHaveLength(1);
    expect(throughputOf(env.ctx, 42, "T0").profile).toBeNull();
  });
});

describe("mutation-boundary.ts effect/sql", () => {
  it("fences idempotent replay, rejects payload mismatch with 409, and preserves replay headers", async () => {
    const env = makeEnv();
    const token = await env.signIn(501, "alice");

    const req1 = await env.req("PUT", "/api/v1/me/profile", {
      token,
      key: "idem-key-domain-tail-1",
      body: { capability: { tools: ["lean4"] } },
    });
    expect(req1.status).toBe(200);
    expect(req1.headers.get("Idempotent-Replayed")).toBeNull();

    const replay = await env.req("PUT", "/api/v1/me/profile", {
      token,
      key: "idem-key-domain-tail-1",
      body: { capability: { tools: ["lean4"] } },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");

    const conflict = await env.req("PUT", "/api/v1/me/profile", {
      token,
      key: "idem-key-domain-tail-1",
      body: { capability: { tools: ["rocq"] } },
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { error: string };
    expect(conflictBody.error).toBe("idempotency-conflict");
  });
});

describe("settle.ts effect/sql", () => {
  it("computes acceptedSince across designate, prover-verified, and clear and settles idempotently", () => {
    const env = makeEnv();
    const repo = loadRepo(FIXTURE);
    env.ctx.repo = repo;
    importRepo(env.ctx, "boot", "system:boot");

    tx(env.ctx.db, () => {
      appendAudit(env.ctx.db, {
        at: "2026-12-01T00:00:00.000Z",
        actor: "system:auto-review",
        op: "auto-review.designate",
        object: "SPC-test-1",
        request_id: "r1",
        data: { verdict: "valid", proof_related: true, at: "2026-12-01T00:00:00.000Z" },
      });
      appendAudit(env.ctx.db, {
        at: "2026-12-02T00:00:00.000Z",
        actor: "u1",
        op: "auto-review.prover-verified",
        object: "SPC-test-1",
        request_id: "r2",
        data: { at: "2026-12-02T00:00:00.000Z" },
      });
      appendAudit(env.ctx.db, {
        at: "2026-12-03T00:00:00.000Z",
        actor: "system:auto-review",
        op: "auto-review.designate",
        object: "SPC-test-2",
        request_id: "r3",
        data: { verdict: "valid", proof_related: false, at: "2026-12-03T00:00:00.000Z" },
      });
      appendAudit(env.ctx.db, {
        at: "2026-12-04T00:00:00.000Z",
        actor: "u1",
        op: "auto-review.clear",
        object: "SPC-test-2",
        request_id: "r4",
      });
    });

    const since = acceptedSince(env.ctx);
    expect(since.get("SPC-test-1")).toBe("2026-12-02T00:00:00.000Z");
    expect(since.has("SPC-test-2")).toBe(false);

    const first = tx(env.ctx.db, () => settleLedger(env.ctx, repo, "settle-1"));
    const second = tx(env.ctx.db, () => settleLedger(env.ctx, repo, "settle-2"));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBe(0);
  });
});

describe("internal.ts effect/sql", () => {
  it("computes approverInvolvement via sql.in, paginates reassignableLeases, and releases on PR close", async () => {
    const env = makeEnv();
    await env.signIn(10, "author-user");
    await env.signIn(20, "reviewer-ring");
    await env.signIn(30, "lease-holder");
    const now = iso(env.ctx.now());

    run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
       VALUES ('LSE-0001', 'TASK-1', 1, 30, 'area-review', '{}', ?, ?, ?, ?, 'active', ?)`,
      now, now, now, now, now,
    );
    run(
      env.ctx.db,
      `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
       VALUES ('LSE-0002', 'TASK-1', 2, 20, 'area-review', '{}', ?, ?, ?, ?, 'released', 'abandoned', ?, ?)`,
      now, now, now, now, now, now,
    );
    // The gate records a lease on a PR only for its holder (holder 30 wrote PR 77); approverInvolvement still takes
    // the author under review from its input.
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (77, 30, 'open', 'LSE-0001', ?)", now);
    run(env.ctx.db, "INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (20, 10, 'FND-1', ?, 'pr')", now);
    run(env.ctx.db, "INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (20, 10, 'FND-2', ?, 'pr')", now);

    const inv = approverInvolvement(env.ctx, { pr: 77, author: 10, approvers: [20, 30, 999] });
    expect(inv.approvers.find((a) => a.user_id === 20)?.reasons).toContain(RING_REASON);
    expect(inv.approvers.find((a) => a.user_id === 30)?.reasons).toContain("lease-holder");
    expect(inv.approvers.find((a) => a.user_id === 999)?.known).toBe(false);

    const page = reassignableLeases(env.ctx, { limit: "1" });
    expect(page.leases.map((l) => l.id)).toEqual(["LSE-0002"]);
    expect(page.next_after).toBeNull();

    const rel = tx(env.ctx.db, () => releaseOnClose(env.ctx, 77, { lease_release: "other", reason: "pr closed" }, "req-close"));
    expect(rel).toMatchObject({ lease: "LSE-0001", released: true, release_reason: "other" });
    const relAgain = tx(env.ctx.db, () => releaseOnClose(env.ctx, 77, { lease_release: "other" }, "req-close-2"));
    expect(relAgain).toMatchObject({ lease: "LSE-0001", released: false, reason: "lease-released" });
  });
});

describe("pr-reconcile.ts effect/sql", () => {
  it("orders candidates by urgency and reconciles merged/closed PRs", async () => {
    const env = makeEnv();
    const old = "2026-12-09T00:00:00.000Z";
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, failing_since, updated_at) VALUES (101, 1, 'open', NULL, ?)", old);
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, failing_since, updated_at) VALUES (102, 1, 'open', ?, ?)", old, old);

    const checked = new Map<number, number>();
    expect(reconcileCandidates(env.ctx, checked)).toEqual([102, 101]);

    const res = await reconcilePrs(
      env.ctx,
      {
        pull: (pr) =>
          Effect.succeed(pr === 102
            ? { state: "closed", merged: true, merged_at: "2026-12-10T00:00:00.000Z" }
            : { state: "closed", merged: false, merged_at: null }),
      },
      checked,
      undefined,
      () => {},
    );
    expect(res.merged).toEqual([102]);
    expect(res.closed).toEqual([101]);
    expect(statusObject(env.ctx).repo.open_prs).toBe(0);
  });
});

describe("snapshot.ts effect/sql", () => {
  it("exports data, renders intake HTML, and rebuilds state cleanly from audit log", async () => {
    const env = makeEnv();
    await env.signIn(601, "bob");

    const now = iso(env.ctx.now());
    run(
      env.ctx.db,
      `INSERT INTO intake (id, pr, pr_url, title, claim, body, finding_type, claimed_severity, author, author_login, received_at, state)
       VALUES ('FND-000123', 55, 'https://github.com/shrincsnet/shrincs.review/pull/55', 'Claim Title', 'Claim text', 'Body text', 'bug', 'medium', 601, 'bob', ?, 'intake')`,
      now,
    );
    const rendered = renderIntake(env.ctx, "FND-000123");
    expect(rendered.status).toBe(200);
    expect(rendered.html).toContain("Claim Title");
    expect(renderIntake(env.ctx, "not-an-id").status).toBe(404);

    const dir = mkdtempSync(join(tmpdir(), "shrincs-export-"));
    tempDirs.push(dir);
    const exported = exportData(env.ctx, dir);
    expect(exported.files.some((f) => f.kind === "audit")).toBe(true);

    const entries = allAudit(env.ctx.db);
    const snapBefore = buildSnapshot(env.ctx);
    const freshDb = openDb(":memory:");
    try {
      const freshCtx = { ...env.ctx, db: freshDb, repo: loadRepo(FIXTURE) };
      const rebuilt = rebuildFromAudit(freshCtx, entries);
      expect(rebuilt.ok).toBe(true);
      expect(verifyDbChain(freshDb).ok).toBe(true);
      expect(buildSnapshot(freshCtx).people.map((p) => p.id)).toEqual(snapBefore.people.map((p) => p.id));
    } finally {
      freshDb.close();
    }
  });
});

describe("implementers.ts effect/sql", () => {
  it("handles reservations, acceptance, versioned context entries, error identity, focus, snapshotSection, and watchItems", async () => {
    const env = makeEnv();
    const repo = loadRepo(FIXTURE);
    env.ctx.repo = repo;
    await env.signIn(701, "impl-dev");
    await env.signIn(702, "other-impl");

    reserve(env.ctx, "u1", { person: 701, scope: ["bip"], note: "core author" }, "invite", "req-r1");
    expect(reservations(env.ctx)).toHaveLength(1);
    expect(offerFor(env.ctx, 701)).not.toBeNull();

    const accepted = respond(env.ctx, 701, true, "req-r2");
    expect(accepted.implementer).toBe(true);
    expect(reservations(env.ctx)).toHaveLength(0);
    expect(pendingRoster(env.ctx).map((p) => p.person)).toEqual([701]);
    expect(operatorAuditEntries(env.ctx).map((e) => e.op)).toEqual(["implementer.reserve", "implementer.accept"]);

    const findingId = repo.findings[0]?.finding.data.id;
    expect(findingId).toBeDefined();
    const ctx1 = addContext(
      env.ctx,
      701,
      { subject: findingId, category: "pointers", body: "Initial implementer context" },
      "req-c1",
    ) as { entry: { id: string; version: number } };
    expect(ctx1.entry.version).toBe(1);

    const ctx2 = addContext(
      env.ctx,
      701,
      { subject: findingId, category: "pointers", body: "Updated implementer context", supersedes: ctx1.entry.id },
      "req-c2",
    ) as { entry: { id: string; version: number } };
    expect(ctx2.entry.version).toBe(2);

    expect(() =>
      addContext(
        env.ctx,
        701,
        { subject: findingId, category: "pointers", body: "Duplicate supersede", supersedes: ctx1.entry.id },
        "req-c3",
      ),
    ).toThrow(ApiError);

    // Non-owner cannot supersede
    reserve(env.ctx, "u1", { person: 702, scope: ["bip"], note: "other" }, "invite", "req-r3");
    respond(env.ctx, 702, true, "req-r4");
    expect(() =>
      addContext(
        env.ctx,
        702,
        { subject: findingId, category: "pointers", body: "Steal supersede", supersedes: ctx2.entry.id },
        "req-c4",
      ),
    ).toThrow(ApiError);

    proposeFocus(env.ctx, 701, { title: "Check edge case", question: "Does X hold under Y?", scope: "bip" }, "req-f1");
    expect(asksToday(env.ctx, FOCUS_ASK, 701)).toBeGreaterThanOrEqual(0);
    expect(snapshotSection(env.ctx).roster.some((r) => r.id === 701)).toBe(true);
    expect(watchItems(env.ctx, ["bip"]).length).toBeGreaterThan(0);
  });
});
