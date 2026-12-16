// GitHub access goes only through this interface (sign-in App 0: device flow + web flow, no repo permissions).
// The production implementation talks to github.com; tests use a fake.
import { Effect, Option, Schema, Struct } from "effect";
import type { Mutable } from "effect/Types";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import { ApiError } from "./util.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const DeviceStart = Schema.Struct({
  device_code: Schema.NonEmptyString,
  user_code: Schema.NonEmptyString,
  verification_uri: Schema.NonEmptyString,
  interval: PositiveInt,
  expires_in: PositiveInt,
});

/** GitHub device flow interval and expiry are in seconds. */
export interface DeviceFlowStart extends Mutable<typeof DeviceStart.Type> {}

export type DeviceFlowPoll =
  | { status: "pending" }
  | { status: "slow_down"; interval: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "ok"; token: string };

export interface Viewer {
  databaseId: number;
  login: string;
  createdAt: string; // ISO
  /**
   * Public contribution counts (commits, PRs, issues, reviews) keyed by calendar month "YYYY-MM". Stored and shown as
   * tier inputs; since tiers-3 they do not gate entry (only the account age does, policy/tiers.yaml `entry_bar`).
   */
  contributionsByMonth: Record<string, number>;
}

export interface GitHubClient {
  startDeviceFlow(signal?: AbortSignal): Promise<DeviceFlowStart>;
  startDeviceFlowEffect?(): Effect.Effect<DeviceFlowStart, ApiError>;
  pollDeviceFlow(deviceCode: string, signal?: AbortSignal): Promise<DeviceFlowPoll>;
  pollDeviceFlowEffect?(deviceCode: string): Effect.Effect<DeviceFlowPoll, ApiError>;
  /** Browser web flow (maintainers, badge confirmations): authorize URL for a given state value. */
  webAuthorizeUrl(state: string): string;
  exchangeWebCode(code: string, signal?: AbortSignal): Promise<{ token: string } | null>;
  exchangeWebCodeEffect?(code: string): Effect.Effect<{ token: string } | null, ApiError>;
  /** GraphQL viewer query with contributionsCollection over the given window. The token is discarded after. */
  fetchViewer(token: string, from: Date, to: Date, signal?: AbortSignal): Promise<Viewer>;
  fetchViewerEffect?(token: string, from: Date, to: Date): Effect.Effect<Viewer, ApiError>;
  /** Public data for a known login (Recheck tier), with a server-side read credential and no user token (ADR 4004). */
  fetchUser(login: string, from: Date, to: Date, signal?: AbortSignal): Promise<Viewer>;
  fetchUserEffect?(login: string, from: Date, to: Date): Effect.Effect<Viewer, ApiError>;
}

export const GITHUB_TIMEOUT_MS = 10_000;

/**
 * Credential for public reads by login (Recheck tier): a fixed token, or a function that returns a current one
 * (in production a short-lived installation token from `broker-reporter`; ADR 4004 amendment). Optionally exposes
 * `getEffect()` for native Effect callers and `invalidate(token)` so HTTP 401 responses evict a stale cached token.
 */
export type ReadCredential =
  | string
  | (((signal?: AbortSignal) => Promise<string>) & {
      readonly getEffect?: () => Effect.Effect<string, unknown>;
      readonly invalidate?: (token: string) => void;
    });

const OAuthValue = Schema.NonEmptyString.check(Schema.isTrimmed());
// Only an explicit OAuth error may end a poll without a token.
const TokenResponse = Schema.Struct({
  access_token: Schema.optionalKey(OAuthValue),
  error: Schema.optionalKey(OAuthValue),
  interval: Schema.optionalKey(Schema.NullOr(PositiveInt)),
}).check(Schema.makeFilter(({ access_token, error }) => Boolean(access_token) !== Boolean(error)));

// Check errors before decoding a possibly partial user, especially for NOT_FOUND.
const GraphQLResponse = Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ type: Schema.optionalKey(Schema.String) }))),
  data: Schema.optionalKey(Schema.NullOr(Schema.Struct({ u: Schema.optionalKey(Schema.Unknown) }))),
});
const ContributionDay = Schema.Struct({
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  contributionCount: Schema.Int,
});
const ContributionWeek = Schema.Struct({
  contributionDays: Schema.optionalKey(Schema.NullOr(Schema.Array(ContributionDay))),
});
const ContributionCalendar = Schema.Struct({
  weeks: Schema.optionalKey(Schema.NullOr(Schema.Array(ContributionWeek))),
});
const Contributions = Schema.Struct({
  contributionCalendar: Schema.optionalKey(Schema.NullOr(ContributionCalendar)),
});
const GraphQLUser = Schema.Struct({
  databaseId: PositiveInt,
  login: Schema.NonEmptyString,
  createdAt: Schema.String.check(Schema.makeFilter((s) => Number.isFinite(Date.parse(s)))),
  contributionsCollection: Schema.optionalKey(Schema.NullOr(Contributions)),
});

