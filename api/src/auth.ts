// Sessions and project tokens (REQ-521, REQ-522; 01 §6.1; 03 §2.3 A).
// Only SHA-256 hashes of tokens are stored. GitHub tokens are used once and discarded.
import { once } from "node:events";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { getMeta, setMeta, tx, type SyncTxResult } from "./db.ts";
import { hasNativeGitHubEffect, transientViewerFailure } from "./github.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { ApiError, DAY, HOUR, MIN, addMs, iso, randomToken, safeEqual, sha256, utcDay } from "./util.ts";
import { maxRechecksPerDay, parseRecheckCount, standing } from "./onboarding.ts";
import { entryBar, isMaintainer, refreshTier, requirePerson, upsertFromViewer, personRow } from "./people.ts";

export type Role = "contributor" | "maintainer" | "orchestrator";
export type Channel = "device" | "browser" | "run";

export interface SessionRow {
  id: string;
  person: number;
  role: Role;
  channel: Channel;
  access_hash: string;
  access_expires: string;
  refresh_hash: string | null;
  refresh_expires: string | null;
  prev_refresh_hash: string | null;
  csrf_hash: string | null;
  run_id: string | null;
  created_at: string;
  authenticated_at: string;
  revoked_at: string | null;
}

export interface Auth {
  session: SessionRow;
  person: number;
  viaCookie: boolean;
}

export const SESSION_COOKIE = "__Host-shrincs_session";
export const ACCESS_TTL = 24 * HOUR;
export const REFRESH_TTL = 30 * DAY;

export interface IssuedTokens {
  access_token: string;
  refresh_token: string | null;
  access_expires_at: string;
  refresh_expires_at: string | null;
  session_id: string;
  csrf_token?: string;
}

