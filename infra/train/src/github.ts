// GitHub access for the train (ADR 5098): GraphQL reads, and git fetch/push of the mirror. The token comes from
// broker-train (read-only in dry-run) or, for a local dry run, GH_TOKEN. It is passed to git through the environment
// (GIT_CONFIG_*), never on a command line, and never written to disk.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { TrainTokenSource } from "./token-source.ts";

export class GitHubTransportError extends Schema.TaggedError<GitHubTransportError>()(
  "TrainGitHub.TransportError",
  {
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class GitHubHttpError extends Schema.TaggedError<GitHubHttpError>()(
  "TrainGitHub.HttpError",
  {
    status: Schema.Number,
    path: Schema.String,
    message: Schema.String,
  },
) {}

export class GitHubGraphQLError extends Schema.TaggedError<GitHubGraphQLError>()(
  "TrainGitHub.GraphQLError",
  {
    message: Schema.String,
  },
) {}

export class GitHubInvalidPathError extends Schema.TaggedError<GitHubInvalidPathError>()(
  "TrainGitHub.InvalidPathError",
  {
    path: Schema.String,
  },
) {}

export type GitHubError =
  | TrainTokenSource.TokenError
  | GitHubTransportError
  | GitHubHttpError
  | GitHubGraphQLError
  | GitHubInvalidPathError;

export const RateLimit = Schema.Struct({
  cost: Schema.Number,
  remaining: Schema.Number,
  resetAt: Schema.String,
});
export interface RateLimit extends Schema.Schema.Type<typeof RateLimit> {}

export interface RateLimitEvent {
  readonly status: number;
  readonly waitMs: number;
  readonly attempt: number;
  readonly message: string;
}

export interface GitHubStats {
  readonly spent: number;
  readonly lastRate: RateLimit | undefined;
  readonly rateLimitWaits: number;
  readonly restCalls: number;
}

/** How long to wait after a 403/429: Retry-After seconds, else until X-RateLimit-Reset when nothing remains, else 60 s. */
export function rateLimitWaitMs(headers: { get(name: string): string | null }, nowMs: number): number {
  const clamp = (ms: number) => Math.min(10 * 60_000, Math.max(30_000, ms));
  const after = Number(headers.get("retry-after"));
  if (Number.isFinite(after) && after > 0) return clamp(after * 1000);
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0) return clamp(reset * 1000 - nowMs + 1000);
  return 60_000;
}

/** GitHub's own short error message (never the request): first 160 characters of `message`. */
const readErrorMessage = Effect.fnUntraced(function* (res: Response) {
  return yield* Effect.tryPromise({
    try: async () => {
      const j = (await res.json()) as { message?: unknown };
      return typeof j.message === "string" ? j.message.slice(0, 160) : "";
    },
    catch: () => "",
  }).pipe(Effect.catch(() => Effect.succeed("")));
});

const isRateLimitResponse = (status: number, headers: { get(name: string): string | null }, message: string): boolean => {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get("retry-after") !== null) return true;
  if (headers.get("x-ratelimit-remaining") === "0") return true;
  // A permission 403 always says why ("Resource not accessible by integration"). One without a readable message came
  // beside the secondary rate limit, and failing the cycle on it cancelled the requests waiting that limit out: four
  // cycles in a row failed that way, 10 s after GitHub asked for a 300 s wait (2026-12-24).
  if (message === "") return true;
  return /rate limit|abuse detection/i.test(message);
};

const isRetryable5xx = (status: number): boolean =>
  status === 500 || status === 502 || status === 503 || status === 504;

const TRANSIENT_GRAPHQL_MESSAGE_RE = /^Something went wrong while executing your query\b/i;

/**
 * Transient GraphQL errors inside an HTTP 200 envelope: explicit `INTERNAL` / `SERVICE_UNAVAILABLE` types, or
 * GitHub's typeless `"Something went wrong while executing your query..."` timeout/backend failures (2026-12-25:
 * 17:19:40Z, 17:20:49Z, 18:11:55Z, 18:13:49Z aborted merge-train cycles immediately because `e.type` was omitted).
 */
