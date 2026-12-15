// Regression tests for the effect/sql migration of api/src/ops.ts.
// Verifies runSqlRead / runSqlSync behavior, .raw change-count gates, synchronous db.tx atomicity & rollback
// (no nested sql.withTransaction), webhook/event handling, ledger/settlement interactions, error identity, and
// diagnostic redaction.
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import { all, get, run, tx } from "../src/db.ts";
import { claimTask } from "../src/leases.ts";
import {
  acceptAnswer,
  approveRunner,
  confirmHuman,
  consumeQuota,
  control,
  handleEvent,
  listControls,
  me,
  myLedger,
  postLedger,
  reassign,
  recordDelivery,
  report,
  reverseLedger,
  revoke,
  updateProfile,
  verifyLease,
} from "../src/ops.ts";
import { ApiError, HOUR, iso } from "../src/util.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const PROFILE = {
  tracks: ["general", "cryptography"],
  tools: ["python", "rust"],
  time_budget_minutes: 45,
  languages: ["ts", "rust"],
};

async function setupUser(env: TestEnv, id: number, login: string, opts: { badge?: boolean; tier?: string } = {}): Promise<void> {
  await env.signIn(id, login);
  if (opts.tier) {
    run(env.ctx.db, "UPDATE people SET tier = ? WHERE id = ?", opts.tier, id);
  }
  if (opts.badge) {
    env.ctx.governance.badges.push({ id, login, path: 1, reason: "test", granted_by: "maint", date: "2026-12-01" });
  }
}

