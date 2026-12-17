import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { emptySnapshot } from "@shrincs/checker";
import { emptyRepo } from "../../checker/test/fixtures.ts";
import { writePreloadedRepo } from "../src/lib/preload.ts";
import { isInPrizeWindow, isInRollingWindow, rollingWindowSinceMs } from "../src/lib/leaderboard-telemetry.ts";
import { INAUGURAL_CYCLE_START_MS, prizeCycleFor } from "../src/lib/prizes.ts";

const DAY_MS = 86_400_000;

describe("snapshot cutoff for rolling leaderboard windows", () => {
  it("includes both inclusive boundaries and rejects rows 1 ms outside them", () => {
    const now = Date.parse("2026-12-21T14:00:00.000Z");
    const start = now - 7 * DAY_MS;
    expect(rollingWindowSinceMs(now, 7)).toBe(start);
    expect(isInRollingWindow(start - 1, now, 7)).toBe(false);
    expect(isInRollingWindow(start, now, 7)).toBe(true);
    expect(isInRollingWindow(now, now, 7)).toBe(true);
    expect(isInRollingWindow(now + 1, now, 7)).toBe(false);

    // The all-time window has no lower bound but still uses the snapshot as its upper bound.
    expect(isInRollingWindow(now - 30 * DAY_MS, now, null)).toBe(true);
    expect(isInRollingWindow(now - 1, now, null)).toBe(true);
    expect(isInRollingWindow(now, now, null)).toBe(true);
    expect(isInRollingWindow(now + 1, now, null)).toBe(false);
  });

  it("caps the rolling table in data.ts while preserving the original ledger", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snapshot-cutoff-"));
    try {
      const now = Date.parse("2026-12-21T14:00:00.000Z");
      const start = now - 7 * DAY_MS;
      const s = emptySnapshot(new Date(now).toISOString());
      const person = 10107;
      s.ledger = [start - 1, start, now, now + 1].map((at, i) => ({
        seq: i + 1,
        person,
        event: "finding-accepted",
        subject: `FND-90000${i}`,
        at: new Date(at).toISOString(),
        centipoints: [550, 100, 250, 400][i]!,
        policy_version: "points-11",
        agent: null,
        reverses: null,
      }));
      s.people = [{ id: person, tier: "T2", login: "fixture" } as never];
      const snapshotPath = join(dir, "snapshot.json");
      const repoPath = join(dir, "repo.json");
      writeFileSync(snapshotPath, JSON.stringify(s));
      writePreloadedRepo(repoPath, emptyRepo());
      vi.resetModules();
      vi.stubEnv("API_SNAPSHOT", snapshotPath);
      vi.stubEnv("SHRINCS_PRELOADED_REPO_JSON", repoPath);
      const data = await import("../src/lib/data.ts");

      expect(data.snapshot.ledger).toHaveLength(4);
      expect(data.leaderboard("overall", "7d")).toEqual([
        expect.objectContaining({ id: person, centipoints: 350, entries: 2 }),
      ]);
      expect(data.workSplitOf(person, "7d").totalCp).toBe(350);
      expect(data.pointsOf(person)).toBe(900);
      expect(data.personTelemetry(person).creditedItems).toBe(3);
      expect(data.risingBoard("7d")[0]?.gainCp).toBe(350);
      expect(data.velocityBoard("7d")[0]?.gainCp).toBe(350);
      const cycle = prizeCycleFor(now);
      expect(data.prizeStandings(cycle.startMs, cycle.endMs)[0]).toMatchObject({ centipoints: 250, entries: 1 });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fixed prize windows stay separate from the rolling snapshot cutoff", () => {

  it("keeps the half-open Tuesday prize interval boundaries", () => {
    expect(new Date(INAUGURAL_CYCLE_START_MS).toISOString()).toBe("2026-12-15T14:00:00.000Z");
    const cycle = prizeCycleFor(INAUGURAL_CYCLE_START_MS);
    expect(isInPrizeWindow(cycle.startMs - 1, cycle.startMs, cycle.endMs)).toBe(false);
    expect(isInPrizeWindow(cycle.startMs, cycle.startMs, cycle.endMs)).toBe(true);
    expect(isInPrizeWindow(cycle.endMs - 1, cycle.startMs, cycle.endMs)).toBe(true);
    expect(isInPrizeWindow(cycle.endMs, cycle.startMs, cycle.endMs)).toBe(false);
  });

});
