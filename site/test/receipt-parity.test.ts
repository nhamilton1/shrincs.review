// Issue #56650: the site uses the snapshot's resolved review receipt times (not the lease issue time) so a
// designation recorded between lease issue and submission derives the same finding state as the API and ledger.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptySnapshot } from "@shrincs/checker";
import type { RepoContent } from "@shrincs/checker";
import { writePreloadedRepo } from "../src/lib/preload.ts";
import { bundle, emptyRepo, findingData, reviewRec } from "../../checker/test/fixtures.ts";

const F = "FND-000912";
const DAY = "2026-12-15";
const dirs: string[] = [];
const prevRepo = process.env.SHRINCS_PRELOADED_REPO_JSON;
const prevSnapshot = process.env.API_SNAPSHOT;

afterEach(async () => {
  if (prevRepo === undefined) delete process.env.SHRINCS_PRELOADED_REPO_JSON;
  else process.env.SHRINCS_PRELOADED_REPO_JSON = prevRepo;
  if (prevSnapshot === undefined) delete process.env.API_SNAPSHOT;
  else process.env.API_SNAPSHOT = prevSnapshot;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await vi.resetModules();
});

function receiptRepo(): RepoContent {
  const finding = findingData(F, {
    title: "Example",
    summary: "Example",
    claim: "Example",
    authors: [1],
    created: DAY,
    updated: DAY,
    claimed_severity: "low",
    targets: ["SPC-fxmss"],
  });
  const reviews = [2, 3, 4].map((person) => {
    const rev = `REV-00091${person}`;
    const lease = `LSE-00091${person}`;
    const review = reviewRec(F, person, "invalid", "low", { created: DAY, updated: DAY, lease, task: `TASK-00091${person}` });
    review.data.id = rev;
    review.data.created = DAY;
    review.path = `findings/${F}/reviews/${rev}.md`;
    return review;
  });
  return emptyRepo({ findings: [bundle(finding, reviews)] });
}

function receiptSnapshot(withReceipts: boolean, recorded: Record<string, string> = {}) {
  const snapshot = emptySnapshot("2026-12-16T00:00:00.000Z");
  for (const id of [1, 2, 3, 4]) {
    snapshot.people.push({ id, login: `u${id}`, tier: "T2", tier_inputs: {}, badge: false, maintainer: false, probation: false });
  }
  snapshot.require_final_auto_review = true;
  snapshot.designations = [{
    object: F,
    kind: "finding",
    verdict: "valid",
    severity: "low",
    confidence: 0.91,
    duplicate_of: null,
    citations: [],
    reasoning: "test",
    model: "test-model",
    cost_usd: 0.01,
    effect: "decides",
    status: "decided",
    confirmed_by: null,
    confirmed_at: null,
    at: `${DAY}T12:00:00Z`,
    automatic: true,
  }];
  for (const person of [2, 3, 4]) {
    snapshot.leases.push({
      id: `LSE-00091${person}`,
      task: `TASK-00091${person}`,
      slot: person,
      holder: person,
      holder_login: `u${person}`,
      kind: "finding-review",
      agent_declared: { tool: "test", model: "test", autonomy: "supervised", operator_reviewed: true, protocol_version: "0.3.10" },
      issued_at: `${DAY}T10:00:00Z`,
      last_heartbeat_at: `${DAY}T10:00:00Z`,
      expires_at: `${DAY}T15:00:00Z`,
      hard_deadline: `${DAY}T15:00:00Z`,
      extensions_used: 0,
      points_locked: null,
      state: "fulfilled",
      release_reason: null,
      reserved_ids: [`REV-00091${person}`],
      submissions: ["https://github.com/shrincsnet/shrincs.review/pull/1"],
      notes: [],
    });
  }
  return withReceipts ? { ...snapshot, review_recorded_at: recorded } : snapshot;
}

