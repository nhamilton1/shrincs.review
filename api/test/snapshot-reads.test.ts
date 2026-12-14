import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { allAudit } from "../src/audit.ts";
import { run, tx } from "../src/db.ts";
import { buildSnapshot, exportData, readSnapshot, snapshotLeases } from "../src/snapshot.ts";
import { sqliteReadLayer } from "../src/sqlite-reads.ts";
import { makeEnv } from "./helpers.ts";

it("includes the first profile grant in the same snapshot audit tail and respects outer rollback", async ({ onTestFinished }) => {
  const env = makeEnv();
  await env.signIn(500, "pat");
  const { ctx } = env;
  ctx.governance.throughput = [{
    id: 500, login: "pat", profile: "partner", reason: "test", granted_by: "admin",
    granted_at: "2026-12-01", expires: "2027-01-01",
  }];
  const before = allAudit(ctx.db);
  const read = readSnapshot(ctx, 1).pipe(Effect.provide(sqliteReadLayer(ctx.db)));
  expect(() => tx(ctx.db, () => {
    const snapshot = Effect.runSync(read);
    expect(snapshot.people.find((p) => p.id === 500)?.throughput?.profile).toBe("partner");
    expect(snapshot.audit).toMatchObject([{ op: "throughput.apply", object: "u500" }]);
    expect(JSON.stringify(snapshot)).toBe(JSON.stringify(buildSnapshot(ctx, 1)));
    throw new Error("rollback profile");
  })).toThrow("rollback profile");
  expect(allAudit(ctx.db)).toEqual(before);

  const dir = mkdtempSync(join(tmpdir(), "snapshot-rollback-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  run(ctx.db, "UPDATE tasks SET slots = 'broken' WHERE id = 'TASK-000001'");
  expect(() => exportData(ctx, dir)).toThrow();
  expect(allAudit(ctx.db)).toEqual(before);
  expect(readdirSync(join(dir, "api"))).toEqual([]);
});

it("uses one cutoff and exports all lease history once, in manifest and wire order", ({ onTestFinished }) => {
  const { ctx, clock } = makeEnv();
  const dir = mkdtempSync(join(tmpdir(), "snapshot-reads-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [id, endedAt] of [["L-2", "2026-12-03T12:00:00.000Z"], ["L-1", "2026-12-03T11:59:59.999Z"]] as const) {
    run(ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
      expires_at, hard_deadline, state, last_checkpoint_at, ended_at)
      VALUES (?, 'TASK-000001', 1, 1, 'review', '{}', '', '', '', '', 'expired', '', ?)`, id, endedAt);
  }
  const view = { ...ctx, now: () => {
    const now = clock.now();
    clock.advance(1_000);
    return now;
  } };
  const snapshot = buildSnapshot(view, 0);
  expect(snapshot.generated_at).toBe(snapshot.status.generated_at);
  expect(snapshot.audit).toEqual([]);
  expect(snapshot.leases.map((l) => l.id)).toEqual(["L-2"]);
  const leases = snapshotLeases(ctx, { all: true });
  const prepare = vi.spyOn(ctx.db, "prepare");
  try {
    const { files, manifest } = exportData(view, dir);
    const queries = prepare.mock.calls.map(([sql]) => sql);
    expect(queries.filter((sql) => /FROM lease_ids\b/.test(sql))).toHaveLength(1);
    expect(queries.some((sql) => /FROM orchestrator_runs\b/.test(sql))).toBe(false);
    expect(files.filter((f) => f.kind !== "audit").map((f) => f.kind)).toEqual([
      "ledger", "leases", "tasks", "people", "intake", "follow-ups", "questions", "status",
    ]);
    const segment = (kind: string) => readFileSync(join(dir, files.find((f) => f.kind === kind)!.path), "utf8");
    expect(segment("leases")).toBe(`${JSON.stringify(leases)}\n`);
    expect(JSON.parse(readFileSync(manifest, "utf8")).generated_at).toBe(JSON.parse(segment("status")).generated_at);
  } finally {
    prepare.mockRestore();
  }
});
