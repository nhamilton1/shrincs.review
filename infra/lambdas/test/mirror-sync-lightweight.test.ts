import { describe, expect, it, vi } from "vitest";
import type { PublicSnapshotData } from "../../mirror-worker/src/runtime.ts";
import type { Logger, Level } from "../lib/env.ts";
import type { SecretStore } from "../lib/ports.ts";
import { fetchMirrorSnapshot, snapshotFromLightweight } from "../mirror-sync/snapshot-source.ts";

const designations: NonNullable<PublicSnapshotData["designations"]> = [
  {
    object: "FND-000010",
    verdict: "valid",
    severity: "low",
    effect: "decides",
    status: "decided",
    duplicate_of: null,
    confidence: 0.9,
    reasoning: "verified",
    advisory: false,
    prover_verification: null,
    proof_related: false,
    at: "2026-12-17T00:00:00.000Z",
  },
];
const people: NonNullable<PublicSnapshotData["people"]> = [{ id: 42, tier: "T2" }];
const leases: NonNullable<PublicSnapshotData["leases"]> = [
  { issued_at: "2026-12-17T01:00:00.000Z", reserved_ids: ["REV-000123", "FND-1"] },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeDeps(fetchImpl: typeof fetch) {
  const entries: Array<{ level: Level; msg: string; fields?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug: (msg, fields) => { entries.push({ level: "debug", msg, fields }); },
    info: (msg, fields) => { entries.push({ level: "info", msg, fields }); },
    warn: (msg, fields) => { entries.push({ level: "warn", msg, fields }); },
    error: (msg, fields) => { entries.push({ level: "error", msg, fields }); },
    child: () => logger,
  };
  void logger;
  const secrets: SecretStore = { getString: vi.fn(async () => "test-hmac-secret") };
  return { deps: { fetchFn: fetchImpl, secrets, log: logger }, entries };
}

const cfg = { taskApiBase: "https://api.shrincs.test/", internalHmacSecretArn: "arn:aws:secretsmanager:us-east-1:000000000000:secret:test" };

describe("mirror-sync lightweight snapshot source", () => {
  it("reads designations, people and leases from lightweight routes and never requests /api/v1/snapshot", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ url, init });
      if (url === "https://api.shrincs.test/api/v1/designations") return jsonResponse({ designations });
      if (url === "https://api.shrincs.test/internal/people") return jsonResponse({ people });
      if (url === "https://api.shrincs.test/api/v1/leases?include_grace=1") return jsonResponse({ leases });
      return jsonResponse({ error: "unexpected route" }, 404);
    }) as unknown as typeof fetch;
    const { deps, entries } = makeDeps(fetchFn);

    const result = await fetchMirrorSnapshot(cfg, deps, "run-1");

    expect(result.source).toBe("lightweight");
    expect(result.counts).toEqual({ designations: 1, people: 1, leases: 1 });
    expect(result.snapshot).toEqual({ designations, people, leases });
    expect(requests.map((r) => r.url).sort()).toEqual([
      "https://api.shrincs.test/api/v1/designations",
      "https://api.shrincs.test/api/v1/leases?include_grace=1",
      "https://api.shrincs.test/internal/people",
    ]);
    expect(requests.some((r) => r.url.includes("/api/v1/snapshot"))).toBe(false);
    const publicReq = requests.find((r) => r.url === "https://api.shrincs.test/api/v1/designations");
    expect(new Headers(publicReq?.init?.headers).get("accept-encoding")).toBe("gzip");
    const internal = requests.filter((r) => !r.url.includes("/api/v1/designations"));
    for (const r of internal) {
      const headers = new Headers(r.init?.headers);
      expect(headers.get("x-shrincs-timestamp")).toBeTruthy();
      expect(headers.get("x-shrincs-delivery")).toBeTruthy();
      expect(headers.get("x-shrincs-signature-256")).toBeTruthy();
    }
    expect(entries.some((e) => e.msg === "mirror-sync.snapshot.fetched" && e.fields?.source === "lightweight")).toBe(true);
  });

  it("falls back to the full snapshot only when a lightweight route is missing (404)", async () => {
    const requests: string[] = [];
    const full: PublicSnapshotData = {
      generated_at: "2026-12-18T00:00:00.000Z",
      require_final_auto_review: true,
      designations,
      people,
      leases,
    };
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      if (url === "https://api.shrincs.test/api/v1/designations") return jsonResponse({ error: "missing" }, 404);
      if (url === "https://api.shrincs.test/api/v1/snapshot") return jsonResponse(full);
      if (url === "https://api.shrincs.test/internal/people") return jsonResponse({ people });
      if (url === "https://api.shrincs.test/api/v1/leases?include_grace=1") return jsonResponse({ leases });
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const { deps, entries } = makeDeps(fetchFn);

    const result = await fetchMirrorSnapshot(cfg, deps, "run-2");
    expect(result.source).toBe("full-snapshot");
    expect(result.snapshot).toEqual(full);
    expect(requests).toContain("https://api.shrincs.test/api/v1/snapshot");
    expect(entries.some((e) => e.msg === "mirror-sync.snapshot.lightweight_unavailable")).toBe(true);
  });

  it("does not fall back to the snapshot on non-404 errors", async () => {
    const requests: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      if (url === "https://api.shrincs.test/api/v1/designations") return jsonResponse({ error: "boom" }, 500);
      if (url === "https://api.shrincs.test/internal/people") return jsonResponse({ people });
      return jsonResponse({ leases });
    }) as unknown as typeof fetch;
    const { deps } = makeDeps(fetchFn);

    await expect(fetchMirrorSnapshot(cfg, deps, "run-3")).rejects.toThrow(/GET https:\/\/api\.shrincs\.test\/api\/v1\/designations failed \(500\)/);
    expect(requests).not.toContain("https://api.shrincs.test/api/v1/snapshot");
  });

  it("normalizes missing arrays in the lightweight snapshot builder", () => {
    expect(snapshotFromLightweight(undefined, undefined, undefined)).toEqual({ designations: [], people: [], leases: [] });
  });
});
