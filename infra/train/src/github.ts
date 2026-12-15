// GitHub access for the train (ADR 5098): GraphQL reads, and git fetch/push of the mirror. The token comes from
// broker-train (read-only in dry-run) or, for a local dry run, GH_TOKEN. It is passed to git through the environment
// (GIT_CONFIG_*), never on a command line, and never written to disk.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { TrainAws } from "./aws.ts";

export class TokenError extends Schema.TaggedError<TokenError>()(
  "TrainGitHub.TokenError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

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
  | TokenError
  | GitHubTransportError
  | GitHubHttpError
  | GitHubGraphQLError
  | GitHubInvalidPathError;

export interface TokenSourceInterface {
  readonly token: () => Effect.Effect<Redacted.Redacted<string>, TokenError>;
  readonly invalidate: () => Effect.Effect<void>;
}

export class TokenSource extends Context.Service<TokenSource, TokenSourceInterface>()(
  "@shrincs/train/TokenSource",
) {}

const BrokerTokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  expires_at: Schema.NonEmptyString,
});
const decodeBrokerToken = Schema.decodeUnknownEffect(BrokerTokenResponse);

export const brokerTokenLayer = (fn: string) =>
  Layer.effect(
    TokenSource,
    Effect.gen(function* () {
      const aws = yield* TrainAws.Service;
      const cache = yield* Ref.make<Option.Option<{ readonly token: Redacted.Redacted<string>; readonly expiresAtMs: number }>>(Option.none());
      const lock = Semaphore.makeUnsafe(1);

      const token = Effect.fn("TrainGitHub.BrokerTokens.token")(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(cache);
        if (Option.isSome(cached) && cached.value.expiresAtMs - 5 * 60_000 > nowMs) {
          return cached.value.token;
        }
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const innerNow = yield* Clock.currentTimeMillis;
            const again = yield* Ref.get(cache);
            if (Option.isSome(again) && again.value.expiresAtMs - 5 * 60_000 > innerNow) {
              return again.value.token;
            }
            const raw = yield* aws.invoke<unknown>(fn, { action: "token" }).pipe(
              Effect.mapError((cause) => new TokenError({ message: "broker-train: invoke failed", cause })),
            );
            const decoded = yield* decodeBrokerToken(raw).pipe(
              Effect.mapError((cause) => new TokenError({ message: "broker-train: malformed token response", cause })),
            );
            const expiresAtMs = Date.parse(decoded.expires_at);
            const redacted = Redacted.make(decoded.token);
            yield* Ref.set(cache, Option.some({ token: redacted, expiresAtMs }));
            return redacted;
          }),
        );
      });

      const invalidate = Effect.fn("TrainGitHub.BrokerTokens.invalidate")(function* () {
        yield* Ref.set(cache, Option.none());
      });

      return TokenSource.of({ token, invalidate });
    }),
  );

export const envTokenLayer = (value: Redacted.Redacted<string>) =>
  Layer.succeed(
    TokenSource,
    TokenSource.of({
      token: () => Effect.succeed(value),
      invalidate: () => Effect.void,
    }),
  );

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
  return /rate limit|abuse detection/i.test(message);
};

const isRetryable5xx = (status: number): boolean =>
  status === 500 || status === 502 || status === 503 || status === 504;

export interface Interface {
  readonly graphql: <T>(query: string, variables: Record<string, unknown>) => Effect.Effect<T, GitHubError>;
  readonly rest: <T>(path: string) => Effect.Effect<T, GitHubError>;
  readonly gitEnv: () => Effect.Effect<Record<string, string>, TokenError>;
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
      const tokens = yield* TokenSource;
      const fetchImpl = options.fetchImpl ?? fetch;
      const statsRef = yield* Ref.make<GitHubStats>({
        spent: 0,
        lastRate: undefined,
        rateLimitWaits: 0,
        restCalls: 0,
      });

