import { HttpServerResponse } from "effect/http";
import { expect, it } from "vitest";
import { CACHE_MAX_BYTES, SnapshotCache, storeSnapshot } from "../src/app.ts";
import { makeEnv } from "./helpers.ts";

it("varies cache entries only by parameters read on that route", async () => {
  const env = makeEnv();
  const age = async (path: string) => (await env.req("GET", path)).headers.get("cache-control");
  for (const path of ["/api/v1/tasks", "/api/v1/audit", "/api/v1/status"]) {
    expect(await age(path)).toBe("public, max-age=15");
  }
  env.clock.advance(1_000);
  expect(await age("/api/v1/tasks?after=1&limit=3&object=a&op=b")).toBe("public, max-age=14");
  expect(await age("/api/v1/audit?kind=x&state=y")).toBe("public, max-age=14");
  expect(await age("/api/v1/status?kind=x&state=y&after=1&limit=3&object=a&op=b")).toBe("public, max-age=14");
  for (const filter of ["after=1", "limit=3", "object=a", "op=b"]) {
    expect(await age(`/api/v1/audit?${filter}`)).toBe("public, max-age=15");
  }
});

it("never serves a cached path suffix as a query string", async () => {
  const env = makeEnv();
  expect((await env.req("GET", "/api/v1/tasks/TASK-000001&kind=foo")).status).toBe(404);
  const task = await env.req("GET", "/api/v1/tasks/TASK-000001?kind=foo");
  expect(task.status).toBe(200);
  expect(await task.json()).toMatchObject({ id: "TASK-000001" });
});

it("charges keys and backing buffers, evicts oldest first and skips oversized snapshots", () => {
  expect(CACHE_MAX_BYTES).toBe(256 * 1024 * 1024);
  const budget = 1_024;
  const cache: SnapshotCache = new SnapshotCache({ maxBytes: budget });
  const large = new Uint8Array(budget - 6).subarray(0, 1);
  const response = HttpServerResponse.raw(large);
  const small = HttpServerResponse.raw(new Uint8Array(2));
  storeSnapshot(cache, "a", { at: 0, response: small });
  storeSnapshot(cache, "b", { at: 1, response });
  expect([...cache.keys()]).toEqual(["a", "b"]);
  storeSnapshot(cache, "c", { at: 2, response: small });
  expect([...cache.keys()]).toEqual(["b", "c"]);
  storeSnapshot(cache, "huge", { at: 3, response });
  expect([...cache.keys()]).toEqual(["b", "c"]);
});

it("prunes expired entries on unrelated inserts even when a hit moved them to the back", () => {
  const cache: SnapshotCache = new SnapshotCache();
  const response = HttpServerResponse.raw(new Uint8Array(1));
  storeSnapshot(cache, "fresh", { at: 1, response });
  storeSnapshot(cache, "expired", { at: 0, response });
  storeSnapshot(cache, "new", { at: 15_000, response });
  expect([...cache.keys()]).toEqual(["fresh", "new"]);
});

it("still caps the number of tiny snapshots and counts a replacement once", () => {
  const cache: SnapshotCache = new SnapshotCache();
  const entry = { at: 0, response: HttpServerResponse.raw(new Uint8Array(1)) };
  for (let i = 0; i < 2_000; i++) storeSnapshot(cache, String(i), entry);
  storeSnapshot(cache, "0", entry);
  storeSnapshot(cache, "new", entry);
  expect(cache.size).toBe(2_000);
  expect([...cache.keys()].includes("0")).toBe(true);
  expect([...cache.keys()].includes("1")).toBe(false);
});
