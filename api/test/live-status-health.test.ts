// Health-state truthfulness for GET /api/v1/status/live: components reflect observed queue trouble only.
import { describe, expect, it } from "vitest";
import { run } from "../src/db.ts";
import type { LiveStatus } from "../src/live-status.ts";
import { DAY, MIN, iso } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

type TestEnv = ReturnType<typeof makeEnv>;

function enableAutoReview(env: TestEnv, maxInFlight = 20): void {
  env.ctx.autoReview = {
    functionName: "test-auto-reviewer",
    model: "test",
    invoke: async () => {},
    maxInFlight,
  };
  run(env.ctx.db, "DELETE FROM auto_review_jobs");
}

function at(env: TestEnv, deltaMs: number): string {
  return iso(new Date(env.clock.now().getTime() + deltaMs));
}

function insertJob(
  env: TestEnv,
  id: string,
  state: string,
  updatedAt: string,
  error: string | null = null,
): void {
  const day = iso(env.clock.now()).slice(0, 10);
  const month = day.slice(0, 7);
  run(
    env.ctx.db,
    `INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, reserved_micros, actual_micros, day, month, error, created_at, updated_at)
     VALUES (?, 'finding', 'FND-000001', ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
    id, `hash-${id}`, state, day, month, error, updatedAt, updatedAt,
  );
}

async function readLive(env: TestEnv): Promise<{ status: LiveStatus; raw: string }> {
  env.clock.advance(3_000);
  const res = await env.req("GET", "/api/v1/status/live");
  expect(res.status).toBe(200);
  const raw = await res.text();
  return { status: JSON.parse(raw) as LiveStatus, raw };
}

function componentState(status: LiveStatus, name: string): string | undefined {
  return status.service.components.find((c) => c.name === name)?.state;
}

describe("live status component health", () => {
  it("keeps enabled auto-review ok with a fresh queued job and reports the oldest queued wait", async () => {
    const env = makeEnv();
    enableAutoReview(env);
    env.clock.advance(2 * DAY);
    insertJob(env, "ARJ-queued-fresh", "queued", at(env, -3 * MIN));

    const { status } = await readLive(env);
    expect(componentState(status, "auto-review")).toBe("ok");
    expect(status.queues.auto_review).toMatchObject({
      queued: 1,
      failed: 0,
      oldest_queued_age_minutes: 3,
    });
  });

  it("degrades auto-review on a failed job without leaking the internal error", async () => {
    const env = makeEnv();
    enableAutoReview(env);
    env.clock.advance(2 * DAY);
    insertJob(env, "ARJ-failed", "auto-review-failed", at(env, -4 * MIN), "payload 240000 too large: secret-internal-detail");

    const { status, raw } = await readLive(env);
    expect(componentState(status, "auto-review")).toBe("degraded");
    expect(status.stuck.auto_review.failed_count).toBe(1);
    expect(status.stuck.auto_review.failed_jobs[0]).toMatchObject({
      id: "ARJ-failed",
      error_kind: "payload-too-large",
    });
    expect(raw).not.toContain("secret-internal-detail");
    expect(raw).not.toContain("240000");
  });

  it("degrades auto-review on a stalled dispatched job but not a recently dispatched one", async () => {
    const env = makeEnv();
    enableAutoReview(env);
    env.clock.advance(2 * DAY);
    insertJob(env, "ARJ-dispatched-recent", "dispatched", at(env, -2 * MIN));

    const healthy = await readLive(env);
    expect(componentState(healthy.status, "auto-review")).toBe("ok");
    expect(healthy.status.stuck.auto_review.stalled_dispatched_count).toBe(0);

    insertJob(env, "ARJ-dispatched-stalled", "dispatched", at(env, -11 * MIN));
    const stalled = await readLive(env);
    expect(componentState(stalled.status, "auto-review")).toBe("degraded");
    expect(stalled.status.stuck.auto_review.stalled_dispatched_count).toBe(1);
    expect(stalled.status.stuck.auto_review.failed_jobs.map((j) => `${j.id}:${j.error_kind}`)).toContain(
      "ARJ-dispatched-stalled:stalled-in-flight",
    );
  });

  it("degrades auto-review when the oldest queued job waits past the stall window, then recovers after it is dequeued", async () => {
    const env = makeEnv();
    enableAutoReview(env);
    env.clock.advance(2 * DAY);
    insertJob(env, "ARJ-queued-old", "queued", at(env, -11 * MIN));

    const stalled = await readLive(env);
    expect(componentState(stalled.status, "auto-review")).toBe("degraded");
    expect(stalled.status.queues.auto_review.oldest_queued_age_minutes).toBe(11);

    run(env.ctx.db, "UPDATE auto_review_jobs SET state = 'done', updated_at = ? WHERE id = 'ARJ-queued-old'", iso(env.clock.now()));
    const recovered = await readLive(env);
    expect(componentState(recovered.status, "auto-review")).toBe("ok");
    expect(recovered.status.queues.auto_review).toMatchObject({
      queued: 0,
      done: 1,
      oldest_queued_age_minutes: null,
    });
  });

  it("keeps disabled auto-review paused and does not turn contributor failing PRs into platform component degradation", async () => {
    const env = makeEnv();
    env.clock.advance(2 * DAY);
    run(
      env.ctx.db,
      "INSERT INTO prs (pr, author, state, failing_since, lease, updated_at) VALUES (501, 71, 'open', ?, NULL, ?)",
      at(env, -30 * MIN),
      at(env, -5 * MIN),
    );

    const { status } = await readLive(env);
    expect(componentState(status, "auto-review")).toBe("paused");
    expect(status.queues.prs.open_failing).toBe(1);
    expect(status.service.components).toEqual([
      { name: "task-api", state: "ok" },
      { name: "leasing", state: "ok" },
      { name: "content-sync", state: "ok" },
      { name: "auto-review", state: "paused" },
    ]);
  });
});
