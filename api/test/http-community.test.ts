import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { expect, it, onTestFinished } from "vitest";
import { CurrentRequest, type TaskRequest } from "../src/http-boundary.ts";
import { api, layer } from "../src/http-community.ts";
import { addContext, FOCUS_ASK, QUESTION_ASK, readIndex, storeAsk, subjectView } from "../src/implementers.ts";
import { howToAsk } from "../src/questions.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { importRepo } from "../src/tasks.ts";
import { makeEnv } from "./helpers.ts";

it("preserves the snapshot's public fields, JSON ordering and untrusted envelopes on community reads", async () => {
  const env = makeEnv();
  const { ctx } = env;
  const author = 7_000_001;
  ctx.governance.implementers = [{
    id: author, login: "impl", scope: ["net-node"], affiliation: "Fixture", granted_by: "maint",
    granted_at: "2025-01-01", expires: "2999-01-01",
  }];
  await env.signIn(author, "impl");
  const finding = ctx.repo!.findings[0]!.finding.data;
  const ask = { title: "Fixture title", question: "What happens next?", why: "Fixture rationale", targets: ["SPC-state"] };
  finding.follow_ups = [{ ...ask, severity_guess: "medium" }];
  const context = { subject: finding.id, category: "pointers", body: "First note" };
  addContext(ctx, author, context, "v1");
  addContext(ctx, author, { ...context, supersedes: "IMN-000001", body: "Newer note" }, "v2");
  storeAsk(ctx, FOCUS_ASK, author, { ...ask, subject: "net-node" }, false, "focus");
  storeAsk(ctx, QUESTION_ASK, author, { ...ask, subject: "general" }, true, "question");

  const provideCurrentRequest = HttpRouter.middleware<{ provides: TaskRequest }>()((next) => Effect.gen(function* () {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    const request = yield* HttpServerRequest.toWeb(incoming);
    const url = new URL(request.url);
    return yield* Effect.provideService(next, CurrentRequest, {
      request, headers: incoming.headers, path: url.pathname, rawPathWithQuery: `${url.pathname}${url.search}`,
      query: url.searchParams, requestId: "req_standalone",
    });
  }), { global: true });
  const routes = HttpApiBuilder.layer(api).pipe(
    Layer.provide(layer(ctx)), Layer.provide(HttpServer.layerServices), Layer.provide(provideCurrentRequest),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  onTestFinished(dispose);
  const { generated_at, implementer, questions, follow_ups } = buildSnapshot(ctx);
  const [first, second, focus] = implementer!.entries;
  const normalize = (text: string) => text.replace(/[a-f0-9]{32}/g, "BOUNDARY");
  const check = async (path: string, expected: object) => {
    const response = await handler(new Request(`http://localhost/api/v1/${path}`));
    expect(response.status, path).toBe(200);
    expect(normalize(await response.text()), path).toBe(normalize(JSON.stringify(expected)));
  };
  await check("implementer", { generated_at, ...implementer, reads: readIndex() });
  await check(`implementer/subjects/${finding.id}`, subjectView(ctx, finding.id));
  await check("implementer/subjects/Q%231", subjectView(ctx, "Q#1"));
  await check("implementer/context-index", {
    generated_at, context: { [finding.id]: [
      { id: first!.id, at: first!.at, superseded_by: second!.id },
      { id: second!.id, at: second!.at, superseded_by: null },
    ] },
  });
  await check("questions", { generated_at, questions, ask: howToAsk(ctx) });
  await check("implementer/focus", { proposals: [focus] });
  await check("follow-ups", { generated_at, follow_ups, priority_proposals: [{ ...focus, state: "proposed", task: null, priority: true }] });
});

it("serves /api/v1/follow-ups with forward-compatible task kinds and severities after importRepo", async () => {
  const env = makeEnv();
  const finding = env.ctx.repo!.findings[0]!.finding.data;
  finding.follow_ups = [{
    title: "Forward-compat follow-up",
    question: "Does a new task kind survive ContentSync?",
    why: "Policy and checker kinds can evolve before the API binary restarts.",
    targets: ["SPC-state"],
    suggested_kind: "future-kind" as never,
    severity_guess: "catastrophic" as never,
  }];
  importRepo(env.ctx, "sync", "system:content-sync", env.ctx.repo!);

  const res = await env.req("GET", "/api/v1/follow-ups");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { follow_ups: { suggested_kind: string; severity_guess: string | null }[] };
  expect(body.follow_ups).toContainEqual(expect.objectContaining({
    suggested_kind: "future-kind",
    severity_guess: "catastrophic",
  }));
});
