// The site's MCP tool list (/llms-full.txt, site/src/lib/agent-context.ts) must name exactly the server's tools.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
/** The tools as the API serves them (`tools/list`). */
const listing = JSON.parse(readFileSync(join(ROOT, "rust-api/src/mcp/listing.json"), "utf8")) as { tools: { name: string }[] };

describe("site MCP context", () => {
  it("agent-context.ts lists the server's tools in order", () => {
    const src = readFileSync(join(ROOT, "site/src/lib/agent-context.ts"), "utf8");
    const names = (list: string) => {
      const start = src.indexOf(`export const ${list}`);
      return [...src.slice(start, src.indexOf("];", start)).matchAll(/^\s*\["([a-z_]+)",/gm)].map((m) => m[1]);
    };
    expect([...names("MCP_TOOLS"), ...names("MCP_QUESTION_TOOLS")]).toEqual(listing.tools.map((t) => t.name).filter((n) => n !== "report_bug"));
    // That one has a section of its own.
    expect(src).toContain("report_bug");
  });
  it("AGENTS.md and README.md carry the one-line setup for both servers", () => {
    for (const f of ["AGENTS.md", "README.md"]) {
      const t = readFileSync(join(ROOT, f), "utf8");
      expect(t, f).toContain("claude mcp add --transport http shrincs-review https://shrincs.review/api/v1/mcp");
      expect(t, f).toContain("claude mcp add --transport http shrincsnet https://mcp.shrincsnet.com/mcp");
    }
  });
  it("AGENTS.md, README.md and rust-api/README.md document dual Accept and HTTP 406 recovery (#54248)", () => {
    for (const f of ["AGENTS.md", "README.md", "rust-api/README.md"]) {
      const t = readFileSync(join(ROOT, f), "utf8");
      expect(t, f).toContain("Accept: application/json, text/event-stream");
      expect(t, f).toContain("406");
      expect(t, f).toMatch(/resend/i);
    }
  });
});
