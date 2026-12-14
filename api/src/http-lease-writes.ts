import { AUTONOMY } from "@shrincs/checker";
import { Context, Effect, Layer, Schema, Struct } from "effect";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint as Endpoint, HttpApiGroup } from "effect/http-api";
import { attemptSync, checkedOutput } from "./http-boundary.ts";
import {
  LeaseRow, claimTask, extend, heartbeat, leaseRow, linkSubmission, nextTask, postNote, release, reserveIds, settleLease, sweepIfStale,
} from "./leases.ts";
import { Mutations, mutationErrors as error, type MutationEnv } from "./mutation-boundary.ts";
import { sourcingDone } from "./replenish.ts";
import { isSchnitzel } from "./throughput.ts";
import { notFound } from "./util.ts";

const params = { id: LeaseRow.fields.id };
const strings = Schema.Array(Schema.String);
const optionalText = Schema.optionalKey(Schema.String);
const optionalNumber = Schema.optionalKey(Schema.Number);
const optionalGuardrailFlag = Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literals(["yes", "no"])]));
const optionalGuardrailNote = Schema.optionalKey(Schema.NullOr(Schema.String));
const heartbeatInput = Schema.Struct({ cursor: optionalNumber, seq: optionalNumber });
const heartbeatNumber = Schema.is(Schema.Number);
const agentDeclarationSchema = Schema.Struct({
  tool: Schema.String, model: Schema.String, autonomy: Schema.Literals(AUTONOMY),
  operator_reviewed: Schema.Union([Schema.Boolean, Schema.Literals(["yes", "no"])]),
  protocol_version: Schema.String,
  guardrail_encountered: optionalGuardrailFlag,
  guardrail_note: optionalGuardrailNote,
  subagents: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({
    model: Schema.String, tool: optionalText, role: optionalText,
  })))),
});
const partialGuardrailAgent = Schema.optionalKey(Schema.Union([
  agentDeclarationSchema,
  Schema.Struct({ guardrail_encountered: optionalGuardrailFlag, guardrail_note: optionalGuardrailNote }),
]));
const dispatch = {
  agent: agentDeclarationSchema,
  profile: Schema.optionalKey(Schema.JsonObject),
};
const lease = Schema.Struct({
  ...Struct.pick(LeaseRow.fields, [
    "id", "task", "slot", "holder", "kind", "state", "issued_at", "last_heartbeat_at", "expires_at", "hard_deadline",
    "extensions_used", "points_locked", "release_reason",
  ]),
  holder_login: Schema.String, agent_declared: Schema.JsonObject, reserved_ids: strings, submissions: strings,
  public_reason: Schema.optionalKey(Schema.Union([Schema.String, Schema.JsonObject])),
});
const packet = Schema.Struct({
  boundary: Schema.String, lease, reserved_ids: strings,
  task: Schema.Struct({ id: Schema.String, kind: Schema.String, title: Schema.Union([Schema.String, Schema.JsonObject]), targets: strings }),
  heartbeat: Schema.Struct({ interval_minutes: Schema.Number, min_interval_minutes: Schema.Number }),
  notes: Schema.Array(Schema.JsonObject),
});
const pulse = Schema.Struct({
  boundary: Schema.String, state: Schema.String, signal: Schema.Literals(["continue", "stop", "baseline-updated-finish-or-release"]),
  lease, notes: Schema.Array(Schema.JsonObject), cursor: Schema.Number,
  task_warning: Schema.optionalKey(Schema.Struct({
    kind: Schema.Literals(["task-already-answered", "answer-in-review"]), detail: Schema.String,
    answers: Schema.optionalKey(strings), prs: Schema.Array(Schema.Int), since: optionalText,
  })),
});
const extension = Schema.Struct({ lease, replayed: Schema.Boolean });
const released = Schema.Struct({
  lease, replayed: Schema.optionalKey(Schema.Boolean), cooldown_until: optionalText,
  task_flagged: Schema.optionalKey(Schema.Boolean), task_retired: Schema.optionalKey(Schema.Boolean),
  guardrail: Schema.optionalKey(Schema.Struct({
    paid: Schema.Number, next: Schema.String,
    unpaid: Schema.optionalKey(Schema.Literals(["pay-off", "no-outcome-note", "already-paid-for-task", "daily-cap"])),
  })),
});
const note = Schema.Struct({
  boundary: Schema.String, seq: Schema.Number, type: Schema.String, at: Schema.String,
  flags: Schema.Array(Schema.Json), content: Schema.JsonObject,
  guardrail_encountered: Schema.optionalKey(Schema.Boolean), guardrail_note: optionalText,
});
const sourced = Schema.Struct({
  lease: Schema.String, task: Schema.String, lease_state: Schema.Literal("fulfilled"),
  accepted_under_lease: Schema.Number, paid_centipoints: Schema.Number,
});
const submission = Schema.Struct({
  lease: Schema.String, pr: Schema.Number, state: Schema.String, receipt_time: Schema.String,
  claim_hash: Schema.String, closing: Schema.Boolean, flags: Schema.optionalKey(strings),
  guardrail_encountered: Schema.optionalKey(Schema.Boolean), guardrail_note: optionalText,
});
const reservation = Schema.Struct({ ids: strings, lease: Schema.NullOr(Schema.String) });

