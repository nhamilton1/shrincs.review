// Work-queue lookups (migration v9): the dispatcher asks about each open task's leases on every next-task and
// sign-in, and heartbeats and sweeps read notes and reserved IDs per lease. These must use an index, not scan.
import { describe, expect, it } from "vitest";
import { all, openDb, run } from "../src/db.ts";
import { ADVISORY_ITEMS_PER_KIND, attention } from "../src/leases.ts";
import { LEGACY_POLICY, makeEnv } from "./helpers.ts";

const plan = (sql: string): string => {
  const db = openDb(":memory:");
  return all<{ detail: string }>(db, `EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join(" | ");
};

describe("work-queue indexes (v9)", () => {
  // The statements below are the ones in tasks.ts (slotCounts), leases.ts (freeSlots, rankCandidates' onTask,
  // chooseSlot, stuckState, notesFor, leasePublic/workPacket) with literals in place of parameters.
  const cases: [string, string, string][] = [
    ["slotCounts", "SELECT SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) AS a FROM leases WHERE task = 'T'", "leases_task"],
    ["freeSlots", "SELECT slot FROM leases WHERE task = 'T' AND state IN ('active','fulfilled')", "leases_task"],
    ["onTask", "SELECT agent FROM leases WHERE task = 'T' AND state IN ('active','fulfilled')", "leases_task"],
    ["chooseSlot (unbounded)", "SELECT MAX(slot) AS m FROM leases WHERE task = 'T'", "leases_task"],
    ["stuckState notes", "SELECT content, at FROM notes WHERE lease = 'L' ORDER BY seq", "notes_lease"],
    ["notesFor", "SELECT * FROM notes WHERE task = 'T' AND seq > 0 ORDER BY seq LIMIT 100", "notes_task"],
    ["reserved IDs", "SELECT id FROM lease_ids WHERE lease = 'L' ORDER BY id", "lease_ids_lease"],
    ["advisory per kind", "SELECT object FROM advisory WHERE kind = 'k' ORDER BY at DESC, object LIMIT 100", "advisory_kind_at"],
  ];
  for (const [name, sql, index] of cases) {
    it(`${name} searches ${index}`, () => {
      const p = plan(sql);
      expect(p).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
      expect(p).not.toMatch(/\bSCAN (leases|notes|lease_ids|advisory)\b(?! USING)/);
    });
  }
});

describe("tasks of one subject during an import (v26)", () => {
  // The statements of tasks.ts (synthesize's decided findings, closeSubjectReviewTasks) with literals in place of
  // parameters. The index on open tasks (migration v26) must not be chosen: SQLite then reads every open task once for
  // each decided finding or subject, which was most of the time an import held the writer.
  const cases: [string, string, string][] = [
    ["decided finding", "SELECT id FROM tasks WHERE synthetic = 1 AND subject IN ('F','F#escalation') AND subject IS NOT NULL AND +base_state = 'open' ORDER BY id", "tasks_subject_only"],
    ["closeSubjectReviewTasks", "SELECT id FROM tasks WHERE synthetic = 1 AND kind IN ('object-review','statement-check') AND subject = 'S' AND +base_state = 'open'", "tasks_subject"],
  ];
  for (const [name, sql, index] of cases) {
    it(`${name} searches ${index}`, () => {
      const p = plan(sql);
      expect(p).toMatch(new RegExp(`SEARCH tasks USING (COVERING )?INDEX ${index}\\b`));
      expect(p).not.toContain("tasks_base_state_id");
    });
  }
  it("is what the plain form of the statement would not do", () => {
    expect(plan("SELECT id FROM tasks WHERE synthetic = 1 AND subject IN ('F','F#escalation') AND base_state = 'open'")).toContain("tasks_base_state_id");
  });
});

describe("advisory queues in /me/attention", () => {
  it("returns the newest items per kind with the full count, and none for lease preflight", async () => {
    const env = makeEnv({ policy: LEGACY_POLICY });
    for (let i = 0; i < ADVISORY_ITEMS_PER_KIND + 5; i++) {
      run(env.ctx.db, "INSERT INTO advisory (kind, object, at) VALUES ('quick-submission', ?, ?)", `LSE-${String(i).padStart(6, "0")}#pr1`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
    }
    run(env.ctx.db, "INSERT INTO advisory (kind, object, at) VALUES ('needs-expert', 'discussion:9', '2026-01-02T00:00:00.000Z')");
    const a = attention(env.ctx, 1);
    expect(a.advisory_queues.map((q) => [q.kind, q.items.length, q.total])).toEqual([["needs-expert", 1, 1], ["quick-submission", ADVISORY_ITEMS_PER_KIND, ADVISORY_ITEMS_PER_KIND + 5]]);
    const quick = a.advisory_queues[1]!.items;
    expect(quick[0]).toBe(`LSE-${String(ADVISORY_ITEMS_PER_KIND + 4).padStart(6, "0")}#pr1`); // newest first
    expect(quick).not.toContain("LSE-000000#pr1"); // the oldest five fall off
    expect(attention(env.ctx, 1, { advisory: false }).advisory_queues).toEqual([]);
  });
});
