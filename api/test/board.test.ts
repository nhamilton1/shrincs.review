import { describe, expect, it } from "vitest";
import { makeEnv } from "./helpers.ts";
import { run } from "../src/db.ts";

describe("task views agree with the board after a lease deadline (issue 13279)", () => {
  type View = { state: string; active: number; holders: unknown[] };
  async function views(env: ReturnType<typeof makeEnv>) {
    const board = ((await (await env.req("GET", "/api/v1/board")).json()) as { tasks: (View & { id: string })[] }).tasks.find((t) => t.id === "TASK-000001")!;
    const detail = (await (await env.req("GET", "/api/v1/tasks/TASK-000001")).json()) as View;
    const open = ((await (await env.req("GET", "/api/v1/tasks?state=open")).json()) as { tasks: { id: string }[] }).tasks.some((t) => t.id === "TASK-000001");
    return { board, detail, open };
  }
  // Either deadline ends the lease: heartbeat silence first, then the hard deadline first.
  for (const [name, expiresIn, hardIn] of [["heartbeat deadline", 1000, 60_000], ["hard deadline", 60_000, 1000]] as const) {
    it(`before the sweep runs, all three views drop a lease past its ${name}`, async () => {
      const env = makeEnv();
      await env.signIn(41, "board-holder");
      run(env.ctx.db, "UPDATE tasks SET slots = 1 WHERE id = 'TASK-000001'");
      const at = env.clock.now().getTime();
      run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
        VALUES ('LSE-000901', 'TASK-000001', 1, 41, 'review', '{}', ?, ?, ?, ?, 'active', ?)`,
        new Date(at).toISOString(), new Date(at).toISOString(), new Date(at + expiresIn).toISOString(), new Date(at + hardIn).toISOString(), new Date(at).toISOString());
      const held = await views(env);
      expect(held.board).toMatchObject({ state: "full", active: 1, holders: ["board-holder"] });
      expect(held.detail).toMatchObject({ state: "full", active: 1, holders: [{ id: 41, login: "board-holder", lease: "LSE-000901" }] });
      expect(held.open).toBe(false);
      env.clock.advance(16_001); // past the deadline and the board's cache; no sweep has run
      expect(env.ctx.db.prepare("SELECT state FROM leases WHERE id = 'LSE-000901'").get()).toMatchObject({ state: "active" });
      const ended = await views(env);
      expect(ended.board).toMatchObject({ state: "open", active: 0, holders: [] });
      expect(ended.detail).toMatchObject({ state: "open", active: 0, holders: [] });
      expect(ended.open).toBe(true);
    });
  }
});

describe("public board", () => {
  it("returns compact task state, hides holder IDs and notes, and excludes expired leases", async () => {
    const env = makeEnv();
    await env.signIn(41, "board-holder");
    run(env.ctx.db, "UPDATE tasks SET slots = 1 WHERE id = 'TASK-000001'");
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
      VALUES ('lease-secret-id', 'TASK-000001', 1, 41, 'review', '{}', ?, ?, ?, ?, 'active', ?)`,
      env.clock.now().toISOString(), env.clock.now().toISOString(), new Date(env.clock.now().getTime() + 1000).toISOString(), new Date(env.clock.now().getTime() + 60_000).toISOString(), env.clock.now().toISOString());
    const response = await env.req("GET", "/api/v1/board");
    const body = await response.json() as { schema: string; generated_at: string; ledger_entry_count: number; ledger_max_seq: number | null; tasks: Array<Record<string, unknown>> };
    const task = body.tasks.find((entry) => entry.id === "TASK-000001")!;
    expect(body.schema).toBe("shrincs-board/1");
    expect(new Date(body.generated_at).toISOString()).toBe(body.generated_at);
    expect(body.ledger_entry_count).toBe(0);
    expect(body.ledger_max_seq).toBeNull();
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
