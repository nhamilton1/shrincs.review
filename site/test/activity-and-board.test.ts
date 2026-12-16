// Targeted checks for the Dec 16 site backlog: stable Atom entry IDs, task-record link guard, rolling vs prize
// windows, and the Overall Other / Rising split explanation for promoted misalignments and graveyard mission checks.
import { describe, expect, it } from "vitest";
import type { SnapshotLedgerEntry } from "@shrincs/checker";
import { activityAtomFeed } from "../src/lib/activity-atom.ts";
import { taskRecordHref } from "../src/lib/board.ts";
import {
  classifySplitBucket, classifyTrackEvent, computeWorkSplit, isInPrizeWindow, isInRollingWindow, resolveRootEntry,
} from "../src/lib/leaderboard-telemetry.ts";
import { INAUGURAL_CYCLE_START_MS, prizeCycleFor } from "../src/lib/prizes.ts";

const item = (object: string, action: string, at: string, actor = "alice") => ({
  at, actor, actorId: 1, action, object, objectType: "tasks", negative: false,
});
const entryIds = async (items: ReturnType<typeof item>[]) => {
  const res = activityAtomFeed("https://shrincs.review", "Activity", "/activity.xml", items, (id) => `/node/${id}/`, "2026-12-16T00:00:00Z");
  const xml = await res.text();
  return [...xml.matchAll(/<id>(tag:[^<]*:activity:[^<]*)<\/id>/g)].map((m) => m[1]!);
};

describe("Activity Atom entry IDs", () => {
  it("keeps existing entry IDs when a newer event is added at the top", async () => {
    const older = item("TASK-000001", "task claimed", "2026-12-15T10:00:00Z");
    const newer = item("TASK-000002", "task claimed", "2026-12-15T11:00:00Z");
    const before = await entryIds([newer, older]);
    const after = await entryIds([item("FND-000001", "finding recorded", "2026-12-15T12:00:00Z"), newer, older]);
    expect(before).toHaveLength(2);
    expect(after.slice(1)).toEqual(before);
    expect(new Set(after).size).toBe(after.length);
    expect(before.every((id) => !/:0$/.test(id))).toBe(true);
  });

  it("adds a suffix only when two events share the same object, action and time", async () => {
    const a = item("TASK-000001", "task claimed", "2026-12-15T10:00:00Z");
    const duplicate = item("TASK-000001", "task claimed", "2026-12-15T10:00:00Z", "bob");
    const ids = await entryIds([a, duplicate]);
    expect(ids[0]).toBe("tag:shrincs.review,2026:activity:TASK-000001:task claimed:2026-12-15T10:00:00.000Z");
    expect(ids[1]).toBe(`${ids[0]}:2`);
  });
});

describe("task board record links", () => {
  it("links only task IDs that have a repo node page", () => {
    const known = new Set(["TASK-000001"]);
    expect(taskRecordHref("TASK-000001", known)).toBe("/node/TASK-000001/");
    expect(taskRecordHref("TASK-900966", known)).toBeNull();
  });
});

describe("rolling 7-day window vs fixed Tuesday prize week", () => {
  it("shows both points in the rolling table and only the boundary point in the current prize table", () => {
    expect(new Date(INAUGURAL_CYCLE_START_MS).toISOString()).toBe("2026-12-15T14:00:00.000Z");
    const cycle = prizeCycleFor(INAUGURAL_CYCLE_START_MS);
    const boundary = cycle.startMs; // Tuesday 09:00 AM ET
    const justBefore = boundary - 60_000;
    const now = boundary + 5 * 60_000;
    const points = [
      { at: justBefore, cp: 100 },
      { at: boundary, cp: 100 },
    ];
    const rolling = points.filter((p) => isInRollingWindow(p.at, now, 7));
    const prize = points.filter((p) => isInPrizeWindow(p.at, cycle.startMs, cycle.endMs));
    expect(rolling).toHaveLength(2);
    expect(rolling.reduce((sum, p) => sum + p.cp, 0)).toBe(200);
    expect(prize).toHaveLength(1);
    expect(prize.reduce((sum, p) => sum + p.cp, 0)).toBe(100);
  });
});


function ledgerEntry(
  seq: number, centipoints: number, event: string, subject: string, reverses: number | null = null,
): SnapshotLedgerEntry {
  return { seq, person: 101, centipoints, event, subject, policy_version: "points-10", at: "2026-12-15T15:00:00Z", agent: null, reverses };
}

describe("mission credits in Overall Other vs Rising Findings / Reviews", () => {
  const entries = [
    ledgerEntry(1, 1000, "misalignment-promoted", "MIS-000001"),
    ledgerEntry(2, 2500, "graveyard-mission-check", "GRV-000001"),
    ledgerEntry(3, -400, "reversal", "MIS-000001", 1),
    ledgerEntry(4, -600, "reversal", "GRV-000001", 2),
  ];
  const bySeq = new Map(entries.map((e) => [e.seq, e]));

  it("keeps both credits and their reversals under Other in Overall, and mirrors them in Rising", () => {
    const overallTrackOf = (seq: number) => {
      const root = resolveRootEntry(seq, bySeq)!;
      return classifyTrackEvent(root.event, root.subject);
    };
    expect(classifyTrackEvent("misalignment-promoted", "MIS-000001")).toBeNull();
    expect(classifyTrackEvent("graveyard-mission-check", "GRV-000001")).toBeNull();
    for (const seq of [1, 2, 3, 4]) expect(overallTrackOf(seq)).toBeNull();

    expect(classifySplitBucket(1, bySeq)).toBe("findings");
    expect(classifySplitBucket(3, bySeq)).toBe("findings");
    expect(classifySplitBucket(2, bySeq)).toBe("reviews");
    expect(classifySplitBucket(4, bySeq)).toBe("reviews");

    const split = computeWorkSplit(entries, bySeq);
    expect(split.findingsCp).toBe(600);
    expect(split.reviewsCp).toBe(1900);
    expect(split.otherCp).toBe(0);
    expect(split.totalCp).toBe(2500);
    expect(classifyTrackEvent("finding-accepted", "FND-000001")).toBe("findings");
    expect(classifyTrackEvent("review-matched", "FND-000001")).toBe("reviews");
  });
});
