// Content sync from main (ADR 0031). The release tarball's content/ is fixed at packaging time; this module keeps
// the API's content current between releases: on a push to main, and on a fallback timer, it fetches the public
// repo at the pushed (or latest main) commit into a versioned directory outside the release, verifies it, imports
// it, and only then swaps `current` atomically. Any failure keeps the last good content and is audited and logged
// with the stable marker "ALERT content-sync-failed". Reads only: GitHub's commits, compare and tarball endpoints.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadPolicy, type RepoContent } from "@shrincs/checker";
import { Cause, Clock, Effect, Exit, Fiber, Latch, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { ApiLoad } from "./api-load.ts";
import { appendAudit } from "./audit.ts";
import { ContentSyncRuntime } from "./contentsync-runtime.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { importRepo, type ImportResult } from "./tasks.ts";
import { iso } from "./util.ts";

const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const isCommitSha = Schema.is(CommitSha);
const KEEP = 3;

/**
 * Resident set and JS heap in MiB. Logged at each step of an import, to show whether the API's memory is held by the
 * JS heap or natively, and which step adds it (2026-12-15: 11.6 GB at rest, peaks of 23.9 GB, OOM kills on 12-14).
 */
const memoryMiB = Effect.sync(() => {
  const m = process.memoryUsage();
  return { rss: Math.round(m.rss / 2 ** 20), heap: Math.round(m.heapUsed / 2 ** 20) };
});

export interface CommitInfo {
  sha: string;
  /** Committer date, ISO 8601. */
  date: string;
}

/** Read-only access to the public content repo. Injectable for tests. */
export interface ContentFetcher {
  /** The head of main; null when unchanged since the last call (conditional request). */
  latest(signal?: AbortSignal): Promise<CommitInfo | null>;
  commit(sha: string, signal?: AbortSignal): Promise<CommitInfo>;
  /** A gzip tarball of the repo at `sha` (GitHub's: one top directory `<owner>-<repo>-<short sha>/`). */
  tarball(sha: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Stream the gzip tarball directly to `dest` on disk without buffering the full archive in memory. Optional. */
  tarballToFile?(sha: string, dest: string, signal?: AbortSignal): Promise<void>;
  /** True when `sha` is already contained in `head` (the same commit or an ancestor of it). Optional. */
  contains?(head: string, sha: string, signal?: AbortSignal): Promise<boolean>;
  /** Native Effect variants used directly by `ContentSync` when present, avoiding Promise round-trips. Optional. */
  latestEffect?(): Effect.Effect<CommitInfo | null, Error>;
  commitEffect?(sha: string): Effect.Effect<CommitInfo, Error>;
  tarballEffect?(sha: string): Effect.Effect<Uint8Array, Error>;
  tarballToFileEffect?(sha: string, dest: string): Effect.Effect<void, Error>;
  containsEffect?(head: string, sha: string): Effect.Effect<boolean, Error>;
  /**
   * Called after every sync. `ok` is true when the commit `latest()` returned (if any) was imported or deliberately
   * skipped. A fetcher with a conditional main lookup keeps that response's ETag only then, and forgets its ETag when
   * `ok` is false, so a failed sync is retried by the next poll instead of answered with 304. Optional.
   */
  settle?(ok: boolean): void;
}

/**
 * Credential for public content reads: a fixed token, or a function that returns a current one
 * (optionally exposing `getEffect()` for native Effect callers and `invalidate(token)` so an HTTP 401 drops a stale cached token).
 */
export type ContentReadCredential =
  | string
  | (((signal: AbortSignal) => Promise<string>) & {
      readonly getEffect?: () => Effect.Effect<string, unknown>;
      readonly invalidate?: (token: string) => void;
    });

const decodeComparison = HttpClientResponse.schemaBodyJson(Schema.Struct({
  status: Schema.Literals(["ahead", "identical", "behind", "diverged"]),
}));
const optionalNullable = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));
const decodeCommit = HttpClientResponse.schemaBodyJson(Schema.Struct({
  sha: CommitSha,
  commit: optionalNullable(Schema.Struct({
    committer: optionalNullable(Schema.Struct({ date: optionalNullable(Schema.String) })),
  })),
}));

const readCommit = Effect.fn("ContentSync.readCommit")(function* (response: HttpClientResponse.HttpClientResponse) {
  const { sha, commit } = yield* decodeCommit(response).pipe(
    Effect.catchTag("SchemaError", () => Effect.fail(new Error("no sha or invalid commit metadata"))),
  );
  return { sha, date: commit?.committer?.date ?? "" };
});

const unexpectedStatus = (response: HttpClientResponse.HttpClientResponse) => Effect.fail(new Error(`HTTP ${response.status}`));

