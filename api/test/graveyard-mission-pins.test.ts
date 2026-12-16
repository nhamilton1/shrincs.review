import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { get } from "../src/db.ts";
import { claimMissionBatch, submitMissionVerdicts } from "../src/graveyard-mission.ts";
import { SCHNITZEL_ID } from "../src/throughput.ts";
import { FIXTURE, makeEnv } from "./helpers.ts";

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "shrincs-grv-pins-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  mkdirSync(join(dir, "graveyard"), { recursive: true });
  writeFileSync(
    join(dir, "graveyard", "GRV-000001.md"),
    [
      "---",
      'id: "GRV-000001"',
      'type: "graveyard"',
      'title: "Duplicate graveyard pins"',
      'summary: "Checked the subject with repeated pins."',
      "authors: [880002]",
      "agent:",
      '  tool: "claude-code"',
      '  model: "claude-opus-5-5"',
      '  autonomy: "autopilot"',
      "  operator_reviewed: false",
      '  protocol_version: "0.3.4"',
      'created: "2026-12-12"',
      'updated: "2026-12-12"',
      'baseline: "R4"',
      "pins:",
      '  - pin: "PIN-R4-libshrincs-full"',
      '  - pin: "PIN-R4-libshrincs-full"',
      '  - pin: "PIN-R4-libshrincs-full"',
      '  - pin: "PIN-R4-libshrincs-full"',
      "links:",
      '  - type: "about"',
      '    target: "TASK-033982"',
      'license: "MIT"',
      'kind: "null-result"',
      'subject: "TASK-033982"',
      'reason_code: "other"',
      'what_was_tried: "Checked surface path."',
      'where_it_broke: "Stopped at boundary."',
      'reusable_parts: "None."',
      "---",
      "",
      "# GRV-000001",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "tasks", "TASK-033982.md"),
    [
      "---",
      'id: "TASK-033982"',
      'type: "task"',
      'title: "Subject task pins"',
      'summary: "Subject task whose pins the misalignment verifier needs."',
      "authors: [6456095]",
      'agent: { tool: none, model: none, autonomy: manual, operator_reviewed: true, protocol_version: "0.1.0" }',
      'created: "2026-12-14"',
      'updated: "2026-12-14"',
      "license: MIT",
      "kind: lead-research",
      "scope: Answer the question.",
      "targets: [COD-libshrincs-hgrind-8byte-pr]",
      "baseline: R4",
      "pins:",
      "  - pin: PIN-R4-libshrincs-hgrind",
      "  - pin: PIN-R4-libshrincs",
      "  - pin: PIN-R4-bip",
      "  - pin: PIN-R4-libshrincs-full",
      "skill_track: formal-methods",
      "min_tier: T1",
      "slots: 1",
      "priority: 44",
      "points_basis: by-outcome",
      "deliverable: One PR.",
      "source: maintainer",
      'created_by_pr: "pending"',
      "---",
      "",
      "# Subject task pins",
      "",
    ].join("\n"),
  );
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

describe("graveyard mission misalignment pins", () => {
  it("deduplicates graveyard pins and includes the subject task's pins in first-seen order", async () => {
    const env = makeEnv({ root: makeFixture() });
    await env.signIn(SCHNITZEL_ID, "Schnitzel");
    const claimed = claimMissionBatch(
      env.ctx,
      SCHNITZEL_ID,
      { grv_ids: ["GRV-000001"], agent: { model: "deepseek-r1" } },
      "req-claim-pins",
    ) as { leases: { lease_id: string }[] };
    const res = submitMissionVerdicts(
      env.ctx,
      SCHNITZEL_ID,
      {
        lease: claimed.leases[0]!.lease_id,
        decision: "misalignment",
        reasoning: "The graveyard record checked the wrong pin.",
        model: "deepseek-r1",
      },
      "req-verdict-pins",
    ) as { verdicts: { verification_task_id: string }[] };
    const taskId = res.verdicts[0]!.verification_task_id;
    const row = get<{ pins: string }>(env.ctx.db, "SELECT pins FROM tasks WHERE id = ?", taskId)!;
    expect(JSON.parse(row.pins)).toEqual([
      "PIN-R4-libshrincs-full",
      "PIN-R4-libshrincs-hgrind",
      "PIN-R4-libshrincs",
      "PIN-R4-bip",
    ]);
  });
});
