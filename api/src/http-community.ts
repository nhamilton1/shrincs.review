import { Effect, Schema } from "effect";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { SchemaJITCompiler } from "effect/schema";
import type { Ctx } from "./context.ts";
import { publicProjectionJson } from "./http-public-projection.ts";
import { readErrors } from "./http-read-errors.ts";
import {
  allEntries, contextIndex, ENTRY_KINDS, IMPLEMENTER_LABEL, readIndex, snapshotSection, subjectView,
} from "./implementers.ts";
import { howToAsk, QUESTION_LABEL, questionViews } from "./questions.ts";
import { followUpItems } from "./snapshot.ts";
import { iso } from "./util.ts";

const nullableText = Schema.NullOr(Schema.String);
const strings = Schema.Array(Schema.String);
const Envelope = Schema.Struct({
  _untrusted: Schema.Literal(true), boundary: Schema.String, object_id: Schema.String,
  author_id: Schema.NullOr(Schema.Int), content: Schema.String,
});

// Keep the same field order as the snapshot projections, including nested contributor text.
const Entry = Schema.Struct({
  id: Schema.String, label: Schema.Literals([IMPLEMENTER_LABEL, "Maintainer"]), kind: Schema.Literals(ENTRY_KINDS),
  subject: Schema.String, author: Schema.Int, author_login: nullableText, version: Schema.Int,
  supersedes: nullableText, superseded_by: nullableText, category: nullableText, link: nullableText,
  round_task: nullableText, at: Schema.String, body: Envelope,
});
const Entries = Schema.Array(Entry);
const FollowUps = Schema.Array(Schema.Struct({
  id: Schema.String, source: Schema.String,
  state: Schema.Literals(["proposed", "open", "investigating", "produced-findings", "null-result", "dropped"]),
  promoted_to: nullableText, suggested_kind: Schema.String, severity_guess: nullableText,
  targets: strings, credited: Schema.Array(Schema.Int), created: Schema.String, points: Schema.Literal(0),
  title: Envelope, question: Envelope, why: Envelope,
}));
const PriorityProposals = Schema.Array(Schema.Struct({
  ...Entry.fields, state: Schema.Literals(["open", "proposed"]), task: nullableText, priority: Schema.Literal(true),
}));
const Implementer = Schema.Struct({
  generated_at: Schema.String,
  roster: Schema.Array(Schema.Struct({
    id: Schema.Int, login: nullableText,
    // Membership may expire between listing the roster and projecting the person's public fields.
    label: Schema.optionalKey(Schema.Literal(IMPLEMENTER_LABEL)), scope: Schema.optionalKey(strings),
    source: Schema.optionalKey(Schema.Literals(["roster", "accepted"])), since: Schema.optionalKey(Schema.String),
    expires: Schema.optionalKey(nullableText), affiliation: Schema.optionalKey(nullableText),
  })),
  entries: Entries,
  reads: Schema.Struct({
    same_time_same_data: Schema.Literal(true), note: Schema.String,
    reads: Schema.Struct({
      bulk_export: Schema.String, snapshot: Schema.String, review_rationale: Schema.String, ci_and_job_logs: Schema.String,
      unmerged_intake: Schema.String, leads_and_follow_ups: Schema.String, audit_log: Schema.String, watch_feeds: Schema.String,
    }),
    never: strings,
  }),
});
const Subject = Schema.Struct({
  subject: Schema.String, label: Schema.Literal(IMPLEMENTER_LABEL),
  fix_status: Schema.Literals(["reported", "implementer-context", "addressed-upstream", "verified-fixed"]),
  outcome_unchanged: Schema.Literal(true), context: Entries, addressed: Entries, verified_fixed: Entries,
  second_looks: Schema.Struct({
    requests: Entries,
    rounds: Schema.Array(Schema.Struct({
      task: Schema.String, round: Schema.NullOr(Schema.Int), state: Schema.String, opened_at: Schema.String,
    })),
  }),
  note: Schema.String,
});
const Questions = Schema.Array(Schema.Struct({
  id: Schema.String, label: Schema.Literal(QUESTION_LABEL), asker: Schema.Int, asker_login: nullableText,
  at: Schema.String, targets: strings, task: nullableText, task_state: nullableText,
  state: Schema.Literals(["open", "closed"]), priority: Schema.NullOr(Schema.Number),
  title: Envelope, question: Envelope, why: Schema.NullOr(Envelope),
}));
const Ask = Schema.Struct({
  route: Schema.String, mcp: Schema.String, auth: Schema.String, who: Schema.String,
  body: Schema.Struct({ title: Schema.String, question: Schema.String, why: Schema.String, targets: Schema.String, lease: Schema.String }),
  limits: Schema.Struct({
    per_person_per_utc_day: Schema.NullOr(Schema.Int),
    implementers_and_maintainers: Schema.String,
    queued_per_person_per_utc_day: Schema.Int,
    queue_max_pending: Schema.Int,
    open: Schema.Boolean,
  }),
  result: Schema.String,
});
const ContextIndex = Schema.Record(Schema.String, Schema.Array(Schema.Struct({
  id: Schema.String, at: Schema.String, superseded_by: nullableText,
})));

