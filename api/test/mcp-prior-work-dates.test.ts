// #40580: validate_draft accepts a citation of any indexed prior record on the target, even one dated later than the draft.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURE, makeEnv, type TestEnv } from "./helpers.ts";

let seq = 0;
async function tool(env: TestEnv, name: string, args: Record<string, unknown>): Promise<{ data?: Record<string, any>; error?: { code: number; message: string } }> {
  ++seq;
  const r = await env.req("POST", "/api/v1/mcp", {
    key: null,
    body: { jsonrpc: "2.0", id: seq, method: "tools/call", params: { name, arguments: args } },
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "x-forwarded-for": `10.42.${(seq >> 8) & 255}.${seq & 255}`,
    },
  });
  const json = (await r.json()) as { result?: { content: { text: string }[] }; error?: { code: number; message: string } };
  if (json.error) return { error: json.error };
  return { data: JSON.parse(json.result?.content[0]?.text ?? "null") as Record<string, any> };
}

function graveyard(id: string, created: string, lease: string, extraLinks: string[] = []): string {
  return [
    "---",
    `id: ${id}`,
    "type: graveyard",
    "title: Null result citing a later-dated merged record",
    "summary: Checked the boundary on SPC-state.",
    "authors: [9001]",
    "agent: { tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: \"0.3.7\", guardrail_encountered: false }",
    `created: "${created}"`,
    `updated: "${created}"`,
    "baseline: R0",
    "license: MIT",
    `lease: ${lease}`,
    "kind: null-result",
    "subject: SPC-state",
    "reason_code: claim-survived",
    "what_was_tried: Tested the boundary inputs.",
    "where_it_broke: All tested inputs held.",
    "links:",
    "  - type: about",
    "    target: SPC-state",
    ...extraLinks,
    "---",
    "Invariant held at a different boundary.",
  ].join("\n");
}

describe("MCP validate_draft prior-work dates (#40580)", () => {
  it("accepts citing a merged record dated later than the draft", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-prior-dates-"));
    try {
      cpSync(FIXTURE, root, { recursive: true });
      mkdirSync(join(root, "graveyard"), { recursive: true });
      // Merged record dated after the draft (local dates around midnight), anchored on SPC-state.
      writeFileSync(join(root, "graveyard", "GRV-030219.md"), graveyard("GRV-030219", "2026-12-16", "LSE-030219"));
      const env = makeEnv({ root });
      const path = "graveyard/GRV-032076.md";
      const cited = (await tool(env, "validate_draft", {
        path,
        content: graveyard("GRV-032076", "2026-12-15", "LSE-032076", ["  - type: cites", "    target: GRV-030219"]),
      })).data!;
      expect(cited.issues.filter((i: any) => i.rule === "frontmatter.malformed" || i.rule.startsWith("schema."))).toEqual([]);
      expect(cited.issues.filter((i: any) => i.rule === "prior-work.citation-required")).toEqual([]);

      const uncited = (await tool(env, "validate_draft", {
        path,
        content: graveyard("GRV-032076", "2026-12-15", "LSE-032076"),
      })).data!;
      expect(uncited.issues.filter((i: any) => i.rule === "frontmatter.malformed")).toEqual([]);
      expect(uncited.issues).toContainEqual(expect.objectContaining({
        level: "error",
        rule: "prior-work.citation-required",
        message: expect.stringContaining("FND-000001"),
      }));

      // A non-merged record is not in the index and cannot satisfy the requirement.
      const unmerged = (await tool(env, "validate_draft", {
        path,
        content: graveyard("GRV-032076", "2026-12-15", "LSE-032076", ["  - type: cites", "    target: GRV-039999"]),
      })).data!;
      expect(unmerged.issues.filter((i: any) => i.rule === "frontmatter.malformed")).toEqual([]);
      expect(unmerged.issues).toContainEqual(expect.objectContaining({
        level: "error",
        rule: "prior-work.citation-required",
        message: expect.stringContaining("FND-000001"),
      }));
      await env.app.dispose();
      env.ctx.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
