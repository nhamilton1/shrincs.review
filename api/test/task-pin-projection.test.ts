// Task pin IDs are projected once into task rows, follow-up tasks and lease work packets (#42179).
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo } from "@shrincs/checker";
import { leaseRow, workPacket } from "../src/leases.ts";
import { ensureSynthetic, importRepo, taskRow } from "../src/tasks.ts";
import { AGENT, LEGACY_POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const PROFILE = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };

describe("task pin projection", () => {
  it("deduplicates repeated pin IDs when importing a repo task", () => {
    const env = makeEnv({ root: CONTENT });
    const base = loadRepo(CONTENT);
    const task = base.tasks.find((t) => t.data.id === "TASK-000001")!;
    const pin = (task.data.pins ?? [])[0]!;
    const repo = {
      ...base,
      tasks: base.tasks.map((t) =>
        t.data.id === "TASK-000001" ? { ...t, data: { ...t.data, pins: [pin, { ...pin }, { ...pin }] } } : t,
      ),
    };
    importRepo(env.ctx, "r1", "system:import", repo);
    expect(JSON.parse(taskRow(env.ctx, "TASK-000001")!.pins)).toEqual([pin.pin]);
  });

  it("deduplicates synthetic task pins and legacy lease packet pins", async () => {
    const env = makeEnv({ policy: structuredClone(LEGACY_POLICY), root: CONTENT });
    importRepo(env.ctx, "r1", "system:import", loadRepo(CONTENT));
    ensureSynthetic(
      env.ctx,
      {
        kind: "lead-research", subject: "LEAD-auto-GRV-032790-2", round: 1, title: "Follow-up: LEAD-auto-GRV-032790-2",
        slots: 1, badgeSlots: 0, minTier: "T1", track: "general", authors: [7001], severity: null, targets: [],
        baseline: "R0", pins: ["PIN-R0-bip", "PIN-R0-bip", "PIN-R4-net-wallet", "PIN-R0-bip"],
      },
      "r1",
      "test",
    );
    const synthetic = env.ctx.db.prepare("SELECT id, pins FROM tasks WHERE subject = 'LEAD-auto-GRV-032790-2'").get() as { id: string; pins: string };
    expect(JSON.parse(synthetic.pins)).toEqual(["PIN-R0-bip", "PIN-R4-net-wallet"]);

    const token = await env.signIn(9_870_020, "pin-projection");
    expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
    env.ctx.db.prepare("UPDATE tasks SET pins = ? WHERE id = 'TASK-000001'")
      .run(JSON.stringify(["PIN-R0-bip", "PIN-R0-bip", "PIN-R4-net-wallet", "PIN-R0-bip"]));
    const claimed = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000001" } });
    expect(claimed.status).toBe(200);
    const lease = ((await claimed.json()) as { lease: { id: string } }).lease;
    const packet = workPacket(env.ctx, leaseRow(env.ctx, lease.id)!);
    expect((packet.task as { pins: string[] }).pins).toEqual(["PIN-R0-bip", "PIN-R4-net-wallet"]);
  });
});
