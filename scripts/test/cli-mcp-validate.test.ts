// Regression tests for bin/api mcp-validate (issues 42605 and 48540):
// the record's repository-relative path and content are read from REPO_PATH/FILE,
// and a recognised git PR branch is passed when validate_draft supports branch
// (or its task id when only task context is supported).
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const BIN = join(ROOT, "bin", "api");

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempRepo(branch: string): string {
  const dir = mkdtempSync(join(tmpdir(), "shrincs-cli-api-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: dir });
  mkdirSync(join(dir, "graveyard"), { recursive: true });
  return dir;
}

interface RpcRequest {
  method: string;
  args?: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}

interface MockOptions {
  listResponse?: string;
  callResponse?: string;
}

async function mockMcp(
  expectedProperties: Record<string, unknown>,
  options: MockOptions = {},
): Promise<{ url: string; requests: RpcRequest[] }> {
  const requests: RpcRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw) as { id: number; method: string; params?: { arguments?: Record<string, unknown> } };
    requests.push({ method: rpc.method, args: rpc.params?.arguments, headers: req.headers });
    if (rpc.method === "tools/list" && options.listResponse !== undefined) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(options.listResponse);
      return;
    }
    if (rpc.method === "tools/call" && options.callResponse !== undefined) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(options.callResponse);
      return;
    }
    const result = rpc.method === "tools/list"
      ? { tools: [{ name: "validate_draft", inputSchema: { type: "object", properties: expectedProperties } }] }
      : {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              path: rpc.params?.arguments?.path,
              branch: rpc.params?.arguments?.branch,
              task: rpc.params?.arguments?.task,
              issues: [],
            }),
          }],
        };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server has no port");
  return { url: `http://127.0.0.1:${address.port}/api/v1`, requests };
}

