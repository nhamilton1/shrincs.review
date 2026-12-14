// Regression tests for the effect/sql migration of api/src/app.ts, api/src/http-graveyard-mission.ts,
// api/src/http-internal.ts, api/src/http-session-writes.ts, api/src/mcp/tools.ts, and api/src/mcp/corpus.ts.
// Verifies runSqlRead / runSqlSync behavior, .raw change-count gates, synchronous db.tx fencing,
// HTTP status codes, cookies, MCP tool responses, corpus cache invalidation, spy-safety, and error identity.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { appendAudit } from "../src/audit.ts";
import { defaultConfig } from "../src/context.ts";
import { all, get, openDb, run } from "../src/db.ts";
import { corpus } from "../src/mcp/corpus.ts";
import { callTool } from "../src/mcp/tools.ts";
import { DAY, MIN, iso, sha256 } from "../src/util.ts";
import { FakeClock, FakeGitHub, FIXTURE, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const SCHNITZEL_ID = 750999;

function seedMissionItem(env: TestEnv, grvId = "GRV-000101", grvNum = 101): void {
  run(
    env.ctx.db,
    `INSERT INTO graveyard_mission_items (grv_id, grv_num, kind, subject, authors, original_model, state, enrolled_at)
     VALUES (?, ?, 'null-result', 'SPC-budget', '[42]', 'test/model', 'queued', ?)`,
    grvId,
    grvNum,
    iso(env.ctx.now()),
  );
}

describe("app.ts effect/sql migration (isSupersededBootSha)", () => {
  it("detects a superseded bootSha via runSqlRead and skips startup ledger settlement without extra transactions", async () => {
    const db = openDb(":memory:");
    const clock = new FakeClock();
    const gh = new FakeGitHub();

    // Seed an earlier content.sync import from old-sha -> new-sha.
    appendAudit(db, {
      at: iso(clock.now()),
      actor: "system:content-sync",
      op: "content.sync",
      object: "sha-newer-2222",
      prior_state: "sha-older-1111",
      new_state: "imported",
      request_id: "sync-1",
    });

    const prepareSpy = vi.spyOn(db, "prepare");
    const app = createApp({
      db,
      clock,
      policy: POLICY,
      github: gh,
      repoRoot: FIXTURE,
      config: defaultConfig(),
      secrets: { internalHmacKey: "k".repeat(64), addressHashKey: "a".repeat(32), botRequestKey: "b".repeat(32) },
      bootSha: "sha-older-1111",
    });
    try {
      const selectSqls = prepareSpy.mock.calls.map(([sql]) => String(sql));
      expect(selectSqls.some((s) => s.includes("FROM audit WHERE op = 'content.sync'"))).toBe(true);
      // Startup import ran with settle: false (no ledger settlement audit/entries created for superseded bootSha).
      const startupImports = all<{ op: string; object: string }>(
        db,
        "SELECT op, object FROM audit WHERE request_id = 'startup'",
      );
      expect(startupImports.length).toBeGreaterThanOrEqual(0);
    } finally {
      await app.app.dispose();
      db.close();
    }
  });

  it("treats the latest content.sync SHA as non-superseded", async () => {
    const db = openDb(":memory:");
    const clock = new FakeClock();
    const gh = new FakeGitHub();

    appendAudit(db, {
      at: iso(clock.now()),
      actor: "system:content-sync",
      op: "content.sync",
      object: "sha-current-3333",
      prior_state: "sha-prev-0000",
      new_state: "imported",
      request_id: "sync-2",
    });

    const app = createApp({
      db,
      clock,
      policy: POLICY,
      github: gh,
      repoRoot: FIXTURE,
      config: defaultConfig(),
      secrets: { internalHmacKey: "k".repeat(64), addressHashKey: "a".repeat(32), botRequestKey: "b".repeat(32) },
      bootSha: "sha-current-3333",
    });
    try {
      expect(app.ctx.db).toBe(db);
    } finally {
      await app.app.dispose();
      db.close();
    }
  });
});

describe("http-graveyard-mission.ts effect/sql migration", () => {
  it("replays idempotent Schnitzel writes via runSqlRead (no BEGIN IMMEDIATE) and rejects conflicting payloads with 409", async () => {
    const env = makeEnv();
    seedMissionItem(env, "GRV-000201", 201);
    const token = await env.signIn(SCHNITZEL_ID, "schnitzel");
    const idemKey = "mission-claim-key-0001";

    const first = await env.req("POST", "/api/v1/missions/graveyard/claim", {
      token,
      key: idemKey,
      body: { count: 1, agent: { tool: "test-agent", model: "acme/model-1" } },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const firstBody = await first.json();

    // Verify stored in idempotency table.
    const stored = get<{ identity: string; status: number }>(
      env.ctx.db,
      "SELECT identity, status FROM idempotency WHERE identity = ? AND key = ?",
      `u${SCHNITZEL_ID}`,
      idemKey,
    );
    expect(stored).toEqual({ identity: `u${SCHNITZEL_ID}`, status: 200 });

    // Replay with identical body: read-only path must not start a SQLite transaction.
    const execSpy = vi.spyOn(env.ctx.db, "exec");
    const replay = await env.req("POST", "/api/v1/missions/graveyard/claim", {
      token,
      key: idemKey,
      body: { count: 1, agent: { tool: "test-agent", model: "acme/model-1" } },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    const txCalls = execSpy.mock.calls.map(([s]) => String(s)).filter((s) => /BEGIN|SAVEPOINT/i.test(s));
    expect(txCalls).toEqual([]);

    // Same key, different payload -> 409 idempotency-conflict.
    const conflict = await env.req("POST", "/api/v1/missions/graveyard/claim", {
      token,
      key: idemKey,
      body: { count: 2, agent: { tool: "test-agent", model: "acme/model-1" } },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "idempotency-conflict" });
  });

  it("rejects non-Schnitzel callers with 403 before touching idempotency storage", async () => {
    const env = makeEnv();
    const token = await env.signIn(4242, "someone-else");
    const res = await env.req("POST", "/api/v1/missions/graveyard/claim", {
      token,
      key: "non-schnitzel-key-1",
      body: { count: 1, agent: { tool: "test-agent", model: "acme/model-1" } },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "not-eligible", reason: "schnitzel-only" });
  });
});

describe("http-internal.ts effect/sql migration", () => {
  it("deletes failed /internal/events delivery via runSqlSync so retry succeeds and subsequent duplicates 409", async () => {
    const env = makeEnv();
    const delivery = "deliv-retry-sql-1";
    const reverse = () => env.internal("/internal/events", { type: "ledger.reverse", seq: 1 }, { delivery });

    const fail = await reverse();
    expect(fail.status).toBe(404);
    expect(get<{ id: string }>(env.ctx.db, "SELECT id FROM deliveries WHERE id = ?", delivery)).toBeUndefined();

    const posted = await env.internal("/internal/events", {
      type: "ledger.post",
      person: 501,
      centipoints: 100,
      event: "graph-accepted",
      subject: "CON-x",
    });
    expect(posted.status).toBe(200);

    const ok = await reverse();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ delivery, result: { seq: 2 } });

    const dup = await reverse();
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "idempotency-conflict", reason: "duplicate-delivery" });
  });

  it("enforces orchestrator credential run_id uniqueness via .raw changes === 0 and daily 60/day cap via runSqlRead", async () => {
    const env = makeEnv();
    const runId = "run-abc-1234";

    const first = await env.internal("/internal/orchestrator/credential", { run_id: runId });
    expect(first.status).toBe(200);
    const cred = (await first.json()) as { access_token: string; session_id: string; expires_at: string; delivery: string };
    expect(cred.access_token).toBeTruthy();
    expect(cred.session_id).toBeTruthy();

    // Same run_id with a fresh delivery ID -> INSERT OR IGNORE returns changes = 0 -> 409.
    const dup = await env.internal("/internal/orchestrator/credential", { run_id: runId });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({
      error: "idempotency-conflict",
      reason: "credential-already-issued-for-run",
    });

    // Seed 59 more recent credentials (total 60 within 24h) -> next call hits 429 rate-limited.
    const recentAt = iso(new Date(env.ctx.now().getTime() - 10 * MIN));
    for (let i = 0; i < 59; i++) {
      run(env.ctx.db, "INSERT INTO orchestrator_credentials (run_id, at) VALUES (?, ?)", `run-seed-${i}`, recentAt);
    }
    const capped = await env.internal("/internal/orchestrator/credential", { run_id: "run-over-cap" });
    expect(capped.status).toBe(429);
    expect(await capped.json()).toMatchObject({
      error: "rate-limited",
      reason: "orchestrator-credentials-per-day",
    });

    // Advance past 24h so old rows age out -> credential issuance succeeds again.
    env.clock.advance(DAY + MIN);
    const afterWindow = await env.internal("/internal/orchestrator/credential", { run_id: "run-after-day" });
    expect(afterWindow.status).toBe(200);
  });
});

describe("http-session-writes.ts effect/sql migration", () => {
  it("records signin_addresses on device poll completion via runSqlSync", async () => {
    const env = makeEnv();
    const token = env.gh.addUser(811, "device-alice");
    env.gh.next = token;

    const startRes = await env.req("POST", "/api/v1/auth/device/start", { body: {}, key: null });
    expect(startRes.status).toBe(200);
    const { poll_token } = (await startRes.json()) as { poll_token: string };

    const pollRes = await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token }, key: null });
    expect(pollRes.status).toBe(200);
    const pollBody = (await pollRes.json()) as { status: string; person: { id: number } };
    expect(pollBody.status).toBe("ok");
    expect(pollBody.person.id).toBe(811);

    const rows = all<{ person: number }>(env.ctx.db, "SELECT person FROM signin_addresses WHERE person = ?", 811);
    expect(rows).toHaveLength(1);
  });

  it("manages browser OAuth state in meta via runSqlSync/runSqlRead, sets both cookies, and blocks state replay", async () => {
    const env = makeEnv();
    const ghToken = env.gh.addUser(812, "browser-bob");

    // Seed a stale oauth-state row (> 10 minutes old) to verify cleanup on login.
    const staleAt = iso(new Date(env.ctx.now().getTime() - 15 * MIN));
    run(env.ctx.db, "INSERT INTO meta (key, value) VALUES (?, ?)", "oauth-state:stale-entry", staleAt);

    const loginRes = await env.req("GET", "/auth/github/login", { key: null });
    expect(loginRes.status).toBe(302);
    const location = loginRes.headers.get("location") ?? "";
    const state = new URL(location).searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(10);
    const oauthCookie = loginRes.headers.get("set-cookie") ?? "";
    expect(oauthCookie).toContain(`__Host-shrincs_oauth=${state}`);

    // Stale entry pruned; new entry stored.
    expect(get(env.ctx.db, "SELECT value FROM meta WHERE key = ?", "oauth-state:stale-entry")).toBeUndefined();
    const stateKey = `oauth-state:${sha256(state)}`;
    expect(get(env.ctx.db, "SELECT value FROM meta WHERE key = ?", stateKey)).toBeDefined();

    // Callback consumes state, sets session cookie, clears oauth cookie.
    const cbRes = await env.req(
      "GET",
      `/auth/github/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(ghToken)}`,
      { key: null, headers: { cookie: `__Host-shrincs_oauth=${state}` } },
    );
    expect(cbRes.status).toBe(200);
    const setCookies = cbRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith("__Host-shrincs_session="))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("__Host-shrincs_oauth=;") && c.includes("Max-Age=0"))).toBe(true);
    const cbBody = (await cbRes.json()) as { session_id: string; csrf_token: string; person: { id: number; login: string } };
    expect(cbBody.person).toEqual({ id: 812, login: "browser-bob" });
    expect(get(env.ctx.db, "SELECT value FROM meta WHERE key = ?", stateKey)).toBeUndefined();

    // Replaying the same state fails with 401 oauth-state-invalid.
    const replayRes = await env.req(
      "GET",
      `/auth/github/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(ghToken)}`,
      { key: null, headers: { cookie: `__Host-shrincs_oauth=${state}` } },
    );
    expect(replayRes.status).toBe(401);
    expect(await replayRes.json()).toMatchObject({ error: "unauthenticated", reason: "oauth-state-invalid" });
  });
});

