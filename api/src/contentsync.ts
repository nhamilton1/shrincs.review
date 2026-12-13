// Content sync from main (ADR 0031). The release tarball's content/ is fixed at packaging time; this module keeps
// the API's content current between releases: on a push to main, and on a fallback timer, it fetches the public
// repo at the pushed (or latest main) commit into a versioned directory outside the release, verifies it, imports
// it, and only then swaps `current` atomically. Any failure keeps the last good content and is audited and logged
// with the stable marker "ALERT content-sync-failed". Reads only: GitHub's commits, compare and tarball endpoints.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadPolicy, loadRepoAsync, type RepoContent } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { importRepo, type ImportResult } from "./tasks.ts";
import { iso } from "./util.ts";

const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const isCommitSha = Schema.is(CommitSha);
const KEEP = 3;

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
  /** True when `sha` is already contained in `head` (the same commit or an ancestor of it). Optional. */
  contains?(head: string, sha: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * Called after every sync. `ok` is true when the commit `latest()` returned (if any) was imported or deliberately
   * skipped. A fetcher with a conditional main lookup keeps that response's ETag only then, and forgets its ETag when
   * `ok` is false, so a failed sync is retried by the next poll instead of answered with 304. Optional.
   */
  settle?(ok: boolean): void;
}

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

function raceAbort<A>(promise: Promise<A>, signal: AbortSignal, message: string): Promise<A> {
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<A>((resolveP, rejectP) => {
    const onAbort = () => rejectP(new Error(message));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolveP(value); },
      (err) => { signal.removeEventListener("abort", onAbort); rejectP(err); },
    );
  });
}

function summarizeCause(cause: unknown): string {
  if (cause === null || cause === undefined) return "";
  if (cause instanceof Error) {
    const nested = cause.cause instanceof Error && cause.cause.message && !cause.message.includes(cause.cause.message)
      ? `: ${cause.cause.message}`
      : "";
    return `${cause.message}${nested}`.replace(/\s+/g, " ").trim().slice(0, 200);
  }
  return String(cause).replace(/\s+/g, " ").trim().slice(0, 200);
}

function formatFetchError(error: unknown): string {
  if (Schema.isSchemaError(error)) return "invalid response";
  if (HttpClientError.isHttpClientError(error)) {
    const detail = summarizeCause(error.reason.cause);
    return detail ? `${error.message}: ${detail}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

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
  constructor(private readonly repo: string, private readonly token: string | (() => Promise<string>) | null = null, private readonly timeoutMs = 30_000) {}
  private async get<A>(
    path: string,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, Error>,
    { etag, timeoutMs = this.timeoutMs, signal }: { etag?: string | null; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<A> {
    if (signal?.aborted) throw new Error(`${path}: aborted`);
    const token = typeof this.token === "function"
      ? await (signal ? raceAbort(this.token(), signal, `${path}: aborted`) : this.token())
      : this.token;
    if (signal?.aborted) throw new Error(`${path}: aborted`);
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "shrincs-review-api",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(etag ? { "If-None-Match": etag } : {}),
    };
    const url = `https://api.github.com/repos/${this.repo}/${path}`;
    // Bound the entire body read and release unread responses (including compare 404) immediately.
    const request = Effect.gen(function* () {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      const response = yield* client.get(url, { headers });
      return yield* read(response);
    }).pipe(
      Effect.scoped,
      Effect.timeout(timeoutMs),
    );
    const program = signal
      ? Effect.raceFirst(
        request,
        Effect.callback<never, Error>((resume) => {
          const onAbort = () => resume(Effect.fail(new Error("aborted")));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          return Effect.sync(() => signal.removeEventListener("abort", onAbort));
        }),
      )
      : request;
    return program.pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Let Fetch handle the cross-origin redirect to codeload and strip authorization.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "follow" }),
      Effect.mapError((error) => new Error(`${path}: ${formatFetchError(error)}`)),
      Effect.runPromise,
    );
  }
  /** True when `sha` is already contained in `head` (`head` is the same commit or a descendant). */
  contains(head: string, sha: string, signal?: AbortSignal): Promise<boolean> {
    return this.get(`compare/${sha}...${head}`, HttpClientResponse.matchStatus({
      // A release cut from an unreachable commit cannot be shown to contain `sha`.
      404: () => Effect.succeed(false),
      "2xx": (res) => decodeComparison(res).pipe(Effect.map(({ status }) => status === "ahead" || status === "identical")),
      orElse: unexpectedStatus,
    }), { signal });
  }
  async latest(signal?: AbortSignal): Promise<CommitInfo | null> {
    const latest = await this.get("commits/main", HttpClientResponse.matchStatus({
      304: () => Effect.succeed(null),
      "2xx": (res) => Effect.map(readCommit(res), (info) => ({ info, etag: res.headers.etag ?? null })),
      orElse: unexpectedStatus,
    }), { etag: this.etag, signal });
    if (!latest) return null;
    this.pendingEtag = latest.etag;
    return latest.info;
  }
  settle(ok: boolean): void {
    if (!ok) this.etag = null;
    else if (this.pendingEtag !== undefined) this.etag = this.pendingEtag;
    this.pendingEtag = undefined;
  }
  commit(sha: string, signal?: AbortSignal): Promise<CommitInfo> {
    return this.get(`commits/${sha}`, HttpClientResponse.matchStatus({ "2xx": readCommit, orElse: unexpectedStatus }), { signal });
  }
  tarball(sha: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.get(`tarball/${sha}`, HttpClientResponse.matchStatus({
      "2xx": (res) => Effect.map(res.arrayBuffer, (buffer) => new Uint8Array(buffer)),
      orElse: unexpectedStatus,
    }), { timeoutMs: 4 * this.timeoutMs, signal });
  }
}

