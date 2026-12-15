// Hardening tests: acceptAnswer & audit query bounds, strict /internal/* JSON object parsing,
// HttpGitHubClient timeouts + ApiError("unavailable") mapping, and graceful SIGTERM shutdown.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { signInternal } from "@shrincs/checker/internal-hmac";
import { describe, expect, it } from "vitest";
import { HttpGitHubClient } from "../src/github.ts";
import { ApiError } from "../src/util.ts";
import { FIXTURE, makeEnv, REAL_ROOT } from "./helpers.ts";

function signedRaw(hmacKey: string, nowSec: number, raw: string, path: string, delivery = "del-1"): Record<string, string> {
  const ts = String(nowSec);
  return {
    ...signInternal(hmacKey, ts, delivery, raw, { method: "POST", pathWithQuery: path }),
    "content-type": "application/json",
  };
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        rej(new Error("no port"));
        return;
      }
      const p = addr.port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
}

describe("input validation hardening", () => {
  it("accept-answer rejects non-integer, non-decimal, < 1, or unsafe-integer discussion numbers with 400", async () => {
    const env = makeEnv();
    const ex = await env.signIn(2, "expert");
    for (const bad of ["abc", "0", "-5", "1.5", "0x10", "1e2", "9007199254740993"]) {
      const r = await env.req("POST", `/api/v1/questions/${bad}/accept-answer`, { token: ex, body: { comment_id: "DC_1" } });
      expect(r.status, bad).toBe(400);
      expect(await r.json()).toMatchObject({ error: "invalid-input", reason: "discussion" });
    }
    const count = (env.ctx.db.prepare("SELECT COUNT(*) AS n FROM bot_requests").get() as { n: number }).n;
    expect(count).toBe(0);
  });

  it("/api/v1/audit clamps negative, zero, NaN, and >500 limit and after safely", async () => {
    const env = makeEnv();
    // Seed a few audit rows.
    const t = await env.signIn(501, "auditor");
    await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["cryptography"], tools: [] } } });
    // Negative/zero limit falls back to 100 (instead of passing negative limit to listAudit, which returned 1 row with next_after: null).
    const rNeg = await env.req("GET", "/api/v1/audit?limit=-1&after=-50");
    expect(rNeg.status).toBe(200);
    const jNeg = (await rNeg.json()) as { entries: { seq: number }[]; next_after: number | null };
    expect(jNeg.entries.length).toBeGreaterThan(1);
    expect(jNeg.entries.length).toBeLessThanOrEqual(100);
    // Limit=0 also falls back to 100, and limit=999 caps at 500.
    const rZero = await env.req("GET", "/api/v1/audit?limit=0");
    expect(rZero.status).toBe(200);
    expect(((await rZero.json()) as { entries: unknown[] }).entries.length).toBe(jNeg.entries.length);
    const rBig = await env.req("GET", "/api/v1/audit?limit=999");
    expect(rBig.status).toBe(200);
    expect(((await rBig.json()) as { entries: unknown[] }).entries.length).toBe(jNeg.entries.length);
    // Limit=1 respects the positive bound and sets next_after.
    const rOne = await env.req("GET", "/api/v1/audit?limit=1&after=0");
    expect(rOne.status).toBe(200);
    const jOne = (await rOne.json()) as { entries: { seq: number }[]; next_after: number | null };
    expect(jOne.entries).toHaveLength(1);
    expect(jOne.next_after).toBe(jOne.entries[0]?.seq);
  });

  it("/internal/* routes return 400 on malformed JSON, primitives, and arrays without burning delivery IDs", async () => {
    const env = makeEnv();
    const nowSec = Math.floor(env.clock.now().getTime() / 1000);
    const paths = [
      "/internal/events",
      "/internal/quotas/consume",
      "/internal/approvals/involvement",
      "/internal/orchestrator/credential",
    ];
    let n = 0;
    for (const p of paths) {
      for (const raw of ["{not-json", "\"string\"", "123", "null", "[]"]) {
        n++;
        const r = await env.app.request(p, {
          method: "POST",
          headers: signedRaw(env.hmacKey, nowSec, raw, p, `bad-${n}`),
          body: raw,
        });
        expect(r.status, `${p} ${raw}`).toBe(400);
        expect(await r.json()).toMatchObject({ error: "invalid-input", reason: "body must be a JSON object" });
      }
    }
    // Malformed JSON must not consume the delivery ID: retrying with the same delivery ID and valid JSON succeeds.
    const badRaw = "{not-json";
    const rBad = await env.app.request("/internal/orchestrator/credential", {
      method: "POST",
      headers: signedRaw(env.hmacKey, nowSec, badRaw, "/internal/orchestrator/credential", "reuse-del-1"),
      body: badRaw,
    });
    expect(rBad.status).toBe(400);
    const goodRaw = JSON.stringify({ run_id: "run-reuse-1" });
    const rGood = await env.app.request("/internal/orchestrator/credential", {
      method: "POST",
      headers: signedRaw(env.hmacKey, nowSec, goodRaw, "/internal/orchestrator/credential", "reuse-del-1"),
      body: goodRaw,
    });
    expect(rGood.status).toBe(200);

    // Empty body parses as {} and hits normal field validation (400), not 500.
    const rEmpty = await env.app.request("/internal/quotas/consume", {
      method: "POST",
      headers: signedRaw(env.hmacKey, nowSec, "", "/internal/quotas/consume", "empty-del-1"),
      body: "",
    });
    expect(rEmpty.status).toBe(400);
  });
});

