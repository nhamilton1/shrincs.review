// Reproduce from the repository root with an empty $oracle directory:
//   git archive b81271088529e8ccf73ac1fb784eaa32a7b8baac | tar -x -C "$oracle"
//   cp api/test/hono-golden.test.ts "$oracle/api/test/"
//   (cd "$oracle" && bun install --frozen-lockfile && RECORD_HONO=1 bun run test --maxWorkers=1 api/test/hono-golden.test.ts)
//   diff -u api/test/fixtures/hono-b8127108.json "$oracle/api/test/fixtures/hono-b8127108.json"
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { makeEnv } from "./helpers.ts";

it("matches the pre-migration Hono HTTP responses (b8127108)", async ({ onTestFinished }) => {
  vi.stubGlobal("fetch", () => { throw new Error("Hono comparison must stay offline"); });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const env = makeEnv();
  const responses: { method: string; path: string; status: number; headers: Record<string, string>; body: string }[] = [];
  async function capture(method: string, path: string, options: Parameters<typeof env.req>[2] = {}) {
    const res = await env.req(method, path, { key: null, ...options });
    const headers = Object.fromEntries(res.headers);
    expect(headers["x-request-id"]).toMatch(/^req_[A-Za-z0-9_-]{12}$/);
    headers["x-request-id"] = "<request-id>";
    // Keep exact JSON serialization and empty HEAD bodies. Never record session cookies.
    expect(res.headers.has("set-cookie")).toBe(false);
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await res.arrayBuffer());
    responses.push({ method, path, status: res.status, headers, body });
  }

  await capture("HEAD", "/api/v1/status");
  await capture("GET", "/api/v1/tasks?kind=area-review&kind=unknown&state=open");
  env.clock.advance(5_000);
  await capture("GET", "/api/v1/tasks?state=open&kind=area-review&ignored=1");
  await capture("GET", "/api/v1/tasks/TASK%2D000001");
  await capture("GET", "/api/v1/tasks/TASK%2F000001");
  await capture("HEAD", "/api/v1/tasks/missing");
  await capture("POST", "/api/v1/status");
  await capture("GET", "/api/v1/mcp");
  await capture("POST", "/api/v1/mcp", { body: { jsonrpc: "2.0", id: 1, method: "ping" } });
  await capture("GET", "/api/v1/leases?include_grace=1&include_grace=0");
  await capture("GET", "/api/v1/me");
  const token = await env.signIn(7000004, "reader");
  const profile = { token, key: "profile-test-001", body: { tracks: ["cryptography"] } };
  await capture("PUT", "/api/v1/me/profile", profile);
  await capture("PUT", "/api/v1/me/profile", profile);
  await capture("PUT", "/api/v1/me/profile", { ...profile, body: { tracks: ["writing"] } });

  const fixture = new URL("./fixtures/hono-b8127108.json", import.meta.url);
  if (process.env.RECORD_HONO === "1") {
    // Only the archived Hono router has routes. Never overwrite an existing capture.
    expect("routes" in env.app).toBe(true);
    writeFileSync(fixture, JSON.stringify(responses, null, 2) + "\n", { flag: "wx" });
  } else {
    const baseline: typeof responses = JSON.parse(readFileSync(fixture, "utf8"));
    // Intentional hardening: the signed grace route now gets private headers even on a 401.
    const grace = baseline.find((r) => r.path === "/api/v1/leases?include_grace=1&include_grace=0")!;
    expect(grace.status).toBe(401);
    Object.assign(grace.headers, {
      "content-length": String(Buffer.byteLength(grace.body)),
      "cache-control": "no-store", "x-frame-options": "DENY",
      "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow",
    });
    // Task catalog pages carry the #50713 weak validator; all other cached reads stay unchanged.
    for (const r of responses) {
      if (r.path === "/api/v1/tasks" || r.path.startsWith("/api/v1/tasks?")) {
        expect(r.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
        delete r.headers.etag;
      } else {
        expect(r.headers.etag).toBeUndefined();
      }
    }
    expect(responses).toEqual(baseline);
  }
});