export interface SyncState extends CommitInfo {
  at: string;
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
  /** Least time between the starts of two runs; triggers inside it collapse into one later run. Absent or 0: no limit. */
  minGapMs?: number;
}

const decodeRelease = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({
  git_commit: Schema.optionalKey(CommitSha),
  git_commit_date: Schema.optionalKey(Schema.String),
})));
const decodeSyncState = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({
  sha: CommitSha, date: Schema.String, at: Schema.String,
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
    return existsSync(join(stateDir, s.sha)) ? s : null;
  } catch {
    return null;
  }
}

/**
 * Boot choice (ADR 0031): the last synced content if it is strictly newer than the release's content, else the
 * release. A release without a recorded date is treated as newer (installing it is a deliberate act); the immediate
 * sync after boot then moves to the latest main either way.
 */
export function bootContentRoot(releaseRoot: string, stateDir: string): { root: string; source: "release" | "synced"; sha: string | null; date: string | null } {
  const rel = releaseInfo(releaseRoot);
  const st = readState(stateDir);
  if (st && st.sha !== rel.sha && rel.date && st.date && Date.parse(st.date) > Date.parse(rel.date)) {
    return { root: join(stateDir, st.sha), source: "synced", sha: st.sha, date: st.date };
  }
  return { root: releaseRoot, source: "release", sha: rel.sha ?? null, date: rel.date ?? null };
}

function runTarExtract(file: string, out: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveP, rejectP) => {
    if (signal?.aborted) {
      rejectP(new Error("tar: aborted"));
      return;
    }
    const child = spawn("tar", ["-xzf", file, "-C", out, "--no-same-owner", "--no-same-permissions"], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => { signal?.removeEventListener("abort", onAbort); };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 500) stderr += chunk; });
    child.on("error", (err) => {
      cleanup();
      rejectP(new Error(aborted ? "tar: aborted" : `tar: ${err.message.slice(0, 200)}`));
    });
    child.on("close", (code) => {
      cleanup();
      if (aborted) rejectP(new Error("tar: aborted"));
      else if (code === 0) resolveP();
      else rejectP(new Error(`tar: ${(stderr.trim() || `exit ${code}`).slice(0, 200)}`));
    });
  });
}

export class ContentSync {
  private running: Promise<SyncOutcome> | null = null;
  private queued: string | undefined | null = null; // null: nothing queued; undefined: "latest"
  private stopped = false;
  private readonly abortController = new AbortController();
  /** When the last run started (wall clock), and the timer of a run held back by `minGapMs`. */
  private lastStart = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly log: (line: string) => void;
  /** Commit the API's content is at (release commit at boot, then each synced commit). */
  currentSha: string | null;
  currentDate: string | null;

  constructor(private readonly ctx: Ctx, private readonly opts: ContentSyncOptions, boot: Partial<CommitInfo> = {}) {
    this.log = opts.log ?? ((l) => console.log(l));
    this.currentSha = boot.sha ?? null;
    this.currentDate = boot.date ?? null;
  }

