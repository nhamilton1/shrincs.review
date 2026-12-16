import { Context, Effect, Layer, Schema } from "effect";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint as Endpoint, HttpApiGroup } from "effect/http-api";
import type { Auth } from "./auth.ts";
import { BUG_COMPONENTS, BUG_FREQUENCIES, BUG_KINDS, BUG_SEVERITIES, configuredFileBugEffect } from "./bugreport.ts";
import type { Ctx } from "./context.ts";
import { attemptSync, checkedOutput } from "./http-boundary.ts";
import { addAddressed, addAnswer, addContext, proposeFocus, requestSecondLook, respond } from "./implementers.ts";
import { Mutations, mutationErrors as error } from "./mutation-boundary.ts";
import { acceptAnswer, confirmHuman, report, updateProfile } from "./ops.ts";
import { askQuestion } from "./questions.ts";
import { ApiError } from "./util.ts";

const strings = Schema.Array(Schema.String);
const text = Schema.optionalKey(Schema.String);
const list = Schema.optionalKey(strings);
const capability = {
  tracks: list, skill_tracks: list, tools: list, languages: list, time_budget_minutes: Schema.optionalKey(Schema.Number),
};
const profile = Schema.Struct({ capability: Schema.Struct({
  tracks: strings, tools: strings, languages: strings, time_budget_minutes: Schema.NullOr(Schema.Number),
}) });
const accepted = Schema.Struct({ implementer: Schema.Literal(true), scope: strings, roster: Schema.String });
const declined = Schema.Struct({ implementer: Schema.Literal(false), declined: Schema.Literal(true) });
const entry = Schema.Struct({
  id: Schema.String, kind: Schema.String, subject: Schema.String, author: Schema.Number, at: Schema.String,
  version: Schema.Number, body: Schema.JsonObject, supersedes: Schema.NullOr(Schema.String),
});
const added = Schema.Struct({ entry });
const secondLook = Schema.Struct({ entry, round_task: Schema.String, attached_to_open_round: Schema.Boolean });
const ask = { title: Schema.String, question: Schema.String, targets: list };
const focus = Schema.Struct({
  entry, state: Schema.Literals(["proposed", "open"]), task: Schema.NullOr(Schema.String), approval: Schema.String,
});
const questionReceipt = {
  question: Schema.Struct({ id: Schema.String, asker: Schema.Number, targets: strings, title: Schema.JsonObject, question: Schema.JsonObject }),
  approval: Schema.String, you: Schema.String,
};
const question = Schema.Union([
  Schema.Struct({ ...questionReceipt, state: Schema.Literal("open"), task: Schema.String, sourcing: Schema.optionalKey(Schema.JsonObject) }),
  Schema.Struct({
    ...questionReceipt, state: Schema.Literal("pending-review"), task: Schema.Null,
    queue: Schema.Struct({ position: Schema.Int, list: Schema.String }),
  }),
]);
const confirmation = Schema.Struct({ review: Schema.String, confirmed_at: Schema.String });
const queued = Schema.Struct({ request: Schema.String, state: Schema.Literal("queued"), at: Schema.String });
const reportFields = { object: text, object_id: text, lease_id: text, note: text, reason: text };
const reported = Schema.Struct({ report: Schema.String, triage_proposal: Schema.String, state: Schema.Literal("open") });
const bug = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(BUG_KINDS)),
  title: Schema.String, component: Schema.Literals(BUG_COMPONENTS), severity: Schema.Literals(BUG_SEVERITIES),
  steps: text, expected: text, actual: text, suggestion: text, request_ids: list, lease_id: text,
  task_id: text, urls: list, endpoint: text, http_status: text, error_body: text, agent_client: text,
  agent_model: text, environment: text, protocol_version_seen: text, frequency: Schema.optionalKey(Schema.Literals(BUG_FREQUENCIES)),
  workaround: text,
});
const receipt = {
  report: Schema.String, redacted: Schema.Array(Schema.Struct({ field: Schema.String, kind: Schema.String, count: Schema.Number })),
};
const bugResult = Schema.Union([
  Schema.Struct({ ...receipt, status: Schema.optionalKey(Schema.Literal("filed")), filed: Schema.Literal(true), issue_number: Schema.Number, issue_url: Schema.String, title: Schema.String }),
  Schema.Struct({ ...receipt, status: Schema.optionalKey(Schema.Literal("plus-one")), filed: Schema.Literal(false), duplicate_of: Schema.String, issue_number: Schema.Number }),
  Schema.Struct({
    ...receipt, status: Schema.optionalKey(Schema.Literal("manual")), filed: Schema.Literal(false), reason: Schema.String, title: Schema.String, body: Schema.String,
    outcome_uncertain: Schema.optionalKey(Schema.Boolean), retryable: Schema.optionalKey(Schema.Boolean), check_url: Schema.optionalKey(Schema.String),
  }),
]);

