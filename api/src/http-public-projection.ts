import { Console, Fiber, Result, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";
import { schemaFailurePath } from "./http-schema-path.ts";

const warned = new Set<string>();
type ProjectionEndpoint = Pick<HttpApiEndpoint.Top, "path" | "success">;

/** Only static route templates belong here, never request URLs, values or schema issues. */
export function warnProjectionMismatch(path: string, field = "$") {
  if (warned.has(path)) return;
  warned.add(path);
  // Inside a fiber (route handlers) use its Console so tests can capture it; board.ts may call this outside Effect.
  const sink = Fiber.getCurrent()?.getRef(Console.Console) ?? globalThis.console;
  sink.warn("public_projection.schema_mismatch", path, field);
}

/** Check only already-public projections. Never log schema issues: they contain input values. */
export function checkPublicProjection(endpoint: ProjectionEndpoint, value: object) {
  if (warned.has(endpoint.path)) return;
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