/** Protocol aliases are part of the contract; the transaction owns precedence and holder checks. */
export const api = HttpApi.make("LeaseWrites").add(HttpApiGroup.make("leaseWrites").add(
  Endpoint.post("next", "/api/v1/leases/next", { payload: Schema.Struct(dispatch), success: packet, error }),
  Endpoint.post("claim", "/api/v1/leases/claim", {
    payload: Schema.Struct({ ...dispatch, task: optionalText, task_id: optionalText }), success: packet, error,
  }),
  Endpoint.post("heartbeat", "/api/v1/leases/:id/heartbeat", {
    params, payload: heartbeatInput, success: pulse, error,
  }),
  Endpoint.post("extend", "/api/v1/leases/:id/extend", {
    params, payload: Schema.Struct({ seq: optionalNumber }), success: extension, error,
  }),
  Endpoint.post("notes", "/api/v1/leases/:id/notes", {
    params,
    payload: Schema.Struct({
      type: Schema.String, content: optionalText, text: optionalText,
      agent: partialGuardrailAgent, guardrail_encountered: optionalGuardrailFlag, guardrail_note: optionalGuardrailNote,
    }),
    success: note, error,
  }),
  Endpoint.post("release", "/api/v1/leases/:id/release", {
    params, payload: Schema.Struct({ reason: Schema.String }), success: released, error,
  }),
  Endpoint.post("sourcingDone", "/api/v1/leases/:id/sourcing-done", { params, success: sourced, error }),
  Endpoint.post("submit", "/api/v1/leases/:id/submissions", {
    params, payload: Schema.Struct({
      pr: optionalNumber, pr_url: optionalText, finding_id: optionalText, claim: optionalText,
      evidence: optionalText, targets: Schema.optionalKey(strings), closing: Schema.optionalKey(Schema.Boolean),
      agent: partialGuardrailAgent, guardrail_encountered: optionalGuardrailFlag, guardrail_note: optionalGuardrailNote,
    }), success: submission, error,
  }),
  Endpoint.post("reserve", "/api/v1/ids/reserve", {
    payload: Schema.Struct({ prefix: Schema.String, count: optionalNumber, lease: optionalText }), success: reservation, error,
  }),
));

