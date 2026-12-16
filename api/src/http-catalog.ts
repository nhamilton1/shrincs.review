import { AUTO_REVIEW_VERDICTS, CITATION_CHECKS, SEVERITIES } from "@shrincs/checker";
import { Effect, Layer, Schema } from "effect";
import { publicProjectionJson } from "./http-public-projection.ts";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { SchemaJITCompiler } from "effect/schema";
import { allDesignations, claimedSeverityOf, designationRow, publicDesignation } from "./autoreview.ts";
import type { Ctx } from "./context.ts";
import { CurrentRequest } from "./http-boundary.ts";
import { readErrors } from "./http-read-errors.ts";
import { TaskReads, taskReadLayer } from "./task-reads.ts";
import { protocolInfo, statusObject } from "./snapshot.ts";
import { iso } from "./util.ts";
import { PublicTaskSlots } from "./task-slots.ts";

const nullableString = Schema.NullOr(Schema.String);
const optionalNullableNumber = Schema.optionalKey(Schema.NullOr(Schema.Number));
const strings = Schema.Array(Schema.String);
const Task = Schema.Struct({
  id: Schema.String, kind: Schema.String, title: Schema.String, state: Schema.String,
  backlog: Schema.optionalKey(Schema.Literal(true)),
  withheld: Schema.optionalKey(Schema.Literals(["answered", "answer-in-review", "in-progress", "guardrail-held"])),
  slots: Schema.Int, active: Schema.Int, fulfilled: Schema.Int,
  holders: Schema.Array(Schema.Struct({ id: Schema.Int, login: Schema.String, lease: Schema.String })),
  flagged: Schema.Boolean, skill_track: Schema.String, min_tier: Schema.String, tools_needed: strings,
  priority: Schema.Finite, points_basis: Schema.String, targets: strings, baseline: Schema.String,
  synthetic: Schema.Boolean, subject: nullableString, available_at: Schema.String, path: nullableString,
});
// Compact rows preserve legacy text slots/priority the same way the full public catalog does.
const CompactTask = Schema.Struct({
  id: Schema.String, kind: Schema.String, priority: Schema.Union([Schema.Finite, Schema.String]), campaign: nullableString,
  skill_track: Schema.String, slots: PublicTaskSlots, active: Schema.Int, fulfilled: Schema.Int, title: Schema.String,
});
const Tasks = Schema.Struct({
  generated_at: Schema.String,
  tasks: Schema.Array(Task),
  total: Schema.optionalKey(Schema.Int),
  next_cursor: Schema.optionalKey(nullableString),
});
const CompactTasks = Schema.Struct({
  generated_at: Schema.String,
  tasks: Schema.Array(CompactTask),
  total: Schema.optionalKey(Schema.Int),
  next_cursor: Schema.optionalKey(nullableString),
});
const TaskSummary = Schema.Struct({
  generated_at: Schema.String,
  total: Schema.Int,
  by_kind: Schema.Record(Schema.String, Schema.Int),
  by_campaign: Schema.Record(Schema.String, Schema.Int),
  by_priority_bucket: Schema.Record(Schema.String, Schema.Int),
});
// Compile the large array for the public projection check.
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

// Policies publish additional, version-specific limits alongside the required fields.
const TierLimits = Schema.StructWithRest(Schema.Struct({
  leases: optionalNullableNumber, open_prs: optionalNullableNumber, submissions_per_day: optionalNullableNumber,
}), [Schema.JsonObject]);
const RatesVersion = Schema.Struct({ limits: Schema.Struct({ rates: Schema.Struct({ version: Schema.String }) }) });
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
      ttl_hours: Schema.Record(Schema.String, Schema.Finite), max_extensions: optionalNullableNumber,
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
const InvalidTasksQuery = Schema.Struct({
  error: Schema.Literal("invalid-input"),
  reason: Schema.String,
}).pipe(HttpApiSchema.status(400));
const filter = Schema.optionalKey(Schema.Union([Schema.String, strings]));
const byId = { id: Schema.String };

/** Default page size for opt-in GET /api/v1/tasks pagination when `limit` is omitted or empty. */
export const TASKS_PAGE_DEFAULT = 100;
/** Maximum accepted `limit` for opt-in GET /api/v1/tasks pagination. */
export const TASKS_PAGE_MAX = 500;

/** Public catalog reads, including cacheable resource misses. */
export const api = HttpApi.make("CatalogApi").add(
  HttpApiGroup.make("catalog").add(
    HttpApiEndpoint.get("tasks", "/api/v1/tasks", {
      query: {
        claimable: filter, kind: filter, state: filter, limit: filter, cursor: filter,
        min_priority: filter, campaign: filter, fields: filter,
      },
      success: [Tasks, CompactTasks], error: [InvalidTasksQuery, ...readErrors],
    }),
    HttpApiEndpoint.get("tasksSummary", "/api/v1/tasks/summary", { success: TaskSummary, error: readErrors }),
    HttpApiEndpoint.get("task", "/api/v1/tasks/:id", { params: byId, success: Task, error: [NotFound, ...readErrors] }),
    HttpApiEndpoint.get("queue", "/api/v1/queue", { success: Queue, error: readErrors }),
    HttpApiEndpoint.get("protocol", "/api/v1/protocol/:version", {
      params: { version: Schema.String }, success: Protocol, error: [NotFound, ...readErrors],
    }),
    HttpApiEndpoint.get("status", "/api/v1/status", { success: Status, error: readErrors }),
    HttpApiEndpoint.get("designations", "/api/v1/designations", { success: Designations, error: readErrors }),
    HttpApiEndpoint.get("designation", "/api/v1/designations/:id", {
      params: byId, success: Designation, error: [NotFound, ...readErrors],
    }),
  ),
);

