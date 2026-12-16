// MCP draft parity fixes (Dec 16): real draft_question/ask_question candidate targets (#40977), validate_draft
// link-type parity (#40154), branch/task binding context for generated tasks (#39282), and graveyard `task:` schema
// acceptance (#40284).
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { POLICY, FIXTURE, makeEnv, type TestEnv } from "./helpers.ts";

let seq = 0;
async function tool(env: TestEnv, name: string, args: Record<string, unknown>): Promise<{ data?: Record<string, any>; error?: { code: number; message: string } }> {
  ++seq;
  const r = await env.req("POST", "/api/v1/mcp", {
    key: null,
    body: { jsonrpc: "2.0", id: seq, method: "tools/call", params: { name, arguments: args } },
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "x-forwarded-for": `10.41.${(seq >> 8) & 255}.${seq & 255}`,
    },
  });
  const json = (await r.json()) as { result?: { content: { text: string }[] }; error?: { code: number; message: string } };
  if (json.error) return { error: json.error };
  return { data: JSON.parse(json.result?.content[0]?.text ?? "null") as Record<string, any> };
}

const FINDING_HEADER = [
  "---",
  "id: FND-099901",
  "type: finding",
  "title: Example finding title",
  "summary: Short summary of the issue.",
  "authors: [9001]",
  "agent: { tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: \"0.3.9\", guardrail_encountered: false }",
  "created: \"2026-12-14\"",
  "updated: \"2026-12-14\"",
  "license: MIT",
  "finding_type: docs",
  "claim: Under a specific input, the specification text disagrees with the code.",
  "targets: [SPC-example]",
  "baseline: R0",
  "claimed_severity: informational",
  "severity_argument: Clarity discrepancy only.",
  "assumptions: [none]",
  "evidence: Reading of the spec.",
  "finder_confidence: 0.8",
  "prior_art: Checked prior records.",
  "task: TASK-000001",
  "lease: LSE-000001",
];

const PLAIN_BODY = [
  "## What the text says",
  "Section three of the specification states that the signing helper rejects every empty context buffer and returns an explicit error code to the caller before computing any hash digest.",
  "## The issue",
  "In the reference script, the helper accepts an empty context buffer without raising an error and proceeds straight into the hash loop, producing a signature that differs from the documented rule.",
  "## Does it matter",
  "Implementers reading only the text will reject signatures that the reference script accepts, causing avoidable interoperability failures across independent verifiers.",
  "## What would fix it",
  "Align the specification wording and the reference script so both enforce the exact same rule for empty context inputs.",
  "## Words I introduce",
  "None.",
];

function findingDraft(linkLine: string, firstSection = PLAIN_BODY[1], extraHeader: string[] = []): string {
  return [
    ...FINDING_HEADER,
    ...extraHeader,
    "links:",
    `  - ${linkLine}`,
    "---",
    "",
    PLAIN_BODY[0],
    firstSection,
    ...PLAIN_BODY.slice(2),
  ].join("\n");
}

function graveyardDraft(extraLines: string[] = [], subject = "SPC-example"): string {
  return [
    "---",
    "id: GRV-030747",
    "type: graveyard",
    "title: Null result for generated task",
    "summary: Checked the boundary and confirmed the invariant holds.",
    "authors: [9001]",
    "agent: { tool: fixture-agent, model: acme/model-1, autonomy: supervised, operator_reviewed: true, protocol_version: \"0.3.9\", guardrail_encountered: false }",
    "created: \"2026-12-15\"",
    "updated: \"2026-12-15\"",
    "baseline: R0",
    "license: MIT",
    "lease: LSE-053687",
    "kind: null-result",
    `subject: ${subject}`,
    "reason_code: claim-survived",
    "what_was_tried: Tested the boundary inputs against the specification rule.",
    "where_it_broke: All tested inputs satisfied the invariant.",
    ...extraLines,
    "links:",
    "  - type: about",
    `    target: ${subject}`,
    "---",
    "Checked the invariant; it holds.",
  ].join("\n");
}