// Fetch may wrap a system error in TypeError("fetch failed"). Never echo arbitrary messages, URLs or headers.
function transportFailure(cause: unknown): string {
  for (let depth = 0; depth < 5 && cause && typeof cause === "object"; depth++) {
    const code = "code" in cause && typeof cause.code === "string" ? cause.code : "";
    const message = "message" in cause && typeof cause.message === "string" ? cause.message : "";
    const detail = `${code} ${message}`;
    const known = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT)\b/.exec(detail);
    if (known) return `Transport error: ${known[0]}`;
    if (/connection refused|connectionrefused/i.test(detail)) return "Transport error: connection refused";
    if (/\bDNS\b|getaddrinfo/i.test(detail)) return "Transport error: DNS lookup failed";
    if (/TLS|SSL|certificate|CERT_/i.test(detail)) return "Transport error: TLS failure";
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return "Transport error";
}

class TarballCloseError extends Error {}

function formatFetchError(error: unknown): string {
  if (error instanceof TarballCloseError) return "tarball file close failed";
  if (Schema.isSchemaError(error)) return "invalid response";
  if (HttpClientError.isHttpClientError(error)) {
    return error.reason._tag === "TransportError" ? transportFailure(error.reason.cause) : "invalid response body or JSON";
  }
  if (Cause.isTimeoutError(error)) return "request timed out";
  if (error instanceof Error && /^(HTTP \d{3}|no sha or invalid commit metadata|GitHub read credential unavailable|aborted)$/.test(error.message)) return error.message;
  return "request failed";
}

/** A `GitHubContentFetcher` error: a request path of commit IDs and a `formatFetchError` message, nothing foreign. */
const SAFE_FETCH_DETAIL = /^(?:commits\/(?:main|[0-9a-f]{40})|compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}|tarball\/[0-9a-f]{40}): (?:request timed out|request failed|aborted|invalid response(?: body or JSON)?|HTTP \d{3}|no sha or invalid commit metadata|GitHub read credential unavailable|tarball file close failed|Transport error(?:: (?:[A-Z_]+|connection refused|DNS lookup failed|TLS failure))?)$/;

const writeTarballChunk = Effect.fnUntraced(function* (file: FileHandle, chunk: Uint8Array) {
  for (let offset = 0; offset < chunk.byteLength; ) {
    // A started write cannot be cancelled. Join it before close, but allow interruption between writes.
    const { bytesWritten } = yield* Effect.uninterruptible(Effect.tryPromise({
      try: () => file.write(chunk, offset, chunk.byteLength - offset),
      catch: () => new Error("tarball file write failed"),
    }));
    if (bytesWritten <= 0) return yield* Effect.fail(new Error("short write while streaming tarball"));
    offset += bytesWritten;
  }
});

// Stateless FetchHttpClient shared across all content-sync requests; per-request Fetch,
// RequestInit, TracerPropagationEnabled and Scope are supplied on each fiber.
const fetchClient = HttpClient.withScope(
  Effect.runSync(Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer)),
);

/** GitHub REST, unauthenticated or with a read-only token; ETag on the main lookup so the timer costs no rate limit. */
export class GitHubContentFetcher implements ContentFetcher {
  /** ETag of the last main lookup whose commit was dealt with; sent as If-None-Match. */
  private etag: string | null = null;
  /** ETag of the latest main lookup, held until `settle` says whether its commit was dealt with. */
  private pendingEtag: string | null | undefined = undefined;
  /**
   * `token`: a fixed token, or a source of short-lived ones (the broker read credential). Without one the requests are
   * anonymous, and GitHub allows 60 of those an hour per address: on 2026-12-13 a busy merge queue used them up and
   * every sync failed with HTTP 403.
   */
  constructor(
    private readonly repo: string,
    private readonly token: ContentReadCredential | null = null,
    private readonly timeoutMs = 30_000,
    private readonly fetchFn?: typeof fetch,
    private readonly runtime: ContentSyncRuntime.Interface = ContentSyncRuntime.live,
  ) {}

