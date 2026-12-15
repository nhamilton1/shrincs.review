// Smoke runner against a local stand-in for production: scripts/serve-static.ts serves the site (site/dist when it
// has been built, else a small fixture), behind a tiny "edge" that adds the CloudFront response headers and routes
// API paths to a fake Task API, plus a fake artifacts host.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPECTED_CSP, errorShapeProblem, notFoundProblem } from "../smoke/checks.ts";
import * as Effect from "effect/Effect";
import { parseArgs, renderHuman, runSmoke as runSmokeEffect, type SmokeArgs } from "../smoke/cli.ts";
import { SmokeRuntime } from "../smoke/runtime.ts";

const runSmoke = (a: SmokeArgs) => Effect.runPromise(runSmokeEffect(a).pipe(Effect.provide(SmokeRuntime.layer)));

const repoRoot = resolve(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "smoke-test-"));
const KEY = ["join", "findings", "board", "status"];

function siteRoot(): string {
  const dist = join(repoRoot, "site", "dist");
  if (existsSync(join(dist, "index.html")) && existsSync(join(dist, "protocol.txt")) && existsSync(join(dist, "swarm", "protocol.txt")) && existsSync(join(dist, "llms.txt"))) return dist;
  const dir = join(tmp, "site");
  for (const p of KEY) {
    mkdirSync(join(dir, p), { recursive: true });
    writeFileSync(join(dir, p, "index.html"), `<!doctype html><title>${p}</title>`);
  }
  mkdirSync(join(dir, "swarm"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>home</title>");
  writeFileSync(join(dir, "404.html"), "<!doctype html><title>Not found</title><h1>Page not found</h1>");
  writeFileSync(join(dir, "protocol.txt"), "protocol\n");
  writeFileSync(join(dir, "swarm", "protocol.txt"), "protocol\n");
  writeFileSync(join(dir, "llms.txt"), "# shrincs.review\n");
  return dir;
}

const state = { broken: false };
let staticProc: ChildProcess;
let edge: Server;
let artifacts: Server;
let base = "";
let artifactsBase = "";
const staticPort = 4400 + Math.floor(Math.random() * 500);

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "x-content-type-options": "nosniff", ...extra }).end(JSON.stringify(body));
}

function fakeApi(req: IncomingMessage, res: ServerResponse): void {
  const p = new URL(req.url ?? "/", "http://x").pathname;
  if (p === "/healthz") return json(res, 200, { ok: true });
  if (p === "/api/v1/queue") return json(res, 200, { generated_at: "2026-12-10T00:00:00Z", open: 3 });
  if (p === "/internal/events" && req.method === "POST") return state.broken ? json(res, 200, { ok: true }) : json(res, 401, { error: "unauthenticated", reason: "missing-headers" });
  if (p === "/api/v1/status") return json(res, 200, { protocol: { version: "0.1.0", sha256: "a".repeat(64) } });
  if (p === "/api/v1/protocol/latest") return json(res, 200, { version: "0.1.0" });
  if (p === "/api/v1/mcp") return fakeMcp(req, res);
  if (p === "/findings/FND-000042") {
    res.writeHead(200, { "content-type": "text/html", "x-robots-tag": "noindex, nofollow" }).end('<meta name="robots" content="noindex, nofollow"><h1>[UNVERIFIED CLAIM]</h1>');
    return;
  }
  if (p.startsWith("/findings/FND-")) {
    res.writeHead(404, { "content-type": "text/html", "x-robots-tag": "noindex, nofollow" }).end('<meta name="robots" content="noindex, nofollow">');
    return;
  }
  return json(res, 404, { error: "invalid-input", reason: "not-found: route" });
}

/** Minimal stand-in for the MCP route (ADR 0029): initialize, tools/call status, 405 on GET. */
function fakeMcp(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "POST") return json(res, state.broken ? 200 : 405, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "method not allowed" } }, { allow: "POST" });
  let raw = "";
  req.on("data", (c: Buffer) => (raw += c.toString()));
  req.on("end", () => {
    const m = JSON.parse(raw) as { id: number; method: string };
    if (state.broken) return json(res, 406, { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Not Acceptable" } });
    if (m.method === "initialize") return json(res, 200, { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "shrincs-review", version: "0.1.0" }, capabilities: {} } });
    return json(res, 200, { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ protocol: { version: "0.1.0" } }) }] } });
  });
}

