import { LEAD_AUTO_ID } from "@shrincs/checker";
import { Context, Deferred, Effect, Layer, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiSchema } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { checkMaintainerFresh, checkOriginAndCsrf, type Auth, type AuthCancellation } from "./auth.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import {
  CurrentRequest, PUBLIC_BODY_LIMIT, attemptSync, finishRequest, parseJsonObject, readBody, type TaskRequest,
} from "./http-boundary.ts";
import type { RateLimiter } from "./ratelimit.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { taskDisplayTitle, taskRow } from "./tasks.ts";
import { isSchnitzel } from "./throughput.ts";
import { ApiError, iso, sha256 } from "./util.ts";

function idempotencyConflict(path: string) {
  const reason = path.startsWith("/api/v1/leases/") && path.endsWith("/notes")
    ? "Idempotency-Key was reused with a different method, path or body; resend the identical request bytes to replay the original response"
    : undefined;
  return new ApiError("idempotency-conflict", reason);
}

const failure = (...categories: [ApiError["category"], ...ApiError["category"][]]) => Schema.Struct({
  error: Schema.Literals(categories),
  reason: Schema.optionalKey(Schema.String),
  retry_after: Schema.optionalKey(Schema.Number),
  alternatives: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
});

/** Status overrides (e.g. invalid-input on missing leases) belong to the wire protocol. */
export const mutationErrors = [
  failure("invalid-input").pipe(HttpApiSchema.status(400)),
  failure("unauthenticated").pipe(HttpApiSchema.status(401)),
  failure("not-eligible", "limit-reached").pipe(HttpApiSchema.status(403)),
  failure("invalid-input", "no-work").pipe(HttpApiSchema.status(404)),
  failure("invalid-input", "slot-taken", "task-not-open", "attention-required", "idempotency-conflict").pipe(HttpApiSchema.status(409)),
  failure("invalid-input").pipe(HttpApiSchema.status(413)),
  failure("rate-limited").pipe(HttpApiSchema.status(429)),
  failure("paused", "unavailable").pipe(HttpApiSchema.status(503)),
] as const;

/** The same limiter, clock and exception synchronization are used by account reads and writes. */
export interface MutationEnv {
  ctx: Ctx;
  limiter: RateLimiter;
  getRates: () => Record<string, number>;
  nowMs: () => number;
  addrKey: (c: TaskRequest) => string;
  unauthCall: (c: TaskRequest, kind: string) => void;
  requireAuth: (c: TaskRequest) => Auth;
  personLimit: (person: number, key: "contributor_mutations_per_minute" | "next_task_min_interval_seconds", fallback: number) => number;
}

/** Idempotency replays may contain a work packet cached before follow-up titles were made safe. */
function safeReplayedLeasePacket(ctx: Ctx, path: string, body: string): string {
  if (path !== "/api/v1/leases/next" && path !== "/api/v1/leases/claim" && path !== "/api/v1/leases/confirm") return body;
  const packet = JSON.parse(body) as { task?: { id?: unknown; title?: unknown } } | null;
  if (!packet?.task || typeof packet.task.id !== "string") return body;
  const t = taskRow(ctx, packet.task.id);
  if (!t || t.synthetic !== 1 || t.kind !== "lead-research" || !LEAD_AUTO_ID.test(t.subject ?? "")) return body;
  packet.task.title = taskDisplayTitle(t);
  return JSON.stringify(packet);
}

type Access = "contributor" | "maintainer" | "steward";
type Command = (auth: Auth, body: Record<string, unknown>, requestId: string, cancellation?: AuthCancellation) => Effect.Effect<unknown, ApiError>;

function checkRoleAndCsrf(ctx: Ctx, c: TaskRequest, auth: Auth, access: Access) {
  const orchestrator = auth.session.role === "orchestrator";
  if (access === "contributor" && orchestrator) throw new ApiError("not-eligible", "contributor-role-required");
  if (access === "maintainer" || (access === "steward" && !orchestrator)) checkMaintainerFresh(ctx, auth);
  if (auth.viaCookie) checkOriginAndCsrf(ctx, auth, c.headers.origin, c.headers["x-csrf-token"]);
}

