import { AUTO_REVIEW_VERDICTS, CITATION_CHECKS, SEVERITIES } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { SchemaJITCompiler } from "effect/schema";
import { allDesignations, designationRow, publicDesignation } from "./autoreview.ts";
import type { Ctx } from "./context.ts";
import { CurrentRequest, commonErrors } from "./http-boundary.ts";
import { queueSnapshot } from "./internal.ts";
import { protocolInfo, statusObject } from "./snapshot.ts";
import { allTasksPublic, taskPublic, taskRow } from "./tasks.ts";
import { iso } from "./util.ts";

const nullableString = Schema.NullOr(Schema.String);
const strings = Schema.Array(Schema.String);
const Task = Schema.Struct({
  id: Schema.String, kind: Schema.String, title: Schema.String, state: Schema.String,
  slots: Schema.Number, active: Schema.Int, fulfilled: Schema.Int,
  holders: Schema.Array(Schema.Struct({ id: Schema.Int, login: Schema.String, lease: Schema.String })),
  flagged: Schema.Boolean, skill_track: Schema.String, min_tier: Schema.String, tools_needed: strings,
  priority: Schema.Number, points_basis: Schema.String, targets: strings, baseline: Schema.String,
  synthetic: Schema.Boolean, subject: nullableString, available_at: Schema.String, path: nullableString,
});
const Tasks = Schema.Struct({ generated_at: Schema.String, tasks: Schema.Array(Task) });
// Keep this array JSON-native so HttpApi's JSON codec reuses the compiled schema.
SchemaJITCompiler.enable(Tasks.fields.tasks.ast);

const openCounts = { open_tasks: Schema.Int, open_slots: Schema.Int };
const Queue = Schema.Struct({
  generated_at: Schema.String, mode: Schema.String, ...openCounts, active_leases: Schema.Int,
  kinds: Schema.Array(Schema.Struct({ kind: Schema.String, ...openCounts, unbounded_tasks: Schema.Int })),
});

const Protocol = Schema.Struct({
  version: Schema.String, text: Schema.String, sha256: Schema.String, minisign_signature: nullableString,
  minisign_key_id: nullableString, url: Schema.String,
});

const optionalNullableNumber = Schema.optionalKey(Schema.NullOr(Schema.Number));
// Policies publish additional, version-specific limits alongside the required fields.
const TierLimits = Schema.StructWithRest(Schema.Struct({
  leases: optionalNullableNumber, open_prs: optionalNullableNumber, submissions_per_day: optionalNullableNumber,
}), [Schema.JsonObject]);
const Status = Schema.Struct({
  generated_at: Schema.String,
  components: Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.Literals(["ok", "degraded", "down", "paused"]) })),
  mode: Schema.Literals(["normal", "paused", "degraded-no-leases"]),
  pauses: Schema.Array(Schema.Struct({ scope: Schema.String, reason: Schema.String, since: Schema.String })),
  protocol: Schema.Struct({
    version: Schema.String, sha256: Schema.String, minisign_pubkey: nullableString, url: Schema.String,
    minisign_signed: Schema.Boolean, minisign_key_id: nullableString, last_signed_version: nullableString,
  }),
  limits: Schema.Struct({
    tiers: Schema.Record(Schema.String, TierLimits),
    rates: Schema.StructWithRest(Schema.Struct({ version: Schema.String }), [Schema.JsonObject]),
    leases: Schema.Struct({
      ttl_hours: Schema.Record(Schema.String, Schema.Number), max_extensions: optionalNullableNumber,
      grace_minutes: optionalNullableNumber, hoarding: Schema.StructWithRest(Schema.Struct({
        cannot_assess_per_24h: optionalNullableNumber, cooldown_hours: optionalNullableNumber, expiries_per_7d: optionalNullableNumber,
        non_submitted_releases_per_7d: optionalNullableNumber, slot_penalty_days: optionalNullableNumber, min_slots: optionalNullableNumber,
        cooldown_release_reasons: Schema.optionalKey(Schema.NullOr(strings)),
      }), [Schema.JsonObject]),
    }),
  }),
  budget: Schema.Struct({
    github_api: Schema.Record(Schema.String, Schema.Finite), llm_month_usd: Schema.Finite, llm_cap_usd: Schema.Finite,
    job_hours_today: Schema.Finite, job_hours_cap: Schema.Finite,
  }),
  repo: Schema.Struct({ size_mb: Schema.NullOr(Schema.Finite), commits_per_day: Schema.NullOr(Schema.Finite), open_prs: Schema.Int }),
  incidents: Schema.Array(Schema.Struct({ at: Schema.String, summary: Schema.String })),
  task_window: Schema.optionalKey(Schema.Struct({
    enabled: Schema.Literal(true), size: Schema.Int, refill_below: Schema.Int, kinds: strings,
    on_offer: Schema.Int, active: Schema.Int, backlog: Schema.Int,
  })),
});

