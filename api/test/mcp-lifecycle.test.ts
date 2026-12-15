import { expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { McpRuntime } from "../src/mcp/runtime.ts";
import { handleMcpEffect } from "../src/mcp/server.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

const post = () => new Request("http://localhost/api/v1/mcp", {
  method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
});
const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

for (const stage of ["start", "handleRequest"] as const) {
  it.effect(`releases both SDK resources when ${stage} rejects`, () => Effect.gen(function* () {
    const { ctx } = makeEnv();
    const serverClose = vi.fn();
    const transportClose = vi.fn();
    const runtime = McpRuntime.testLayer({
      createServer: (...args) => {
        const server = McpRuntime.live.createServer(...args);
        const close = server.close.bind(server);
        server.close = async () => {
          serverClose();
          await close();
        };
        return server;
      },
      createTransport: (...args) => {
        const transport = McpRuntime.live.createTransport(...args);
        const close = transport.close.bind(transport);
        transport.close = async () => {
          transportClose();
          await close();
        };
        transport[stage] = async () => { throw new Error("private SDK detail"); };
        return transport;
      },
    });
    const error = yield* Effect.flip(handleMcpEffect(ctx, post(), ping).pipe(Effect.provide(runtime)));
    expect(error.toJSON()).toEqual({ error: "unavailable", reason: "internal-error" });
    expect(transportClose).toHaveBeenCalledOnce();
    expect(serverClose).toHaveBeenCalledOnce();
  }));
}

it.effect("closes an unattached transport when connect fails before SDK ownership", () => Effect.gen(function* () {
  const { ctx } = makeEnv();
  const close = vi.fn();
  const runtime = McpRuntime.testLayer({
    createServer: (...args) => {
      const server = McpRuntime.live.createServer(...args);
      server.connect = async () => { throw new Error("connect failed"); };
      return server;
    },
    createTransport: (...args) => {
      const transport = McpRuntime.live.createTransport(...args);
      const origClose = transport.close.bind(transport);
      transport.close = async () => {
        close();
        await origClose();
      };
      return transport;
    },
  });
  const error = yield* Effect.flip(handleMcpEffect(ctx, post(), ping).pipe(Effect.provide(runtime)));
  expect(error).toBeInstanceOf(ApiError);
  expect(close).toHaveBeenCalledOnce();
}));

it.effect("awaits cleanup without consuming the SDK body or replaying a write gate on close failure", () => Effect.gen(function* () {
  const { ctx } = makeEnv();
  const takeWrite = vi.fn(() => { throw new ApiError("rate-limited", "contributor-mutations", 7); });
  const transportClose = vi.fn();
  let closed = false;
  const runtime = McpRuntime.testLayer({
    createServer: (...args) => {
      const server = McpRuntime.live.createServer(...args);
      server.close = async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        closed = true;
        throw new Error("private close detail");
      };
      return server;
    },
    createTransport: (...args) => {
      const transport = McpRuntime.live.createTransport(...args);
      const origClose = transport.close.bind(transport);
      transport.close = async () => {
        transportClose();
        await origClose();
      };
      return transport;
    },
  });
  const response = yield* handleMcpEffect(ctx, post(), {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "report_bug", arguments: {} },
  }, { person: 1, requestId: "req_test", takeWrite }).pipe(Effect.provide(runtime));
  expect(closed).toBe(true);
  expect(transportClose).toHaveBeenCalledOnce();
  expect(takeWrite).toHaveBeenCalledOnce();
  expect(response.bodyUsed).toBe(false);
  expect(yield* Effect.promise(() => response.text())).toBe(
    '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"MCP error -32000: rate-limited: contributor-mutations","data":{"retry_after":7}}}',
  );
}));
