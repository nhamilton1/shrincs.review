// fetch-based GitHub REST/GraphQL client (ADR 5021; 01 §7.7 REQ-762, 03 §2.3 D).
// - `Authorization: Bearer <token>` from a TokenSource (installation token via the caller's broker, or an App JWT
//   inside the broker only); `X-GitHub-Api-Version: 2022-11-28`; user agent `shrincs-review-bot`.
// - Pagination through the `Link` header, only ever to the configured API origin (a token never leaves it).
// - Read and selected idempotent write retries on 5xx and on primary/secondary rate limits (Retry-After / x-ratelimit-reset),
//   bounded by `maxWaitMs` per wait.
// - A per-invocation call budget: every HTTP attempt (including retries) counts; at the limit the client throws
//   BudgetExhaustedError instead of calling GitHub. Create one client per Lambda invocation.
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import { httpAttempt, HttpPortFailure, retryDelay, runHttpClient } from "./http-attempt.ts";
import type { FetchLike, Sleep, TokenSource } from "./ports.ts";

export const API_VERSION = "2022-11-28";
/**
 * Protocol F4 / ADR 0018 (owner decision): nothing the platform runs may write outside the `shrincsnet` organisation.
 * The client refuses a repository with another owner, and refuses any non-read request whose path is not under
 * `/repos/shrincsnet/`, `/graphql` (mutations on node IDs this client looked up in its own repository) or `/app/`
 * (App-level calls: installation tokens and webhook redelivery).
 */
export const ALLOWED_OWNER = "shrincsnet";
const READ_METHODS = new Set(["GET", "HEAD"]);

export function assertOrgRepo(repo: string): void {
  const owner = repo.split("/")[0] ?? "";
  if (owner.toLowerCase() !== ALLOWED_OWNER || repo.split("/").length !== 2) throw new Error(`github: refusing repository ${JSON.stringify(repo)} outside the ${ALLOWED_OWNER} organisation (protocol F4)`);
}

export function assertOrgWrite(method: string, pathname: string): void {
  if (READ_METHODS.has(method.toUpperCase())) return;
  const p = pathname.toLowerCase();
  if (p.startsWith(`/repos/${ALLOWED_OWNER}/`) || p === "/graphql" || p.startsWith("/app/")) return;
  throw new Error(`github: refusing ${method.toUpperCase()} ${pathname} outside the ${ALLOWED_OWNER} organisation (protocol F4)`);
}
export const USER_AGENT = "shrincs-review-bot";
export const DEFAULT_API = "https://api.github.com";
/** Default per-request HTTP timeout (ms) so a stalled GitHub connection never burns a Lambda's timeout. */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** Default per-hop download timeout (ms) for tarballs and release assets. */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
/** Default cap on a single retry/rate-limit sleep (ms). */
export const DEFAULT_MAX_WAIT_MS = 8_000;