  private getEffect<A>(
    path: string,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, Error>,
    { etag, timeoutMs = this.timeoutMs }: { etag?: string | null; timeoutMs?: number } = {},
  ): Effect.Effect<A, Error> {
    const credential = this.token;
    const fetchFn = this.fetchFn;
    const url = `https://api.github.com/repos/${this.repo}/${path}`;
    // Bound the entire body read and release unread responses (including compare 404) immediately.
    const request = Effect.gen(function* () {
      const token = typeof credential === "function"
        ? yield* (typeof credential.getEffect === "function"
          ? credential.getEffect().pipe(Effect.mapError(() => new Error("GitHub read credential unavailable")))
          : Effect.tryPromise({
              try: (signal) => credential(signal),
              catch: () => new Error("GitHub read credential unavailable"),
            }))
        : credential;
      const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": "shrincs-review-api",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(etag ? { "If-None-Match": etag } : {}),
      };
      const response = yield* fetchClient.get(url, { headers });
      if (response.status === 401 && token && typeof credential === "function" && typeof credential.invalidate === "function") {
        try {
          credential.invalidate(token);
        } catch {
          // Best-effort credential invalidation must never mask the HTTP 401 error or leak details.
        }
      }
      return yield* read(response);
    }).pipe(
      Effect.scoped,
      Effect.timeout(timeoutMs),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Let Fetch handle the cross-origin redirect to codeload and strip authorization.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "follow" }),
      Effect.mapError((error) => new Error(`${path}: ${formatFetchError(error)}`)),
    );
    return fetchFn ? Effect.provideService(request, FetchHttpClient.Fetch, fetchFn) : request;
  }

  private runPromise<A>(path: string, effect: Effect.Effect<A, Error>, signal?: AbortSignal): Promise<A> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return Effect.runPromise(effect, { signal }).then(
      (value) => {
        if (signal?.aborted) throw new Error(`${path}: aborted`);
        return value;
      },
      (error: unknown) => {
        if (signal?.aborted) throw new Error(`${path}: aborted`);
        throw error;
      },
    );
  }

  /** True when `sha` is already contained in `head` (`head` is the same commit or a descendant). */
  containsEffect(head: string, sha: string): Effect.Effect<boolean, Error> {
    return this.getEffect(`compare/${sha}...${head}`, HttpClientResponse.matchStatus({
      // A release cut from an unreachable commit cannot be shown to contain `sha`.
      404: () => Effect.succeed(false),
      "2xx": (res) => decodeComparison(res).pipe(Effect.map(({ status }) => status === "ahead" || status === "identical")),
      orElse: unexpectedStatus,
    }));
  }
  contains(head: string, sha: string, signal?: AbortSignal): Promise<boolean> {
    return this.runPromise(`compare/${sha}...${head}`, this.containsEffect(head, sha), signal);
  }

  latestEffect(): Effect.Effect<CommitInfo | null, Error> {
    return Effect.gen({ self: this }, function* () {
      const latest = yield* this.getEffect("commits/main", HttpClientResponse.matchStatus({
        304: () => Effect.succeed(null),
        "2xx": (res) => Effect.map(readCommit(res), (info) => ({ info, etag: res.headers.etag ?? null })),
        orElse: unexpectedStatus,
      }), { etag: this.etag });
      if (!latest) return null;
      this.pendingEtag = latest.etag;
      return latest.info;
    });
  }
  latest(signal?: AbortSignal): Promise<CommitInfo | null> {
    return this.runPromise("commits/main", this.latestEffect(), signal);
  }

  settle(ok: boolean): void {
    if (!ok) this.etag = null;
    else if (this.pendingEtag !== undefined) this.etag = this.pendingEtag;
    this.pendingEtag = undefined;
  }

  commitEffect(sha: string): Effect.Effect<CommitInfo, Error> {
    return this.getEffect(`commits/${sha}`, HttpClientResponse.matchStatus({ "2xx": readCommit, orElse: unexpectedStatus }));
  }
  commit(sha: string, signal?: AbortSignal): Promise<CommitInfo> {
    return this.runPromise(`commits/${sha}`, this.commitEffect(sha), signal);
  }

  tarballEffect(sha: string): Effect.Effect<Uint8Array, Error> {
    return this.getEffect(`tarball/${sha}`, HttpClientResponse.matchStatus({
      "2xx": (res) => Effect.map(res.arrayBuffer, (buffer) => new Uint8Array(buffer)),
      orElse: unexpectedStatus,
    }), { timeoutMs: 4 * this.timeoutMs });
  }
  tarball(sha: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.runPromise(`tarball/${sha}`, this.tarballEffect(sha), signal);
  }

  tarballToFileEffect(sha: string, dest: string): Effect.Effect<void, Error> {
    const openFile = this.runtime.open;
    return this.getEffect(`tarball/${sha}`, HttpClientResponse.matchStatus({
      "2xx": (res) =>
        Effect.acquireUseRelease(
          Effect.tryPromise({ try: () => openFile(dest, "w"), catch: () => new Error("tarball file open failed") }),
          (file) => Stream.runForEach(res.stream, (chunk) => writeTarballChunk(file, chunk)),
          // Close can surface delayed I/O errors. Fail a completed download, but never replace a prior failure.
          (file, exit) => Effect.tryPromise({ try: () => file.close(), catch: () => new TarballCloseError() }).pipe(
            Effect.catch((error) => Exit.isSuccess(exit) ? Effect.fail(error) :
              Effect.logWarning("content-sync.cleanup_failed").pipe(
                Effect.annotateLogs({ stage: "tarball_close" }),
                Effect.catchDefect(() => Effect.void),
              )),
          ),
        ),
      orElse: unexpectedStatus,
    }), { timeoutMs: 4 * this.timeoutMs });
  }
  tarballToFile(sha: string, dest: string, signal?: AbortSignal): Promise<void> {
    return this.runPromise(`tarball/${sha}`, this.tarballToFileEffect(sha, dest), signal);
  }
}

const defaultLatestAdapter = GitHubContentFetcher.prototype.latest;
const defaultCommitAdapter = GitHubContentFetcher.prototype.commit;
const defaultContainsAdapter = GitHubContentFetcher.prototype.contains;
const defaultTarballAdapter = GitHubContentFetcher.prototype.tarball;
const defaultTarballToFileAdapter = GitHubContentFetcher.prototype.tarballToFile;