describe("HttpGitHubClient hardening", () => {
  async function expectGitHubUnavailable(request: Promise<unknown>, reason: string) {
    await expect(request).rejects.toBeInstanceOf(ApiError);
    await expect(request).rejects.toMatchObject({ category: "unavailable", httpStatus: 503, reason });
  }

  it("passes AbortSignal.timeout and maps timeout, body timeout, network, HTTP 5xx, non-object JSON, and GraphQL errors", async () => {
    let sawSignal = false;
    const timeoutFetch = (async (_url: unknown, init?: RequestInit) => {
      sawSignal = init?.signal instanceof AbortSignal;
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch;

    const cTimeout = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { timeoutMs: 50, fetch: timeoutFetch });
    await expectGitHubUnavailable(cTimeout.startDeviceFlow(), "github-device-start-timeout");
    expect(sawSignal).toBe(true);

    const bodyTimeoutFetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => {
        const err = new Error("body timed out");
        err.name = "TimeoutError";
        throw err;
      },
    }) as unknown as Response) as typeof fetch;
    const cBodyTimeout = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: bodyTimeoutFetch });
    await expectGitHubUnavailable(cBodyTimeout.startDeviceFlow(), "github-device-start-timeout");

    const netFetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const cNet = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: netFetch });
    await expectGitHubUnavailable(cNet.pollDeviceFlow("dc_1"), "github-device-poll-network");

    const http502 = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
    const c502 = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: http502 });
    await expectGitHubUnavailable(c502.exchangeWebCode("code"), "github-oauth-exchange-502");

    const badJson = (async () => new Response("not-json", { status: 200 })) as typeof fetch;
    const cBad = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: badJson });
    await expectGitHubUnavailable(cBad.startDeviceFlow(), "github-device-start-invalid-json");

    const nullJson = (async () => new Response("null", { status: 200 })) as typeof fetch;
    const cNull = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: nullJson });
    await expectGitHubUnavailable(cNull.startDeviceFlow(), "github-device-start-invalid-json");

    const gqlErrors = (async () => new Response(JSON.stringify({ errors: [{ type: "INTERNAL", message: "boom" }], data: { u: null } }), { status: 200 })) as typeof fetch;
    const cGqlErr = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: gqlErrors });
    await expectGitHubUnavailable(cGqlErr.fetchViewer("t", new Date(), new Date()), "github-graphql-errors");

    const gqlNotFound = (async () => new Response(JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "Could not resolve to a User" }], data: { u: null } }), { status: 200 })) as typeof fetch;
    const cNotFound = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: gqlNotFound });
    const missing = cNotFound.fetchUser("ghost", new Date(), new Date());
    await expect(missing).rejects.toBeInstanceOf(ApiError);
    await expect(missing).rejects.toMatchObject({ category: "invalid-input", httpStatus: 400, reason: "login-not-found" });

    const emptyGql = (async () => new Response(JSON.stringify({ data: { u: null } }), { status: 200 })) as typeof fetch;
    const cEmpty = new HttpGitHubClient("id", "sec", "https://example.test/cb", "tok", { fetch: emptyGql });
    await expectGitHubUnavailable(cEmpty.fetchViewer("t", new Date(), new Date()), "github-graphql-empty");

    const cNoApp = new HttpGitHubClient("id", "sec", "https://example.test/cb", null, { fetch: emptyGql });
    await expectGitHubUnavailable(cNoApp.fetchUser("alice", new Date(), new Date()), "github-app-credential-unconfigured");
  });

  it("fetchUser takes its read credential from a token function (broker path) and maps a broker failure to unavailable", async () => {
    const auths: string[] = [];
    const okGql = (async (_url: unknown, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get("authorization") ?? "");
      const weeks = [{ contributionDays: [{ date: "2026-11-03", contributionCount: 4 }, { date: "2026-12-01", contributionCount: 2 }] }];
      return Response.json({ data: { u: { databaseId: 77, login: "alice", createdAt: "2020-01-01T00:00:00Z", contributionsCollection: { contributionCalendar: { weeks } } } } });
    }) as typeof fetch;
    const cBroker = new HttpGitHubClient("id", "sec", "https://example.test/cb", async () => "ghs_minted", { fetch: okGql });
    const v = await cBroker.fetchUser("alice", new Date("2025-12-12T00:00:00Z"), new Date("2026-12-12T00:00:00Z"));
    expect(v).toEqual({ databaseId: 77, login: "alice", createdAt: "2020-01-01T00:00:00Z", contributionsByMonth: { "2026-11": 4, "2026-12": 2 } });
    expect(auths).toEqual(["bearer ghs_minted"]);

    const cDown = new HttpGitHubClient("id", "sec", "https://example.test/cb", async () => { throw new Error("AccessDeniedException"); }, { fetch: okGql });
    await expectGitHubUnavailable(cDown.fetchUser("alice", new Date(), new Date()), "github-app-credential-unavailable");
    const cBlank = new HttpGitHubClient("id", "sec", "https://example.test/cb", async () => "", { fetch: okGql });
    await expectGitHubUnavailable(cBlank.fetchUser("alice", new Date(), new Date()), "github-app-credential-unavailable");
    expect(auths.length).toBe(1);
  });
});

