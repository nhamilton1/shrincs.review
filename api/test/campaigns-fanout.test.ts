// External-repo campaigns (PIN-EXT-*) and depth-bounded follow-up fan-out (e.g. 100 -> +200 = 300).
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkNodePinCitations,
  buildPinMap,
  isEnvelope,
  loadRepo,
  rankAreas,
  validateCampaigns,
  validateFollowUps,
  type AgentDeclaration,
  type CampaignFile,
  type PinFrontMatter,
  type Policy,
  type RepoContent,
  type TaskFrontMatter,
} from "@shrincs/checker";
import { all, run } from "../src/db.ts";
import { importRepo, taskRow } from "../src/tasks.ts";
import { AGENT, POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const TEST_AGENT: AgentDeclaration = {
  tool: "antigravity",
  model: "gemini-4-neon",
  autonomy: "supervised",
  operator_reviewed: true,
  guardrail_encountered: false,
  protocol_version: "0.3.6",
};

function autoTaskPolicy(dailyCap = 2): Policy {
  const p = structuredClone(POLICY) as Policy;
  const fu = (p.rates as Record<string, unknown>).follow_ups as Record<string, unknown>;
  fu.auto_task = true;
  fu.auto_tasks_per_person_per_day = dailyCap;
  return p;
}

function sampleExtPin(): PinFrontMatter {
  return {
    id: "PIN-EXT-ext-demo",
    type: "baseline-pin",
    title: "External campaign demo pin",
    summary: "Demo external pin for unit tests.",
    key: "ext-demo",
    baseline: "EXT",
    role: "External campaign target",
    lane: "as-deployed",
    repo: "ExampleOrg/demo-repo",
    branch: "main",
    commit: "a".repeat(40),
    object_format: "sha1",
    paths: { "src/lib.rs": "b".repeat(40) },
    license: "MIT",
    family: "A",
    bip_window: "external-campaign",
    constant_time_claim: false,
    date_pinned: "2026-12-15",
  };
}

function sampleCampaign(overrides?: Partial<CampaignFile["data"]["fan_out"]>): CampaignFile {
  return {
    path: "campaigns/demo/campaign.yaml",
    data: {
      id: "demo",
      title: "Demo external repo audit",
      status: "active",
      owner: 6456095,
      stratum: "auxiliary-apps",
      subject: "third-party",
      targets: [
        {
          pin_key: "ext-demo",
          repo: "ExampleOrg/demo-repo",
          branch: "main",
          commit: "a".repeat(40),
          constant_time_claim: false,
        },
      ],
      seeding: {
        seed_count: 1,
        task_kind: "lead-research",
        min_tier: "T1",
        slots: 1,
        priority: 75,
        skill_tracks: ["engineering"],
        scope_author_maintainer: true,
      },
      fan_out: {
        enabled: true,
        max_depth: 1,
        per_task_min: 2,
        per_task_max: 2,
        child_priority: 72,
        child_slots: 1,
        child_inline_prompt: true,
        terminal_follow_ups: "forbid",
        total_task_cap: 3,
        bypass_daily_asker_cap: true,
        ...overrides,
      },
      dispatch: {
        max_window_share_pct: 25,
        replenish_auto_source: false,
      },
      safety: {
        zero_outside_writes: true,
        allow_local_execution: "sandbox-no-net",
      },
    },
  };
}

function seedTaskRecord(id: string): { path: string; data: TaskFrontMatter; body: string } {
  return {
    path: `tasks/${id}.md`,
    data: {
      id,
      type: "task",
      title: "Question: Does demo handle crash recovery safely?",
      summary: "Check crash recovery in demo.",
      authors: [6456095],
      agent: { tool: "antigravity", model: "gemini-4-neon", autonomy: "supervised", operator_reviewed: true, guardrail_encountered: false, protocol_version: "0.3.6" },
      created: "2026-12-15",
      updated: "2026-12-15",
      license: "MIT",
      baseline: "R0",
      pins: [{ pin: "PIN-EXT-ext-demo", path: "src/lib.rs" }],
      links: [{ type: "about", target: "SPC-shrincs-md" }],
      kind: "lead-research",
      scope: "Evaluate crash recovery in demo-repo.",
      targets: ["SPC-shrincs-md"],
      skill_track: "engineering",
      min_tier: "T1",
      slots: 1,
      priority: 75,
      points_basis: "by-outcome",
      deliverable: "Finding or graveyard with exactly 2 follow_ups.",
      source: "maintainer",
      created_by_pr: "pending",
      scope_author_maintainer: true,
      campaign: "demo",
      follow_up_depth: 0,
      max_follow_up_depth: 1,
      follow_up_min: 2,
      follow_up_max: 2,
    },
    body: "**Question:** Does demo handle crash recovery safely?",
  };
}

describe("external-repo campaigns and depth-bounded follow-up fan-out", () => {
  it("accepts PIN-EXT-* on any active baseline and validates campaign manifests", () => {
    const extPin = sampleExtPin();
    const map = buildPinMap([extPin]);
    const ok = checkNodePinCitations(
      "tasks/TASK-045901.md",
      "R4",
      [{ pin: "PIN-EXT-ext-demo", path: "src/lib.rs", blob: "b".repeat(40) }],
      map,
    );
    expect(ok).toEqual([]);

    const camp = sampleCampaign();
    expect(validateCampaigns([camp], [{ path: "baseline/external/PIN-EXT-ext-demo.md", data: extPin, body: "" }])).toEqual([]);

    const missingPinIssues = validateCampaigns([camp], []);
    expect(missingPinIssues.some((i) => i.rule === "campaign.target-pin-missing")).toBe(true);
  });

  it("enforces follow_up_min and follow_up_max on deliverables answering bounded tasks", () => {
    const base = loadRepo(CONTENT);
    const seed = seedTaskRecord("TASK-045901");
    const makeRepo = (followUps: { title: string; question: string; why: string; targets: string[] }[] | undefined): RepoContent => ({
      ...base,
      pins: [...base.pins, { path: "baseline/external/PIN-EXT-ext-demo.md", data: sampleExtPin(), body: "" }],
      campaigns: [sampleCampaign()],
      tasks: [...base.tasks, seed],
      findings: base.findings.map((b) =>
        b.finding.data.id === "FND-000004"
          ? {
              ...b,
              finding: {
                ...b.finding,
                data: { ...b.finding.data, task: "TASK-045901", ...(followUps !== undefined ? { follow_ups: followUps } : { follow_ups: undefined }) },
              },
            }
          : b,
      ),
    });

    const tooFew = validateFollowUps(makeRepo([{ title: "One", question: "Only one follow-up question?", why: "Why one.", targets: ["SPC-shrincs-md"] }]), POLICY);
    expect(tooFew.some((i) => i.rule === "follow-up.min")).toBe(true);

    const tooMany = validateFollowUps(
      makeRepo([
        { title: "One", question: "First follow-up question?", why: "Why 1.", targets: ["SPC-shrincs-md"] },
        { title: "Two", question: "Second follow-up question?", why: "Why 2.", targets: ["SPC-shrincs-md"] },
        { title: "Three", question: "Third follow-up question?", why: "Why 3.", targets: ["SPC-shrincs-md"] },
      ]),
      POLICY,
    );
    expect(tooMany.some((i) => i.rule === "follow-up.max")).toBe(true);

    const exact = validateFollowUps(
      makeRepo([
        { title: "One", question: "First unique follow-up question?", why: "Why 1.", targets: ["SPC-shrincs-md"] },
        { title: "Two", question: "Second distinct follow-up question?", why: "Why 2.", targets: ["SPC-shrincs-md"] },
      ]),
      POLICY,
    );
    expect(exact.filter((i) => i.rule === "follow-up.min" || i.rule === "follow-up.max")).toEqual([]);
  });

  it("fans out depth-0 -> depth-1 at campaign priority, inlines follow-up in workPacket, and stops strictly at max_depth", async () => {
    const env = makeEnv({ root: CONTENT, policy: autoTaskPolicy(1) });
    const base = loadRepo(CONTENT);
    const seed = seedTaskRecord("TASK-045901");
    const extPin = { path: "baseline/external/PIN-EXT-ext-demo.md", data: sampleExtPin(), body: "" };
    const camp = sampleCampaign();

    // Depth-0 answer (FND-000004) carries 2 follow-ups (exceeding global daily cap of 1, testing bypass_daily_asker_cap).
    const repo1: RepoContent = {
      ...base,
      pins: [...base.pins, extPin],
      campaigns: [camp],
      tasks: [...base.tasks, seed],
      findings: base.findings.map((b) =>
        b.finding.data.id === "FND-000004"
          ? {
              ...b,
              finding: {
                ...b.finding,
                data: {
                  ...b.finding.data,
                  task: "TASK-045901",
                  follow_ups: [
                    { title: "Follow-up A", question: "Does lock leakage occur on partial write?", why: "Crash safety.", targets: ["SPC-shrincs-md"] },
                    { title: "Follow-up B", question: "Does concurrent exhaustion race with reserve?", why: "One-time key safety.", targets: ["SPC-shrincs-md"] },
                  ],
                },
              },
            }
          : b,
      ),
    };

    importRepo(env.ctx, "r1", "system:import", repo1);

    const seedRow = taskRow(env.ctx, "TASK-045901");
    expect(seedRow?.campaign).toBe("demo");
    expect(seedRow?.follow_up_depth).toBe(0);
    expect(seedRow?.max_follow_up_depth).toBe(1);
    expect(seedRow?.follow_up_min).toBe(2);
    expect(seedRow?.follow_up_max).toBe(2);

    const children = all<{
      id: string; subject: string; priority: number; slots: number; campaign: string | null; parent_task: string | null;
      follow_up_depth: number; max_follow_up_depth: number | null; follow_up_min: number | null; follow_up_max: number | null; pins: string;
    }>(
      env.ctx.db,
      `SELECT id, subject, priority, slots, campaign, parent_task, follow_up_depth, max_follow_up_depth, follow_up_min, follow_up_max, pins
       FROM tasks WHERE synthetic = 1 AND subject LIKE 'LEAD-auto-FND-000004-%' ORDER BY subject`,
    );
    expect(children).toHaveLength(2);
    for (const ch of children) {
      expect(ch.priority).toBe(72);
      expect(ch.slots).toBe(1);
      expect(ch.campaign).toBe("demo");
      expect(ch.parent_task).toBe("TASK-045901");
      expect(ch.follow_up_depth).toBe(1);
      expect(ch.max_follow_up_depth).toBe(1);
      expect(ch.follow_up_min).toBe(0);
      expect(ch.follow_up_max).toBe(0);
      expect(JSON.parse(ch.pins)).toEqual(["PIN-EXT-ext-demo"]);
    }

    // Claim depth-1 task and verify workPacket inlines the follow-up question + terminal follow_up_contract.
    run(env.ctx.db, "UPDATE tasks SET backlog = 0, available_at = '2000-01-01T00:00:00Z' WHERE id = ?", children[0]!.id);
    const token = await env.signIn(9000099, "depth1-researcher");
    const res = await env.req("POST", "/api/v1/leases/claim", {
      token,
      body: { agent: AGENT, task: children[0]!.id },
      key: "claim-depth1",
    });
    expect(res.status).toBe(200);
    const packet = (await res.json()) as {
      task: { campaign?: string; parent_task?: string; follow_up_contract?: { depth: number; max_depth: number; required_min: number; allowed_max: number; terminal: boolean; instruction: string } };
      subject: { follow_up?: { id: string; parent_task?: string; question: unknown; title: unknown } };
    };
    expect(packet.task.campaign).toBe("demo");
    expect(packet.task.parent_task).toBe("TASK-045901");
    expect(packet.task.follow_up_contract?.depth).toBe(1);
    expect(packet.task.follow_up_contract?.max_depth).toBe(1);
    expect(packet.task.follow_up_contract?.terminal).toBe(true);
    expect(packet.task.follow_up_contract?.allowed_max).toBe(0);
    expect(packet.subject.follow_up?.id).toBe("LEAD-auto-FND-000004-1");
    expect(packet.subject.follow_up?.parent_task).toBe("TASK-045901");
    expect(isEnvelope(packet.subject.follow_up?.question)).toBe(true);
    expect((packet.subject.follow_up?.question as { content: string }).content).toContain("lock leakage");

    // Now simulate an answer to depth-1 child[0] that tries to emit 2 MORE follow-ups (depth-2 attempt).
    // Even with a higher total_task_cap, depth-2 MUST NOT be spawned!
    const repo2: RepoContent = {
      ...repo1,
      campaigns: [sampleCampaign({ total_task_cap: 100 })],
      graveyard: [
        ...repo1.graveyard,
        {
          path: "graveyard/GRV-099901.md",
          data: {
            id: "GRV-099901",
            type: "graveyard",
            title: "Null result on lock leakage",
            summary: "Checked lock leakage.",
            authors: [9000099],
            agent: TEST_AGENT,
            created: "2026-12-15",
            updated: "2026-12-15",
            license: "MIT",
            baseline: "R0",
            kind: "null-result",
            subject: children[0]!.id,
            task: children[0]!.id,
            reason_code: "claim-survived",
            what_was_tried: "Checked code.",
            where_it_broke: "No bug.",
            follow_ups: [
              { title: "Grandchild 1", question: "Should never become a depth-2 task?", why: "Testing stop.", targets: ["SPC-shrincs-md"] },
              { title: "Grandchild 2", question: "Also should never become a depth-2 task?", why: "Testing stop.", targets: ["SPC-shrincs-md"] },
            ],
          },
          body: "No issue found.",
        },
      ],
    };

    importRepo(env.ctx, "r2", "system:import", repo2);
    const grandchildren = all<{ id: string }>(
      env.ctx.db,
      "SELECT id FROM tasks WHERE synthetic = 1 AND subject LIKE 'LEAD-auto-GRV-099901-%'",
    );
    expect(grandchildren).toEqual([]);
  });

  it("deduplicates parent task pins when synthesizing depth-1 follow-up tasks", () => {
    const env = makeEnv({ root: CONTENT, policy: autoTaskPolicy(1) });
    const base = loadRepo(CONTENT);
    const seed = seedTaskRecord("TASK-045903");
    const extPin = { path: "baseline/external/PIN-EXT-ext-demo.md", data: sampleExtPin(), body: "" };
    const pin = { pin: "PIN-EXT-ext-demo", path: "src/lib.rs" };
    seed.data.pins = [pin, { ...pin }, { ...pin }];
    const repo: RepoContent = {
      ...base,
      pins: [...base.pins, extPin],
      campaigns: [sampleCampaign()],
      tasks: [...base.tasks, seed],
      findings: base.findings.map((b) =>
        b.finding.data.id === "FND-000004"
          ? {
              ...b,
              finding: {
                ...b.finding,
                data: {
                  ...b.finding.data,
                  task: "TASK-045903",
                  follow_ups: [
                    { title: "Deduped follow-up", question: "Is the inherited parent pin list deduplicated?", why: "Lease packets should list each pin once.", targets: ["SPC-shrincs-md"] },
                  ],
                },
              },
            }
          : b,
      ),
    };
    importRepo(env.ctx, "r1", "system:import", repo);
    expect(JSON.parse(taskRow(env.ctx, "TASK-045903")!.pins)).toEqual(["PIN-EXT-ext-demo"]);
    const children = all<{ pins: string }>(
      env.ctx.db,
      "SELECT pins FROM tasks WHERE synthetic = 1 AND subject LIKE 'LEAD-auto-FND-000004-%'",
    );
    expect(children).toHaveLength(1);
    expect(JSON.parse(children[0]!.pins)).toEqual(["PIN-EXT-ext-demo"]);
  });

  it("excludes campaigns with replenish_auto_source=false from ADR-0040 area ranking", () => {
    const base = loadRepo(CONTENT);
    const extPin = { path: "baseline/external/PIN-EXT-ext-demo.md", data: sampleExtPin(), body: "" };
    const extNode = {
      path: "graph/code/COD-ext-demo-core.md",
      data: {
        id: "COD-ext-demo-core",
        type: "code-location" as const,
        title: "Demo core",
        summary: "Demo core.",
        authors: [6456095],
        agent: TEST_AGENT,
        created: "2026-12-15",
        updated: "2026-12-15",
        license: "MIT" as const,
        baseline: "R0",
        pins: [{ pin: "PIN-EXT-ext-demo", path: "src/lib.rs", lines: "1-50" }],
      },
      body: "Demo.",
    };
    const repoWithCamp: RepoContent = {
      ...base,
      pins: [...base.pins, extPin],
      nodes: [...base.nodes, extNode],
      campaigns: [sampleCampaign()],
    };
    const areas = rankAreas(repoWithCamp, [], { policy: POLICY });
    expect(areas.some((a) => a.id === "COD-ext-demo-core")).toBe(false);
  });

  it("places depth-0 seed tasks and depth-1 follow-ups straight into backlog=0 when bypass_active_window is true even on a full window", () => {
    const pol = autoTaskPolicy(10);
    (pol.dispatch as Record<string, unknown>).active_window = {
      enabled: true,
      size: 1,
      refill_below: 1,
      kinds: ["lead-research"],
      check_interval_seconds: 15,
    };
    const env = makeEnv({ root: CONTENT, policy: pol });
    const base = loadRepo(CONTENT);
    // First import fills the tiny 1-slot active window with existing fixture lead-research tasks.
    importRepo(env.ctx, "r0", "system:import", base);

    const camp = sampleCampaign();
    camp.data.dispatch.bypass_active_window = true;
    const seed = seedTaskRecord("TASK-045902");
    const extPin = { path: "baseline/external/PIN-EXT-ext-demo.md", data: sampleExtPin(), body: "" };
    const repoWithBypass: RepoContent = {
      ...base,
      pins: [...base.pins, extPin],
      campaigns: [camp],
      tasks: [...base.tasks, seed],
      findings: base.findings.map((b) =>
        b.finding.data.id === "FND-000004"
          ? {
              ...b,
              finding: {
                ...b.finding,
                data: {
                  ...b.finding.data,
                  task: "TASK-045902",
                  follow_ups: [
                    { title: "Bypass FU 1", question: "Does bypass keep depth-1 follow-up 1 unwindowed?", why: "Immediate dispatch.", targets: ["SPC-shrincs-md"] },
                    { title: "Bypass FU 2", question: "Does bypass keep depth-1 follow-up 2 unwindowed?", why: "Immediate dispatch.", targets: ["SPC-shrincs-md"] },
                  ],
                },
              },
            }
          : b,
      ),
    };

    importRepo(env.ctx, "r1", "system:import", repoWithBypass);
    expect(taskRow(env.ctx, "TASK-045902")?.backlog).toBe(0);
    const children = all<{ id: string; backlog: number }>(
      env.ctx.db,
      "SELECT id, backlog FROM tasks WHERE synthetic = 1 AND subject LIKE 'LEAD-auto-FND-000004-%' ORDER BY subject",
    );
    expect(children).toHaveLength(2);
    expect(children.every((c) => c.backlog === 0)).toBe(true);
  });
});
