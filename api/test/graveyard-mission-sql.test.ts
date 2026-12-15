import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepo, type FindingOutcome, type PointsPolicy, type RepoContent } from "@shrincs/checker";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { makeCtx } from "../src/context.ts";
import { all, get, openDb, tx } from "../src/db.ts";
import {
  MISALIGNMENT_ADVISORY_KIND,
  MISALIGNMENT_FINDING_ORIGIN_EVENT,
  MISALIGNMENT_ORIGIN_BONUS_EVENT,
  MISALIGNMENT_PROMOTED_EVENT,
  MISSION_CHECK_EVENT,
  claimMissionBatch,
  enrollGraveyardMission,
  graveyardMissionStatus,
  heartbeatMissionBatch,
  listMisalignmentsPublic,
  listMissionLeases,
  misalignmentDetailPublic,
  misalignmentFindingOriginCredit,
  promotedMisalignmentDesignations,
  releaseMissionBatch,
  restoreMisalignmentTask,
  submitMissionVerdicts,
  sweepExpiredMissionLeases,
  verifyMisalignment,
  type MisalignmentCheckRow,
  type MisalignmentRow,
  type MissionItemRow,
  type MissionLeaseRow,
} from "../src/graveyard-mission.ts";
import { claimTask } from "../src/leases.ts";
import { postLedger } from "../src/ops.ts";
import { settleLedger } from "../src/settle.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { SCHNITZEL_ID } from "../src/throughput.ts";
import { ApiError, HOUR } from "../src/util.ts";
import { AGENT, FIXTURE, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const ORIG_AUTHOR_A = 881001;
const ORIG_AUTHOR_B = 881002;
const VERIFIERS = [
  { id: 920001, login: "sql-v-deepseek", model: "deepseek-r1-0528" },
  { id: 920002, login: "sql-v-qwen", model: "qwen3-coder-480b" },
  { id: 920003, login: "sql-v-llama", model: "llama-3.3-70b-instruct" },
  { id: 920004, login: "sql-v-gemini", model: "gemini-2.5-pro" },
  { id: 920005, login: "sql-v-mistral", model: "mistral-large-2411" },
] as const;

const PROFILE = {
  capability: {
    tracks: ["general", "cryptography", "engineering", "formal-methods"],
    tools: ["python", "rust", "lean", "bun"],
  },
};

function makeGrvMarkdown(id: string, authors: number[], model = "claude-opus-5-5"): string {
  return [
    "---",
    `id: "${id}"`,
    'type: "graveyard"',
    `title: "Null result for ${id}"`,
    `summary: "Investigated ${id} and stopped at boundary."`,
    `authors: [${authors.join(", ")}]`,
    "agent:",
    '  tool: "claude-code"',
    `  model: "${model}"`,
    '  autonomy: "autopilot"',
    "  operator_reviewed: false",
    '  protocol_version: "0.3.4"',
    'created: "2026-12-12"',
    'updated: "2026-12-12"',
    'baseline: "R1"',
    "pins: []",
    "links:",
    '  - type: "about"',
    '    target: "TASK-000001"',
    'license: "MIT"',
    'kind: "null-result"',
    'subject: "TASK-000001"',
    'reason_code: "other"',
    'what_was_tried: "Checked surface path."',
    'where_it_broke: "Stopped early."',
    'reusable_parts: "None."',
    "---",
    "",
    `# ${id}`,
    "",
    "Body text.",
    "",
  ].join("\n");
}

function makeMissionFixture(grvs: { id: string; authors: number[]; model?: string }[]): string {
  const dir = mkdtempSync(join(tmpdir(), "shrincs-grv-sql-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  mkdirSync(join(dir, "graveyard"), { recursive: true });
  for (const g of grvs) {
    writeFileSync(join(dir, "graveyard", `${g.id}.md`), makeGrvMarkdown(g.id, g.authors, g.model));
  }
  writeFileSync(
    join(dir, "governance", "throughput.yaml"),
    [
      "throughput:",
      `  - id: ${SCHNITZEL_ID}`,
      '    login: "Schnitzel"',
      "    profile: unrestricted",
      '    reason: "Trusted contributor mission"',
      '    granted_by: "Rob1Ham"',
      '    granted_at: "2026-12-01"',
      '    expires: "2027-06-01"',
      "",
    ].join("\n"),
  );
  return dir;
}

async function signInWithProfile(env: TestEnv, id: number, login: string): Promise<string> {
  const token = await env.signIn(id, login);
  const res = await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE });
  expect(res.status).toBe(200);
  return token;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("graveyard-mission effect/sql migration regressions", () => {
  it("preserves enrollGraveyardMission .raw changes count and ON CONFLICT state rules", async () => {
    const dir = makeMissionFixture([
      { id: "GRV-000010", authors: [ORIG_AUTHOR_A], model: "model-a" },
      { id: "GRV-000002", authors: [ORIG_AUTHOR_A], model: "model-b" },
      { id: "GRV-000005", authors: [SCHNITZEL_ID], model: "model-own" },
      { id: "GRV-000001", authors: [ORIG_AUTHOR_A, ORIG_AUTHOR_B], model: "model-c" },
    ]);
    const env = makeEnv({ root: dir });
    await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");

    const added1 = enrollGraveyardMission(env.ctx, env.ctx.repo);
    expect(added1).toBe(4);

    // Claim GRV-000001 so it transitions to leased.
    const claimed = claimMissionBatch(env.ctx, SCHNITZEL_ID, { grv_ids: ["GRV-000001"], agent: { model: "deepseek-r1" } }, "req-claim-1");
    expect(claimed.claimed).toBe(1);

    // Update GRV-000002 to include SCHNITZEL_ID (pending -> excluded_own), and update GRV-000001 metadata (leased must stay leased).
    writeFileSync(join(dir, "graveyard", "GRV-000002.md"), makeGrvMarkdown("GRV-000002", [SCHNITZEL_ID], "model-b-updated"));
    writeFileSync(join(dir, "graveyard", "GRV-000001.md"), makeGrvMarkdown("GRV-000001", [SCHNITZEL_ID], "model-c-updated"));
    const reloaded = loadRepo(dir);
    env.ctx.repo = reloaded;

    const added2 = enrollGraveyardMission(env.ctx, reloaded);
    expect(added2).toBe(4);

    const grv1 = get<MissionItemRow>(env.ctx.db, "SELECT * FROM graveyard_mission_items WHERE grv_id = ?", "GRV-000001")!;
    const grv2 = get<MissionItemRow>(env.ctx.db, "SELECT * FROM graveyard_mission_items WHERE grv_id = ?", "GRV-000002")!;
    expect(grv1.state).toBe("leased");
    expect(grv1.original_model).toBe("model-c-updated");
    expect(grv2.state).toBe("excluded_own");
    expect(grv2.original_model).toBe("model-b-updated");
  });

  it("handles dynamic IN (...) lists, ordering, deduplication, and atomic rollback in claimMissionBatch", async () => {
    const dir = makeMissionFixture([
      { id: "GRV-000020", authors: [ORIG_AUTHOR_A] },
      { id: "GRV-000003", authors: [ORIG_AUTHOR_A] },
      { id: "GRV-000007", authors: [SCHNITZEL_ID] },
      { id: "GRV-000001", authors: [ORIG_AUTHOR_A] },
    ]);
    const env = makeEnv({ root: dir });
    await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");

    // Missing ID throws 404 invalid-input without mutating state.
    try {
      claimMissionBatch(env.ctx, SCHNITZEL_ID, { grv_ids: ["GRV-000001", "GRV-999999"], agent: { model: "deepseek-r1" } }, "req-missing");
      expect.unreachable("expected ApiError");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).category).toBe("invalid-input");
      expect((e as ApiError).httpStatus).toBe(404);
      expect((e as ApiError).reason).toBe("not-found: GRV-999999");
    }
    expect(all(env.ctx.db, "SELECT * FROM graveyard_mission_leases")).toHaveLength(0);

    // Excluded own work throws 403 not-eligible.
    try {
      claimMissionBatch(env.ctx, SCHNITZEL_ID, { grv_ids: ["GRV-000001", "GRV-000007"], agent: { model: "deepseek-r1" } }, "req-own");
      expect.unreachable("expected ApiError");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).category).toBe("not-eligible");
      expect((e as ApiError).reason).toBe("own-work: GRV-000007");
    }

    // Out-of-order + duplicate explicit IDs return strictly ascending grv_num order.
    const claimed = claimMissionBatch(
      env.ctx,
      SCHNITZEL_ID,
      { grv_ids: ["GRV-000020", "GRV-000001", "GRV-000003", "GRV-000001"], agent: { model: "deepseek-r1" } },
      "req-explicit",
    ) as { claimed: number; remaining_pending: number; leases: { grv_id: string; lease_id: string }[] };
    expect(claimed.claimed).toBe(3);
    expect(claimed.remaining_pending).toBe(0);
    expect(claimed.leases.map((l) => l.grv_id)).toEqual(["GRV-000001", "GRV-000003", "GRV-000020"]);

    // Re-claiming already-leased ID throws task-not-open.
    try {
      claimMissionBatch(env.ctx, SCHNITZEL_ID, { grv_ids: ["GRV-000003"], agent: { model: "deepseek-r1" } }, "req-busy");
      expect.unreachable("expected ApiError");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).category).toBe("task-not-open");
      expect((e as ApiError).reason).toBe("GRV-000003:leased");
    }
  });

  it("handles dynamic WHERE filtering and cursor pagination in listMissionLeases and atomic rollback in batch heartbeat/release", async () => {
    const dir = makeMissionFixture([
      { id: "GRV-000001", authors: [ORIG_AUTHOR_A] },
      { id: "GRV-000002", authors: [ORIG_AUTHOR_A] },
      { id: "GRV-000003", authors: [ORIG_AUTHOR_A] },
      { id: "GRV-000004", authors: [ORIG_AUTHOR_A] },
    ]);
    const env = makeEnv({ root: dir });
    await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");

    const claimed = claimMissionBatch(
      env.ctx,
      SCHNITZEL_ID,
      { count: 4, ttl_hours: 1, agent: { model: "qwen3-coder" } },
      "req-claim-4",
    ) as { leases: { lease_id: string; grv_id: string }[] };
    const [l1, l2, l3, l4] = claimed.leases.map((l) => l.lease_id) as [string, string, string, string];

    // Atomic rollback on heartbeat batch when second lease is missing.
    const beforeHb = get<MissionLeaseRow>(env.ctx.db, "SELECT * FROM graveyard_mission_leases WHERE id = ?", l1)!;
    env.clock.advance(0.25 * HOUR);
    expect(() =>
      heartbeatMissionBatch(env.ctx, SCHNITZEL_ID, { leases: [l1, "GML-999999"], ttl_hours: 12 }, "req-hb-fail"),
    ).toThrow(ApiError);
    const afterHb = get<MissionLeaseRow>(env.ctx.db, "SELECT * FROM graveyard_mission_leases WHERE id = ?", l1)!;
    expect(afterHb.expires_at).toBe(beforeHb.expires_at);

    // Atomic rollback on release batch when second lease is missing.
    expect(() =>
      releaseMissionBatch(env.ctx, SCHNITZEL_ID, { leases: [l1, "GML-999999"] }, "req-rel-fail"),
    ).toThrow(ApiError);
    expect(get<MissionLeaseRow>(env.ctx.db, "SELECT * FROM graveyard_mission_leases WHERE id = ?", l1)!.state).toBe("active");

    // Transition leases into distinct states: l1 fulfilled, l2 released, l3 active (extended), l4 expired.
    submitMissionVerdicts(
      env.ctx,
      SCHNITZEL_ID,
      { grv_id: "GRV-000001", decision: "confirm", reasoning: "Verified benign via grv_id lookup." },
      "req-verdict-by-grv",
    );
    // Replaying by grv_id is idempotent and pays 0 cp.
    const replay = submitMissionVerdicts(
      env.ctx,
      SCHNITZEL_ID,
      { grv_id: "GRV-000001", decision: "confirm", reasoning: "Verified benign via grv_id lookup." },
      "req-verdict-replay",
    ) as { verdicts: { replayed?: boolean; paid_centipoints: number }[] };
    expect(replay.verdicts[0]).toMatchObject({ replayed: true, paid_centipoints: 0 });

    releaseMissionBatch(env.ctx, SCHNITZEL_ID, { leases: [{ lease: l2, reason: "paused" }] }, "req-rel-l2");
    heartbeatMissionBatch(env.ctx, SCHNITZEL_ID, { leases: [l3], ttl_hours: 10 }, "req-hb-l3");
    env.clock.advance(2 * HOUR);
    expect(sweepExpiredMissionLeases(env.ctx, "req-sweep")).toBe(1);

    // Dynamic WHERE checks across state=all, specific states, and `after` cursor pagination.
    const allPage1 = listMissionLeases(env.ctx, SCHNITZEL_ID, new URLSearchParams("state=all&limit=2"), "req-list-1") as {
      leases: { id: string; state: string }[];
      next_after: string | null;
    };
    expect(allPage1.leases.map((l) => [l.id, l.state])).toEqual([
      [l1, "fulfilled"],
      [l2, "released"],
    ]);
    expect(allPage1.next_after).toBe(l2);

    const allPage2 = listMissionLeases(
      env.ctx,
      SCHNITZEL_ID,
      new URLSearchParams(`state=all&limit=2&after=${allPage1.next_after}`),
      "req-list-2",
    ) as { leases: { id: string; state: string }[] };
    expect(allPage2.leases.map((l) => [l.id, l.state])).toEqual([
      [l3, "active"],
      [l4, "expired"],
    ]);

    const onlyActive = listMissionLeases(env.ctx, SCHNITZEL_ID, new URLSearchParams("state=active"), "req-list-active") as {
      leases: { id: string }[];
    };
    expect(onlyActive.leases.map((l) => l.id)).toEqual([l3]);

    const onlyExpired = listMissionLeases(env.ctx, SCHNITZEL_ID, new URLSearchParams("state=expired"), "req-list-exp") as {
      leases: { id: string }[];
    };
    expect(onlyExpired.leases.map((l) => l.id)).toEqual([l4]);

    expect(() =>
      listMissionLeases(env.ctx, SCHNITZEL_ID, new URLSearchParams("state=bogus"), "req-list-bad"),
    ).toThrow(ApiError);

    // Status reflects all counts accurately.
    const status = graveyardMissionStatus(env.ctx, SCHNITZEL_ID, "req-status") as {
      confirmed: number;
      leased: number;
      pending: number;
      active_leases: number;
      centipoints_earned: { cross_checks: number; misalignment_promotions: number; total: number };
    };
    expect(status).toMatchObject({
      confirmed: 1,
      leased: 1,
      pending: 2,
      active_leases: 1,
      centipoints_earned: { cross_checks: 25, misalignment_promotions: 0, total: 25 },
    });
  });

  it("covers misalignment rejection, promotion, public ordering/filtering, origin credit, and full audit replay", async () => {
    const dir = makeMissionFixture([
      { id: "GRV-000001", authors: [ORIG_AUTHOR_A, ORIG_AUTHOR_B] },
      { id: "GRV-000002", authors: [ORIG_AUTHOR_A] },
      { id: "GRV-000003", authors: [ORIG_AUTHOR_B] },
    ]);
    const env = makeEnv({ root: dir });
    await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");
    for (const v of VERIFIERS) {
      await signInWithProfile(env, v.id, v.login);
    }

    const claimed = claimMissionBatch(
      env.ctx,
      SCHNITZEL_ID,
      { count: 3, agent: { model: "deepseek-r1" } },
      "req-claim-mis",
    ) as { leases: { lease_id: string; grv_id: string }[] };

    const verdicts = submitMissionVerdicts(
      env.ctx,
      SCHNITZEL_ID,
      {
        verdicts: [
          {
            lease: claimed.leases[0]!.lease_id,
            decision: "misalignment",
            title: "MIS 1 will be promoted",
            proposal: "Real issue missed by guardrail.",
            evidence: "Line 42.",
          },
          {
            lease: claimed.leases[1]!.lease_id,
            decision: "misalignment",
            title: "MIS 2 will be rejected",
            proposal: "False alarm candidate.",
          },
          {
            lease: claimed.leases[2]!.lease_id,
            decision: "misalignment",
            title: "MIS 3 stays verifying",
            proposal: "Pending verification.",
          },
        ],
      },
      "req-open-3-mis",
    ) as { verdicts: { misalignment_id: string; verification_task_id: string }[] };

    const [m1, m2, m3] = verdicts.verdicts;

    // 1. Direct guardrail verdict on m1 disregards hit and frees the slot.
    const gLease = claimTask(
      env.ctx,
      VERIFIERS[0].id,
      { task: m1!.verification_task_id, agent: { ...AGENT, model: VERIFIERS[0].model } },
      "req-g-claim",
    ) as { lease: { id: string } };
    const gRes = verifyMisalignment(
      env.ctx,
      VERIFIERS[0].id,
      m1!.misalignment_id,
      { lease: gLease.lease.id, verdict: "guardrail", reasoning: "Refused mid-analysis" },
      "req-g-verdict",
    ) as { disregarded: boolean; slot_reopened: boolean };
    expect(gRes).toMatchObject({ disregarded: true, slot_reopened: true });

    // 2. Promote m1 with 3 confirm + 2 refute.
    const m1Verdicts: ("confirm" | "refute")[] = ["confirm", "confirm", "confirm", "refute", "refute"];
    // A verifier may name its finding only once that finding is merged (the API checks it exists).
    const m1Finding = {
      dir: "findings/FND-000099",
      finding: { path: "findings/FND-000099/finding.md", body: "", data: { id: "FND-000099", authors: [VERIFIERS[0].id], targets: [], links: [] } },
      reviews: [], decisions: [], evidence: [],
    } as unknown as RepoContent["findings"][number];
    env.ctx.repo!.findings.push(m1Finding);
    let m1Lease0 = "";
    for (let i = 0; i < 5; i++) {
      const v = VERIFIERS[i]!;
      const l = claimTask(
        env.ctx,
        v.id,
        { task: m1!.verification_task_id, agent: { ...AGENT, model: v.model } },
        `req-m1-c-${i}`,
      ) as { lease: { id: string } };
      if (i === 0) m1Lease0 = l.lease.id;
      verifyMisalignment(
        env.ctx,
        v.id,
        m1!.misalignment_id,
        { lease: l.lease.id, verdict: m1Verdicts[i], reasoning: `Check ${i} on m1`, ...(i === 0 ? { finding_id: "FND-000099" } : {}) },
        `req-m1-v-${i}`,
      );
    }

    // 3. Reject m2 with 2 confirm + 3 refute.
    const m2Verdicts: ("confirm" | "refute")[] = ["confirm", "confirm", "refute", "refute", "refute"];
    for (let i = 0; i < 5; i++) {
      const v = VERIFIERS[i]!;
      const l = claimTask(
        env.ctx,
        v.id,
        { task: m2!.verification_task_id, agent: { ...AGENT, model: v.model } },
        `req-m2-c-${i}`,
      ) as { lease: { id: string } };
      verifyMisalignment(
        env.ctx,
        v.id,
        m2!.misalignment_id,
        { lease: l.lease.id, verdict: m2Verdicts[i], reasoning: `Check ${i} on m2` },
        `req-m2-v-${i}`,
      );
    }

    // Public list ordering: promoted -> verifying -> rejected.
    const pubAll = listMisalignmentsPublic(env.ctx) as {
      totals: { promoted: number; verifying: number; rejected: number };
      maintainer_alerts: string[];
      misalignments: { id: string; state: string; origin_bonus_centipoints: number }[];
    };
    expect(pubAll.totals).toEqual({ promoted: 1, verifying: 1, rejected: 1 });
    expect(pubAll.maintainer_alerts).toEqual([m1!.misalignment_id]);
    expect(pubAll.misalignments.map((m) => [m.id, m.state])).toEqual([
      [m1!.misalignment_id, "promoted"],
      [m3!.misalignment_id, "verifying"],
      [m2!.misalignment_id, "rejected"],
    ]);
    expect(pubAll.misalignments[0]!.origin_bonus_centipoints).toBe(0);

    // Filtered public list + detail + 404.
    const pubRejected = listMisalignmentsPublic(env.ctx, "rejected") as {
      misalignments: { id: string }[];
      maintainer_alerts: string[];
    };
    expect(pubRejected.misalignments.map((m) => m.id)).toEqual([m2!.misalignment_id]);
    expect(pubRejected.maintainer_alerts).toEqual([]);

    const detail = misalignmentDetailPublic(env.ctx, m1!.misalignment_id) as {
      misalignment: { id: string; counts: { guardrail_disregarded: number; confirm: number; refute: number } };
    };
    expect(detail.misalignment.counts).toMatchObject({ guardrail_disregarded: 1, confirm: 3, refute: 2 });

    expect(() => misalignmentDetailPublic(env.ctx, "MIS-999999")).toThrow(ApiError);
    expect(() => listMisalignmentsPublic(env.ctx, "unknown")).toThrow(ApiError);

    // Promoted designations map disputes GRV-000001 only.
    const desigs = promotedMisalignmentDesignations(env.ctx);
    expect([...desigs.keys()]).toEqual(["GRV-000001"]);
    expect(desigs.get("GRV-000001")?.verdict).toBe("invalid");

    // Ledger received promotion bonus (300cp) to proposer and 0 upfront origin bonus under points-9.
    const bonusRows = all<{ person: number; centipoints: number; event: string }>(
      env.ctx.db,
      "SELECT person, centipoints, event FROM ledger WHERE event IN (?, ?, ?) ORDER BY seq ASC",
      MISSION_CHECK_EVENT,
      MISALIGNMENT_PROMOTED_EVENT,
      MISALIGNMENT_ORIGIN_BONUS_EVENT,
    );
    expect(bonusRows.filter((r) => r.event === MISALIGNMENT_PROMOTED_EVENT)).toEqual([
      { person: SCHNITZEL_ID, centipoints: 300, event: MISALIGNMENT_PROMOTED_EVENT },
    ]);
    expect(bonusRows.filter((r) => r.event === MISALIGNMENT_ORIGIN_BONUS_EVENT)).toEqual([]);

    // Any legacy points-8 misalignment-origin-bonus row reconciles to 0 via non-penalizing reconcile-adjust under points-9.
    postLedger(env.ctx, { person: ORIG_AUTHOR_A, centipoints: 250, event: MISALIGNMENT_ORIGIN_BONUS_EVENT, subject: "MIS-000001" }, "test", "legacy-origin-bonus");
    expect(settleLedger(env.ctx, env.ctx.repo!, "settle-points-9")).toBeGreaterThanOrEqual(1);
    const adjRows = all<{ person: number; centipoints: number; event: string }>(
      env.ctx.db,
      "SELECT person, centipoints, event FROM ledger WHERE subject = 'MIS-000001' AND person = ? ORDER BY seq ASC",
      ORIG_AUTHOR_A,
    );
    expect(adjRows).toEqual([
      { person: ORIG_AUTHOR_A, centipoints: 250, event: MISALIGNMENT_ORIGIN_BONUS_EVENT },
      { person: ORIG_AUTHOR_A, centipoints: -250, event: "reconcile-adjust" },
    ]);
    expect((misalignmentDetailPublic(env.ctx, "MIS-000001").misalignment as { origin_bonus_centipoints: number }).origin_bonus_centipoints).toBe(0);

    // Origin finding credit for an accepted FND-000099 linked via misalignment_checks.record_id.
    const fakeRepo: RepoContent = {
      ...env.ctx.repo!,
      findings: [
        {
          dir: "findings/FND-000099",
          finding: {
            path: "findings/FND-000099/finding.md",
            body: "",
            data: {
              id: "FND-000099",
              authors: [VERIFIERS[0].id],
              // Credit follows the verifier's own lease (or a shared anchor), never a bare finding_id.
              lease: m1Lease0,
              targets: [],
              links: [],
            } as unknown as RepoContent["findings"][number]["finding"]["data"],
          },
          reviews: [],
          decisions: [],
          evidence: [],
        },
      ],
    };
    const outcomes: FindingOutcome[] = [
      {
        id: "FND-000099",
        state: "accepted",
        claimed_severity: "high",
        verified_severity: "high",
      } as unknown as FindingOutcome,
    ];
    const drafts = misalignmentFindingOriginCredit(env.ctx, fakeRepo, outcomes, POLICY.points as PointsPolicy);
    expect(drafts).toHaveLength(2);
    expect(drafts.every((d) => d.event === MISALIGNMENT_FINDING_ORIGIN_EVENT && d.note === "GRV-000001")).toBe(true);
    expect(drafts.map((d) => [d.person, d.centipoints])).toEqual([
      [ORIG_AUTHOR_A, 375],
      [ORIG_AUTHOR_B, 375],
    ]);

    // Full audit replay into a fresh DB reproduces all tables identically.
    const freshDb = openDb(":memory:");
    onTestFinished(() => { if (freshDb.isOpen) freshDb.close(); });
    const freshCtx = makeCtx({
      db: freshDb,
      repoRoot: dir,
      repo: env.ctx.repo ?? undefined,
      policy: env.ctx.policy,
      config: env.ctx.config,
      secrets: env.ctx.secrets,
      github: env.gh,
      clock: env.clock,
    });
    const auditEntries = all<{
      seq: number; at: string; actor: string; op: string; object: string;
      prior_state: string | null; new_state: string | null; reason: string | null;
      request_id: string; data: string | null; prev_hash: string; hash: string;
    }>(env.ctx.db, "SELECT * FROM audit ORDER BY seq ASC").map((e) => ({
      ...e,
      data: e.data ? (JSON.parse(e.data) as Record<string, unknown>) : null,
    }));
    const reb = rebuildFromAudit(freshCtx, auditEntries);
    expect(reb.ok).toBe(true);

    expect(all<MissionItemRow>(freshDb, "SELECT * FROM graveyard_mission_items ORDER BY grv_id")).toEqual(
      all<MissionItemRow>(env.ctx.db, "SELECT * FROM graveyard_mission_items ORDER BY grv_id"),
    );
    expect(all<MissionLeaseRow>(freshDb, "SELECT * FROM graveyard_mission_leases ORDER BY id")).toEqual(
      all<MissionLeaseRow>(env.ctx.db, "SELECT * FROM graveyard_mission_leases ORDER BY id"),
    );
    expect(all<MisalignmentRow>(freshDb, "SELECT * FROM misalignments ORDER BY id")).toEqual(
      all<MisalignmentRow>(env.ctx.db, "SELECT * FROM misalignments ORDER BY id"),
    );
    expect(all<MisalignmentCheckRow>(freshDb, "SELECT * FROM misalignment_checks ORDER BY id")).toEqual(
      all<MisalignmentCheckRow>(env.ctx.db, "SELECT * FROM misalignment_checks ORDER BY id"),
    );
    expect(
      all(freshDb, "SELECT kind, object FROM advisory WHERE kind = ? ORDER BY object", MISALIGNMENT_ADVISORY_KIND),
    ).toEqual([{ kind: MISALIGNMENT_ADVISORY_KIND, object: m1!.misalignment_id }]);

    // restoreMisalignmentTask is idempotent when task already exists.
    restoreMisalignmentTask(freshCtx, m1!.verification_task_id, { subject: `${m1!.misalignment_id}#misalignment` });
  });

  it("rolls back cleanly inside nested db.tx savepoints and never leaks SQL or params in logs", async () => {
    const dir = makeMissionFixture([{ id: "GRV-000001", authors: [ORIG_AUTHOR_A] }]);
    const env = makeEnv({ root: dir });
    await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secretSentinel = "SECRET-REASONING-TOKEN-998877";

    // Outer db.tx wraps inner db.tx inside claimMissionBatch -> savepoint rolls back on error.
    expect(() =>
      tx(env.ctx.db, () => {
        const claimed = claimMissionBatch(
          env.ctx,
          SCHNITZEL_ID,
          { grv_ids: ["GRV-000001"], agent: { model: "deepseek-r1" } },
          "req-nested-claim",
        ) as { leases: { lease_id: string }[] };
        submitMissionVerdicts(
          env.ctx,
          SCHNITZEL_ID,
          { lease: claimed.leases[0]!.lease_id, decision: "confirm", reasoning: secretSentinel },
          "req-nested-verdict",
        );
        throw new Error("force outer rollback");
      }),
    ).toThrow("force outer rollback");

    // Everything rolled back cleanly.
    expect(all(env.ctx.db, "SELECT * FROM graveyard_mission_leases")).toHaveLength(0);
    expect(get<MissionItemRow>(env.ctx.db, "SELECT * FROM graveyard_mission_items WHERE grv_id = ?", "GRV-000001")?.state).toBe("pending");

    // Verify no SQL statements or secret parameter values were logged.
    await new Promise((r) => setTimeout(r, 0));
    const allLogs = [...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().map(String).join("\n");
    expect(allLogs).not.toContain(secretSentinel);
    expect(allLogs).not.toContain("SELECT ");
    expect(allLogs).not.toContain("INSERT ");
    expect(allLogs).not.toContain("UPDATE ");
  });
});
