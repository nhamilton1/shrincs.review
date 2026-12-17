// Issue #56714: the published prize shortlist must not give a finding outside the five mission
// boards the "Spec & Proofs" label or core-protocol's sort priority.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { emptySnapshot } from "@shrincs/checker";
import { writePreloadedRepo } from "../src/lib/preload.ts";
import { bundle, decisionRec, emptyRepo, findingData } from "../../checker/test/fixtures.ts";

describe("prize shortlist mission board", () => {
  it("labels an unlisted mission candidate Other and sorts it after a named core-protocol board", async () => {
    const temp = mkdtempSync(join(tmpdir(), "shortlist-board-"));
    const prevRepo = process.env.SHRINCS_PRELOADED_REPO_JSON;
    const prevSnapshot = process.env.API_SNAPSHOT;
    try {
      const at = "2026-12-16T00:00:00.000Z";
      const snapshot = emptySnapshot("2026-12-16T11:17:24.003Z");
      const synthetic = (id: string, targets: string[], pins: { pin: string; path: string; blob: string }[], title: string, cp: number) => {
        const f = findingData(id, {
          title,
          summary: title,
          claim: title,
          authors: [9001],
          created: "2026-12-15",
          updated: "2026-12-15",
          targets,
          pins,
          links: [],
          finding_type: "impl-bug",
          claimed_severity: "medium",
        });
        const item = bundle(f, [], [decisionRec(id, { outcome: "accepted", verified_severity: "medium", created: "2026-12-16" })]);
        snapshot.ledger.push({
          seq: snapshot.ledger.length + 1,
          person: 9001,
          event: "finding-accepted",
          subject: id,
          at,
          agent: null,
          reverses: null,
          policy_version: "points-11",
          centipoints: cp,
        });
        return item;
      };
      // The unlisted Qt/desktop candidate has more centipoints than the real core-protocol one,
      // so the buggy core-protocol fallback puts it first as well as labeling it Spec & Proofs.
      const items = [
        synthetic("FND-900001", ["IMP-net-node"], [{ pin: "PIN-R4-net-node", path: "src/qt/bitcoin.cpp", blob: "a".repeat(40) }], "Desktop Qt user interface label", 2400),
        synthetic("FND-900002", ["SPC-fxmss"], [{ pin: "PIN-R4-bip", path: "SHRINCS.md", blob: "a".repeat(40) }], "Protocol specification fixture", 80),
      ];
      const repo = emptyRepo({ findings: items });
      const repoPath = join(temp, "repo.json");
      const snapshotPath = join(temp, "snapshot.json");
      writePreloadedRepo(repoPath, repo);
      writeFileSync(snapshotPath, JSON.stringify(snapshot));
      process.env.SHRINCS_PRELOADED_REPO_JSON = repoPath;
      process.env.API_SNAPSHOT = snapshotPath;
      const site = await import("../src/lib/data.ts");
      const records = site.prizeFindingCandidates(Date.parse("2026-12-15T14:00Z"), Date.parse("2026-12-22T14:00Z"));
      expect(records.map((r) => r.id)).toEqual(["FND-900002", "FND-900001"]);
      expect(records.find((r) => r.id === "FND-900001")).toMatchObject({
        missionBoard: null,
        missionShort: "Other",
        awardedCp: 2400,
      });
      expect(records.find((r) => r.id === "FND-900002")).toMatchObject({
        missionBoard: "core-protocol",
        missionShort: "Spec & Proofs",
        awardedCp: 80,
      });
    } finally {
      if (prevRepo === undefined) delete process.env.SHRINCS_PRELOADED_REPO_JSON;
      else process.env.SHRINCS_PRELOADED_REPO_JSON = prevRepo;
      if (prevSnapshot === undefined) delete process.env.API_SNAPSHOT;
      else process.env.API_SNAPSHOT = prevSnapshot;
      rmSync(temp, { recursive: true, force: true });
      await vi.resetModules();
    }
  });
});