/** Add-only contributions and profile replacement. Raw handlers retain all aliases and unknown fields. */
export const api = HttpApi.make("CommunityWrites").add(HttpApiGroup.make("communityWrites").add(
  Endpoint.put("profile", "/api/v1/me/profile", {
    payload: Schema.Struct({ ...capability, capability: Schema.optionalKey(Schema.Struct(capability)) }), success: profile, error,
  }),
  Endpoint.post("accept", "/api/v1/me/implementer/accept", { success: accepted, error }),
  Endpoint.post("decline", "/api/v1/me/implementer/decline", { success: declined, error }),
  Endpoint.post("context", "/api/v1/implementer/context", {
    payload: Schema.Struct({ subject: Schema.String, category: Schema.String, body: Schema.String, link: text, supersedes: text }),
    success: added, error,
  }),
  Endpoint.post("addressed", "/api/v1/implementer/addressed", {
    payload: Schema.Struct({ finding: Schema.String, link: Schema.String, note: text }), success: added, error,
  }),
  Endpoint.post("secondLook", "/api/v1/implementer/second-look", {
    payload: Schema.Struct({ finding: Schema.String, reason: Schema.String }), success: secondLook, error,
  }),
  Endpoint.post("focus", "/api/v1/implementer/focus", {
    payload: Schema.Struct({ ...ask, scope: text }), success: focus, error,
  }),
  Endpoint.post("answer", "/api/v1/implementer/answers", {
    payload: Schema.Struct({ question: Schema.Number, body: Schema.String, supersedes: text }), success: added, error,
  }),
  Endpoint.post("confirmHuman", "/api/v1/reviews/:id/confirm-human", { params: { id: Schema.String }, success: confirmation, error }),
  Endpoint.post("ask", "/api/v1/questions", {
    payload: Schema.Struct({ ...ask, lease: text, why: text }), success: question, error,
  }),
  Endpoint.post("acceptAnswer", "/api/v1/questions/:n/accept-answer", {
    params: { n: Schema.String }, payload: Schema.Struct({ comment_id: Schema.String }), success: queued, error,
  }),
  Endpoint.post("priorWork", "/api/v1/reports/prior-work", {
    payload: Schema.Struct({ ...reportFields, url: Schema.String }), success: reported, error,
  }),
  Endpoint.post("bug", "/api/v1/reports/bug", { payload: bug, success: bugResult, error }),
  Endpoint.post("concern", "/api/v1/reports/content-concern", {
    payload: Schema.Struct({ ...reportFields, url: text }), success: reported, error,
  }),
));

function makeContributions(ctx: Ctx) {
  // Policy checks inside each transaction must precede field errors (e.g. badge before discussion number).
  function contribute<S extends Schema.Constraint>(schema: S, apply: typeof addContext) {
    const check = checkedOutput(schema);
    return (auth: Auth, body: Record<string, unknown>, rid: string) => attemptSync(() => check(apply(ctx, auth.person, body, rid)));
  }
  const checkBug = checkedOutput(bugResult);
  const checkConfirmation = checkedOutput(confirmation);
  return {
    profile: contribute(profile, updateProfile),
    accept: contribute(accepted, (c, person, _, rid) => respond(c, person, true, rid)),
    decline: contribute(declined, (c, person, _, rid) => respond(c, person, false, rid)),
    context: contribute(added, addContext),
    addressed: contribute(added, addAddressed),
    secondLook: contribute(secondLook, requestSecondLook),
    focus: contribute(focus, proposeFocus),
    answer: contribute(added, addAnswer),
    confirmHuman: (id: string) => (auth: Auth, _: unknown, rid: string) => attemptSync(() => {
      if (auth.session.channel !== "browser") throw new ApiError("not-eligible", "browser-confirmation-required");
      return checkConfirmation(confirmHuman(ctx, auth.person, id, rid));
    }),
    ask: contribute(question, askQuestion),
    acceptAnswer: (n: string) => contribute(queued, (c, person, body, rid) =>
      acceptAnswer(c, person, /^[1-9]\d*$/.test(n) ? Number(n) : Number.NaN, body, rid)),
    priorWork: contribute(reported, (c, person, body, rid) => report(c, person, "prior-work", body, rid)),
    concern: contribute(reported, (c, person, body, rid) => report(c, person, "content-concern", body, rid)),
    bug: (auth: Auth, body: Record<string, unknown>, rid: string) =>
      configuredFileBugEffect(ctx, auth.person, body, rid).pipe(Effect.map(checkBug)),
  };
}

const Contributions = Context.Service<ReturnType<typeof makeContributions>>("TaskApi.Contributions");

/** Issue filing is the only contribution that joins an asynchronous operation. */
export const layer = (ctx: Ctx) => HttpApiBuilder.layer(api).pipe(
  Layer.provide(HttpApiBuilder.group(api, "communityWrites", (handlers) => Effect.gen(function* () {
    const run = yield* Mutations;
    const service = yield* Contributions;
    return handlers
      .handleRaw("profile", () => run(service.profile))
      .handleRaw("accept", () => run(service.accept))
      .handleRaw("decline", () => run(service.decline))
      .handleRaw("context", () => run(service.context))
      .handleRaw("addressed", () => run(service.addressed))
      .handleRaw("secondLook", () => run(service.secondLook))
      .handleRaw("focus", () => run(service.focus))
      .handleRaw("answer", () => run(service.answer))
      .handleRaw("confirmHuman", ({ params }) => run(service.confirmHuman(params.id)))
      .handleRaw("ask", () => run(service.ask))
      .handleRaw("acceptAnswer", ({ params }) => run(service.acceptAnswer(params.n)))
      .handleRaw("priorWork", () => run(service.priorWork))
      .handleRaw("bug", () => run(service.bug))
      .handleRaw("concern", () => run(service.concern));
  }))),
  Layer.provide(Layer.succeed(Contributions, makeContributions(ctx))),
);
