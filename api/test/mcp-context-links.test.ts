// MCP context_pack shows how each prior record links to a requested node, alongside its displayed targets (#32409).
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo } from "@shrincs/checker";
import { importRepo } from "../src/tasks.ts";
import { makeEnv } from "./helpers.ts";

const CONTENT_FIXTURE = resolve(import.meta.dirname, "..", "..", "tests", "fixtures", "content");
const H = { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" };

async function contextPack(env: ReturnType<typeof makeEnv>, args: Record<string, unknown>) {
  const res = await env.req("POST", "/api/v1/mcp", {
    key: null,
    headers: H,
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context_pack", arguments: args } },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { content: { text: string }[] } };
  return JSON.parse(body.result.content[0]!.text) as Record<string, { items: Record<string, unknown>[] }>;
}

describe("MCP context_pack prior relation", () => {
  it("reports distinct source link types to the requested node without replacing displayed targets", async () => {
    const repo = structuredClone(loadRepo(CONTENT_FIXTURE));
    const f2 = repo.findings.find((f) => f.finding.data.id === "FND-000002")!;
    f2.finding.data.targets = ["CON-merkle-tree"];
    f2.finding.data.links = [
      { type: "about", target: "SPC-shrincs-overview" },
      { type: "cites", target: "SPC-shrincs-overview" },
    ];
    const g1 = repo.graveyard.find((g) => g.data.id === "GRV-000001")!;
    g1.data.links = [{ type: "cites", target: "SPC-shrincs-overview" }];

    const env = makeEnv({ root: CONTENT_FIXTURE });
    importRepo(env.ctx, "imp-context-links", "system:import", repo);

    const pack = await contextPack(env, { target: "SPC-shrincs-overview", per_section: 15 });
    const finding = pack.prior_findings?.items.find((x) => x.id === "FND-000002");
    expect(finding?.targets).toEqual(["CON-merkle-tree"]);
    expect(finding?.link_types_to_target).toEqual(["about", "cites"]);
    const nullResult = pack.null_results?.items.find((x) => x.id === "GRV-000001");
    expect(nullResult?.link_types_to_target).toEqual(["cites"]);

    const statePack = await contextPack(env, { target: "SPC-state-management", per_section: 15 });
    const direct = statePack.prior_findings?.items.find((x) => x.id === "FND-000001");
    expect(direct?.targets).toContain("SPC-state-management");
    expect(direct?.link_types_to_target).toEqual(["about"]);

    const questionOnly = await contextPack(env, { question: "restored signer state reuse", per_section: 5 });
    for (const section of Object.values(questionOnly)) {
      if (!Array.isArray(section?.items)) continue;
      for (const item of section.items) expect(item).not.toHaveProperty("link_types_to_target");
    }
  });
});