describe("MCP draft parity fixes", () => {
  it("draft_question and unsigned ask_question return real candidate_targets from search results (#40977)", async () => {
    const env = makeEnv({ root: FIXTURE });
    const text = "Counter rollback after backup restore allows one-time key reuse";
    const draft = (await tool(env, "draft_question", { text })).data!;
    expect(Array.isArray(draft.candidate_targets)).toBe(true);
    expect(draft.candidate_targets.length).toBeGreaterThan(0);
    expect(draft.candidate_targets.some((x: any) => x.id === "FND-000001")).toBe(true);

    const anon = (await tool(env, "ask_question", { title: text, question: text })).data!;
    expect(anon.submitted).toBe(false);
    expect(Array.isArray(anon.candidate_targets)).toBe(true);
    expect(anon.candidate_targets.some((x: any) => x.id === "FND-000001")).toBe(true);
  });

  it("validate_draft rejects disallowed link types, accepts allowed ones, and keeps same-PR unknown targets as flags (#40154)", async () => {
    const env = makeEnv({ root: FIXTURE });
    const path = "findings/FND-099901/finding.md";

    const bad = (await tool(env, "validate_draft", { path, content: findingDraft("type: refines\n    target: GRV-099901") })).data!;
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i: any) => i.level === "error" && i.rule === "link.type-mismatch" && i.message.includes("finding → graveyard"))).toBe(true);

    const good = (await tool(env, "validate_draft", { path, content: findingDraft("type: cites\n    target: GRV-099901") })).data!;
    expect(good.ok).toBe(true);
    expect(good.issues.some((i: any) => i.level === "error" && i.rule.startsWith("link.type"))).toBe(false);
    const unknown = good.issues.find((i: any) => i.rule === "link.unknown-target");
    expect(unknown).toMatchObject({ level: "flag" });
  });

  it("validate_draft rejects over-limit plain sections (#40154)", async () => {
    const env = makeEnv({ root: FIXTURE });
    const path = "findings/FND-099901/finding.md";
    const r = (await tool(env, "validate_draft", { path, content: findingDraft("type: about\n    target: SPC-example", `word ${"word ".repeat(300)}`) })).data!;
    expect(r.ok).toBe(false);
    expect(r.issues.some((i: any) => i.level === "error" && i.rule === "finding.plain-length")).toBe(true);
  });

  it("validate_draft checks graveyard.task-required and task binding when branch or task context is supplied (#39282)", async () => {
    const env = makeEnv({ root: FIXTURE });
    const path = "graveyard/GRV-030747.md";

    const missingContent = graveyardDraft();
    const byTask = (await tool(env, "validate_draft", { path, content: missingContent, task: "TASK-910045" })).data!;
    expect(byTask.ok).toBe(false);
    expect(byTask.issues.some((i: any) => i.level === "error" && i.rule === "graveyard.task-required")).toBe(true);

    const byBranch = (await tool(env, "validate_draft", { path, content: missingContent, branch: "t/TASK-910045/052773" })).data!;
    expect(byBranch.ok).toBe(false);
    expect(byBranch.issues.some((i: any) => i.level === "error" && i.rule === "graveyard.task-required")).toBe(true);

    const matched = (await tool(env, "validate_draft", { path, content: graveyardDraft(["task: TASK-910045"]), branch: "t/TASK-910045/052773" })).data!;
    expect(matched.ok).toBe(true);
    expect(matched.issues.some((i: any) => i.rule === "graveyard.task-required" || i.rule === "record.task-mismatch")).toBe(false);

    const mismatched = (await tool(env, "validate_draft", { path, content: graveyardDraft(["task: TASK-910999"]), task: "TASK-910045" })).data!;
    expect(mismatched.ok).toBe(false);
    expect(mismatched.issues.some((i: any) => i.level === "error" && i.rule === "graveyard.task-required")).toBe(true);

    const nonGenerated = (await tool(env, "validate_draft", { path, content: missingContent, task: "TASK-000123" })).data!;
    expect(nonGenerated.issues.some((i: any) => i.rule === "graveyard.task-required")).toBe(false);

    const badBranch = await tool(env, "validate_draft", { path, content: missingContent, branch: "not-a-branch" });
    expect(badBranch.error?.code).toBe(-32602);
  });

  it("validate_draft accepts front-matter task on graveyard records without schema.unknown-field (#40284)", async () => {
    const env = makeEnv({ root: FIXTURE });
    const r = (await tool(env, "validate_draft", { path: "graveyard/GRV-030747.md", content: graveyardDraft(["task: TASK-044612"]) })).data!;
    expect(r.issues.some((i: any) => i.rule === "schema.unknown-field" && i.message.includes("task:"))).toBe(false);
    expect(r.ok).toBe(true);
  });
});

