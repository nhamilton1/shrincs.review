import { expect, it, vi } from "@effect/vitest";
import { Effect, Logger } from "effect";
import { all } from "../src/db.ts";
import { McpRuntime } from "../src/mcp/runtime.ts";
import { handleMcpEffect } from "../src/mcp/server.ts";
import { makeEnv } from "./helpers.ts";

it.effect("returns the committed question when transport close rejects and the cleanup logger throws", () => Effect.gen(function* () {
  const env = makeEnv();
  const person = 7_200_001;
  yield* Effect.promise(() => env.signIn(person, "observer", { ageDays: 10 }));
  const takeWrite = vi.fn();
  let origTransportClose!: () => Promise<void>;
  const transportClose = vi.fn(async () => origTransportClose()).mockRejectedValueOnce(false);
  const serverClose = vi.fn();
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
      origTransportClose = transport.close.bind(transport);
      transport.close = transportClose;
      return transport;
    },
  });
  const messages: unknown[] = [];
  const logger = Logger.make(({ message }) => {
    messages.push(message);
    throw new Error("log sink failed");
  });
  const req = new Request("http://localhost/api/v1/mcp", {
    method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
  });
  const exit = yield* handleMcpEffect(env.ctx, req, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "ask_question", arguments: { title: "Restoring a backup", question: "How is the counter restored after a crash?" } },
  }, { person, requestId: "req_cleanup", takeWrite }).pipe(
    Effect.provide(runtime),
    Effect.provide(Logger.layer([logger])),
    Effect.exit,
  );

  expect(takeWrite).toHaveBeenCalledOnce();
  expect(all(env.ctx.db, "SELECT question, decision FROM question_reviews")).toEqual([{ question: "ASK-000001", decision: "pending" }]);
  expect(transportClose).toHaveBeenCalledBefore(serverClose);
  expect(serverClose).toHaveBeenCalledOnce();
  expect(messages).toEqual([["mcp.close_failed"]]);
  const response = yield* exit;
  expect(response.status).toBe(200);
  expect(response.bodyUsed).toBe(false);
  const rpc = yield* Effect.promise(() => response.json() as Promise<{ result: { content: [{ text: string }] } }>);
  expect(rpc).toMatchObject({ jsonrpc: "2.0", id: 3 });
  expect(JSON.parse(rpc.result.content[0].text)).toMatchObject({ submitted: true, question: { id: "ASK-000001", asker: person } });
}));