const isTransientGraphQLError = (e: { message?: string; type?: string }): boolean =>
  e.type === "INTERNAL" ||
  e.type === "SERVICE_UNAVAILABLE" ||
  (!e.type && typeof e.message === "string" && TRANSIENT_GRAPHQL_MESSAGE_RE.test(e.message));

/**
 * A response the shared retry policy may send again: one of GitHub's transient 5xx, a transient or empty 200 GraphQL
 * body, or a rate limit. Internal to this module: when the policy stops (or the request may not be retried) it becomes
 * a `GitHubHttpError` or `GitHubGraphQLError`.
 */
class GitHubRetryableResponse extends Schema.TaggedError<GitHubRetryableResponse>()(
  "TrainGitHub.RetryableResponse",
  {
    kind: Schema.Literals(["server-error", "rate-limit", "empty-graphql"]),
    status: Schema.Number,
    path: Schema.String,
    message: Schema.String,
    /** For a rate limit: how long GitHub asked us to wait (`rateLimitWaitMs`). */
    waitMs: Schema.Number,
  },
) {}

const asFinalError = <A, E, R>(self: Effect.Effect<A, E | GitHubRetryableResponse, R>) =>
  self.pipe(
    Effect.mapError((e): Exclude<E, GitHubRetryableResponse> | GitHubHttpError | GitHubGraphQLError =>
      e instanceof GitHubRetryableResponse
        ? e.kind === "empty-graphql"
          ? new GitHubGraphQLError({ message: e.message })
          : new GitHubHttpError({ status: e.status, path: e.path, message: e.message })
        : (e as Exclude<E, GitHubRetryableResponse>)),
  );

/** At most this many waits after a 5xx or transient/empty 200 GraphQL response. */
export const SERVER_ERROR_RETRIES = 5;
/** Base delay for server-error exponential backoff (2, 4, 8, 16, 30 s before ±20% jitter). */
export const SERVER_ERROR_BASE_DELAY_MS = 2_000;
/** Cap on each unjittered server-error backoff step so 5 retries span 48–72 s (mean 60 s). */
export const SERVER_ERROR_MAX_DELAY_MS = 30_000;
/** At most this many rate-limit waits, each as long as GitHub asks (`rateLimitWaitMs`). */
export const RATE_LIMIT_RETRIES = 8;

/**
 * Exponential backoff for a 1-based server-error retry attempt: `min(30 s, 2 s * 2^(attempt - 1))` with ±20% jitter
 * (`random` in `[0, 1)`), matching Effect's `Schedule.jittered`. Five retries span 48–72 s (mean 60 s) so a ~60 s
 * GitHub 502 blip does not abort the cycle (2026-12-25: 16:47:08Z exhausted the old 3-retry / 12 s budget).
 */
