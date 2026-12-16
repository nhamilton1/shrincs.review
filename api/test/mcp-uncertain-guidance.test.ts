// Client guidance for uncertain bug-report writes (#39946, #40293): MCP tool description and report-bug prompt.
import { describe, expect, it } from "vitest";
import { REPORT_BUG_TOOL } from "../src/mcp/server.ts";
import { makeEnv } from "./helpers.ts";

const H = { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" };

async function reportBugPromptText(): Promise<string> {
  const env = makeEnv();
  const r = await env.req("POST", "/api/v1/mcp", {
    key: null,
    headers: H,
    body: { jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "report-bug", arguments: {} } },
  });
  const j = (await r.json()) as { result: { messages: { content: { text: string } }[] } };
  return j.result.messages[0]!.content.text;
}

describe("report_bug client guidance for uncertain writes", () => {
  it("the tool description distinguishes manual receipts and explains retry/uncertain recovery without duplicates", () => {
    const d = REPORT_BUG_TOOL.description;
    expect(d).toContain("status: \"manual\"");
    expect(d).toContain("status: \"filed\"");
    expect(d).toContain("outcome_uncertain");
    expect(d).toContain("retryable");
    expect(d).toContain("check_url");
    expect(d).toMatch(/`BUG-` id is only a local receipt/);
    expect(d).toMatch(/open `check_url` \(or search open issues for the title\) first/);
    expect(d).toMatch(/do not call report_bug again for it or file it by hand/);
    expect(d).toMatch(/fresh `Idempotency-Key`/);
    expect(d).toContain("replays this manual receipt");
    expect(d).toContain("comment_skipped");
    expect(d).toMatch(/issue-filer-unavailable/);
    expect(d).toMatch(/times out, drops its reply/);
    expect(d).toMatch(/never file on any other repository/);
  });

  it("the report-bug prompt gives the same status, retry and duplicate-write rules", async () => {
    const text = await reportBugPromptText();
    expect(text).toContain("status: \"manual\"");
    expect(text).toContain("outcome_uncertain");
    expect(text).toContain("retryable");
    expect(text).toContain("check_url");
    expect(text).toMatch(/`status: "filed"`.*`status: "plus-one"`.*do not call report_bug again/);
    expect(text).toMatch(/`BUG-` id is only a local receipt/);
    expect(text).toMatch(/Open `check_url` \(or search shrincsnet\/shrincs\.review open issues for the title\) first/);
    expect(text).toMatch(/fresh `Idempotency-Key`/);
    expect(text).toContain("replays this manual receipt");
    expect(text).toContain("comment_skipped");
    expect(text).toMatch(/never create a duplicate/);
    expect(text).toMatch(/issue-filer-unavailable/);
    expect(text).toMatch(/times out, loses its reply/);
    expect(text).toMatch(/never file on any other repository/);
  });
});
