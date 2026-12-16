// #46232: the claimability preflight must report missing track/tool capability for anonymous and signed-in callers
// without changing lease eligibility. Anonymous callers start from the always-eligible general track and no tools.
import { describe, expect, it } from "vitest";
import { run } from "../src/db.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

const MCP_HEADERS = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  "mcp-protocol-version": "2025-06-18",
};

function seedOpenTask(env: TestEnv, id: string, opts: { track?: string; tools?: string[] } = {}): void {
  const now = env.clock.now().toISOString();
  run(
    env.ctx.db,
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, available_at, imported_at, backlog)
     VALUES (?, 'lead-research', ?, ?, 1, '["SPC-test"]', 'R0', '[]', ?, 'T1', ?, 1, 0, 50, 'by-outcome', 'One finding or graveyard record', 'open', 0, ?, ?, 0)`,
    id,
    `Verify preflight capability task ${id}`,
    `Verify capability preflight for ${id}`,
    opts.track ?? "general",
    JSON.stringify(opts.tools ?? []),
    now,
    now,
  );
}

function seedCapabilityTasks(env: TestEnv): void {
  run(env.ctx.db, `DELETE FROM tasks WHERE id != 'unsolicited-finding'`);
  seedOpenTask(env, "TASK-951001", { track: "cryptography" });
  seedOpenTask(env, "TASK-951002");
  seedOpenTask(env, "TASK-951003", { tools: ["python"] });
}

async function preflight(env: TestEnv, task: string, query = "", token?: string): Promise<Record<string, any>> {
  const suffix = query ? `?${query}` : "";
  const res = await env.req("GET", `/api/v1/tasks/${task}/claimability${suffix}`, { token });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, any>;
}

async function mcpCheck(env: TestEnv, task: string, token?: string): Promise<Record<string, any>> {
  const headers: Record<string, string> = { ...MCP_HEADERS };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await env.req("POST", "/api/v1/mcp", {
    key: null,
    headers,
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check_task_claim", arguments: { task_id: task } } },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { content: { text: string }[] } };
  return JSON.parse(body.result.content[0]!.text) as Record<string, any>;
}

describe("#46232 claimability preflight capability truthfulness", () => {
  it("reports missing track/tools to anonymous callers and honors explicit tracks", async () => {
    const env = makeEnv();
    seedCapabilityTasks(env);

    const anon = await preflight(env, "TASK-951001");
    expect(anon.availability).toBe("available");
    expect(anon.requirements.skill_track).toBe("cryptography");
    expect(anon.claimable).toBe(false);
    expect(anon.needs_profile_override).toBe(true);
    expect(anon.reservable_in_browser).toBe(true);
    expect(anon.reasons).toContain("track");
    expect((anon.alternatives ?? []).map((alt: any) => alt.id)).toEqual(["TASK-951002"]);

    const explicitCrypto = await preflight(env, "TASK-951001", "tracks=cryptography");
    expect(explicitCrypto.claimable).toBe(true);
    expect(explicitCrypto.needs_profile_override).toBe(false);
    expect(explicitCrypto.reasons).toEqual([]);

    const explicitGeneral = await preflight(env, "TASK-951001", "tracks=general");
    expect(explicitGeneral.claimable).toBe(false);
    expect(explicitGeneral.needs_profile_override).toBe(false);
    expect(explicitGeneral.reservable_in_browser).toBe(false);
    expect(explicitGeneral.reasons).toContain("track");

    const general = await preflight(env, "TASK-951002");
    expect(general.claimable).toBe(true);
    expect(general.needs_profile_override).toBe(false);
    expect(general.reasons).toEqual([]);

    const withTools = await preflight(env, "TASK-951003");
    expect(withTools.claimable).toBe(false);
    expect(withTools.needs_profile_override).toBe(true);
    expect(withTools.reasons).toContain("tools");
  });

  it("reports the stored-profile track gap to a signed-in caller and keeps claim eligibility unchanged", async () => {
    const env = makeEnv();
    seedCapabilityTasks(env);
    const token = await env.signIn(9_510_001, "preflight-track");
    const profile = await env.req("PUT", "/api/v1/me/profile", {
      token,
      body: { capability: { tracks: ["general"], tools: [] } },
    });
    expect(profile.status).toBe(200);

    const auth = await preflight(env, "TASK-951001", "", token);
    expect(auth.caller_standing.authenticated).toBe(true);
    expect(auth.claimable).toBe(false);
    expect(auth.needs_profile_override).toBe(true);
    expect(auth.reservable_in_browser).toBe(true);
    expect(auth.reasons).toContain("track");
    expect((auth.alternatives ?? []).map((alt: any) => alt.id)).toEqual(["TASK-951002"]);

    const mcp = await mcpCheck(env, "TASK-951001", token);
    expect(mcp.claimable).toBe(false);
    expect(mcp.needs_profile_override).toBe(true);
    expect(mcp.reasons).toContain("track");

    const override = await preflight(env, "TASK-951001", "tracks=cryptography", token);
    expect(override.claimable).toBe(true);
    expect(override.needs_profile_override).toBe(false);
    expect(override.reasons).toEqual([]);

    const claim = await env.req("POST", "/api/v1/leases/claim", {
      token,
      body: { task: "TASK-951001", agent: AGENT, include_alternatives: true },
    });
    expect(claim.status).toBe(403);
    const claimBody = (await claim.json()) as Record<string, any>;
    expect(claimBody).toMatchObject({ error: "not-eligible", reason: "track" });
    expect((claimBody.alternatives ?? []).map((alt: any) => alt.id)).toEqual(["TASK-951002"]);
  });
});
