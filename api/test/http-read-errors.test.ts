import { Console, Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiClient, OpenApi } from "effect/http-api";
import { expect, it, onTestFinished } from "vitest";
import { run } from "../src/db.ts";
import * as Accounts from "../src/http-accounts.ts";
import { BoardApi } from "../src/http-board.ts";
import { CurrentRequest, taskMiddleware, type TaskRequest } from "../src/http-boundary.ts";
import * as Catalog from "../src/http-catalog.ts";
import * as Community from "../src/http-community.ts";
import * as History from "../src/http-history.ts";
import * as Leases from "../src/http-leases.ts";
import { sqliteReadLayer } from "../src/sqlite-reads.ts";
import { ApiError } from "../src/util.ts";
import { captureConsole, makeEnv, POLICY } from "./helpers.ts";

it("documents the rate limit header and unavailable response on every read", () => {
  for (const spec of [
    OpenApi.fromApi(Accounts.api), OpenApi.fromApi(BoardApi), OpenApi.fromApi(Catalog.api),
    OpenApi.fromApi(Community.api), OpenApi.fromApi(History.api), OpenApi.fromApi(Leases.api),
  ]) {
    for (const [path, item] of Object.entries(spec.paths)) {
      const responses = item.get!.responses;
      expect(responses[429]?.headers?.["retry-after"], path).toMatchObject({ required: true });
      expect(responses[503]?.content?.["application/json"], path).toBeDefined();
    }
  }
});

const grace = "/api/v1/leases?include_grace=1&include_grace=0";
const clientResponse = (response: Response) => HttpClientResponse.fromWeb(HttpClientRequest.get(response.url), response);

