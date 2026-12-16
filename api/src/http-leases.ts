import { AUTONOMY } from "@shrincs/checker";
import { HEADER_DELIVERY, HEADER_SIGNATURE, HEADER_SIGNATURE_V2, HEADER_TIMESTAMP, INTERNAL_VERIFY_FAILURE_REASONS } from "@shrincs/checker/internal-hmac";
import { Effect, Layer, Schema, Struct } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { SchemaJITCompiler } from "effect/schema";
import { authenticate } from "./auth.ts";
import type { Ctx } from "./context.ts";
import { CurrentRequest, type TaskRequest } from "./http-boundary.ts";
import { checkPublicProjection, publicProjectionJson } from "./http-public-projection.ts";
import { LeaseRow, leaseRow, workPacket } from "./leases.ts";
import { verifyHmac } from "./ops.ts";
import { TaskReads, taskReadLayer } from "./task-reads.ts";
import { readErrors } from "./http-read-errors.ts";
import { ApiError, MIN, iso } from "./util.ts";

const AgentDeclaration = Schema.Struct({
  tool: Schema.String, model: Schema.String, autonomy: Schema.Literals(AUTONOMY),
  operator_reviewed: Schema.Boolean, protocol_version: Schema.String,
  subagents: Schema.optionalKey(Schema.Array(Schema.Struct({
    model: Schema.String, tool: Schema.optionalKey(Schema.String), role: Schema.optionalKey(Schema.String),
  }))),
});
const leaseFields = {
  ...Struct.pick(LeaseRow.fields, ["id", "task", "slot", "holder"]),
  holder_login: Schema.String, kind: LeaseRow.fields.kind,
  // Rebuilt and migrated declarations may be partial or use an earlier format.
  agent_declared: Schema.Union([AgentDeclaration, Schema.JsonObject]),
  ...Struct.pick(LeaseRow.fields, [
    "issued_at", "last_heartbeat_at", "expires_at", "hard_deadline", "extensions_used",
  ]),
  points_locked: Schema.NullOr(Schema.Number),
  ...Struct.pick(LeaseRow.fields, ["state", "release_reason"]),
  reserved_ids: Schema.Array(Schema.String), submissions: Schema.Array(Schema.String),
};
const publicReason = Schema.optionalKey(Schema.String);
const LeaseDetail = Schema.Struct({ ...leaseFields, public_reason: publicReason });
const SnapshotLeases = Schema.Array(Schema.Struct({
  ...leaseFields,
  notes: Schema.Array(Schema.Struct({ type: Schema.String, at: Schema.String, content: Schema.String })),
  public_reason: publicReason,
}));
SchemaJITCompiler.enable(SnapshotLeases.ast);
const PublicList = Schema.Struct({ generated_at: Schema.String, leases: SnapshotLeases });
const GraceList = Schema.Struct({ leases: SnapshotLeases });

const MissingLease = Schema.Struct({
  error: Schema.Literal("invalid-input"), reason: Schema.Literal("not-found: lease"),
}).pipe(HttpApiSchema.status(404));
const Unauthenticated = Schema.Struct({
  error: Schema.Literal("unauthenticated"), reason: Schema.optionalKey(Schema.String),
}).pipe(HttpApiSchema.status(401));
const InvalidSignature = Schema.Struct({
  error: Schema.Literal("unauthenticated"),
  reason: Schema.Literals(INTERNAL_VERIFY_FAILURE_REASONS),
}).pipe(HttpApiSchema.status(401));
const isGraceError = Schema.is(Schema.Union([InvalidSignature, ...readErrors]));

