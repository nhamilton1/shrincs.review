import { expect, it, vi } from "vitest";
import { run } from "../src/db.ts";
import * as Catalog from "../src/http-catalog.ts";
import { captureConsole, makeEnv } from "./helpers.ts";

function insertTasks(env: ReturnType<typeof makeEnv>, count: number) {
  const insert = env.ctx.db.prepare(
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, flagged, imported_at)
     VALUES (?, 'lead-research', 'Question', 'Scope', 0, '["SPC-abstract"]', 'R1', '[]', 'general', 'T1', '["none"]', 1, 0, ?, 'by-outcome', 'd', 'open', 0, '2026-12-01T00:00:00Z', 0, '2026-12-01T00:00:00Z')`,
  );
  env.ctx.db.exec("BEGIN");
  try {
    for (let i = 1; i <= count; i++) insert.run(`TASK-${String(1000 + i).padStart(6, "0")}`, 55 + (i % 10));
    env.ctx.db.exec("COMMIT");
  } catch (error) {
    env.ctx.db.exec("ROLLBACK");
    throw error;
  }
}

it("keeps the unpaginated task catalog response backward compatible", async () => {
  const env = makeEnv();
  const res = await env.req("GET", "/api/v1/tasks");
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["generated_at", "tasks"]);
  expect(body.tasks).toHaveLength(5);
  // An empty pagination value stays opt-out, as the existing filters treat an empty first occurrence.
  const empty = await env.req("GET", "/api/v1/tasks?limit=&cursor=");
  expect(await empty.json()).toEqual(body);
});

it("pages opt-in with an opaque cursor, total and bounded rows", async () => {
  const env = makeEnv();
  const full = (await (await env.req("GET", "/api/v1/tasks")).json()) as {
    generated_at: string;
    tasks: { id: string }[];
  };
  expect(full.tasks.map((t) => t.id)).toEqual(expect.arrayContaining(["TASK-000001", "TASK-000002", "TASK-000003"]));
  const total = full.tasks.length;

  const first = await env.req("GET", "/api/v1/tasks?limit=2");
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({
    generated_at: full.generated_at, total, next_cursor: "c2", tasks: full.tasks.slice(0, 2),
  });

  let cursor: string | null = null;
  const seen: { id: string }[] = [];
  let pages = 0;
  do {
    const res = await env.req("GET", `/api/v1/tasks?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as { generated_at: string; total: number; next_cursor: string | null; tasks: { id: string }[] };
    expect(page.generated_at).toBe(full.generated_at);
    expect(page.total).toBe(total);
    expect(page.tasks.length).toBeLessThanOrEqual(2);
    seen.push(...page.tasks);
    cursor = page.next_cursor;
    pages++;
  } while (cursor);
  expect(pages).toBe(Math.ceil(total / 2));
  expect(seen).toEqual(full.tasks);

  const rest = await env.req("GET", "/api/v1/tasks?cursor=c1");
  expect(await rest.json()).toEqual({
    generated_at: full.generated_at, total, next_cursor: null, tasks: full.tasks.slice(1),
  });

  const last = await env.req("GET", "/api/v1/tasks?limit=2&cursor=c2");
  expect(await last.json()).toEqual({
    generated_at: full.generated_at, total, next_cursor: total > 4 ? "c4" : null, tasks: full.tasks.slice(2, 4),
  });

  const past = await env.req("GET", `/api/v1/tasks?limit=1&cursor=c${total}`);
  expect(await past.json()).toEqual({
    generated_at: full.generated_at, total, next_cursor: null, tasks: [],
  });
});

