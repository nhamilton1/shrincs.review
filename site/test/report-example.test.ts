// The generated report_bug example in /llms.txt and /llms-full.txt, and the copy-pasteable template, must follow
// the Task API's direct-claim contract: POST /api/v1/leases/claim with `task` and `agent` for a named non-review
// task, expecting HTTP 200 with an active lease (#56604).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const CLAIM_ROUTE = "POST /api/v1/leases/claim";
const FIXTURE_CONTENT = join(ROOT, "tests/fixtures/content");
const FIXTURE_SNAPSHOT = join(ROOT, "tests/fixtures/api-snapshot.json");


interface ReportExample {
  title: string;
  steps: string;
  expected: string;
  endpoint: string;
  task_id?: string;
}

function taskKind(taskId: string): string {
  const src = readFileSync(join(ROOT, "tasks", `${taskId}.md`), "utf8");
  const match = src.match(/^kind:\s*"([^"]+)"\s*$/m);
  if (!match) throw new Error(`kind not found for ${taskId}`);
  return match[1]!;
}

function reviewKinds(): string[] {
  const policy = readFileSync(join(ROOT, "policy/leases.yaml"), "utf8");
  const match = policy.match(/^review_kinds:\s*\[([^\]]*)\]\s*$/m);
  if (!match) throw new Error("leases.review_kinds not found");
  return match[1]!.split(",").map((kind) => kind.trim()).filter(Boolean);
}

function extractJsonObject(text: string, start: number): { value: unknown; raw: string } {
  if (text[start] !== "{") throw new Error(`expected { at ${start}`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { value: JSON.parse(text.slice(start, i + 1)) as unknown, raw: text.slice(start, i + 1) };
    }
  }
  throw new Error("unterminated JSON object");
}

function agentContextExample(): ReportExample {
  const script = `
    const m = await import("./site/src/lib/agent-context.ts");
    process.stdout.write(JSON.stringify(m.reportingBugs()));
  `;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CONTENT_ROOT: FIXTURE_CONTENT,
    API_SNAPSHOT: FIXTURE_SNAPSHOT,
    SITE_ORIGIN: "https://shrincs.review",
  };
  delete env.SHRINCS_PRELOADED_REPO_JSON;
  const run = spawnSync("bun", ["-e", script], { cwd: ROOT, env, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  expect(run.status, run.stderr).toBe(0);
  const lines = JSON.parse(run.stdout) as string[];
  const rest = lines.find((l) => l.startsWith("- REST: curl"));
  if (!rest) throw new Error("Reporting bugs REST curl example not found");
  const match = rest.match(/-d '([^']+)'/);
  if (!match) throw new Error("Reporting bugs REST curl body not found");
  return JSON.parse(match[1]!) as ReportExample;
}

function listingExample(): ReportExample {
  const listing = JSON.parse(readFileSync(join(ROOT, "rust-api/src/mcp/listing.json"), "utf8")) as {
    tools?: { name?: string; description?: string }[];
  };
  const tool = listing.tools?.find((t) => t.name === "report_bug");
  if (!tool?.description) throw new Error("report_bug tool description not found");
  const marker = tool.description.lastIndexOf("Example: ");
  if (marker < 0) throw new Error("report_bug example not found");
  const start = tool.description.indexOf("{", marker);
  if (start < 0) throw new Error("report_bug example JSON not found");
  const value = extractJsonObject(tool.description, start).value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("report_bug example must be a JSON object");
  return value as ReportExample;
}

function templateExample(): ReportExample {
  const src = readFileSync(join(ROOT, "docs/templates/platform-report-draft.md"), "utf8");
  const start = src.indexOf("### 1. Platform bug report");
  if (start < 0) throw new Error("platform report template not found");
  const block = src.slice(start).match(/```json\n([\s\S]*?)\n```/);
  if (!block) throw new Error("platform report template JSON block not found");
  return JSON.parse(block[1]!) as ReportExample;
}

function claimBody(example: ReportExample): Record<string, unknown> {
  const at = example.steps.indexOf(CLAIM_ROUTE);
  if (at < 0) throw new Error(`steps must show the ${CLAIM_ROUTE} request`);
  const start = example.steps.indexOf("{", at);
  if (start < 0) throw new Error(`steps must show the JSON claim body after ${CLAIM_ROUTE}`);
  const value = extractJsonObject(example.steps, start).value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("claim body must be a JSON object");
  return value as Record<string, unknown>;
}

