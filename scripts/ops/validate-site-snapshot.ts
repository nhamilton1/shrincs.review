// Reject stale, incomplete, or empty fallback API data before publishing the site.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TASK_STATES } from "../../checker/src/model.ts";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Publication requires live input; local fixture and offline builds can still use emptySnapshot. */
export function validateSiteSnapshot(snapshot: unknown, now = Date.now()): void {
  if (!record(snapshot) || snapshot.schema !== "shrincs-api-snapshot/1") throw new Error("Site snapshot has an invalid schema");
  const at = typeof snapshot.generated_at === "string" ? Date.parse(snapshot.generated_at) : NaN;
  if (!Number.isFinite(at) || new Date(at).toISOString() !== snapshot.generated_at || now - at > 5 * 60_000 || at - now > 60_000) {
    throw new Error("Site snapshot is missing or outside the five-minute freshness window");
  }
  if (!record(snapshot.status) || !record(snapshot.status.protocol) || !record(snapshot.status.budget) ||
    !Array.isArray(snapshot.status.components) || !Array.isArray(snapshot.status.incidents) ||
    !["leases", "audit", "intake", "orchestrator_runs"].every((key) => Array.isArray(snapshot[key]))) {
    throw new Error("Site snapshot is incomplete: required status or collections missing");
  }
  // Even the initial import has the unbounded unsolicited-finding task. Points can legitimately be empty.
  if (!Array.isArray(snapshot.tasks) || !snapshot.tasks.length || !snapshot.tasks.every((t) =>
    typeof t?.id === "string" && t.id && TASK_STATES.includes(t.state) && count(t.slots) &&
    count(t.active) && count(t.fulfilled) && Array.isArray(t.holders) && t.holders.length === t.active)) {
    throw new Error("Site snapshot has missing or invalid tasks");
  }
  if (!Array.isArray(snapshot.people) || !snapshot.people.every((p) => count(p?.id) && typeof p.login === "string" && typeof p.tier === "string") ||
    !Array.isArray(snapshot.ledger) || !snapshot.ledger.every((e) => count(e?.person) && count(e.seq) && Number.isSafeInteger(e.centipoints) &&
      typeof e.event === "string" && typeof e.subject === "string" && typeof e.at === "string" && Number.isFinite(Date.parse(e.at)))) {
    throw new Error("Site snapshot has missing or invalid leaderboard data");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const path = process.argv[2];
  if (!path) throw new Error("Site snapshot validation requires a snapshot file path");
  validateSiteSnapshot(JSON.parse(readFileSync(path, "utf8")));
}
