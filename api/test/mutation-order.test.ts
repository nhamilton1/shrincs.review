import { signInternal } from "@shrincs/checker/internal-hmac";
import { expect, it } from "vitest";
import { makeEnv, POLICY } from "./helpers.ts";

it("admits a mutation in auth, JSON, maintainer, CSRF, rate and key order", async () => {
  const policy = structuredClone(POLICY);
  Object.assign(policy.rates, { contributor_mutations_per_minute: 1 });
  const env = makeEnv({ policy });
  const path = "/api/v1/me/profile";
  const { cookie, csrf } = await env.browserSignIn(88101, "ordering");
  const headers = { cookie, origin: env.ctx.config.siteOrigin, "x-csrf-token": csrf };
  const admin = "/api/v1/admin/leases/missing/revoke";
  expect((await env.req("POST", admin, { body: "[" })).status).toBe(401);
  expect(await (await env.req("POST", admin, { headers: { cookie }, body: "[]" })).json())
    .toEqual({ error: "invalid-input", reason: "body must be a JSON object" });
  expect(await (await env.req("POST", admin, { headers: { cookie } })).json())
    .toEqual({ error: "not-eligible", reason: "maintainer-role-required" });
  expect(await (await env.req("PUT", path, { headers: { cookie }, key: null })).json())
    .toEqual({ error: "unauthenticated", reason: "origin-mismatch" });
  expect((await env.req("PUT", path, { headers, key: null })).status).toBe(400);
  expect((await env.req("PUT", path, { headers, key: null })).status).toBe(429);
});

it("retains raw request whitespace and cached response bytes, including field order", async () => {
  const env = makeEnv();
  const token = await env.signIn(88102, "raw-body");
  const send = (body: string) => env.req("PUT", "/api/v1/me/profile", { token, key: "raw-body-1", body });
  const raw = ' { "skill_tracks" : ["general"] }\n';
  const first = await send(raw);
  expect(first.status).toBe(200);
  const bytes = await first.text();
  expect(bytes).toBe('{"capability":{"tracks":["general"],"tools":[],"time_budget_minutes":null,"languages":[]}}');
  expect(await (await send(raw)).text()).toBe(bytes);
  expect((await send(raw.trim())).status).toBe(409);
  const other = await env.signIn(88103, "separate-identity");
  const independent = await env.req("PUT", "/api/v1/me/profile", { token: other, key: "raw-body-1", body: raw.trim() });
  expect(independent.status).toBe(200);
  expect(independent.headers.has("idempotent-replayed")).toBe(false);
});

it("checks the signature before JSON and consumes a credential delivery only after object parsing", async () => {
  const env = makeEnv();
  const ts = String(env.clock.now().getTime() / 1000);
  const send = (body: string, signed = body) => env.app.request("/internal/orchestrator/credential", {
    method: "POST",
    headers: { ...signInternal(env.hmacKey, ts, "credential-order", signed, { method: "POST", pathWithQuery: "/internal/orchestrator/credential" }) },
    body,
  });
  expect((await send("[", "{}")).status).toBe(401);
  expect((await send("[")).status).toBe(400);
  expect(await (await send(" { } ")).json()).toEqual({ error: "invalid-input", reason: "run_id" });
  expect(await (await send('{"run_id":"ok"}')).json()).toEqual({ error: "idempotency-conflict", reason: "duplicate-delivery" });
});