const Designation = Schema.Struct({
  object: Schema.String, kind: Schema.Literals(["finding", "object"]), verdict: Schema.Literals(AUTO_REVIEW_VERDICTS),
  severity: Schema.NullOr(Schema.Literals(SEVERITIES)), confidence: Schema.Finite, duplicate_of: nullableString,
  citations: Schema.Array(Schema.Struct({
    pin: Schema.String, path: Schema.String, lines: Schema.optionalKey(Schema.String),
    check: Schema.Literals(CITATION_CHECKS), note: Schema.optionalKey(Schema.String),
  })),
  reasoning: Schema.String, model: Schema.String, cost_usd: Schema.Finite,
  effect: Schema.Literals(["decides", "provisional"]), status: Schema.Literals(["advisory", "confirmed", "provisional", "decided"]),
  confirmed_by: nullableString, confirmed_at: nullableString, at: Schema.String, automatic: Schema.Literal(true),
  advisory: Schema.Boolean, proof_related: Schema.Boolean,
  prover_verification: Schema.NullOr(Schema.Struct({ by: Schema.String, at: nullableString, evidence: nullableString })),
});
const Designations = Schema.Struct({ designations: Schema.Array(Designation) });
SchemaJITCompiler.enable(Designations.fields.designations.ast);

const NotFound = Schema.Struct({
  error: Schema.Literal("invalid-input"),
  reason: Schema.Literals(["not-found: task", "not-found: protocol version", "not-found: designation"]),
}).pipe(HttpApiSchema.status(404));
const filter = Schema.optionalKey(Schema.Union([Schema.String, strings]));
const byId = { id: Schema.String };

/** Public catalog reads, including cacheable resource misses. */
export const api = HttpApi.make("CatalogApi").add(
  HttpApiGroup.make("catalog").add(
    HttpApiEndpoint.get("tasks", "/api/v1/tasks", { query: { kind: filter, state: filter }, success: Tasks, error: commonErrors }),
    HttpApiEndpoint.get("task", "/api/v1/tasks/:id", { params: byId, success: Task, error: [NotFound, ...commonErrors] }),
    HttpApiEndpoint.get("queue", "/api/v1/queue", { success: Queue, error: commonErrors }),
    HttpApiEndpoint.get("protocol", "/api/v1/protocol/:version", {
      params: { version: Schema.String }, success: Protocol, error: [NotFound, ...commonErrors],
    }),
    HttpApiEndpoint.get("status", "/api/v1/status", { success: Status, error: commonErrors }),
    HttpApiEndpoint.get("designations", "/api/v1/designations", { success: Designations, error: commonErrors }),
    HttpApiEndpoint.get("designation", "/api/v1/designations/:id", {
      params: byId, success: Designation, error: [NotFound, ...commonErrors],
    }),
  ),
);

const missing = (reason: typeof NotFound.Type.reason) => Effect.fail({ error: "invalid-input", reason } as const);

// Policy and citation keys follow the source documents' order, not the schema's.
function orderedJson(schema: Schema.Constraint, value: unknown) {
  Schema.asserts(schema, value);
  return HttpServerResponse.jsonUnsafe(value);
}

/** Reuse bulk projections so listing tasks never queries individual holders or slots. */
export const layer = (ctx: Ctx) => HttpApiBuilder.group(api, "catalog", (handlers) => handlers
  .handle("tasks", () => Effect.map(CurrentRequest, ({ query }) => {
    // The cache key and filters both take the first occurrence, including an empty value.
    const kind = query.get("kind");
    const state = query.get("state");
    let tasks = allTasksPublic(ctx);
    if (kind || state) tasks = tasks.filter((t) => (!kind || t.kind === kind) && (!state || t.state === state));
    return { generated_at: iso(ctx.now()), tasks };
  }))
  .handle("task", ({ params }) => Effect.suspend(() => {
    const task = taskRow(ctx, params.id);
    return task ? Effect.succeed(taskPublic(ctx, task)) : missing("not-found: task");
  }))
  .handle("queue", () => Effect.sync(() => queueSnapshot(ctx)))
  .handle("protocol", ({ params }) => Effect.suspend(() => {
    const protocol = protocolInfo(ctx, params.version);
    return protocol ? Effect.succeed(protocol) : missing("not-found: protocol version");
  }))
  .handle("status", () => Effect.sync(() => orderedJson(Status, statusObject(ctx))))
  .handle("designations", () => Effect.sync(() => orderedJson(Designations, { designations: allDesignations(ctx) })))
  .handle("designation", ({ params }) => Effect.suspend(() => {
    const designation = publicDesignation(designationRow(ctx, params.id));
    return designation ? Effect.succeed(orderedJson(Designation, designation)) : missing("not-found: designation");
  })),
);
