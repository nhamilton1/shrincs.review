// Task API (01 §6). createApp(deps) wires routes to the service modules.
import { Effect, Layer } from "effect";
import { FindMyWay, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { HttpApiBuilder } from "effect/http-api";
import * as Accounts from "./http-accounts.ts";
import * as Catalog from "./http-catalog.ts";
import * as Community from "./http-community.ts";
import * as History from "./http-history.ts";
import * as Leases from "./http-leases.ts";
import { readPublicBoard } from "./board.ts";
import { sqliteReadLayer } from "./sqlite-reads.ts";
import { LEAD_AUTO_ID } from "@shrincs/checker";
import type { OrchestratorCredentialResponse } from "@shrincs/checker/internal-dto";
import { BoardApi } from "./http-board.ts";
import { requestPath, requiredPathParams, taskHandler, taskMiddleware, type TaskRequest } from "./http-boundary.ts";
import {
  authenticate, checkMaintainerFresh, checkOriginAndCsrf, createSession, devicePoll, deviceStart, recheckTier,
  refreshSession, revokeSession, signIn, type Auth,
} from "./auth.ts";
import { makeCtx, type Ctx, type Deps } from "./context.ts";
import { get, run } from "./db.ts";
import {
  claimTask, extend, heartbeat, leaseRow, linkSubmission, nextTask, postNote, release, reserveIds, sweep, type LeaseRow,
} from "./leases.ts";
import {
  acceptAnswer, approveRunner, confirmHuman, consumeQuota, control, listControls, handleEvent, reassign, recordDelivery, report, revoke, updateProfile,
  verifyHmac, verifyLease,
} from "./ops.ts";
import { approverInvolvement, reassignableLeases } from "./internal.ts";
import { personRow, syncException, throughput } from "./people.ts";
import { handleMcp } from "./mcp/server.ts";
import {
  addAddressed, addAnswer, addContext, parseScope, proposeFocus,
  requestSecondLook, respond, watchItems, watchRss,
} from "./implementers.ts";
import { RateLimiter } from "./ratelimit.ts";
import { askQuestion, queueView, reviewQuestions } from "./questions.ts";
import { sourcingDone } from "./replenish.ts";
import { INTAKE_CSP, buildSnapshot, renderIntake } from "./snapshot.ts";
import { importRepo, taskDisplayTitle, taskRow } from "./tasks.ts";
import { fileBug } from "./bugreport.ts";
import { ApiError, MIN, hmacHex, iso, randomToken, sha256 } from "./util.ts";

export const PUBLIC_BODY_LIMIT = 64 * 1024;
export const INTERNAL_BODY_LIMIT = 512 * 1024;
const CACHE_MS = 15_000;
const CACHE_MAX = 2_000;
export const CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** Query parameters each cached public read uses; anything else is left out of the cache key (and ignored by handlers). */
const CACHE_PARAMS_BY_PATH = new Map<string, readonly string[]>([
  ["/api/v1/tasks", ["kind", "state"]],
  ["/api/v1/audit", ["after", "limit", "object", "op"]],
]);

/** Route path plus only the parameters this route reads, in a fixed order, so ignored query strings share one entry. */
export function cacheKey(path: string, query: URLSearchParams): string {
  const allowed = CACHE_PARAMS_BY_PATH.get(path);
  if (!allowed) return path;
  const parts: string[] = [];
  for (const p of allowed) {
    if (query.has(p)) parts.push(`${p}=${encodeURIComponent(query.get(p) ?? "")}`);
  }
  return parts.length > 0 ? `${path}?${parts.join("&")}` : path;
}

interface SnapshotCacheEntry {
  readonly at: number;
  readonly bytes: number;
  readonly response: HttpServerResponse.HttpServerResponse;
}

/** Bounded LRU snapshot cache with entry count, byte budget, and expired-entry sweeping. */
export class SnapshotCache {
  private readonly entries = new Map<string, SnapshotCacheEntry>();
  private totalBytes = 0;
  private lastPruneAt = -Infinity;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(opts: { ttlMs?: number; maxEntries?: number; maxBytes?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? CACHE_MS;
    this.maxEntries = opts.maxEntries ?? CACHE_MAX;
    this.maxBytes = opts.maxBytes ?? CACHE_MAX_BYTES;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  private remove(key: string, entry: SnapshotCacheEntry): void {
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
  }

  pruneExpired(now: number): void {
    this.lastPruneAt = now;
    for (const [key, entry] of this.entries) {
      if (now - entry.at >= this.ttlMs) this.remove(key, entry);
    }
  }

  get(key: string, now: number): { response: HttpServerResponse.HttpServerResponse; remaining: number } | undefined {
    if (this.entries.size > 0 && Math.abs(now - this.lastPruneAt) >= 1_000) this.pruneExpired(now);
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.remove(key, hit); // re-inserted below (fresh) or dropped (stale): Map order stays least-recently-used first
    const remaining = this.ttlMs - (now - hit.at);
    if (remaining <= 0) return undefined;
    this.entries.set(key, hit);
    this.totalBytes += hit.bytes;
    return { response: hit.response, remaining };
  }

  set(key: string, response: HttpServerResponse.HttpServerResponse, bytes: number, now: number): void {
    this.pruneExpired(now);
    const prev = this.entries.get(key);
    if (prev) this.remove(key, prev);
    if (this.maxEntries <= 0 || bytes > this.maxBytes) return;
    while (this.entries.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.remove(oldest[0], oldest[1]);
    }
    this.entries.set(key, { at: now, bytes, response });
    this.totalBytes += bytes;
  }
}

/** Bun otherwise adds a charset to the JSON content type. */
function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  return Response.json(body, { ...init, headers });
}

/** Idempotency replays may contain a work packet cached before follow-up titles were made safe. */
function safeReplayedLeasePacket(ctx: Ctx, path: string, body: string): string {
  if (path !== "/api/v1/leases/next" && path !== "/api/v1/leases/claim") return body;
  const packet = JSON.parse(body) as { task?: { id?: unknown; title?: unknown } } | null;
  if (!packet?.task || typeof packet.task.id !== "string") return body;
  const t = taskRow(ctx, packet.task.id);
  if (!t || t.synthetic !== 1 || t.kind !== "lead-research" || !LEAD_AUTO_ID.test(t.subject ?? "")) return body;
  packet.task.title = taskDisplayTitle(t);
  return JSON.stringify(packet);
}

export interface App {
  app: {
    fetch: (request: Request) => Promise<Response>;
    request: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    ready: () => Promise<void>;
    dispose: () => Promise<void>;
  };
  ctx: Ctx;
  limiter: RateLimiter;
  sweep: (now?: Date) => { expired: string[] };
}

export function createApp(deps: Deps): App {
  const ctx = makeCtx(deps);
  importRepo(ctx, "startup", "system:import");
  const limiter = new RateLimiter();
  const cache = new SnapshotCache();
  const inFlightIdempotency = new Map<string, { inputHash: string; promise: Promise<{ status: number; text: string; retryAfter?: string }> }>();
  const getRates = () => ctx.policy.rates as unknown as Record<string, number>;

  const nowMs = () => ctx.now().getTime();
  /** Collapse IPv6 addresses to their /64 prefix so one host allocation cannot rotate host bits past per-address limits. */
  const normalizeAddr = (raw: string): string => {
    const clean = raw.replace(/^\[|\]$/g, "").split("%")[0] ?? raw;
    if (!clean.includes(":")) return clean;
    // An IPv4-mapped address keeps its own key; without this every one of them would share the all-zero /64.
    const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(clean);
    if (mapped) return mapped[1] as string;
    const [head, tail] = clean.split("::");
    const left = head ? head.split(":").filter(Boolean) : [];
    const right = tail ? tail.split(":").filter(Boolean) : [];
    const missing = Math.max(0, 8 - left.length - right.length);
    const full = [...left, ...Array<string>(missing).fill("0"), ...right].slice(0, 4).map((g) => g.padStart(4, "0").toLowerCase());
    return `${full.join(":")}::/64`;
  };
  const addrKey = (c: Pick<TaskRequest, "headers">): string => {
    // Key on the LAST X-Forwarded-For hop: CloudFront appends the real viewer address to it, and every earlier hop is
    // viewer-controlled. Keying on the last XFF hop is defence in depth (IPv6 normalized to /64).
    const xff = (c.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const raw = normalizeAddr(xff[xff.length - 1] || "unknown");
    return hmacHex(ctx.secrets.addressHashKey, raw).slice(0, 32); // keyed hash only (REQ-1318)
  };

  async function readBody(c: TaskRequest, limit: number): Promise<string> {
    const len = Number(c.headers["content-length"] ?? "0");
    if (len > limit) throw new ApiError("invalid-input", `body larger than ${limit} bytes`, undefined, 413);
    const signal = ctx.shutdownSignal;
    let text: string;
    if (!signal) {
      text = await c.request.text();
    } else {
      if (signal.aborted) throw new ApiError("unavailable", "shutting-down");
      text = await new Promise<string>((resolve, reject) => {
        const onAbort = () => reject(new ApiError("unavailable", "shutting-down"));
        signal.addEventListener("abort", onAbort, { once: true });
        c.request.text().then(
          (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
          (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
        );
      });
    }
    if (Buffer.byteLength(text) > limit) throw new ApiError("invalid-input", `body larger than ${limit} bytes`, undefined, 413);
    return text;
  }
  function parseJsonObject(text: string): Record<string, unknown> {
    if (!text.trim()) return {};
    try {
      const v = JSON.parse(text) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
      return v as Record<string, unknown>;
    } catch {
      throw new ApiError("invalid-input", "body must be a JSON object");
    }
  }
  async function json(c: TaskRequest): Promise<Record<string, unknown>> {
    return parseJsonObject(await readBody(c, PUBLIC_BODY_LIMIT));
  }

  function requireAuth(c: TaskRequest): Auth {
    const a = authenticate(ctx, c.headers.authorization, c.headers.cookie);
    if (!a) throw new ApiError("unauthenticated");
    // ADR 0019: an exception that expired (or was granted) since the last refresh takes effect on the next call.
    const p = personRow(ctx, a.person);
    if (p) syncException(ctx, p, "auth-sync");
    return a;
  }

  /** A per-person throughput limit: the policy default unless the person's profile is in force (ADR 0020). */
  function personLimit(person: number, key: "contributor_mutations_per_minute" | "next_task_min_interval_seconds", fallback: number): number {
    const p = personRow(ctx, person);
    const th = p ? throughput(ctx, p) : null;
    return th?.profile ? (th.limits[key] ?? fallback) : fallback;
  }

  function publicRead(c: Pick<TaskRequest, "headers">): void {
    limiter.take(`read:${addrKey(c)}`, getRates().public_burst ?? 30, (getRates().public_reads_per_minute ?? 120) / 60_000, nowMs(), "public-reads");
  }

  /** Unauthenticated routes outside publicRead (OAuth start, HMAC-gated internal calls): per-address bucket. */
  function unauthCall(c: TaskRequest, kind: string): void {
    const perMin = getRates()[`${kind}_per_minute_per_address`] ?? 60;
    limiter.take(`${kind}:${addrKey(c)}`, perMin, perMin / 60_000, nowMs(), `${kind.replace(/_/g, "-")}-per-address`);
  }

  /** Public reads are served from a 15 s snapshot cache (REQ-604): bounded LRU by entries and bytes, stale entries swept. */
  const snapshotCache = HttpRouter.middleware((next) => Effect.gen(function*() {
    const c = yield* HttpServerRequest.HttpServerRequest;
    const { pathname, searchParams: query } = new URL(c.originalUrl);
    const path = requestPath(pathname);
    if (path === "/api/v1/leases" && query.get("include_grace") === "1") return yield* next;
    publicRead(c);
    const key = cacheKey(path, query);
    const hit = cache.get(key, nowMs());
    if (hit) {
      // A downstream cache must not start a second 15-second window on a hit.
      return HttpServerResponse.setHeader(hit.response, "Cache-Control", `public, max-age=${Math.floor(hit.remaining / 1000)}`);
    }
    // Cache only the encoded JSON, never a one-shot stream or the per-request headers.
    const result = yield* next;
    if (result.body._tag !== "Uint8Array") return result;
    const response = HttpServerResponse.raw(result.body.body, { status: result.status, contentType: "application/json" });
    cache.set(key, response, result.body.body.byteLength, nowMs());
    return HttpServerResponse.setHeader(response, "Cache-Control", "public, max-age=15");
  })).layer;

  /**
   * Mutating contributor/maintainer call: auth, per-identity rate limit, Idempotency-Key (REQ-601), handler.
   */
  async function mutate(
    c: TaskRequest,
    handler: (auth: Auth, body: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
    opts: { maintainer?: boolean; orchestratorOk?: boolean; status?: number } = {},
  ): Promise<Response> {
    const auth = requireAuth(c);
    const raw = await readBody(c, PUBLIC_BODY_LIMIT);
    const body = parseJsonObject(raw);
    if (opts.maintainer) {
      if (!(opts.orchestratorOk && auth.session.role === "orchestrator")) {
        checkMaintainerFresh(ctx, auth);
      }
    }
    if (auth.viaCookie) checkOriginAndCsrf(ctx, auth, c.headers.origin, c.headers["x-csrf-token"]);
    if (auth.session.role === "orchestrator") {
      const used = Number(get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = ?", `orch-calls:${auth.session.id}`)?.value ?? 0);
      if (used >= (getRates().orchestrator_mutations_per_run ?? 100)) throw new ApiError("rate-limited", "orchestrator-run-cap", 3600);
      run(ctx.db, "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `orch-calls:${auth.session.id}`, String(used + 1));
    } else {
      // Keyed by person, never by address (REQ-1318); a throughput profile raises this person's bucket (ADR 0020).
      const perMin = personLimit(auth.person, "contributor_mutations_per_minute", getRates().contributor_mutations_per_minute ?? 30);
      limiter.take(`mut:${auth.person}`, perMin, perMin / 60_000, nowMs(), "contributor-mutations");
    }
    const key = c.headers["idempotency-key"];
    if (!key || key.length < 8 || key.length > 200) throw new ApiError("invalid-input", "Idempotency-Key header required (8-200 chars)");
    const identity = auth.session.role === "orchestrator" ? `run:${auth.session.id}` : `u${auth.person}`;
    const inputHash = sha256(`${c.request.method} ${c.path}\n${raw}`);
    const windowStart = iso(new Date(nowMs() - (getRates().idempotency_window_hours ?? 24) * 3_600_000));
    const prev = get<{ input_hash: string; status: number; body: string; at: string }>(ctx.db, "SELECT * FROM idempotency WHERE identity = ? AND key = ?", identity, key);
    if (prev && prev.at >= windowStart) {
      if (prev.input_hash !== inputHash) throw new ApiError("idempotency-conflict");
      return new Response(safeReplayedLeasePacket(ctx, c.path, prev.body), { status: prev.status, headers: { "Content-Type": "application/json", "Idempotent-Replayed": "true" } });
    }
    const inflightKey = `${identity}\0${key}`;
    const active = inFlightIdempotency.get(inflightKey);
    if (active) {
      if (active.inputHash !== inputHash) throw new ApiError("idempotency-conflict");
      const replayed = await active.promise;
      const headers = new Headers({ "Content-Type": "application/json", "Idempotent-Replayed": "true" });
      if (replayed.retryAfter !== undefined) headers.set("Retry-After", replayed.retryAfter);
      return new Response(safeReplayedLeasePacket(ctx, c.path, replayed.text), { status: replayed.status, headers });
    }
    const work = (async () => {
      let status = opts.status ?? 200;
      let retryAfter: string | undefined;
      let out: unknown;
      try {
        out = await handler(auth, body);
      } catch (e) {
        if (!(e instanceof ApiError) || e.category === "rate-limited" || e.category === "unauthenticated" || e.httpStatus >= 500) throw e;
        status = e.httpStatus;
        out = e.toJSON();
        if (e.retryAfter !== undefined) retryAfter = String(e.retryAfter);
      }
      const text = JSON.stringify(out);
      run(ctx.db, "INSERT OR REPLACE INTO idempotency (identity, key, input_hash, status, body, at) VALUES (?,?,?,?,?,?)", identity, key, inputHash, status, text, iso(ctx.now()));
      return { status, text, retryAfter };
    })();
    inFlightIdempotency.set(inflightKey, { inputHash, promise: work });
    try {
      const { status, text, retryAfter } = await work;
      const headers = new Headers({ "Content-Type": "application/json" });
      if (retryAfter !== undefined) headers.set("Retry-After", retryAfter);
      return new Response(text, { status, headers });
    } finally {
      if (inFlightIdempotency.get(inflightKey)?.promise === work) inFlightIdempotency.delete(inflightKey);
    }
  }

  const actor = (a: Auth) => (a.session.role === "orchestrator" ? `orchestrator:${a.session.run_id ?? a.session.id}` : `u${a.person}`);
  function mutation(
    handle: (auth: Auth, body: Record<string, unknown>, requestId: string, params: Readonly<Record<string, string | undefined>>) =>
      Record<string, unknown> | Promise<Record<string, unknown>>,
    options?: Parameters<typeof mutate>[2],
  ) {
    return taskHandler((c, params) => mutate(c, (auth, body) => handle(auth, body, c.requestId, params), options));
  }
  const hmacHeaders = ({ headers }: TaskRequest) => ({
    timestamp: headers["x-shrincs-timestamp"], delivery: headers["x-shrincs-delivery"], signature: headers["x-shrincs-signature-256"],
  });

  // ---- public reads ----------------------------------------------------------------------------
  const board = HttpApiBuilder.layer(BoardApi).pipe(
    Layer.provide(HttpApiBuilder.group(BoardApi, "board", (handlers) => Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const read = readPublicBoard(ctx).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
      return handlers.handle("read", () => read);
    }))),
  );
  const snapshots = Layer.mergeAll(
    board,
    HttpApiBuilder.layer(Catalog.api).pipe(Layer.provide(Catalog.layer(ctx))),
    HttpApiBuilder.layer(Community.api).pipe(Layer.provide(Community.layer(ctx))),
    HttpApiBuilder.layer(History.api).pipe(Layer.provide(History.layer(ctx))),
    HttpApiBuilder.layer(Leases.api).pipe(Layer.provide(Leases.layer(ctx, (c) => unauthCall(c, "internal")))),
    HttpRouter.add("GET", "/api/v1/snapshot", Effect.sync(() => HttpServerResponse.jsonUnsafe(buildSnapshot(ctx)))),
    // ADR 0041: the review queue for questions from T0 observers. Public, cached, like every record.
    HttpRouter.add("GET", "/api/v1/questions/queue", Effect.sync(() => HttpServerResponse.jsonUnsafe({ generated_at: iso(ctx.now()), ...queueView(ctx) }))),
  ).pipe(Layer.provide(sqliteReadLayer(ctx.db)), Layer.provide(snapshotCache));
  const accounts = HttpApiBuilder.layer(Accounts.api).pipe(Layer.provide(Accounts.layer(ctx, requireAuth)));
  const watch = taskHandler((c) => {
    publicRead(c);
    const scope = parseScope(c.query.get("scope") ?? undefined);
    const items = watchItems(ctx, scope);
    if (c.query.get("format") === "rss") {
      return new Response(watchRss(ctx.config.siteOrigin, scope, items), { headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "public, max-age=60" } });
    }
    return jsonResponse({ generated_at: iso(ctx.now()), scope, items }, { headers: { "Cache-Control": "public, max-age=60" } });
  });

  // ---- MCP (ADR 0029): public reads and bearer-only bug filing, stateless Streamable HTTP ----------------
  function rpcError(status: number, code: number, message: string, retryAfter?: number) {
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
    if (status === 405) headers.set("Allow", "POST");
    const data = retryAfter === undefined ? undefined : { retry_after: retryAfter };
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code, message, data } }, { status, headers });
  }
  const mcp = taskHandler(async (c) => {
    let text: string;
    try {
      // The shared public-read bucket and a dedicated per-address MCP bucket (policy/rates.yaml mcp_*).
      publicRead(c);
      const perMin = getRates().mcp_calls_per_minute_per_address ?? 60;
      limiter.take(`mcp:${addrKey(c)}`, getRates().mcp_burst ?? 20, perMin / 60_000, nowMs(), "mcp-calls-per-address");
      text = await readBody(c, getRates().mcp_body_limit_bytes ?? 131_072);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      return rpcError(e.httpStatus, -32000, e.message, e.retryAfter);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(400, -32700, "parse error: body must be JSON");
    }
    // report_bug files only with a bearer (agent session); cookies are not accepted here (no CSRF path). ADR 0029.
    const mcpAuth = authenticate(ctx, c.headers.authorization, undefined);
    const res = await handleMcp(ctx, c.request, parsed, {
      person: mcpAuth && mcpAuth.session.role !== "orchestrator" ? mcpAuth.person : null,
      requestId: c.requestId,
      takeWrite: () => { if (mcpAuth) limiter.take(`mut:${mcpAuth.person}`, getRates().contributor_mutations_per_minute ?? 30, (getRates().contributor_mutations_per_minute ?? 30) / 60_000, nowMs(), "contributor-mutations"); },
    });
    const out = new Response(res.body, res);
    out.headers.set("Cache-Control", "no-store");
    return out;
  });
  // Stateless server: no SSE stream (GET) and no sessions to delete (DELETE). 405 per the Streamable HTTP transport.
  const mcpMethodError = taskHandler(() => rpcError(405, -32000, "method not allowed: POST JSON-RPC messages to this endpoint"));

  // ---- auth --------------------------------------------------------------------------------------
  const startDevice = taskHandler(async (c) => {
    await json(c);
    const r = getRates();
    const a = addrKey(c);
    // Check global cap before allocating a per-address bucket.
    limiter.take("signin:global", r.signin_start_global_per_hour ?? 300, (r.signin_start_global_per_hour ?? 300) / 3_600_000, nowMs(), "sign-in-start-global");
    limiter.take(`signin:${a}`, r.signin_start_per_hour_per_address ?? 30, (r.signin_start_per_hour_per_address ?? 30) / 3_600_000, nowMs(), "sign-in-start-per-address");
    return jsonResponse(await deviceStart(ctx, c.requestId));
  });
  const pollDevice = taskHandler(async (c) => {
    const body = await json(c);
    if (typeof body.poll_token !== "string") throw new ApiError("invalid-input", "poll_token");
    const a = addrKey(c);
    limiter.take(`poll:${a}`, 120, 120 / 60_000, nowMs(), "device-poll-per-address");
    const r = await devicePoll(ctx, body.poll_token, c.requestId);
    if (r.body.status === "ok") {
      const person = (r.body.person as { id: number }).id;
      run(ctx.db, "INSERT INTO signin_addresses (addr_hash, person, at) VALUES (?,?,?)", a, person, iso(ctx.now()));
    }
    return jsonResponse(r.body, { status: r.status });
  });
  const refresh = taskHandler(async (c) => {
    const body = await json(c);
    if (typeof body.refresh_token !== "string") throw new ApiError("invalid-input", "refresh_token");
    const a = addrKey(c);
    limiter.take(`refresh:${a}`, 60, 60 / 60_000, nowMs(), "refresh-per-address");
    return jsonResponse(refreshSession(ctx, body.refresh_token, c.requestId));
  });
  // Sessions (protocol Part 13, base /api/v1). `current` = the session of the bearer token itself (no ID needed; works
  // for device, run and browser sessions). /auth/sessions[/...] without /api/v1 are aliases: /auth/* is routed to the
  // API too, and agents reading the Part 13 table without its base got a route 404 there (session 22).
  const deleteSession = mutation((a, _, requestId, { id }) =>
    revokeSession(ctx, a.person, id === "current" ? a.session.id : id!, requestId));

  // Browser web flow (maintainers, badge confirmations). GitHub interaction is behind GitHubClient.
  const githubLogin = taskHandler((c) => {
    unauthCall(c, "oauth_start");
    const state = randomToken(18);
    // States are only deleted by a successful callback; drop abandoned ones past the 10-minute window so the meta
    // table can't grow without bound.
    run(ctx.db, "DELETE FROM meta WHERE key LIKE 'oauth-state:%' AND value < ?", iso(new Date(nowMs() - 10 * MIN)));
    run(ctx.db, "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `oauth-state:${sha256(state)}`, iso(ctx.now()));
    return new Response(null, { status: 302, headers: {
      "Set-Cookie": `__Host-shrincs_oauth=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
      Location: ctx.github.webAuthorizeUrl(state),
    } });
  });
  const githubCallback = taskHandler(async (c) => {
    unauthCall(c, "oauth_callback");
    const state = c.query.get("state") ?? "";
    const code = c.query.get("code") ?? "";
    const cookieState = /(?:^|;\s*)__Host-shrincs_oauth=([^;]+)/.exec(c.headers.cookie ?? "")?.[1];
    const stored = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = ?", `oauth-state:${sha256(state)}`);
    if (!state || cookieState !== state || !stored || nowMs() - new Date(stored.value).getTime() > 10 * MIN) throw new ApiError("unauthenticated", "oauth-state-invalid");
    run(ctx.db, "DELETE FROM meta WHERE key = ?", `oauth-state:${sha256(state)}`);
    const tok = await ctx.github.exchangeWebCode(code);
    if (!tok) throw new ApiError("unauthenticated", "oauth-code-invalid");
    const r = await signIn(ctx, tok.token, "browser", c.requestId);
    const headers = new Headers();
    headers.append("Set-Cookie", `__Host-shrincs_session=${String(r.access_token)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400`);
    headers.append("Set-Cookie", "__Host-shrincs_oauth=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
    return jsonResponse({ session_id: r.session_id, role: r.role, csrf_token: r.csrf_token, person: r.person }, { headers });
  });

  const authRoutes = HttpRouter.addAll([
    HttpRouter.route("POST", "/api/v1/auth/device/start", startDevice),
    HttpRouter.route("POST", "/api/v1/auth/device/poll", pollDevice),
    HttpRouter.route("POST", "/api/v1/auth/refresh", refresh),
    HttpRouter.route("POST", "/api/v1/auth/recheck-tier", mutation((a, _, rid) => recheckTier(ctx, a.person, rid))),
    HttpRouter.route("DELETE", "/api/v1/auth/sessions/:id", deleteSession),
    HttpRouter.route("DELETE", "/auth/sessions/:id", deleteSession),
    HttpRouter.route("GET", "/auth/github/login", githubLogin),
    HttpRouter.route("GET", "/auth/github/callback", githubCallback),
  ]);

  const authenticated = HttpRouter.addAll([
    HttpRouter.route("PUT", "/api/v1/me/profile", mutation((a, b, rid) => updateProfile(ctx, a.person, b, rid))),
    HttpRouter.route("POST", "/api/v1/me/implementer/accept", mutation((a, _, rid) => respond(ctx, a.person, true, rid))),
    HttpRouter.route("POST", "/api/v1/me/implementer/decline", mutation((a, _, rid) => respond(ctx, a.person, false, rid))),

    // Implementers (ADR 0025): add-only writes, no edit or delete route exists.
    HttpRouter.route("POST", "/api/v1/implementer/context", mutation((a, b, rid) => addContext(ctx, a.person, b, rid))),
    HttpRouter.route("POST", "/api/v1/implementer/addressed", mutation((a, b, rid) => addAddressed(ctx, a.person, b, rid))),
    HttpRouter.route("POST", "/api/v1/implementer/second-look", mutation((a, b, rid) => requestSecondLook(ctx, a.person, b, rid))),
    HttpRouter.route("POST", "/api/v1/implementer/focus", mutation((a, b, rid) => proposeFocus(ctx, a.person, b, rid))),
    HttpRouter.route("POST", "/api/v1/implementer/answers", mutation((a, b, rid) => addAnswer(ctx, a.person, b, rid))),

    HttpRouter.route("POST", "/api/v1/leases/next", mutation((a, b, rid) => {
      limiter.interval(`next:${a.person}`, personLimit(a.person, "next_task_min_interval_seconds", getRates().next_task_min_interval_seconds ?? 10) * 1000, nowMs(), "next-task-interval");
      sweep(ctx);
      return nextTask(ctx, a.person, b, rid);
    })),
    HttpRouter.route("POST", "/api/v1/leases/claim", mutation((a, b, rid) => {
      sweep(ctx);
      return claimTask(ctx, a.person, b, rid);
    })),
    HttpRouter.route("POST", "/api/v1/leases/:id/heartbeat", mutation((a, b, rid, { id }) => {
      sweep(ctx);
      return heartbeat(ctx, a.person, id!, b, rid);
    })),
    HttpRouter.route("POST", "/api/v1/leases/:id/extend", mutation((a, b, rid, { id }) => extend(ctx, a.person, id!, b, rid))),
    HttpRouter.route("POST", "/api/v1/leases/:id/notes", mutation((a, b, rid, { id }) => postNote(ctx, a.person, id!, b, rid))),
    HttpRouter.route("POST", "/api/v1/leases/:id/release", mutation((a, b, rid, { id }) => release(ctx, a.person, id!, b, rid))),
    HttpRouter.route("POST", "/api/v1/leases/:id/sourcing-done", mutation((a, _, rid, { id }) => sourcingDone(ctx, a.person, id!, rid))),
    HttpRouter.route("POST", "/api/v1/leases/:id/submissions", mutation((a, b, rid, { id }) => {
      sweep(ctx);
      const l = leaseRow(ctx, id!);
      if (!l || l.holder !== a.person) throw new ApiError("invalid-input", "not-found: lease", undefined, 404);
      return linkSubmission(ctx, `u${a.person}`, l, b, rid);
    })),
    HttpRouter.route("POST", "/api/v1/ids/reserve", mutation((a, b, rid) => reserveIds(ctx, a.person, b, rid))),

    HttpRouter.route("POST", "/api/v1/reviews/:id/confirm-human", mutation((a, _, rid, { id }) => {
      if (a.session.channel !== "browser") throw new ApiError("not-eligible", "browser-confirmation-required");
      return confirmHuman(ctx, a.person, id!, rid);
    })),
    HttpRouter.route("POST", "/api/v1/questions", mutation((a, b, rid) => askQuestion(ctx, a.person, b, rid))),
    HttpRouter.route("POST", "/api/v1/questions/:n/accept-answer", mutation((a, b, rid, { n }) => {
      const number = /^[1-9]\d*$/.test(n!) ? Number(n) : Number.NaN;
      return acceptAnswer(ctx, a.person, number, b, rid);
    })),
    HttpRouter.route("POST", "/api/v1/reports/prior-work", mutation((a, b, rid) => report(ctx, a.person, "prior-work", b, rid))),
    HttpRouter.route("POST", "/api/v1/reports/bug", mutation((a, b, rid) => fileBug(ctx, a.person, b, rid, ctx.issueFiler, { absence: ctx.issueFilerAbsence, budgetMs: ctx.issueFilingBudgetMs }))),
    HttpRouter.route("POST", "/api/v1/reports/content-concern", mutation((a, b, rid) => report(ctx, a.person, "content-concern", b, rid))),

    HttpRouter.route("POST", "/api/v1/admin/leases/:id/reassign", mutation((a, b, rid, { id }) => reassign(ctx, actor(a), id!, b, rid), { maintainer: true, orchestratorOk: true })),
    HttpRouter.route("POST", "/api/v1/admin/leases/:id/revoke", mutation((a, b, rid, { id }) => revoke(ctx, actor(a), id!, b, rid), { maintainer: true })),
    // ADR 0041: a maintainer approves or rejects questions waiting in the review queue.
    HttpRouter.route("POST", "/api/v1/admin/questions/review", mutation((a, b, rid) => reviewQuestions(ctx, a.person, b, rid), { maintainer: true })),
    HttpRouter.route("POST", "/api/v1/admin/prs/:pr/approve-runner", mutation((a, b, rid, { pr }) => approveRunner(ctx, a.person, Number(pr), b, rid), { maintainer: true })),
  ]);
  // Control routes are off unless ADMIN_HTTP_CONTROLS=1 (ADR 0030): not registered, so they answer the normal 404.
  const controls = ctx.config.adminHttpControls ? HttpRouter.addAll([
    HttpRouter.route("POST", "/api/v1/admin/control", mutation((a, b, rid) => control(ctx, a.person, b, rid), { maintainer: true })),
    // The maintainer's own controls listing: the only response that contains implementer reservations (ADR 0025).
    HttpRouter.route("GET", "/api/v1/admin/controls", taskHandler((c) => {
      const a = requireAuth(c);
      checkMaintainerFresh(ctx, a);
      return jsonResponse(listControls(ctx));
    })),
  ]) : Layer.empty;

  // ---- internal (HMAC) -------------------------------------------------------------------------------
  const events = taskHandler(async (c) => {
    const raw = await readBody(c, INTERNAL_BODY_LIMIT);
    const delivery = verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    const ev = parseJsonObject(raw);
    recordDelivery(ctx, delivery);
    try {
      return jsonResponse({ delivery, result: handleEvent(ctx, ev, `delivery:${delivery}`) });
    } catch (e) {
      // Release only the ID claimed above so a failed event can be retried.
      run(ctx.db, "DELETE FROM deliveries WHERE id = ?", delivery);
      throw e;
    }
  });
  const quotas = taskHandler(async (c) => {
    const raw = await readBody(c, PUBLIC_BODY_LIMIT);
    const delivery = verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    const body = parseJsonObject(raw);
    recordDelivery(ctx, delivery);
    return jsonResponse(consumeQuota(ctx, body, `delivery:${delivery}`));
  });
  const verify = taskHandler((c) => {
    verifyHmac(ctx, hmacHeaders(c), "", { dedupe: false });
    sweep(ctx);
    return jsonResponse(verifyLease(ctx, {
      lease: c.query.get("lease") ?? undefined, holder: c.query.get("holder") ?? undefined, finding: c.query.get("finding") ?? undefined,
    }));
  });
  // hygiene approval gate (REQ-755, REQ-813): tier + involvement per approver. Read-only, so no delivery dedupe.
  const involvement = taskHandler(async (c) => {
    const raw = await readBody(c, PUBLIC_BODY_LIMIT);
    verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    return jsonResponse(approverInvolvement(ctx, parseJsonObject(raw)));
  });
  // orchestrator lease steward (01 §8.4): expired/released, not yet reassigned; paged by lease ID.
  const reassignable = taskHandler((c) => {
    verifyHmac(ctx, hmacHeaders(c), "", { dedupe: false });
    sweep(ctx);
    return jsonResponse(reassignableLeases(ctx, { after: c.query.get("after") ?? undefined, limit: c.query.get("limit") ?? undefined }));
  });
  const credential = taskHandler(async (c) => {
    const raw = await readBody(c, PUBLIC_BODY_LIMIT);
    const delivery = verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    const body = parseJsonObject(raw);
    recordDelivery(ctx, delivery);
    if (typeof body.run_id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(body.run_id)) throw new ApiError("invalid-input", "run_id");
    // One credential per run (01 §6.1 "issued per run"), and at most 60 runs per rolling 24 h (03 §2.3 C: ≤48 passes/day).
    const since = iso(new Date(ctx.now().getTime() - 24 * 60 * MIN));
    const recent = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM orchestrator_credentials WHERE at > ?", since)?.n ?? 0;
    if (recent >= 60) throw new ApiError("rate-limited", "orchestrator-credentials-per-day", 3600);
    const ins = run(ctx.db, "INSERT OR IGNORE INTO orchestrator_credentials (run_id, at) VALUES (?, ?)", body.run_id, iso(ctx.now()));
    if (Number(ins.changes) === 0) throw new ApiError("idempotency-conflict", "credential-already-issued-for-run", undefined, 409);
    const t = createSession(ctx, 0, "orchestrator", "run", { runId: body.run_id, ttlMs: ctx.config.orchestratorRunMinutes * MIN });
    const out: OrchestratorCredentialResponse = { delivery, access_token: t.access_token, expires_at: t.access_expires_at, session_id: t.session_id };
    return jsonResponse(out);
  });
  const internal = HttpRouter.addAll([
    HttpRouter.route("POST", "/internal/events", events),
    HttpRouter.route("POST", "/internal/quotas/consume", quotas),
    HttpRouter.route("GET", "/internal/leases/verify", verify),
    HttpRouter.route("POST", "/internal/approvals/involvement", involvement),
    HttpRouter.route("GET", "/internal/leases/reassignable", reassignable),
    HttpRouter.route("POST", "/internal/orchestrator/credential", credential),
  ]);

  // ---- intake HTML fallback (REQ-1211) ---------------------------------------------------------------
  // CloudFront's origin-group fallback forwards the URI its viewer function already rewrote for S3
  // (`/findings/<id>/index.html`), so the API accepts that form and the trailing-slash form too.
  const intake = taskHandler((c, { id }) => {
    publicRead(c);
    const r = renderIntake(ctx, id!);
    return new Response(r.html, { status: r.status, headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "Content-Security-Policy": INTAKE_CSP,
      "X-Robots-Tag": "noindex, nofollow",
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
      "Cache-Control": "public, max-age=60",
    } });
  });
  const publicRoutes = HttpRouter.addAll([
    HttpRouter.route("GET", "/api/v1/implementer/watch", watch),
    HttpRouter.route("POST", "/api/v1/mcp", mcp),
    ...(["GET", "DELETE", "PUT", "PATCH"] as const).map((method) => HttpRouter.route(method, "/api/v1/mcp", mcpMethodError)),
    HttpRouter.route("GET", "/findings/:id", intake),
    HttpRouter.route("GET", "/findings/:id/", intake),
    HttpRouter.route("GET", "/findings/:id/index.html", intake),
  ]);

  const routes = Layer.mergeAll(
    snapshots, accounts,
    publicRoutes, authRoutes, authenticated, controls, internal,
  ).pipe(
    Layer.provide(HttpServer.layerServices),
    Layer.provide(requiredPathParams),
    Layer.provide(taskMiddleware((c) => unauthCall(c, "internal"))),
  );
  const { handler, dispose, ready } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
    routerConfig: { ...FindMyWay.strictConfig, decodeStaticPath: true, maxParamLength: Infinity },
  });
  const app: App["app"] = {
    fetch: handler,
    request(input, init) {
      if (input instanceof Request) return handler(init ? new Request(input, init) : input);
      const url = typeof input === "string" && input.startsWith("/") ? `http://localhost${input}` : new URL(input, "http://localhost");
      return handler(new Request(url, init));
    },
    ready,
    dispose,
  };

  return { app, ctx, limiter, sweep: (now?: Date) => sweep(ctx, now ?? ctx.now()) };
}

export type { LeaseRow };