function authorize(env: MutationEnv, c: TaskRequest, auth: Auth, access: Access) {
  const { ctx, getRates, limiter, personLimit, nowMs } = env;
  const orchestrator = auth.session.role === "orchestrator";
  if (access === "contributor" && orchestrator) throw new ApiError("not-eligible", "contributor-role-required");
  if (access === "maintainer" || (access === "steward" && !orchestrator)) checkMaintainerFresh(ctx, auth);
  if (auth.viaCookie) checkOriginAndCsrf(ctx, auth, c.headers.origin, c.headers["x-csrf-token"]);
  if (orchestrator) {
    const key = `orch-calls:${auth.session.id}`;
    const used = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = ${key}`;
        return Number(rows[0]?.value ?? 0);
      }),
    );
    if (used >= (getRates().orchestrator_mutations_per_run ?? 100)) throw new ApiError("rate-limited", "orchestrator-run-cap", 3600);
    const nextUsed = String(used + 1);
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT OR REPLACE INTO meta (key, value) VALUES (${key}, ${nextUsed})`;
      }),
    );
  } else if (!isSchnitzel(auth.person, ctx)) {
    const perMin = personLimit(auth.person, "contributor_mutations_per_minute", getRates().contributor_mutations_per_minute ?? 30);
    limiter.take(`mut:${auth.person}`, perMin, perMin / 60_000, nowMs(), "contributor-mutations");
  }
}

