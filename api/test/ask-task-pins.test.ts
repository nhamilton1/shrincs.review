// ASK tasks copy the pin IDs cited by their question's actual targets (issue 47944).
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { defaultConfig, makeCtx } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { QUESTION_ASK, restoreAskTask, storeAsk } from "../src/implementers.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { taskRow } from "../src/tasks.ts";
import { AGENT, POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const ASKER = 9_500_001;
const profile = { capability: { tracks: ["general", "cryptography", "engineering"], tools: ["python"] } };
const policyWithQuestions = () => {
  const p = structuredClone(POLICY);
  (p.rates as Record<string, unknown>).questions = { auto_task: true, auto_tasks_per_person_per_day: 25, auto_task_slots: 1, priority: 5 };
  return p;
};
const ask = (env: TestEnv, token: string, body: Record<string, unknown>) => env.req("POST", "/api/v1/questions", { token, body });
const Q = { title: "P-521 parameter parsing", question: "Does the P-521 parameter parser reject a scalar at or above the group order?" };
const rebuild = (env: TestEnv) => {
  const entries = allAudit(env.ctx.db);
  const fresh = makeCtx({
    db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: CONTENT,
    config: defaultConfig(), secrets: env.ctx.secrets, policy: env.ctx.policy, random: () => 0,
  });
  rebuildFromAudit(fresh, entries);
  return { fresh, entries };
};

describe("ASK task pins from actual targets (issue 47944)", () => {
  it("copies the target graph nodes' pins, deduplicated in target order", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const token = await env.signIn(ASKER, "asker");
    const res = await ask(env, token, { ...Q, targets: ["COD-bip-impl-sign", "SPC-state-management", "COD-bip-impl-sign"] });
    expect(res.status).toBe(200);
    const { task } = (await res.json()) as { task: string };
    expect(JSON.parse(taskRow(env.ctx, task)!.pins)).toEqual(["PIN-R0-bip-impl", "PIN-R0-bip"]);
  });

  it("copies finding pins, treats a baseline pin target as its own pin, and ignores unknown targets", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const token = await env.signIn(ASKER, "asker");
    const res = await ask(env, token, { ...Q, targets: ["FND-000001", "PIN-R0-csm", "SPC-not-in-repo"] });
    expect(res.status).toBe(200);
    const { task } = (await res.json()) as { task: string };
    expect(JSON.parse(taskRow(env.ctx, task)!.pins)).toEqual(["PIN-R0-bip", "PIN-R0-bip-impl", "PIN-R0-csm"]);
  });

  it("puts the target node's pins and stratum into the lease packet", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const repo = loadRepo(CONTENT);
    repo.nodes.push({
      path: "graph/code/COD-net-node-p521-params.md", body: "",
      data: {
        id: "COD-net-node-p521-params", type: "code-location", title: "P-521 parameters", summary: "Curve constants.", authors: [9000003],
        agent: AGENT, created: "2026-12-01", updated: "2026-12-02", license: "MIT", links: [], baseline: "R0",
        pins: [
          { pin: "PIN-R0-net-node", path: "src/crypto/p521.cpp" },
          { pin: "PIN-R0-net-node", path: "src/script/p2mr.cpp" },
        ],
      } as never,
    });
    env.ctx.repo = repo;
    const asker = await env.signIn(ASKER, "asker");
    const res = await ask(env, asker, { ...Q, targets: ["COD-net-node-p521-params"] });
    expect(res.status).toBe(200);
    const { task } = (await res.json()) as { task: string };
    expect(JSON.parse(taskRow(env.ctx, task)!.pins)).toEqual(["PIN-R0-net-node"]);

    const worker = await env.signIn(ASKER + 1, "worker");
    expect((await env.req("PUT", "/api/v1/me/profile", { token: worker, body: profile })).status).toBe(200);
    env.clock.advance(60 * 60_000);
    const claimed = await env.req("POST", "/api/v1/leases/claim", { token: worker, body: { agent: AGENT, task } });
    expect(claimed.status).toBe(200);
    const packet = (await claimed.json()) as { task: { pins: string[] }; knowledge_context: { stratum: string } };
    expect(packet.task.pins).toEqual(["PIN-R0-net-node"]);
    expect(packet.knowledge_context.stratum).toBe("core-consensus");
  });

  it("audit rebuild restores the recorded pins and baseline when the target changed", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const repo = loadRepo(CONTENT);
    const target = repo.nodes.find((n) => n.data.id === "COD-bip-impl-sign")!;
    (target.data as unknown as Record<string, unknown>).pins = [
      { pin: "PIN-R0-z", path: "SHRINCS.md" },
      { pin: "PIN-R0-a", path: "SHRINCS.md" },
      { pin: "PIN-R0-z", path: "other.md" },
    ];
    repo.baselineCurrent = "R7";
    env.ctx.repo = repo;
    const token = await env.signIn(ASKER, "asker");
    const res = await ask(env, token, { ...Q, targets: ["COD-bip-impl-sign"] });
    expect(res.status).toBe(200);
    const { task } = (await res.json()) as { task: string };
    expect(taskRow(env.ctx, task)).toMatchObject({ pins: '["PIN-R0-z","PIN-R0-a"]', baseline: "R7" });
    const { fresh, entries } = rebuild(env);
    expect(entries.find((e) => e.op === "task.synthesize" && e.object === task)?.data)
      .toMatchObject({ pins: ["PIN-R0-z", "PIN-R0-a"], baseline: "R7" });
    // The fresh checkout still has COD-bip-impl-sign, with its original pins and baseline R0.
    expect(taskRow(fresh, task)).toMatchObject({ pins: '["PIN-R0-z","PIN-R0-a"]', baseline: "R7" });
  });

  it("audit rebuild restores recorded pins when the target is missing from the fresh checkout", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const repo = loadRepo(CONTENT);
    repo.nodes.push({
      path: "graph/code/COD-missing-target.md", body: "",
      data: {
        id: "COD-missing-target", type: "code-location", title: "Missing target", summary: "Gone from the fixture.", authors: [9000003],
        agent: AGENT, created: "2026-12-01", updated: "2026-12-02", license: "MIT", links: [], baseline: "R0",
        pins: [{ pin: "PIN-R0-missing", path: "SHRINCS.md" }],
      } as never,
    });
    env.ctx.repo = repo;
    const token = await env.signIn(ASKER, "asker");
    const res = await ask(env, token, { ...Q, targets: ["COD-missing-target"] });
    expect(res.status).toBe(200);
    const { task } = (await res.json()) as { task: string };
    expect(JSON.parse(taskRow(env.ctx, task)!.pins)).toEqual(["PIN-R0-missing"]);
    const { fresh } = rebuild(env);
    expect(JSON.parse(taskRow(fresh, task)!.pins)).toEqual(["PIN-R0-missing"]);
    expect(taskRow(fresh, task)!.baseline).toBe("R0");
  });

  it("audit rebuild keeps an explicitly recorded empty pin list", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const repo = loadRepo(CONTENT);
    const target = repo.nodes.find((n) => n.data.id === "COD-bip-impl-sign")!;
    (target.data as unknown as Record<string, unknown>).pins = [];
    env.ctx.repo = repo;
    const token = await env.signIn(ASKER, "asker");
    const res = await ask(env, token, { ...Q, targets: ["COD-bip-impl-sign"] });
    expect(res.status).toBe(200);
    const { task } = (await res.json()) as { task: string };
    expect(JSON.parse(taskRow(env.ctx, task)!.pins)).toEqual([]);
    const { fresh, entries } = rebuild(env);
    expect(entries.find((e) => e.op === "task.synthesize" && e.object === task)?.data)
      .toMatchObject({ pins: [], baseline: "R0" });
    // The fresh checkout's COD-bip-impl-sign cites PIN-R0-bip-impl: the recorded empty list wins.
    expect(JSON.parse(taskRow(fresh, task)!.pins)).toEqual([]);
  });

  it("old audit entries without recorded pins or baseline fall back to the replay checkout", async () => {
    const env = makeEnv({ root: CONTENT, policy: policyWithQuestions() });
    const { entry } = storeAsk(env.ctx, QUESTION_ASK, ASKER, {
      title: Q.title, question: Q.question, targets: ["COD-bip-impl-sign"], subject: "general",
    }, false, "req-old-entry");
    restoreAskTask(env.ctx, "TASK-990001", { subject: `${entry.id}#question` });
    expect(taskRow(env.ctx, "TASK-990001")).toMatchObject({ pins: '["PIN-R0-bip-impl"]', baseline: "R0" });
  });
});