it("serves distinct complete JSON pages concurrently through the public cache", async () => {
  const env = makeEnv();
  const full = (await (await env.req("GET", "/api/v1/tasks")).json()) as { tasks: { id: string }[] };
  const paths = ["/api/v1/tasks?limit=2", "/api/v1/tasks?limit=2&cursor=c2", "/api/v1/tasks?limit=2&cursor=c4"];
  const responses = await Promise.all(paths.map((path) => env.req("GET", path)));
  const pages = await Promise.all(responses.map(async (res) => {
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(() => JSON.parse(text)).not.toThrow();
    return JSON.parse(text) as { total: number; tasks: { id: string }[] };
  }));
  for (const page of pages) expect(page.total).toBe(full.tasks.length);
  expect(pages.flatMap((page) => page.tasks)).toEqual(full.tasks);
});

it("filters before paging and reports filtered totals", async () => {
  const env = makeEnv();
  const all = (await (await env.req("GET", "/api/v1/tasks")).json()) as {
    generated_at: string;
    tasks: { id: string; kind: string }[];
  };
  const area = all.tasks.filter((t) => t.kind === "area-review");
  expect(area.map((t) => t.id)).toEqual(["TASK-000001"]);

  const filtered = await env.req("GET", "/api/v1/tasks?kind=area-review&limit=1");
  expect(await filtered.json()).toEqual({
    generated_at: all.generated_at, total: 1, next_cursor: null, tasks: area,
  });

  const missing = await env.req("GET", "/api/v1/tasks?state=missing&limit=1");
  expect(await missing.json()).toEqual({
    generated_at: all.generated_at, total: 0, next_cursor: null, tasks: [],
  });

  const claimable = (await (await env.req("GET", "/api/v1/tasks?claimable=true")).json()) as {
    generated_at: string;
    tasks: { id: string }[];
  };
  const claimablePage = await env.req("GET", "/api/v1/tasks?claimable=true&limit=1");
  expect(await claimablePage.json()).toEqual({
    generated_at: claimable.generated_at,
    total: claimable.tasks.length,
    next_cursor: claimable.tasks.length > 1 ? "c1" : null,
    tasks: claimable.tasks.slice(0, 1),
  });
});

it("rejects invalid limit and cursor values with a declared 400", async () => {
  const env = makeEnv();
  for (const query of ["limit=0", "limit=-1", "limit=501", "limit=1.5", "limit=abc"]) {
    const res = await env.req("GET", `/api/v1/tasks?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({
      error: "invalid-input", reason: `limit: integer 1..${Catalog.TASKS_PAGE_MAX}`,
    });
  }
  for (const query of ["cursor=1", "cursor=abc", "cursor=c", "cursor=c1234567", "cursor=C1"]) {
    const res = await env.req("GET", `/api/v1/tasks?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({
      error: "invalid-input", reason: "cursor: c<offset> from next_cursor",
    });
  }
});

it("keys the public cache on pagination parameters and keeps ignored junk shared", async () => {
  const env = makeEnv();
  const first = await env.req("GET", "/api/v1/tasks?limit=1");
  expect(first.headers.get("cache-control")).toBe("public, max-age=15");
  const firstBody = await first.json();

  env.clock.advance(4_000);
  const hit = await env.req("GET", "/api/v1/tasks?limit=1&junk=1");
  expect(hit.headers.get("cache-control")).toBe("public, max-age=11");
  expect(await hit.json()).toEqual(firstBody);

  const other = await env.req("GET", "/api/v1/tasks?limit=2");
  expect(other.headers.get("cache-control")).toBe("public, max-age=15");
  expect(await other.json()).not.toEqual(firstBody);

  env.clock.advance(2_000);
  const ordered = await env.req("GET", "/api/v1/tasks?cursor=c1&limit=1");
  expect(ordered.headers.get("cache-control")).toBe("public, max-age=15");
  env.clock.advance(2_000);
  const reordered = await env.req("GET", "/api/v1/tasks?limit=1&cursor=c1");
  expect(reordered.headers.get("cache-control")).toBe("public, max-age=13");
  expect(await reordered.json()).toEqual(await ordered.json());
});

it("filters and slices before projecting omitted rows", async () => {
  const env = makeEnv();
  run(env.ctx.db, "UPDATE tasks SET tools = ?, targets = ? WHERE id = 'TASK-000002'",
    '["discarded-tools-marker"]', '["discarded-targets-marker"]');
  run(env.ctx.db, "UPDATE tasks SET tools = ?, targets = ? WHERE id = 'TASK-000001'",
    '["kept-tools-marker"]', '["kept-targets-marker"]');
  const parse = vi.spyOn(JSON, "parse");
  try {
    const page = await env.req("GET", "/api/v1/tasks?limit=1");
    expect(page.status).toBe(200);
    const body = (await page.json()) as { tasks: { id: string; tools_needed: string[]; targets: string[] }[] };
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0]).toMatchObject({
      id: "TASK-000001", tools_needed: ["kept-tools-marker"], targets: ["kept-targets-marker"],
    });
    parse.mockClear();
    const filtered = await env.req("GET", "/api/v1/tasks?kind=area-review");
    expect(filtered.status).toBe(200);
    await filtered.text();
    const parsedInputs = parse.mock.calls.map(([text]) => String(text));
    expect(parsedInputs.some((text) =>
      text.includes("discarded-tools-marker") || text.includes("discarded-targets-marker"))).toBe(false);
  } finally {
    parse.mockRestore();
  }
});

