// Recheck regressions for api/src/leases.ts: profile-less heartbeat rates (#40971) and trusted template packet safety.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { leaseRow, workPacket } from "../src/leases.ts";
import { requirePerson, throughput } from "../src/people.ts";
import { AGENT, LEGACY_POLICY, MIN, makeEnv } from "./helpers.ts";

const PROFILE = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };

describe("profile-less heartbeat rates (#40971)", () => {
  it.each([
    ["T4", 9_870_001, 60],
    ["T5", 9_870_002, 30],
    ["M", 9_870_003, 30],
  ] as const)("%s honors tier heartbeat_min_interval_seconds with no throughput profile", async (tier, id, expectedSeconds) => {
    const env = makeEnv({ policy: structuredClone(LEGACY_POLICY) });
    const login = `profileless-${tier.toLowerCase()}`;
    const token = await env.signIn(id, login);
    expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
    if (tier === "M") {
      env.ctx.governance.maintainers.push({ id, login, since: "2026-12-01", reason: "test", granted_by: "test" });
    } else {
      env.ctx.db.prepare("UPDATE people SET tier = ?, tier_inputs = ? WHERE id = ?")
        .run(tier, JSON.stringify({ reversal_last_30d: true }), id);
    }

    const th = throughput(env.ctx, requirePerson(env.ctx, id));
    expect(th.profile).toBeNull();
    expect(th.limits.heartbeat_min_interval_seconds).toBe(expectedSeconds);
    expect(th.limits.heartbeat_min_interval_seconds!).toBeLessThan(LEGACY_POLICY.leases.heartbeat_min_interval_minutes * MIN / 1000);

    const claimed = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000001" } });
    expect(claimed.status).toBe(200);
    const lease = ((await claimed.json()) as any).lease as { id: string };
    expect((await env.req("POST", `/api/v1/leases/${lease.id}/heartbeat`, { token, body: { seq: 1 } })).status).toBe(200);

    // The tier default shortens the gap; the base 5-minute lease interval is not applied to a profile-less T4/T5/M.
    env.clock.advance(expectedSeconds * 1000 + 1000);
    const allowed = await env.req("POST", `/api/v1/leases/${lease.id}/heartbeat`, { token, body: { seq: 2 } });
    expect(allowed.status).toBe(200);

    const tooSoon = await env.req("POST", `/api/v1/leases/${lease.id}/heartbeat`, { token, body: { seq: 3 } });
    expect(tooSoon.status).toBe(429);
    expect(Number(tooSoon.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("work packet template safety", () => {
  it("keeps raw trusted template text unrendered and rejects a kind that escapes protocol/templates", async () => {
    const env = makeEnv({ policy: structuredClone(LEGACY_POLICY) });
    const token = await env.signIn(9_870_010, "template-safety");
    expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
    const claimed = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000001" } });
    expect(claimed.status).toBe(200);
    const lease = ((await claimed.json()) as any).lease as { id: string };

    const root = mkdtempSync(join(tmpdir(), "shrincs-recheck-template-"));
    try {
      mkdirSync(join(root, "protocol", "templates"), { recursive: true });
      const text = [
        "# Task template: area-review",
        "Template version: 0.3.9 (protocol 0.3.9).",
        "Task: {{task_id}} — {{title}}",
        "",
      ].join("\n");
      writeFileSync(join(root, "protocol", "templates", "area-review.md"), text);
      writeFileSync(join(root, "outside.md"), "OUTSIDE-SECRET");
      env.ctx.repoRoot = root;

      const packet = workPacket(env.ctx, leaseRow(env.ctx, lease.id)!);
      const task = packet.task as Record<string, unknown>;
      expect(task.template).toBe("protocol/templates/area-review.md");
      expect(task.template_text).toBe(text);
      expect(task.template_text).toContain("{{task_id}}");
      expect(task.template_omitted).toBeUndefined();

      env.ctx.db.prepare("UPDATE tasks SET kind = '../outside' WHERE id = 'TASK-000001'").run();
      const escaped = workPacket(env.ctx, leaseRow(env.ctx, lease.id)!);
      const escapedTask = escaped.task as Record<string, unknown>;
      expect(escapedTask.template_omitted).toBe("missing");
      expect(escapedTask.template_text).toBeUndefined();
      expect(JSON.stringify(escaped)).not.toContain("OUTSIDE-SECRET");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