beforeAll(async () => {
  staticProc = spawn("bun", [join(repoRoot, "scripts", "serve-static.ts"), siteRoot(), String(staticPort)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok) => staticProc.stdout!.once("data", () => ok()));
  edge = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const headers: Record<string, string> = { "strict-transport-security": "max-age=86400", "x-content-type-options": "nosniff" };
    if (!(state.broken && p === "/")) headers["content-security-policy"] = EXPECTED_CSP;
    if (state.broken && p === "/join") headers["set-cookie"] = "tracker=1";
    // What staging did before ADR 5072: S3 behind OAC without ListBucket answers 403 AccessDenied XML.
    if (state.broken && p === "/nope-404") {
      res.writeHead(403, { ...headers, "content-type": "application/xml" }).end('<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
      return;
    }
    if (/^\/(api|auth|internal)\//.test(p) || p === "/healthz" || p.startsWith("/findings/FND-")) {
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return fakeApi(req, res);
    }
    const up = request({ host: "127.0.0.1", port: staticPort, path: req.url, method: req.method }, (r) => {
      res.writeHead(r.statusCode ?? 502, { ...r.headers, ...headers });
      r.pipe(res);
    });
    up.end();
  });
  artifacts = createServer((req, res) => {
    if (req.url === "/logs/job-1/log.txt") res.writeHead(200, { "content-type": "text/plain", "content-security-policy": state.broken ? "default-src 'none'" : "sandbox", "x-content-type-options": "nosniff" }).end("log\n");
    else res.writeHead(404).end();
  });
  await new Promise<void>((ok) => edge.listen(0, "127.0.0.1", () => ok()));
  await new Promise<void>((ok) => artifacts.listen(0, "127.0.0.1", () => ok()));
  base = `http://127.0.0.1:${(edge.address() as { port: number }).port}`;
  artifactsBase = `http://127.0.0.1:${(artifacts.address() as { port: number }).port}`;
});