it("bounds cursor requests without limit to the default page size", async () => {
  const env = makeEnv();
  const baseline = (await (await env.req("GET", "/api/v1/tasks?limit=500")).json()) as { total: number };
  insertTasks(env, 105);
  const total = baseline.total + 105;
  const first = await env.req("GET", "/api/v1/tasks?cursor=c0");
  expect(first.status).toBe(200);
  const body = (await first.json()) as { total: number; next_cursor: string | null; tasks: { id: string }[] };
  expect(body.total).toBe(total);
  expect(body.tasks).toHaveLength(Catalog.TASKS_PAGE_DEFAULT);
  expect(body.next_cursor).toBe(`c${Catalog.TASKS_PAGE_DEFAULT}`);

  const second = await env.req("GET", `/api/v1/tasks?cursor=${body.next_cursor}`);
  const rest = (await second.json()) as { total: number; next_cursor: string | null; tasks: { id: string }[] };
  expect(rest.total).toBe(total);
  expect(rest.tasks).toHaveLength(total - Catalog.TASKS_PAGE_DEFAULT);
  expect(rest.next_cursor).toBeNull();
});

it("filters by min_priority and campaign before paging, with a compact projection", async () => {
  const env = makeEnv();
  run(env.ctx.db, "UPDATE tasks SET priority = 10, campaign = 'bdk-hashcover' WHERE id = 'TASK-000001'");
  run(env.ctx.db, "UPDATE tasks SET priority = 55, campaign = 'bdk-hashcover' WHERE id = 'TASK-000002'");
  run(env.ctx.db, "UPDATE tasks SET priority = 95, campaign = 'other' WHERE id = 'TASK-000003'");

  const page = await env.req("GET", "/api/v1/tasks?campaign=bdk-hashcover&min_priority=50&limit=1");
  expect(page.status).toBe(200);
  const body = (await page.json()) as { total: number; next_cursor: string | null; tasks: { id: string }[] };
  expect(body.total).toBe(1);
  expect(body.next_cursor).toBeNull();
  expect(body.tasks.map((t) => t.id)).toEqual(["TASK-000002"]);

  const unpaginated = await env.req("GET", "/api/v1/tasks?min_priority=50&campaign=bdk-hashcover");
  const plain = (await unpaginated.json()) as Record<string, unknown>;
  expect(Object.keys(plain)).toEqual(["generated_at", "tasks"]);
  expect((plain.tasks as { id: string }[]).map((t) => t.id)).toEqual(["TASK-000002"]);

  const compact = await env.req("GET", "/api/v1/tasks?campaign=bdk-hashcover&fields=compact");
  expect(compact.status).toBe(200);
  const compactBody = (await compact.json()) as { tasks: Record<string, unknown>[] };
  expect(compactBody.tasks.map((t) => t.id)).toEqual(["TASK-000001", "TASK-000002"]);
  for (const task of compactBody.tasks) {
    expect(Object.keys(task)).toEqual(["id", "kind", "priority", "campaign", "skill_track", "slots", "active", "fulfilled", "title"]);
    expect(task.campaign).toBe("bdk-hashcover");
    expect(task).not.toHaveProperty("holders");
    expect(task).not.toHaveProperty("tools_needed");
  }

  const empty = await env.req("GET", "/api/v1/tasks?min_priority=&campaign=&fields=");
  const base = await env.req("GET", "/api/v1/tasks");
  expect(await empty.json()).toEqual(await base.json());
});

