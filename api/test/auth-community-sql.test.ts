// Regression tests for the effect/sql migration of api/src/auth.ts, api/src/people.ts,
// api/src/questions.ts, and api/src/bugreport.ts.
// Verifies runSqlRead / runSqlSync behavior, synchronous db.tx fencing (no nested sql.withTransaction),
// spy-safety and error identity, parameterized sql.in bindings, .raw changes checks, and log redaction.
import { afterEach, describe, expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import {
  REPLAY_MS,
  RETIRED_KEEP_MS,
  createSession,
  devicePoll,
  deviceStart,
  listSessions,
  refreshSession,
  revokeSession,
  sessionByAccess,
} from "../src/auth.ts";
import { BUG_LIMITS, fileBug, previewBug, type IssueFiler } from "../src/bugreport.ts";
import { setControl } from "../src/controls.ts";
import { all, get, openDb, run, tx, type Db } from "../src/db.ts";
import { control } from "../src/ops.ts";
import {
  isImplementerId,
  limits,
  newAccountAllowance,
  personRow,
  probation,
  publicImplementer,
  refreshAllTiers,
  requirePerson,
  upsertFromViewer,
} from "../src/people.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import {
  askQuestion,
  duplicateOf,
  questionViews,
  queueView,
  reviewQuestions,
} from "../src/questions.ts";
import { ApiError, DAY, GUARDRAIL_REASON, iso, sha256 } from "../src/util.ts";
import { AGENT, makeEnv } from "./helpers.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

afterEach(() => vi.restoreAllMocks());

function seedPerson(
  db: Db,
  id: number,
  login: string,
  opts: { tier?: string; createdAt?: string; tierInputs?: Record<string, unknown>; suspendedReason?: string | null } = {},
): void {
  const now = "2026-12-10T00:00:00.000Z";
  const createdAt = opts.createdAt ?? "2020-01-01T00:00:00.000Z";
  const tier = opts.tier ?? "T1";
  const inputs = JSON.stringify(opts.tierInputs ?? { account_age_days: 2000, contributions: 50, distinct_months: 6, entry_bar_met: true });
  run(
    db,
    "INSERT INTO people (id, login, created_at, tier, tier_inputs, tier_checked_at, suspended_reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    login,
    createdAt,
    tier,
    inputs,
    now,
    opts.suspendedReason ?? null,
    now,
  );
}

function seedLeaseRow(
  db: Db,
  id: string,
  taskId: string,
  holder: number,
  state: string,
  releaseReason: string | null,
  endedAt: string,
): void {
  run(
    db,
    `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, release_reason, last_checkpoint_at)
     VALUES (?, ?, 1, ?, 'area-review', ?, '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z', '2026-12-09T02:00:00.000Z', '2026-12-09T04:00:00.000Z', ?, ?, ?, '2026-12-09T00:00:00.000Z')`,
    id,
    taskId,
    holder,
    JSON.stringify(AGENT),
    state,
    endedAt,
    releaseReason,
  );
}

function makeMockFiler(overrides: Partial<IssueFiler> = {}): IssueFiler {
  return {
    hasIssuesWrite: async () => true,
    searchOpenBugs: async () => [],
    searchOpenIssues: async () => [],
    create: async () => ({ number: 701, url: "https://github.com/shrincsnet/shrincs.review/issues/701" }),
    comment: async (issue) => ({ url: `https://github.com/shrincsnet/shrincs.review/issues/${issue}#issuecomment-1` }),
    ...overrides,
  };
}

