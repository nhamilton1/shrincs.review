import { Context, Effect, Layer, Schema } from "effect";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint as Endpoint, HttpApiGroup } from "effect/http-api";
import { checkMaintainerFresh, type Auth } from "./auth.ts";
import { CurrentRequest, attemptSync, checkedOutput, finishRequest, jsonReply } from "./http-boundary.ts";
import { Mutations, mutationErrors as error, type MutationEnv } from "./mutation-boundary.ts";
import { approveRunner, control, listControls, reassign, revoke } from "./ops.ts";
import { reviewQuestions } from "./questions.ts";
import { ApiError } from "./util.ts";

const reason = Schema.Struct({ reason: Schema.String });
const params = { id: Schema.String };
const requeued = Schema.Struct({
  lease: Schema.String, task: Schema.String, slot: Schema.Number, state: Schema.Literal("requeued"), replayed: Schema.optionalKey(Schema.Boolean),
});
const revoked = Schema.Struct({
  lease: Schema.Struct({ id: Schema.String, task: Schema.String, state: Schema.Literal("revoked") }), replayed: Schema.optionalKey(Schema.Boolean),
});
const approved = Schema.Struct({ pr: Schema.Number, head_sha: Schema.String, approved: Schema.Literal(true) });
const action = Schema.Literals([
  "pause", "resume", "mode", "cap", "uncap", "redact", "flag-cluster", "unflag-cluster", "suspend", "unsuspend",
  "reimport", "throughput", "implementer-reserve", "verify-fixed", "question-review",
]);
const controlInput = Schema.StructWithRest(Schema.Struct({ action, ...reason.fields }), [Schema.Record(Schema.String, Schema.Json)]);
const changed = Schema.StructWithRest(Schema.Struct({ action }), [Schema.Record(Schema.String, Schema.Json)]);
const rows = Schema.Array(Schema.JsonObject);
const reviewed = Schema.Struct({ results: rows, pending: Schema.Int });
const listing = Schema.Struct({
  controls: rows, implementer_reservations: rows, implementer_roster_pending: rows, operator_audit: rows,
});

/** Only reassignment permits a run credential in place of a fresh maintainer session. */
export const api = HttpApi.make("AdminWrites").add(HttpApiGroup.make("adminWrites").add(
  Endpoint.post("reassign", "/api/v1/admin/leases/:id/reassign", { params, payload: reason, success: requeued, error }),
  Endpoint.post("revoke", "/api/v1/admin/leases/:id/revoke", { params, payload: reason, success: revoked, error }),
  Endpoint.post("reviewQuestions", "/api/v1/admin/questions/review", {
    payload: Schema.Struct({ decisions: rows }), success: reviewed, error,
  }),
  Endpoint.post("approve", "/api/v1/admin/prs/:pr/approve-runner", {
    params: { pr: Schema.String }, payload: Schema.Struct({ ...reason.fields, head_sha: Schema.String }), success: approved, error,
  }),
));
const controls = HttpApi.make("AdminControls").add(HttpApiGroup.make("adminControls").add(
  Endpoint.post("control", "/api/v1/admin/control", { payload: controlInput, success: changed, error }),
  Endpoint.get("list", "/api/v1/admin/controls", { success: listing, error }),
));

function makeAdministration({ ctx, requireAuth }: MutationEnv) {
  const checkReassigned = checkedOutput(requeued);
  const checkRevoked = checkedOutput(revoked);
  const checkApproved = checkedOutput(approved);
  const checkReviewed = checkedOutput(reviewed);
  const checkAction = checkedOutput(changed);
  const checkListing = checkedOutput(listing);
  const actor = (a: Auth) => a.session.role === "orchestrator" ? `orchestrator:${a.session.run_id ?? a.session.id}` : `u${a.person}`;
  // Question review validates each decision separately. Other commands require a top-level reason.
  const hasReason = Schema.is(reason);
  function withReason<A>(apply: (auth: Auth, body: typeof reason.Type, rid: string) => A) {
    return (auth: Auth, body: Record<string, unknown>, rid: string) => attemptSync(() => {
      if (!hasReason(body)) throw new ApiError("invalid-input", "reason string required");
      return apply(auth, body, rid);
    });
  }
  return {
    reassign: (id: string) => withReason((a, body, rid) => checkReassigned(reassign(ctx, actor(a), id, body, rid))),
    revoke: (id: string) => withReason((a, body, rid) => checkRevoked(revoke(ctx, actor(a), id, body, rid))),
    reviewQuestions: (a: Auth, body: Record<string, unknown>, rid: string) =>
      attemptSync(() => checkReviewed(reviewQuestions(ctx, a.person, body, rid))),
    approve: (pr: string) => withReason((a, body, rid) => checkApproved(approveRunner(ctx, a.person, Number(pr), body, rid))),
    control: withReason((a, body, rid) => checkAction(control(ctx, a.person, body, rid))),
    list: Effect.flatMap(CurrentRequest, (c) => attemptSync(() => {
      checkMaintainerFresh(ctx, requireAuth(c));
      return checkListing(listControls(ctx));
    })),
  };
}
const Administration = Context.Service<ReturnType<typeof makeAdministration>>("TaskApi.Administration");

/** ADR 0030: disabled control paths must miss routing altogether. */
export function layer(env: MutationEnv) {
  const admin = HttpApiBuilder.layer(api).pipe(Layer.provide(HttpApiBuilder.group(api, "adminWrites", (handlers) => Effect.gen(function* () {
    const service = yield* Administration;
    const mutate = yield* Mutations;
    return handlers
      .handleRaw("reassign", ({ params }) => mutate(service.reassign(params.id), "steward"))
      .handleRaw("revoke", ({ params }) => mutate(service.revoke(params.id), "maintainer"))
      .handleRaw("reviewQuestions", () => mutate(service.reviewQuestions, "maintainer"))
      .handleRaw("approve", ({ params }) => mutate(service.approve(params.pr), "maintainer"));
  }))));
  const gated = env.ctx.config.adminHttpControls ? HttpApiBuilder.layer(controls).pipe(
    Layer.provide(HttpApiBuilder.group(controls, "adminControls", (handlers) => Effect.gen(function* () {
      const service = yield* Administration;
      const mutate = yield* Mutations;
      return handlers
        .handleRaw("control", () => mutate(service.control, "maintainer"))
        .handleRaw("list", () => finishRequest(Effect.map(service.list, jsonReply)));
    }))),
  ) : Layer.empty;
  return Layer.merge(admin, gated).pipe(Layer.provide(Layer.succeed(Administration, makeAdministration(env))));
}