const endpoints = {
  "device-start": "https://github.com/login/device/code",
  "device-poll": "https://github.com/login/oauth/access_token",
  "oauth-exchange": "https://github.com/login/oauth/access_token",
  graphql: "https://api.github.com/graphql",
};

// Only carry safe diagnostics across the boundary, never a request, token or decoder input.
class GitHubRequestError extends Schema.TaggedError<GitHubRequestError>()("GitHub.RequestError", {
  operation: Schema.Literals(Struct.keys(endpoints)),
  reason: Schema.Union([Schema.Int, Schema.Literals(["timeout", "network", "invalid-json", "unavailable"])]),
}) {}

const DEVICE_EXPIRED_ERRORS = new Set(["expired_token", "incorrect_device_code", "bad_verification_code"]);
const WEB_CODE_INVALID_ERRORS = new Set([
  "bad_verification_code",
  "incorrect_client_credentials",
  "redirect_uri_mismatch",
  "access_denied",
]);

class GitHubLookupError extends Schema.TaggedError<GitHubLookupError>()("GitHub.LookupError", {
  reason: Schema.Literals([
    "github-app-credential-unconfigured", "github-app-credential-unavailable",
    "github-graphql-errors", "github-graphql-empty", "login-not-found",
  ]),
}) {}

function toApiError(error: GitHubRequestError | GitHubLookupError): ApiError {
  if (error._tag === "GitHub.RequestError") return new ApiError("unavailable", `github-${error.operation}-${error.reason}`);
  return new ApiError(error.reason === "login-not-found" ? "invalid-input" : "unavailable", error.reason);
}

/** A viewer read failure another attempt may fix (transport, timeout, 5xx or rate limit), never an auth or decoder failure. */
export function transientViewerFailure(error: ApiError): boolean {
  if (error.category !== "unavailable" || !error.reason?.startsWith("github-graphql-")) return false;
  const detail = error.reason.slice("github-graphql-".length);
  if (detail === "timeout" || detail === "network" || detail === "unavailable") return true;
  const status = /^\d{3}$/.test(detail) ? Number(detail) : 0;
  return status === 429 || status >= 500;
}

function timedOut(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
}

const readToken = Effect.fn("GitHub.readToken")(function* (credential: ReadCredential | null) {
  if (!credential) return yield* new GitHubLookupError({ reason: "github-app-credential-unconfigured" });
  if (typeof credential === "string") return credential;
  const unavailable = () => new GitHubLookupError({ reason: "github-app-credential-unavailable" });
  const token = yield* (typeof credential.getEffect === "function"
    ? credential.getEffect().pipe(Effect.mapError(unavailable))
    : Effect.tryPromise({ try: (signal) => credential(signal), catch: unavailable }));
  if (!token) return yield* unavailable();
  return token;
});

/** Evict a cached read token after an HTTP 401 so the next read mints a fresh one. Never throws. */
export function invalidateReadCredential(credential: ReadCredential | null, token: string): void {
  if (!token || typeof credential !== "function" || typeof credential.invalidate !== "function") return;
  try {
    credential.invalidate(token);
  } catch {
    // Best-effort credential invalidation must never mask the HTTP 401 error or leak details.
  }
}

const decodeViewer = Effect.fn("GitHub.decodeViewer")(function* (response: typeof GraphQLResponse.Type, login?: string) {
  if (response.errors?.length) {
    const missing = login && response.errors.some((e) => e.type === "NOT_FOUND");
    return yield* new GitHubLookupError({ reason: missing ? "login-not-found" : "github-graphql-errors" });
  }
  const user = response.data?.u;
  if (user === null || user === undefined) return yield* new GitHubLookupError({ reason: "github-graphql-empty" });
  const v = yield* Schema.decodeUnknownEffect(GraphQLUser)(user).pipe(
    Effect.mapError(() => new GitHubRequestError({ operation: "graphql", reason: "invalid-json" })),
  );
  const weeks = v.contributionsCollection?.contributionCalendar?.weeks;
  if (!weeks) return yield* new GitHubLookupError({ reason: "github-graphql-empty" });
  const byMonth: Record<string, number> = {};
  for (const week of weeks) {
    for (const day of week.contributionDays ?? []) {
      const month = day.date.slice(0, 7);
      if (day.contributionCount > 0) byMonth[month] = (byMonth[month] ?? 0) + day.contributionCount;
    }
  }
  return { databaseId: v.databaseId, login: v.login, createdAt: v.createdAt, contributionsByMonth: byMonth };
});

// Stateless module-scoped FetchHttpClient; Fetch and TracerPropagationEnabled are provided per request.
const fetchHttpClient = HttpClient.withScope(
  Effect.runSync(Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer)),
);