describe("auth.ts effect/sql migration", () => {
  it("rejects unknown refresh tokens via read-only pre-check without acquiring BEGIN IMMEDIATE", () => {
    const env = makeEnv();
    const execSpy = vi.spyOn(env.ctx.db, "exec");

    expect(() => refreshSession(env.ctx, "shr_rt_nonexistent_token_value", "req_bad_rt")).toThrowError(ApiError);
    try {
      refreshSession(env.ctx, "shr_rt_nonexistent_token_value", "req_bad_rt");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).category).toBe("unauthenticated");
      expect((err as ApiError).reason).toBe("refresh-token-invalid");
    }
    const txStatements = execSpy.mock.calls.map(([s]) => String(s)).filter((s) => /BEGIN|SAVEPOINT/i.test(s));
    expect(txStatements).toEqual([]);
  });

  it("rotates refresh tokens atomically in one db.tx, retires old hash, and revokes on reuse", () => {
    const env = makeEnv();
    seedPerson(env.ctx.db, 501, "alice");
    const issued = createSession(env.ctx, 501, "contributor", "device");
    expect(sessionByAccess(env.ctx, issued.access_token)?.id).toBe(issued.session_id);

    // Seed an expired retired refresh hash to verify pruning in the same write block.
    const oldAt = iso(new Date(env.ctx.now().getTime() - RETIRED_KEEP_MS - 10_000));
    run(env.ctx.db, "INSERT INTO refresh_retired (hash, session, at) VALUES (?, ?, ?)", "expired_hash_1", issued.session_id, oldAt);

    const execSpy = vi.spyOn(env.ctx.db, "exec");
    const rotated = refreshSession(env.ctx, issued.refresh_token!, "req_rot_1");
    expect(rotated.session_id).toBe(issued.session_id);
    expect(rotated.refresh_token).not.toBe(issued.refresh_token);

    // Exactly one synchronous BEGIN IMMEDIATE + COMMIT; no nested savepoints from sql.withTransaction.
    const txSql = execSpy.mock.calls.map(([s]) => String(s));
    expect(txSql).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);

    const retiredHashes = all<{ hash: string }>(env.ctx.db, "SELECT hash FROM refresh_retired").map((r) => r.hash);
    expect(retiredHashes).toContain(sha256(issued.refresh_token!));
    expect(retiredHashes).not.toContain("expired_hash_1");

    // Advance past the 60s quick-replay window and reuse the old refresh token -> family revoked.
    env.clock.advance(REPLAY_MS + 1000);
    expect(() => refreshSession(env.ctx, issued.refresh_token!, "req_reuse")).toThrowError(ApiError);
    const afterReuse = get<{ revoked_at: string | null }>(env.ctx.db, "SELECT revoked_at FROM sessions WHERE id = ?", issued.session_id);
    expect(afterReuse?.revoked_at).not.toBeNull();
    expect(allAudit(env.ctx.db).some((a) => a.op === "auth.session.revoke" && a.reason === "refresh-token-reuse")).toBe(true);
  });

  it("handles device flow start/slow_down/exchange/list/revoke with exact error identity", async () => {
    const env = makeEnv();
    const started = await deviceStart(env.ctx, "req_dev_start");
    const pollToken = started.poll_token as string;

    // slow_down updates stored interval
    vi.spyOn(env.ctx.github, "pollDeviceFlow").mockResolvedValueOnce({ status: "slow_down", interval: 15 });
    const slow = await devicePoll(env.ctx, pollToken, "req_dev_slow");
    expect(slow).toEqual({ status: 200, body: { status: "pending", interval: 15 } });
    expect(get<{ interval: number }>(env.ctx.db, "SELECT interval FROM device_flows WHERE poll_hash = ?", sha256(pollToken))?.interval).toBe(15);

    // approved exchange creates person + session
    const ghToken = env.gh.addUser(502, "bob");
    vi.spyOn(env.ctx.github, "pollDeviceFlow").mockResolvedValueOnce({ status: "ok", token: ghToken });
    const approved = await devicePoll(env.ctx, pollToken, "req_dev_ok");
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("ok");
    const sid = approved.body.session_id as string;
    expect(listSessions(env.ctx, 502, sid)).toHaveLength(1);

    // revoking another person's session returns 404 ApiError
    expect(() => revokeSession(env.ctx, 999, sid, "req_rev_404")).toThrowError(ApiError);
    try {
      revokeSession(env.ctx, 999, sid, "req_rev_404");
    } catch (err) {
      expect((err as ApiError).httpStatus).toBe(404);
      expect((err as ApiError).category).toBe("invalid-input");
    }

    expect(revokeSession(env.ctx, 502, sid, "req_rev_ok")).toEqual({ session_id: sid, state: "revoked" });
    expect(listSessions(env.ctx, 502)).toHaveLength(0);
  });
});