const missing = (reason: typeof NotFound.Type.reason) => Effect.fail({ error: "invalid-input", reason } as const);
const invalidQuery = (reason: string) => Effect.fail({ error: "invalid-input", reason } as const);

/** Reuse bulk projections so listing tasks never queries individual holders or slots. */
export const layer = (ctx: Ctx) => HttpApiBuilder.group(api, "catalog", (handlers) => Effect.gen(function* () {
  const reads = yield* TaskReads;
  return handlers
  .handle("tasks", ({ endpoint }) => Effect.gen(function* () {
    const { query } = yield* CurrentRequest;
    // The cache key and filters both take the first occurrence, including an empty value.
    const kind = query.get("kind");
    const state = query.get("state");
    const claimable = query.get("claimable");
    const onlyClaimable = claimable === "true" || claimable === "1";
    const rawLimit = query.get("limit");
    const rawCursor = query.get("cursor");
    const paginated = (rawLimit !== null && rawLimit !== "") || (rawCursor !== null && rawCursor !== "");
    let limit: number | undefined;
    let offset = 0;
    if (paginated) {
      if (rawLimit !== null && rawLimit !== "") {
        const n = Number(rawLimit);
        if (!Number.isInteger(n) || n < 1 || n > TASKS_PAGE_MAX) {
          return yield* invalidQuery(`limit: integer 1..${TASKS_PAGE_MAX}`);
        }
        limit = n;
      } else {
        limit = TASKS_PAGE_DEFAULT;
      }
      if (rawCursor !== null && rawCursor !== "") {
        const match = /^c([0-9]{1,6})$/.exec(rawCursor);
        if (!match) return yield* invalidQuery("cursor: c<offset> from next_cursor");
        offset = Number(match[1]);
      }
    }
    const rawMinPriority = query.get("min_priority");
    let minPriority: number | undefined;
    if (rawMinPriority !== null && rawMinPriority !== "") {
      const n = Number(rawMinPriority);
      if (!Number.isFinite(n)) return yield* invalidQuery("min_priority: finite number");
      minPriority = n;
    }
    const rawCampaign = query.get("campaign");
    const campaign = rawCampaign !== null && rawCampaign !== "" ? rawCampaign : undefined;
    const rawFields = query.get("fields");
    let fields: "compact" | undefined;
    if (rawFields !== null && rawFields !== "") {
      if (rawFields !== "compact") return yield* invalidQuery("fields: compact");
      fields = "compact";
    }
    // Filter and page before public projection, so discarded rows are never projected.
    const page = kind || state || onlyClaimable || paginated || minPriority !== undefined || campaign !== undefined || fields !== undefined
      ? yield* Effect.orDie(reads.catalogPage({
          kind: kind ?? undefined, state: state ?? undefined, claimable: onlyClaimable, offset, limit,
          minPriority, campaign, fields,
        }))
      : { tasks: yield* Effect.orDie(reads.catalog()), total: 0 };
    const generatedAt = iso(ctx.now());
    if (!paginated) return publicProjectionJson(endpoint, { generated_at: generatedAt, tasks: page.tasks });
    const nextOffset = offset + page.tasks.length;
    return publicProjectionJson(endpoint, {
      generated_at: generatedAt,
      total: page.total,
      next_cursor: nextOffset < page.total ? `c${nextOffset}` : null,
      tasks: page.tasks,
    });
  }))
  .handle("tasksSummary", ({ endpoint }) => Effect.gen(function* () {
    const summary = yield* Effect.orDie(reads.summary());
    return publicProjectionJson(endpoint, { generated_at: iso(ctx.now()), ...summary });
  }))
  .handle("task", ({ endpoint, params }) => Effect.gen(function* () {
    const [task] = yield* Effect.orDie(reads.catalog(params.id));
    return task ? publicProjectionJson(endpoint, task) : yield* missing("not-found: task");
  }))
  .handle("queue", ({ endpoint }) => Effect.map(Effect.orDie(reads.queue), (queue) => publicProjectionJson(endpoint, queue)))
  .handle("protocol", ({ params }) => Effect.suspend(() => {
    const protocol = protocolInfo(ctx, params.version);
    return protocol ? Effect.succeed(protocol) : missing("not-found: protocol version");
  }))
  .handle("status", ({ endpoint }) => Effect.sync(() => {
    const status = statusObject(ctx);
    // A malformed rates version invalidates the contract; policy extensions remain public.
    Schema.asserts(RatesVersion, status);
    return publicProjectionJson(endpoint, status);
  }))
  .handle("designations", ({ endpoint }) => Effect.sync(() => publicProjectionJson(endpoint, { designations: allDesignations(ctx) })))
  .handle("designation", ({ endpoint, params }) => Effect.suspend(() => {
    const designation = publicDesignation(designationRow(ctx, params.id), claimedSeverityOf(ctx.repo, params.id));
    return designation ? Effect.succeed(publicProjectionJson(endpoint, designation)) : missing("not-found: designation");
  }));
})).pipe(Layer.provide(taskReadLayer(ctx)));
