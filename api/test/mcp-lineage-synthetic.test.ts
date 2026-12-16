import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isEnvelope, loadRepo, type Policy } from "@shrincs/checker";
import { get, run } from "../src/db.ts";
import { callTool } from "../src/mcp/tools.ts";
import { importRepo } from "../src/tasks.ts";
import { POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");

function autoTaskOn(): Policy {
  const p = structuredClone(POLICY) as Policy;
  ((p.rates as Record<string, unknown>).follow_ups as Record<string, unknown>).auto_task = true;
  return p;
}

interface LineageNode {
  id: string;
  record_kind: string;
  state: string;
  title: unknown;
  relation?: string;
  children: LineageNode[];
}

describe("MCP lineage_tree synthetic task lineage", () => {
  it("resolves an active synthetic follow-up task through its public projection without leaking raw task fields", () => {
    const env = makeEnv({ root: CONTENT, policy: autoTaskOn() });
    importRepo(env.ctx, "lineage-r1", "system:import", loadRepo(CONTENT));
    const taskId = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND subject = 'LEAD-auto-FND-000001-1'")!.id;
    const marker1 = "RAW_TASK_TITLE_SENTINEL_8441";
    const marker2 = "RAW_TASK_SCOPE_SENTINEL_9372";
    run(env.ctx.db, "UPDATE tasks SET title = ?, scope = ?, deliverable = ?, subject_authors = ? WHERE id = ?", marker1, marker2, marker2, "[999999]", taskId);

    const tree = JSON.parse(callTool(env.ctx, "lineage_tree", { id: taskId })) as LineageNode & {
      ancestors: LineageNode[];
      descendants: LineageNode[];
      matching_topics: string[];
    };
    expect(tree.id).toBe(taskId);
    expect(tree.record_kind).toBe("task");
    expect(tree.state).toBe("open");
    expect(isEnvelope(tree.title)).toBe(true);
    expect((tree.title as { content: string }).content).toContain(`Follow-up: LEAD-auto-FND-000001-1`);
    expect(tree.ancestors[0]?.id).toBe("LEAD-auto-FND-000001-1");
    expect(tree.ancestors[0]?.relation).toBe("follow-up-task");
    expect(isEnvelope(tree.ancestors[0]?.title)).toBe(true);
    expect(tree.ancestors[0]?.children.some((c) => c.id === "FND-000001" && c.relation === "follow-up")).toBe(true);

    const raw = JSON.stringify(tree);
    expect(raw).not.toContain(marker1);
    expect(raw).not.toContain(marker2);

    expect(() => callTool(env.ctx, "lineage_tree", { id: "TASK-999999" })).toThrow(/unknown record TASK-999999/);
  });
});
