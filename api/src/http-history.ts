import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { AuditPage, readAuditPage, verifyDbChain } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { CurrentRequest } from "./http-boundary.ts";
import { readErrors } from "./http-read-errors.ts";

// Repeated parameters are legal. Use the first value, just like the snapshot cache key.
const parameter = Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]));

/** Public audit history and hash-chain verification, both served through the snapshot cache. */
export const api = HttpApi.make("HistoryApi").add(
  HttpApiGroup.make("history").add(
    HttpApiEndpoint.get("list", "/api/v1/audit", {
      query: { after: parameter, limit: parameter, object: parameter, op: parameter },
      success: AuditPage, error: readErrors,
    }),
    HttpApiEndpoint.get("verify", "/api/v1/audit/verify", {
      success: Schema.Struct({ ok: Schema.Boolean, bad_seq: Schema.NullOr(Schema.Int), head: Schema.String }),
      error: readErrors,
    }),
  ),
);

/** Capture SQLite once; verification must check the entire chain, not a capped page. */
export const layer = (ctx: Ctx) => HttpApiBuilder.group(api, "history", (handlers) => Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handlers
    .handle("list", () => Effect.gen(function* () {
      const { query } = yield* CurrentRequest;
      const rawAfter = Number(query.get("after") ?? 0);
      const after = Number.isFinite(rawAfter) && rawAfter > 0 ? Math.floor(rawAfter) : 0;
      const rawLimit = Number(query.get("limit") ?? 100);
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(500, Math.floor(rawLimit)) : 100;
      const page = yield* readAuditPage({
        after, limit, object: query.get("object") ?? undefined, op: query.get("op") ?? undefined,
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
      // The SQL read already decoded AuditPage. Don't traverse every replay payload twice.
      return HttpServerResponse.jsonUnsafe(page);
    }))
    .handle("verify", () => Effect.sync(() => verifyDbChain(ctx.db)));
}));
