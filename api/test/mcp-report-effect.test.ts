import { expect, it, vi } from "vitest";
import { BUG_LIMITS, issueTitle } from "../src/bugreport.ts";
import { all, run } from "../src/db.ts";
import { handleMcp, type McpAuth } from "../src/mcp/server.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv, type TestEnv } from "./helpers.ts";

const bug = { title: "Missing task in queue", component: "api", severity: "major", steps: "Read task", expected: "200", actual: "404" };

async function report(ctx: TestEnv["ctx"], auth: McpAuth, args: unknown = bug) {
  const request = new Request("http://localhost/api/v1/mcp", {
    method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
  });
  const response = await handleMcp(ctx, request, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_bug", arguments: args },
  }, auth);
  const rpc = await response.json() as { error?: unknown; result?: { content: [{ text: string }] } };
  return rpc.result ? JSON.parse(rpc.result.content[0].text) as unknown : rpc.error;
}

it("maps preview throws and filing failures to the same invalid params, charging only signed-in calls", async () => {
  const { ctx } = makeEnv();
  const takeWrite = vi.fn();
  const expected = { code: -32602, message: "MCP error -32602: invalid-input: title required" };
  expect(await report(ctx, { person: null, requestId: "preview", takeWrite }, {})).toEqual(expected);
  expect(takeWrite).not.toHaveBeenCalled();
  expect(await report(ctx, { person: 501, requestId: "file", takeWrite }, {})).toEqual(expected);
  expect(takeWrite).toHaveBeenCalledOnce();
  expect(all(ctx.db, "SELECT outcome FROM bug_reports")).toEqual([]);
});

it("checks the write gate before validation and keeps a zero retry delay", async () => {
  const { ctx } = makeEnv();
  const takeWrite = vi.fn(() => { throw new ApiError("rate-limited", "contributor-mutations", 0); });
  expect(await report(ctx, { person: 501, requestId: "limited", takeWrite }, {})).toEqual({
    code: -32000, message: "MCP error -32000: rate-limited: contributor-mutations", data: { retry_after: 0 },
  });
  expect(takeWrite).toHaveBeenCalledOnce();
});

it("allows a duplicate comment at the new-issue cap and rejects a new issue without a pending row", async () => {
  const { ctx } = makeEnv();
  const now = ctx.now().toISOString();
  for (let i = 0; i < BUG_LIMITS.globalPerDay; i++) {
    run(ctx.db, "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, at) VALUES (?,?,?,?,?,?,?,?)",
      `BUG-seed-${i}`, 600 + i, now.slice(0, 10), "api", "minor", `seed ${i}`, "filed", now);
  }
  const issue = { number: 7, url: "issue/7", title: issueTitle(bug), labels: ["bug", "component:api"] };
  const comment = vi.fn(async () => ({ url: "comment/1" }));
  const create = vi.fn(async () => issue);
  ctx.issueFiler = { hasIssuesWrite: async () => true, searchOpenBugs: async () => [issue], create, comment };
  expect(await report(ctx, { person: 501, requestId: "match" })).toMatchObject({ duplicate_of: issue.url, comment_url: "comment/1" });
  expect(await report(ctx, { person: 501, requestId: "new" }, { ...bug, component: "site" })).toEqual({
    code: -32000, message: "MCP error -32000: rate-limited: bug-reports-global-per-day", data: { retry_after: 43200 },
  });
  expect(comment).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(all(ctx.db, "SELECT outcome FROM bug_reports WHERE reporter = 501")).toEqual([{ outcome: "plus-one" }]);
});

it.each(["throw", "reject"])("settles once on a falsey provider %s", async (failure) => {
  const { ctx } = makeEnv();
  const create = vi.fn(() => {
    if (failure === "throw") throw false;
    return Promise.reject(undefined);
  });
  ctx.issueFiler = { hasIssuesWrite: async () => true, searchOpenBugs: async () => [], create, comment: vi.fn() };
  expect(await report(ctx, { person: 501, requestId: "fallback" })).toMatchObject({ filed: false, reason: "issue-filer-unavailable" });
  expect(create).toHaveBeenCalledOnce();
  const reports = all<{ id: string; outcome: string }>(ctx.db, "SELECT id, outcome FROM bug_reports");
  expect(reports).toEqual([{ id: expect.any(String), outcome: "manual" }]);
  expect(all(ctx.db, "SELECT op, object, request_id FROM audit WHERE op LIKE 'report.bug.%'")).toEqual([
    { op: "report.bug.manual", object: reports[0]?.id, request_id: "fallback" },
  ]);
});
