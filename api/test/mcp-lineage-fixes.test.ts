import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { callTool, MAX_RESULT_BYTES, TOOLS } from "../src/mcp/tools.ts";
import { FIXTURE, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");

function largeLineageRepo(env: ReturnType<typeof makeEnv>) {
  const repo = structuredClone(env.ctx.repo!);
  const template = structuredClone(repo.tasks[0]!);
  const makeTask = (id: string, parent?: string) => {
    const task = structuredClone(template);
    task.path = `tasks/${id}.md`;
    task.data.id = id;
    task.data.title = `Lineage node ${"x".repeat(320)} ${id}`;
    if (parent) task.data.parent = parent;
    return task;
  };
  const root = "TASK-900000";
  repo.tasks.push(makeTask(root));
  for (let i = 0; i < 30; i++) {
    const child = `TASK-9001${String(i).padStart(2, "0")}`;
    repo.tasks.push(makeTask(child, root));
    for (let j = 0; j < 30; j++) repo.tasks.push(makeTask(`TASK-${910000 + i * 30 + j}`, child));
  }
  return repo;
}

describe("MCP lineage_tree byte cap", () => {
  it("bounds an oversized lineage tree and reports explicit truncation metadata (#53352, #44547)", () => {
    const env = makeEnv({ root: CONTENT });
    env.ctx.repo = largeLineageRepo(env);
    const raw = callTool(env.ctx, "lineage_tree", { id: "TASK-900000", depth: 3 });
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const tree = JSON.parse(raw) as {
      id: string;
      truncated: boolean;
      requested_depth: number;
      effective_depth: number;
      max_bytes: number;
      total_nodes: number;
      returned_nodes: number;
      omitted_nodes: number;
      ancestors: unknown[];
      descendants: unknown[];
    };
    expect(tree.id).toBe("TASK-900000");
    expect(tree.truncated).toBe(true);
    expect(tree.requested_depth).toBe(3);
    expect(tree.effective_depth).toBeLessThan(3);
    expect(tree.effective_depth).toBeGreaterThanOrEqual(1);
    expect(tree.max_bytes).toBe(MAX_RESULT_BYTES);
    expect(tree.returned_nodes).toBeGreaterThan(1);
    expect(tree.total_nodes).toBeGreaterThan(tree.returned_nodes);
    expect(tree.omitted_nodes).toBe(tree.total_nodes - tree.returned_nodes);
    expect(tree.ancestors.length + tree.descendants.length).toBeGreaterThan(0);
  });

  it("leaves a fitting lineage_tree unchanged without truncation metadata", () => {
    const env = makeEnv({ root: CONTENT });
    const raw = callTool(env.ctx, "lineage_tree", { id: "FND-000001", depth: 2 });
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const tree = JSON.parse(raw) as Record<string, unknown>;
    expect(tree.truncated).toBeUndefined();
  });
});

describe("MCP validate_draft text alias", () => {
  it("accepts text as an unambiguous alias for content and rejects both (#52434, #50317)", () => {
    const env = makeEnv({ root: FIXTURE });
    const draft = "---\nid: LEAD-000123\ntype: lead\ntitle: x\n---\nbody";
    const byContent = JSON.parse(callTool(env.ctx, "validate_draft", { path: "leads/LEAD-000123.md", content: draft })) as Record<string, unknown>;
    const byText = JSON.parse(callTool(env.ctx, "validate_draft", { path: "leads/LEAD-000123.md", text: draft })) as Record<string, unknown>;
    expect(byText).toEqual(byContent);
    expect(() => callTool(env.ctx, "validate_draft", { path: "leads/LEAD-000123.md", content: draft, text: draft })).toThrow(/not both/);
    expect(() => callTool(env.ctx, "validate_draft", { path: "leads/LEAD-000123.md" })).toThrow(/content.*text/);
    const schema = TOOLS.find((t) => t.name === "validate_draft")!.inputSchema;
    expect(schema.required).toEqual(["path"]);
    expect(schema.properties.text?.type).toBe("string");
  });
});