function makeMutations(env: MutationEnv) {
  const { ctx, getRates, nowMs } = env;
  type Reply = { status: number; text: string; headers: Record<string, string> };
  const inFlight = new Map<string, { inputHash: string; done: Deferred.Deferred<Reply, ApiError> }>();
  return (command: Command, access: Access = "contributor") => finishRequest(Effect.gen(function* () {
    const c = yield* CurrentRequest;
    const auth = yield* attemptSync(() => env.requireAuth(c));
    const raw = yield* readBody(c, PUBLIC_BODY_LIMIT);
    const body = yield* parseJsonObject(raw);
    yield* attemptSync(() => checkRoleAndCsrf(ctx, c, auth, access));
    const key = c.headers["idempotency-key"];
    if (!key || key.length < 8 || key.length > 200) {
      yield* attemptSync(() => authorize(env, c, auth, access));
      return yield* Effect.fail(new ApiError("invalid-input", "Idempotency-Key header required (8-200 chars)"));
    }
    const identity = auth.session.role === "orchestrator" ? `run:${auth.session.id}` : `u${auth.person}`;
    const inputHash = sha256(`${c.request.method} ${c.path}\n${raw}`);
    const claim = JSON.stringify([identity, key]);
    const aborted = () => c.cancellation?.signal.aborted || c.request.signal.aborted;
    if (aborted()) return yield* Effect.fail(new ApiError("unavailable", "request-aborted"));
    const active = inFlight.get(claim);
    if (active) {
      if (active.inputHash !== inputHash) return yield* Effect.fail(idempotencyConflict(c.path));
      // Share the owner's actual exit, even if it releases its reservation for a later retry.
      const reply = yield* Deferred.await(active.done);
      if (aborted()) return yield* Effect.fail(new ApiError("unavailable", "request-aborted"));
      return HttpServerResponse.raw(safeReplayedLeasePacket(ctx, c.path, reply.text), {
        status: reply.status, contentType: "application/json", headers: { ...reply.headers, "Idempotent-Replayed": "true" },
      });
    }
    const windowStart = iso(new Date(nowMs() - (getRates().idempotency_window_hours ?? 24) * 3_600_000));
    const cached = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ input_hash: string; status: number; body: string; at: string }>`SELECT * FROM idempotency WHERE identity = ${identity} AND key = ${key}`;
        const r = rows[0];
        return r && r.at >= windowStart ? r : null;
      }),
    );
    if (cached) {
      if (cached.input_hash !== inputHash) return yield* Effect.fail(idempotencyConflict(c.path));
      if (cached.status === 503) return yield* Effect.fail(new ApiError("unavailable", "mutation-outcome-unknown"));
      return HttpServerResponse.raw(safeReplayedLeasePacket(ctx, c.path, cached.body), {
        status: cached.status, contentType: "application/json", headers: { "Idempotent-Replayed": "true" },
      });
    }
    yield* attemptSync(() => authorize(env, c, auth, access));
    // Hono can replay the 503 on rollback. Only this request can replace its reservation.
    const pending = JSON.stringify({ error: "unavailable", reason: "mutation-outcome-unknown", request_id: c.requestId });
    // Fence other connections and restarts before the first provider call.
    const prev = tx(ctx.db, () => {
      const row = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ input_hash: string; status: number; body: string; at: string }>`SELECT * FROM idempotency WHERE identity = ${identity} AND key = ${key}`;
          return rows[0];
        }),
      );
      if (row && row.at >= windowStart) return row;
      const nowIso = iso(ctx.now());
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT OR REPLACE INTO idempotency (identity, key, input_hash, status, body, at) VALUES (${identity}, ${key}, ${inputHash}, 503, ${pending}, ${nowIso})`;
        }),
      );
      return null;
    });
    if (prev) {
      if (prev.input_hash !== inputHash) return yield* Effect.fail(idempotencyConflict(c.path));
      if (prev.status === 503) return yield* Effect.fail(new ApiError("unavailable", "mutation-outcome-unknown"));
      return HttpServerResponse.raw(safeReplayedLeasePacket(ctx, c.path, prev.body), {
        status: prev.status, contentType: "application/json", headers: { "Idempotent-Replayed": "true" },
      });
    }
    const done = Deferred.makeUnsafe<Reply, ApiError>();
    inFlight.set(claim, { inputHash, done });
    return yield* Effect.gen(function* () {
      const result = yield* Effect.result(command(auth, body, c.requestId, c.cancellation));
      const headers: Record<string, string> = {};
      let status = 200;
      let text: string;
      if (result._tag === "Failure") {
        const e = result.failure;
        const committed = e.httpStatus >= 500 && runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM audit WHERE request_id = ${c.requestId} LIMIT 1`;
            return rows.length > 0;
          }),
        );
        if (e.category === "rate-limited" || e.category === "unauthenticated" || (e.httpStatus >= 500 && !committed)) {
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`DELETE FROM idempotency WHERE identity = ${identity} AND key = ${key} AND status = 503 AND body = ${pending}`;
            }),
          );
          return yield* Effect.fail(e);
        }
        if (committed) {
          return yield* Effect.fail(new ApiError("unavailable", "mutation-outcome-unknown"));
        }
        status = e.httpStatus;
        if (e.retryAfter !== undefined) headers["Retry-After"] = String(e.retryAfter);
        text = JSON.stringify(e.toJSON());
      } else {
        text = JSON.stringify(result.success);
      }
      const completedAt = iso(ctx.now());
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE idempotency SET status = ${status}, body = ${text}, at = ${completedAt} WHERE identity = ${identity} AND key = ${key} AND status = 503 AND body = ${pending}`;
        }),
      );
      return { text, status, headers };
    }).pipe(
      Effect.onExit((exit) => Effect.sync(() => {
        inFlight.delete(claim);
        Deferred.doneUnsafe(done, exit);
      })),
      Effect.map(({ text, status, headers }) => HttpServerResponse.raw(text, { status, headers, contentType: "application/json" })),
    );
  }));
}

/** Authenticated command runner; the handler receives authority only after admission and replay checks. */
export const Mutations = Context.Service<ReturnType<typeof makeMutations>>("TaskApi.Mutations");

/** One command runner per app, sharing rate buckets with the public and MCP routes. */
export const mutationLayer = (env: MutationEnv) => Layer.succeed(Mutations, makeMutations(env));
