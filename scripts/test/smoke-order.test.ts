import { expect, it, vi } from "vitest";
import { apiChecks, artifactChecks, EXPECTED_CSP, mcpChecks, phaseChecks, postMainChecks, smoke, staticChecks } from "../smoke/checks.ts";
import { parseArgs, runSmoke } from "../smoke/cli.ts";

const base = "https://site.invalid";
const artifacts = "https://logs.invalid";
const pages = ["/", "/join", "/findings", "/board", "/status", "/protocol.txt", "/swarm/protocol.txt", "/llms.txt", "/nope-404"].map((path) => `GET ${path}`);
const api = ["GET /healthz", "GET /api/v1/queue", "POST /internal/events", "GET /api/v1/smoke-unknown-route", "POST /api/v1/mcp initialize", "POST /api/v1/mcp tools/call", "GET /api/v1/mcp"];

function failingEdge() {
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { pathname, origin } = new URL(String(url));
    const method = init?.method ?? "GET";
    const rpc = pathname === "/api/v1/mcp" && method === "POST" ? ` ${JSON.parse(String(init?.body)).method}` : "";
    calls.push(`${method} ${origin === base ? "" : origin}${pathname.replace(/(smoke-unknown-route)-[a-z0-9]+$/, "$1")}${rpc}`);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    throw new Error("fetch failed", { cause: { code: "ECONNRESET" } });
  };
  return { calls, fetch, peak: () => peak };
}

it("continues one probe at a time after failures, ending with the separate artifacts origin", async () => {
  const edge = failingEdge();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  try {
    const results = await smoke({ base, artifacts, logPath: "/log", fetch: edge.fetch, timeoutMs: 321 });
    expect(edge.calls).toEqual([...pages, ...api, `GET ${artifacts}/log`]);
    expect(edge.peak()).toBe(1);
    expect(timeout.mock.calls).toEqual(edge.calls.map(() => [321]));
    expect(results).toEqual([
      ...pages, "GET /healthz", "GET /api/v1/queue", "POST /internal/events unsigned", "unknown API route",
      "MCP initialize", "MCP tools/call status", "GET /api/v1/mcp", "artifacts /log",
    ].map((name) => ({ name, ok: false, detail: "fetch failed (ECONNRESET)" })));
  } finally {
    timeout.mockRestore();
  }
});

it("phase one checks health after the 404 and skips incomplete artifacts and device flow", async () => {
  const edge = failingEdge();
  const results = await phaseChecks(1, { base, artifacts, deviceFlow: true, fetch: edge.fetch });
  expect(edge.calls).toEqual([...pages, "GET /healthz"]);
  expect(results.map((r) => r.name)).toEqual(["base is https", ...edge.calls]);
});

it("phase one emits all header results before the 404, health and optional log results", async () => {
  const fetch: typeof globalThis.fetch = async (url) => {
    const { origin, pathname } = new URL(String(url));
    return new Response("<html>", {
      status: pathname === "/nope-404" ? 404 : 200,
      headers: {
        "content-type": "text/html",
        "content-security-policy": origin === artifacts ? "sandbox" : EXPECTED_CSP,
        "strict-transport-security": "max-age=1",
        "x-content-type-options": "nosniff",
      },
    });
  };
  const results = await phaseChecks(1, { base, artifacts, logPath: "/log", fetch });
  expect(results.filter((r) => !r.ok)).toEqual([]);
  expect(results.map((r) => r.name)).toEqual([
    "base is https",
    ...pages.slice(0, -1).flatMap((page) => ["GET", "CSP", "nosniff", "HSTS", "no cookies"].map((label) => `${label} ${page.slice(4)}`)),
    "GET /nope-404", "GET /healthz", "artifacts /log status", "artifacts /log CSP", "artifacts /log nosniff", "artifacts /log no cookies",
  ]);
  expect(results.at(-5)?.detail).toBe("200 via CloudFront");
});

it.each([true, false])("phase two keeps device start (%s) before the post-main finding", async (device) => {
  const edge = failingEdge();
  const args = parseArgs(["phase-exit", "--phase", "2", "--base", base, "--post-main", "--finding", "FND-000042", ...(device ? ["--device-flow"] : [])]);
  const report = await runSmoke(args, edge.fetch);
  expect(edge.calls).toEqual([...api, "GET /api/v1/status", "GET /api/v1/protocol/latest", "GET /findings/FND-999999",
    ...(device ? ["POST /api/v1/auth/device/start"] : []), "GET /findings/FND-000042"]);
  expect(report.failed).toBe(edge.calls.length);
  expect(report.results.at(-1)?.name).toBe("intake page /findings/FND-000042");
});

it("rejects on default fetch setup before skipping optional checks, even without a finding", async () => {
  const error = new Error("fetch unavailable");
  const options = { base, get fetch(): typeof globalThis.fetch { throw error; } };
  for (const check of [staticChecks, apiChecks, mcpChecks, artifactChecks, smoke, postMainChecks]) {
    await expect(check(options)).rejects.toBe(error);
  }
});

it("reports body read failures but propagates a rejected custom getter without further calls", async () => {
  const fetch = async () => {
    const response = new Response();
    vi.spyOn(response, "text").mockRejectedValue(new Error("read failed", { cause: { message: "closed" } }));
    return response;
  };
  const results = await apiChecks({ base, fetch });
  expect(results.map((r) => r.detail)).toEqual(Array(4).fill("read failed (closed)"));
  const error = new Error("custom failure");
  const get = vi.fn(async () => { throw error; });
  await expect(apiChecks({ base }, get)).rejects.toBe(error);
  expect(get).toHaveBeenCalledExactlyOnceWith("/healthz");
});