function runCli(args: string[], apiBase: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(BIN, args, {
      cwd: ROOT,
      env: { ...process.env, SHRINCS_API_BASE: apiBase, API_BASE: "" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

const record = "---\nid: GRV-033015\ntype: graveyard\n---\nBody.\n";

describe("bin/api mcp-validate", () => {
  it("sends the repo-relative record path and content and passes the detected PR branch (#42605, #48540)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    const file = join(repo, "graveyard", "GRV-033015.md");
    writeFileSync(file, record);
    const { url, requests } = await mockMcp({
      path: { type: "string" },
      content: { type: "string" },
      branch: { type: "string" },
      task: { type: "string" },
    });

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, path: "graveyard/GRV-033015.md", branch: "t/TASK-910045/052773" });

    expect(requests.map((x) => x.method)).toEqual(["tools/list", "tools/call"]);
    const call = requests.find((x) => x.method === "tools/call");
    expect(call?.args?.path).toBe("graveyard/GRV-033015.md");
    expect(call?.args?.content).toBe(record);
    expect(call?.args?.branch).toBe("t/TASK-910045/052773");
    expect(call?.args).not.toHaveProperty("task");
  });

  it("sends both Accept media types and Content-Type on every MCP request (#54248)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } });

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status, r.stderr).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
    for (const req of requests) {
      expect(req.headers["content-type"]).toBe("application/json");
      expect(req.headers["accept"]).toBe("application/json, text/event-stream");
    }
  });

  it("gives HTTP 406 Accept recovery on a Not Acceptable error response (#54248)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url } = await mockMcp(
      { path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } },
      {
        callResponse: JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Not Acceptable: Client must accept both application/json and text/event-stream" },
        }),
      },
    );

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Not Acceptable");
    expect(r.stderr).toContain("Accept: application/json, text/event-stream");
    expect(r.stderr).toContain("406");
  });

  it("accepts an absolute record path inside REPO_PATH and resolves it to a repository-relative path (#42605)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    const file = join(repo, "graveyard", "GRV-033015.md");
    writeFileSync(file, record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } });

    const r = await runCli(["mcp-validate", repo, file], url);
    expect(r.status, r.stderr).toBe(0);
    const call = requests.find((x) => x.method === "tools/call");
    expect(call?.args?.path).toBe("graveyard/GRV-033015.md");
    expect(call?.args?.content).toBe(record);
  });

  it("omits branch context when the server schema does not support it (#48540)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" } });

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status, r.stderr).toBe(0);
    const call = requests.find((x) => x.method === "tools/call");
    expect(call?.args).not.toHaveProperty("branch");
    expect(call?.args).not.toHaveProperty("task");
  });

  it("falls back to task context derived from the branch when only task is supported (#48540)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" }, task: { type: "string" } });

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status, r.stderr).toBe(0);
    const call = requests.find((x) => x.method === "tools/call");
    expect(call?.args?.task).toBe("TASK-910045");
    expect(call?.args).not.toHaveProperty("branch");
  });

  it("does not send a non-PR branch, and allows --branch to override the checkout", async () => {
    const repo = tempRepo("main");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } });

    const plain = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(plain.status, plain.stderr).toBe(0);
    expect(requests.map((x) => x.method)).toEqual(["tools/call"]);
    expect(requests[0]?.args).not.toHaveProperty("branch");

    const overridden = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md", "--branch", "t/TASK-910045/052773"], url);
    expect(overridden.status, overridden.stderr).toBe(0);
    const call = requests.at(-1);
    expect(call?.args?.branch).toBe("t/TASK-910045/052773");
  });

  it("gives explicit --task precedence over a recognised checkout branch (#48540)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({
      path: { type: "string" },
      content: { type: "string" },
      branch: { type: "string" },
      task: { type: "string" },
    });

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md", "--task", "TASK-910099"], url);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, task: "TASK-910099" });
    const call = requests.find((x) => x.method === "tools/call");
    expect(call?.args?.task).toBe("TASK-910099");
    expect(call?.args).not.toHaveProperty("branch");
  });

  it("rejects conflicting --branch and --task options before calling the server", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" } });

    const r = await runCli([
      "mcp-validate", repo, "graveyard/GRV-033015.md",
      "--branch", "t/TASK-910045/052773", "--task", "TASK-910099",
    ], url);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("cannot combine --branch and --task");
    expect(requests).toEqual([]);
  });

  it("fails when explicit --task cannot be applied to the server schema", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp({
      path: { type: "string" },
      content: { type: "string" },
      branch: { type: "string" },
    });

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md", "--task", "TASK-910099"], url);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot apply requested binding (--task TASK-910099)");
    expect(r.stderr).toContain("does not accept task context");
    expect(requests.map((x) => x.method)).toEqual(["tools/list"]);
  });

  it("reports an explicit binding when tools/list returns an error response", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp(
      { path: { type: "string" }, content: { type: "string" }, task: { type: "string" } },
      { listResponse: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "discovery unavailable" } }) },
    );

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md", "--task", "TASK-910099"], url);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot apply requested binding (--task TASK-910099)");
    expect(r.stderr).toContain("discovery unavailable");
    expect(requests.map((x) => x.method)).toEqual(["tools/list"]);
  });

  it("reports an explicit binding when tools/list returns an empty response", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp(
      { path: { type: "string" }, content: { type: "string" }, task: { type: "string" } },
      { listResponse: "" },
    );

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md", "--task", "TASK-910099"], url);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot apply requested binding (--task TASK-910099)");
    expect(r.stderr).toContain("empty or invalid JSON");
    expect(requests.map((x) => x.method)).toEqual(["tools/list"]);
  });

  it("fails on an empty or malformed tools/call response instead of succeeding", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url, requests } = await mockMcp(
      { path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } },
      { callResponse: "" },
    );

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("empty or not JSON");
    expect(requests.map((x) => x.method)).toEqual(["tools/list", "tools/call"]);

    const malformed = await mockMcp(
      { path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } },
      { callResponse: JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} }) },
    );
    const bad = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], malformed.url);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("no valid tool result");
  });

  it("handles an MCP tool error result as a failure", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    writeFileSync(join(repo, "graveyard", "GRV-033015.md"), record);
    const { url } = await mockMcp(
      { path: { type: "string" }, content: { type: "string" }, branch: { type: "string" } },
      {
        callResponse: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: "validation failed" }], isError: true },
        }),
      },
    );

    const r = await runCli(["mcp-validate", repo, "graveyard/GRV-033015.md"], url);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("validation failed");
  });

  it("rejects a record outside REPO_PATH before calling the server (#42605)", async () => {
    const repo = tempRepo("t/TASK-910045/052773");
    const outside = mkdtempSync(join(tmpdir(), "shrincs-cli-outside-"));
    cleanup.push(() => rmSync(outside, { recursive: true, force: true }));
    const file = join(outside, "GRV-033015.md");
    writeFileSync(file, record);
    const { url, requests } = await mockMcp({ path: { type: "string" }, content: { type: "string" } });

    const r = await runCli(["mcp-validate", repo, file], url);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("outside repository");
    expect(requests).toEqual([]);
  });
});
