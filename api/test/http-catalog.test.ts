import { Cause, Effect, Exit, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApi, HttpApiClient, OpenApi } from "effect/http-api";
import { expect, it, vi } from "vitest";
import { run } from "../src/db.ts";
import * as Accounts from "../src/http-accounts.ts";
import { BoardApi } from "../src/http-board.ts";
import * as Catalog from "../src/http-catalog.ts";
import * as Community from "../src/http-community.ts";
import * as History from "../src/http-history.ts";
import * as Leases from "../src/http-leases.ts";
import { statusObject } from "../src/snapshot.ts";
import { makeEnv, POLICY } from "./helpers.ts";

it("uses the first task filter even when empty, matching the snapshot cache key", async () => {
  const env = makeEnv();
  const result = await env.req("GET", "/api/v1/tasks?kind=area-review&kind=missing&state=&state=missing");
  expect(result.status).toBe(200);
  const body = await result.text();
  const { tasks } = JSON.parse(body) as { tasks: { id: string; kind: string }[] };
  expect(tasks.some((task) => task.id === "TASK-000001")).toBe(true);
  expect(tasks.every((task) => task.kind === "area-review")).toBe(true);
  env.clock.advance(2_000);
  const cached = await env.req("GET", "/api/v1/tasks?state=&junk=1&kind=area-review");
  expect(cached.headers.get("cache-control")).toBe("public, max-age=13");
  expect(await cached.text()).toBe(body);
});

it("retains policy extensions and stored citation key order in catalog JSON", async () => {
  const policy = structuredClone(POLICY);
  policy.rates = { extra: { enabled: true }, ...policy.rates };
  const env = makeEnv({ policy });
  const status = await env.req("GET", "/api/v1/status");
  expect(await status.text()).toBe(JSON.stringify(statusObject(env.ctx)));

  const citations = '[{"check":"supports","path":"file","pin":"PIN-R1-bip"}]';
  run(env.ctx.db, `INSERT INTO designations
    (object, kind, job, content_hash, verdict, confidence, citations, reasoning, model, cost_micros, effect, at, proof_related)
    VALUES ('FND-000001', 'finding', 'job', 'hash', 'invalid', 0.75, ?, 'reason', 'model', 1, 'decides', ?, 1)`,
    citations, env.clock.now().toISOString());
  const detail = await (await env.req("GET", "/api/v1/designations/FND-000001")).text();
  expect(detail).toContain(`"citations":${citations}`);
  expect(detail).toContain('"status":"advisory"');
  expect(await (await env.req("GET", "/api/v1/designations")).text()).toBe(`{"designations":[${detail}]}`);
});

it("serves /api/v1/status when policy YAML has null cooldown_release_reasons and omitted or fractional limits", async () => {
  const policy = structuredClone(POLICY);
  delete (policy.tiers.tiers.T1 as unknown as Record<string, unknown>).submissions_per_day;
  (policy.tiers.tiers.T2 as unknown as Record<string, unknown>).leases = 2.5;
  (policy.leases.hoarding as unknown as Record<string, unknown>).cooldown_release_reasons = null;
  (policy.leases.hoarding as unknown as Record<string, unknown>).cannot_assess_per_24h = 2.5;
  const env = makeEnv({ policy });

  const res = await env.req("GET", "/api/v1/status");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    limits: {
      tiers: Record<string, Record<string, unknown>>;
      leases: { hoarding: Record<string, unknown> };
    };
  };
  expect(body.limits.tiers.T1).not.toHaveProperty("submissions_per_day");
  expect(body.limits.tiers.T2?.leases).toBe(2.5);
  expect(body.limits.leases.hoarding.cooldown_release_reasons).toBeNull();
  expect(body.limits.leases.hoarding.cannot_assess_per_24h).toBe(2.5);
});

it("declares 429 (with Retry-After) and 503 across all 6 HttpApi contracts and decodes them via HttpApiClient", async () => {
  const apis: readonly (readonly [string, HttpApi.Top])[] = [
    ["Board", BoardApi as unknown as HttpApi.Top],
    ["Catalog", Catalog.api as unknown as HttpApi.Top],
    ["Community", Community.api as unknown as HttpApi.Top],
    ["History", History.api as unknown as HttpApi.Top],
    ["Leases", Leases.api as unknown as HttpApi.Top],
    ["Accounts", Accounts.api as unknown as HttpApi.Top],
  ];
  for (const [name, api] of apis) {
    const spec = OpenApi.fromApi(api);
    for (const [path, item] of Object.entries(spec.paths)) {
      const responses = item.get?.responses;
      expect(responses?.["429"], `${name} ${path} 429`).toBeDefined();
      expect(responses?.["429"]?.headers?.["retry-after"], `${name} ${path} retry-after`).toBeDefined();
      expect(responses?.["503"], `${name} ${path} 503`).toBeDefined();
    }
  }

  const env = makeEnv();
  const httpClient = HttpClient.make((req) =>
    Effect.promise(() => env.app.fetch(new Request(req.url, {
      method: req.method,
      headers: { "x-forwarded-for": "203.0.113.99" },
    }))).pipe(Effect.map((res) => HttpClientResponse.fromWeb(req, res))),
  );
  const client = await Effect.runPromise(
    HttpApiClient.make(Catalog.api, { baseUrl: "http://localhost" }).pipe(
      Effect.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
    ),
  );

  const burst = Number((env.ctx.policy.rates as unknown as Record<string, number>).public_burst ?? 30);
  for (let i = 0; i < burst; i++) {
    const ok = await Effect.runPromise(client.catalog.queue());
    expect(ok.mode).toBe("normal");
  }
  const limitedExit = await Effect.runPromiseExit(client.catalog.queue());
  expect(Exit.isFailure(limitedExit)).toBe(true);
  if (Exit.isFailure(limitedExit)) {
    const err = Cause.squash(limitedExit.cause);
    expect(err).toMatchObject({ error: "rate-limited", reason: "public-reads" });
    expect(typeof (err as { retry_after?: unknown }).retry_after).toBe("number");
  }

  // Advance past the rate-limit window and trigger a 503 to confirm typed Unavailable decoding.
  env.clock.advance(60_000);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    (env.ctx.policy.rates as unknown as { version: unknown }).version = 123;
    const unavailableExit = await Effect.runPromiseExit(client.catalog.status());
    expect(Exit.isFailure(unavailableExit)).toBe(true);
    if (Exit.isFailure(unavailableExit)) {
      expect(Cause.squash(unavailableExit.cause)).toEqual({ error: "unavailable", reason: "internal-error" });
    }
  } finally {
    errorSpy.mockRestore();
  }
});
