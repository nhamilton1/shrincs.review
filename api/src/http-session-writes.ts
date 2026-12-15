import { TIERS } from "@shrincs/checker";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint as Endpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { SqlClient } from "effect/sql";
import {
  devicePollEffect, deviceStartEffect, githubRequestEffect, recheckTierEffect, refreshSession, revokeSession,
  runGitHubEffect, signInEffect, type Auth, type AuthCancellation,
} from "./auth.ts";
import { hasNativeGitHubEffect } from "./github.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import {
  CurrentRequest, PUBLIC_BODY_LIMIT, attemptSync, checkedOutput, finishRequest, jsonReply, parseJsonObject, readBody,
} from "./http-boundary.ts";
import { Mutations, mutationErrors as error, type MutationEnv } from "./mutation-boundary.ts";
import { ApiError, MIN, iso, randomToken, sha256 } from "./util.ts";

const start = Schema.Struct({
  user_code: Schema.String, verification_uri: Schema.String, poll_token: Schema.String,
  interval: Schema.Number, expires_in: Schema.Number,
});
const pollInput = Schema.Struct({ poll_token: Schema.String });
const refreshInput = Schema.Struct({ refresh_token: Schema.String });
const tokens = Schema.Struct({
  access_token: Schema.String, refresh_token: Schema.String, access_expires_at: Schema.String,
  refresh_expires_at: Schema.String, session_id: Schema.String,
});
const standing = {
  tier: Schema.Literals(TIERS), eligible: Schema.Boolean, tier_source: Schema.Literals(["computed", "exception", "maintainer"]),
  missing_requirements: Schema.Array(Schema.JsonObject), recheck_after: Schema.NullOr(Schema.String),
  next_action: Schema.Struct({ code: Schema.Literals(["request-exception", "first-task", "next-task"]), url: Schema.String }),
};
const account = {
  role: Schema.Literals(["contributor", "maintainer"]), person: Schema.Struct({ id: Schema.Number, login: Schema.String }),
};
const poll = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["denied", "expired"]) }),
  Schema.Struct({ status: Schema.Literal("pending"), interval: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("ok"), ...tokens.fields, ...account, ...standing }),
]);
const browser = Schema.Struct({ session_id: Schema.String, csrf_token: Schema.String, ...account });
const rechecked = Schema.Struct({ prior: Schema.String, changed: Schema.Boolean, inputs: Schema.JsonObject, ...standing });
const revoked = Schema.Struct({ session_id: Schema.String, state: Schema.Literal("revoked") });
const deletion = { params: { id: Schema.String }, success: revoked, error };
const sanitizeReturnTo = (raw: string | null): string | null => {
  if (!raw || typeof raw !== "string") return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || raw.length > 400) return null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return null;
  }
  return raw;
};

const parseStoredOAuthState = (raw: string): { at: string; returnTo: string | null } => {
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { at?: unknown; return_to?: unknown };
      if (typeof parsed.at === "string") {
        return { at: parsed.at, returnTo: typeof parsed.return_to === "string" ? sanitizeReturnTo(parsed.return_to) : null };
      }
    } catch {
      // fall through
    }
  }
  return { at: raw, returnTo: null };
};

const queryValue = Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]));

/** Protocol Part 13: the unprefixed session route is an alias, with its own idempotency path. */
export const api = HttpApi.make("SessionWrites").add(HttpApiGroup.make("sessionWrites").add(
  Endpoint.post("start", "/api/v1/auth/device/start", { payload: Schema.Struct({}), success: start, error }),
  Endpoint.post("poll", "/api/v1/auth/device/poll", { payload: pollInput, success: poll, error }),
  Endpoint.post("refresh", "/api/v1/auth/refresh", { payload: refreshInput, success: tokens, error }),
  Endpoint.post("recheck", "/api/v1/auth/recheck-tier", { success: rechecked, error }),
  Endpoint.delete("revoke", "/api/v1/auth/sessions/:id", deletion),
  Endpoint.delete("revokeAlias", "/auth/sessions/:id", deletion),
  Endpoint.get("login", "/auth/github/login", { success: HttpApiSchema.Empty(302), error }),
  Endpoint.get("callback", "/auth/github/callback", { query: { state: queryValue, code: queryValue }, success: browser, error }),
));

