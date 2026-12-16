// Gate fixture regression for #41381: an external campaign pin under baseline/external/ is accepted by the same
// loader + validateContent path the hygiene gate runs, with a campaign manifest and a task citing the pin.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { describe, expect, it } from "vitest";
import { loadRepo } from "../src/loader.ts";
import { validateContent } from "../src/validate.ts";
import { policy } from "./fixtures.ts";

const GATE_FIXTURE = fileURLToPath(new URL("../../tests/fixtures/content", import.meta.url));

const EXT_PIN = {
  id: "PIN-EXT-ext-demo",
  type: "baseline-pin",
  title: "External campaign demo pin",
  summary: "Demo external pin for the gate fixture regression.",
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

const CAMPAIGN = {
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
  },
  dispatch: {
    max_window_share_pct: 25,
    replenish_auto_source: false,
  },
  safety: {
    zero_outside_writes: true,
    allow_local_execution: "sandbox-no-net",
  },
};

describe("campaign PIN-EXT pins against the gate fixture", () => {
  it("loads baseline/external/PIN-EXT-* and validates a citing task without pin.unknown or schema.format", () => {
    const root = mkdtempSync(join(tmpdir(), "gate-fixture-campaign-"));
    try {
      cpSync(GATE_FIXTURE, root, { recursive: true });
      mkdirSync(join(root, "baseline/external"), { recursive: true });
      writeFileSync(join(root, "baseline/external/PIN-EXT-ext-demo.md"), `---\n${stringify(EXT_PIN)}---\nExternal pin.\n`);
      mkdirSync(join(root, "campaigns/demo"), { recursive: true });
      writeFileSync(join(root, "campaigns/demo/campaign.yaml"), stringify(CAMPAIGN));

      const seed = readFileSync(join(root, "tasks", "TASK-000001.md"), "utf8");
      const task = seed
        .replace("id: TASK-000001", "id: TASK-045901")
        .replace("pins: [{ pin: PIN-R0-bip, path: SHRINCS.md }]", `pins: [{ pin: PIN-EXT-ext-demo, path: src/lib.rs, blob: "${"b".repeat(40)}" }]`)
        .replace("source: seed-pack", "source: maintainer\ncampaign: demo\nfollow_up_min: 2\nfollow_up_max: 2");
      writeFileSync(join(root, "tasks", "TASK-045901.md"), task);

      const loadIssues: ReturnType<typeof validateContent> = [];
      const repo = loadRepo(root, loadIssues);
      expect(repo.pins.some((p) => p.data.id === "PIN-EXT-ext-demo" && p.path === "baseline/external/PIN-EXT-ext-demo.md")).toBe(true);
      expect(repo.campaigns?.map((c) => c.data.id)).toEqual(["demo"]);

      const relevant = [...loadIssues, ...validateContent(repo, policy)]
        .filter((i) => i.path === "tasks/TASK-045901.md" || i.path.startsWith("baseline/external/") || i.path.startsWith("campaigns/"));
      expect(relevant.filter((i) => i.level === "error")).toEqual([]);
      expect(relevant.some((i) => i.rule === "pin.unknown" || i.rule === "schema.format")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