describe("people.ts effect/sql migration", () => {
  it("preserves db.prepare spy-safety, original error identity, and tx rollback on personRow", () => {
    const env = makeEnv();
    seedPerson(env.ctx.db, 601, "carol", { tier: "T2" });

    const prepareSpy = vi.spyOn(env.ctx.db, "prepare");
    expect(personRow(env.ctx, 601)?.login).toBe("carol");
    expect(prepareSpy.mock.calls.filter(([sql]) => /\bFROM people\b/i.test(sql))).toHaveLength(1);

    expect(() =>
      tx(env.ctx.db, () => {
        run(env.ctx.db, "UPDATE people SET login = 'carol-mutated' WHERE id = 601");
        prepareSpy.mockImplementationOnce(() => {
          throw new Error("custom personRow failure");
        });
        personRow(env.ctx, 601);
      }),
    ).toThrow("custom personRow failure");

    // Enclosing db.tx rolled back cleanly.
    expect(personRow(env.ctx, 601)?.login).toBe("carol");
  });

  it("parameterizes sql.in for hoarding release_reason exclusions and evaluates probation + refreshAllTiers", () => {
    const env = makeEnv();
    seedPerson(env.ctx.db, 602, "dave", { tier: "T1", createdAt: iso(new Date(env.ctx.now().getTime() - 10 * DAY)) });
    const p = requirePerson(env.ctx, 602);
    const taskId = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks LIMIT 1")!.id;
    const endedAt = iso(env.ctx.now());

    // Excluded reasons (submitted, guardrail, system release reasons) must NOT trigger hoarding penalty.
    const systemReasons = env.ctx.policy.leases.system_release_reasons ?? [];
    seedLeaseRow(env.ctx.db, "LSE-excl-1", taskId, 602, "released", "submitted", endedAt);
    seedLeaseRow(env.ctx.db, "LSE-excl-2", taskId, 602, "released", GUARDRAIL_REASON, endedAt);
    for (let i = 0; i < systemReasons.length; i++) {
      seedLeaseRow(env.ctx.db, `LSE-excl-sys-${i}`, taskId, 602, "released", systemReasons[i]!, endedAt);
    }
    expect(limits(env.ctx, p).lease_penalty).toBe(false);

    // Also works when system_release_reasons is empty.
    const savedSystem = env.ctx.policy.leases.system_release_reasons;
    env.ctx.policy.leases.system_release_reasons = [];
    expect(limits(env.ctx, p).lease_penalty).toBe(false);
    env.ctx.policy.leases.system_release_reasons = savedSystem;

    // Voluntary non-submitted releases above threshold trigger hoarding penalty.
    const threshold = env.ctx.policy.leases.hoarding.non_submitted_releases_per_7d;
    for (let i = 0; i <= threshold; i++) {
      seedLeaseRow(env.ctx.db, `LSE-vol-${i}`, taskId, 602, "released", "abandoned", endedAt);
    }
    expect(limits(env.ctx, p).lease_penalty).toBe(true);

    // newAccountAllowance counts all leases held by the person.
    const allowance = newAccountAllowance(env.ctx, p);
    if (allowance) {
      expect(allowance.used).toBeGreaterThan(threshold);
    }

    // refreshAllTiers runs 3 bulk reads and skips redundant writes when unchanged.
    const updateCountBefore = refreshAllTiers(env.ctx, "req_refresh_1");
    expect(updateCountBefore).toBe(0);
    const prepareSpy = vi.spyOn(env.ctx.db, "prepare");
    expect(refreshAllTiers(env.ctx, "req_refresh_2")).toBe(0);
    const updates = prepareSpy.mock.calls.filter(([sql]) => /^\s*UPDATE people\b/i.test(sql));
    expect(updates).toHaveLength(0);
    prepareSpy.mockRestore();

    // probation triggers on negative centipoints below policy threshold without writing a marker on reads.
    run(env.ctx.db, "INSERT INTO ledger (person, event, subject, centipoints, policy_version, at) VALUES (602, 'finding-refuted', 'FND-1', -100000, 'v1', ?)", endedAt);
    const prob = probation(env.ctx, requirePerson(env.ctx, 602));
    expect(prob.on).toBe(true);
    expect(requirePerson(env.ctx, 602).probation_started).toBeNull();

    // upsertFromViewer updates login and implementer_accepted reads work.
    const up = upsertFromViewer(env.ctx, { databaseId: 602, login: "dave-renamed", createdAt: "2020-01-01T00:00:00.000Z", contributionsByMonth: {} });
    expect(up.created).toBe(false);
    expect(up.person.login).toBe("dave-renamed");
    run(env.ctx.db, "INSERT INTO implementer_accepted (person, scope, at) VALUES (602, '[\"bip\"]', ?)", endedAt);
    expect(isImplementerId(env.ctx, 602)).toBe(true);
    expect(publicImplementer(env.ctx, 602)?.source).toBe("accepted");
  });

  it("excludes already-reported releases from hoarding penalty (#37697) and scales max_picked_leases under penalty (#38015)", async () => {
    const env = makeEnv();
    const endedAt = iso(env.ctx.now());
    const taskId = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks WHERE base_state = 'open' AND kind = 'area-review' LIMIT 1")!.id;
    const threshold = env.ctx.policy.leases.hoarding.non_submitted_releases_per_7d;

    // #37697: already-reported releases above threshold must NOT trigger hoarding penalty or cut self-pick allowance.
    seedPerson(env.ctx.db, 603, "erin", { tier: "T1" });
    for (let i = 0; i <= threshold + 2; i++) {
      seedLeaseRow(env.ctx.db, `LSE-ar-${i}`, taskId, 603, "released", "already-reported", endedAt);
    }
    const erinLimits = limits(env.ctx, requirePerson(env.ctx, 603));
    expect(erinLimits.lease_penalty).toBe(false);
    expect(erinLimits.leases).toBe(12);
    expect(erinLimits.max_picked_leases).toBe(6);

    // #38015: under hoarding penalty, max_picked_leases scales from penalized leases (11 -> 5), not forced to 0.
    seedPerson(env.ctx.db, 604, "frank", { tier: "T1" });
    for (let i = 0; i <= threshold; i++) {
      seedLeaseRow(env.ctx.db, `LSE-pen-${i}`, taskId, 604, "released", "abandoned", endedAt);
    }
    const frankLimits = limits(env.ctx, requirePerson(env.ctx, 604));
    expect(frankLimits.lease_penalty).toBe(true);
    expect(frankLimits.leases).toBe(11);
    expect(frankLimits.max_picked_leases).toBe(5);

    // #38015: when penalized allowance drops to 1 lease, max_picked_leases is 0 and claim returns the accurate message.
    const tok = await env.signIn(605, "grace");
    expect((await env.req("PUT", "/api/v1/me/profile", { token: tok, body: { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } } })).status).toBe(200);
    for (let i = 0; i <= threshold; i++) {
      seedLeaseRow(env.ctx.db, `LSE-pen1-${i}`, taskId, 605, "released", "abandoned", endedAt);
    }
    setControl(env.ctx, "cap:person:605", { leases: 2 }, "test", "admin");
    const graceLimits = limits(env.ctx, requirePerson(env.ctx, 605));
    expect(graceLimits.lease_penalty).toBe(true);
    expect(graceLimits.leases).toBe(1);
    expect(graceLimits.max_picked_leases).toBe(0);

    const refused = await env.req("POST", "/api/v1/leases/claim", { token: tok, body: { task: taskId, agent: AGENT } });
    expect(refused.status).toBe(403);
    const body = (await refused.json()) as { error: string; reason: string };
    expect(body.error).toBe("limit-reached");
    expect(body.reason).toBe("picked-leases: self-picking is unavailable under your current 1-lease allowance; use POST /api/v1/leases/next");
  });

  it("clears hoarding lease_penalty via clear-lease-penalty control, preserves future detection, and survives audit rebuild (#38501)", () => {
    const env = makeEnv();
    const taskId = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks WHERE base_state = 'open' LIMIT 1")!.id;
    const h = env.ctx.policy.leases.hoarding;
    const endedAt = iso(env.ctx.now());
    seedPerson(env.ctx.db, 606, "heidi", {
      tier: "T4",
      tierInputs: {
        accepted_outputs: 40,
        matched_reviews: 70,
        match_rate: 0.9,
        findings_accepted: 5,
        findings_refuted: 0,
        reversal_last_30d: false,
      },
    });
    const cooldownUntil = iso(new Date(env.ctx.now().getTime() + 3_600_000));
    run(env.ctx.db, "UPDATE people SET cooldown_until = ? WHERE id = 606", cooldownUntil);

    for (let i = 0; i <= h.non_submitted_releases_per_7d; i++) {
      seedLeaseRow(env.ctx.db, `LSE-clr-rel-${i}`, taskId, 606, "released", "other", endedAt);
    }
    for (let i = 0; i <= h.expiries_per_7d; i++) {
      seedLeaseRow(env.ctx.db, `LSE-clr-exp-${i}`, taskId, 606, "expired", null, endedAt);
    }

    const before = limits(env.ctx, requirePerson(env.ctx, 606));
    expect(before.lease_penalty).toBe(true);
    expect(before.leases).toBe(49);
    expect(before.throughput.profile).toBeNull();

    // Clearing the penalty resets the lookback cutoff to now, lifts lease_penalty, restores earned throughput, and clears cooldown.
    const cleared = control(
      env.ctx,
      "operator:ssm",
      { action: "clear-lease-penalty", person: 606, reason: "trusted contributor launcher misconfig fixed (#38501)" },
      "req_clr_1",
    );
    expect(cleared).toEqual({
      action: "clear-lease-penalty",
      person: 606,
      since: endedAt,
      cleared_cooldown: true,
    });
    expect(requirePerson(env.ctx, 606).cooldown_until).toBeNull();

    const after = limits(env.ctx, requirePerson(env.ctx, 606));
    expect(after.lease_penalty).toBe(false);
    expect(after.leases).toBeGreaterThanOrEqual(50);
    expect(after.max_picked_leases).toBeGreaterThanOrEqual(25);
    expect(after.throughput.profile?.source).toBe("earned");

    // Rebuilding state from the public audit log preserves the penalty reset control.
    const auditEntries = allAudit(env.ctx.db);
    const freshDb = openDb(":memory:");
    const freshCtx = { ...env.ctx, db: freshDb };
    expect(rebuildFromAudit(freshCtx, auditEntries).ok).toBe(true);
    seedPerson(freshDb, 606, "heidi", { tier: "T4" });
    for (let i = 0; i <= h.non_submitted_releases_per_7d; i++) {
      seedLeaseRow(freshDb, `LSE-clr-rel-${i}`, taskId, 606, "released", "other", endedAt);
    }
    expect(limits(freshCtx, requirePerson(freshCtx, 606)).lease_penalty).toBe(false);
    freshDb.close();

    // Future releases strictly after the reset still trigger hoarding penalty normally.
    env.clock.advance(60_000);
    const later = iso(env.ctx.now());
    for (let i = 0; i <= h.non_submitted_releases_per_7d; i++) {
      seedLeaseRow(env.ctx.db, `LSE-clr-after-${i}`, taskId, 606, "released", "other", later);
    }
    expect(limits(env.ctx, requirePerson(env.ctx, 606)).lease_penalty).toBe(true);
  });
});

