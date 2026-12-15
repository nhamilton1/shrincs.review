// Shared shape of the api's synchronous runtime boundaries (server-runtime.ts, contentsync-runtime.ts, mcp/runtime.ts,
// sqlite-diagnostics.ts): a `live` implementation, a layer that provides it, and test doubles that override some of
// its methods and keep `live` for the rest.
import { Layer, type Context } from "effect";

export interface Overridable<I, S> {
  /** `live` with the given methods replaced. */
  readonly make: (overrides?: Partial<S>) => S;
  /** Provides `live`. */
  readonly layer: Layer.Layer<I>;
  /** Provides `make(overrides)`. */
  readonly testLayer: (overrides?: Partial<S>) => Layer.Layer<I>;
}

/** Builds `make`, `layer` and `testLayer` for a service whose test doubles fall back to `live`. */
export const overridable = <I, S extends object>(service: Context.Service<I, S>, live: S): Overridable<I, S> => {
  const make = (overrides: Partial<S> = {}): S => service.of({ ...live, ...overrides });
  return {
    make,
    layer: Layer.succeed(service, live),
    testLayer: (overrides = {}) => Layer.succeed(service, make(overrides)),
  };
};

export * as Overridable from "./overridable.ts";