  /** Fire and forget (push events, timer). Coalesces: one run at a time, at most one queued behind it. */
  trigger(sha?: string): { scheduled: true; sha: string | null } {
    if (this.stopped) return { scheduled: true, sha: sha ?? null };
    if (this.running) {
      this.queued = sha;
    } else if (!this.timer) {
      const gap = this.opts.minGapMs ?? 0;
      const delay = gap > 0 ? this.lastStart + gap - Date.now() : 0;
      if (delay <= 0) {
        void this.sync(sha);
      } else {
        this.timer = setTimeout(() => {
          this.timer = null;
          if (!this.stopped) void this.sync(); // one latest-main lookup for all pushes inside the gap
        }, delay);
        this.timer.unref?.();
      }
    }
    return { scheduled: true, sha: sha ?? null };
  }

  /** Shutdown starts before HTTP drains: cancel delayed/queued work and abort any in-flight fetch or unpack. */
  stop(): void {
    this.stopped = true;
    this.queued = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error("content-sync stopped"));
    }
  }

  /** Stop accepting work, abort in-flight I/O, and wait for any active run to unwind cleanly. */
  async drain(): Promise<void> {
    this.stop();
    while (this.running) await this.running;
  }

  /** Run one sync now; never throws. */
  sync(sha?: string): Promise<SyncOutcome> {
    if (this.running) return this.running;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return Promise.resolve({ status: "unchanged", sha: this.currentSha });
    this.lastStart = Date.now();
    // Publish the shared promise before calling any injected fetcher (it may trigger another sync).
    this.running = Promise.resolve().then(() => this.syncOnce(sha)).finally(() => {
      this.running = null;
      if (!this.stopped && this.queued !== null) {
        const next = this.queued;
        this.queued = null;
        this.trigger(next);
      } else {
        this.queued = null;
      }
    });
    return this.running;
  }

  private async syncOnce(sha?: string): Promise<SyncOutcome> {
    const out = await this.attempt(sha);
    // The main lookup's ETag counts only once its commit was imported or skipped on purpose: after a failure the next
    // poll must fetch main again, not get a 304 while the old content is still installed.
    if (!this.stopped) this.opts.fetcher.settle?.(out.status !== "failed");
    return out;
  }

  private async attempt(sha?: string): Promise<SyncOutcome> {
    let target: CommitInfo | null = null;
    const signal = this.abortController.signal;
    try {
      if (this.stopped) return { status: "unchanged", sha: this.currentSha };
      if (sha !== undefined && !isCommitSha(sha)) throw new Error(`not a commit sha: ${sha}`);
      target = sha ? await this.opts.fetcher.commit(sha, signal) : await this.opts.fetcher.latest(signal);
      if (this.stopped) return { status: "unchanged", sha: this.currentSha };
      if (!target) return { status: "unchanged", sha: this.currentSha };
      if (sha && target.sha !== sha) throw new Error(`commit lookup returned ${target.sha}, expected ${sha}`);
      if (target.sha === this.currentSha) return { status: "unchanged", sha: target.sha };
      // Ancestry decides, not dates: merge-queue commits carry the date their group was built, so a child can be dated
      // before its parent, and a release can be cut from a commit dated after main's head (2026-12-13: syncing stopped
      // for both reasons, and a delayed push could have rolled content back). Skip `target` only when the content in
      // use already contains it; otherwise import it, which includes a `currentSha` that is not on main (a release cut
      // from a branch). One compare per candidate import; the unchanged paths above cost none. A fetcher that cannot
      // answer `contains` keeps the date rule.
      const { fetcher } = this.opts;
      const older = this.currentSha && fetcher.contains
        ? await fetcher.contains(this.currentSha, target.sha, signal)
        : Boolean(this.currentDate && target.date && Date.parse(target.date) < Date.parse(this.currentDate));
      if (this.stopped) return { status: "unchanged", sha: this.currentSha };
      if (older) {
        this.log(JSON.stringify({ msg: "content-sync.older", sha: target.sha, current: this.currentSha }));
        return { status: "older", sha: target.sha, current: this.currentSha ?? "" };
      }
      const { dir, policy, repo } = await this.fetchVerified(target.sha, signal);
      if (this.stopped) return { status: "unchanged", sha: this.currentSha };
      const result = this.importAndSwap(dir, target, policy, repo);
      this.log(JSON.stringify({ msg: "content-sync.imported", sha: target.sha, ...result }));
      // Keep cleanup inside the single-flight run so a new import cannot reuse a directory being removed.
      await this.prune().catch(() => this.log(JSON.stringify({ msg: "content-sync.prune_failed" })));
      return { status: "imported", sha: target.sha, result };
    } catch (e) {
      if (this.stopped) return { status: "unchanged", sha: this.currentSha };
      const error = String(e instanceof Error ? e.message : e).slice(0, 500);
      this.log(`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", sha: target?.sha ?? sha ?? null, kept: this.currentSha, error })}`);
      try {
        appendAudit(this.ctx.db, { at: iso(this.ctx.now()), actor: "system:content-sync", op: "content.sync", object: target?.sha ?? sha ?? "main", new_state: "failed", reason: error, request_id: "content-sync", data: { kept: this.currentSha } });
      } catch {
        // the audit write itself failed; the log line above is the alert
      }
      return { status: "failed", sha: target?.sha ?? sha ?? null, error };
    }
  }

  /** Download, unpack asynchronously, check the top directory names the commit, and load it once cooperatively. */
  private async fetchVerified(sha: string, signal: AbortSignal): Promise<{ dir: string; policy: Ctx["policy"]; repo: RepoContent }> {
    const { stateDir } = this.opts;
    mkdirSync(stateDir, { recursive: true }); // an unwritable state dir fails this sync (alerted), never the API
    const final = join(stateDir, sha);
    if (existsSync(final)) {
      const policy = loadPolicy(final);
      return { dir: final, policy, repo: await loadRepoAsync(final) };
    }
    const tmp = join(stateDir, `.tmp-${sha}-${process.pid}`);
    await rm(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    try {
      const tgz = await this.opts.fetcher.tarball(sha, signal);
      if (this.stopped) throw new Error("content-sync stopped");
      const file = join(tmp, "content.tar.gz");
      await writeFile(file, tgz);
      const out = join(tmp, "x");
      mkdirSync(out);
      await runTarExtract(file, out, signal);
      if (this.stopped) throw new Error("content-sync stopped");
      const tops = readdirSync(out);
      if (tops.length !== 1 || !statSync(join(out, tops[0] as string)).isDirectory()) throw new Error(`tarball must have one top directory, got ${tops.length}`);
      const m = /-([0-9a-f]{7,40})$/.exec(tops[0] as string);
      if (!m || !sha.startsWith(m[1] as string)) throw new Error(`tarball top directory ${tops[0]} does not name commit ${sha}`);
      const root = join(out, tops[0] as string);
      if (!existsSync(join(root, "config", "project.json"))) throw new Error("content has no config/project.json");
      const policy = loadPolicy(root);
      const repo = await loadRepoAsync(root); // throws on malformed front matter, as CI does; read once and handed to the import
      if (this.stopped) throw new Error("content-sync stopped");
      renameSync(root, final);
      repo.root = final; // the directory it was read from has just been renamed
      return { dir: final, policy, repo };
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Import first; swap `current` and state.json only after the import succeeded. */
  private importAndSwap(dir: string, target: CommitInfo, policy: Ctx["policy"], repo: RepoContent): ImportResult {
    const { ctx } = this;
    const prev = { root: ctx.repoRoot, policy: ctx.policy, repo: ctx.repo, governance: ctx.governance };
    let result: ImportResult;
    try {
      ctx.policy = policy;
      ctx.repoRoot = dir;
      result = importRepo(ctx, "content-sync", "system:content-sync", repo);
    } catch (e) {
      Object.assign(ctx, { repoRoot: prev.root, policy: prev.policy, repo: prev.repo, governance: prev.governance });
      throw e;
    }
    const { stateDir } = this.opts;
    const link = join(stateDir, "current");
    const tmpLink = join(stateDir, `.current-${process.pid}`);
    rmSync(tmpLink, { force: true });
    symlinkSync(target.sha, tmpLink);
    renameSync(tmpLink, link);
    const state: SyncState = { ...target, at: iso(ctx.now()) };
    writeFileSync(join(stateDir, ".state.json.tmp"), `${JSON.stringify(state)}\n`);
    renameSync(join(stateDir, ".state.json.tmp"), join(stateDir, "state.json"));
    appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system:content-sync", op: "content.sync", object: target.sha, prior_state: this.currentSha, new_state: "imported", request_id: "content-sync", data: { ...result, date: target.date } });
    this.currentSha = target.sha;
    this.currentDate = target.date || this.currentDate;
    return result;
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
      .map((d) => ({ d, t: statSync(join(stateDir, d)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { d } of dirs.slice(KEEP - 1)) {
      if (resolve(stateDir, d) !== resolve(this.ctx.repoRoot)) {
        await rm(join(stateDir, d), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
