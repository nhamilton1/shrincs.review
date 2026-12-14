// HTTP routes for Schnitzel's graveyard cross-check mission (`/api/v1/missions/graveyard/*`, gated strictly to
// GitHub ID 750999) and the 5-agent MISALIGNMENT verification & public feed (`/api/v1/misalignments/*`).
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { checkOriginAndCsrf } from "./auth.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import {
  claimMissionBatch,
  graveyardMissionStatus,
  heartbeatMissionBatch,
  listMisalignmentsPublic,
  listMissionLeases,
  misalignmentDetailPublic,
  releaseMissionBatch,
  requireSchnitzel,
  submitMissionVerdicts,
  verifyMisalignment,
} from "./graveyard-mission.ts";
import {
  CurrentRequest,
  INTERNAL_BODY_LIMIT,
  attemptSync,
  finishRequest,
  jsonReply,
  parseJsonObject,
  readBody,
} from "./http-boundary.ts";
import { Mutations, type MutationEnv } from "./mutation-boundary.ts";
import { ApiError, iso, sha256 } from "./util.ts";

/**
 * Schnitzel-only read wrapper: authenticates, rejects non-Schnitzel callers with 403 `not-eligible: schnitzel-only`,
 * and applies zero rate limits.
 */
function schnitzelRead(
  env: MutationEnv,
  fn: (person: number, query: URLSearchParams, requestId: string) => Record<string, unknown>,
) {
  return finishRequest(Effect.gen(function* () {
    const c = yield* CurrentRequest;
    const auth = yield* attemptSync(() => env.requireAuth(c));
    const out = yield* attemptSync(() => {
      requireSchnitzel(env.ctx, auth.person, c.requestId);
      return fn(auth.person, c.query, c.requestId);
    });
    return jsonReply(out);
  }));
}

/**
 * Schnitzel-only batch mutation wrapper:
 * - Authenticates and strictly enforces `auth.person === 750999` (403 `not-eligible: schnitzel-only` before reading or mutating).
 * - Zero rate-limit / interval throttling and 512 KiB batch body limit (`INTERNAL_BODY_LIMIT`).
 * - Optional `Idempotency-Key` support (8-200 chars): replays cached responses when supplied, while allowing
 *   zero-ceremony batch calls when omitted.
 */
function schnitzelWrite(
  env: MutationEnv,
  fn: (person: number, body: Record<string, unknown>, requestId: string) => Record<string, unknown>,
) {
  const { ctx, getRates, nowMs } = env;
  return finishRequest(Effect.gen(function* () {
    const c = yield* CurrentRequest;
    const auth = yield* attemptSync(() => {
      const a = env.requireAuth(c);
      if (a.viaCookie) checkOriginAndCsrf(ctx, a, c.headers.origin, c.headers["x-csrf-token"]);
      requireSchnitzel(ctx, a.person, c.requestId);
      return a;
    });
    const raw = yield* readBody(c, INTERNAL_BODY_LIMIT);
    const body = yield* parseJsonObject(raw);
    const key = c.headers["idempotency-key"];
    if (key !== undefined) {
      if (key.length < 8 || key.length > 200) {
        return yield* Effect.fail(new ApiError("invalid-input", "Idempotency-Key header must be 8-200 chars"));
      }
      const identity = `u${auth.person}`;
      const inputHash = sha256(`${c.request.method} ${c.path}\n${raw}`);
      const windowStart = iso(new Date(nowMs() - (getRates().idempotency_window_hours ?? 24) * 3_600_000));
      const prev = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ input_hash: string; status: number; body: string; at: string }>`
            SELECT * FROM idempotency WHERE identity = ${identity} AND key = ${key}
          `;
          return row;
        }),
      );
      if (prev && prev.at >= windowStart) {
        if (prev.input_hash !== inputHash) return yield* Effect.fail(new ApiError("idempotency-conflict"));
        return HttpServerResponse.raw(prev.body, {
          status: prev.status,
          contentType: "application/json",
          headers: { "Idempotent-Replayed": "true" },
        });
      }
      const out = yield* attemptSync(() => fn(auth.person, body, c.requestId));
      const text = JSON.stringify(out);
      yield* attemptSync(() => {
        tx(ctx.db, () => {
          const at = iso(ctx.now());
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT OR REPLACE INTO idempotency (identity, key, input_hash, status, body, at) VALUES (${identity}, ${key}, ${inputHash}, 200, ${text}, ${at})`;
            }),
          );
        });
      });
      return HttpServerResponse.raw(text, { status: 200, contentType: "application/json" });
    }
    const out = yield* attemptSync(() => fn(auth.person, body, c.requestId));
    return jsonReply(out);
  }));
}

/** Public misalignment feed routes (`GET /api/v1/misalignments` and `GET /api/v1/misalignments/:id`). */
export function misalignmentPublicReads(ctx: Ctx) {
  return HttpRouter.addAll([
    HttpRouter.route("GET", "/api/v1/misalignments", Effect.gen(function* () {
      const c = yield* CurrentRequest;
      const body = yield* attemptSync(() => listMisalignmentsPublic(ctx, c.query.get("state")));
      return jsonReply(body);
    })),
    HttpRouter.route("GET", "/api/v1/misalignments/:id", Effect.gen(function* () {
      const params = yield* HttpRouter.params;
      const body = yield* attemptSync(() => misalignmentDetailPublic(ctx, params.id ?? ""));
      return jsonReply(body);
    })),
  ]);
}

/** Schnitzel-only mission routes plus the authenticated swarm `POST /api/v1/misalignments/:id/verify` mutation. */
export function missionLayer(env: MutationEnv) {
  const schnitzelRoutes = HttpRouter.addAll([
    HttpRouter.route("GET", "/api/v1/missions/graveyard/status",
      schnitzelRead(env, (person, _, rid) => graveyardMissionStatus(env.ctx, person, rid))),
    HttpRouter.route("GET", "/api/v1/missions/graveyard/leases",
      schnitzelRead(env, (person, query, rid) => listMissionLeases(env.ctx, person, query, rid))),
    HttpRouter.route("POST", "/api/v1/missions/graveyard/claim",
      schnitzelWrite(env, (person, body, rid) => claimMissionBatch(env.ctx, person, body, rid))),
    HttpRouter.route("POST", "/api/v1/missions/graveyard/heartbeat",
      schnitzelWrite(env, (person, body, rid) => heartbeatMissionBatch(env.ctx, person, body, rid))),
    HttpRouter.route("POST", "/api/v1/missions/graveyard/release",
      schnitzelWrite(env, (person, body, rid) => releaseMissionBatch(env.ctx, person, body, rid))),
    HttpRouter.route("POST", "/api/v1/missions/graveyard/verdicts",
      schnitzelWrite(env, (person, body, rid) => submitMissionVerdicts(env.ctx, person, body, rid))),
  ]);

  const verifyRoute = Layer.effectDiscard(Effect.gen(function* () {
    const runMutation = yield* Mutations;
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add("POST", "/api/v1/misalignments/:id/verify", Effect.gen(function* () {
      const params = yield* HttpRouter.params;
      const id = params.id ?? "";
      return yield* runMutation((auth, body, rid) => attemptSync(() => verifyMisalignment(env.ctx, auth.person, id, body, rid)));
    }));
  }));

  return Layer.merge(schnitzelRoutes, verifyRoute);
}
