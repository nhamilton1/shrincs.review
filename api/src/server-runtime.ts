// Runtime boundary for `serveApi` (`server.ts`): isolates process/IO wiring so tests provide a layer instead of spying.
import { Context, Layer } from "effect";
import { startApiWorkers } from "./api-workers.ts";
import { createApp } from "./app.ts";
import { asyncLambdaInvoker } from "./autoreview.ts";
import { ContentSync, GitHubContentFetcher, type ContentFetcher } from "./contentsync.ts";
import { openDb } from "./db.ts";
import { HttpGitHubClient, type GitHubClient } from "./github.ts";
import { lambdaInvoker } from "./issuefiler.ts";

export interface ServeOptions {
  readonly port: number;
  readonly hostname: string;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly maxRequestBodySize: number;
  readonly idleTimeout?: number;
}

export interface ListeningServer {
  readonly port: number;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
}

export interface Interface {
  readonly openDb: typeof openDb;
  readonly createApp: typeof createApp;
  readonly lambdaInvoker: typeof lambdaInvoker;
  readonly asyncLambdaInvoker: typeof asyncLambdaInvoker;
  readonly createGitHubClient: (...args: ConstructorParameters<typeof HttpGitHubClient>) => GitHubClient;
  readonly createContentFetcher: (...args: ConstructorParameters<typeof GitHubContentFetcher>) => ContentFetcher;
  readonly createContentSync: (...args: ConstructorParameters<typeof ContentSync>) => ContentSync;
  readonly startApiWorkers: typeof startApiWorkers;
  readonly serve: (options: ServeOptions) => ListeningServer;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/api/ServerRuntime",
) {}

export const live: Interface = Service.of({
  openDb,
  createApp,
  lambdaInvoker,
  asyncLambdaInvoker,
  createGitHubClient: (...args) => new HttpGitHubClient(...args),
  createContentFetcher: (...args) => new GitHubContentFetcher(...args),
  createContentSync: (...args) => new ContentSync(...args),
  startApiWorkers,
  serve: (options) => Bun.serve(options),
});

export const layer = Layer.succeed(Service, live);

export const testLayer = (overrides: Partial<Interface> = {}) =>
  Layer.succeed(Service, Service.of({ ...live, ...overrides }));

export * as ServerRuntime from "./server-runtime.ts";

declare const Bun: {
  serve(options: ServeOptions): ListeningServer;
};