describe("ops.ts effect/sql migration regressions", () => {
  it("updates profile via runSqlSync and reads lease counters in me() via runSqlRead", async () => {
    const env = makeEnv();
    await setupUser(env, 101, "alice");
    const updated = updateProfile(env.ctx, 101, PROFILE, "req-prof");
    expect(updated).toEqual({ capability: PROFILE });

    const now = env.ctx.now();
    const recent = iso(new Date(now.getTime() - 2 * HOUR));
    const old = iso(new Date(now.getTime() - 48 * HOUR));

    // Seed 1 active, 1 non-submitted release within 24h, 1 non-submitted release >24h, 1 submitted release, 2 fulfilled.
    const insertLease = (id: string, state: string, releaseReason: string | null, endedAt: string | null) => {
      run(
        env.ctx.db,
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at)
         VALUES (?, 'TASK-000001', 1, 101, 'area-review', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        JSON.stringify(AGENT),
        old,
        old,
        recent,
        recent,
        state,
        releaseReason,
        endedAt,
        old,
      );
    };
    insertLease("LSE-1", "active", null, null);
    insertLease("LSE-2", "released", "abandoned", recent);
    insertLease("LSE-3", "released", "abandoned", old);
    insertLease("LSE-4", "released", "submitted", recent);
    insertLease("LSE-5", "fulfilled", null, recent);
    insertLease("LSE-6", "fulfilled", null, old);

    const view = me(env.ctx, 101, "req-me");
    expect(view.counters).toEqual({
      active_leases: 1,
      non_submitted_releases_24h: 1,
      fulfilled_leases: 2,
    });
    expect(view.capability).toEqual(PROFILE);
    expect(allAudit(env.ctx.db).some((a) => a.op === "person.profile" && a.object === "u101")).toBe(true);
  });

  it("preserves postLedger sequencing, reversal error identity, and balance calculation", async () => {
    const env = makeEnv();
    await setupUser(env, 201, "bob");

    const seq1 = postLedger(env.ctx, { person: 201, centipoints: 150, event: "review-matched", subject: "REV-000001" }, "internal:outcome", "req-l1");
    const seq2 = postLedger(env.ctx, { person: 201, centipoints: 50, event: "review-matched", subject: "REV-000002" }, "internal:outcome", "req-l2");
    expect(seq1).toBe(1);
    expect(seq2).toBe(2);

    const revSeq = reverseLedger(env.ctx, seq1, "internal:outcome", "req-rev1");
    expect(revSeq).toBe(3);

    const ledger = myLedger(env.ctx, 201) as { total_centipoints: number; entries: unknown[] };
    expect(ledger.total_centipoints).toBe(50);
    expect(ledger.entries).toHaveLength(3);

    // Double-reversal preserves exact ApiError identity.
    try {
      reverseLedger(env.ctx, seq1, "internal:outcome", "req-rev2");
      expect.unreachable("should throw already-reversed");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).category).toBe("invalid-input");
      expect((e as ApiError).reason).toBe("already-reversed");
    }

    // Missing seq preserves 404 ApiError identity.
    try {
      reverseLedger(env.ctx, 9999, "internal:outcome", "req-rev-missing");
      expect.unreachable("should throw not-found");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).httpStatus).toBe(404);
      expect((e as ApiError).reason).toBe("not-found: ledger entry");
    }
  });

  it("writes report + triage proposal atomically and preserves badge actions (confirmHuman, acceptAnswer)", async () => {
    const env = makeEnv();
    await setupUser(env, 301, "carol", { badge: true });
    await setupUser(env, 302, "dave", { badge: true });

    const rpt = report(env.ctx, 301, "prior-work", { object_id: "FND-000001", url: "https://example.com/prior", reason: "already published" }, "req-rpt") as {
      report: string;
      triage_proposal: string;
      state: string;
    };
    expect(rpt.state).toBe("open");
    expect(get(env.ctx.db, "SELECT id FROM reports WHERE id = ?", rpt.report)).toBeTruthy();
    expect(get(env.ctx.db, "SELECT id FROM triage_proposals WHERE id = ?", rpt.triage_proposal)).toBeTruthy();

    // Seed a lease_id reservation for carol.
    run(env.ctx.db, "INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES ('REV-000123', 'LSE-X', 'REV', 301, '2026-12-13T00:00:00.000Z')");

    const c1 = confirmHuman(env.ctx, 301, "REV-000123", "req-c1");
    const c2 = confirmHuman(env.ctx, 301, "REV-000123", "req-c2");
    expect(c2).toEqual(c1);

    // Another badge holder cannot confirm the same review.
    expect(() => confirmHuman(env.ctx, 302, "REV-000123", "req-c3")).toThrow(/confirmed-by-another-person/);
    // Unassigned review is refused.
    expect(() => confirmHuman(env.ctx, 301, "REV-000999", "req-c4")).toThrow(/review-not-assigned-to-caller/);

    // acceptAnswer queues once and replays identically.
    const a1 = acceptAnswer(env.ctx, 301, 42, { comment_id: "DC_kwDO123" }, "req-a1");
    const a2 = acceptAnswer(env.ctx, 301, 42, { comment_id: "DC_kwDO123" }, "req-a2");
    expect(a2).toEqual(a1);
    expect(all<{ id: string }>(env.ctx.db, "SELECT id FROM bot_requests")).toHaveLength(1);
  });

  it("preserves approveRunner and recordDelivery .raw change-count idempotency gates", async () => {
    const env = makeEnv();
    await setupUser(env, 401, "maint");
    const sha = "a".repeat(40);

    const first = approveRunner(env.ctx, 401, 77, { head_sha: sha, reason: "reviewed diff" }, "req-ap1");
    const second = approveRunner(env.ctx, 401, 77, { head_sha: sha, reason: "reviewed diff again" }, "req-ap2");
    expect(first).toEqual({ pr: 77, head_sha: sha, approved: true });
    expect(second).toEqual({ pr: 77, head_sha: sha, approved: true });

    const approveAudits = allAudit(env.ctx.db).filter((a) => a.op === "runner.approve" && a.object === "PR#77");
    expect(approveAudits).toHaveLength(1);

    // recordDelivery succeeds once, then throws 409 idempotency-conflict on duplicate.
    recordDelivery(env.ctx, "deliv-1");
    try {
      recordDelivery(env.ctx, "deliv-1");
      expect.unreachable("duplicate delivery should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).category).toBe("idempotency-conflict");
      expect((e as ApiError).httpStatus).toBe(409);
      expect((e as ApiError).reason).toBe("duplicate-delivery");
    }
  });

  it("preserves reassign, revoke, control (pause/resume/suspend/unsuspend/redact), and listControls", async () => {
    const env = makeEnv();
    await setupUser(env, 501, "eve", { tier: "T2" });
    updateProfile(env.ctx, 501, PROFILE, "req-p");
    const lease = claimTask(env.ctx, 501, { task_id: "TASK-000001", agent: AGENT }, "req-claim") as { lease: { id: string } };
    const leaseId = lease.lease.id;

    // Revoke active lease, then replay.
    const rev1 = revoke(env.ctx, "u1", leaseId, { reason: "policy violation" }, "req-rev1");
    expect(rev1.replayed).toBeUndefined();
    const rev2 = revoke(env.ctx, "u1", leaseId, { reason: "policy violation" }, "req-rev2");
    expect(rev2.replayed).toBe(true);

    // Reassign an expired lease reopens a 'done' task.
    run(env.ctx.db, "UPDATE leases SET state = 'expired', reassigned_at = NULL WHERE id = ?", leaseId);
    run(env.ctx.db, "UPDATE tasks SET base_state = 'done' WHERE id = 'TASK-000001'");
    const re1 = reassign(env.ctx, "u1", leaseId, { reason: "slot freed" }, "req-re1");
    expect(re1.state).toBe("requeued");
    expect(get<{ base_state: string }>(env.ctx.db, "SELECT base_state FROM tasks WHERE id = 'TASK-000001'")?.base_state).toBe("open");
    const re2 = reassign(env.ctx, "u1", leaseId, { reason: "slot freed" }, "req-re2");
    expect(re2.replayed).toBe(true);

    // Pause and resume a task via control.
    control(env.ctx, 1, { action: "pause", scope: "task:TASK-000001", reason: "investigating" }, "req-pause");
    expect(get<{ base_state: string }>(env.ctx.db, "SELECT base_state FROM tasks WHERE id = 'TASK-000001'")?.base_state).toBe("paused");
    control(env.ctx, 1, { action: "resume", scope: "task:TASK-000001", reason: "all clear" }, "req-resume");
    expect(get<{ base_state: string }>(env.ctx.db, "SELECT base_state FROM tasks WHERE id = 'TASK-000001'")?.base_state).toBe("open");

    // Suspend revokes active sessions; unsuspend clears suspended_reason.
    control(env.ctx, 1, { action: "suspend", person: 501, reason: "abuse" }, "req-susp");
    expect(get<{ suspended_reason: string | null }>(env.ctx.db, "SELECT suspended_reason FROM people WHERE id = 501")?.suspended_reason).toBe("abuse");
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM sessions WHERE person = 501 AND revoked_at IS NULL")?.n).toBe(0);
    control(env.ctx, 1, { action: "unsuspend", person: 501, reason: "reinstated" }, "req-unsusp");
    expect(get<{ suspended_reason: string | null }>(env.ctx.db, "SELECT suspended_reason FROM people WHERE id = 501")?.suspended_reason).toBeNull();

    // Redact an intake row and check 404 on missing intake row.
    handleEvent(
      env.ctx,
      {
        type: "pr.opened",
        pr: 88,
        author: 501,
        author_login: "eve",
        submission_gate: "passed",
        finding: {
          id: "FND-000088",
          title: "Sensitive title",
          claim: "Sensitive claim",
          body: "Sensitive body",
          finding_type: "spec-bug",
          claimed_severity: "high",
        },
      },
      "req-ev-open",
    );
    const red = control(env.ctx, 1, { action: "redact", object: "FND-000088", category: "pii", reason: "contains pii" }, "req-redact");
    expect(red.object).toBe("FND-000088");
    const redactedRow = get<{ state: string; title: string; claim: string; body: string }>(env.ctx.db, "SELECT state, title, claim, body FROM intake WHERE id = 'FND-000088'");
    expect(redactedRow).toEqual({ state: "redacted", title: "[redacted]", claim: "", body: "" });
    expect(() => control(env.ctx, 1, { action: "redact", object: "FND-MISSING", category: "pii", reason: "missing" }, "req-redact-404")).toThrow(/not-found/);

    // listControls returns sorted controls.
    control(env.ctx, 1, { action: "mode", mode: "degraded-no-leases", reason: "maintenance" }, "req-mode");
    control(env.ctx, 1, { action: "cap", scope: "tier:T1", leases: 1, reason: "throttle" }, "req-cap");
    const listed = listControls(env.ctx) as { controls: Array<{ scope: string }> };
    const scopes = listed.controls.map((c) => c.scope);
    expect(scopes).toEqual([...scopes].sort());
    expect(scopes).toContain("cap:tier:T1");
    expect(scopes).toContain("mode");
  });

  it("handles webhook events (pr.opened/synchronized/checks/closed/merged, review.result, advisory, orchestrator.run)", async () => {
    const env = makeEnv();
    await setupUser(env, 601, "frank", { tier: "T2" });

    // pr.opened with failing checks + passed gate creates prs + intake.
    handleEvent(
      env.ctx,
      {
        type: "pr.opened",
        pr: 91,
        author: 601,
        author_login: "frank",
        checks: "failing",
        submission_gate: "passed",
        finding: {
          id: "FND-000091",
          title: "Bug 91",
          claim: "Claim 91",
          body: "Body 91",
          finding_type: "spec-bug",
          claimed_severity: "medium",
        },
      },
      "req-e1",
    );
    const prRow1 = get<{ state: string; failing_since: string | null }>(env.ctx.db, "SELECT state, failing_since FROM prs WHERE pr = 91");
    expect(prRow1?.state).toBe("open");
    expect(prRow1?.failing_since).toBeTruthy();

    // pr.checks success clears failing_since on open PR.
    handleEvent(env.ctx, { type: "pr.checks", pr: 91, conclusion: "success" }, "req-e2");
    expect(get<{ failing_since: string | null }>(env.ctx.db, "SELECT failing_since FROM prs WHERE pr = 91")?.failing_since).toBeNull();

    // pr.synchronized with submission_gate=failed moves intake -> intake-rejected.
    handleEvent(
      env.ctx,
      {
        type: "pr.synchronized",
        pr: 91,
        author: 601,
        submission_gate: "failed",
        finding: {
          id: "FND-000091",
          title: "Bug 91",
          claim: "Claim 91",
          finding_type: "spec-bug",
          claimed_severity: "medium",
        },
      },
      "req-e3",
    );
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM intake WHERE id = 'FND-000091'")?.state).toBe("intake-rejected");

    // pr.merged marks prs=merged, intake=merged, records merges row; late pr.synchronized is ignored.
    handleEvent(env.ctx, { type: "pr.merged", pr: 91, subject: "FND-000091" }, "req-e4");
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM prs WHERE pr = 91")?.state).toBe("merged");
    expect(get<{ state: string }>(env.ctx.db, "SELECT state FROM intake WHERE id = 'FND-000091'")?.state).toBe("merged");
    expect(get<{ subject: string }>(env.ctx.db, "SELECT subject FROM merges WHERE subject = 'FND-000091'")?.subject).toBe("FND-000091");

    const late = handleEvent(env.ctx, { type: "pr.synchronized", pr: 91, author: 601, checks: "failing" }, "req-e5");
    expect(late).toEqual({ pr: 91, recorded: false, state: "merged" });

    // pr.checks on merged PR does not set failing_since.
    handleEvent(env.ctx, { type: "pr.checks", pr: 91, conclusion: "failure" }, "req-e6");
    expect(get<{ failing_since: string | null }>(env.ctx.db, "SELECT failing_since FROM prs WHERE pr = 91")?.failing_since).toBeNull();

    // review.result updates review_history and appends audit.
    handleEvent(env.ctx, { type: "review.result", reviewer: 601, authors: [101], subject: "FND-000091", matched: true, violation: false }, "req-e7");
    const rh = get<{ matched: number | null; violation: number }>(env.ctx.db, "SELECT matched, violation FROM review_history WHERE reviewer = 601 AND subject = 'FND-000091'");
    expect(rh).toEqual({ matched: 1, violation: 0 });

    // question.needs-expert inserts idempotently into advisory.
    handleEvent(env.ctx, { type: "question.needs-expert", object: "QST-000001" }, "req-e8");
    handleEvent(env.ctx, { type: "question.needs-expert", object: "QST-000001" }, "req-e9");
    expect(all(env.ctx.db, "SELECT * FROM advisory WHERE kind = 'needs-expert' AND object = 'QST-000001'")).toHaveLength(1);

    // orchestrator.run replaces row and appends audit.
    handleEvent(env.ctx, { type: "orchestrator.run", run: { id: "run-1", ok: true } }, "req-e10");
    handleEvent(env.ctx, { type: "orchestrator.run", run: { id: "run-1", ok: false } }, "req-e11");
    const orow = get<{ data: string }>(env.ctx.db, "SELECT data FROM orchestrator_runs WHERE id = 'run-1'");
    expect(JSON.parse(orow!.data)).toEqual({ id: "run-1", ok: false });
  });

  it("preserves consumeQuota accounting/replays/approvals and verifyLease reservation checks", async () => {
    const env = makeEnv();
    await setupUser(env, 701, "grace", { tier: "T1" });
    updateProfile(env.ctx, 701, PROFILE, "req-p");
    env.ctx.config.jobQuotaPerDay = 1;

    const q1 = consumeQuota(env.ctx, { job_id: "job-1", person: 701 }, "req-q1");
    expect(q1).toMatchObject({ job_id: "job-1", allowed: true, reason: "ok", remaining: 0 });

    // Replay returns stored decision without consuming again.
    const q1Replay = consumeQuota(env.ctx, { job_id: "job-1", person: 701 }, "req-q1r");
    expect(q1Replay).toMatchObject({ job_id: "job-1", allowed: true, reason: "ok", remaining: 0, replayed: true });

    // Second job hits quota-exhausted; non-finite body.pr does not crash runSqlRead.
    const q2 = consumeQuota(env.ctx, { job_id: "job-2", person: 701, pr: Number.NaN, head_sha: "b".repeat(40) }, "req-q2");
    expect(q2).toMatchObject({ job_id: "job-2", allowed: false, reason: "quota-exhausted", remaining: 0 });

    // Maintainer-approved SHA bypasses quota.
    const sha = "c".repeat(40);
    approveRunner(env.ctx, 1, 55, { head_sha: sha, reason: "approved for test" }, "req-app");
    const q3 = consumeQuota(env.ctx, { job_id: "job-3", person: 701, pr: 55, head_sha: sha }, "req-q3");
    expect(q3).toMatchObject({ job_id: "job-3", allowed: true, reason: "maintainer-approved-sha" });

    // verifyLease checks lease_ids and holder tier.
    const claimed = claimTask(env.ctx, 701, { task_id: "TASK-000001", agent: AGENT }, "req-cl") as { lease: { id: string; reserved_ids?: string[] } };
    const leaseId = claimed.lease.id;
    run(env.ctx.db, "INSERT OR IGNORE INTO lease_ids (id, lease, prefix, person, at) VALUES ('FND-000701', ?, 'FND', 701, '2026-12-13T00:00:00.000Z')", leaseId);
    run(env.ctx.db, "INSERT OR IGNORE INTO lease_ids (id, lease, prefix, person, at) VALUES ('FND-000700', 'LSE-OTHER', 'FND', 701, '2026-12-13T00:00:00.000Z')");

    const vOk = verifyLease(env.ctx, { lease: leaseId, holder: "701", finding: "FND-000701" });
    expect(vOk.valid).toBe(true);
    expect(vOk.holder_tier).toBe("T1");
    expect(vOk.reserved_ids).toContain("FND-000701");
    expect(vOk.holder_reserved_ids).toEqual([...vOk.holder_reserved_ids!].sort());

    const vBadFinding = verifyLease(env.ctx, { lease: leaseId, holder: "701", finding: "FND-999999" });
    expect(vBadFinding.valid).toBe(false);
    expect(vBadFinding.reason).toBe("finding-id-not-reserved");

    const vBadHolder = verifyLease(env.ctx, { lease: leaseId, holder: "999" });
    expect(vBadHolder.valid).toBe(false);
    expect(vBadHolder.reason).toBe("holder-mismatch");
  });

  it("rolls back synchronously inside db.tx without nested sql.withTransaction and redacts SQL diagnostics", async () => {
    const env = makeEnv();
    await setupUser(env, 801, "heidi");

    // Verify db.tx rollback unwinds runSqlSync writes cleanly.
    expect(() =>
      tx(env.ctx.db, () => {
        postLedger(env.ctx, { person: 801, centipoints: 100, event: "review-matched", subject: "REV-ROLLBACK" }, "test", "req-rb");
        throw new Error("forced-rollback");
      }),
    ).toThrow("forced-rollback");
    expect(all(env.ctx.db, "SELECT * FROM ledger WHERE subject = 'REV-ROLLBACK'")).toHaveLength(0);
    expect(allAudit(env.ctx.db).filter((a) => a.object === "REV-ROLLBACK")).toHaveLength(0);

    // Verify diagnostic warnings never leak SQL text or bind parameter values on failure.
    const warnSpy = fakeSqliteDiagnostics(env.ctx.db).warn;
    const secretSentinel = "SECRET_BIND_VALUE_SHOULD_NEVER_LOG";
    run(env.ctx.db, "DROP TABLE deliveries");
    expect(() => recordDelivery(env.ctx, secretSentinel)).toThrow();
    await Promise.resolve();
    for (const call of warnSpy.mock.calls) {
      const rendered = JSON.stringify(call);
      expect(rendered).not.toContain(secretSentinel);
      expect(rendered).not.toContain("INSERT OR IGNORE INTO deliveries");
    }
  });
});
