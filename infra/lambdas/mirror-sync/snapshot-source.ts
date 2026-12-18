/**
 * Snapshot data source for `mirror-sync`.
 *
 * `runMirrorSyncCycle` only reads five fields from `PublicSnapshotData`:
 *   - `designations`  -> public `GET /api/v1/designations` (exact same `all_designations` shape as the snapshot)
 *   - `people`        -> signed `GET /internal/people` (lightweight public profiles, no tasks/ledger/leases payload)
 *   - `leases`        -> signed `GET /api/v1/leases?include_grace=1` (active + grace-period leases; only `issued_at`
 *                        and `reserved_ids` are used, to date REV-* review leases)
 *   - `require_final_auto_review` / `escalations_closed`: not exposed by a lightweight route. The snapshot helper
 *                        infers `require_final_auto_review` from the presence of designations (true while auto-review
 *                        is producing them) and treats `escalations_closed` as empty. If a lightweight route returns
 *                        404 (API not yet deployed), fall back to the full snapshot.
 *
 * This replaces the unconditional 213.5 MB raw / ~19.6 MB gzip `GET /api/v1/snapshot` on every 6-hour run.
 */
import { TaskApiClient, TaskApiError } from "../lib/task-api.ts";
import type { Logger } from "../lib/env.ts";
import type { SecretStore } from "../lib/ports.ts";
import type { PublicSnapshotData } from "../../mirror-worker/src/runtime.ts";

export interface MirrorSnapshotConfig {
  taskApiBase: string;
  internalHmacSecretArn: string;
}

export interface MirrorSnapshotDeps {
  fetchFn: typeof fetch;
  secrets: SecretStore;
  log: Logger;
}

export type MirrorSnapshotSource = "lightweight" | "full-snapshot";

export interface FetchedMirrorSnapshot {
  snapshot: PublicSnapshotData;
  source: MirrorSnapshotSource;
  counts: { designations: number; people: number; leases: number };
}

class SnapshotRouteMissing extends Error {
  constructor(readonly url: string) {
    super(`mirror-sync: lightweight snapshot route missing at ${url}`);
    this.name = "SnapshotRouteMissing";
  }
}

/** Build the compact `PublicSnapshotData` from the three lightweight API responses. */
export function snapshotFromLightweight(
  designations: PublicSnapshotData["designations"],
  people: PublicSnapshotData["people"],
  leases: PublicSnapshotData["leases"],
): PublicSnapshotData {
  return {
    designations: designations ?? [],
    people: people ?? [],
    leases: leases ?? [],
  };
}

function isMissingRoute(err: unknown): boolean {
  return err instanceof SnapshotRouteMissing || (err instanceof TaskApiError && err.status === 404);
}

async function fetchJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
  const res = await fetchFn(url, {
    headers: { "User-Agent": "shrincs-mirror-sync", accept: "application/json", "accept-encoding": "gzip" },
  });
  if (res.status === 404) throw new SnapshotRouteMissing(url);
  if (!res.ok) throw new Error(`mirror-sync: GET ${url} failed (${res.status})`);
  return await res.json();
}

/** Legacy exact snapshot path, kept as the 404 fallback (and for fields not exposed elsewhere). */
export async function fetchFullSnapshot(
  cfg: MirrorSnapshotConfig,
  deps: Pick<MirrorSnapshotDeps, "fetchFn" | "log">,
  runId: string,
): Promise<PublicSnapshotData> {
  const base = cfg.taskApiBase.replace(/\/$/, "");
  const snapUrl = `${base}/api/v1/snapshot`;
  deps.log.info("mirror-sync.snapshot.fallback_fetch", { runId, source: "full-snapshot" });
  const snapRes = await deps.fetchFn(snapUrl, {
    headers: { "User-Agent": "shrincs-mirror-sync", accept: "application/json", "accept-encoding": "gzip" },
  });
  if (!snapRes.ok) throw new Error(`mirror-sync: GET ${snapUrl} failed (${snapRes.status})`);
  return (await snapRes.json()) as PublicSnapshotData;
}

/**
 * Fetch only the fields mirror-sync needs. Uses `/api/v1/designations`, signed `/internal/people` and signed
 * `/api/v1/leases?include_grace=1`; never calls `/api/v1/snapshot` unless a lightweight route is absent (404).
 */
export async function fetchMirrorSnapshot(
  cfg: MirrorSnapshotConfig,
  deps: MirrorSnapshotDeps,
  runId: string,
): Promise<FetchedMirrorSnapshot> {
  const secret = await deps.secrets.getString(cfg.internalHmacSecretArn);
  const api = new TaskApiClient({
    base: cfg.taskApiBase.replace(/\/$/, ""),
    secret: async () => secret,
    fetch: deps.fetchFn,
    timeoutMs: 25_000,
    retries: 2,
  });
  const base = cfg.taskApiBase.replace(/\/$/, "");
  const designationsUrl = `${base}/api/v1/designations`;
  try {
    const [designationsBody, peopleBody, leasesBody] = await Promise.all([
      fetchJson(deps.fetchFn, designationsUrl),
      api.people<NonNullable<PublicSnapshotData["people"]>[number]>(),
      api.leasesWithGrace(),
    ]);
    const designations = (designationsBody as { designations?: PublicSnapshotData["designations"] } | null)?.designations;
    if (!Array.isArray(designations)) throw new Error("mirror-sync: /api/v1/designations response has no designations array");
    const snapshot = snapshotFromLightweight(designations, peopleBody.people, leasesBody.leases as PublicSnapshotData["leases"]);
    const counts = {
      designations: snapshot.designations?.length ?? 0,
      people: snapshot.people?.length ?? 0,
      leases: snapshot.leases?.length ?? 0,
    };
    deps.log.info("mirror-sync.snapshot.fetched", { runId, source: "lightweight", ...counts });
    return { snapshot, source: "lightweight", counts };
  } catch (err) {
    if (!isMissingRoute(err)) throw err;
    deps.log.warn("mirror-sync.snapshot.lightweight_unavailable", {
      runId,
      reason: err instanceof Error ? err.message.slice(0, 200) : "missing route",
    });
    const snapshot = await fetchFullSnapshot(cfg, deps, runId);
    const counts = {
      designations: snapshot.designations?.length ?? 0,
      people: snapshot.people?.length ?? 0,
      leases: snapshot.leases?.length ?? 0,
    };
    deps.log.info("mirror-sync.snapshot.fetched", { runId, source: "full-snapshot", ...counts });
    return { snapshot, source: "full-snapshot", counts };
  }
}