function hasDirectEffect<K extends keyof ContentFetcher>(
  fetcher: ContentFetcher,
  promiseMethod: K,
  defaultAdapter: unknown,
  effectMethod: unknown,
): boolean {
  if (typeof effectMethod !== "function") return false;
  // Preserve spies or subclass overrides installed on GitHubContentFetcher's Promise adapters.
  if (fetcher instanceof GitHubContentFetcher && fetcher[promiseMethod] !== defaultAdapter) return false;
  return true;
}

export interface SyncState extends CommitInfo {
  at: string;
  synced_at?: string;
}

export type SyncOutcome =
  | { status: "imported"; sha: string; result: ImportResult }
  | { status: "unchanged"; sha: string | null }
  | { status: "older"; sha: string; current: string }
  | { status: "failed"; sha: string | null; error: string };

export interface ContentSyncOptions {
  /** Versioned content directories live here: `<stateDir>/<sha>/`, `<stateDir>/current` -> `<sha>`, `state.json`. */
  stateDir: string;
  fetcher: ContentFetcher;
  log?: (line: string) => void;
  /** Least time from the end of one run to the start of the next; triggers inside it collapse into one later run. Absent or 0: no limit. */
  minGapMs?: number;
  clock?: Clock.Clock;
  runtime?: ContentSyncRuntime.Interface;
  /** Counts each imported run as the `content-sync` job of the `api.load` line (api-load.ts). */
  load?: ApiLoad;
}

const decodeRelease = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({
  git_commit: Schema.optionalKey(CommitSha),
  git_commit_date: Schema.optionalKey(Schema.String),
})));
const decodeSyncState = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({
  sha: CommitSha, date: Schema.String, at: Schema.String,
  synced_at: Schema.optionalKey(Schema.String),
})));

/** The release's own commit and date (release.json beside content/, written by scripts/package/host.ts). */
export function releaseInfo(contentRoot: string): Partial<CommitInfo> {
  const p = join(contentRoot, "..", "release.json");
  if (!existsSync(p)) return {};
  try {
    const j = decodeRelease(readFileSync(p, "utf8"));
    return { ...(j.git_commit ? { sha: j.git_commit } : {}), ...(j.git_commit_date ? { date: j.git_commit_date } : {}) };
  } catch {
    return {};
  }
}

export function readState(stateDir: string): SyncState | null {
  const p = join(stateDir, "state.json");
  if (!existsSync(p)) return null;
  try {
    const s = decodeSyncState(readFileSync(p, "utf8"));
    return lstatSync(join(stateDir, s.sha)).isDirectory() ? s : null;
  } catch {
    return null;
  }
}

/**
 * Boot choice (ADR 0031): the last synced content if it was synced or committed strictly after the release's commit,
 * else the release. Merge-queue commits carry the timestamp when their queue group was built (which can be earlier
 * than an intervening direct push's commit timestamp), so comparing `st.date` alone rolled content backward on restart
 * and caused false ledger reversals; taking `max(st.synced_at ?? st.at, st.date)` keeps `state.json` authoritative
 * whenever content-sync ran after the release commit was made, while a newly packaged release cut after `state.json`
 * was written still wins. A release without a recorded date is treated as newer; the immediate sync after boot then
 * moves to the latest main either way.
 */
export function bootContentRoot(releaseRoot: string, stateDir: string): { root: string; source: "release" | "synced"; sha: string | null; date: string | null } {
  const rel = releaseInfo(releaseRoot);
  const st = readState(stateDir);
  if (st && st.sha !== rel.sha && rel.date) {
    const relTime = Date.parse(rel.date);
    const syncTime = Date.parse(st.synced_at ?? st.at);
    const commitTime = st.date ? Date.parse(st.date) : NaN;
    const stTime = Number.isFinite(syncTime) && Number.isFinite(commitTime)
      ? Math.max(syncTime, commitTime)
      : Number.isFinite(syncTime) ? syncTime : commitTime;
    if (Number.isFinite(relTime) && Number.isFinite(stTime) && stTime > relTime) {
      return { root: join(stateDir, st.sha), source: "synced", sha: st.sha, date: st.date };
    }
  }
  return { root: releaseRoot, source: "release", sha: rel.sha ?? null, date: rel.date ?? null };
}

function runTarExtract(file: string, out: string, spawnFn: ContentSyncRuntime.Interface["spawn"]) {
  return Effect.callback<void, Error>((resume) => {
    const child = spawnFn("tar", ["-xzf", file, "-C", out, "--no-same-owner", "--no-same-permissions"], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 500) stderr += chunk; });
    child.once("error", (err) => { stderr = err.message; });
    const closed = new Promise<void>((done) => child.once("close", (code) => {
      done();
      resume(code === 0 ? Effect.void : Effect.fail(new Error(`tar: ${(stderr.trim() || `exit ${code}`).slice(0, 200)}`)));
    }));
    // Never remove the workspace under a process still extracting into it.
    return Effect.promise(() => {
      child.kill("SIGKILL");
      return closed;
    });
  });
}