/** Production client against github.com (sign-in App 0). */
export class HttpGitHubClient implements GitHubClient {
  private readonly shutdownSignal?: AbortSignal;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly callbackUrl: string,
    private readonly appToken: ReadCredential | null = null,
    opts: { timeoutMs?: number; fetch?: typeof fetch; shutdownSignal?: AbortSignal } = {},
  ) {
    this.shutdownSignal = opts.shutdownSignal;
    this.timeoutMs = opts.timeoutMs ?? GITHUB_TIMEOUT_MS;
    const transport = opts.fetch;
    this.fetchFn = transport ? (url, init) => transport(String(url), init) : fetch;
  }

  private runEffect<A>(
    program: Effect.Effect<A, GitHubRequestError | GitHubLookupError>,
  ): Effect.Effect<A, ApiError> {
    const shutdown = this.shutdownSignal;
    const execute = program.pipe(
      Effect.provideService(FetchHttpClient.Fetch, this.fetchFn),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(toApiError),
    );
    if (!shutdown) return execute;
    return Effect.suspend(() => {
      if (shutdown.aborted) return Effect.fail(new ApiError("unavailable", "request-aborted"));
      const aborted = Effect.callback<never, ApiError>((resume) => {
        const onAbort = () => resume(Effect.fail(new ApiError("unavailable", "request-aborted")));
        if (shutdown.aborted) {
          onAbort();
          return;
        }
        shutdown.addEventListener("abort", onAbort, { once: true });
        return Effect.sync(() => shutdown.removeEventListener("abort", onAbort));
      });
      return Effect.raceFirst(aborted, execute).pipe(
        Effect.catch((error) => Effect.fail(shutdown.aborted ? new ApiError("unavailable", "request-aborted") : error)),
        Effect.flatMap((result) => shutdown.aborted ? Effect.fail(new ApiError("unavailable", "request-aborted")) : Effect.succeed(result)),
      );
    });
  }

  private async runPromise<A>(effect: Effect.Effect<A, ApiError>, signal?: AbortSignal): Promise<A> {
    if (this.shutdownSignal) signal = signal ? AbortSignal.any([signal, this.shutdownSignal]) : this.shutdownSignal;
    if (signal?.aborted) throw new ApiError("unavailable", "request-aborted");
    return Effect.runPromise(effect, { signal }).catch((error: unknown) => {
      if (signal?.aborted) throw new ApiError("unavailable", "request-aborted");
      throw error;
    });
  }

  private postJson<A>(operation: keyof typeof endpoints, body: unknown, schema: Schema.Decoder<A>, token?: string) {
    const failure = (reason: GitHubRequestError["reason"]) => new GitHubRequestError({ operation, reason });
    return Effect.gen(function* () {
      const response = yield* fetchHttpClient.post(endpoints[operation], {
        headers: token === undefined ? { Accept: "application/json" } : { Authorization: `bearer ${token}` },
        body: HttpBody.raw(JSON.stringify(body), { contentType: "application/json" }),
      }).pipe(Effect.mapError((error) => failure(timedOut(error.cause) ? "timeout" : "network")));
      if (response.status < 200 || response.status >= 300) return yield* failure(response.status);

      // FetchHttpClient always supplies a Web response. Use its JSON reader so injected json-only doubles work too.
      const web = Option.getOrThrow(HttpClientResponse.toWeb(response));
      const json: unknown = yield* Effect.tryPromise({
        try: () => web.json(),
        catch: (cause) => failure(timedOut(cause) ? "timeout" : "invalid-json"),
      });
      return yield* Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError(() => failure("invalid-json")));
    }).pipe(
      // One deadline covers dispatch and body; closing the scope aborts even a stalled body.
      Effect.scoped,
      Effect.timeoutOrElse({ duration: this.timeoutMs, orElse: () => failure("timeout") }),
    );
  }

  startDeviceFlowEffect(): Effect.Effect<DeviceFlowStart, ApiError> {
    return this.runEffect(this.postJson("device-start", { client_id: this.clientId }, DeviceStart));
  }

  startDeviceFlow(signal?: AbortSignal): Promise<DeviceFlowStart> {
    return this.runPromise(this.startDeviceFlowEffect(), signal);
  }

  pollDeviceFlowEffect(deviceCode: string): Effect.Effect<DeviceFlowPoll, ApiError> {
    return this.runEffect(this.postJson(
      "device-poll",
      { client_id: this.clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
      TokenResponse,
    ).pipe(Effect.flatMap((j): Effect.Effect<DeviceFlowPoll, GitHubRequestError> => {
      if (j.access_token) return Effect.succeed({ status: "ok", token: j.access_token });
      if (j.error === "authorization_pending") return Effect.succeed({ status: "pending" });
      if (j.error === "slow_down") return Effect.succeed({ status: "slow_down", interval: j.interval ?? 10 });
      if (j.error === "access_denied") return Effect.succeed({ status: "denied" });
      if (j.error && DEVICE_EXPIRED_ERRORS.has(j.error)) return Effect.succeed({ status: "expired" });
      return Effect.fail(new GitHubRequestError({ operation: "device-poll", reason: "unavailable" }));
    })));
  }

  pollDeviceFlow(deviceCode: string, signal?: AbortSignal): Promise<DeviceFlowPoll> {
    return this.runPromise(this.pollDeviceFlowEffect(deviceCode), signal);
  }

  webAuthorizeUrl(state: string): string {
    const u = new URL("https://github.com/login/oauth/authorize");
    u.searchParams.set("client_id", this.clientId);
    u.searchParams.set("redirect_uri", this.callbackUrl);
    u.searchParams.set("state", state);
    return u.toString();
  }

  exchangeWebCodeEffect(code: string): Effect.Effect<{ token: string } | null, ApiError> {
    return this.runEffect(this.postJson(
      "oauth-exchange",
      { client_id: this.clientId, client_secret: this.clientSecret, code, redirect_uri: this.callbackUrl },
      TokenResponse,
    ).pipe(Effect.flatMap((j): Effect.Effect<{ token: string } | null, GitHubRequestError> => {
      if (j.access_token) return Effect.succeed({ token: j.access_token });
      if (j.error && WEB_CODE_INVALID_ERRORS.has(j.error)) return Effect.succeed(null);
      return Effect.fail(new GitHubRequestError({ operation: "oauth-exchange", reason: "unavailable" }));
    })));
  }

  exchangeWebCode(code: string, signal?: AbortSignal): Promise<{ token: string } | null> {
    return this.runPromise(this.exchangeWebCodeEffect(code), signal);
  }

  fetchUserEffect(login: string, from: Date, to: Date): Effect.Effect<Viewer, ApiError> {
    const credential = this.appToken;
    return this.runEffect(readToken(credential).pipe(
      Effect.timeoutOrElse({ duration: this.timeoutMs, orElse: () => new GitHubLookupError({ reason: "github-app-credential-unavailable" }) }),
      Effect.flatMap((token) =>
        this.query(token, from, to, login).pipe(
          Effect.tapError((error) => {
            if (error._tag === "GitHub.RequestError" && error.reason === 401) {
              invalidateReadCredential(credential, token);
            }
            return Effect.void;
          }),
        ),
      ),
    ));
  }

  fetchUser(login: string, from: Date, to: Date, signal?: AbortSignal): Promise<Viewer> {
    return this.runPromise(this.fetchUserEffect(login, from, to), signal);
  }

  fetchViewerEffect(token: string, from: Date, to: Date): Effect.Effect<Viewer, ApiError> {
    return this.runEffect(this.query(token, from, to));
  }

  fetchViewer(token: string, from: Date, to: Date, signal?: AbortSignal): Promise<Viewer> {
    return this.runPromise(this.fetchViewerEffect(token, from, to), signal);
  }

  private query(token: string, from: Date, to: Date, login?: string) {
    const root = login === undefined ? "viewer" : "user(login: $login)";
    const vars = login ? "$login: String!, " : "";
    const query = `query(${vars}$from: DateTime!, $to: DateTime!) { u: ${root} { databaseId login createdAt
      contributionsCollection(from: $from, to: $to) { contributionCalendar { weeks { contributionDays { date contributionCount } } } } } }`;
    return this.postJson(
      "graphql",
      { query, variables: { login, from: from.toISOString(), to: to.toISOString() } },
      GraphQLResponse,
      token,
    ).pipe(Effect.flatMap((response) => decodeViewer(response, login)));
  }
}

const HTTP_GITHUB_PROMISE_ADAPTERS = {
  startDeviceFlow: HttpGitHubClient.prototype.startDeviceFlow,
  pollDeviceFlow: HttpGitHubClient.prototype.pollDeviceFlow,
  exchangeWebCode: HttpGitHubClient.prototype.exchangeWebCode,
  fetchViewer: HttpGitHubClient.prototype.fetchViewer,
  fetchUser: HttpGitHubClient.prototype.fetchUser,
} as const;

/** True when `github` exposes a native Effect method whose Promise adapter has not been spied on or overridden. */
export function hasNativeGitHubEffect<K extends keyof typeof HTTP_GITHUB_PROMISE_ADAPTERS>(
  github: GitHubClient,
  method: K,
): boolean {
  const effectMethod = `${method}Effect` as `${K}Effect`;
  if (typeof github[effectMethod] !== "function") return false;
  if (github instanceof HttpGitHubClient && github[method] !== HTTP_GITHUB_PROMISE_ADAPTERS[method]) return false;
  return true;
}