interface Source {
  name: string;
  load: () => ReportExample;
  exactEndpoint: boolean;
  strictHttpStart: boolean;
}

const sources: Source[] = [
  { name: "MCP listing report_bug example", load: listingExample, exactEndpoint: true, strictHttpStart: true },
  { name: "generated agent context example", load: agentContextExample, exactEndpoint: true, strictHttpStart: true },
  { name: "platform report template", load: templateExample, exactEndpoint: false, strictHttpStart: false },
];

// Keep the example checks tied to the Task API route and protocol claim contract they illustrate.
describe("report_bug claim example contract (#56604)", () => {
  it("uses the route registered by the Task API", () => {
    const writes = readFileSync(join(ROOT, "rust-api/src/http_lease_writes.rs"), "utf8");
    expect(writes).toContain(`mutation("POST", "/api/v1/leases/claim", Contributor, claim)`);
  });

  it("matches protocol 5.3 b's direct-claim contract", () => {
    const proto = readFileSync(join(ROOT, "protocol/protocol.txt"), "utf8");
    expect(proto).toMatch(/HTTP 200 with lease\.state === "active"/);
    expect(proto).toMatch(/POST \/leases\/claim \{"task":"TASK-nnnnnn"/);
    expect(proto).toMatch(/Review tasks can never\s+be claimed or reserved by ID/);
  });

  it.each(sources)("$name parses and reports the direct-claim route", (source) => {
    const example = source.load();
    expect(example.title).toEqual(expect.any(String));
    expect(example.steps).toEqual(expect.any(String));
    expect(example.expected).toEqual(expect.any(String));
    if (source.exactEndpoint) expect(example.endpoint).toBe(CLAIM_ROUTE);
    else expect(example.endpoint).toMatch(/^POST \/api\/v1\/\.\.\.$/);
  });

  it.each(sources)("$name claims a named non-review task", (source) => {
    const example = source.load();
    expect(example.task_id).toMatch(/^TASK-\d{6,}$/);
    const kind = taskKind(example.task_id!);
    expect(reviewKinds()).not.toContain(kind);
    expect(kind).not.toMatch(/review/);
  });

  it.each(sources)("$name sends task and a valid agent declaration, not task_id, in the claim request", (source) => {
    const example = source.load();
    const body = claimBody(example);
    expect(body.task).toEqual(expect.any(String));
    expect(body.task).not.toBe("");
    if (example.task_id) expect(body.task).toBe(example.task_id);
    expect(body.agent).toEqual(expect.any(Object));
    const agent = body.agent as Record<string, unknown>;
    expect(agent.tool).toEqual(expect.any(String));
    expect((agent.tool as string).length).toBeGreaterThan(0);
    expect((agent.tool as string).length).toBeLessThanOrEqual(100);
    expect(agent.model).toEqual(expect.any(String));
    expect((agent.model as string).length).toBeGreaterThan(0);
    expect((agent.model as string).length).toBeLessThanOrEqual(100);
    expect(["autopilot", "supervised", "manual"]).toContain(agent.autonomy);
    expect(typeof agent.operator_reviewed).toBe("boolean");
    expect(agent.protocol_version).toEqual(expect.any(String));
    expect((agent.protocol_version as string).length).toBeGreaterThan(0);
    expect(body).not.toHaveProperty("task_id");
  });

  it.each(sources)("$name expects HTTP 200 with an active lease", (source) => {
    const example = source.load();
    if (source.strictHttpStart) expect(example.expected).toMatch(/^\s*200\b/);
    expect(example.expected).toMatch(/HTTP 200|\b200\b/);
    expect(example.expected).toMatch(/active lease/i);
  });

  it.each(sources)("$name does not show the old review-kind next_task or HTTP 201 claim example", (source) => {
    const example = source.load();
    expect(example.title).not.toMatch(/\bfor review tasks?\b/i);
    expect(example.steps).not.toContain("next_task kind=review");
    expect(example.expected).not.toMatch(/^\s*201\b/);
  });
});