export class ContentSync {
  private running: Promise<SyncOutcome> | null = null;
  private readonly fetchIdle = Latch.makeUnsafe(true);
  private queued: string | undefined | null = null; // null: nothing queued; undefined: "latest"
  /** When the last run ended (wall clock), and the timer of a run held back by `minGapMs`. */
  private lastEnd = -Infinity;
  private timer: Fiber.Fiber<void> | null = null;
  private readonly shutdown = new AbortController();
  private readonly clock: Clock.Clock;
  private readonly runtime: ContentSyncRuntime.Interface;
  private readonly log: (line: string) => void;
  /** Commit the API's content is at (release commit at boot, then each synced commit). */
  currentSha: string | null;
  currentDate: string | null;

  constructor(private readonly ctx: Ctx, private readonly opts: ContentSyncOptions, private readonly boot: Partial<CommitInfo> & {
    validateProject?: (root: string) => Effect.Effect<void, Error>;
  } = {}) {
    const log = opts.log ?? ((line: string) => console.log(line));
    this.log = (line) => {
      try {
        log(line);
      } catch {
        // Diagnostics must never interrupt rollback, suppress an audit or change the outcome.
      }
    };
    this.clock = opts.clock ?? Effect.runSync(Clock.Clock);
    this.runtime = opts.runtime ?? ContentSyncRuntime.live;
    this.currentSha = boot.sha ?? null;
    this.currentDate = boot.date ?? null;
  }

  /** Fire and forget (push events, timer). Coalesces: one run at a time, at most one queued behind it. */
  trigger(sha?: string): { scheduled: true; sha: string | null } {
    if (this.shutdown.signal.aborted) return { scheduled: true, sha: sha ?? null };
    if (this.running) {
      this.queued = sha;
    } else if (!this.timer) {
      const gap = this.opts.minGapMs ?? 0;
      const delay = gap > 0 ? this.lastEnd + gap - this.clock.currentTimeMillisUnsafe() : 0;
      if (delay <= 0) {
        void this.sync(sha);
      } else {
        this.timer = Effect.runFork(Effect.sync(() => {
          this.timer = null;
          void this.sync(); // one latest-main lookup for all pushes inside the gap
        }).pipe(Effect.delay(delay), Effect.provideService(Clock.Clock, this.clock)));
      }
    }
    return { scheduled: true, sha: sha ?? null };
  }

  private clearTimer(): void {
    this.timer?.interruptUnsafe();
    this.timer = null;
  }

  /** Stop before HTTP drains so late pushes cannot rearm the timer or publish content. */
  stop(): void {
    this.clearTimer();
    this.queued = null;
    this.shutdown.abort();
  }

  /** Cancel queued work and join active filesystem and transport cleanup. */
  async drain(): Promise<void> {
    this.stop();
    while (this.running) await this.running;
    // Interrupting tryPromise stops the import, not necessarily the transport.
    // Join the outstanding call and any deferred workspace cleanup unless forced closed.
    await Effect.runPromise(this.fetchIdle.await);
  }

  /** Join the import but let a stalled file fetch clean up its private workspace later. */
  async close(): Promise<void> {
    this.stop();
    await this.running;
    this.fetchIdle.openUnsafe();
  }

  private fetchContent<A>(request: (signal: AbortSignal) => Promise<A>) {
    return Effect.tryPromise((signal) => {
      const pending = request(signal);
      this.fetchIdle.closeUnsafe();
      return pending.finally(() => this.fetchIdle.openUnsafe());
    });
  }

