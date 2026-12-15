// Clock and warning sink for the SQLite slow-query and failure diagnostics in sqlite-client.ts and sqlite-reads.ts.
// Statements run inside synchronous node:sqlite transactions, and the default clients are cached per Db at module
// level, so the boundary is registered per Db (setSqliteDiagnostics) rather than read from an Effect context.
// Tests register a fake instead of spying on performance.now and console.warn.
import { Context, Layer } from "effect";
import type { Db } from "./db.ts";

export interface Interface {
  /** Monotonic milliseconds, sampled synchronously around each statement. */
  readonly nowMs: () => number;
  /** Writes one diagnostic line, e.g. `("sqlite.read_slow", { table, elapsed_ms })`. */
  readonly warn: (event: string, fields: object) => void;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/api/SqliteDiagnostics",
) {}

export const live: Interface = Service.of({
  nowMs: () => performance.now(),
  // Host monitoring matches these lines: keep console.warn(event, fields) unchanged.
  warn: (event, fields) => { console.warn(event, fields); },
});

export const make = (overrides: Partial<Interface> = {}): Interface =>
  Service.of({ ...live, ...overrides });

export const layer = Layer.succeed(Service, live);

export const testLayer = (overrides: Partial<Interface> = {}) =>
  Layer.succeed(Service, make(overrides));

const registered = new WeakMap<Db, Interface>();

/** Routes the SQLite diagnostics of `db` to `impl` (tests); without a registration a Db uses `live`. */
export function setSqliteDiagnostics(db: Db, impl: Interface): void {
  registered.set(db, impl);
}

/** The diagnostics registered for `db`, or `live`. */
export function getSqliteDiagnostics(db: Db): Interface {
  return registered.get(db) ?? live;
}

export * as SqliteDiagnostics from "./sqlite-diagnostics.ts";