afterAll(() => {
  staticProc?.kill();
  edge?.close();
  artifacts?.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("smoke runner", () => {
  it("validates 01 §6.3 error bodies", () => {
    expect(errorShapeProblem('{"error":"invalid-input","reason":"x"}')).toBeNull();
    expect(errorShapeProblem('{"error":"nope"}')).toMatch(/category/);
    expect(errorShapeProblem('{"error":"paused","stack":"..."}')).toMatch(/unexpected/);
    expect(errorShapeProblem("<html>")).toMatch(/JSON/);
  });

  it("recognises the site's 404 page and rejects S3's AccessDenied XML", () => {
    expect(notFoundProblem(404, "text/html; charset=utf-8", "<!doctype html><h1>Page not found</h1>")).toBeNull();
    expect(notFoundProblem(403, "application/xml", '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>')).toMatch(/S3 error XML/);
    expect(notFoundProblem(200, "text/html", "<!doctype html>")).toMatch(/want 404/);
    expect(notFoundProblem(404, "application/json", '{"error":"invalid-input"}')).toMatch(/text\/html/);
  });

  it("parses arguments", () => {
    expect(parseArgs(["--", "--base", "https://staging.shrincs.review"])).toMatchObject({ mode: "smoke", base: "https://staging.shrincs.review" });
    expect(parseArgs(["phase-exit", "--phase", "2", "--base", "https://staging.shrincs.review", "--json"])).toMatchObject({ mode: "phase-exit", phase: 2, json: true });
    expect(() => parseArgs([])).toThrow(/--base/);
    expect(() => parseArgs(["phase-exit", "--base", "https://x.test"])).toThrow(/phase/);
    expect(() => parseArgs(["--base", "https://x.test/path"])).toThrow(/origin/);
  });

  it("passes against a correct deployment", async () => {
    state.broken = false;
    const r = await runSmoke(parseArgs(["--base", base, "--artifacts", artifactsBase, "--log-path", "/logs/job-1/log.txt"]));
    expect(r.results.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    const names = r.results.map((c) => c.name);
    for (const n of ["GET /", "GET /nope-404", "GET /join", "GET /protocol.txt", "GET /swarm/protocol.txt", "CSP /", "HSTS /status", "no cookies /board", "GET /healthz", "GET /api/v1/queue", "POST /internal/events unsigned", "unknown API route", "artifacts /logs/job-1/log.txt CSP", "GET /llms.txt", "MCP initialize", "MCP tools/call status", "GET /api/v1/mcp"]) {
      expect(names).toContain(n);
    }
    expect(renderHuman(r)).toMatch(/0 failed: OK/);
  });

  it("fails on missing CSP, cookies, an unauthenticated internal route and a non-sandboxed log", async () => {
    state.broken = true;
    try {
      const r = await runSmoke(parseArgs(["--base", base, "--artifacts", artifactsBase, "--log-path", "/logs/job-1/log.txt"]));
      const failed = r.results.filter((c) => !c.ok).map((c) => c.name);
      expect(r.ok).toBe(false);
      expect(failed).toEqual(expect.arrayContaining(["CSP /", "no cookies /join", "POST /internal/events unsigned", "artifacts /logs/job-1/log.txt CSP", "GET /nope-404", "MCP initialize", "MCP tools/call status", "GET /api/v1/mcp"]));
    } finally {
      state.broken = false;
    }
  });

  it("phase-exit runs the HTTP checks and prints the manual evidence checklist", async () => {
    const p1 = await runSmoke(parseArgs(["phase-exit", "--phase", "1", "--base", base, "--allow-http"]));
    expect(p1.ok).toBe(true);
    expect(renderHuman(p1)).toMatch(/simulate-principal-policy/);
    expect(renderHuman(p1)).toMatch(/aws ssm start-session/);
    expect(renderHuman(p1)).toMatch(/litestream restore/);
    const p1text = renderHuman(p1);
    expect(p1text).toMatch(/dig \+short CAA staging\.shrincs\.review/);
    expect(p1text).toMatch(/allows github\.com \(OAuth\)/);
    expect(p1text).toMatch(/denies non-allow-listed hosts[\s\S]*example\.com/);
    expect(p1text).not.toMatch(/bedrock/);
    const note = await runSmoke(parseArgs(["phase-exit", "--phase", "1", "--base", base, "--allow-http", "--artifacts", artifactsBase]));
    expect(note.notes).toEqual([expect.stringMatching(/without --log-path/)]);
    expect(renderHuman(note)).toMatch(/NOTE .*artifacts host was NOT checked/);
    const strict = await runSmoke(parseArgs(["phase-exit", "--phase", "1", "--base", base]));
    expect(strict.results.find((c) => c.name === "base is https")?.ok).toBe(false);
    const p2 = await runSmoke(parseArgs(["phase-exit", "--phase", "2", "--base", base, "--allow-http"]));
    expect(p2.results.filter((c) => !c.ok)).toEqual([]);
    expect(p2.manual.map((m) => m.criterion).join("\n")).toMatch(/trailers/);
    expect(renderHuman(p2)).toMatch(/--signer-workflow shrincsnet\/shrincs\.review\/\.github\/workflows\/site\.yml/);
    expect(renderHuman(p2)).not.toMatch(/base-missing/);
  });

  it("phase-exit --post-main adds the checks that need main, and --finding checks the intake page", async () => {
    expect(() => parseArgs(["phase-exit", "--phase", "1", "--post-main", "--base", base])).toThrow(/--phase 2/);
    expect(() => parseArgs(["--post-main", "--base", base])).toThrow(/--phase 2/);
    expect(() => parseArgs(["phase-exit", "--phase", "2", "--finding", "FND-000042", "--base", base])).toThrow(/--post-main/);
    expect(() => parseArgs(["phase-exit", "--phase", "2", "--post-main", "--finding", "42", "--base", base])).toThrow(/FND-/);
    const bare = await runSmoke(parseArgs(["phase-exit", "--phase", "2", "--post-main", "--base", base, "--allow-http"]));
    expect(bare.ok).toBe(true);
    expect(bare.notes).toEqual([expect.stringMatching(/intake page was NOT checked/)]);
    const text = renderHuman(bare);
    expect(text).toMatch(/Phase 2 exit \(post-main\)/);
    for (const s of ["no-lease", "site-deployer.deployed", "scripts/audit-main-trailers.ts", "base-missing", "merge_queues", "COMMIT_MESSAGES"]) expect(text, s).toContain(s);
    const good = await runSmoke(parseArgs(["phase-exit", "--phase", "2", "--post-main", "--finding", "FND-000042", "--base", base, "--allow-http"]));
    expect(good.results.find((c) => c.name === "intake page /findings/FND-000042")).toMatchObject({ ok: true, detail: "200 noindex" });
    expect(good.notes).toEqual([]);
    const missing = await runSmoke(parseArgs(["phase-exit", "--phase", "2", "--post-main", "--finding", "FND-000043", "--base", base, "--allow-http"]));
    expect(missing.ok).toBe(false);
    expect(missing.results.find((c) => c.name === "intake page /findings/FND-000043")?.detail).toMatch(/status 404/);
  });

  it("CLI prints JSON, exits 0 when healthy and 1 on failure", async () => {
    const cli = (args: string[]) => new Promise<{ code: number | null; stdout: string }>((ok) => {
      const p = spawn("bun", [join(repoRoot, "scripts", "smoke", "cli.ts"), ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      p.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
      p.on("close", (code) => ok({ code, stdout }));
    });
    const good = await cli(["--base", base, "--json"]);
    expect(good.code).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({ ok: true, mode: "smoke" });
    state.broken = true;
    try {
      const bad = await cli(["--base", base, "--json"]);
      expect(bad.code).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false });
    } finally {
      state.broken = false;
    }
    expect(spawnSync("bun", [join(repoRoot, "scripts", "smoke", "cli.ts")], { encoding: "utf8" }).status).toBe(2);
  });
});