  private fetchEffect<A, E, R>(effect: Effect.Effect<A, E, R>, onFinally?: () => Promise<void>): Effect.Effect<A, E, R> {
    return Effect.gen({ self: this }, function* () {
      this.fetchIdle.closeUnsafe();
      const fiber = yield* Effect.forkDetach(
        effect.pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              try { if (onFinally) await onFinally(); }
              finally { this.fetchIdle.openUnsafe(); }
            }),
          ),
        ),
      );
      return yield* Fiber.join(fiber).pipe(
        Effect.onInterrupt(() => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber)))),
      );
    });
  }

  /** Run one sync now; never throws. */
  sync(sha?: string): Promise<SyncOutcome> {
    this.clearTimer();
    if (this.running) return this.running;
    const { signal } = this.shutdown;
    if (signal.aborted) return Promise.resolve({ status: "failed", sha: sha ?? null, error: "content sync closed" });
    const startedAt = this.clock.currentTimeMillisUnsafe();
    // Publish the shared promise before calling any injected fetcher (it may trigger another sync).
    this.running = Promise.resolve().then(async (): Promise<SyncOutcome> => {
      // close() may have run since publication. A pre-aborted runtime can still evaluate a
      // synchronous prefix, so do not enter it (or call any injected fetcher) in that case.
      const exit = signal.aborted ? undefined : await Effect.runPromiseExit(
        this.attempt(startedAt, sha).pipe(Effect.provideService(Clock.Clock, this.clock)),
        { signal },
      );
      const result: SyncOutcome = !exit || signal.aborted ? { status: "failed", sha: sha ?? null, error: "content sync cancelled" }
        : Exit.isSuccess(exit) ? exit.value : {
        status: "failed", sha: sha ?? null, error: Cause.pretty(exit.cause).slice(0, 500),
      };
      this.opts.fetcher.settle?.(result.status !== "failed");
      return result;
    }).finally(() => {
      this.running = null;
      this.lastEnd = this.clock.currentTimeMillisUnsafe();
      if (this.queued !== null) {
        const next = this.queued;
        this.queued = null;
        this.trigger(next);
      }
    });
    return this.running;
  }

  private attempt(startedAt: number, sha?: string): Effect.Effect<SyncOutcome> {
    const { fetcher } = this.opts;
    let candidate = sha;
    let stage: "commit" | "compare" | "verify" | "publish" = "commit";
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<SyncOutcome, Error> {
      if (sha !== undefined && !isCommitSha(sha)) return yield* Effect.fail(new Error(`not a commit sha: ${sha}`));
      // Reclaim workspaces even on an unchanged poll after a restart.
      yield* Effect.tryPromise(() => this.reclaimStaleWorkspaces()).pipe(
        Effect.uninterruptible,
        Effect.catch(() => Effect.sync(() => this.log(JSON.stringify({ msg: "content-sync.cleanup_failed" })))),
      );
      const target = sha
        ? hasDirectEffect(fetcher, "commit", defaultCommitAdapter, fetcher.commitEffect)
          ? yield* fetcher.commitEffect!(sha)
          : yield* this.fetchContent((signal) => fetcher.commit(sha, signal))
        : hasDirectEffect(fetcher, "latest", defaultLatestAdapter, fetcher.latestEffect)
          ? yield* fetcher.latestEffect!()
          : yield* this.fetchContent((signal) => fetcher.latest(signal));
      if (!target) return { status: "unchanged", sha: this.currentSha };
      candidate = target.sha;
      if (!isCommitSha(target.sha)) return yield* Effect.fail(new Error("invalid commit sha"));
      if (sha && target.sha !== sha) return yield* Effect.fail(new Error(`commit lookup returned ${target.sha}, expected ${sha}`));
      if (target.sha === this.currentSha) return { status: "unchanged", sha: target.sha };
      // Ancestry decides, not dates: merge-queue commits carry the date their group was built, so a child can be dated
      // before its parent, and a release can be cut from a commit dated after main's head (2026-12-13: syncing stopped
      // for both reasons, and a delayed push could have rolled content back). Skip `target` only when the content in
      // use already contains it; otherwise import it, which includes a `currentSha` that is not on main (a release cut
      // from a branch). One compare per candidate import; the unchanged paths above cost none. A fetcher that cannot
      // answer `contains` keeps the date rule.
      stage = "compare";
      const current = this.currentSha;
      const older = current && (fetcher.containsEffect || fetcher.contains)
        ? hasDirectEffect(fetcher, "contains", defaultContainsAdapter, fetcher.containsEffect)
          ? yield* fetcher.containsEffect!(current, target.sha)
          : yield* this.fetchContent((signal) => fetcher.contains!(current, target.sha, signal))
        : Boolean(this.currentDate && target.date && Date.parse(target.date) < Date.parse(this.currentDate));
      if (older) {
        this.log(JSON.stringify({ msg: "content-sync.older", sha: target.sha, current: this.currentSha }));
        return { status: "older", sha: target.sha, current: this.currentSha ?? "" };
      }
      stage = "verify";
      const before = yield* memoryMiB;
      const { load } = this.opts;
      const jobStartedAt = load?.begin() ?? 0;
      const fetchStartedAt = yield* Clock.currentTimeMillis;
      const { dir, policy, repo, loadStartedAt, loadEndedAt } = yield* this.fetchVerified(target.sha);
      const loaded = yield* memoryMiB;
      stage = "publish";
      // The import is one synchronous block: a boundary here makes the job's cpu_ms exactly the import's.
      load?.begin();
      const importStartedAt = yield* Clock.currentTimeMillis;
      const result = yield* Effect.try(() => this.importAndSwap(dir, target, policy, repo));
      const endedAt = yield* Clock.currentTimeMillis;
      load?.job("content-sync", jobStartedAt);
      const imported = yield* memoryMiB;
      this.log(JSON.stringify({
        msg: "content-sync.imported", sha: target.sha, duration_ms: endedAt - startedAt,
        // fetch: download, unpack, validate, policy. load: loadRepoAsync, which yields to requests. import: blocks them.
        stage_ms: { fetch: loadStartedAt - fetchStartedAt, load: loadEndedAt - loadStartedAt, import: endedAt - importStartedAt },
        memory_mib: { before, loaded, imported }, ...result,
      }));
      // Keep cleanup inside the single-flight run so a new import cannot reuse a directory being removed.
      yield* Effect.tryPromise(() => this.prune()).pipe(
        Effect.uninterruptible,
        Effect.catch(() => Effect.sync(() => this.log(JSON.stringify({ msg: "content-sync.prune_failed" })))),
      );
      return { status: "imported", sha: target.sha, result };
    }).pipe(Effect.catch((failure) => Effect.sync((): SyncOutcome => {
      let reason = `${stage} failed`;
      let cause: unknown = failure;
      try {
        if (Cause.isUnknownError(failure)) cause = failure.cause;
        if ((stage === "verify" || stage === "publish") && cause instanceof Error && "code" in cause) {
          const code = cause.code;
          if (code === "EACCES" || code === "ENOENT" || code === "ENOSPC" || code === "EROFS" || code === "EIO") {
            reason = `${stage} failed: ${code}`;
          }
        }
      } catch {
        // A foreign error can throw on property access. The stage is always available.
      }
      let error = reason;
      try {
        error = String(cause instanceof Error ? cause.message : cause).slice(0, 500);
      } catch {
        // Keep the safe fallback for throwing message getters or coercion.
      }
      // The caller detail can hold any foreign message; only the GitHub fetcher's fixed messages reach the
      // diagnostic sinks (2026-12-15: every ALERT said "commit failed" and hid the cause).
      const detail = SAFE_FETCH_DETAIL.test(error) ? error : undefined;
      this.log(`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", stage, reason, detail })}`);
      try {
        appendAudit(this.ctx.db, { at: iso(this.ctx.now()), actor: "system:content-sync", op: "content.sync", object: isCommitSha(candidate) ? candidate : "main", new_state: "failed", reason, request_id: "content-sync", data: { kept: this.currentSha, ...(detail && { detail }) } });
      } catch {
        // The audit is best effort.
      }
      return { status: "failed", sha: candidate ?? null, error };
    })));
  }

  private async reclaimStaleWorkspaces(): Promise<void> {
    const { stateDir } = this.opts;
    if (!stateDir || !lstatSync(stateDir, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of readdirSync(stateDir, { withFileTypes: true })) {
      if (this.shutdown.signal.aborted) return;
      if (!entry.isDirectory()) continue;
      const match = /^\.tmp-[0-9a-f]{40}-([1-9][0-9]{0,9})(?:-[a-zA-Z0-9]{6})?$/.exec(entry.name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid || pid > 0x7fffffff) continue;
      try {
        this.runtime.probePid(pid); // Probe only. A live or reused PID still owns its workspace.
      } catch (error) {
        // EPERM and other failures cannot establish that the owner exited.
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) continue;
        await this.runtime.rm(join(stateDir, entry.name), { recursive: true, force: true })
          .catch(() => this.log(JSON.stringify({ msg: "content-sync.cleanup_failed" })));
      }
    }
  }

  /** Download, unpack asynchronously, check the top directory names the commit, and load it once cooperatively. */
  private readonly fetchVerified = Effect.fn("ContentSync.fetchVerified")({ self: this }, function* (sha: string) {
    const { stateDir, fetcher } = this.opts;
    yield* Effect.try(() => mkdirSync(stateDir, { recursive: true }));
    const final = join(stateDir, sha);
    const cached = yield* Effect.try(() => lstatSync(final, { throwIfNoEntry: false }));
    if (cached && !cached.isDirectory()) return yield* Effect.fail(new Error("cached content is not a directory"));
    const root = cached ? final : yield* this.extractWorkspace(stateDir, fetcher, sha);
    if (this.boot.validateProject) yield* this.boot.validateProject(root);
    const policy = yield* Effect.try(() => loadPolicy(root));
    // The reader has no abort API. Join it on both paths, then allow interruption before publication.
    const loadStartedAt = yield* Clock.currentTimeMillis;
    const repo = yield* Effect.uninterruptible(Effect.tryPromise(() => this.runtime.loadRepoAsync(root, undefined, undefined, this.ctx.recordCache)));
    const loadEndedAt = yield* Clock.currentTimeMillis;
    if (!cached) {
      yield* Effect.try(() => renameSync(root, final));
      repo.root = final;
    }
    return { dir: final, policy, repo, loadStartedAt, loadEndedAt };
  }, Effect.scoped);

  // Borrow fetchVerified's scope so the workspace survives validation and loading.
  private readonly extractWorkspace = Effect.fnUntraced({ self: this }, function* (stateDir: string, fetcher: ContentFetcher, sha: string) {
    let writing = false;
    let released = false;
    const removeWorkspace = async (path: string) => {
      try { await this.runtime.rm(path, { recursive: true, force: true }); }
      catch { this.log(JSON.stringify({ msg: "content-sync.cleanup_failed" })); }
    };
    const tmp = yield* Effect.acquireRelease(
      Effect.try(() => mkdtempSync(join(stateDir, `.tmp-${sha}-${process.pid}-`))),
      (path) => Effect.promise(async () => {
        released = true;
        if (!writing) await removeWorkspace(path);
      }),
    );
    const file = join(tmp, "content.tar.gz");
    const out = join(tmp, "x");
    if (hasDirectEffect(fetcher, "tarballToFile", defaultTarballToFileAdapter, fetcher.tarballToFileEffect)) {
      writing = true;
      yield* this.fetchEffect(fetcher.tarballToFileEffect!(sha, file), async () => {
        writing = false;
        if (released) await removeWorkspace(tmp);
      });
    } else if (fetcher.tarballToFile) {
      // Whichever finishes last owns removal. Keep it inside fetchContent's idle barrier.
      yield* this.fetchContent(async (signal) => {
        writing = true;
        try { await fetcher.tarballToFile!(sha, file, signal); }
        finally {
          writing = false;
          if (released) await removeWorkspace(tmp);
        }
      });
    } else if (hasDirectEffect(fetcher, "tarball", defaultTarballAdapter, fetcher.tarballEffect)) {
      const tgz = yield* fetcher.tarballEffect!(sha);
      yield* Effect.uninterruptible(Effect.tryPromise(() => writeFile(file, tgz)));
    } else {
      const tgz = yield* this.fetchContent((signal) => fetcher.tarball(sha, signal));
      yield* Effect.uninterruptible(Effect.tryPromise(() => writeFile(file, tgz)));
    }
    yield* Effect.try(() => mkdirSync(out));
    yield* runTarExtract(file, out, this.runtime.spawn);
    return yield* Effect.try(() => {
      const tops = readdirSync(out);
      if (tops.length !== 1 || !lstatSync(join(out, tops[0] as string)).isDirectory()) throw new Error(`tarball must have one top directory, got ${tops.length}`);
      const m = /-([0-9a-f]{7,40})$/.exec(tops[0] as string);
      if (!m || !sha.startsWith(m[1] as string)) throw new Error(`tarball top directory ${tops[0]} does not name commit ${sha}`);
      const root = join(out, tops[0] as string);
      if (!existsSync(join(root, "config", "project.json"))) throw new Error("content has no config/project.json");
      return root;
    });
  });

  /** Import first; swap `current` and state.json only after the import succeeded. */
  private importAndSwap(dir: string, target: CommitInfo, policy: Ctx["policy"], repo: RepoContent): ImportResult {
    const { ctx } = this;
    const prev = { root: ctx.repoRoot, policy: ctx.policy, repo: ctx.repo, governance: ctx.governance };
    const { stateDir } = this.opts;
    const link = join(stateDir, "current");
    const stateFile = join(stateDir, "state.json");
    const stage = mkdtempSync(join(stateDir, ".publish-"));
    const nextLink = join(stage, "current");
    const nextState = join(stage, "state.json");
    const priorLink = join(stage, "prior-current");
    const priorState = join(stage, "prior-state.json");
    let linkPublished = false;
    let statePublished = false;
    let rollbackFailed = false;
    try {
      if (lstatSync(link, { throwIfNoEntry: false })) symlinkSync(readlinkSync(link), priorLink);
      if (existsSync(stateFile)) writeFileSync(priorState, readFileSync(stateFile));
      symlinkSync(target.sha, nextLink);
      const syncedAt = iso(ctx.now());
      const state: SyncState = { ...target, at: syncedAt, synced_at: syncedAt };
      writeFileSync(nextState, `${JSON.stringify(state)}\n`);
      // All nested imports use savepoints; a failed publication also rolls back the ledger and queue.
      const result = tx(ctx.db, () => {
        ctx.policy = policy;
        ctx.repoRoot = dir;
        const imported = importRepo(ctx, "content-sync", "system:content-sync", repo);
        appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system:content-sync", op: "content.sync", object: target.sha, prior_state: this.currentSha, new_state: "imported", request_id: "content-sync", data: { ...imported, date: target.date } });
        renameSync(nextLink, link);
        linkPublished = true;
        renameSync(nextState, stateFile);
        statePublished = true;
        return imported;
      });
      this.currentSha = target.sha;
      this.currentDate = target.date || this.currentDate;
      return result;
    } catch (e) {
      Object.assign(ctx, { repoRoot: prev.root, policy: prev.policy, repo: prev.repo, governance: prev.governance });
      for (const [published, backup, destination, label] of [
        [linkPublished, priorLink, link, "current"],
        [statePublished, priorState, stateFile, "state.json"],
      ] as const) {
        if (!published) continue;
        try {
          if (lstatSync(backup, { throwIfNoEntry: false })) renameSync(backup, destination);
          else rmSync(destination);
        } catch {
          rollbackFailed = true;
          this.log(`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.rollback_failed", target: label })}`);
        }
      }
      throw e;
    } finally {
      try { if (!rollbackFailed) rmSync(stage, { recursive: true, force: true }); }
      catch { this.log(JSON.stringify({ msg: "content-sync.cleanup_failed" })); }
    }
  }

  private async prune(): Promise<void> {
    const { stateDir } = this.opts;
    let keep = "";
    try {
      keep = readlinkSync(join(stateDir, "current"));
    } catch {
      return;
    }
    const dirs = readdirSync(stateDir).filter((d) => isCommitSha(d) && d !== keep)
      .map((d) => ({ d, t: lstatSync(join(stateDir, d)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { d } of dirs.slice(KEEP - 1)) {
      if (resolve(stateDir, d) !== resolve(this.ctx.repoRoot)) {
        await this.runtime.rm(join(stateDir, d), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