export function createSession(ctx: Ctx, person: number, role: Role, channel: Channel, opts: { runId?: string; ttlMs?: number } = {}): IssuedTokens {
  const now = ctx.now();
  const access = `shr_at_${randomToken()}`;
  const refresh = channel === "run" ? null : `shr_rt_${randomToken()}`;
  const csrf = channel === "browser" ? randomToken(24) : undefined;
  const id = `ses_${randomToken(12)}`;
  const accessExp = iso(addMs(now, opts.ttlMs ?? ACCESS_TTL));
  const refreshExp = refresh ? iso(addMs(now, REFRESH_TTL)) : null;
  const nowIso = iso(now);
  const accessHash = sha256(access);
  const refreshHash = refresh ? sha256(refresh) : null;
  const csrfHash = csrf ? sha256(csrf) : null;
  const runId = opts.runId ?? null;
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sessions (id, person, role, channel, access_hash, access_expires, refresh_hash, refresh_expires, csrf_hash, run_id, created_at, authenticated_at)
        VALUES (${id}, ${person}, ${role}, ${channel}, ${accessHash}, ${accessExp}, ${refreshHash}, ${refreshExp}, ${csrfHash}, ${runId}, ${nowIso}, ${nowIso})`;
    }),
  );
  const out: IssuedTokens = { access_token: access, refresh_token: refresh, access_expires_at: accessExp, refresh_expires_at: refreshExp, session_id: id };
  if (csrf) out.csrf_token = csrf;
  return out;
}

export function sessionByAccess(ctx: Ctx, token: string): SessionRow | undefined {
  const hash = sha256(token);
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<SessionRow>`SELECT * FROM sessions WHERE access_hash = ${hash}`;
      return rows[0];
    }),
  );
}

export function authenticate(ctx: Ctx, authorization: string | undefined, cookie: string | undefined): Auth | null {
  let token: string | undefined;
  let viaCookie = false;
  if (authorization?.startsWith("Bearer ")) token = authorization.slice(7).trim();
  else if (cookie) {
    const m = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(cookie);
    if (m) {
      token = m[1];
      viaCookie = true;
    }
  }
  if (!token) return null;
  const s = sessionByAccess(ctx, token);
  if (!s || s.revoked_at || s.access_expires <= iso(ctx.now())) return null;
  const p = personRow(ctx, s.person);
  if (s.role !== "orchestrator" && (!p || p.suspended_reason)) return null;
  return { session: s, person: s.person, viaCookie };
}

/** Maintainer token checks (01 §6.1): role, roster, ≤15 min fresh browser sign-in. */
export function checkMaintainerFresh(ctx: Ctx, auth: Auth): void {
  if (auth.session.role !== "maintainer" || !isMaintainer(ctx, auth.person)) throw new ApiError("not-eligible", "maintainer-role-required");
  const ageMs = ctx.now().getTime() - new Date(auth.session.authenticated_at).getTime();
  if (ageMs > ctx.config.maintainerFreshMinutes * MIN) throw new ApiError("unauthenticated", "maintainer-sign-in-stale");
}

/** CSRF defence for cookie-authenticated mutations: exact Origin match plus the session's CSRF token. */
export function checkOriginAndCsrf(ctx: Ctx, auth: Auth, origin: string | undefined, csrfToken: string | undefined): void {
  if (!auth.viaCookie) return;
  if (!origin || origin !== ctx.config.siteOrigin) throw new ApiError("unauthenticated", "origin-mismatch");
  if (!csrfToken || !auth.session.csrf_hash || !safeEqual(sha256(csrfToken), auth.session.csrf_hash)) throw new ApiError("unauthenticated", "csrf-token-invalid");
}

// ---- device flow -----------------------------------------------------------------------------

/**
 * Successful poll/refresh responses are kept in memory only (never persisted) so a client whose response got lost
 * can retry. ADR 5060: the window is 60 s (it used to be 10 min, during which anyone holding an already-rotated
 * refresh token got the current tokens), and a refresh response is replayed at most once.
 */
const tokenReplay = new Map<string, { at: number; body: unknown; replays: number }>();
export const REPLAY_MS = 60_000;
const MAX_REPLAY = 5_000;
/** Rotated-out refresh hashes are remembered this long (≥ REFRESH_TTL) for reuse detection. */
export const RETIRED_KEEP_MS = REFRESH_TTL + DAY;

function replayGet(key: string, now: number): { body: unknown; replays: number } | undefined {
  const r = tokenReplay.get(key);
  if (!r) return undefined;
  if (now - r.at > REPLAY_MS) {
    tokenReplay.delete(key);
    return undefined;
  }
  return r;
}

function replaySet(key: string, now: number, body: unknown): void {
  if (tokenReplay.has(key)) tokenReplay.delete(key);
  tokenReplay.set(key, { at: now, body, replays: 0 });
  // Map preserves insertion order; expire oldest entries in O(1) amortized instead of O(N) scan.
  for (const [k, v] of tokenReplay) {
    if (now - v.at <= REPLAY_MS && tokenReplay.size <= MAX_REPLAY) break;
    tokenReplay.delete(k);
  }
}

/** Disconnect is cooperative; shutdown also stops waiting for an unresponsive transport. */
export interface AuthCancellation {
  signal: AbortSignal;
  shutdown: AbortSignal;
}

function authError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError("unavailable", "internal-error");
}

function authTransaction<A>(ctx: Ctx, cancellation: AuthCancellation | undefined, write: () => SyncTxResult<A>) {
  return Effect.try({
    try: () => {
      if (cancellation?.shutdown.aborted) throw new ApiError("unavailable", "request-aborted");
      return tx(ctx.db, write);
    },
    catch: authError,
  });
}

const requestAborted = () => Effect.fail(new ApiError("unavailable", "request-aborted"));

const awaitAbortSignal = (signal: AbortSignal): Effect.Effect<never, ApiError> =>
  Effect.callback<never, ApiError>((resume) => {
    const onAbort = () => resume(requestAborted());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/** Run a native GitHub Effect directly under request/shutdown cancellation without a Promise round-trip. */
export const runGitHubEffect = Effect.fn("Auth.runGitHub")(function* <A>(
  cancellation: AuthCancellation | undefined,
  effect: Effect.Effect<A, ApiError>,
) {
  const transport = effect.pipe(Effect.mapError(authError));
  if (!cancellation) return yield* transport;
  const { signal, shutdown } = cancellation;
  if (signal.aborted || shutdown.aborted) return yield* requestAborted();
  const abortSignal = signal === shutdown ? shutdown : AbortSignal.any([signal, shutdown]);
  const stopped = awaitAbortSignal(abortSignal);
  const result = yield* Effect.raceFirst(stopped, transport).pipe(
    Effect.catch((error) => Effect.fail(abortSignal.aborted ? new ApiError("unavailable", "request-aborted") : error)),
  );
  if (abortSignal.aborted) return yield* requestAborted();
  return result;
});

/** Race only the transport. A late result must never own a SQLite continuation. */
export const githubRequestEffect = Effect.fn("Auth.githubRequest")(function* <A>(
  cancellation: AuthCancellation | undefined, request: (signal: AbortSignal) => Promise<A>,
) {
  const transport = Effect.tryPromise({
    try: (signal) => request(cancellation ? AbortSignal.any([signal, cancellation.signal]) : signal),
    catch: authError,
  });
  if (!cancellation) return yield* transport;
  const { signal, shutdown } = cancellation;
  if (signal.aborted || shutdown.aborted) return yield* requestAborted();
  // Register first, even if the transport triggers shutdown synchronously. Interrupting
  // this wait removes the listener; a client disconnect alone only signals the transport.
  const stopped = Effect.promise((signal) => once(shutdown, "abort", { signal })).pipe(Effect.flatMap(requestAborted));
  const result = yield* Effect.raceFirst(stopped, transport);
  if (shutdown.aborted) return yield* requestAborted();
  return result;
});

/** Promise adapter for callers outside the HTTP runtime. */
export function awaitGitHub<A>(cancellation: AuthCancellation | undefined, request: (signal?: AbortSignal) => Promise<A>) {
  return Effect.runPromise(githubRequestEffect(cancellation, request));
}

/** Store the device flow and its redacted audit entry together. */
export const deviceStartEffect = Effect.fn("Auth.deviceStart")(function* (ctx: Ctx, requestId: string, cancellation?: AuthCancellation) {
  const d = hasNativeGitHubEffect(ctx.github, "startDeviceFlow")
    ? yield* runGitHubEffect(cancellation, ctx.github.startDeviceFlowEffect!())
    : yield* githubRequestEffect(cancellation, (signal) => ctx.github.startDeviceFlow(signal));
  const poll = `shr_pt_${randomToken()}`;
  const now = ctx.now();
  const pollHash = sha256(poll);
  yield* authTransaction(ctx, cancellation, () => {
    const expiresAt = iso(addMs(now, d.expires_in * 1000));
    const createdAt = iso(now);
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO device_flows (poll_hash, device_code, interval, expires_at, created_at)
          VALUES (${pollHash}, ${d.device_code}, ${d.interval}, ${expiresAt}, ${createdAt})`;
      }),
    );
    appendAudit(ctx.db, { at: createdAt, actor: "public", op: "auth.device.start", object: `device:${pollHash.slice(0, 16)}`, new_state: "pending", request_id: requestId, reason: "device_code redacted" });
  });
  return { user_code: d.user_code, verification_uri: d.verification_uri, poll_token: poll, interval: d.interval, expires_in: d.expires_in };
});

