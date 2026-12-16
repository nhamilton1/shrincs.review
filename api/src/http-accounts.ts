import { THROUGHPUT_KEYS, TIERS } from "@shrincs/checker";
import { Effect, Layer, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { SchemaJITCompiler } from "effect/schema";
import { listSessions, type Auth } from "./auth.ts";
import type { Ctx } from "./context.ts";
import { CurrentRequest, type TaskRequest } from "./http-boundary.ts";
import { readErrors } from "./http-read-errors.ts";
import { attention } from "./leases.ts";
import { me } from "./ops.ts";
import { TaskReads, taskReadLayer } from "./task-reads.ts";
import { LedgerEntry } from "./ledger-reads.ts";
import { sqliteReadLayer } from "./sqlite-reads.ts";
import { ApiError } from "./util.ts";

const tier = Schema.Literals(TIERS);
const scope = Schema.Array(Schema.String);
const Account = Schema.Struct({
  id: Schema.Int,
  login: Schema.String,
  tier,
  eligible: Schema.Boolean,
  tier_source: Schema.Literals(["computed", "exception", "maintainer"]),
  missing_requirements: Schema.Array(Schema.Struct({
    requirement: Schema.Literals(["account_age_days", "min_contributions", "min_distinct_months"]),
    current: Schema.Number, required: Schema.Number,
  })),
  recheck_after: Schema.NullOr(Schema.String),
  next_action: Schema.Union([
    Schema.Struct({ code: Schema.Literal("request-exception"), url: Schema.String, questions_url: Schema.String }),
    Schema.Struct({ code: Schema.Literal("first-task"), url: Schema.String, task: Schema.String, kind: Schema.String }),
    Schema.Struct({ code: Schema.Literal("next-task"), url: Schema.String }),
  ]),
  effective_tier: tier,
  // Stored inputs and capability profiles retain fields from earlier policy versions.
  tier_inputs: Schema.JsonObject,
  probation: Schema.Boolean,
  limits: Schema.Struct({
    leases: Schema.Number, max_picked_leases: Schema.Number, open_prs: Schema.Number, submissions_per_day: Schema.NullOr(Schema.Number),
    lease_penalty: Schema.Boolean,
    throughput: Schema.Struct({
      profile: Schema.NullOr(Schema.Struct({
        name: Schema.String, expires: Schema.String, source: Schema.Literals(["governance", "control", "earned"]),
      })),
      limits: Schema.Record(Schema.Literals(THROUGHPUT_KEYS), Schema.NullOr(Schema.Number)),
    }),
  }),
  counters: Schema.Struct({
    active_leases: Schema.Int, non_submitted_releases_24h: Schema.Int, fulfilled_leases: Schema.Int,
  }),
  quota_state: Schema.Struct({
    sourcing_tasks: Schema.Struct({
      used: Schema.Number, cap: Schema.Number, concurrent_active: Schema.Number, concurrent_cap: Schema.Number, resets_at: Schema.String,
    }),
    picked_leases: Schema.Struct({ active: Schema.Number, pending: Schema.Number, max: Schema.Number, remaining: Schema.Number }),
  }),
  cooldown_until: Schema.NullOr(Schema.String),
  badge: Schema.Boolean,
  maintainer: Schema.Boolean,
  exception: Schema.NullOr(Schema.Struct({ tier, issue: Schema.Int, expires: Schema.String })),
  capability: Schema.JsonObject,
  eligible_tracks: Schema.Array(Schema.String),
  implementer: Schema.NullOr(Schema.Struct({
    scope, source: Schema.Literals(["roster", "accepted"]), since: Schema.String,
    expires: Schema.NullOr(Schema.String), affiliation: Schema.NullOr(Schema.String),
  })),
  implementer_offer: Schema.NullOr(Schema.Struct({
    role: Schema.String, message: Schema.String, scope, optional: Schema.Literal(true),
    accept: Schema.String, decline: Schema.String, about: Schema.String,
  })),
});

const Attention = Schema.Struct({
  blocking_obligations: Schema.Array(Schema.Struct({
    kind: Schema.Literals(["failing-pr", "overdue-lease", "stale-lease", "stuck-lease", "task-already-answered", "answer-in-review"]),
    object: Schema.String, since: Schema.String, blocks_leasing: Schema.Boolean, detail: Schema.optionalKey(Schema.String),
  })),
  advisory_queues: Schema.Array(Schema.Struct({
    kind: Schema.String, items: Schema.Array(Schema.String), total: Schema.Int,
  })),
});

const Ledger = Schema.Struct({
  generated_at: Schema.String,
  ledger_entry_count: Schema.Int,
  ledger_max_seq: Schema.NullOr(Schema.Int),
  entries: Schema.Array(LedgerEntry),
  total_centipoints: Schema.Number,
  holds: Schema.Tuple([]),
  policy_version: Schema.String,
});
SchemaJITCompiler.enable(Ledger.fields.entries.ast);

const Sessions = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({
    session_id: Schema.String,
    role: Schema.Literals(["contributor", "maintainer", "orchestrator"]),
    channel: Schema.Literals(["device", "browser", "run"]),
    created_at: Schema.String, access_expires_at: Schema.String, refresh_expires_at: Schema.NullOr(Schema.String),
    current: Schema.Boolean,
  })),
});