export class GitHubError extends Error {
  readonly _tag = "Lambda.GitHubError";
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly detail: string,
    /** Only a single typed GraphQL error is safe to classify without parsing message text. */
    readonly graphqlType?: string,
  ) {
    super(`github ${method} ${path} -> ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubError";
  }
}

export class BudgetExhaustedError extends Error {
  readonly _tag = "Lambda.BudgetExhaustedError";
  constructor(readonly budget: number) {
    super(`github: per-invocation call budget of ${budget} exhausted`);
    this.name = "BudgetExhaustedError";
  }
}

/**
 * The base branch does not exist (404: no such ref, 409: empty repository). Expected until the content repo's
 * `main` is first pushed; callers log `<fn>.base-missing` and finish cleanly instead of failing (ADR 5062).
 */
export class BaseBranchMissingError extends Error {
  constructor(
    readonly branch: string,
    readonly status: number,
  ) {
    super(`github: branch ${branch} does not exist yet (${status})`);
    this.name = "BaseBranchMissingError";
  }
}

export class RateLimitedError extends Error {
  readonly _tag = "Lambda.RateLimitedError";
  constructor(readonly waitMs: number, readonly exhaustedResource?: string) {
    super(`github: rate limited for ${Math.ceil(waitMs / 1000)} s, longer than the allowed wait`);
    this.name = "RateLimitedError";
  }
}

/** A request path with numbers and hashes replaced, for counting by endpoint. */
export function endpointShape(pathname: string): string {
  return pathname.replace(/\/[0-9a-f]{40}(?=\/|$)/g, "/:sha").replace(/\/\d+(?=\/|$)/g, "/:n").replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/:repo");
}

export interface GitHubClientOptions {
  tokens: TokenSource;
  /**
   * Optional further token sources, used for GET and HEAD requests only. They let a caller read with other Apps'
   * installation tokens, so reads spend those installations' hourly limits and writes keep the first one's (the
   * gate, 2026-12-13: one limit of 15,000 calls an hour was not enough). With several, each client starts at one
   * chosen at random, so that many clients spread their reads over all of them. A source that has no token to give
   * or is at its rate limit is dropped for the rest of this client's life and the next one is used; with none
   * left, reads use `tokens`. A read refused with 401 or 403 is made again with `tokens`, that read only.
   */
  readTokens?: TokenSource | readonly TokenSource[];
  /** `owner/name`; repository-scoped methods use it. */
  repo: string;
  baseUrl?: string;
  fetch?: FetchLike;
  sleep?: Sleep;
  /** Max HTTP attempts for this client (one invocation). Default 200. */
  budget?: number;
  /** Retries per request after the first attempt. Default 4. */
  maxRetries?: number;
  /** Longest single wait for a rate limit or retry backoff before giving up. Default 8 s. */
  maxWaitMs?: number;
  /** Base backoff for 5xx. Default 500 ms (doubles per retry, with jitter, capped by maxWaitMs). */
  backoffMs?: number;
  /** Per-attempt HTTP timeout including body reads in milliseconds. Default 15 s. */
  timeoutMs?: number;
  /** Per-hop download timeout in milliseconds (`AbortSignal.timeout`). Default 30 s. */
  downloadTimeoutMs?: number;
  now?: () => number;
  random?: () => number;
}

export interface RequestOptions {
  /** Make a single HTTP attempt, without retries or automatic redirects that could replay a write. */
  noRetry?: boolean;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  accept?: string;
  /** Statuses that resolve instead of throwing (e.g. 404 for "missing"). */
  allow?: number[];
  /** Return the raw Response (body unread) for streaming downloads. */
  raw?: boolean;
  /** Absolute URL (pagination). Must be on the API origin. */
  url?: string;
  /** Do not follow redirects (downloads follow them without credentials, see `download`). */
  manualRedirect?: boolean;
  /** Return the body as text, never parsed (raw media types such as `application/vnd.github.raw+json`). */
  text?: boolean;
}

/**
 * True when a response body is a JSON document. GitHub labels raw file bodies
 * `application/vnd.github.raw+json` (and `.html+json`, `.diff`, ...): the `+json` suffix there names the
 * request family, not the body, so only `application/json` and `+json` types other than GitHub's
 * raw/html/diff/patch/text renderings count.
 */
export function isJsonBody(contentType: string): boolean {
  const media = contentType.split(";")[0]!.trim().toLowerCase();
  if (/^application\/vnd\.github(\.v3)?\.(raw|html|text|diff|patch|sha)(\+json)?$/.test(media)) return false;
  return media === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(media);
}

export interface Download {
  body: ReadableStream<Uint8Array>;
  length: number | undefined;
}

export interface GhResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

// ---------------------------------------------------------------- shapes (subset of GitHub's)

export interface GhPull {
  number: number;
  node_id: string;
  state: string;
  title: string;
  body: string | null;
  draft?: boolean;
  merged?: boolean;
  mergeable_state?: string;
  /** `null` while GitHub is still computing the test merge; present on a single-PR GET. */
  mergeable?: boolean | null;
  /** The test merge commit (`refs/pull/<n>/merge`) while the PR is open; it can be of an older head or base. */
  merge_commit_sha?: string | null;
  user: { id: number; login: string } | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { sha: string; ref: string };
  labels?: { name: string }[];
  /** Present on a single-PR GET; the files listing stops at 3000 of them. */
  changed_files?: number;
}

export interface GhPullFile {
  filename: string;
  status: string; // added | removed | modified | renamed | copied | changed | unchanged
  additions: number;
  deletions: number;
  changes: number;
  previous_filename?: string;
}

export interface GhCommit {
  sha: string;
  commit: { message: string; author?: { name?: string; email?: string } | null };
  parents?: { sha: string }[];
}

export interface GhReview {
  id: number;
  user: { id: number; login: string } | null;
  state: string; // APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING
  commit_id: string;
  submitted_at?: string;
}

export interface CheckRunInput {
  name: string;
  head_sha: string;
  status?: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
  external_id?: string;
  details_url?: string;
  started_at?: string;
  completed_at?: string;
  output?: { title: string; summary: string; text?: string };
}

// Only terminal replacements on an existing run. Replaying "in_progress" could
// reopen a completed run. GitHub appends annotations, so allow-list output fields
// even when a structurally compatible caller supplies extra properties.
function isCheckCompletion(body: string): boolean {
  const patch = JSON.parse(body) as Partial<CheckRunInput> | null;
  return patch?.status === "completed" && typeof patch.conclusion === "string"
    && Object.keys(patch).every((key) => ["status", "conclusion", "completed_at", "details_url", "output"].includes(key))
    && (patch.output === undefined || (patch.output !== null && typeof patch.output === "object"
      && Object.keys(patch.output).every((key) => ["title", "summary", "text"].includes(key))));
}

export interface GhTreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
  mode: string;
}

export interface GhRelease {
  id: number;
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { id: number; name: string; size: number; content_type: string; uploader?: { login: string } | null }[];
}

export interface GhHookDelivery {
  /** Decimal digits, exactly as GitHub sent them: delivery IDs are int64 and may exceed 2^53 (see hookDeliveryId). */
  id: string;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status: string;
  status_code: number;
  event: string;
  action: string | null;
}

// ---------------------------------------------------------------- client

/** Parse `Link: <url>; rel="next", ...`. */
export function parseLink(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim());
    if (m) out[m[2]!] = m[1]!;
  }
  return out;
}

export class GitHubClient {
  readonly repo: string;
  readonly baseUrl: string;
  private readonly origin: string;
  private readonly fetchFn: FetchLike;
  private readonly budget: number;
  private readonly maxRetries: number;
  private readonly maxWaitMs: number;
  private readonly backoffMs: number;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private calls = 0;

  constructor(private readonly opts: GitHubClientOptions) {
    assertOrgRepo(opts.repo);
    this.repo = opts.repo;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_API).replace(/\/+$/, "");
    this.origin = new URL(this.baseUrl).origin;
    this.fetchFn = opts.fetch ?? ((u, i) => fetch(u, i));
    this.budget = opts.budget ?? 200;
    const readers = opts.readTokens === undefined ? [] : "token" in opts.readTokens ? [opts.readTokens] : [...opts.readTokens];
    const start = readers.length > 1 ? Math.floor((opts.random ?? Math.random)() * readers.length) % readers.length : 0;
    this.readers = [...readers.slice(start), ...readers.slice(0, start)];
    this.maxRetries = opts.maxRetries ?? 4;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.backoffMs = opts.backoffMs ?? 500;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  /** HTTP attempts made so far by this client. */
  get used(): number {
    return this.calls;
  }
  get remaining(): number {
    return Math.max(0, this.budget - this.calls);
  }

  private url(path: string, query?: RequestOptions["query"]): string {
    const u = new URL(path.startsWith("/") ? `${this.baseUrl}${path}` : path);
    if (u.origin !== this.origin) throw new Error(`github: refusing to send credentials to ${u.origin}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  /** Milliseconds to wait before retrying a rate-limited response, or undefined when it is not a rate limit. */
  private rateLimitWait(res: Response, bodyText: string): number | undefined {
    if (res.status !== 403 && res.status !== 429) return undefined;
    const retryAfter = res.headers.get("retry-after")?.trim();
    if (retryAfter) {
      if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) return Math.max(0, dateMs - this.now());
    }
    if (res.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - this.now()) + 1000;
    }
    // Secondary rate limit without headers: GitHub asks for at least one minute.
    if (res.status === 429 || /secondary rate limit|abuse detection/i.test(bodyText)) return 60_000;
    return undefined;
  }

  /** The read token sources still usable, the one in use first. */
  private readonly readers: TokenSource[];
  /** Responses by who paid: the read token, or `tokens` for a read or for a write (POST, PATCH, PUT, DELETE). */
  readonly callsBy = { read: 0, main_read: 0, main_write: 0 };
  /** Reads the read token could not make, by status ("limited" for its rate limit) and endpoint shape. */
  readonly readRefused: Record<string, number> = {};
  /** Hourly limit and calls left for `tokens` (not `readTokens`), from the latest response that carried the headers. */
  rateLimit: { limit: number; remaining: number } | undefined;

  private noteRateLimit(res: Response): void {
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    if (res.headers.get("x-ratelimit-limit") !== null && Number.isFinite(limit) && Number.isFinite(remaining)) this.rateLimit = { limit, remaining };
  }

  request<T = unknown>(method: string, path: string, o: RequestOptions = {}): Promise<GhResponse<T>> {
    return this.dispatch<T>(method, path, o);
  }

  // Only a named operation can opt a non-GET/HEAD request into replay. This
  // neither grants access to reader tokens nor permits automatic POST redirects.
  private async dispatch<T>(method: string, path: string, o: RequestOptions, replay?: "query" | "labels" | "check-completion"): Promise<GhResponse<T>> {
    const url = this.url(o.url ?? path, o.url ? undefined : o.query);
    assertOrgWrite(method, new URL(url).pathname.slice(new URL(this.baseUrl).pathname.replace(/\/+$/, "").length));
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    const read = READ_METHODS.has(method.toUpperCase());
    const retryable = !o.noRetry && (read || replay === "query" || replay === "labels"
      || (replay === "check-completion" && body !== undefined && isCheckCompletion(body)));
    const allowed = (res: Response) => res.ok || o.allow?.includes(res.status) === true;
    let mainOnly = false;
    let retries = 0;
    let delay: number | undefined;
    const attempt = Effect.gen({ self: this }, function* () {
      if (delay !== undefined) yield* retryDelay(delay, this.opts.sleep);
      delay = undefined;
      if (this.calls >= this.budget) return yield* Effect.fail(new BudgetExhaustedError(this.budget));
      this.calls++;
      const getToken = (source: TokenSource) => Effect.tryPromise({
        try: () => source.token(), catch: (e) => new HttpPortFailure("token", e),
      });
      let reader = read && !mainOnly ? this.readers[0] : undefined;
      let token: string | undefined;
      while (reader) {
        token = yield* getToken(reader).pipe(Effect.orElseSucceed(() => undefined));
        if (token !== undefined) break;
        if (this.readers[0] === reader) this.readers.shift();
        reader = this.readers[0];
      }
      token ??= yield* getToken(this.opts.tokens);
      const headers: Record<string, string> = {
        ...(token ? { authorization: `Bearer ${token}` } : {}), // "" = anonymous (public repo, AnonymousTokenSource)
        accept: o.accept ?? "application/vnd.github+json",
        "x-github-api-version": API_VERSION,
        "user-agent": USER_AGENT,
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      let received: Response | undefined;
      const { res, text } = yield* httpAttempt(this.fetchFn, url, {
        method, headers, body, redirect: read && !o.manualRedirect && !o.noRetry ? "follow" : "manual",
      }, this.timeoutMs, {
        transfer: o.raw ? allowed : undefined,
        onHeaders: (response) => {
          received = response;
          if (reader) this.callsBy.read++;
          else if (read) this.callsBy.main_read++;
          else this.callsBy.main_write++;
          if (!reader) this.noteRateLimit(response);
        },
      }).pipe(Effect.catch((error) =>
        // A broken error body must not hide the HTTP status or Retry-After.
        received && !allowed(received) ? Effect.succeed({ res: received, text: "" }) : Effect.fail(error)
      ));
      if (allowed(res)) {
        if (o.raw) return { status: res.status, headers: res.headers, data: res as unknown as T };
        const ctype = res.headers.get("content-type") ?? "";
        const data = (text && !o.text && isJsonBody(ctype) ? yield* Effect.try({
          try: () => JSON.parse(text) as unknown, catch: (e) => new HttpPortFailure("decode", e),
        }) : text) as T;
        return { status: res.status, headers: res.headers, data };
      }
      const wait = this.rateLimitWait(res, text);
      if (reader && retryable && (wait !== undefined || res.status === 401 || res.status === 403)) {
        // This reader is out of calls: this read and the later ones use the next reader, or `tokens` when none is
        // left. Do NOT evict a healthy reader App for a Search API (/search/*) 30/min limit — only fall back to the
        // main token for that single call so core REST reads keep using the reader pool.
        const pathname = new URL(url).pathname;
        if (wait !== undefined && !pathname.startsWith("/search/")) {
          if (this.readers[0] === reader) this.readers.shift();
        } else mainOnly = true;
        const key = `${wait !== undefined ? "limited" : res.status} ${endpointShape(pathname)}`;
        this.readRefused[key] = (this.readRefused[key] ?? 0) + 1;
        return yield* Effect.fail({ _tag: "Lambda.ReaderRefused" as const });
      }
      if (wait !== undefined) {
        if (wait > this.maxWaitMs) {
          const resource = res.headers.get("x-ratelimit-remaining") === "0" ? res.headers.get("x-ratelimit-resource") : null;
          return yield* Effect.fail(new RateLimitedError(wait, resource ?? undefined));
        }
        delay = wait;
        return yield* Effect.fail(new GitHubError(res.status, method, path, "rate limited"));
      }
      return yield* Effect.fail(new GitHubError(res.status, method, path, messageOf(text)));
    });
    return runHttpClient(Effect.retry(attempt, {
      // Each reader refusal removes a reader or switches this request to main.
      times: this.readers.length + this.maxRetries,
      while: (e) => {
        if (e._tag === "Lambda.ReaderRefused") return true;
        if (!retryable || retries >= this.maxRetries) return false;
        const transient = e instanceof HttpPortFailure
          ? e.phase === "fetch" || e.phase === "body"
          : e instanceof GitHubError && (e.status >= 500 || delay !== undefined);
        if (!transient) return false;
        delay ??= this.backoff(retries);
        retries++;
        return true;
      },
    }));
  }

  private backoff(attempt: number): number {
    return Math.min(this.maxWaitMs, Math.round(this.backoffMs * 2 ** attempt * (0.5 + this.random() / 2)));
  }

  /** All pages of a list endpoint (`per_page=100`), following `Link: rel="next"`. `pick` extracts the array. */
  async paginate<T>(path: string, query: RequestOptions["query"] = {}, pick?: (page: any) => T[], maxPages = 30): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = this.url(path, { per_page: 100, ...query });
    for (let i = 0; next && i < maxPages; i++) {
      const r: GhResponse<unknown> = await this.request<unknown>("GET", path, { url: next });
      const items = pick ? pick(r.data) : (r.data as T[]);
      out.push(...items);
      next = parseLink(r.headers.get("link")).next;
    }
    return out;
  }

  async graphql<T = unknown>(query: string, variables: Record<string, unknown> = {}, options: Pick<RequestOptions, "noRetry"> = {}): Promise<T> {
    // All our reads start with an explicit query operation. Fail closed on
    // mixed documents, shorthand, leading comments and non-string inputs.
    const read = typeof query === "string" && /^\s*query\b/.test(query) && !/\bmutation\b/.test(query);
    const r = await this.dispatch<{ data?: T; errors?: { message: string; type?: string }[] }>(
      "POST", "/graphql", { body: { query, variables }, noRetry: options.noRetry }, read ? "query" : undefined,
    );
    const errors = r.data.errors;
    if (errors?.length) {
      const detail = errors.map((e) => e.type ?? e.message).join("; ").slice(0, 300);
      throw new GitHubError(r.status, "POST", "/graphql", detail, errors.length === 1 ? errors[0]?.type : undefined);
    }
    return r.data.data as T;
  }

  private r(rest: string): string {
    return `/repos/${this.repo}${rest}`;
  }

  // ---- pulls
  async getPr(n: number): Promise<GhPull> {
    return (await this.request<GhPull>("GET", this.r(`/pulls/${n}`))).data;
  }
  listPrFiles(n: number): Promise<GhPullFile[]> {
    return this.paginate<GhPullFile>(this.r(`/pulls/${n}/files`), {}, undefined, 30); // GitHub caps at 3000 files
  }
  listPrCommits(n: number): Promise<GhCommit[]> {
    return this.paginate<GhCommit>(this.r(`/pulls/${n}/commits`), {}, undefined, 3); // GitHub caps at 250 commits
  }
  listReviews(n: number): Promise<GhReview[]> {
    return this.paginate<GhReview>(this.r(`/pulls/${n}/reviews`));
  }
  async closePr(n: number): Promise<void> {
    await this.request("PATCH", this.r(`/pulls/${n}`), { body: { state: "closed" } });
  }
  /** Open PRs associated with a commit. */
  listCommitPulls(sha: string): Promise<{ number: number; state: string }[]> {
    return this.paginate(this.r(`/commits/${sha}/pulls`), {}, undefined, 2);
  }
  /** Add a PR to the merge queue (GraphQL `enqueuePullRequest`), pinned to the expected head SHA. */
  async enqueuePullRequest(prNodeId: string, expectedHeadOid?: string): Promise<{ position: number | null; state: string | null }> {
    const q = `mutation($id: ID!, $oid: GitObjectID) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $oid}) { mergeQueueEntry { position state } } }`;
    const d = await this.graphql<{ enqueuePullRequest: { mergeQueueEntry: { position: number; state: string } | null } }>(q, { id: prNodeId, oid: expectedHeadOid ?? null });
    const e = d.enqueuePullRequest?.mergeQueueEntry;
    return { position: e?.position ?? null, state: e?.state ?? null };
  }

  // ---- contents
  /** File text at a ref; undefined when the path does not exist (or is a directory). */
  async getFileContent(ref: string, path: string): Promise<string | undefined> {
    const enc = path.split("/").map(encodeURIComponent).join("/");
    const r = await this.request<string>("GET", this.r(`/contents/${enc}`), { query: { ref }, accept: "application/vnd.github.raw+json", allow: [404], text: true });
    if (r.status === 404) return undefined;
    // A directory (or submodule) answers with a JSON listing even when raw is asked for; a file answers with
    // `application/vnd.github.raw+json` (observed on GitHub 2026-12-10) or, in older fakes, text/plain.
    if (isJsonBody(r.headers.get("content-type") ?? "")) return undefined;
    return r.data;
  }
  /**
   * Small regular file bytes at a ref via the Contents API, verified against its Git blob SHA-1.
   * Returns undefined for symlinks, submodules, directories, files over `maxBytes`, 404s, or mismatched hashes so
   * callers can fall back to the full tarball.
   */
  async getHeadFile(ref: string, path: string, maxBytes = 64 * 1024): Promise<Buffer | undefined> {
    const enc = path.split("/").map(encodeURIComponent).join("/");
    const r = await this.request<unknown>("GET", this.r(`/contents/${enc}`), { query: { ref }, allow: [404] });
    if (r.status === 404 || !r.data || typeof r.data !== "object" || Array.isArray(r.data)) return undefined;
    const d = r.data as Record<string, unknown>;
    if (d.type !== "file" || d.encoding !== "base64" || d.path !== path) return undefined;
    if (typeof d.size !== "number" || !Number.isInteger(d.size) || d.size < 0 || d.size > maxBytes) return undefined;
    if (typeof d.sha !== "string" || !/^[0-9a-f]{40}$/.test(d.sha) || typeof d.content !== "string") return undefined;
    const bytes = Buffer.from(d.content, "base64");
    if (bytes.length !== d.size) return undefined;
    const blobSha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return blobSha === d.sha ? bytes : undefined;
  }
  /** Directory listing at a ref, including blob IDs when supplied by GitHub. */
  async listDir(ref: string, path: string): Promise<{ name: string; path: string; type: string; size: number; sha?: string }[]> {
    const enc = path.split("/").map(encodeURIComponent).join("/");
    const r = await this.request<unknown>("GET", this.r(`/contents/${enc}`), { query: { ref }, allow: [404] });
    return r.status === 404 || !Array.isArray(r.data) ? [] : (r.data as { name: string; path: string; type: string; size: number }[]);
  }
  /** Recursive git tree (blob sizes). `truncated` is true when GitHub cut the listing. */
  async getTree(sha: string): Promise<{ truncated: boolean; tree: GhTreeEntry[] }> {
    return (await this.request<{ truncated: boolean; tree: GhTreeEntry[] }>("GET", this.r(`/git/trees/${sha}`), { query: { recursive: 1 } })).data;
  }
  async getRef(ref: string): Promise<string> {
    return (await this.request<{ object: { sha: string } }>("GET", this.r(`/git/ref/${ref}`))).data.object.sha;
  }
  /** SHA at `refs/heads/<branch>`; throws BaseBranchMissingError when the branch (or any commit) does not exist yet. */
  /** Parents of a commit, in order (for a test merge commit: the base, then the PR head). */
  async getCommitParents(sha: string): Promise<string[]> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("github: commit lookup needs a full commit SHA");
    const r = await this.request<{ parents?: { sha?: string }[] }>("GET", this.r(`/git/commits/${sha}`));
    return (r.data?.parents ?? []).map((x) => String(x.sha ?? ""));
  }
  async getBranchSha(branch: string): Promise<string> {
    const r = await this.request<{ object?: { sha?: string } }>("GET", this.r(`/git/ref/heads/${branch}`), { allow: [404, 409] });
    if (r.status === 404 || r.status === 409) throw new BaseBranchMissingError(branch, r.status);
    const sha = r.data?.object?.sha;
    if (typeof sha !== "string") throw new Error(`github: no sha for heads/${branch}`);
    return sha;
  }
  /** True when `refs/heads/<branch>` exists. */
  async branchExists(branch: string): Promise<boolean> {
    try {
      await this.getBranchSha(branch);
      return true;
    } catch (e) {
      if (e instanceof BaseBranchMissingError) return false;
      throw e;
    }
  }
  async compareCommits(base: string, head: string): Promise<{ status: string; ahead_by: number; behind_by: number; commits: GhCommit[]; files?: GhPullFile[] }> {
    return (await this.request<{ status: string; ahead_by: number; behind_by: number; commits: GhCommit[]; files?: GhPullFile[] }>("GET", this.r(`/compare/${base}...${head}`))).data;
  }
  /**
   * Tarball/zipball at a SHA as a stream. GitHub answers with a redirect to a short-lived signed URL on another host
   * (codeload / objects); that hop is fetched WITHOUT our Authorization header.
   */
  async downloadArchive(sha: string, format: "tarball" | "zipball" = "tarball"): Promise<Download> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("github: archive needs a full commit SHA");
    return this.download(this.r(`/${format}/${sha}`), "*/*");
  }
  async getReleaseByTag(tag: string): Promise<GhRelease | undefined> {
    const r = await this.request<GhRelease>("GET", this.r(`/releases/tags/${encodeURIComponent(tag)}`), { allow: [404] });
    return r.status === 404 ? undefined : r.data;
  }
  downloadReleaseAsset(assetId: number): Promise<Download> {
    return this.download(this.r(`/releases/assets/${assetId}`), "application/octet-stream");
  }

  private async download(path: string, accept: string): Promise<Download> {
    const first = (await this.request<Response>("GET", path, { raw: true, accept, manualRedirect: true, allow: [301, 302, 303, 307, 308] })).data;
    let res = first;
    for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hops >= 3) throw new Error("github: bad download redirect");
      const target = new URL(loc, this.baseUrl);
      if (target.protocol !== "https:" && target.origin !== this.origin) throw new Error("github: refusing non-https download redirect");
      if (this.calls >= this.budget) throw new BudgetExhaustedError(this.budget);
      this.calls++;
      const hop = httpAttempt(this.fetchFn, target.toString(), {
        method: "GET",
        headers: { "user-agent": USER_AGENT, accept },
        redirect: "manual",
      }, this.downloadTimeoutMs, { transfer: () => true });
      res = (await runHttpClient(hop)).res;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new GitHubError(res.status, "GET", path, "download failed");
    }
    const len = res.headers.get("content-length");
    return { body: res.body, length: len ? Number(len) : undefined };
  }

  // ---- checks
  async createCheckRun(input: CheckRunInput, options: Pick<RequestOptions, "noRetry"> = {}): Promise<{ id: number }> {
    return (await this.request<{ id: number }>("POST", this.r("/check-runs"), { body: input, noRetry: options.noRetry ?? false })).data;
  }
  async updateCheckRun(id: number, input: Partial<CheckRunInput>, options: Pick<RequestOptions, "noRetry"> = {}): Promise<void> {
    await this.dispatch("PATCH", this.r(`/check-runs/${id}`), { body: input, noRetry: options.noRetry }, "check-completion");
  }

  // ---- labels (issues API)
  /** Nonempty label additions are set unions, not issue or comment creation. */
  async addLabels(n: number, labels: string[], options: Pick<RequestOptions, "noRetry"> = {}): Promise<void> {
    if (labels.length) await this.dispatch("POST", this.r(`/issues/${n}/labels`), { body: { labels }, noRetry: options.noRetry }, "labels");
  }
  /** 404 (label not on the PR) is not an error. */
  async removeLabel(n: number, label: string, options: Pick<RequestOptions, "noRetry"> = {}): Promise<void> {
    // URL normalization must not turn a single-label DELETE into a collection DELETE.
    if (!label || label === "." || label === "..") throw new Error("github: expected a single label name");
    await this.dispatch("DELETE", this.r(`/issues/${n}/labels/${encodeURIComponent(label)}`), { allow: [404], noRetry: options.noRetry }, "labels");
  }

  /**
   * Numbers of one author's open PRs, oldest first, optionally only those that carry `label`. Read from the issues
   * listing (core rate limit; at most 300 of the author's open issues and PRs are looked at), which reflects a
   * PR closed a moment ago; the search index can lag behind it.
   */
  async listOpenPrNumbers(creator: string, label?: string): Promise<number[]> {
    const items = await this.paginate<{ number: number; pull_request?: unknown }>(this.r("/issues"), { state: "open", creator, labels: label, sort: "created", direction: "asc" }, undefined, 3);
    return items.filter((i) => i.pull_request !== undefined && i.pull_request !== null).map((i) => i.number);
  }

  // ---- search (separate 30/min rate limit)
  async searchIssuesCount(q: string): Promise<number> {
    return (await this.request<{ total_count: number }>("GET", "/search/issues", { query: { q, per_page: 1 } })).data.total_count;
  }

  // ---- App-level (JWT auth; used only inside the broker)
  async listHookDeliveries(o: { perPage?: number; cursor?: string } = {}): Promise<{ deliveries: GhHookDelivery[]; next: string | undefined }> {
    const r = await this.request<string>("GET", "/app/hook/deliveries", { text: true, query: { per_page: o.perPage ?? 100, cursor: o.cursor } });
    const deliveries = parseHookDeliveries(r.data);
    const next = parseLink(r.headers.get("link")).next;
    return { deliveries, next: next ? (new URL(next).searchParams.get("cursor") ?? undefined) : undefined };
  }
  async redeliverHookDelivery(id: string | number): Promise<void> {
    await this.request("POST", `/app/hook/deliveries/${hookDeliveryId(id)}/attempts`);
  }
  /** `POST /app/installations/{id}/access_tokens` (JWT auth). */
  async createInstallationToken(installationId: string, body: { repositories?: string[]; permissions: Record<string, string> }): Promise<{ token: string; expires_at: string; permissions: Record<string, string> }> {
    return (await this.request<{ token: string; expires_at: string; permissions: Record<string, string> }>("POST", `/app/installations/${installationId}/access_tokens`, { body })).data;
  }
}