export function serverErrorBackoffMs(attempt: number, random: number): number {
  const base = Math.min(SERVER_ERROR_MAX_DELAY_MS, SERVER_ERROR_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  const unit = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0.5;
  return Math.round(base * (0.8 + 0.4 * unit));
}

/**
 * The shared retry policy for GitHub requests (GraphQL and idempotent REST): a 5xx or transient/empty 200 GraphQL
 * response is sent again up to 5 times with capped exponential backoff (2, 4, 8, 16, 30 s, ±20% jitter); a rate limit
 * up to 8 times, each after the wait GitHub asked for. The two budgets are separate, as they were in the GraphQL loop
 * this replaces. Anything else (transport errors, other statuses) stops at once. Each wait for a rate limit is counted
 * and reported through `onRateLimit` before the wait.
 */
const retryPolicy = (onRateLimit: (event: RateLimitEvent) => Effect.Effect<void>) =>
  Schedule.fromStep(
    Effect.sync(() => {
      let serverErrors = 0;
      let limited = 0;
      return (_now: number, input: unknown) => {
        if (!(input instanceof GitHubRetryableResponse)) return Cause.done(0);
        if (input.kind === "server-error" || input.kind === "empty-graphql") {
          if (serverErrors >= SERVER_ERROR_RETRIES) return Cause.done(serverErrors);
          serverErrors++;
          const attempt = serverErrors;
          return Random.next.pipe(
            Effect.map((r) => [attempt, Duration.millis(serverErrorBackoffMs(attempt, r))] as [number, Duration.Duration]),
          );
        }
        if (limited >= RATE_LIMIT_RETRIES) return Cause.done(limited);
        limited++;
        const event: RateLimitEvent = { status: input.status, waitMs: input.waitMs, attempt: limited, message: input.message };
        return onRateLimit(event).pipe(
          Effect.as([limited, Duration.millis(input.waitMs)] as [number, Duration.Duration]),
        );
      };
    }),
  );

export interface RestOptions {
  readonly method?: "GET" | "POST" | "PATCH";
  readonly body?: unknown;
  /**
   * Whether the request may be sent again under the shared retry policy. Default: true for GET, false otherwise. Set
   * it only for writes that are idempotent (closing a PR: `PATCH {state: "closed"}`). A POST that creates something
   * (a review comment) must not be retried: a 5xx can come back after GitHub created it, and a second send duplicates
   * it. Such a write is retried by its caller on a later cycle, once.
   */
  readonly idempotent?: boolean;
}

export interface Interface {
  readonly graphql: <T>(query: string, variables: Record<string, unknown>) => Effect.Effect<T, GitHubError>;
  readonly rest: <T>(path: string, opts?: RestOptions) => Effect.Effect<T, GitHubError>;
  readonly gitEnv: () => Effect.Effect<Record<string, string>, TrainTokenSource.TokenError>;
  readonly stats: () => Effect.Effect<GitHubStats>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/train/GitHub",
) {}

export interface GitHubOptions {
  readonly fetchImpl?: typeof fetch;
  readonly proxy?: string;
  readonly onRateLimit?: (event: RateLimitEvent) => Effect.Effect<void>;
}

const REST_PATH_RE = /^\/repos\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/?=&-]+$/;

