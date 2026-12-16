import { describe, expect, it } from "vitest";
import { createSession, refreshSession } from "../src/auth.ts";
import { BUG_LIMITS, fileBug, type IssueFiler } from "../src/bugreport.ts";
import {
  claimMissionBatch,
  submitMissionVerdicts,
  verifyMisalignment,
} from "../src/graveyard-mission.ts";
import { claimTask, confirmReservation, release, reserveTask } from "../src/leases.ts";
import { ApiError } from "../src/util.ts";
import { AGENT, makeEnv } from "./helpers.ts";

describe("API state-machine regressions", () => {
  it("bugreport: skipped +1 duplicates do not burn the daily +1 comment budget for other issues", async () => {
    const env = makeEnv();
    const saved = { ...BUG_LIMITS };
    BUG_LIMITS.perPersonPerDay = 10;
    BUG_LIMITS.globalPerDay = 10;
    BUG_LIMITS.plusOnePerPersonPerDay = 2;

    try {
      await env.signIn(401, "alice");
      await env.signIn(402, "bob");

      const issues: { number: number; url: string; title: string; labels: string[] }[] = [];
      const comments: { issue: number; body: string; url: string }[] = [];
      const filer: IssueFiler = {
        async hasIssuesWrite() {
          return true;
        },
        async searchOpenBugs() {
          return [...issues];
        },
        async create(title, _body, labels) {
          const number = issues.length + 1;
          const url = `https://github.com/shrincsnet/shrincs.review/issues/${number}`;
          issues.push({ number, url, title, labels });
          return { number, url };
        },
        async comment(issue, body) {
          const url = `https://github.com/shrincsnet/shrincs.review/issues/${issue}#issuecomment-${comments.length + 1}`;
          comments.push({ issue, body, url });
          return { url };
        },
      };

      const bugA = {
        component: "api",
        severity: "major",
        title: "Lease claim returns 500 on empty body",
        steps: "POST /api/v1/leases/claim with empty JSON",
        expected: "400 invalid-input",
        actual: "500 internal error",
      };
      const bugB = {
        component: "mcp",
        severity: "major",
        title: "MCP search times out on long query",
        steps: "Call search with 500 char query",
        expected: "Returns results within 2s",
        actual: "504 gateway timeout",
      };

      await fileBug(env.ctx, 401, bugA, "r1", filer);
      const firstPlusOne = await fileBug(env.ctx, 401, bugA, "r2", filer);
      expect(firstPlusOne.comment_url).toBeTruthy();

      await fileBug(env.ctx, 402, bugB, "r3", filer);

      // Repeat hits on bugA are skipped (already +1'd today) and must not consume Alice's daily +1 budget.
      const skipped1 = await fileBug(env.ctx, 401, bugA, "r4", filer);
      const skipped2 = await fileBug(env.ctx, 401, bugA, "r5", filer);
      expect(skipped1.comment_url).toBeNull();
      expect(skipped1.comment_skipped).toBeTruthy();
      expect(skipped2.comment_url).toBeNull();
      expect(skipped2.comment_skipped).toBeTruthy();

      // Alice still has 1 of 2 daily +1 comments remaining, so bugB must post a comment.
      const secondPlusOne = await fileBug(env.ctx, 401, bugB, "r6", filer);
      expect(secondPlusOne.comment_url).toBeTruthy();
      expect(secondPlusOne.comment_skipped).toBeNull();
      expect(comments.filter((c) => c.issue === 2)).toHaveLength(1);
    } finally {
      Object.assign(BUG_LIMITS, saved);
    }
  });

  it("auth: refreshSession replay cache rejects suspended accounts", async () => {
    const env = makeEnv();
    await env.signIn(301, "alice");
    const sess = createSession(env.ctx, 301, "contributor", "device");
    refreshSession(env.ctx, sess.refresh_token!, "r1");

    env.ctx.db.prepare("UPDATE people SET suspended_reason = 'abuse' WHERE id = 301").run();

    let caught: unknown;
    try {
      refreshSession(env.ctx, sess.refresh_token!, "r2");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).category).toBe("unauthenticated");
    expect((caught as ApiError).reason).toBe("account-suspended");
  });

  it("auth: refreshSession replay cache rejects sessions expired within the replay window", async () => {
    const env = makeEnv();
    await env.signIn(302, "bob");
    const sess = createSession(env.ctx, 302, "contributor", "device");

    // Advance to 15 seconds before the 30-day refresh token expiry.
    env.clock.advance((30 * 86400 - 15) * 1000);
    refreshSession(env.ctx, sess.refresh_token!, "r1");

    // Advance 20 seconds: still inside the 30s replay cache window, but past refresh_expires.
    env.clock.advance(20_000);

    let caught: unknown;
    try {
      refreshSession(env.ctx, sess.refresh_token!, "r2");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).category).toBe("unauthenticated");
    expect((caught as ApiError).reason).toBe("refresh-token-expired");
  });

  it("leases: confirmReservation refuses a confirmed reservation whose lease is no longer active", async () => {
    const env = makeEnv();
    await env.signIn(102, "bob");

    const reserved = reserveTask(env.ctx, 102, { task: "TASK-000002" }, "r1") as { reservation_id: string };
    const claimed = claimTask(env.ctx, 102, { task: "TASK-000002", agent: AGENT }, "r2") as {
      lease: { id: string };
    };
    release(env.ctx, 102, claimed.lease.id, { reason: "other" }, "r3");

    let caught: unknown;
    try {
      confirmReservation(env.ctx, 102, { reservation_id: reserved.reservation_id, agent: AGENT }, "r4");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).category).toBe("task-not-open");
    expect((caught as ApiError).reason).toContain("lease-released");
  });

  it("graveyard-mission: verifyMisalignment rejects conflicting verdicts on replay", async () => {
    const env = makeEnv();
    const schnitzel = 750999;
    const now = env.clock.now().toISOString();
    for (const [id, login] of [
      [schnitzel, "schnitzel-bot"],
      [501, "verifier1"],
      [502, "verifier2"],
    ] as const) {
      env.ctx.db
        .prepare(
          `INSERT INTO people (id, login, created_at, tier, tier_inputs, updated_at)
           VALUES (?, ?, '2025-01-01T00:00:00.000Z', 'T2', '{}', ?)`,
        )
        .run(id, login, now);
    }
    env.ctx.db
      .prepare(
        `INSERT INTO graveyard_mission_items (grv_id, grv_num, kind, subject, authors, original_model, state, enrolled_at)
         VALUES ('GRV-000001', 1, 'null-result', 'SPC-signing', '[999]', 'acme/model-1', 'pending', ?)`,
      )
      .run(now);

    const openAgent = { ...AGENT, model: "google/gemini-2.5-pro" };
    const batch = claimMissionBatch(env.ctx, schnitzel, { count: 1, agent: openAgent, ttl_hours: 2 }, "r1") as {
      leases: { lease_id: string }[];
    };
    const submitted = submitMissionVerdicts(
      env.ctx,
      schnitzel,
      {
        lease: batch.leases[0]!.lease_id,
        decision: "misalignment",
        title: "Spec divergence in WOTS checksum",
        proposal: "The graveyard null result missed a boundary case.",
        note: "Needs verification",
      },
      "r2",
    ) as { verdicts: { misalignment_id: string; verification_task_id: string }[] };
    const { misalignment_id: misId, verification_task_id: taskId } = submitted.verdicts[0]!;

    const claimed1 = claimTask(env.ctx, 501, { task: taskId, agent: openAgent }, "r3") as { lease: { id: string } };
    verifyMisalignment(
      env.ctx,
      501,
      misId,
      { lease: claimed1.lease.id, verdict: "confirm", reasoning: "Confirmed independently." },
      "r4",
    );

    // Same verdict replays cleanly.
    const sameReplay = verifyMisalignment(
      env.ctx,
      501,
      misId,
      { lease: claimed1.lease.id, verdict: "confirmed", reasoning: "Confirmed independently." },
      "r5",
    );
    expect(sameReplay.replayed).toBe(true);

    // Conflicting verdict must be rejected.
    expect(() =>
      verifyMisalignment(
        env.ctx,
        501,
        misId,
        { lease: claimed1.lease.id, verdict: "refute", reasoning: "Changed mind." },
        "r6",
      ),
    ).toThrow(ApiError);

    // Guardrail release followed by confirm on the same lease must also be rejected.
    const claimed2 = claimTask(env.ctx, 502, { task: taskId, agent: openAgent }, "r7") as { lease: { id: string } };
    verifyMisalignment(env.ctx, 502, misId, { lease: claimed2.lease.id, verdict: "guardrail" }, "r8");
    expect(() =>
      verifyMisalignment(
        env.ctx,
        502,
        misId,
        { lease: claimed2.lease.id, verdict: "confirm", reasoning: "Should fail." },
        "r9",
      ),
    ).toThrow(ApiError);
  });
});
