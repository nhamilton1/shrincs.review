// IssueFiler backed by `broker-reporter` (infra/modules/github-app-broker): an installation token of the bot App
// with the fixed scope {issues: write} on the content repository. The API sends no scope; the broker's own
// configuration fixes it. Duplicate search uses the same token (issues: write includes issues: read).
// Any broker or GitHub failure throws; fileBug turns that into the manual-filing fallback.
import { Clock, Duration, Effect, Schema } from "effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import type { IssueFiler } from "./bugreport.ts";

export interface BrokerToken {
  token: string;
  expires_at: string;
  permissions: Record<string, string>;
}

/** Invokes one Lambda function synchronously (JSON in, JSON out). */
export interface Invoker {
  invoke(functionName: string, payload: unknown, signal?: AbortSignal): Promise<unknown>;
}

export const ISSUE_FILER_TIMEOUT_MS = 10_000;
/** Hard budget for the whole filing path (broker invoke, duplicate search, create or comment); CloudFront's origin timeout is 30 s. */
export const ISSUE_FILING_BUDGET_MS = 8_000;
/** Rows requested per GitHub open-issues page. */
export const ISSUE_SEARCH_PAGE_SIZE = 100;
/** Maximum 100-row REST pages walked by the duplicate search (4,000 open issues). */
export const MAX_OPEN_ISSUE_PAGES = 40;

const TokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  expires_at: Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))),
  permissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const IssueResponse = Schema.Struct({ number: Schema.Number, html_url: Schema.String });
const CommentResponse = Schema.Struct({ html_url: Schema.String });
const OpenIssues = Schema.Array(Schema.Struct({
  ...IssueResponse.fields,
  title: Schema.String,
  labels: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.optionalKey(Schema.String) })])),
  pull_request: Schema.optionalKey(Schema.Unknown),
}));

// Share only the pending fetch. Absolute broker expiry (including the five-minute margin, read from the caller's
// Clock) and 401 invalidation decide whether a completed credential can be reused.
function brokerCredential(invoker: Invoker, functionName: string, timeoutMs = ISSUE_FILER_TIMEOUT_MS) {
  let cached: BrokerToken | undefined;
  const fetchToken = Effect.gen(function* () {
    const raw = yield* Effect.tryPromise({
      try: (signal) => invoker.invoke(functionName, { action: "token" }, signal),
      catch: (cause) => cause instanceof Error ? cause : new Error("broker-reporter: invoke failed"),
    });
    const result = yield* Schema.decodeUnknownEffect(TokenResponse)(raw).pipe(
      Effect.mapError(() => new Error("broker-reporter: malformed token response")),
    );
    cached = { ...result, permissions: result.permissions ?? {} };
    return cached;
  }).pipe(Effect.timeout(Duration.millis(timeoutMs)));
  // The shared refresh is made on first use, inside the caller's fiber; every later caller joins the same one.
  let shared: typeof fetchToken | undefined;
  const refresh = Effect.suspend(() => shared ?? Effect.flatMap(Effect.cachedWithTTL(fetchToken, 0), (made) => (shared ??= made)));
  return {
    get: Effect.flatMap(Clock.currentTimeMillis, (now) =>
      cached && Date.parse(cached.expires_at) - 5 * 60_000 > now ? Effect.succeed(cached) : refresh),
    invalidate: (used: BrokerToken) => { if (cached === used) cached = undefined; },
    invalidateToken: (token: string) => { if (cached?.token === token) cached = undefined; },
  };
}

/** Shared stateless FetchHttpClient; per-request Fetch service and scope are supplied at each call. */
const fetchClient = HttpClient.withScope(
  Effect.runSync(Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer)),
);

export class BrokerIssueFiler implements IssueFiler {
  private readonly credential: ReturnType<typeof brokerCredential>;

  constructor(
    invoker: Invoker,
    functionName: string,
    private readonly repo: string,
    private readonly opts: { fetch?: typeof fetch; apiBase?: string; timeoutMs?: number } = {},
  ) {
    this.credential = brokerCredential(invoker, functionName, opts.timeoutMs);
  }

