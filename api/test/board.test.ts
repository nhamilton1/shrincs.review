import { describe, expect, it } from "vitest";
import { makeEnv } from "./helpers.ts";
import { run } from "../src/db.ts";

describe("public board", () => {
  it("returns compact task state, hides holder IDs and notes, and excludes expired leases", async () => {
    const env = makeEnv();
    await env.signIn(41, "board-holder");
    run(env.ctx.db, "UPDATE tasks SET slots = 1 WHERE id = 'TASK-000001'");
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
      VALUES ('lease-secret-id', 'TASK-000001', 1, 41, 'review', '{}', ?, ?, ?, ?, 'active', ?)`,
      env.clock.now().toISOString(), env.clock.now().toISOString(), new Date(env.clock.now().getTime() + 1000).toISOString(), new Date(env.clock.now().getTime() + 60_000).toISOString(), env.clock.now().toISOString());
    const response = await env.req("GET", "/api/v1/board");
    const body = await response.json() as { schema: string; generated_at: string; tasks: Array<Record<string, unknown>> };
    const task = body.tasks.find((entry) => entry.id === "TASK-000001")!;
    expect(body.schema).toBe("shrincs-board/1");
    expect(new Date(body.generated_at).toISOString()).toBe(body.generated_at);
    expect(task).toEqual({ id: "TASK-000001", state: "full", slots: 1, active: 1, fulfilled: 0, holders: ["board-holder"] });
    expect(JSON.stringify(body)).not.toContain("lease-secret-id");
    expect(Object.keys(task).sort()).toEqual(["active", "fulfilled", "holders", "id", "slots", "state"]);
    expect(response.headers.get("cache-control")).toBe("public, max-age=15");
    env.clock.advance(1001);
    expect((await env.req("GET", "/api/v1/board")).headers.get("cache-control")).toBe("public, max-age=13");
    env.clock.advance(15_000);
    const expired = await (await env.req("GET", "/api/v1/board")).json() as typeof body;
    const expiredTask = expired.tasks.find((entry) => entry.id === "TASK-000001")!;
    expect(expiredTask).toMatchObject({ state: "open", active: 0, holders: [] });
    run(env.ctx.db, "UPDATE leases SET state = 'fulfilled' WHERE task = 'TASK-000001'");
    env.clock.advance(15_000);
    const fulfilled = await (await env.req("GET", "/api/v1/board")).json() as typeof body;
    expect(fulfilled.tasks.find((t) => t.id === "TASK-000001")).toMatchObject({ state: "awaiting-outcome", active: 0, fulfilled: 1, holders: [] });
    expect(fulfilled.tasks.find((t) => t.id === "unsolicited-finding")).toMatchObject({ state: "open", slots: 0 });
  });
});