it("rejects invalid min_priority and fields values with a declared 400", async () => {
  const env = makeEnv();
  for (const query of ["min_priority=abc", "min_priority=NaN", "min_priority=Infinity"]) {
    const res = await env.req("GET", `/api/v1/tasks?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({ error: "invalid-input", reason: "min_priority: finite number" });
  }
  for (const query of ["fields=full", "fields=COMPACT", "fields=id"]) {
    const res = await env.req("GET", `/api/v1/tasks?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({ error: "invalid-input", reason: "fields: compact" });
  }
});

it("serves grouped task summary counts under the cached public route", async () => {
  const env = makeEnv();
  run(env.ctx.db, "UPDATE tasks SET priority = 10, campaign = 'bdk-hashcover' WHERE id = 'TASK-000001'");
  run(env.ctx.db, "UPDATE tasks SET priority = 55, campaign = 'bdk-hashcover' WHERE id = 'TASK-000002'");
  run(env.ctx.db, "UPDATE tasks SET priority = 95, campaign = 'other' WHERE id = 'TASK-000003'");

  const res = await env.req("GET", "/api/v1/tasks/summary");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    generated_at: string;
    total: number;
    by_kind: Record<string, number>;
    by_campaign: Record<string, number>;
    by_priority_bucket: Record<string, number>;
  };
  const all = (await (await env.req("GET", "/api/v1/tasks")).json()) as { tasks: unknown[] };
  expect(body.generated_at).toBe(env.clock.now().toISOString());
  expect(body.total).toBe(all.tasks.length);
  expect(body.by_campaign["bdk-hashcover"]).toBe(2);
  expect(body.by_campaign["other"]).toBe(1);
  expect(body.by_campaign["uncampaigned"]).toBe(body.total - 3);
  expect(body.by_priority_bucket["90+"]).toBeGreaterThanOrEqual(1);
  for (const groups of [body.by_kind, body.by_campaign, body.by_priority_bucket]) {
    expect(Object.values(groups).reduce((a, b) => a + b, 0)).toBe(body.total);
  }

  env.clock.advance(4_000);
  const cached = await env.req("GET", "/api/v1/tasks/summary?junk=1");
  expect(cached.headers.get("cache-control")).toBe("public, max-age=11");
  expect(await cached.json()).toEqual(body);
});

