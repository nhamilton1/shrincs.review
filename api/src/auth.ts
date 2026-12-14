// Sessions and project tokens (REQ-521, REQ-522; 01 §6.1; 03 §2.3 A).
// Only SHA-256 hashes of tokens are stored. GitHub tokens are used once and discarded.
import { once } from "node:events";
import { Effect } from "effect";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { all, get, getMeta, run, setMeta, tx, type SyncTxResult } from "./db.ts";
import { ApiError, DAY, HOUR, MIN, addMs, iso, randomToken, safeEqual, sha256, utcDay } from "./util.ts";
import { standing } from "./onboarding.ts";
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
  run(
    ctx.db,
    "INSERT INTO sessions (id, person, role, channel, access_hash, access_expires, refresh_hash, refresh_expires, csrf_hash, run_id, created_at, authenticated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    id, person, role, channel, sha256(access), accessExp, refresh ? sha256(refresh) : null, refreshExp, csrf ? sha256(csrf) : null,
    opts.runId ?? null, iso(now), iso(now),
  );
  const out: IssuedTokens = { access_token: access, refresh_token: refresh, access_expires_at: accessExp, refresh_expires_at: refreshExp, session_id: id };
  if (csrf) out.csrf_token = csrf;
  return out;
}

export function sessionByAccess(ctx: Ctx, token: string): SessionRow | undefined {
  return get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE access_hash = ?", sha256(token));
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

/** Race only the transport. A late result must never own a SQLite continuation. */
export const githubRequestEffect = Effect.fnUntraced(function* <A>(
  cancellation: AuthCancellation | undefined, request: (signal: AbortSignal) => Promise<A>,
) {
  const transport = Effect.tryPromise({
    try: (signal) => request(cancellation ? AbortSignal.any([signal, cancellation.signal]) : signal),
    catch: authError,
  });
  if (!cancellation) return yield* transport;
  const { signal, shutdown } = cancellation;
  const aborted = () => Effect.fail(new ApiError("unavailable", "request-aborted"));
  if (signal.aborted || shutdown.aborted) return yield* aborted();
  // Register first, even if the transport triggers shutdown synchronously. Interrupting
  // this wait removes the listener; a client disconnect alone only signals the transport.
  const stopped = Effect.promise((signal) => once(shutdown, "abort", { signal })).pipe(Effect.flatMap(aborted));
  const result = yield* Effect.raceFirst(stopped, transport);
  if (shutdown.aborted) return yield* aborted();
  return result;
});

/** Promise adapter for callers outside the HTTP runtime. */
export function awaitGitHub<A>(cancellation: AuthCancellation | undefined, request: (signal?: AbortSignal) => Promise<A>) {
  return Effect.runPromise(githubRequestEffect(cancellation, request));
}

/** Store the device flow and its redacted audit entry together. */
export const deviceStartEffect = Effect.fnUntraced(function* (ctx: Ctx, requestId: string, cancellation?: AuthCancellation) {
  const d = yield* githubRequestEffect(cancellation, (signal) => ctx.github.startDeviceFlow(signal));
  const poll = `shr_pt_${randomToken()}`;
  const now = ctx.now();
  const pollHash = sha256(poll);
  yield* authTransaction(ctx, cancellation, () => {
    run(ctx.db, "INSERT INTO device_flows (poll_hash, device_code, interval, expires_at, created_at) VALUES (?,?,?,?,?)",
      pollHash, d.device_code, d.interval, iso(addMs(now, d.expires_in * 1000)), iso(now));
    appendAudit(ctx.db, { at: iso(now), actor: "public", op: "auth.device.start", object: `device:${pollHash.slice(0, 16)}`, new_state: "pending", request_id: requestId, reason: "device_code redacted" });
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
export const devicePollEffect = Effect.fnUntraced(function* (ctx: Ctx, pollToken: string, requestId: string, cancellation?: AuthCancellation) {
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
    const flow = get<{ interval: number }>(ctx.db, "SELECT interval FROM device_flows WHERE poll_hash = ?", pollHash);
    if (!flow) return yield* Effect.fail(new ApiError("invalid-input", "unknown-poll-token"));
    return { status: 200, body: { status: "pending", interval: flow.interval } };
  }
  const replay = replayGet(`poll:${pollHash}`, ctx.now().getTime());
  if (replay) {
    // Replay at most once, and only while the tokens it hands back are still the session's current ones.
    const b = replay.body as { session_id?: string; access_token?: string; refresh_token?: string };
    const s = b.session_id ? get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE id = ?", b.session_id) : undefined;
    if (replay.replays === 0 && s && !s.revoked_at && b.refresh_token && b.access_token && s.refresh_hash === sha256(b.refresh_token) && s.access_hash === sha256(b.access_token)) {
      replay.replays++;
      return { status: 200, body: replay.body as Record<string, unknown> };
    }
    tokenReplay.delete(`poll:${pollHash}`);
    return yield* Effect.fail(new ApiError("invalid-input", "poll-token-already-exchanged"));
  }
  const flow = get<{ device_code: string; interval: number; expires_at: string; done: number }>(ctx.db, "SELECT * FROM device_flows WHERE poll_hash = ?", pollHash);
  if (!flow) return yield* Effect.fail(new ApiError("invalid-input", "unknown-poll-token"));
  if (flow.done) return yield* Effect.fail(new ApiError("invalid-input", "poll-token-already-exchanged"));
  if (flow.expires_at <= iso(ctx.now())) {
    run(ctx.db, "UPDATE device_flows SET done = 1, device_code = '' WHERE poll_hash = ?", pollHash);
    return { status: 200, body: { status: "expired" } };
  }
  // GitHub may consume the code as soon as we dispatch. Only forced shutdown
  // may cancel the exchange or viewer lookup before we save the replay.
  const shutdownOnly = cancellation && { signal: cancellation.shutdown, shutdown: cancellation.shutdown };
  const r = yield* githubRequestEffect(shutdownOnly, (signal) => ctx.github.pollDeviceFlow(flow.device_code, signal));
  if (r.status === "pending") return { status: 200, body: { status: "pending", interval: flow.interval } };
  if (r.status === "slow_down") {
    run(ctx.db, "UPDATE device_flows SET interval = ? WHERE poll_hash = ?", r.interval, pollHash);
    return { status: 200, body: { status: "pending", interval: r.interval } };
  }
  if (r.status === "denied" || r.status === "expired") {
    run(ctx.db, "UPDATE device_flows SET done = 1, device_code = '' WHERE poll_hash = ?", pollHash);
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
export const signInEffect = Effect.fnUntraced(function* (ctx: Ctx, githubToken: string, channel: Channel, requestId: string, pollHash?: string, cancellation?: AuthCancellation) {
  const now = ctx.now();
  const viewer = yield* githubRequestEffect(cancellation, (signal) =>
    ctx.github.fetchViewer(githubToken, new Date(now.getTime() - 365 * DAY), now, signal));
  const bar = entryBar(ctx, viewer, now);
  return yield* authTransaction(ctx, cancellation, () => {
    if (pollHash) run(ctx.db, "UPDATE device_flows SET done = 1, device_code = '' WHERE poll_hash = ?", pollHash);
    const { created } = upsertFromViewer(ctx, viewer);
    const existingPerson = get<{ suspended_reason: string | null }>(ctx.db, "SELECT suspended_reason FROM people WHERE id = ?", viewer.databaseId);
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
    run(ctx.db, "UPDATE sessions SET revoked_at = ? WHERE id = ?", iso(now), s.id);
    appendAudit(ctx.db, { at: iso(now), actor: "system:auth", op: "auth.session.revoke", object: s.id, prior_state: "active", new_state: "revoked", reason: "refresh-token-reuse", request_id: requestId });
  };
  const replay = replayGet(key, now.getTime());
  if (replay) {
    const body = replay.body as IssuedTokens;
    const replayed = tx(ctx.db, (): IssuedTokens | null => {
      const s = get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE id = ?", body.session_id);
      // Only once, and only while the tokens it hands back are still the session's current ones (not rotated again).
      if (replay.replays === 0 && s && !s.revoked_at && body.refresh_token && s.refresh_hash === sha256(body.refresh_token) && s.access_hash === sha256(body.access_token)) {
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
  const preCurrent = get<{ id: string }>(ctx.db, "SELECT id FROM sessions WHERE refresh_hash = ?", h);
  if (!preCurrent) {
    const preRetired = get<{ session: string }>(ctx.db, "SELECT session FROM refresh_retired WHERE hash = ?", h);
    const prePrev = preRetired ? null : get<{ id: string }>(ctx.db, "SELECT id FROM sessions WHERE prev_refresh_hash = ?", h);
    if (!preRetired && !prePrev) throw new ApiError("unauthenticated", "refresh-token-invalid");
  }
  const res = tx(ctx.db, (): Record<string, unknown> | null => {
    const s = get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE refresh_hash = ?", h);
    if (!s) {
      // Any earlier generation of this session's refresh token (prev_refresh_hash: rotated before refresh_retired).
      const retired = get<{ session: string }>(ctx.db, "SELECT session FROM refresh_retired WHERE hash = ?", h);
      revokeForReuse(retired
        ? get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE id = ?", retired.session)
        : get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE prev_refresh_hash = ?", h));
      return null;
    }
    if (s.revoked_at || !s.refresh_expires || s.refresh_expires <= iso(now)) throw new ApiError("unauthenticated", "refresh-token-expired");
    const personRow = get<{ suspended_reason: string | null }>(ctx.db, "SELECT suspended_reason FROM people WHERE id = ?", s.person);
    // `suspend` revokes the person's sessions itself (ops.ts); this refuses a session that predates that rule.
    if (personRow?.suspended_reason) throw new ApiError("unauthenticated", "account-suspended");
    const access = `shr_at_${randomToken()}`;
    const refresh = `shr_rt_${randomToken()}`;
    const accessExp = iso(addMs(now, ACCESS_TTL));
    run(ctx.db, "UPDATE sessions SET access_hash = ?, access_expires = ?, prev_refresh_hash = refresh_hash, refresh_hash = ? WHERE id = ?", sha256(access), accessExp, sha256(refresh), s.id);
    run(ctx.db, "INSERT OR IGNORE INTO refresh_retired (hash, session, at) VALUES (?, ?, ?)", h, s.id, iso(now));
    run(ctx.db, "DELETE FROM refresh_retired WHERE at < ?", iso(addMs(now, -RETIRED_KEEP_MS)));
    appendAudit(ctx.db, { at: iso(now), actor: `u${s.person}`, op: "auth.session.refresh", object: s.id, new_state: "active", request_id: requestId });
    const body: IssuedTokens = { access_token: access, refresh_token: refresh, access_expires_at: accessExp, refresh_expires_at: s.refresh_expires, session_id: s.id };
    replaySet(key, now.getTime(), body);
    return { ...body };
  });
  if (!res) throw new ApiError("unauthenticated", "refresh-token-invalid");
  return res;
}

export function listSessions(ctx: Ctx, person: number, currentId?: string): Record<string, unknown>[] {
  return all<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE person = ? AND revoked_at IS NULL AND (refresh_expires > ? OR access_expires > ?) ORDER BY created_at", person, iso(ctx.now()), iso(ctx.now()))
    .map((s) => ({ session_id: s.id, role: s.role, channel: s.channel, created_at: s.created_at, access_expires_at: s.access_expires, refresh_expires_at: s.refresh_expires, current: s.id === currentId }));
}

export function revokeSession(ctx: Ctx, person: number, sessionId: string, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const s = get<SessionRow>(ctx.db, "SELECT * FROM sessions WHERE id = ? AND person = ?", sessionId, person);
    if (!s) throw new ApiError("invalid-input", "not-found: session (use session_id from device/poll or GET /api/v1/auth/sessions, or DELETE /api/v1/auth/sessions/current)", undefined, 404);
    if (!s.revoked_at) {
      run(ctx.db, "UPDATE sessions SET revoked_at = ? WHERE id = ?", iso(ctx.now()), s.id);
      appendAudit(ctx.db, { at: iso(ctx.now()), actor: `u${person}`, op: "auth.session.revoke", object: s.id, prior_state: "active", new_state: "revoked", request_id: requestId });
    }
    return { session_id: s.id, state: "revoked" };
  });
}

/** Recheck tier, at most once per identity per UTC day (REQ-211). Re-queries public GitHub data by login. */
export const recheckTierEffect = Effect.fnUntraced(function* (ctx: Ctx, person: number, requestId: string, cancellation?: AuthCancellation) {
  const p = personRow(ctx, person);
  if (!p) return yield* Effect.fail(new ApiError("unauthenticated"));
  const now = ctx.now();
  const today = utcDay(now);
  const key = `recheck:${person}:${today}`;
  if (getMeta(ctx.db, key)) {
    const tomorrow = new Date(`${today}T00:00:00.000Z`).getTime() + DAY;
    return yield* Effect.fail(new ApiError("rate-limited", "recheck-tier-1-per-day", Math.ceil((tomorrow - now.getTime()) / 1000)));
  }
  const v = yield* githubRequestEffect(cancellation, (signal) =>
    ctx.github.fetchUser(p.login, new Date(now.getTime() - 365 * DAY), now, signal));
  if (v.databaseId !== person) return yield* Effect.fail(new ApiError("invalid-input", "login-now-belongs-to-another-account"));
  const entryInputs = entryBar(ctx, v, ctx.now()).inputs;
  return yield* authTransaction(ctx, cancellation, () => {
    setMeta(ctx.db, key, iso(ctx.now()));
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