      /**
       * One GraphQL call. A 403 or 429 is GitHub's primary or secondary rate limit (the queue App is shared with the
       * merge-queue Lambda, and two scans at once trip the secondary limit): wait as long as `Retry-After` or
       * `X-RateLimit-Reset` says (at least 30 s, at most 10 minutes) and send the same request again, up to 8 times, so a
       * scan keeps its place instead of starting over. Incident 2026-12-15: without this the daemon restarted its whole
       * scan every 15 s and spent the limit the Lambda needs.
       */
      const graphql = Effect.fn("TrainGitHub.graphql")(function* <T>(query: string, variables: Record<string, unknown>) {
        let authRetried = false;
        let transientErrors = 0;
        let limited = 0;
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
          if (isRetryable5xx(res.status) && transientErrors < 3) {
            transientErrors++;
            yield* Effect.sleep(Duration.millis(2000 * transientErrors));
            continue;
          }
          if (!res.ok) {
            const message = yield* readErrorMessage(res);
            if (isRateLimitResponse(res.status, res.headers, message) && limited < 8) {
              limited++;
              yield* Ref.update(statsRef, (s) => ({ ...s, rateLimitWaits: s.rateLimitWaits + 1 }));
              const nowMs = yield* Clock.currentTimeMillis;
              const waitMs = rateLimitWaitMs(res.headers, nowMs);
              const event: RateLimitEvent = { status: res.status, waitMs, attempt: limited, message };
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
              yield* Effect.sleep(Duration.millis(waitMs));
              continue;
            }
            return yield* new GitHubHttpError({ status: res.status, path: "/graphql", message });
          }
          const body = yield* Effect.tryPromise({
            try: () => res.json() as Promise<{ data?: T & { rateLimit?: RateLimit }; errors?: { message: string; type?: string }[] }>,
            catch: (cause) => new GitHubTransportError({ url: "https://api.github.com/graphql", cause }),
          });
          const fatalErrors = (body.errors ?? []).filter((e) => e.type !== "NOT_FOUND");
          if (!body.data || fatalErrors.length > 0) {
            const errs = fatalErrors.length > 0 ? fatalErrors : (body.errors ?? []);
            const message = errs.map((e) => e.type ?? e.message).join("; ").slice(0, 300);
            return yield* new GitHubGraphQLError({ message });
          }
          if (body.data.rateLimit) {
            const rateLimit = body.data.rateLimit;
            yield* Ref.update(statsRef, (s) => ({
              ...s,
              lastRate: rateLimit,
              spent: s.spent + rateLimit.cost,
            }));
          }
          return body.data as T;
        }
      });

      const rest = Effect.fn("TrainGitHub.rest")(function* <T>(path: string) {
        if (!REST_PATH_RE.test(path)) {
          return yield* new GitHubInvalidPathError({ path });
        }
        const url = `https://api.github.com${path}`;
        let authRetried = false;
        for (;;) {
          yield* Ref.update(statsRef, (s) => ({ ...s, restCalls: s.restCalls + 1 }));
          const tok = yield* tokens.token();
          const res = yield* Effect.tryPromise({
            try: (signal) =>
              fetchImpl(url, {
                headers: {
                  authorization: `bearer ${Redacted.value(tok)}`,
                  accept: "application/vnd.github+json",
                  "user-agent": "shrincs-merge-train",
                },
                signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
                ...(options.proxy ? { proxy: options.proxy } : {}),
              } as RequestInit),
            catch: (cause) => new GitHubTransportError({ url, cause }),
          });
          if (res.status === 401 && !authRetried) {
            authRetried = true;
            yield* tokens.invalidate();
            continue;
          }
          if (!res.ok) {
            return yield* new GitHubHttpError({
              status: res.status,
              path: path.replace(/\?.*/, ""),
              message: `HTTP ${res.status}`,
            });
          }
          return yield* Effect.tryPromise({
            try: () => res.json() as Promise<T>,
            catch: (cause) => new GitHubTransportError({ url, cause }),
          });
        }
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