/** Promise adapter for device clients. */
export function deviceStart(...args: Parameters<typeof deviceStartEffect>): Promise<Record<string, unknown>> {
  return Effect.runPromise(deviceStartEffect(...args));
}

// Shared by the HTTP and Promise entry points. Only active poll hashes live here.
const activeDevicePolls = new Set<string>();

/** Perform one client-driven poll; GitHub's slow_down changes the next interval. */
export const devicePollEffect = Effect.fn("Auth.devicePoll")(function* (ctx: Ctx, pollToken: string, requestId: string, cancellation?: AuthCancellation) {
  if (cancellation?.signal.aborted || cancellation?.shutdown.aborted) {
    return yield* Effect.fail(new ApiError("unavailable", "request-aborted"));
  }
  const pollHash = sha256(pollToken);
  const owner = yield* Effect.acquireRelease(
    Effect.sync(() => {
      if (activeDevicePolls.has(pollHash)) return false;
      activeDevicePolls.add(pollHash);
      return true;
    }),
    (acquired) => Effect.sync(() => {
      if (acquired) activeDevicePolls.delete(pollHash);
    }),
  );
  if (!owner) {
    // The owner may already have consumed the code. Leave its one replay for a later retry.
    const flow = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ interval: number }>`SELECT interval FROM device_flows WHERE poll_hash = ${pollHash}`;
        return rows[0];
      }),
    );
    if (!flow) return yield* Effect.fail(new ApiError("invalid-input", "unknown-poll-token"));
    return { status: 200, body: { status: "pending", interval: flow.interval } };
  }
  const replay = replayGet(`poll:${pollHash}`, ctx.now().getTime());
  if (replay) {
    // Replay at most once, and only while the tokens it hands back are still the session's current ones.
    const b = replay.body as { session_id?: string; access_token?: string; refresh_token?: string };
    const sessionId = b.session_id;
    const s = sessionId
      ? runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<SessionRow>`SELECT * FROM sessions WHERE id = ${sessionId}`;
          return rows[0];
        }),
      )
      : undefined;
    if (replay.replays === 0 && s && !s.revoked_at && b.refresh_token && b.access_token && s.refresh_hash === sha256(b.refresh_token) && s.access_hash === sha256(b.access_token)) {
      replay.replays++;
      return { status: 200, body: replay.body as Record<string, unknown> };
    }
    tokenReplay.delete(`poll:${pollHash}`);
    return yield* Effect.fail(new ApiError("invalid-input", "poll-token-already-exchanged"));
  }
  const flow = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ device_code: string; interval: number; expires_at: string; done: number }>`SELECT * FROM device_flows WHERE poll_hash = ${pollHash}`;
      return rows[0];
    }),
  );
  if (!flow) return yield* Effect.fail(new ApiError("invalid-input", "unknown-poll-token"));
  if (flow.done) return yield* Effect.fail(new ApiError("invalid-input", "poll-token-already-exchanged"));
  if (flow.expires_at <= iso(ctx.now())) {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE device_flows SET done = 1, device_code = '' WHERE poll_hash = ${pollHash}`;
      }),
    );
    return { status: 200, body: { status: "expired" } };
  }
  // GitHub may consume the code as soon as we dispatch. Only forced shutdown
  // may cancel the exchange or viewer lookup before we save the replay.
  const shutdownOnly = cancellation && { signal: cancellation.shutdown, shutdown: cancellation.shutdown };
  const r = hasNativeGitHubEffect(ctx.github, "pollDeviceFlow")
    ? yield* runGitHubEffect(shutdownOnly, ctx.github.pollDeviceFlowEffect!(flow.device_code))
    : yield* githubRequestEffect(shutdownOnly, (signal) => ctx.github.pollDeviceFlow(flow.device_code, signal));
  if (r.status === "pending") return { status: 200, body: { status: "pending", interval: flow.interval } };
  if (r.status === "slow_down") {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE device_flows SET interval = ${r.interval} WHERE poll_hash = ${pollHash}`;
      }),
    );
    return { status: 200, body: { status: "pending", interval: r.interval } };
  }
  if (r.status === "denied" || r.status === "expired") {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE device_flows SET done = 1, device_code = '' WHERE poll_hash = ${pollHash}`;
      }),
    );
    return { status: 200, body: { status: r.status } };
  }
  const body = yield* signInEffect(ctx, r.token, "device", requestId, pollHash, shutdownOnly);
  replaySet(`poll:${pollHash}`, ctx.now().getTime(), body);
  return { status: 200, body };
}, Effect.scoped, Effect.uninterruptible);

/** Promise adapter for device clients. */
export function devicePoll(...args: Parameters<typeof devicePollEffect>): Promise<{ status: number; body: Record<string, unknown> }> {
  return Effect.runPromise(devicePollEffect(...args));
}

/** Exchange a GitHub user token for a project session. The GitHub token goes out of scope here (discarded). */
export const signInEffect = Effect.fn("Auth.signIn")(function* (ctx: Ctx, githubToken: string, channel: Channel, requestId: string, pollHash?: string, cancellation?: AuthCancellation) {
  const now = ctx.now();
  const from = new Date(now.getTime() - 365 * DAY);
  const readViewer = () => hasNativeGitHubEffect(ctx.github, "fetchViewer")
    ? runGitHubEffect(cancellation, ctx.github.fetchViewerEffect!(githubToken, from, now))
    : githubRequestEffect(cancellation, (signal) => ctx.github.fetchViewer(githubToken, from, now, signal));
  // Only an approved device exchange has already consumed a GitHub code: one retry of the idempotent viewer read,
  // never the exchange itself, and each attempt keeps its transport deadline and cancellation.
  const viewer = pollHash === undefined
    ? yield* readViewer()
    : yield* readViewer().pipe(Effect.retry({ times: 1, while: transientViewerFailure }));
  const bar = entryBar(ctx, viewer, now);
  return yield* authTransaction(ctx, cancellation, () => {
    if (pollHash) {
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE device_flows SET done = 1, device_code = '' WHERE poll_hash = ${pollHash}`;
        }),
      );
    }
    const { created } = upsertFromViewer(ctx, viewer);
    const existingPerson = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ suspended_reason: string | null }>`SELECT suspended_reason FROM people WHERE id = ${viewer.databaseId}`;
        return rows[0];
      }),
    );
    if (existingPerson?.suspended_reason) throw new ApiError("unauthenticated", "account-suspended");
    const t = refreshTier(ctx, viewer.databaseId, bar.inputs, requestId);
    const role: Role = channel === "browser" && isMaintainer(ctx, viewer.databaseId) ? "maintainer" : "contributor";
    const tokens = createSession(ctx, viewer.databaseId, role, channel);
    const actor = `u${viewer.databaseId}`;
    if (created || t.prior !== t.tier) {
      appendAudit(ctx.db, { at: iso(now), actor, op: "person.tier", object: actor, prior_state: created ? null : t.prior, new_state: t.tier, reason: "sign-in", request_id: requestId, data: { login: viewer.login, inputs: t.inputs } });
    }
    appendAudit(ctx.db, { at: iso(now), actor, op: "auth.session.create", object: tokens.session_id, new_state: role, reason: channel, request_id: requestId });
    // ADR 0019: the same standing fields as GET /me, so the agent can show the result and one next action.
    const s = standing(ctx, requirePerson(ctx, viewer.databaseId));
    return { status: "ok", ...tokens, ...s, role, person: { id: viewer.databaseId, login: viewer.login } };
  });
});