for (const rows of [Entries, FollowUps, PriorityProposals, Questions]) SchemaJITCompiler.enable(rows.ast);

/** Public community reads (ADRs 0016, 0025, 0039). An unknown subject still has an empty public view. */
export const api = HttpApi.make("CommunityApi").add(
  HttpApiGroup.make("community").add(
    HttpApiEndpoint.get("followUps", "/api/v1/follow-ups", {
      success: Schema.Struct({ generated_at: Schema.String, follow_ups: FollowUps, priority_proposals: PriorityProposals }),
      error: readErrors,
    }),
    HttpApiEndpoint.get("implementer", "/api/v1/implementer", { success: Implementer, error: readErrors }),
    HttpApiEndpoint.get("subject", "/api/v1/implementer/subjects/:id", {
      params: { id: Schema.String }, success: Subject, error: readErrors,
    }),
    HttpApiEndpoint.get("questions", "/api/v1/questions", {
      success: Schema.Struct({ generated_at: Schema.String, questions: Questions, ask: Ask }),
      error: readErrors,
    }),
    HttpApiEndpoint.get("focus", "/api/v1/implementer/focus", { success: Schema.Struct({ proposals: Entries }), error: readErrors }),
    HttpApiEndpoint.get("contextIndex", "/api/v1/implementer/context-index", {
      success: Schema.Struct({ generated_at: Schema.String, context: ContextIndex }),
      error: readErrors,
    }),
  ),
);

/** Reuse the snapshot projections so public reads share their ordering, live state and envelope boundaries. */
export const layer = (ctx: Ctx) => HttpApiBuilder.group(api, "community", (handlers) => handlers.handleAll({
  followUps: ({ endpoint }) => Effect.sync(() => publicProjectionJson(endpoint, {
    generated_at: iso(ctx.now()), follow_ups: followUpItems(ctx),
    priority_proposals: allEntries(ctx, "kind = 'focus'").map((e) => ({
      ...e, state: e.round_task ? "open" : "proposed", task: e.round_task, priority: true,
    } as const)),
  })),
  implementer: ({ endpoint }) => Effect.sync(() => publicProjectionJson(endpoint, {
    generated_at: iso(ctx.now()), ...snapshotSection(ctx), reads: readIndex(),
  })),
  subject: ({ endpoint, params }) => Effect.sync(() => publicProjectionJson(endpoint, subjectView(ctx, params.id))),
  questions: ({ endpoint }) => Effect.sync(() => publicProjectionJson(endpoint, {
    generated_at: iso(ctx.now()), questions: questionViews(ctx), ask: howToAsk(ctx),
  })),
  focus: ({ endpoint }) => Effect.sync(() => publicProjectionJson(endpoint, { proposals: allEntries(ctx, "kind = 'focus'") })),
  contextIndex: () => Effect.sync(() => ({ generated_at: iso(ctx.now()), context: contextIndex(ctx) })),
}));