/** A delivery ID as canonical decimal digits (int64 range), or throws. Numbers must be safe integers. */
export function hookDeliveryId(id: unknown): string {
  const s = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : id;
  if (typeof s !== "string" || !/^[1-9][0-9]{0,18}$/.test(s) || BigInt(s) > 9_223_372_036_854_775_807n) throw new Error("github: hook delivery id must be a positive int64");
  return s;
}

/**
 * `GET /app/hook/deliveries` body with every `id` kept as its JSON source text. A plain JSON.parse rounds integers
 * above 2^53 to the nearest double, so the ID could neither be validated nor redelivered (it would name another
 * delivery). Uses the reviver `context.source` (Node 22 / V8 ≥ 11.4).
 */
export function parseHookDeliveries(text: string): GhHookDelivery[] {
  const v = JSON.parse(text, function (this: unknown, key: string, value: unknown, ctx?: { source?: string }) {
    if (key !== "id" || typeof value !== "number") return value;
    if (ctx?.source !== undefined) return ctx.source;
    if (Number.isSafeInteger(value)) return String(value);
    throw new Error("github: hook delivery id beyond 2^53 and this runtime has no JSON source text access");
  }) as unknown;
  if (!Array.isArray(v)) throw new Error("github: /app/hook/deliveries did not return an array");
  return v as GhHookDelivery[];
}

function messageOf(text: string): string {
  try {
    const j = JSON.parse(text) as { message?: string };
    return typeof j.message === "string" ? j.message.slice(0, 200) : "";
  } catch {
    return "";
  }
}
