// The api.load line: which route patterns and jobs the main thread's time goes to (api-load.ts).
import { describe, expect, it } from "vitest";
import { ApiLoad } from "../src/api-load.ts";
import { makeEnv } from "./helpers.ts";

/** Hand-driven clocks: `run` is work on the main thread, `wait` is time it spends idle or on something else. */
function fakeLoad() {
  const t = { now: 0, thread: 0, process: 0 };
  const load = new ApiLoad({ now: () => t.now, threadCpu: () => t.thread, processCpu: () => t.process });
  const run = (ms: number) => { t.now += ms; t.thread += ms; t.process += ms; };
  const wait = (ms: number) => { t.now += ms; };
  const request = (route: string, ms: number) => {
    const startedAt = load.begin();
    run(ms);
    load.route(route, startedAt);
  };
  return { load, t, run, wait, request };
}

describe("ApiLoad", () => {
  it("sums each route's calls, wall time, CPU and slowest call", () => {
    const { load, request, wait } = fakeLoad();
    request("GET /api/v1/tasks", 40);
    request("GET /api/v1/tasks", 100);
    request("POST /api/v1/leases", 5.04);
    wait(59_854.96);
    expect(load.flush()).toEqual({
      msg: "api.load",
      window_s: 60,
      routes: [
        { route: "GET /api/v1/tasks", n: 2, ms: 140, cpu_ms: 140, max_ms: 100 },
        { route: "POST /api/v1/leases", n: 1, ms: 5, cpu_ms: 5, max_ms: 5 },
      ],
      other: { n: 0, ms: 0, cpu_ms: 0, max_ms: 0 },
      jobs: {},
      loop_lag_ms: { p50: 0, p99: 0, max: 0 },
      cpu_ms: { main: 145, routes: 145, jobs: 0, process: 145 },
    });
  });

  it("lists the 15 routes with the most time and folds the rest into other", () => {
    const { load, request } = fakeLoad();
    for (let i = 1; i <= 20; i++) request(`GET /r${i}`, i);
    request("GET /r1", 0.5);
    const { routes, other, cpu_ms } = load.flush();
    expect(routes.map((r) => r.route)).toEqual(Array.from({ length: 15 }, (_, i) => `GET /r${20 - i}`));
    expect(other).toEqual({ n: 6, ms: 15.5, cpu_ms: 15.5, max_ms: 5 });
    expect(cpu_ms.routes).toBe(210.5);
  });

  it("credits a handler that awaits with its wall time but only its last stretch of CPU, and counts no CPU twice", () => {
    const { load, run, wait, request } = fakeLoad();
    const slow = load.begin();
    run(3); // before its await
    request("GET /sync", 50); // another request runs while it waits
    wait(200);
    run(20); // untracked work: Bun's own, garbage collection, a timer
    load.begin(); // a third request starts
    run(7); // the first one resumes and answers
    load.route("GET /awaits", slow);
    const summary = load.flush();
    // Ranked by main-thread CPU, not by wall time: the slow-but-idle request comes second.
    expect(summary.routes).toEqual([
      { route: "GET /sync", n: 1, ms: 50, cpu_ms: 50, max_ms: 50 },
      { route: "GET /awaits", n: 1, ms: 280, cpu_ms: 7, max_ms: 280 },
    ]);
    // 80 ms of CPU, 57 claimed: the 3 ms before the await and the 20 ms of untracked work stay unattributed.
    expect(summary.cpu_ms).toMatchObject({ main: 80, routes: 57 });
  });

  it("keeps jobs apart from routes", () => {
    const { load, run } = fakeLoad();
    for (const ms of [12, 30]) {
      const startedAt = load.begin();
      run(ms);
      load.job("sweep", startedAt);
    }
    const summary = load.flush();
    expect(summary.routes).toEqual([]);
    expect(summary.jobs).toEqual({ sweep: { n: 2, ms: 42, cpu_ms: 42, max_ms: 30 } });
    expect(summary.cpu_ms).toMatchObject({ main: 42, routes: 0, jobs: 42 });
  });

  it("summarises timer lag as p50, p99 and max, and never below zero", () => {
    const { load } = fakeLoad();
    for (let i = 1; i <= 100; i++) load.lag(i);
    load.lag(-3);
    expect(load.flush().loop_lag_ms).toEqual({ p50: 50, p99: 99, max: 100 });
  });

  it("keeps a bounded number of keys and a bounded number of lag samples", () => {
    const { load, request } = fakeLoad();
    for (let i = 0; i < 300; i++) request(`GET /r${i}`, 1);
    for (let i = 0; i < 10_000; i++) load.lag(i);
    const { routes, other, loop_lag_ms } = load.flush();
    expect(routes[0]).toEqual({ route: "(overflow)", n: 44, ms: 44, cpu_ms: 44, max_ms: 1 });
    expect(routes).toHaveLength(15);
    expect(other.n).toBe(300 - 44 - 14);
    expect(loop_lag_ms.max).toBe(9_999);
  });

  it("starts a new window on every flush", () => {
    const { load, request, wait, run } = fakeLoad();
    request("GET /a", 10);
    load.lag(40);
    const startedAt = load.begin();
    run(1);
    load.job("sweep", startedAt);
    wait(30_000);
    expect(load.flush().window_s).toBe(30);
    wait(60_000);
    expect(load.flush()).toEqual({
      msg: "api.load", window_s: 60, routes: [], other: { n: 0, ms: 0, cpu_ms: 0, max_ms: 0 }, jobs: {},
      loop_lag_ms: { p50: 0, p99: 0, max: 0 }, cpu_ms: { main: 0, routes: 0, jobs: 0, process: 0 },
    });
  });
});

describe("the app's load log", () => {
  it("records the matched route pattern, never the requested path, query, login or address", async () => {
    const load = new ApiLoad();
    const env = makeEnv({ load });
    expect((await env.req("GET", "/api/v1/tasks/TASK-000001?secret=hunter2")).status).toBe(200);
    expect((await env.req("GET", "/api/v1/tasks/TASK-000002")).status).toBe(200);
    expect((await env.req("GET", "/api/v1/tasks/TASK-999999/claimability")).status).toBe(404);
    // The second one is answered from the 15 s cache, before the handler.
    expect((await env.req("GET", "/api/v1/tasks?state=open")).status).toBe(200);
    expect((await env.req("GET", "/api/v1/tasks?state=open")).status).toBe(200);
    expect((await env.req("HEAD", "/api/v1/status/live")).status).toBe(200);
    expect((await env.req("GET", "/wp-login.php?user=mallory")).status).toBe(404);
    expect((await env.req("POST", "/api/v1/leases/not-a-lease/heartbeat", { body: {} })).status).toBe(401);
    const summary = load.flush();
    const line = JSON.stringify(summary);
    expect(Object.fromEntries(summary.routes.map((r) => [r.route, r.n]))).toEqual({
      "GET /api/v1/tasks/:id": 2,
      "GET /api/v1/tasks/:id/claimability": 1,
      "GET /api/v1/tasks": 2,
      "GET /api/v1/status/live": 1,
      "POST /api/v1/leases/:id/heartbeat": 1,
      unmatched: 1,
    });
    for (const secret of ["TASK-", "hunter2", "wp-login", "mallory", "not-a-lease", "203.0.113.7", "?"]) expect(line).not.toContain(secret);
    for (const route of summary.routes) expect(route.ms).toBeGreaterThan(0);
  });
});
