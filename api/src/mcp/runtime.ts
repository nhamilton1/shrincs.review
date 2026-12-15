// SDK boundary for MCP HTTP requests (`mcp/server.ts`): isolates Server/Transport construction so tests inject a layer instead of spying on prototypes.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Context, Layer } from "effect";

export interface Interface {
  readonly createServer: (...args: ConstructorParameters<typeof Server>) => Server;
  readonly createTransport: (
    ...args: ConstructorParameters<typeof WebStandardStreamableHTTPServerTransport>
  ) => WebStandardStreamableHTTPServerTransport;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/api/McpRuntime",
) {}

export const live: Interface = Service.of({
  createServer: (...args) => new Server(...args),
  createTransport: (...args) => new WebStandardStreamableHTTPServerTransport(...args),
});

export const layer = Layer.succeed(Service, live);

export const testLayer = (overrides: Partial<Interface> = {}) =>
  Layer.succeed(Service, Service.of({ ...live, ...overrides }));

export * as McpRuntime from "./runtime.ts";
