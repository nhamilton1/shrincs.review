// Task tools and profile tools are free text. They are compared by key (toolKey), not by exact string, so a profile
// saying "python" is offered a task that needs "Python 3". Ported from pull request 1209. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import type { Tier } from "@shrincs/checker";
import { toolKey } from "../src/leases.ts";
import { refreshTier } from "../src/people.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

function setTier(env: TestEnv, id: number, tier: Tier): void {
  env.ctx.governance.exceptions = [...env.ctx.governance.exceptions.filter((e) => e.id !== id), { id, login: `u${id}`, tier, reason: "test", issue: 1, granted_by: "u1", granted_at: "2000-01-01", expires: "2999-01-01" }];
  refreshTier(env.ctx, id);
}

/** One open task; every fixture task is retired first so only the test's tasks are on offer. */
function task(env: TestEnv, o: { id: string; kind: string; priority?: number; tools?: string[] }): void {
  const review = o.kind === "finding-review";
  const nowIso = env.ctx.now().toISOString();
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at, tools)
    VALUES (?, ?, 't', 's', 1, 'general', 'T1', 6, ?, 'by-outcome', 'open', 1, ?, 1, '[9300001]', ?, ?, ?, ?)`)
    .run(o.id, o.kind, o.priority ?? 0, review ? `FND-${o.id.slice(5)}` : `ASK-${o.id.slice(5)}#question`, review ? "low" : null, nowIso, nowIso, JSON.stringify(o.tools ?? []));
}

async function contributor(env: TestEnv, id: number, tools: string[]): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["general"], tools } } })).status).toBe(200);
  setTier(env, id, "T2");
  return t;
}

const nextTask = async (env: TestEnv, t: string): Promise<string | undefined> => {
  env.clock.advance(11_000);
  return ((await (await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } })).json()) as { task?: { id: string } }).task?.id;
};

function setup(): TestEnv {
  const env = makeEnv();
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, tools: ["regtest node built from PIN-R1-net-node", "Python 3"] });
  task(env, { id: "TASK-009801", kind: "object-review" });
  return env;
}

describe("tool names match by key, not by exact text", () => {
  it("toolKey folds spellings of the same tool together", () => {
    expect(["Python 3", "python", "python3", " Python 3.12 "].map(toolKey)).toEqual(["python", "python", "python", "python"]);
    expect(["regtest node built from PIN-R1-net-node", "regtest", "Regtest node"].map(toolKey)).toEqual(["regtest", "regtest", "regtest"]);
    expect(["Rust toolchain", "cargo"].map(toolKey)).toEqual(["rust", "rust"]);
    expect(["Lean 4", "lean"].map(toolKey)).toEqual(["lean", "lean"]);
    expect(["Rocq 9.2", "coq"].map(toolKey)).toEqual(["rocq", "rocq"]);
    expect(toolKey("none")).toBe("none");
    expect(toolKey("SageMath")).toBe("sagemath");
    expect(toolKey("Sage-Math")).not.toBe(toolKey("SageMath")); // unknown tools still compare by their words
  });

  it("a profile saying python and regtest is offered a task that needs Python 3 and a regtest node", async () => {
    const env = setup();
    expect(await nextTask(env, await contributor(env, 9_310_012, ["python", "regtest"]))).toBe("TASK-009901");
  });

  it("a missing tool still hides the task", async () => {
    const env = setup();
    expect(await nextTask(env, await contributor(env, 9_310_013, ["python"]))).toBe("TASK-009801");
    expect(await nextTask(env, await contributor(env, 9_310_014, []))).toBe("TASK-009801");
    expect(await nextTask(env, await contributor(env, 9_310_015, ["rust", "lean"]))).toBe("TASK-009801");
  });

  it("an exact match and a task that needs no tools work as before", async () => {
    const env = setup();
    expect(await nextTask(env, await contributor(env, 9_310_016, ["regtest node built from PIN-R1-net-node", "Python 3"]))).toBe("TASK-009901");
    const plain = setup();
    plain.ctx.db.prepare("UPDATE tasks SET tools = ? WHERE id = 'TASK-009901'").run(JSON.stringify(["none"]));
    expect(await nextTask(plain, await contributor(plain, 9_310_017, []))).toBe("TASK-009901");
  });
});