function makeLeaseWrites({ ctx, limiter, nowMs, personLimit, getRates }: MutationEnv) {
  const work = checkedOutput(packet);
  const beat = checkedOutput(pulse);
  const extended = checkedOutput(extension);
  const posted = checkedOutput(note);
  const ended = checkedOutput(released);
  const done = checkedOutput(sourced);
  const linked = checkedOutput(submission);
  const reserved = checkedOutput(reservation);
  type Body = Record<string, unknown>;
  return {
    next: (person: number, body: Body, rid: string) => attemptSync(() => {
      if (!isSchnitzel(person)) {
        const gap = personLimit(person, "next_task_min_interval_seconds", getRates().next_task_min_interval_seconds ?? 10);
        limiter.interval(`next:${person}`, gap * 1000, nowMs(), "next-task-interval");
      }
      sweepIfStale(ctx);
      return work(nextTask(ctx, person, body, rid));
    }),
    claim: (person: number, body: Body, rid: string) => attemptSync(() => {
      sweepIfStale(ctx);
      return work(claimTask(ctx, person, body, rid));
    }),
    heartbeat: (person: number, id: string, body: typeof heartbeatInput.Type, rid: string) => attemptSync(() => {
      settleLease(ctx, id);
      return beat(heartbeat(ctx, person, id, body, rid));
    }),
    extend: (person: number, id: string, body: Body, rid: string) => attemptSync(() => extended(extend(ctx, person, id, body, rid))),
    notes: (person: number, id: string, body: Body, rid: string) => attemptSync(() => posted(postNote(ctx, person, id, body, rid))),
    release: (person: number, id: string, body: Body, rid: string) => attemptSync(() => ended(release(ctx, person, id, body, rid))),
    sourcingDone: (person: number, id: string, rid: string) => attemptSync(() => done(sourcingDone(ctx, person, id, rid))),
    submit: (person: number, id: string, body: Body, rid: string) => attemptSync(() => {
      settleLease(ctx, id);
      const row = leaseRow(ctx, id);
      if (!row || row.holder !== person) throw notFound("lease");
      return linked(linkSubmission(ctx, `u${person}`, row, body, rid));
    }),
    reserve: (person: number, body: Body, rid: string) => attemptSync(() => reserved(reserveIds(ctx, person, body, rid))),
  };
}

const LeaseWrites = Context.Service<ReturnType<typeof makeLeaseWrites>>("TaskApi.LeaseWrites");

/** Sweeps, ownership checks and writes stay in the same synchronous turn. */
export const layer = (env: MutationEnv) => HttpApiBuilder.layer(api).pipe(
  Layer.provide(HttpApiBuilder.group(api, "leaseWrites", (handlers) => Effect.gen(function* () {
    const run = yield* Mutations;
    const service = yield* LeaseWrites;
    return handlers
      .handleRaw("next", () => run((a, b, rid) => service.next(a.person, b, rid)))
      .handleRaw("claim", () => run((a, b, rid) => service.claim(a.person, b, rid)))
      .handleRaw("heartbeat", ({ params: { id } }) => run((a, b, rid) => {
        // A nonnumeric field has always meant "not supplied", independently for each counter.
        return service.heartbeat(a.person, id, {
          cursor: heartbeatNumber(b.cursor) ? b.cursor : undefined,
          seq: heartbeatNumber(b.seq) ? b.seq : undefined,
        }, rid);
      }))
      .handleRaw("extend", ({ params: { id } }) => run((a, b, rid) => service.extend(a.person, id, b, rid)))
      .handleRaw("notes", ({ params: { id } }) => run((a, b, rid) => service.notes(a.person, id, b, rid)))
      .handleRaw("release", ({ params: { id } }) => run((a, b, rid) => service.release(a.person, id, b, rid)))
      .handleRaw("sourcingDone", ({ params: { id } }) => run((a, _, rid) => service.sourcingDone(a.person, id, rid)))
      .handleRaw("submit", ({ params: { id } }) => run((a, b, rid) => service.submit(a.person, id, b, rid)))
      .handleRaw("reserve", () => run((a, b, rid) => service.reserve(a.person, b, rid)));
  }))),
  Layer.provide(Layer.succeed(LeaseWrites, makeLeaseWrites(env))),
);