async function loadSite(snapshot: unknown, repo: RepoContent) {
  const dir = mkdtempSync(join(tmpdir(), "receipt-parity-"));
  dirs.push(dir);
  const snapshotPath = join(dir, "snapshot.json");
  const repoPath = join(dir, "repo.json");
  writeFileSync(snapshotPath, JSON.stringify(snapshot));
  writePreloadedRepo(repoPath, repo);
  process.env.API_SNAPSHOT = snapshotPath;
  process.env.SHRINCS_PRELOADED_REPO_JSON = repoPath;
  vi.resetModules();
  return await import("../src/lib/data.ts");
}

describe("review receipt parity between snapshot and site", () => {
  const dir = process.env.RECEIPT_PARITY_DIR;
  if (dir) {
    it("agrees with the Rust settlement and streamed snapshot", async () => {
      const finding = JSON.parse(readFileSync(join(dir, "finding.json"), "utf8"));
      const snapshot = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
      const site = await loadSite(snapshot, emptyRepo({ findings: [finding] }));
      expect(site.outcomes.get(F)?.state).toBe("refuted");
      expect(site.outcomes.get(F)?.designation?.overturned).toBe(true);
      expect(site.snapshot.ledger.filter((row) => row.subject === F && row.person === 1))
        .toEqual([expect.objectContaining({ event: "finding-refuted", centipoints: -600 })]);
    });
  }
  it("shows the refuted outcome when reviews were submitted after a designation that followed lease issue", async () => {
    const recorded = Object.fromEntries([2, 3, 4].map((person) => [`REV-00091${person}`, `${DAY}T14:00:00Z`]));
    const snapshot = receiptSnapshot(true, recorded);
    const site = await loadSite(snapshot, receiptRepo());
    expect(site.deriveCtx.reviewRecordedAt?.("REV-000912", 2, F)).toBe(`${DAY}T14:00:00Z`);
    const outcome = site.outcomes.get(F);
    expect(outcome?.state).toBe("refuted");
    expect(outcome?.designation?.overturned).toBe(true);
  });

  it("keeps the claim-time fallback for older snapshots without resolved receipt times", async () => {
    const snapshot = receiptSnapshot(false);
    const site = await loadSite(snapshot, receiptRepo());
    expect(site.deriveCtx.reviewRecordedAt?.("REV-000912", 2, F)).toBe(`${DAY}T10:00:00Z`);
    const outcome = site.outcomes.get(F);
    expect(outcome?.state).toBe("accepted");
    expect(outcome?.designation?.applied).toBe(true);
    expect(outcome?.designation?.overturned).toBe(false);
  });

  it("does not substitute lease issue time for a new snapshot's empty map", async () => {
    const snapshot = receiptSnapshot(true, {});
    const site = await loadSite(snapshot, receiptRepo());
    expect(site.deriveCtx.reviewRecordedAt?.("REV-000912", 2, F)).toBeUndefined();
    expect(site.outcomes.get(F)?.state).toBe("accepted");
  });

  it("does not substitute lease issue time for an unresolved review in a present map", async () => {
    const snapshot = receiptSnapshot(true, { "REV-000912": `${DAY}T14:00:00Z`, "REV-000913": `${DAY}T14:00:00Z` });
    const site = await loadSite(snapshot, receiptRepo());
    expect(site.deriveCtx.reviewRecordedAt?.("REV-000912", 2, F)).toBe(`${DAY}T14:00:00Z`);
    expect(site.deriveCtx.reviewRecordedAt?.("REV-000914", 4, F)).toBeUndefined();
    expect(site.outcomes.get(F)?.state).toBe("refuted");
  });

  it.each([
    ["array", []],
    ["null", null],
    ["string", "REV-000912"],
    ["number", 1],
    ["missing timezone", { "REV-000912": `${DAY}T14:00:00` }],
    ["date only", { "REV-000912": DAY }],
    ["non-string time", { "REV-000912": 14 }],
    ["rolled-over date", { "REV-000912": "2026-02-30T14:00:00Z" }],
  ])("rejects a malformed present review_recorded_at (%s)", async (_name, malformed) => {
    const snapshot = { ...receiptSnapshot(false), review_recorded_at: malformed };
    await expect(loadSite(snapshot, receiptRepo())).rejects.toThrow(/review_recorded_at/);
  });
});