it("encodes lease authorization and throttle failures without the global defect handler", async () => {
  const { ctx } = makeEnv();
  const request = new Request(`http://localhost${grace}`);
  const current = HttpRouter.middleware<{ provides: TaskRequest }>()((next) =>
    Effect.provideService(next, CurrentRequest, {
      request, path: "/api/v1/leases", rawPathWithQuery: grace, query: new URL(request.url).searchParams,
      headers: HttpServerRequest.fromWeb(request).headers, requestId: "fixture",
    })).layer;
  let limited = false;
  const routes = HttpApiBuilder.layer(Leases.api).pipe(
    Layer.provide(Leases.layer(ctx, () => {
      if (limited) throw new ApiError("rate-limited", "internal-per-address", 17);
    })),
    Layer.provide(sqliteReadLayer(ctx.db)), Layer.provide(current), Layer.provide(HttpServer.layerServices),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  onTestFinished(dispose);
  const unsigned = await handler(request.clone());
  expect(unsigned.status).toBe(401);
  expect(unsigned.headers.get("content-length")).toBe(String(Buffer.byteLength(await unsigned.clone().text())));
  expect(await unsigned.json()).toEqual({ error: "unauthenticated", reason: "missing-signature-headers" });
  limited = true;
  const response = await handler(request.clone());
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("17");
  const decode = HttpApiClient.decodeResponse(Leases.api, { group: "leases", endpoint: "list" });
  expect(await Effect.runPromise(Effect.flip(decode(clientResponse(response))))).toEqual({
    error: "rate-limited", reason: "internal-per-address", retry_after: 17,
  });
});

it("keeps grace responses private, including when authentication or throttling fails", async () => {
  const policy = structuredClone(POLICY);
  Object.assign(policy.rates, { internal_per_minute_per_address: 1 });
  const env = makeEnv({ policy });
  const responses = [
    await env.internal(grace, undefined, { method: "GET" }),
    await env.req("GET", grace),
    await env.req("GET", grace),
  ];
  expect(responses.map(r => r.status)).toEqual([200, 401, 429]);
  for (const response of responses) {
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  }
  const limited = responses[2]!;
  expect(await limited.json()).toMatchObject({ retry_after: Number(limited.headers.get("retry-after")) });
});

it("decodes nullable policy fields and public middleware throttles with the generated catalog client", async () => {
  const policy = structuredClone(POLICY);
  Object.assign(policy.rates, { public_burst: 1 });
  Object.assign(policy.leases.hoarding, { cooldown_release_reasons: null });
  for (const tier of Object.values(policy.tiers.tiers)) Reflect.deleteProperty(tier, "submissions_per_day");
  const env = makeEnv({ policy });
  const decode = HttpApiClient.decodeResponse(Catalog.api, { group: "catalog", endpoint: "status" });
  const read = async () => clientResponse(await env.req("GET", "/api/v1/status"));
  expect(await Effect.runPromise(decode(await read()))).toMatchObject({
    limits: { leases: { hoarding: { cooldown_release_reasons: null } } },
  });
  const limited = await read();
  expect(await Effect.runPromise(Effect.flip(decode(limited)))).toEqual({
    error: "rate-limited", reason: "public-reads", retry_after: Number(limited.headers["retry-after"]),
  });
});

it("decodes new ContentSync classifications and partial migrated lease declarations", async () => {
  const env = makeEnv();
  Object.assign(env.ctx.repo!.findings[0]!.finding.data, {
    follow_ups: [{ title: "Title", question: "Question?", why: "Reason", suggested_kind: "future-kind", severity_guess: "new" }],
  });
  const followUps = HttpApiClient.decodeResponse(Community.api, { group: "community", endpoint: "followUps" });
  const response = await env.req("GET", "/api/v1/follow-ups");
  const decoded = await Effect.runPromise(followUps(clientResponse(response)));
  expect(decoded.follow_ups).toContainEqual(expect.objectContaining({ suggested_kind: "future-kind", severity_guess: "new" }));

  const at = env.clock.now().toISOString();
  run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
    expires_at, hard_deadline, state, last_checkpoint_at)
    VALUES ('LSE-000001', 'TASK-000001', 1, 42, 'review', '{"tool":"legacy"}', ?, ?, ?, ?, 'active', ?)`,
    at, at, at, at, at);
  const list = HttpApiClient.decodeResponse(Leases.api, { group: "leases", endpoint: "list" });
  const detail = HttpApiClient.decodeResponse(Leases.api, { group: "leases", endpoint: "detail" });
  const expected = { agent_declared: { tool: "legacy" } };
  for (const response of [await env.req("GET", "/api/v1/leases"), await env.internal(grace, undefined, { method: "GET" })]) {
    expect(await Effect.runPromise(list(clientResponse(response)))).toMatchObject({ leases: [expected] });
  }
  const lease = await env.req("GET", "/api/v1/leases/LSE-000001");
  expect(await Effect.runPromise(detail(clientResponse(lease)))).toMatchObject(expected);
});

it("logs only static field paths on schema defects, masking record keys and input values", async () => {
  const { console: sink, error: log } = captureConsole();
  const schema = Schema.Struct({ rates: Schema.Record(Schema.String, Schema.Struct({ version: Schema.Int })) });
  const routes = HttpRouter.add("GET", "/drift", Effect.sync(() => {
    Schema.asserts(schema, { rates: { "private-key": { version: "private-value" } } });
    throw new Error("expected schema failure");
  })).pipe(Layer.provide(taskMiddleware(() => {})));
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true, middleware: Effect.provideService(Console.Console, sink),
  });
  onTestFinished(dispose);
  const response = await handler(new Request("http://localhost/drift?private-query"));
  expect(response.status).toBe(503);
  const decode = HttpApiClient.decodeResponse(Catalog.api, { group: "catalog", endpoint: "status" });
  expect(await Effect.runPromise(Effect.flip(decode(clientResponse(response))))).toEqual({
    error: "unavailable", reason: "internal-error",
  });
  expect(log).toEqual([["http.schema_mismatch", "$.rates[*].version", {
    requestId: response.headers.get("x-request-id"), source: "defect", method: "GET", route: "/drift",
  }]]);
});