/** Promise adapter for project session issuance. */
export function signIn(...args: Parameters<typeof signInEffect>): Promise<Record<string, unknown>> {
  return Effect.runPromise(signInEffect(...args));
}

export function refreshSession(ctx: Ctx, refreshToken: string, requestId: string): Record<string, unknown> {
  const h = sha256(refreshToken);
  const now = ctx.now();
  const key = `refresh:${h}`;
  // Reuse of a rotated refresh token outside the one allowed quick retry: revoke the whole session, i.e. the token
  // family (RFC 9700 §4.14.2; token theft signal). ADR 5060.
  const revokeForReuse = (s: SessionRow | undefined) => {
    tokenReplay.delete(key);
    if (!s || s.revoked_at) return;
    const revokedAt = iso(now);
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE sessions SET revoked_at = ${revokedAt} WHERE id = ${s.id}`;
      }),
    );
    appendAudit(ctx.db, { at: revokedAt, actor: "system:auth", op: "auth.session.revoke", object: s.id, prior_state: "active", new_state: "revoked", reason: "refresh-token-reuse", request_id: requestId });
  };
  const replay = replayGet(key, now.getTime());
  if (replay) {
    const body = replay.body as IssuedTokens;
    const replayed = tx(ctx.db, (): IssuedTokens | null => {
      const s = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<SessionRow>`SELECT * FROM sessions WHERE id = ${body.session_id}`;
          return rows[0];
        }),
      );
      // Only once, and only while the tokens it hands back are still the session's current ones (not rotated again).
      if (replay.replays === 0 && s && !s.revoked_at && body.refresh_token && s.refresh_hash === sha256(body.refresh_token) && s.access_hash === sha256(body.access_token)) {
        if (!s.refresh_expires || s.refresh_expires <= iso(now)) {
          tokenReplay.delete(key);
          throw new ApiError("unauthenticated", "refresh-token-expired");
        }
        const personRow = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ suspended_reason: string | null }>`SELECT suspended_reason FROM people WHERE id = ${s.person}`;
            return rows[0];
          }),
        );
        if (personRow?.suspended_reason) {
          tokenReplay.delete(key);
          throw new ApiError("unauthenticated", "account-suspended");
        }
        replay.replays++;
        return body;
      }
      revokeForReuse(s);
      return null;
    });
    if (!replayed) throw new ApiError("unauthenticated", "refresh-token-invalid");
    return replayed as unknown as Record<string, unknown>;
  }
  // Fast read-only pre-check so invalid/garbage refresh tokens never acquire a SQLite BEGIN IMMEDIATE write lock.
  const knownRefresh = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const preCurrent = yield* sql<{ id: string }>`SELECT id FROM sessions WHERE refresh_hash = ${h}`;
      if (preCurrent.length > 0) return true;
      const preRetired = yield* sql<{ session: string }>`SELECT session FROM refresh_retired WHERE hash = ${h}`;
      if (preRetired.length > 0) return true;
      const prePrev = yield* sql<{ id: string }>`SELECT id FROM sessions WHERE prev_refresh_hash = ${h}`;
      return prePrev.length > 0;
    }),
  );
  if (!knownRefresh) throw new ApiError("unauthenticated", "refresh-token-invalid");
  const res = tx(ctx.db, (): Record<string, unknown> | null => {
    const s = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<SessionRow>`SELECT * FROM sessions WHERE refresh_hash = ${h}`;
        return rows[0];
      }),
    );
    if (!s) {
      // Any earlier generation of this session's refresh token (prev_refresh_hash: rotated before refresh_retired).
      const reusedSession = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const retired = (yield* sql<{ session: string }>`SELECT session FROM refresh_retired WHERE hash = ${h}`)[0];
          const rows = retired
            ? yield* sql<SessionRow>`SELECT * FROM sessions WHERE id = ${retired.session}`
            : yield* sql<SessionRow>`SELECT * FROM sessions WHERE prev_refresh_hash = ${h}`;
          return rows[0];
        }),
      );
      revokeForReuse(reusedSession);
      return null;
    }
    if (s.revoked_at) throw new ApiError("unauthenticated", "refresh-token-revoked");
    if (!s.refresh_expires || s.refresh_expires <= iso(now)) throw new ApiError("unauthenticated", "refresh-token-expired");
    const personRow = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ suspended_reason: string | null }>`SELECT suspended_reason FROM people WHERE id = ${s.person}`;
        return rows[0];
      }),
    );
    // `suspend` revokes the person's sessions itself (ops.ts); this refuses a session that predates that rule.
    if (personRow?.suspended_reason) throw new ApiError("unauthenticated", "account-suspended");
    const access = `shr_at_${randomToken()}`;
    const refresh = `shr_rt_${randomToken()}`;
    const accessExp = iso(addMs(now, ACCESS_TTL));
    const accessHash = sha256(access);
    const refreshHash = sha256(refresh);
    const nowIso = iso(now);
    const retiredCutoff = iso(addMs(now, -RETIRED_KEEP_MS));
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE sessions SET access_hash = ${accessHash}, access_expires = ${accessExp}, prev_refresh_hash = refresh_hash, refresh_hash = ${refreshHash} WHERE id = ${s.id}`;
        yield* sql`INSERT OR IGNORE INTO refresh_retired (hash, session, at) VALUES (${h}, ${s.id}, ${nowIso})`;
        yield* sql`DELETE FROM refresh_retired WHERE at < ${retiredCutoff}`;
      }),
    );
    appendAudit(ctx.db, { at: nowIso, actor: `u${s.person}`, op: "auth.session.refresh", object: s.id, new_state: "active", request_id: requestId });
    const body: IssuedTokens = { access_token: access, refresh_token: refresh, access_expires_at: accessExp, refresh_expires_at: s.refresh_expires, session_id: s.id };
    replaySet(key, now.getTime(), body);
    return { ...body };
  });
  if (!res) throw new ApiError("unauthenticated", "refresh-token-invalid");
  return res;
}

