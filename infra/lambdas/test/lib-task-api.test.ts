import { describe, expect, it } from "vitest";
import { verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { EnvError, makeLogger, readEnv, redact } from "../lib/env.ts";
import { fakeFetch, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import { TaskApiClient, TaskApiError } from "../lib/task-api.ts";

const KEY = "internal-test-key";
const NOW = new Date("2026-12-10T12:00:00Z");

function verified(r: FakeRequest) {
  return verifyInternal(KEY, { timestamp: r.headers["x-shrincs-timestamp"], delivery: r.headers["x-shrincs-delivery"], signature: r.headers["x-shrincs-signature-256"] }, r.method === "GET" ? "" : r.body, NOW);
}

function client(...routes: Parameters<typeof fakeFetch>) {
  const f = fakeFetch(...routes);
  const api = new TaskApiClient({ base: "https://api.shrincs.test", secret: async () => KEY, fetch: f, sleep: async () => {}, now: () => NOW });
  return { api, f };
}

describe("TaskApiClient", () => {
  it("propagates the original secret failure without retries or dispatch", async () => {
    const failure = new Error("secret unavailable");
    const fetch = fakeFetch();
    let reads = 0;
    const api = new TaskApiClient({
      base: "https://api.shrincs.test", fetch, sleep: async () => {},
      secret: async () => { reads++; throw failure; },
    });
    await expect(api.postEvent({ type: "push" })).rejects.toBe(failure);
    expect(reads).toBe(1);
    expect(fetch.requests).toHaveLength(0);
  });

  it("resets the retry budget, backoff and delivery for each lease page", async () => {
    const delays: number[] = [];
    let sends = 0;
    const fetch = fakeFetch(() => {
      if (++sends === 2) return jsonResponse({ leases: [{ id: "1" }], next_after: "a+b" });
      return jsonResponse({ error: "busy" }, sends === 1 ? 429 : 503);
    });
    const api = new TaskApiClient({
      base: "https://api.shrincs.test", fetch, secret: async () => KEY, now: () => NOW,
      retries: 1, sleep: async (ms) => { delays.push(ms); },
    });
    await expect(api.allReassignableLeases({ limit: 1 })).rejects.toMatchObject({ status: 503, error: "busy" });
    expect(delays).toEqual([250, 250]);
    expect(fetch.requests.map((r) => r.url.search)).toEqual([
      "?limit=1", "?limit=1", "?after=a%2Bb&limit=1", "?after=a%2Bb&limit=1",
    ]);
    expect(fetch.requests.every((r) => verified(r).ok)).toBe(true);
    const deliveries = fetch.requests.map((r) => r.headers["x-shrincs-delivery"]);
    expect(deliveries).toEqual([deliveries[0], deliveries[0], deliveries[2], deliveries[2]]);
    expect(deliveries[0]).not.toBe(deliveries[2]);
  });

  it("signs POST /internal/events over the exact body, reusing the given delivery id", async () => {
    const { api, f } = client((r) => (verified(r).ok && r.url.pathname === "/internal/events" ? jsonResponse({ delivery: r.headers["x-shrincs-delivery"], result: { ok: 1 } }) : jsonResponse({ error: "unauthenticated" }, 401)));
    const r = await api.postEvent({ type: "push", ref: "refs/heads/main" }, "gh-delivery-1");
    expect(r).toEqual({ duplicate: false, result: { ok: 1 } });
    expect(f.requests[0]!.headers["x-shrincs-delivery"]).toBe("gh-delivery-1");
    expect(JSON.parse(f.requests[0]!.body)).toEqual({ type: "push", ref: "refs/heads/main" });
  });

  it("signs GET /internal/leases/verify with an empty body and passes the query", async () => {
    const { api, f } = client((r) => (verified(r).ok ? jsonResponse({ lease: "7", valid: true, reason: "ok", in_grace: false }) : jsonResponse({}, 401)));
    expect((await api.verifyLease({ lease: "7", holder: 42, finding: "FND-000010" })).valid).toBe(true);
    expect(Object.fromEntries(f.requests[0]!.url.searchParams)).toEqual({ lease: "7", holder: "42", finding: "FND-000010" });
  });

  it("retries idempotent calls on 503 with the same signed headers; 409 duplicate on retry means applied", async () => {
    let n = 0;
    const { api, f } = client(() => (++n === 1 ? jsonResponse({ error: "unavailable" }, 503) : jsonResponse({ error: "idempotency-conflict", reason: "duplicate-delivery" }, 409)));
    expect(await api.postEvent({ type: "pr.checks", pr: 1, conclusion: "success" }, "d-2")).toEqual({ duplicate: true, result: undefined });
    expect(f.requests[0]!.headers["x-shrincs-signature-256"]).toBe(f.requests[1]!.headers["x-shrincs-signature-256"]);
  });

  it("does not retry 4xx or the non-idempotent credential call", async () => {
    const bad = client(() => jsonResponse({ error: "invalid-input", reason: "pr" }, 400));
    const e = await bad.api.postEvent({ type: "x" }).catch((x) => x);
    expect(e).toBeInstanceOf(TaskApiError);
    expect(e.reason).toBe("pr");
    expect(bad.f.requests.length).toBe(1);
    const down = client(() => jsonResponse({ error: "unavailable" }, 503));
    await expect(down.api.orchestratorCredential("run-1")).rejects.toBeInstanceOf(TaskApiError);
    expect(down.f.requests.length).toBe(1);
  });

  it("aborts a stalled body before replaying the original signed bytes", async () => {
    const sends: RequestInit[] = [];
    let secrets = 0;
    let cancelled = false;
    const api = new TaskApiClient({
      base: "https://api.shrincs.test", secret: async () => { secrets++; return KEY; },
      timeoutMs: 40, sleep: async () => {}, retries: 1,
      fetch: async (_, init) => {
        sends.push(init!);
        if (sends.length === 1) return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
        return jsonResponse({ reason: "duplicate-delivery" }, 409);
      },
    });
    expect(await api.postEvent({ text: "é\n", value: 2 })).toMatchObject({ duplicate: true });
    expect(secrets).toBe(1);
    expect(sends).toHaveLength(2);
    expect(sends[0]?.signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(sends[1]).toMatchObject({ body: sends[0]!.body, headers: sends[0]!.headers, redirect: "manual" });
  });

  it("does not infer replay safety from a caller flag on an unknown POST", async () => {
    const { api, f } = client(() => jsonResponse({}, 503));
    await expect(api.call("POST", "/internal/new", { idempotent: true })).rejects.toMatchObject({ status: 503 });
    expect(f.requests).toHaveLength(1);
  });

  it("consumes quota with a job-derived delivery id and replays on duplicate", async () => {
    const seen: string[] = [];
    let first = true;
    const { api } = client((r) => {
      seen.push(r.headers["x-shrincs-delivery"]!);
      if (first) {
        first = false;
        return jsonResponse({}, 502);
      }
      if (r.headers["x-shrincs-delivery"] === "quota-job-1") return jsonResponse({ error: "idempotency-conflict", reason: "duplicate-delivery" }, 409);
      return jsonResponse({ job_id: "job-1", allowed: true, reason: "ok", remaining: 4, replayed: true });
    });
    expect(await api.consumeQuota({ job_id: "job-1", person: 7 })).toMatchObject({ allowed: true, replayed: true });
    expect(seen.slice(0, 2)).toEqual(["quota-job-1", "quota-job-1"]);
    expect(seen[2]).not.toBe("quota-job-1");
  });

  it("recovers a duplicate quota decision once, surfacing a failed fresh delivery", async () => {
    const { api, f } = client((r) => r.headers["x-shrincs-delivery"] === "quota-job-1"
      ? jsonResponse({ reason: "duplicate-delivery" }, 409)
      : jsonResponse({ error: "unavailable" }, 503));
    const job = { job_id: "job/1", person: 7 };
    await expect(api.consumeQuota(job)).rejects.toMatchObject({ status: 503, error: "unavailable" });
    expect(f.requests.map((r) => r.body)).toEqual([JSON.stringify(job), JSON.stringify(job)]);
    expect(f.requests.every((r) => verified(r).ok)).toBe(true);
    expect(f.requests[1]!.headers["x-shrincs-delivery"]).not.toBe("quota-job-1");
  });

  it("reads grace leases signed and public routes unsigned", async () => {
    const { api, f } = client((r) => {
      if (r.url.pathname === "/api/v1/leases") return verified(r).ok && r.url.searchParams.get("include_grace") === "1" ? jsonResponse({ leases: [{ id: "1" }] }) : jsonResponse({}, 401);
      if (r.url.pathname === "/api/v1/snapshot") return jsonResponse({ people: [] });
      return undefined;
    });
    expect((await api.leasesWithGrace()).leases).toEqual([{ id: "1" }]);
    expect(await api.publicGet("/api/v1/snapshot")).toEqual({ people: [] });
    expect(f.requests[1]!.headers["x-shrincs-signature-256"]).toBeUndefined();
    await expect(api.publicGet("/internal/events")).rejects.toThrow(/api\/v1/);
  });
});

describe("TaskApiClient duplicate-delivery (security review)", () => {
  it("treats a first-attempt 409 duplicate-delivery as success only when the caller supplied the delivery ID", async () => {
    const { api, f } = client(() => jsonResponse({ error: "idempotency-conflict", reason: "duplicate-delivery" }, 409));
    expect(await api.postEvent({ type: "push", ref: "refs/heads/main" }, "gh-redelivered")).toEqual({ duplicate: true, result: undefined });
    expect(f.requests.length).toBe(1);
    // A random delivery colliding on the first attempt is not something we sent before: an error.
    await expect(api.postEvent({ type: "push", ref: "refs/heads/main" })).rejects.toBeInstanceOf(TaskApiError);
  });
});

describe("env and logger", () => {
  it("lists every missing variable and shape-checks repos and the API origin", () => {
    expect(readEnv(["A", "B"], ["C"], { A: "1", B: "2" })).toEqual({ A: "1", B: "2" });
    const e = (() => {
      try {
        readEnv(["A", "B", "CONTENT_REPO", "TASK_API_BASE"], [], { A: "1", CONTENT_REPO: "not a repo", TASK_API_BASE: "http://example.com" });
      } catch (x) {
        return x as EnvError;
      }
    })()!;
    expect(e).toBeInstanceOf(EnvError);
    expect(e.missing).toEqual(["B"]);
    expect(e.invalid).toEqual(["CONTENT_REPO", "TASK_API_BASE"]);
    expect(readEnv(["TASK_API_BASE"], [], { TASK_API_BASE: "https://shrincs.review" }).TASK_API_BASE).toBe("https://shrincs.review");
  });

  it("never logs tokens, JWTs, HMACs or secret-named fields", () => {
    const lines: string[] = [];
    const log = makeLogger({ fn: "t" }, (l) => void lines.push(l));
    log.info("got ghs_abcdefghijklmnopqrstuvwxyz0123", { token: "x", nested: { Authorization: "Bearer y", note: "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2ln" }, sig: `sha256=${"a".repeat(64)}`, ok: 5 });
    const rec = JSON.parse(lines[0]!);
    expect(rec.msg).toBe("got [redacted]");
    expect(rec.token).toBe("[redacted]");
    expect(rec.nested).toEqual({ Authorization: "[redacted]", note: "[redacted]" });
    expect(rec.sig).toBe("[redacted]");
    expect(rec.ok).toBe(5);
    expect(redact(new Error("key ghp_abcdefghijklmnopqrstuvwxyz"))).toEqual({ name: "Error", message: "key [redacted]" });
  });
});