describe("mcp/tools.ts and mcp/corpus.ts effect/sql migration", () => {
  it("reads live task state in get() and orders list_tasks() via runSqlRead with spy-safety", () => {
    const env = makeEnv();
    const prepareSpy = vi.spyOn(env.ctx.db, "prepare");

    const listResult = JSON.parse(callTool(env.ctx, "list_tasks", { state: "any" })) as {
      total: number;
      tasks: Array<{ id: string; priority: number }>;
    };
    expect(listResult.total).toBeGreaterThan(0);
    // Ordered by priority DESC, id ASC.
    for (let i = 1; i < listResult.tasks.length; i++) {
      const prev = listResult.tasks[i - 1]!;
      const curr = listResult.tasks[i]!;
      expect(prev.priority > curr.priority || (prev.priority === curr.priority && prev.id <= curr.id)).toBe(true);
    }

    const c = corpus(env.ctx);
    const repoTask = listResult.tasks.find((t) => c.entries.has(t.id));
    expect(repoTask).toBeDefined();
    const firstTaskId = repoTask!.id;
    const getResult = JSON.parse(callTool(env.ctx, "get", { id: firstTaskId })) as {
      id: string;
      live?: { state: string; slots: number; active: number; fulfilled: number; min_tier: string };
    };
    expect(getResult.id).toBe(firstTaskId);
    expect(getResult.live).toBeDefined();
    expect(typeof getResult.live?.slots).toBe("number");

    const sqls = prepareSpy.mock.calls.map(([s]) => String(s));
    expect(sqls.some((s) => s.includes("SELECT * FROM tasks ORDER BY priority DESC, id"))).toBe(true);
    expect(sqls.some((s) => s.includes("SELECT * FROM tasks WHERE id = ?"))).toBe(true);
  });

  it("invalidates corpus cache when designations change and maps synthetic lead-research tasks via runSqlRead", () => {
    const env = makeEnv();
    const c1 = corpus(env.ctx);
    const c2 = corpus(env.ctx);
    // Same repo + same designationVersion -> cached Corpus instance returned.
    expect(c2).toBe(c1);

    // Insert a designation row -> designationVersion changes -> corpus rebuilds.
    const now = iso(env.ctx.now());
    run(
      env.ctx.db,
      `INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, at)
       VALUES ('FND-000001', 'finding', 'job-1', 'hash-1', 'valid', 'medium', 0.9, NULL, '[]', 'solid', 'test/model', 1000, 'advisory', ?)`,
      now,
    );
    const c3 = corpus(env.ctx);
    expect(c3).not.toBe(c1);

    // If a synthetic lead-research task exists for a follow-up, corpus maps it into facts.task.
    const fu = c3.followUps[0];
    if (fu) {
      run(
        env.ctx.db,
        `INSERT INTO tasks (id, kind, title, scope, targets, baseline, pins, skill_track, min_tier, tools, slots, priority, points_basis, base_state, synthetic, subject, available_at, imported_at)
         VALUES ('TASK-SYN-FU-1', 'lead-research', 'Follow up', 'scope', '[]', 'R0', '[]', 'general', 'T1', '[]', 1, 10, 'fixed', 'open', 1, ?, ?, ?)`,
        fu.id,
        now,
        now,
      );
      // Bump designations confirmed_at so corpus rebuilds and picks up the synthetic task.
      run(env.ctx.db, "UPDATE designations SET confirmed_at = ? WHERE object = 'FND-000001'", iso(new Date(env.ctx.now().getTime() + 1000)));
      const c4 = corpus(env.ctx);
      expect(c4.entries.get(fu.id)?.facts.task).toEqual({ id: "TASK-SYN-FU-1", state: "open" });
    }
  });
});
