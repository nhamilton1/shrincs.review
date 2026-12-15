import { Console, Fiber, Result, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";
import { schemaFailurePath } from "./http-schema-path.ts";

type ProjectionEndpoint = Pick<HttpApiEndpoint.Top, "path" | "success">;

// Warn once per route per sink. In production the sink is always globalThis.console, so this is once per process;
// a test that passes its own Console (captureConsole) gets its own set and does not depend on test-file order.
const warnedBySink = new WeakMap<Console.Console, Set<string>>();

// Inside a fiber (route handlers) use its Console so tests can capture it; board.ts may call this outside Effect.
function currentSink(): Console.Console {
  return Fiber.getCurrent()?.getRef(Console.Console) ?? globalThis.console;
}

function warnedPaths(sink: Console.Console) {
  let warned = warnedBySink.get(sink);
  if (!warned) warnedBySink.set(sink, warned = new Set());
  return warned;
}

/** Only static route templates belong here, never request URLs, values or schema issues. */
export function warnProjectionMismatch(path: string, field = "$") {
  const sink = currentSink();
  const warned = warnedPaths(sink);
  if (warned.has(path)) return;
  warned.add(path);
  sink.warn("public_projection.schema_mismatch", path, field);
}

/** Check only already-public projections. Never log schema issues: they contain input values. */
export function checkPublicProjection(endpoint: ProjectionEndpoint, value: object) {
  if (warnedPaths(currentSink()).has(endpoint.path)) return;
  for (const schema of endpoint.success) {
    if (Schema.is(schema)(value)) return;
  }
  // Collect a diagnostic only on the first mismatch, keeping the hot path on Schema.is.
  let field = "$";
  for (const schema of endpoint.success) {
    const result = Schema.decodeUnknownResult(Schema.toType(schema))(value);
    if (Result.isFailure(result)) {
      const candidate = schemaFailurePath(result.failure) ?? "$";
      if (candidate.length > field.length) field = candidate;
    }
  }
  warnProjectionMismatch(endpoint.path, field);
}

/** Serialize the projection once, preserving source key order, extensions and snapshot cache eligibility. */
export function publicProjectionJson(endpoint: ProjectionEndpoint, value: object) {
  checkPublicProjection(endpoint, value);
  return HttpServerResponse.jsonUnsafe(value);
}