const Unauthenticated = Schema.Struct({
  error: Schema.Literal("unauthenticated"), reason: Schema.optionalKey(Schema.String),
}).pipe(HttpApiSchema.status(401));
const accountErrors = [Unauthenticated, ...readErrors] as const;

/** Private account reads, including the browser alias for listing sessions. */
export const api = HttpApi.make("AccountsApi").add(
  HttpApiGroup.make("accounts").add(
    HttpApiEndpoint.get("me", "/api/v1/me", { success: Account, error: accountErrors }),
    HttpApiEndpoint.get("attention", "/api/v1/me/attention", { success: Attention, error: accountErrors }),
    HttpApiEndpoint.get("ledger", "/api/v1/me/ledger", { success: Ledger, error: accountErrors }),
    HttpApiEndpoint.get("sessions", "/api/v1/auth/sessions", { success: Sessions, error: accountErrors }),
    HttpApiEndpoint.get("sessionsAlias", "/auth/sessions", { success: Sessions, error: accountErrors }),
  ),
);

// HttpApi's default text encoder adds Content-Length; the original Web responses omit it, including on HEAD.
function accountJson(body: unknown, status = 200, headers?: Record<string, string>) {
  return HttpServerResponse.raw(JSON.stringify(body), { status, contentType: "application/json", ...(headers ? { headers } : {}) });
}

const encodeUnauthenticated = Schema.encodeUnknownEffect(Unauthenticated);

/** Authenticate once per request before reading any private state or synchronizing account standing. */
export const layer = (ctx: Ctx, requireAuth: (c: TaskRequest) => Auth) =>
  HttpApiBuilder.group(api, "accounts", (handlers) => Effect.gen(function* () {
    const reads = yield* TaskReads;
    const read = (schema: Schema.Encoder<unknown>, account: (auth: Auth, requestId: string) => Effect.Effect<unknown, unknown>) => {
      const encode = Schema.encodeUnknownEffect(schema);
      const response = Effect.gen(function* () {
        const request = yield* CurrentRequest;
        const operation = yield* Effect.try({
          try: () => account(requireAuth(request), request.requestId),
          catch: (cause) => cause,
        });
        return accountJson(yield* encode(yield* operation));
      }).pipe(
        Effect.catchIf((e) => e instanceof ApiError, (e) => {
          const hdrs = e.retryAfter !== undefined ? { "Retry-After": String(e.retryAfter) } : undefined;
          return e.category === "unauthenticated" && e.httpStatus === 401 && e.retryAfter === undefined
            ? Effect.map(encodeUnauthenticated(e.toJSON()), (body) => accountJson(body, e.httpStatus))
            : Effect.succeed(accountJson(e.toJSON(), e.httpStatus, hdrs));
        }),
        Effect.orDie,
      );
      return () => response;
    };
    const sessions = read(Sessions, (a) => Effect.succeed({ sessions: listSessions(ctx, a.person, a.session.id) }));
    return handlers.handleAll({
      me: read(Account, (a, requestId) => Effect.succeed(me(ctx, a.person, requestId))),
      attention: read(Attention, (a) => Effect.succeed(attention(ctx, a.person))),
      ledger: read(Ledger, (a) => reads.ledger(a.person)),
      sessions,
      sessionsAlias: sessions,
    });
  })).pipe(Layer.provide(taskReadLayer(ctx)), Layer.provide((ctx.sqliteReadLayer ?? sqliteReadLayer)(ctx.db)));
