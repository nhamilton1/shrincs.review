import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport as Transport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { handleMcp, handleMcpEffect } from "../src/mcp/server.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

const post = () => new Request("http://localhost/api/v1/mcp", {
  method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
});
const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

afterEach(() => { vi.restoreAllMocks(); });

it.each(["start", "handleRequest"] as const)("releases both SDK resources when %s rejects", async (stage) => {
  const { ctx } = makeEnv();
  const serverClose = vi.spyOn(Server.prototype, "close");
  const transportClose = vi.spyOn(Transport.prototype, "close");
  vi.spyOn(Transport.prototype, stage).mockRejectedValueOnce(new Error("private SDK detail"));
  const error = await Effect.runPromise(Effect.flip(handleMcpEffect(ctx, post(), ping)));
  expect(error.toJSON()).toEqual({ error: "unavailable", reason: "internal-error" });
  expect(transportClose).toHaveBeenCalledOnce();
  expect(serverClose).toHaveBeenCalledOnce();
});

it("closes an unattached transport when connect fails before SDK ownership", async () => {
  const { ctx } = makeEnv();
  const close = vi.spyOn(Transport.prototype, "close");
  vi.spyOn(Server.prototype, "connect").mockRejectedValueOnce(new Error("connect failed"));
  await expect(handleMcp(ctx, post(), ping)).rejects.toBeInstanceOf(ApiError);
  expect(close).toHaveBeenCalledOnce();
});

it("awaits cleanup without consuming the SDK body or replaying a write gate on close failure", async () => {
  const { ctx } = makeEnv();
  const takeWrite = vi.fn(() => { throw new ApiError("rate-limited", "contributor-mutations", 7); });
  const transportClose = vi.spyOn(Transport.prototype, "close");
  let closed = false;
  vi.spyOn(Server.prototype, "close").mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    closed = true;
    throw new Error("private close detail");
  });
  const response = await handleMcp(ctx, post(), {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "report_bug", arguments: {} },
  }, { person: 1, requestId: "req_test", takeWrite });
  expect(closed).toBe(true);
  expect(transportClose).toHaveBeenCalledOnce();
  expect(takeWrite).toHaveBeenCalledOnce();
  expect(response.bodyUsed).toBe(false);
  expect(await response.text()).toBe('{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"MCP error -32000: rate-limited: contributor-mutations","data":{"retry_after":7}}}');
});