it("publishes stable weak ETags for task pages and answers matching If-None-Match with 304", async () => {
  const env = makeEnv();
  const first = await env.req("GET", "/api/v1/tasks?fields=compact");
  expect(first.status).toBe(200);
  const etag = first.headers.get("etag");
  expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
  const firstText = await first.text();

  const cached = await env.req("GET", "/api/v1/tasks?fields=compact&junk=1", { headers: { "if-none-match": etag! } });
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");
  expect(cached.headers.get("etag")).toBe(etag);
  expect(cached.headers.get("cache-control")).toBe("public, max-age=15");

  const listed = await env.req("GET", "/api/v1/tasks?fields=compact", { headers: { "if-none-match": `"other", ${etag}` } });
  expect(listed.status).toBe(304);
  expect(await listed.text()).toBe("");

  const mismatch = await env.req("GET", "/api/v1/tasks?fields=compact", { headers: { "if-none-match": '"other"' } });
  expect(mismatch.status).toBe(200);
  expect(mismatch.headers.get("etag")).toBe(etag);
  expect(await mismatch.text()).toBe(firstText);

  const summary = await env.req("GET", "/api/v1/tasks/summary");
  const summaryEtag = summary.headers.get("etag");
  expect(summaryEtag).toMatch(/^W\/"[0-9a-f]{64}"$/);
  const summary304 = await env.req("GET", "/api/v1/tasks/summary", { headers: { "if-none-match": summaryEtag! } });
  expect(summary304.status).toBe(304);
  expect(await summary304.text()).toBe("");

  // A refresh with unchanged tasks keeps the semantic validator even though generated_at moves.
  env.clock.advance(16_000);
  const refreshed = await env.req("GET", "/api/v1/tasks?fields=compact", { headers: { "if-none-match": etag! } });
  expect(refreshed.status).toBe(304);
  expect(await refreshed.text()).toBe("");
  expect(refreshed.headers.get("etag")).toBe(etag);
  const unchanged = await env.req("GET", "/api/v1/tasks?fields=compact");
  expect(unchanged.status).toBe(200);
  expect(unchanged.headers.get("etag")).toBe(etag);
  const unchangedText = await unchanged.text();
  expect(unchangedText).not.toBe(firstText);

  // A changed row changes the validator and downloads a fresh 200.
  run(env.ctx.db, "UPDATE tasks SET priority = 20, campaign = 'changed' WHERE id = 'TASK-000001'");
  env.clock.advance(16_000);
  const changed = await env.req("GET", "/api/v1/tasks?fields=compact", { headers: { "if-none-match": etag! } });
  expect(changed.status).toBe(200);
  expect(changed.headers.get("etag")).not.toBe(etag);
  expect(await changed.text()).not.toBe(unchangedText);

  // Unrelated cached public reads do not gain an ETag.
  for (const path of ["/api/v1/tasks/TASK-000001", "/api/v1/status"]) {
    const res = await env.req("GET", path);
    expect(res.status, path).toBe(200);
    expect(res.headers.get("etag"), path).toBeNull();
  }
});

it("keeps legacy text slots and priority in compact rows without a projection mismatch", async () => {
  const { console, warn } = captureConsole();
  const env = makeEnv({ console });
  run(env.ctx.db, "UPDATE tasks SET priority = 'high', slots = 'many' WHERE id = 'TASK-000001'");
  const res = await env.req("GET", "/api/v1/tasks?fields=compact");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { tasks: { id: string; priority: unknown; slots: unknown }[] };
  expect(body.tasks.find((task) => task.id === "TASK-000001")).toMatchObject({ priority: "high", slots: "many" });
  expect(warn).toEqual([]);
});

it("keys the public cache on min_priority, campaign and fields", async () => {
  const env = makeEnv();
  const first = await env.req("GET", "/api/v1/tasks?min_priority=1");
  expect(first.headers.get("cache-control")).toBe("public, max-age=15");
  env.clock.advance(4_000);
  const shared = await env.req("GET", "/api/v1/tasks?junk=1&min_priority=1");
  expect(shared.headers.get("cache-control")).toBe("public, max-age=11");
  env.clock.advance(2_000);
  const campaign = await env.req("GET", "/api/v1/tasks?campaign=bdk-hashcover&min_priority=1");
  expect(campaign.headers.get("cache-control")).toBe("public, max-age=15");
  env.clock.advance(2_000);
  const compact = await env.req("GET", "/api/v1/tasks?min_priority=1&fields=compact");
  expect(compact.headers.get("cache-control")).toBe("public, max-age=15");
});