/** Only the signed grace-period listing omits generated_at. Detail never includes notes. */
export const api = HttpApi.make("LeasesApi").add(
  HttpApiGroup.make("leases").add(
    HttpApiEndpoint.get("list", "/api/v1/leases", {
      query: { include_grace: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])) },
      headers: {
        [HEADER_TIMESTAMP]: Schema.optionalKey(Schema.String),
        [HEADER_DELIVERY]: Schema.optionalKey(Schema.String),
        [HEADER_SIGNATURE]: Schema.optionalKey(Schema.String),
        [HEADER_SIGNATURE_V2]: Schema.optionalKey(Schema.String),
      },
      success: [PublicList, GraceList], error: [InvalidSignature, ...readErrors],
    }),
    HttpApiEndpoint.get("detail", "/api/v1/leases/:id", {
      params: { id: LeaseRow.fields.id },
      query: { include_packet: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])) },
      success: LeaseDetail, error: [MissingLease, Unauthenticated, ...readErrors],
    }),
  ),
);

/** Validate the original projections in place: stored agent JSON can have extra keys and noncanonical key order. */
export const layer = (ctx: Ctx, limitInternal: (c: TaskRequest) => void) =>
  HttpApiBuilder.group(api, "leases", (handlers) => Effect.gen(function* () {
    const reads = yield* TaskReads;
    return handlers
      .handle("list", ({ endpoint, headers }) => Effect.gen(function* () {
        const c = yield* CurrentRequest;
        // Match the cache bypass exactly, including the first value of a repeated parameter.
        if (c.query.get("include_grace") === "1") {
          yield* Effect.try({
            try: () => {
              limitInternal(c);
              verifyHmac(ctx, {
                timestamp: headers[HEADER_TIMESTAMP],
                delivery: headers[HEADER_DELIVERY],
                signature: headers[HEADER_SIGNATURE],
                signatureV2: headers[HEADER_SIGNATURE_V2],
              }, "", { dedupe: false, req: { method: c.request.method, pathWithQuery: c.rawPathWithQuery } });
            },
            catch: (cause) => cause,
          }).pipe(Effect.catch((cause) => {
            const body = cause instanceof ApiError ? cause.toJSON() : undefined;
            return isGraceError(body) ? Effect.fail(body) : Effect.die(cause);
          }));
          const since = iso(new Date(ctx.now().getTime() - ctx.policy.leases.grace_minutes * MIN));
          const body = { leases: yield* Effect.orDie(reads.leases({ graceSince: since })) };
          checkPublicProjection(endpoint, body);
          return HttpServerResponse.raw(JSON.stringify(body), { contentType: "application/json" });
        }
        const body = { generated_at: iso(ctx.now()), leases: yield* Effect.orDie(reads.leases({ active: true })) };
        return publicProjectionJson(endpoint, body);
      }))
      .handle("detail", ({ endpoint, params }) => Effect.gen(function* () {
        const c = yield* CurrentRequest;
        // Opt-in recovery read for a holder whose `/leases/next` reply was lost (issues 51930, 51776, 51501, 40184, 52198).
        if (c.query.get("include_packet") === "1") {
          const auth = yield* Effect.orDie(Effect.sync(() => authenticate(ctx, c.headers.authorization, c.headers.cookie)));
          if (!auth) return yield* Effect.fail({ error: "unauthenticated" } as const);
          const lease = yield* Effect.orDie(Effect.sync(() => leaseRow(ctx, params.id)));
          const now = iso(ctx.now());
          if (!lease || lease.holder !== auth.person || lease.state !== "active"
            || lease.expires_at <= now || lease.hard_deadline <= now) {
            return yield* Effect.fail({ error: "invalid-input", reason: "not-found: lease" } as const);
          }
          const packet = yield* Effect.orDie(Effect.sync(() => workPacket(ctx, lease)));
          return HttpServerResponse.raw(JSON.stringify(packet), { contentType: "application/json" });
        }
        const [lease] = yield* Effect.orDie(reads.leases({ id: params.id }));
        if (!lease) return yield* Effect.fail({ error: "invalid-input", reason: "not-found: lease" } as const);
        const { notes: _, ...body } = lease;
        return publicProjectionJson(endpoint, body);
      }));
  })).pipe(Layer.provide(taskReadLayer(ctx)));