  private runWithSignal<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return Effect.runPromise(effect, { signal });
  }

  private ghEffect<A>(schema: Schema.Decoder<A>, path: string, body?: unknown) {
    const url = `${this.opts.apiBase ?? "https://api.github.com"}${path}`;
    const transport = this.opts.fetch;
    const method = body === undefined ? "GET" : "POST";
    return Effect.gen({ self: this }, function* () {
      const credential = yield* this.credential.get;
      const headers = {
        Authorization: `Bearer ${credential.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "shrincs-review-api",
      };
      const res = yield* (method === "GET"
        ? fetchClient.get(url, { headers })
        : fetchClient.post(url, { headers, body: HttpBody.raw(JSON.stringify(body), { contentType: "application/json" }) }));
      if (res.status === 401) this.credential.invalidate(credential);
      if (res.status < 200 || res.status >= 300) {
        return yield* Effect.fail(new Error(`github: ${method} ${path.split("?")[0]} -> ${res.status}`));
      }
      return yield* HttpClientResponse.schemaBodyJson(schema)(res);
    }).pipe(
      Effect.scoped,
      Effect.timeout(this.opts.timeoutMs ?? ISSUE_FILER_TIMEOUT_MS),
      Effect.provideService(FetchHttpClient.Fetch, transport ? (url, init) => transport(String(url), init) : fetch),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
  }

  /** Checks whether the broker installation token grants `issues: write`. */
  hasIssuesWriteEffect() {
    return Effect.map(this.credential.get, (credential) => credential.permissions.issues === "write");
  }

  /** Lists open repository issues matching the requested label, excluding pull requests, across bounded pages. */
  searchOpenIssuesEffect(label: "bug" | "enhancement" = "bug") {
    return Effect.gen({ self: this }, function* () {
      const open: Array<{ number: number; url: string; title: string; labels: string[] }> = [];
      for (let page = 1; page <= MAX_OPEN_ISSUE_PAGES; page++) {
        const base = `/repos/${this.repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=${ISSUE_SEARCH_PAGE_SIZE}`;
        const rows = yield* this.ghEffect(OpenIssues, page === 1 ? base : `${base}&page=${page}`);
        for (const i of rows) {
          if (!i.pull_request) {
            open.push({
              number: i.number,
              url: i.html_url,
              title: i.title,
              labels: i.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
            });
          }
        }
        if (rows.length < ISSUE_SEARCH_PAGE_SIZE) break;
      }
      return open;
    }).pipe(Effect.timeout(this.opts.timeoutMs ?? ISSUE_FILER_TIMEOUT_MS));
  }

  /** Lists open repository issues labelled `bug`, excluding pull requests. */
  searchOpenBugsEffect() {
    return this.searchOpenIssuesEffect("bug");
  }

  /** Creates a GitHub issue in the configured repository. */
  createEffect(title: string, body: string, labels: string[]) {
    return this.ghEffect(IssueResponse, `/repos/${this.repo}/issues`, { title, body, labels }).pipe(
      Effect.map((r) => ({ number: r.number, url: r.html_url })),
    );
  }

  /** Posts a comment on an existing GitHub issue in the configured repository. */
  commentEffect(issue: number, body: string) {
    return this.ghEffect(CommentResponse, `/repos/${this.repo}/issues/${issue}/comments`, { body }).pipe(
      Effect.map((r) => ({ url: r.html_url })),
    );
  }

  hasIssuesWrite(signal?: AbortSignal): Promise<boolean> {
    return this.runWithSignal(this.hasIssuesWriteEffect(), signal);
  }

  searchOpenIssues(label: "bug" | "enhancement" = "bug", signal?: AbortSignal) {
    return this.runWithSignal(this.searchOpenIssuesEffect(label), signal);
  }

  searchOpenBugs(signal?: AbortSignal) {
    return this.runWithSignal(this.searchOpenBugsEffect(), signal);
  }

  create(title: string, body: string, labels: string[], signal?: AbortSignal) {
    return this.runWithSignal(this.createEffect(title, body, labels), signal);
  }

  comment(issue: number, body: string, signal?: AbortSignal) {
    return this.runWithSignal(this.commentEffect(issue, body), signal);
  }
}

/**
 * Proxy for `url` from HTTPS_PROXY / https_proxy, unless NO_PROXY / no_proxy matches the host (exact, `.suffix`
 * or `suffix` domain match, `*` for all). The API host has no direct egress (ADR 0034): every outbound call must
 * name the proxy. Returns undefined for a direct connection.
 */
export function proxyFor(url: string, env: Record<string, string | undefined>): string | undefined {
  const proxy = env.HTTPS_PROXY || env.https_proxy;
  if (!proxy) return undefined;
  const host = new URL(url).hostname.toLowerCase();
  const no = (env.NO_PROXY || env.no_proxy || "").split(",").map((e) => e.trim().toLowerCase().replace(/:\d+$/, "")).filter(Boolean);
  for (const e of no) {
    if (e === "*") return undefined;
    const d = e.replace(/^\*?\./, "");
    if (host === d || host.endsWith(`.${d}`)) return undefined;
  }
  return proxy;
}

/**
 * Request handler for the AWS SDK. The default NodeHttpHandler ignores HTTPS_PROXY, so on the API host the invoke
 * tried a direct connection and hung (production, 2026-12-11). FetchHttpHandler with a customFetch hands Bun's
 * fetch an explicit `proxy` chosen per request from the env.
 */
export async function awsRequestHandler(env: Record<string, string | undefined>, requestTimeout = ISSUE_FILER_TIMEOUT_MS) {
  const { FetchHttpHandler } = await import("@smithy/fetch-http-handler");
  const customFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const proxy = proxyFor(url, env);
    return fetch(input, proxy ? ({ ...init, proxy } as RequestInit) : init);
  }) as typeof fetch;
  return new FetchHttpHandler({ requestTimeout, customFetch });
}

/** Lambda invoker for the API host (instance role; reaches lambda.<region>.amazonaws.com through the egress proxy). */
export async function lambdaInvoker(env: Record<string, string | undefined> = process.env): Promise<Invoker> {
  const { LambdaClient, InvokeCommand } = await import("@aws-sdk/client-lambda");
  const client = new LambdaClient({ requestHandler: await awsRequestHandler(env), maxAttempts: 1 });
  return {
    async invoke(functionName, payload, signal) {
      const r = await client.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload ?? {})) }), { abortSignal: signal });
      const text = r.Payload ? Buffer.from(r.Payload).toString("utf8") : "";
      if (r.FunctionError) throw new Error(`${functionName}: ${r.FunctionError}`);
      return text ? JSON.parse(text) : undefined;
    },
  };
}

/**
 * Read credential for public GitHub queries by login (Recheck tier, ADR 4004 amendment): the installation token of
 * `broker-reporter`, cached until 5 minutes before it expires. The API host already may invoke that broker and
 * holds no App key and no long-lived GitHub token (03 §2.1 principle 2). The query reads public data only; the
 * token's `issues: write` scope on the content repository is not used. Throws when the broker gives no token.
 * Exposes `getEffect()` for native Effect callers and `invalidate(token)` so HTTP 401 responses evict a stale token.
 */
export function brokerReadToken(invoker: Invoker, functionName: string) {
  const credential = brokerCredential(invoker, functionName);
  const tokenEffect = Effect.map(credential.get, (entry) => entry.token);
  const read = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    try {
      return await Effect.runPromise(tokenEffect, { signal });
    } finally {
      signal?.throwIfAborted();
    }
  };
  return Object.assign(read, {
    getEffect: () => tokenEffect,
    invalidate: (used: string) => { credential.invalidateToken(used); },
  });
}

/** On unless ISSUE_FILER=0; needs BROKER_REPORTER_FUNCTION_NAME. Tests build the app without it (createApp). */
export function issueFilerEnabled(env: Record<string, string | undefined>): string | null {
  if (env.ISSUE_FILER === "0") return null;
  return env.BROKER_REPORTER_FUNCTION_NAME || null;
}