describe("questions.ts effect/sql migration", () => {
  it("queues T0 questions, isolates per-item review transactions, and excludes rejected questions from duplicates", () => {
    const env = makeEnv();
    seedPerson(env.ctx.db, 701, "observer", { tier: "T0", tierInputs: { account_age_days: 5, entry_bar_met: false } });
    seedPerson(env.ctx.db, 702, "maint", { tier: "T3" });

    const q1 = askQuestion(
      env.ctx,
      701,
      { title: "Does WOTS+C checksum prevent forgery under truncated chains?", question: "Explain whether WOTS+C checksum bounds prevent forgery when chain lengths are truncated." },
      "req_q1",
    );
    const q2 = askQuestion(
      env.ctx,
      701,
      { title: "How does P2MR control block parity interact with annex presence?", question: "Check whether P2MR control block parity validation changes when an annex is present." },
      "req_q2",
    );
    const id1 = (q1.question as { id: string }).id;
    const id2 = (q2.question as { id: string }).id;

    expect(q1.state).toBe("pending-review");
    expect(questionViews(env.ctx)).toHaveLength(0);
    const qv = queueView(env.ctx) as { counts: { pending: number }; pending: unknown[] };
    expect(qv.counts.pending).toBe(2);
    expect(qv.pending).toHaveLength(2);

    // Mixed batch: one invalid ID, one approve, one reject with null note -> per-item tx isolation.
    const reviewed = reviewQuestions(
      env.ctx,
      702,
      {
        decisions: [
          { id: "ASK-missing", decision: "approve" },
          { id: id1, decision: "approve", note: "Clear and testable" },
          { id: id2, decision: "reject", reason: "off-topic" },
        ],
      },
      "req_rev_batch",
    ) as { results: Array<Record<string, unknown>>; pending: number };

    expect(reviewed.pending).toBe(0);
    expect(reviewed.results[0]).toMatchObject({ id: "ASK-missing", error: "id: not a question in the review queue" });
    expect(reviewed.results[1]).toMatchObject({ id: id1, decision: "approved" });
    expect(reviewed.results[2]).toMatchObject({ id: id2, decision: "rejected", reason: "off-topic" });

    // Approved question is on the formal list; rejected question is not and is excluded from duplicateOf.
    expect(questionViews(env.ctx).map((q) => q.id)).toEqual([id1]);
    expect(duplicateOf(env.ctx, "How does P2MR control block parity interact with annex presence?", "Check whether P2MR control block parity validation changes when an annex is present.")).toBeNull();
  });
});