export function listSessions(ctx: Ctx, person: number, currentId?: string): Record<string, unknown>[] {
  const nowIso = iso(ctx.now());
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<SessionRow>`SELECT * FROM sessions WHERE person = ${person} AND revoked_at IS NULL AND (refresh_expires > ${nowIso} OR access_expires > ${nowIso}) ORDER BY created_at`;
    }),
  );
  return rows.map((s) => ({ session_id: s.id, role: s.role, channel: s.channel, created_at: s.created_at, access_expires_at: s.access_expires, refresh_expires_at: s.refresh_expires, current: s.id === currentId }));
}

export function revokeSession(ctx: Ctx, person: number, sessionId: string, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const s = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<SessionRow>`SELECT * FROM sessions WHERE id = ${sessionId} AND person = ${person}`;
        return rows[0];
      }),
    );
    if (!s) throw new ApiError("invalid-input", "not-found: session (use session_id from device/poll or GET /api/v1/auth/sessions, or DELETE /api/v1/auth/sessions/current)", undefined, 404);
    if (!s.revoked_at) {
      const revokedAt = iso(ctx.now());
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE sessions SET revoked_at = ${revokedAt} WHERE id = ${s.id}`;
        }),
      );
      appendAudit(ctx.db, { at: revokedAt, actor: `u${person}`, op: "auth.session.revoke", object: s.id, prior_state: "active", new_state: "revoked", request_id: requestId });
    }
    return { session_id: s.id, state: "revoked" };
  });
}

/** Recheck tier, at most `recheck_per_day` times per identity per UTC day (policy/tiers.yaml, REQ-211). Re-queries public GitHub data by login. */
export const recheckTierEffect = Effect.fn("Auth.recheckTier")(function* (ctx: Ctx, person: number, requestId: string, cancellation?: AuthCancellation) {
  const p = personRow(ctx, person);
  if (!p) return yield* Effect.fail(new ApiError("unauthenticated"));
  const now = ctx.now();
  const today = utcDay(now);
  const key = `recheck:${person}:${today}`;
  const tomorrow = new Date(`${today}T00:00:00.000Z`).getTime() + DAY;
  const maxRechecks = maxRechecksPerDay(ctx);
  // Atomically reserve a daily slot before external GitHub I/O so parallel requests cannot fan out N GraphQL calls.
  yield* authTransaction(ctx, cancellation, () => {
    const count = parseRecheckCount(getMeta(ctx.db, key));
    if (count >= maxRechecks) {
      throw new ApiError("rate-limited", `recheck-tier-${maxRechecks}-per-day`, Math.ceil((tomorrow - now.getTime()) / 1000));
    }
    setMeta(ctx.db, key, String(count + 1));
  });
  const releaseKey = () =>
    tx(ctx.db, () => {
      const count = parseRecheckCount(getMeta(ctx.db, key));
      if (count <= 1) {
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM meta WHERE key = ${key}`;
          }),
        );
      } else {
        setMeta(ctx.db, key, String(count - 1));
      }
    });
  const from = new Date(now.getTime() - 365 * DAY);
  const ghResult = yield* Effect.result(
    hasNativeGitHubEffect(ctx.github, "fetchUser")
      ? runGitHubEffect(cancellation, ctx.github.fetchUserEffect!(p.login, from, now))
      : githubRequestEffect(cancellation, (signal) => ctx.github.fetchUser(p.login, from, now, signal)),
  );
  if (ghResult._tag === "Failure") {
    releaseKey();
    return yield* Effect.fail(ghResult.failure);
  }
  const v = ghResult.success;
  if (v.databaseId !== person) {
    releaseKey();
    return yield* Effect.fail(new ApiError("invalid-input", "login-now-belongs-to-another-account"));
  }
  const entryInputs = entryBar(ctx, v, ctx.now()).inputs;
  return yield* authTransaction(ctx, cancellation, () => {
    const t = refreshTier(ctx, person, entryInputs, requestId);
    if (t.prior !== t.tier) {
      appendAudit(ctx.db, { at: iso(ctx.now()), actor: `u${person}`, op: "person.tier", object: `u${person}`, prior_state: t.prior, new_state: t.tier, reason: "recheck-tier", request_id: requestId, data: { inputs: t.inputs } });
    }
    return { prior: t.prior, changed: t.prior !== t.tier, inputs: t.inputs, ...standing(ctx, requirePerson(ctx, person)) };
  });
});

/** Promise adapter for tier rechecks. */
export function recheckTier(...args: Parameters<typeof recheckTierEffect>): Promise<Record<string, unknown>> {
  return Effect.runPromise(recheckTierEffect(...args));
}
