import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { run } from "../src/db.ts";
import { buildSnapshot, exportData } from "../src/snapshot.ts";
import { captureConsole, makeEnv } from "./helpers.ts";

it("diagnoses a stored text priority only when the public catalog selects that task", async () => {
  const { console, warn } = captureConsole();
  const env = makeEnv({ console });
  run(env.ctx.db, "UPDATE tasks SET priority = 'high' WHERE id = 'TASK-000001'");

  const filtered = await env.req("GET", "/api/v1/tasks?kind=graph-curation");
  expect(filtered.status).toBe(200);
  expect(await filtered.json()).toMatchObject({ tasks: [{ id: "TASK-000002", priority: 1 }] });
  expect(warn).toEqual([]);

  const selected = await env.req("GET", "/api/v1/tasks?kind=area-review");
  expect(selected.status).toBe(200);
  expect(await selected.json()).toMatchObject({ tasks: [{ id: "TASK-000001", priority: "high" }] });
  expect(warn).toEqual([["public_projection.schema_mismatch", "/api/v1/tasks", "$.tasks[0].priority"]]);
});

it.for([0, 1])("preserves snapshot and export priority behavior for synthetic=%i", async (synthetic, { onTestFinished }) => {
  const env = makeEnv();
  run(env.ctx.db, "UPDATE tasks SET synthetic = ?, priority = 1 WHERE id = 'TASK-000001'", synthetic);
  const expected = buildSnapshot(env.ctx).tasks;
  const task = expected.find((task) => task.id === "TASK-000001")!;
  if (synthetic) Object.assign(task, { priority: "high" });
  else expect(task).not.toHaveProperty("priority");
  run(env.ctx.db, "UPDATE tasks SET priority = 'high' WHERE id = 'TASK-000001'");
  const snapshot = await env.req("GET", "/api/v1/snapshot");
  expect(snapshot.status).toBe(200);
  expect((await snapshot.json() as { tasks: unknown }).tasks).toEqual(expected);

  const dir = mkdtempSync(join(tmpdir(), "task-priority-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const tasks = exportData(env.ctx, dir).files.find((file) => file.kind === "tasks")!;
  expect(JSON.parse(readFileSync(join(dir, tasks.path), "utf8"))).toEqual(expected);
});