describe("server startup and shutdown", () => {
  const serverTs = resolve(import.meta.dirname, "..", "src", "server.ts");
  // Startup tests exercise the real server with bounded content. Real-repo
  // imports are covered separately in real-repo.test.ts.
  function serverContent(tmp: string) {
    const root = join(tmp, "content");
    cpSync(FIXTURE, root, { recursive: true });
    cpSync(join(REAL_ROOT, "policy"), join(root, "policy"), { recursive: true });
    cpSync(join(REAL_ROOT, "config", "project.json"), join(root, "config", "project.json"));
    return root;
  }
  const serverEnv = (tmp: string, port: number) => ({
    PATH: process.env.PATH ?? "",
    HOME: tmp,
    API_PORT: String(port),
    HOST: "127.0.0.1",
    CONTENT_ROOT: serverContent(tmp),
    CONTENT_SYNC: "0",
    DB_PATH: join(tmp, "api.sqlite"),
    GITHUB_CLIENT_ID: "x",
    GITHUB_CLIENT_SECRET: "x",
    ADDRESS_HASH_KEY: "a",
    BOT_REQUEST_KEY: "b",
  });

  it("refuses to start without INTERNAL_HMAC_KEY", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "shrincs-api-config-"));
    try {
      const result = spawnSync("bun", ["--no-env-file", serverTs], {
        env: serverEnv(tmp, await freePort()), encoding: "utf8", timeout: 10_000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("missing required environment variable INTERNAL_HMAC_KEY");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("serves health with HTTP controls off by default and exits cleanly on SIGTERM", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "shrincs-api-sigterm-"));
    const port = await freePort();
    const proc = spawn("bun", ["--smol", "--no-env-file", serverTs], {
      env: { ...serverEnv(tmp, port), INTERNAL_HMAC_KEY: "k" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    try {
      let res: Response | null = null;
      // Leave ten seconds of the test budget for route checks and shutdown.
      const deadline = Date.now() + 20_000;
      while (!res && proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
        try {
          res = await fetch(`http://127.0.0.1:${port}/healthz`);
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      expect(res?.status, stderr || `API did not become ready (exit=${proc.exitCode}, signal=${proc.signalCode})`).toBe(200);
      for (const [method, path] of [["POST", "control"], ["GET", "controls"]] as const) {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/admin/${path}`, { method });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });
      }
      const exitCode = new Promise<number | null>((resExit) => proc.once("exit", (code) => resExit(code)));
      proc.kill("SIGTERM");
      expect(await exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