describe("bugreport.ts effect/sql migration", () => {
  const validBug = {
    title: "POST /leases/claim returns unexpected 500 on empty slot",
    component: "leases",
    severity: "major",
    steps: "1. Call POST /api/v1/leases/claim with a valid token.",
    expected: "409 conflict when no slots remain.",
    actual: "500 internal error.",
    request_ids: ["req_abcd1234"],
  };

  it("performs zero DB queries on unauthenticated previewBug", () => {
    const env = makeEnv();
    const prepareSpy = vi.spyOn(env.ctx.db, "prepare");
    const preview = previewBug(env.ctx, validBug);
    expect(preview.filed).toBe(false);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("files new bug, enforces +1 dedupe/rate-limit, checks .raw changes on settlement, and enforces global cap", async () => {
    const env = makeEnv();
    seedPerson(env.ctx.db, 801, "reporter");

    // 1. New issue path
    const filed = await fileBug(env.ctx, 801, validBug, "req_bug_1", makeMockFiler());
    expect(filed).toMatchObject({ filed: true, issue_number: 701 });
    expect(get<{ outcome: string; issue_url: string }>(env.ctx.db, "SELECT outcome, issue_url FROM bug_reports WHERE id = ?", filed.report as string)).toEqual({
      outcome: "filed",
      issue_url: "https://github.com/shrincsnet/shrincs.review/issues/701",
    });

    // 2. Duplicate +1 path (first comment succeeds, second same-issue comment same day is skipped)
    const dupFiler = makeMockFiler({
      searchOpenBugs: async () => [{
        number: 701,
        url: "https://github.com/shrincsnet/shrincs.review/issues/701",
        title: "bug: leases: POST /leases/claim returns unexpected 500 on empty slot",
        labels: ["bug", "component:leases"],
      }],
    });
    const plus1a = await fileBug(env.ctx, 801, validBug, "req_bug_2", dupFiler);
    expect(plus1a).toMatchObject({ filed: false, issue_number: 701, comment_skipped: null });
    expect(plus1a.comment_url).toBe("https://github.com/shrincsnet/shrincs.review/issues/701#issuecomment-1");

    const plus1b = await fileBug(env.ctx, 801, validBug, "req_bug_3", dupFiler);
    expect(plus1b).toMatchObject({ filed: false, issue_number: 701, comment_url: null });
    expect(plus1b.comment_skipped).toContain("rate-limited");

    // 3. .raw changes === 0 path: deleting pending reservation before settlement triggers alert without losing GitHub result
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const vanishFiler = makeMockFiler({
      create: async () => {
        run(env.ctx.db, "DELETE FROM bug_reports WHERE outcome = 'pending'");
        return { number: 702, url: "https://github.com/shrincsnet/shrincs.review/issues/702" };
      },
    });
    const vanished = await fileBug(env.ctx, 801, validBug, "req_bug_4", vanishFiler);
    expect(vanished).toMatchObject({ filed: true, issue_number: 702 });
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("ALERT bug-report-record-failed:"));

    // 4. Global daily cap deletes pending reservation and throws rate-limited ApiError
    seedPerson(env.ctx.db, 802, "reporter2");
    const day = iso(env.ctx.now()).slice(0, 10);
    for (let i = 0; i < BUG_LIMITS.globalPerDay; i++) {
      run(
        env.ctx.db,
        "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, at) VALUES (?, 801, ?, 'api', 'minor', 'fill', 'filed', ?)",
        `BUG-cap-${i}`,
        day,
        iso(env.ctx.now()),
      );
    }
    await expect(fileBug(env.ctx, 802, validBug, "req_bug_cap", makeMockFiler())).rejects.toMatchObject({
      category: "rate-limited",
      reason: "bug-reports-global-per-day",
    });
    expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM bug_reports WHERE reporter = 802 AND outcome = 'pending'")?.n).toBe(0);
  });

  it("never leaks SQL, bind parameters, or tokens in SQLite failure diagnostics", async () => {
    const diagnostics = fakeSqliteDiagnostics();
    const env = makeEnv({ sqliteDiagnostics: diagnostics });
    const warnSpy = diagnostics.warn;
    const secretToken = "shr_at_super_secret_token_999999";
    const prepareSpy = vi.spyOn(env.ctx.db, "prepare").mockImplementationOnce(() => {
      throw new Error("simulated sqlite failure");
    });

    expect(() => sessionByAccess(env.ctx, secretToken)).toThrow();
    prepareSpy.mockRestore();

    // Flush queued microtask diagnostic.
    await new Promise((r) => queueMicrotask(() => r(undefined)));
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).not.toContain("SELECT");
    expect(logged).not.toContain(secretToken);
    expect(logged).not.toContain(sha256(secretToken));
  });
});