export const layer = (options: GitHubOptions = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const tokens = yield* TrainTokenSource.Service;
      const fetchImpl = options.fetchImpl ?? fetch;
      const statsRef = yield* Ref.make<GitHubStats>({
        spent: 0,
        lastRate: undefined,
        rateLimitWaits: 0,
        restCalls: 0,
      });

      const reportRateLimit = (event: RateLimitEvent) =>
        Effect.gen(function* () {
          yield* Ref.update(statsRef, (s) => ({ ...s, rateLimitWaits: s.rateLimitWaits + 1 }));
          if (options.onRateLimit) {
            yield* options.onRateLimit(event);
          } else {
            yield* Effect.logWarning("train.rate-limited").pipe(
              Effect.annotateLogs({
                status: event.status,
                wait_s: Math.round(event.waitMs / 1000),
                attempt: event.attempt,
                message: event.message,
              }),
            );
          }
        });

      /**
       * Sends `attempt` again under the shared retry policy (`retryPolicy`) when `retry` is set. Every attempt is a real
       * request: it takes a token and counts in the stats like the first one.
       */
      const withRetry = <A, E>(attempt: Effect.Effect<A, E | GitHubRetryableResponse>, retry: boolean) =>
        asFinalError<A, E, never>(retry ? attempt.pipe(Effect.retry(retryPolicy(reportRateLimit))) : attempt);

      /** Classifies a non-OK response: retryable (5xx, rate limit) or a final `GitHubHttpError`. */
      const failedResponse = Effect.fnUntraced(function* (res: Response, path: string, finalMessage?: string, fallback = "") {
        const message = yield* readErrorMessage(res);
        // The log shows only the message: without one, "TrainGitHub.HttpError" said nothing of the status (2026-12-24).
        const reported = finalMessage ?? (message || fallback);
        if (isRetryable5xx(res.status)) {
          return yield* new GitHubRetryableResponse({ kind: "server-error", status: res.status, path, message: reported, waitMs: 0 });
        }
        if (isRateLimitResponse(res.status, res.headers, message)) {
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* new GitHubRetryableResponse({
            kind: "rate-limit",
            status: res.status,
            path,
            message: reported,
            waitMs: rateLimitWaitMs(res.headers, nowMs),
          });
        }
        return yield* new GitHubHttpError({ status: res.status, path, message: reported });
      });

      /**
       * One GraphQL call. A 403 or 429 is GitHub's primary or secondary rate limit (the queue App is shared with the
       * merge-queue Lambda, and two scans at once trip the secondary limit): wait as long as `Retry-After` or
       * `X-RateLimit-Reset` says (at least 30 s, at most 10 minutes) and send the same request again, up to 8 times, so a
       * scan keeps its place instead of starting over. Incident 2026-12-15: without this the daemon restarted its whole
       * scan every 15 s and spent the limit the Lambda needs. A 5xx or transient GraphQL error is sent again up to 5
       * times (`retryPolicy`).
       */
      const graphql = Effect.fn("TrainGitHub.graphql")(function* <T>(query: string, variables: Record<string, unknown>) {
        let authRetried = false;
        const attempt = Effect.gen(function* () {
          for (;;) {
            const tok = yield* tokens.token();
            const res = yield* Effect.tryPromise({
              try: (signal) =>
                fetchImpl("https://api.github.com/graphql", {
                  method: "POST",
                  headers: {
                    authorization: `bearer ${Redacted.value(tok)}`,
                    "content-type": "application/json",
                    "user-agent": "shrincs-merge-train",
                  },
                  body: JSON.stringify({ query, variables }),
                  signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
                  ...(options.proxy ? { proxy: options.proxy } : {}),
                } as RequestInit),
              catch: (cause) => new GitHubTransportError({ url: "https://api.github.com/graphql", cause }),
            });

            if (res.status === 401 && !authRetried) {
              authRetried = true;
              yield* tokens.invalidate();
              continue;
            }
            if (!res.ok) return yield* failedResponse(res, "/graphql", undefined, `HTTP ${res.status}`);
            const rawText = yield* Effect.tryPromise({
              try: () => res.text(),
              catch: (cause) => new GitHubTransportError({ url: "https://api.github.com/graphql", cause }),
            });
            // An empty or truncated 200 body does not parse: it counts as an empty answer and is retried below.
            let rawBody: unknown = null;
            try {
              rawBody = JSON.parse(rawText);
            } catch {
              rawBody = null;
            }
            // GitHub can answer 200 with a null or non-object body (incident 2026-12-17: `body.errors` on null threw a
            // TypeError that failed 25 cycles; incident 2026-12-20: deep full scans hit transient empty 200 bodies).
            // Retry empty/null bodies under the shared retry policy so scans keep their cursor instead of restarting.
            if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
              return yield* new GitHubRetryableResponse({
                kind: "empty-graphql",
                status: res.status,
                path: "/graphql",
                message: "empty GraphQL response",
                waitMs: 0,
              });
            }
            const body = rawBody as {
              data?: (T & { rateLimit?: RateLimit }) | null;
              errors?: ({ message: string; type?: string } | null)[] | null;
            };
            const errors = Array.isArray(body.errors)
              ? body.errors.filter((e): e is { message: string; type?: string } => e !== null && e !== undefined)
              : [];
            const fatalErrors = errors.filter((e) => e.type !== "NOT_FOUND");
            const data = typeof body.data === "object" && body.data !== null ? body.data : undefined;
            if (!data || fatalErrors.length > 0) {
              const errs = fatalErrors.length > 0 ? fatalErrors : errors;
              const message = errs.map((e) => e.type ?? e.message).filter(Boolean).join("; ").slice(0, 300) || "empty GraphQL response";
              if (fatalErrors.length === 0) {
                return yield* new GitHubRetryableResponse({
                  kind: "empty-graphql",
                  status: res.status,
                  path: "/graphql",
                  message,
                  waitMs: 0,
                });
              }
              const isGqlRateLimit = fatalErrors.some(
                (e) => e.type === "RATE_LIMITED" || /rate limit|abuse detection/i.test(e.message ?? ""),
              );
              if (isGqlRateLimit) {
                const nowMs = yield* Clock.currentTimeMillis;
                return yield* new GitHubRetryableResponse({
                  kind: "rate-limit",
                  status: res.status,
                  path: "/graphql",
                  message,
                  waitMs: rateLimitWaitMs(res.headers, nowMs),
                });
              }
              // GitHub's own transient failures inside a 200 envelope get the same budget as a 5xx.
              if (fatalErrors.every(isTransientGraphQLError)) {
                return yield* new GitHubRetryableResponse({
                  kind: "empty-graphql",
                  status: res.status,
                  path: "/graphql",
                  message,
                  waitMs: 0,
                });
              }
              return yield* new GitHubGraphQLError({ message });
            }
            return data;
          }
        });
        // The train's GraphQL queries only read, so the whole policy applies.
        const data = yield* withRetry(attempt, true);
        if (data.rateLimit) {
          const rateLimit = data.rateLimit;
          yield* Ref.update(statsRef, (s) => ({
            ...s,
            lastRate: rateLimit,
            spent: s.spent + rateLimit.cost,
          }));
        }
        return data as T;
      });

      /**
       * One REST call. GETs, and writes the caller marks `idempotent`, go through the same retry policy as GraphQL;
       * other writes are sent once (see `RestOptions.idempotent`). Every attempt counts in `restCalls`.
       */
      const rest = Effect.fn("TrainGitHub.rest")(function* <T>(path: string, opts?: RestOptions) {
        if (!REST_PATH_RE.test(path)) {
          return yield* new GitHubInvalidPathError({ path });
        }
        const url = `https://api.github.com${path}`;
        const method = opts?.method ?? "GET";
        const idempotent = opts?.idempotent ?? method === "GET";
        const errorPath = path.replace(/\?.*/, "");
        let authRetried = false;
        const attempt = Effect.gen(function* () {
          for (;;) {
            yield* Ref.update(statsRef, (s) => ({ ...s, restCalls: s.restCalls + 1 }));
            const tok = yield* tokens.token();
            const res = yield* Effect.tryPromise({
              try: (signal) =>
                fetchImpl(url, {
                  method,
                  headers: {
                    authorization: `bearer ${Redacted.value(tok)}`,
                    accept: "application/vnd.github+json",
                    "user-agent": "shrincs-merge-train",
                    ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
                  },
                  ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
                  signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
                  ...(options.proxy ? { proxy: options.proxy } : {}),
                } as RequestInit),
              catch: (cause) => new GitHubTransportError({ url, cause }),
            });
            // GitHub refuses a 401 before acting on the request, so one more send is safe for every method.
            if (res.status === 401 && !authRetried) {
              authRetried = true;
              yield* tokens.invalidate();
              continue;
            }
            if (!res.ok) return yield* failedResponse(res, errorPath, `HTTP ${res.status}`);
            return res;
          }
        });
        const res = yield* withRetry(attempt, idempotent);
        return yield* Effect.tryPromise({
          try: () => res.json() as Promise<T>,
          catch: (cause) => new GitHubTransportError({ url, cause }),
        });
      });

      const gitEnv = Effect.fn("TrainGitHub.gitEnv")(function* () {
        const tok = yield* tokens.token();
        const basic = Buffer.from(`x-access-token:${Redacted.value(tok)}`).toString("base64");
        return {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
        };
      });

      const stats = Effect.fnUntraced(function* () {
        return yield* Ref.get(statsRef);
      });

      return Service.of({ graphql, rest, gitEnv, stats });
    }),
  );

export * as TrainGitHub from "./github.ts";