function makeSessions({ ctx, limiter, getRates, nowMs }: MutationEnv) {
  const checkStart = checkedOutput(start);
  const checkPoll = checkedOutput(poll);
  const checkRefresh = checkedOutput(tokens);
  const checkTier = checkedOutput(rechecked);
  const checkRevoked = checkedOutput(revoked);
  const checkBrowser = checkedOutput(Schema.Struct({ ...browser.fields, access_token: Schema.String }));
  return {
    start: Effect.fnUntraced(function* (address: string, rid: string, cancellation?: AuthCancellation) {
      const rates = getRates();
      const global = rates.signin_start_global_per_hour ?? 300;
      const local = rates.signin_start_per_hour_per_address ?? 30;
      yield* attemptSync(() => {
        // Never allocate an address bucket after the global cap, and never let a request the address limit refuses
        // spend the global budget: otherwise one address could drain sign-in for everyone.
        const now = nowMs();
        if (!limiter.peek("signin:global", global, global / 3_600_000, now)) {
          limiter.take("signin:global", global, global / 3_600_000, now, "sign-in-start-global");
        }
        limiter.take(`signin:${address}`, local, local / 3_600_000, now, "sign-in-start-per-address");
        limiter.take("signin:global", global, global / 3_600_000, now, "sign-in-start-global");
      });
      return checkStart(yield* deviceStartEffect(ctx, rid, cancellation));
    }),
    poll: Effect.fnUntraced(function* (address: string, input: typeof pollInput.Type, rid: string, cancellation?: AuthCancellation) {
      yield* attemptSync(() => limiter.take(`poll:${address}`, 120, 120 / 60_000, nowMs(), "device-poll-per-address"));
      const result = yield* devicePollEffect(ctx, input.poll_token, rid, cancellation);
      const body = checkPoll(result.body);
      if (body.status === "ok") {
        const at = iso(ctx.now());
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO signin_addresses (addr_hash, person, at) VALUES (${address}, ${body.person.id}, ${at})`;
          }),
        );
      }
      return { body, status: result.status };
    }),
    refresh: (address: string, input: typeof refreshInput.Type, rid: string) => attemptSync(() => {
      limiter.take(`refresh:${address}`, 60, 60 / 60_000, nowMs(), "refresh-per-address");
      return checkRefresh(refreshSession(ctx, input.refresh_token, rid));
    }),
    recheck: (a: Auth, _: unknown, rid: string, cancellation?: AuthCancellation) =>
      recheckTierEffect(ctx, a.person, rid, cancellation).pipe(Effect.map(checkTier)),
    revoke: (id: string) => (a: Auth, _: unknown, rid: string) =>
      attemptSync(() => checkRevoked(revokeSession(ctx, a.person, id === "current" ? a.session.id : id, rid))),
    login: (returnToRaw: string | null) => attemptSync(() => {
      const state = randomToken(18);
      const cutoff = iso(new Date(nowMs() - 10 * MIN));
      const key = `oauth-state:${sha256(state)}`;
      const at = iso(ctx.now());
      const returnTo = sanitizeReturnTo(returnToRaw);
      const storedVal = returnTo ? JSON.stringify({ at, return_to: returnTo }) : at;
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ key: string; value: string }>`SELECT key, value FROM meta WHERE key LIKE 'oauth-state:%'`;
          for (const r of rows) {
            if (parseStoredOAuthState(r.value).at < cutoff) {
              yield* sql`DELETE FROM meta WHERE key = ${r.key}`;
            }
          }
          yield* sql`INSERT OR REPLACE INTO meta (key, value) VALUES (${key}, ${storedVal})`;
        }),
      );
      return { state, location: ctx.github.webAuthorizeUrl(state) };
    }),
    callback: Effect.fnUntraced(function* (state: string, cookie: string | undefined, code: string, rid: string, cancellation?: AuthCancellation) {
      const cookieState = /(?:^|;\s*)__Host-shrincs_oauth=([^;]+)/.exec(cookie ?? "")?.[1];
      const key = `oauth-state:${sha256(state)}`;
      const stored = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = ${key}`;
          return row;
        }),
      );
      const parsedState = stored ? parseStoredOAuthState(stored.value) : null;
      if (!state || cookieState !== state || !parsedState || nowMs() - new Date(parsedState.at).getTime() > 10 * MIN) {
        return yield* Effect.fail(new ApiError("unauthenticated", "oauth-state-invalid"));
      }
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM meta WHERE key = ${key}`;
        }),
      );
      const tok = hasNativeGitHubEffect(ctx.github, "exchangeWebCode")
        ? yield* runGitHubEffect(cancellation, ctx.github.exchangeWebCodeEffect!(code))
        : yield* githubRequestEffect(cancellation, (signal) => ctx.github.exchangeWebCode(code, signal));
      if (!tok) return yield* Effect.fail(new ApiError("unauthenticated", "oauth-code-invalid"));
      const signed = checkBrowser(yield* signInEffect(ctx, tok.token, "browser", rid, undefined, cancellation));
      return { ...signed, return_to: parsedState.returnTo };
    }),
  };
}

const Sessions = Context.Service<ReturnType<typeof makeSessions>>("TaskApi.Sessions");
const readInput = Effect.gen(function* () {
  const request = yield* CurrentRequest;
  const body = yield* parseJsonObject(yield* readBody(request, PUBLIC_BODY_LIMIT));
  return { request, body };
});
const decodePoll = Schema.decodeUnknownEffect(pollInput);
const decodeRefresh = Schema.decodeUnknownEffect(refreshInput);

/** Web responses preserve both Set-Cookie fields. Only the browser projection is sent in JSON. */
export const layer = (env: MutationEnv) => HttpApiBuilder.layer(api).pipe(
  Layer.provide(HttpApiBuilder.group(api, "sessionWrites", (handlers) => Effect.gen(function* () {
    const service = yield* Sessions;
    const mutate = yield* Mutations;
    return handlers
      .handleRaw("start", () => finishRequest(Effect.gen(function* () {
        const { request } = yield* readInput;
        return jsonReply(yield* service.start(env.addrKey(request), request.requestId, request.cancellation));
      })))
      .handleRaw("poll", () => finishRequest(Effect.gen(function* () {
        const { request, body } = yield* readInput;
        const input = yield* decodePoll(body).pipe(Effect.mapError(() => new ApiError("invalid-input", "poll_token")));
        const result = yield* service.poll(env.addrKey(request), input, request.requestId, request.cancellation);
        return jsonReply(result.body, result.status);
      })))
      .handleRaw("refresh", () => finishRequest(Effect.gen(function* () {
        const { request, body } = yield* readInput;
        const input = yield* decodeRefresh(body).pipe(Effect.mapError(() => new ApiError("invalid-input", "refresh_token")));
        return jsonReply(yield* service.refresh(env.addrKey(request), input, request.requestId));
      })))
      .handleRaw("recheck", () => mutate(service.recheck))
      .handleRaw("revoke", ({ params }) => mutate(service.revoke(params.id)))
      .handleRaw("revokeAlias", ({ params }) => mutate(service.revoke(params.id)))
      .handleRaw("login", () => finishRequest(Effect.gen(function* () {
        const c = yield* CurrentRequest;
        yield* attemptSync(() => env.unauthCall(c, "oauth_start"));
        const { state, location } = yield* service.login(c.query.get("return_to"));
        return HttpServerResponse.raw(new Response(null, { status: 302, headers: {
          "Set-Cookie": `__Host-shrincs_oauth=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
          Location: location,
        } }), { status: 302 });
      })))
      .handleRaw("callback", () => finishRequest(Effect.gen(function* () {
        const c = yield* CurrentRequest;
        yield* attemptSync(() => env.unauthCall(c, "oauth_callback"));
        const r = yield* service.callback(c.query.get("state") ?? "", c.headers.cookie, c.query.get("code") ?? "", c.requestId, c.cancellation);
        const headers = new Headers();
        headers.append("Set-Cookie", `__Host-shrincs_session=${r.access_token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400`);
        headers.append("Set-Cookie", "__Host-shrincs_oauth=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
        if (r.return_to) {
          headers.append("Set-Cookie", `__Host-shrincs_csrf=${r.csrf_token}; Path=/; Secure; SameSite=Lax; Max-Age=86400`);
          headers.set("Location", r.return_to);
          return HttpServerResponse.raw(new Response(null, { status: 302, headers }), { status: 302 });
        }
        headers.set("Content-Type", "application/json");
        const body = { session_id: r.session_id, role: r.role, csrf_token: r.csrf_token, person: r.person };
        return HttpServerResponse.raw(Response.json(body, { headers }), { status: 200 });
      })));
  }))),
  Layer.provide(Layer.succeed(Sessions, makeSessions(env))),
);
