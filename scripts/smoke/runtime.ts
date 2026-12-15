// Process boundary for the smoke runner (checks.ts, cli.ts): isolates the HTTP fetch and stdout writes so tests
// inject a layer instead of spying on globalThis.fetch or process.stdout.write.
import { Context, Layer } from "effect";

export interface Interface {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly writeStdout: (text: string) => void;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/scripts/SmokeRuntime",
) {}

export const live: Interface = Service.of({
  fetch: (input, init) => globalThis.fetch(input, init),
  writeStdout: (text) => { process.stdout.write(text); },
});

export const layer = Layer.succeed(Service, live);

export const testLayer = (overrides: Partial<Interface> = {}) =>
  Layer.succeed(Service, Service.of({ ...live, ...overrides }));

export * as SmokeRuntime from "./runtime.ts";