describe("MCP draft parity: task-bound follow-up min/max (#41381)", () => {
  const root = mkdtempSync(join(tmpdir(), "shrincs-mcp-followup-"));
  cpSync(FIXTURE, root, { recursive: true });
  const seed = readFileSync(join(FIXTURE, "tasks", "TASK-000001.md"), "utf8")
    .replace("id: TASK-000001", "id: TASK-046016\nfollow_up_min: 2\nfollow_up_max: 2");
  writeFileSync(join(root, "tasks", "TASK-046016.md"), seed);
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const entry = (n: number) => `  - {title: Follow-up ${n}, question: Does boundary case ${n} hold?, why: Distinct property., targets: [SPC-example]}`;
  const followUps = (n: number) => ["follow_ups:", ...Array.from({ length: n }, (_, i) => entry(i + 1))];
  const draftPath = "findings/FND-099901/finding.md";
  const findingWith = (n: number) => findingDraft("type: about\n    target: SPC-example", PLAIN_BODY[1], followUps(n))
    .replace("task: TASK-000001", "task: TASK-046016");

  it("reports follow-up.min and follow-up.max for a finding answering a bounded task", async () => {
    const env = makeEnv({ root, policy: structuredClone(POLICY) });
    const none = (await tool(env, "validate_draft", { path: draftPath, content: findingWith(0) })).data!;
    expect(none.ok).toBe(false);
    expect(none.issues).toContainEqual(expect.objectContaining({ level: "error", rule: "follow-up.min" }));
    expect(none.issues.find((i: any) => i.rule === "follow-up.min").message).toContain("TASK-046016");

    const tooMany = (await tool(env, "validate_draft", { path: draftPath, content: findingWith(3) })).data!;
    expect(tooMany.ok).toBe(false);
    expect(tooMany.issues).toContainEqual(expect.objectContaining({ level: "error", rule: "follow-up.max" }));

    const exact = (await tool(env, "validate_draft", { path: draftPath, content: findingWith(2) })).data!;
    expect(exact.ok).toBe(true);
    expect(exact.issues.some((i: any) => i.rule === "follow-up.min" || i.rule === "follow-up.max")).toBe(false);
    await env.app.dispose();
    env.ctx.db.close();
  });

  it("applies the same rule to graveyard task/subject and keeps duplicate/out-of-scope minimum exemption", async () => {
    const env = makeEnv({ root, policy: structuredClone(POLICY) });
    const path = "graveyard/GRV-030747.md";
    const missing = (await tool(env, "validate_draft", { path, content: graveyardDraft([], "TASK-046016") })).data!;
    expect(missing.ok).toBe(false);
    expect(missing.issues).toContainEqual(expect.objectContaining({ level: "error", rule: "follow-up.min" }));

    const byTask = (await tool(env, "validate_draft", { path, content: graveyardDraft(["task: TASK-046016"]) })).data!;
    expect(byTask.issues).toContainEqual(expect.objectContaining({ level: "error", rule: "follow-up.min" }));

    const duplicate = (await tool(env, "validate_draft", {
      path,
      content: graveyardDraft([], "TASK-046016").replace("reason_code: claim-survived", "reason_code: duplicate"),
    })).data!;
    expect(duplicate.issues.some((i: any) => i.rule === "follow-up.min")).toBe(false);
    await env.app.dispose();
    env.ctx.db.close();
  });
});
