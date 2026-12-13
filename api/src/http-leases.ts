import { AUTONOMY } from "@shrincs/checker";
import { HEADER_DELIVERY, HEADER_SIGNATURE, HEADER_TIMESTAMP } from "@shrincs/checker/internal-hmac";
import { Effect, Option, Schema, Struct } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { SchemaJITCompiler } from "effect/schema";
import { SqlClient, SqlSchema } from "effect/sql";
import type { Ctx } from "./context.ts";
import { CurrentRequest, RateLimited, Unavailable, commonErrors, type TaskRequest } from "./http-boundary.ts";
import { LEASE_BY_ID_SQL, LeaseRow, leasePublic } from "./leases.ts";
import { verifyHmac } from "./ops.ts";
import { snapshotLeases } from "./snapshot.ts";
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
  // Stored declarations may be {} (audit replay) or legacy/partial JSON from earlier policy versions.
  agent_declared: Schema.Union([AgentDeclaration, Schema.JsonObject]),
  ...Struct.pick(LeaseRow.fields, [
    "issued_at", "last_heartbeat_at", "expires_at", "hard_deadline", "extensions_used", "points_locked", "state", "release_reason",
  ]),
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

const INVALID_SIGNATURE_REASONS = [
  "missing-signature-headers", "malformed-signature-headers", "bad-signature", "outside-replay-window",
] as const;
type InvalidSignatureReason = (typeof INVALID_SIGNATURE_REASONS)[number];

const isInvalidSignatureReason = (reason: string | undefined): reason is InvalidSignatureReason =>
  reason !== undefined && (INVALID_SIGNATURE_REASONS as readonly string[]).includes(reason);

const MissingLease = Schema.Struct({
  error: Schema.Literal("invalid-input"), reason: Schema.Literal("not-found: lease"),
}).pipe(HttpApiSchema.status(404));
const InvalidSignature = Schema.Struct({
  error: Schema.Literal("unauthenticated"),
  reason: Schema.Literals(INVALID_SIGNATURE_REASONS),
}).pipe(HttpApiSchema.status(401));

type GraceAuthError = typeof InvalidSignature.Type | typeof RateLimited.Type | typeof Unavailable.Type;

function mapGraceError(cause: unknown): GraceAuthError | undefined {
  if (!(cause instanceof ApiError)) return undefined;
  if (cause.category === "unauthenticated" && isInvalidSignatureReason(cause.reason)) {
    return { error: "unauthenticated", reason: cause.reason };
  }
  if (cause.category === "rate-limited" && cause.reason !== undefined && cause.retryAfter !== undefined) {
    return { error: "rate-limited", reason: cause.reason, retry_after: cause.retryAfter };
  }
  if (cause.category === "unavailable") {
    return { error: "unavailable", reason: cause.reason ?? "internal-error" };
  }
  return undefined;
}

/** Only the signed grace-period listing omits generated_at. Detail never includes notes. */
export const api = HttpApi.make("LeasesApi").add(
  HttpApiGroup.make("leases").add(
    HttpApiEndpoint.get("list", "/api/v1/leases", {
      query: { include_grace: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])) },
      headers: {
        [HEADER_TIMESTAMP]: Schema.optionalKey(Schema.String),
        [HEADER_DELIVERY]: Schema.optionalKey(Schema.String),
        [HEADER_SIGNATURE]: Schema.optionalKey(Schema.String),
      },
      success: [PublicList, GraceList], error: [InvalidSignature, ...commonErrors],
    }),
    HttpApiEndpoint.get("detail", "/api/v1/leases/:id", {
      params: { id: LeaseRow.fields.id }, success: LeaseDetail, error: [MissingLease, ...commonErrors],
    }),
  ),
);

/** Validate the original projections in place: stored agent JSON can have extra keys and noncanonical key order. */
export const layer = (ctx: Ctx, limitInternal: (c: TaskRequest) => void) =>
  HttpApiBuilder.group(api, "leases", (handlers) => Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const findLease = SqlSchema.findOneOption({
      Request: LeaseRow.fields.id, Result: LeaseRow,
      execute: (id) => sql.unsafe(LEASE_BY_ID_SQL, [id]),
    });
    return handlers
      .handle("list", ({ headers }) => Effect.gen(function* () {
        const c = yield* CurrentRequest;
        // Match the cache bypass exactly, including the first value of a repeated parameter.
        if (c.query.get("include_grace") === "1") {
          yield* Effect.try({
            try: () => {
              limitInternal(c);
              verifyHmac(ctx, {
                timestamp: headers[HEADER_TIMESTAMP], delivery: headers[HEADER_DELIVERY], signature: headers[HEADER_SIGNATURE],
              }, "", { dedupe: false });
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((cause): Effect.Effect<never, GraceAuthError> => {
              const mapped = mapGraceError(cause);
              return mapped ? Effect.fail(mapped) : Effect.die(cause);
            }),
          );
          const since = iso(new Date(ctx.now().getTime() - ctx.policy.leases.grace_minutes * MIN));
          const body = { leases: snapshotLeases(ctx, `state = 'active' OR (state IN ('expired','released') AND ended_at >= '${since}')`) };
          Schema.asserts(GraceList, body);
          return HttpServerResponse.raw(JSON.stringify(body), { contentType: "application/json" });
        }
        const body = { generated_at: iso(ctx.now()), leases: snapshotLeases(ctx) };
        Schema.asserts(PublicList, body);
        return HttpServerResponse.jsonUnsafe(body);
      }))
      .handle("detail", ({ params }) => Effect.gen(function* () {
        const lease = yield* findLease(params.id).pipe(Effect.orDie);
        if (Option.isNone(lease)) return yield* Effect.fail({ error: "invalid-input", reason: "not-found: lease" } as const);
        const body = leasePublic(ctx, lease.value);
        Schema.asserts(LeaseDetail, body);
        return HttpServerResponse.jsonUnsafe(body);
      }));
  }));
