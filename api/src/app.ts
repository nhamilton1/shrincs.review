// Task API (01 §6) as a Hono app. createApp(deps) wires routes to the service modules.
import { allDesignations, designationRow, publicDesignation } from "./autoreview.ts";
import { publicBoard } from "./board.ts";
import { LEAD_AUTO_ID } from "@shrincs/checker";
import type { OrchestratorCredentialResponse } from "@shrincs/checker/internal-dto";
import { Hono, type Context } from "hono";
import { listAudit, verifyDbChain } from "./audit.ts";
import {
  authenticate, checkMaintainerFresh, checkOriginAndCsrf, createSession, devicePoll, deviceStart, listSessions, recheckTier,
  refreshSession, revokeSession, signIn, type Auth,
} from "./auth.ts";
import { makeCtx, type Ctx, type Deps } from "./context.ts";
import { get, run } from "./db.ts";
import {
  attention, claimTask, extend, heartbeat, leasePublic, leaseRow, linkSubmission, nextTask, postNote, release, reserveIds, sweep, type LeaseRow,
} from "./leases.ts";
import {
  acceptAnswer, approveRunner, confirmHuman, consumeQuota, control, listControls, handleEvent, me, myLedger, reassign, recordDelivery, report, revoke, updateProfile,
  verifyHmac, verifyLease,
} from "./ops.ts";
import { approverInvolvement, queueSnapshot, reassignableLeases } from "./internal.ts";
import { personRow, syncException, throughput } from "./people.ts";
import { handleMcp } from "./mcp/server.ts";
import {
  addAddressed, addAnswer, addContext, allEntries, contextIndex, parseScope, proposeFocus, readIndex,
  requestSecondLook, respond, snapshotSection, subjectView, watchItems, watchRss,
} from "./implementers.ts";
import { RateLimiter } from "./ratelimit.ts";
import { askQuestion, howToAsk, questionViews } from "./questions.ts";
import { INTAKE_CSP, buildSnapshot, followUpItems, protocolInfo, renderIntake, snapshotLeases, statusObject } from "./snapshot.ts";
import { importRepo, taskDisplayTitle, taskPublic, taskRow, type TaskRow } from "./tasks.ts";
import { all } from "./db.ts";
import { fileBug } from "./bugreport.ts";
import { ApiError, MIN, hmacHex, iso, randomToken, sha256 } from "./util.ts";

export const PUBLIC_BODY_LIMIT = 64 * 1024;
export const INTERNAL_BODY_LIMIT = 512 * 1024;
const CACHE_MS = 15_000;
const CACHE_MAX = 2_000;
/** Query parameters any public read uses; anything else is left out of the cache key (and ignored by handlers). */
const CACHE_PARAMS = ["kind", "state", "after", "limit", "object", "op"];

type Env = { Variables: { requestId: string; raw: string } };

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
  app: Hono<Env>;
  ctx: Ctx;
  limiter: RateLimiter;
  sweep: (now?: Date) => { expired: string[] };
}

export function createApp(deps: Deps): App {
  const ctx = makeCtx(deps);
  importRepo(ctx, "startup", "system:import");
  const limiter = new RateLimiter();
  const cache = new Map<string, { at: number; status: number; body: string }>();
  const rates = ctx.policy.rates as unknown as Record<string, number>;
  const app = new Hono<Env>();

  const nowMs = () => ctx.now().getTime();
  const addrKey = (c: Context<Env>): string => {
    // Key on the LAST X-Forwarded-For hop: CloudFront appends the real viewer address to it, and every earlier hop is
    // viewer-controlled. CloudFront overwrites a viewer-supplied CloudFront-Viewer-Address (tested on staging
    // 2026-12-10: a forged value with the bucket drained still got 429), so that header would also be safe. Keying on
    // the last XFF hop is defence in depth: it does not depend on the origin request policy or on CloudFront's
    // header handling, and there is no single header to get wrong.
    const xff = (c.req.header("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const raw = xff[xff.length - 1] || "unknown";
    return hmacHex(ctx.secrets.addressHashKey, raw).slice(0, 32); // keyed hash only (REQ-1318)
  };

  app.use("*", async (c, next) => {
    c.set("requestId", `req_${randomToken(9)}`);
    await next();
    c.header("X-Request-Id", c.get("requestId"));
    c.header("X-Content-Type-Options", "nosniff");
    if (c.req.method !== "GET" || c.req.path.startsWith("/api/v1/auth") || c.req.path.startsWith("/auth") || c.req.path.startsWith("/internal")) {
      c.header("X-Robots-Tag", "noindex, nofollow"); // REQ-605
    }
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      if (err.retryAfter !== undefined) c.header("Retry-After", String(err.retryAfter));
      return c.json(err.toJSON(), err.httpStatus as 400);
    }
    console.error(err);
    return c.json({ error: "unavailable", reason: "internal-error" }, 503);
  });
  app.notFound((c) => c.json({ error: "invalid-input", reason: "not-found: route" }, 404));

  async function readBody(c: Context<Env>, limit: number): Promise<string> {
    const len = Number(c.req.header("content-length") ?? "0");
    if (len > limit) throw new ApiError("invalid-input", `body larger than ${limit} bytes`, undefined, 413);
    const text = await c.req.text();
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
  async function json(c: Context<Env>, limit = PUBLIC_BODY_LIMIT): Promise<Record<string, unknown>> {
    const text = await readBody(c, limit);
    c.set("raw", text);
    return parseJsonObject(text);
  }

  function requireAuth(c: Context<Env>): Auth {
    const a = authenticate(ctx, c.req.header("authorization"), c.req.header("cookie"));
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

  function publicRead(c: Context<Env>): void {
    limiter.take(`read:${addrKey(c)}`, rates.public_burst ?? 30, (rates.public_reads_per_minute ?? 120) / 60_000, nowMs(), "public-reads");
  }

  /** Unauthenticated routes outside publicRead (OAuth start, HMAC-gated internal calls): per-address bucket. */
  function unauthCall(c: Context<Env>, kind: string): void {
    const perMin = rates[`${kind}_per_minute_per_address`] ?? 60;
    limiter.take(`${kind}:${addrKey(c)}`, perMin, perMin / 60_000, nowMs(), `${kind.replace(/_/g, "-")}-per-address`);
  }

  /** Route path plus only the parameters handlers read, in a fixed order, so junk query strings share one entry. */
  function cacheKey(c: Context<Env>): string {
    const q = new URL(c.req.url).searchParams;
    return CACHE_PARAMS.reduce((k, p) => (q.has(p) ? `${k}&${p}=${encodeURIComponent(q.get(p) ?? "")}` : k), c.req.path);
  }

  /** Public reads are served from a 15 s snapshot cache (REQ-604): bounded LRU, stale entries dropped on access. */
  function cached(c: Context<Env>, produce: () => { status: number; body: unknown }): Response {
    publicRead(c);
    const key = cacheKey(c);
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key); // re-inserted below (fresh) or dropped (stale): Map order stays least-recently-used first
      const remaining = CACHE_MS - (nowMs() - hit.at);
      if (remaining > 0) {
        cache.set(key, hit);
        // A downstream cache must not start a second 15-second window on a hit.
        return c.body(hit.body, hit.status as 200, { "Content-Type": "application/json", "Cache-Control": `public, max-age=${Math.floor(remaining / 1000)}` });
      }
    }
    const r = produce();
    const body = JSON.stringify(r.body);
    cache.set(key, { at: nowMs(), status: r.status, body });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
    return c.body(body, r.status as 200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=15" });
  }

  /**
   * Mutating contributor/maintainer call: auth, per-identity rate limit, Idempotency-Key (REQ-601), handler.
   */
  async function mutate(
    c: Context<Env>,
    handler: (auth: Auth, body: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
    opts: { maintainer?: boolean; orchestratorOk?: boolean; status?: number } = {},
  ): Promise<Response> {
    const auth = requireAuth(c);
    const body = await json(c);
    if (opts.maintainer) {
      if (!(opts.orchestratorOk && auth.session.role === "orchestrator")) {
        checkMaintainerFresh(ctx, auth);
      }
    }
    if (auth.viaCookie) checkOriginAndCsrf(ctx, auth, c.req.header("origin"), c.req.header("x-csrf-token"));
    if (auth.session.role === "orchestrator") {
      const used = Number(get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = ?", `orch-calls:${auth.session.id}`)?.value ?? 0);
      if (used >= (rates.orchestrator_mutations_per_run ?? 100)) throw new ApiError("rate-limited", "orchestrator-run-cap", 3600);
      run(ctx.db, "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `orch-calls:${auth.session.id}`, String(used + 1));
    } else {
      // Keyed by person, never by address (REQ-1318); a throughput profile raises this person's bucket (ADR 0020).
      const perMin = personLimit(auth.person, "contributor_mutations_per_minute", rates.contributor_mutations_per_minute ?? 30);
      limiter.take(`mut:${auth.person}`, perMin, perMin / 60_000, nowMs(), "contributor-mutations");
    }
    const key = c.req.header("idempotency-key");
    if (!key || key.length < 8 || key.length > 200) throw new ApiError("invalid-input", "Idempotency-Key header required (8-200 chars)");
    const identity = auth.session.role === "orchestrator" ? `run:${auth.session.id}` : `u${auth.person}`;
    const inputHash = sha256(`${c.req.method} ${c.req.path}\n${c.get("raw") ?? ""}`);
    const windowStart = iso(new Date(nowMs() - (rates.idempotency_window_hours ?? 24) * 3_600_000));
    const prev = get<{ input_hash: string; status: number; body: string; at: string }>(ctx.db, "SELECT * FROM idempotency WHERE identity = ? AND key = ?", identity, key);
    if (prev && prev.at >= windowStart) {
      if (prev.input_hash !== inputHash) throw new ApiError("idempotency-conflict");
      return c.body(safeReplayedLeasePacket(ctx, c.req.path, prev.body), prev.status as 200, { "Content-Type": "application/json", "Idempotent-Replayed": "true" });
    }
    let status = opts.status ?? 200;
    let out: unknown;
    try {
      out = await handler(auth, body);
    } catch (e) {
      if (!(e instanceof ApiError) || e.category === "rate-limited" || e.category === "unauthenticated" || e.httpStatus >= 500) throw e;
      status = e.httpStatus;
      out = e.toJSON();
      if (e.retryAfter !== undefined) c.header("Retry-After", String(e.retryAfter));
    }
    const text = JSON.stringify(out);
    run(ctx.db, "INSERT OR REPLACE INTO idempotency (identity, key, input_hash, status, body, at) VALUES (?,?,?,?,?,?)", identity, key, inputHash, status, text, iso(ctx.now()));
    return c.body(text, status as 200, { "Content-Type": "application/json" });
  }

  const actor = (a: Auth) => (a.session.role === "orchestrator" ? `orchestrator:${a.session.run_id ?? a.session.id}` : `u${a.person}`);

  // ---- public reads ----------------------------------------------------------------------------
  app.get("/api/v1/protocol/:version", (c) => cached(c, () => {
    const p = protocolInfo(ctx, c.req.param("version"));
    if (!p) return { status: 404, body: { error: "invalid-input", reason: "not-found: protocol version" } };
    return { status: 200, body: p };
  }));
  app.get("/api/v1/status", (c) => cached(c, () => ({ status: 200, body: statusObject(ctx) })));
  app.get("/api/v1/board", (c) => cached(c, () => ({ status: 200, body: publicBoard(ctx) })));
  // ADR 0035: automatic designations (public; also in the snapshot and MCP `get` / `list_findings`).
  app.get("/api/v1/designations", (c) => cached(c, () => ({ status: 200, body: { designations: allDesignations(ctx) } })));
  app.get("/api/v1/designations/:id", (c) => cached(c, () => {
    const d = publicDesignation(designationRow(ctx, c.req.param("id")));
    return d ? { status: 200, body: d } : { status: 404, body: { error: "invalid-input", reason: "not-found: designation" } };
  }));
  // Static 15 s-cached queue snapshot (03 §2.3 A abuse limits; ADR 5014).
  app.get("/api/v1/queue", (c) => cached(c, () => ({ status: 200, body: queueSnapshot(ctx) })));
  app.get("/api/v1/tasks", (c) => cached(c, () => {
    const kind = c.req.query("kind");
    const state = c.req.query("state");
    let list = all<TaskRow>(ctx.db, "SELECT * FROM tasks ORDER BY id").map((t) => taskPublic(ctx, t));
    if (kind) list = list.filter((t) => t.kind === kind);
    if (state) list = list.filter((t) => t.state === state);
    return { status: 200, body: { generated_at: iso(ctx.now()), tasks: list } };
  }));
  app.get("/api/v1/tasks/:id", (c) => cached(c, () => {
    const t = taskRow(ctx, c.req.param("id"));
    if (!t) return { status: 404, body: { error: "invalid-input", reason: "not-found: task" } };
    return { status: 200, body: taskPublic(ctx, t) };
  }));
  app.get("/api/v1/leases", (c) => {
    if (c.req.query("include_grace") === "1") {
      unauthCall(c, "internal");
      // Grace-period leases are for internal hygiene checks: HMAC-authenticated, never cached.
      verifyHmac(ctx, { timestamp: c.req.header("x-shrincs-timestamp"), delivery: c.req.header("x-shrincs-delivery"), signature: c.req.header("x-shrincs-signature-256") }, "", { dedupe: false });
      const since = iso(new Date(nowMs() - ctx.policy.leases.grace_minutes * MIN));
      return c.json({ leases: snapshotLeases(ctx, `state = 'active' OR (state IN ('expired','released') AND ended_at >= '${since}')`) });
    }
    return cached(c, () => ({ status: 200, body: { generated_at: iso(ctx.now()), leases: snapshotLeases(ctx) } }));
  });
  app.get("/api/v1/audit", (c) => cached(c, () => {
    const rawAfter = Number(c.req.query("after") ?? 0);
    const after = Number.isFinite(rawAfter) && rawAfter > 0 ? Math.floor(rawAfter) : 0;
    const rawLimit = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(500, Math.floor(rawLimit)) : 100;
    const entries = listAudit(ctx.db, { after, limit, object: c.req.query("object"), op: c.req.query("op") });
    return { status: 200, body: { entries, next_after: entries.length === limit ? entries[entries.length - 1]?.seq ?? null : null } };
  }));
  app.get("/api/v1/audit/verify", (c) => cached(c, () => ({ status: 200, body: verifyDbChain(ctx.db) })));
  app.get("/api/v1/snapshot", (c) => cached(c, () => ({ status: 200, body: buildSnapshot(ctx) })));
  // ADR 0016: open follow-up questions (derived proposed leads), contributor text enveloped.
  app.get("/api/v1/follow-ups", (c) => cached(c, () => ({ status: 200, body: {
    generated_at: iso(ctx.now()), follow_ups: followUpItems(ctx),
    // Implementer focus areas and questions (ADR 0025 item 8): "open" with its task when policy made it a task at once
    // (rates.yaml implementer_focus), otherwise a priority proposed lead that needs maintainer or T3 promotion.
    priority_proposals: allEntries(ctx, "kind = 'focus'").map((e) => ({ ...e, state: e.round_task ? "open" : "proposed", task: e.round_task, priority: true })),
  } })));
  // Implementer reads (ADR 0025). Public, the same for everyone, at the same time: richer views over public data.
  app.get("/api/v1/implementer", (c) => cached(c, () => ({ status: 200, body: { generated_at: iso(ctx.now()), ...snapshotSection(ctx), reads: readIndex() } })));
  app.get("/api/v1/implementer/subjects/:id", (c) => cached(c, () => ({ status: 200, body: subjectView(ctx, c.req.param("id")) })));
  // Questions put to the swarm by anyone at T1 or above (ADR 0039). Public, cached, contributor text enveloped.
  app.get("/api/v1/questions", (c) => cached(c, () => ({ status: 200, body: { generated_at: iso(ctx.now()), questions: questionViews(ctx), ask: howToAsk(ctx) } })));
  app.get("/api/v1/implementer/focus", (c) => cached(c, () => ({ status: 200, body: { proposals: allEntries(ctx, "kind = 'focus'") } })));
  app.get("/api/v1/implementer/context-index", (c) => cached(c, () => ({ status: 200, body: { generated_at: iso(ctx.now()), context: contextIndex(ctx) } })));
  app.get("/api/v1/implementer/watch", (c) => {
    publicRead(c);
    const scope = parseScope(c.req.query("scope"));
    const items = watchItems(ctx, scope);
    if (c.req.query("format") === "rss") {
      return c.body(watchRss(ctx.config.siteOrigin, scope, items), 200, { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "public, max-age=60" });
    }
    return c.json({ generated_at: iso(ctx.now()), scope, items }, 200, { "Cache-Control": "public, max-age=60" });
  });

  // ---- MCP (ADR 0029): public reads and bearer-only bug filing, stateless Streamable HTTP ----------------
  const rpcError = (c: Context<Env>, status: number, code: number, message: string, data?: Record<string, unknown>) =>
    c.body(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message, ...(data ? { data } : {}) } }), status as 400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  app.post("/api/v1/mcp", async (c) => {
    let text: string;
    try {
      // The shared public-read bucket and a dedicated per-address MCP bucket (policy/rates.yaml mcp_*).
      publicRead(c);
      const perMin = rates.mcp_calls_per_minute_per_address ?? 60;
      limiter.take(`mcp:${addrKey(c)}`, rates.mcp_burst ?? 20, perMin / 60_000, nowMs(), "mcp-calls-per-address");
      text = await readBody(c, rates.mcp_body_limit_bytes ?? 131_072);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.retryAfter !== undefined) c.header("Retry-After", String(e.retryAfter));
      return rpcError(c, e.httpStatus, -32000, e.message, e.retryAfter !== undefined ? { retry_after: e.retryAfter } : undefined);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(c, 400, -32700, "parse error: body must be JSON");
    }
    // report_bug files only with a bearer (agent session); cookies are not accepted here (no CSRF path). ADR 0029.
    const mcpAuth = authenticate(ctx, c.req.header("authorization"), undefined);
    const res = await handleMcp(ctx, c.req.raw, parsed, {
      person: mcpAuth && mcpAuth.session.role !== "orchestrator" ? mcpAuth.person : null,
      requestId: c.get("requestId"),
      takeWrite: () => { if (mcpAuth) limiter.take(`mut:${mcpAuth.person}`, rates.contributor_mutations_per_minute ?? 30, (rates.contributor_mutations_per_minute ?? 30) / 60_000, nowMs(), "contributor-mutations"); },
    });
    const out = new Response(res.body, res);
    out.headers.set("Cache-Control", "no-store");
    return out;
  });
  // Stateless server: no SSE stream (GET) and no sessions to delete (DELETE). 405 per the Streamable HTTP transport.
  app.on(["GET", "DELETE", "PUT", "PATCH"], "/api/v1/mcp", (c) => {
    c.header("Allow", "POST");
    return rpcError(c, 405, -32000, "method not allowed: POST JSON-RPC messages to this endpoint");
  });

  // ---- auth --------------------------------------------------------------------------------------
  app.post("/api/v1/auth/device/start", async (c) => {
    await json(c);
    const a = addrKey(c);
    limiter.take(`signin:${a}`, rates.signin_start_per_hour_per_address ?? 30, (rates.signin_start_per_hour_per_address ?? 30) / 3_600_000, nowMs(), "sign-in-start-per-address");
    limiter.take("signin:global", rates.signin_start_global_per_hour ?? 300, (rates.signin_start_global_per_hour ?? 300) / 3_600_000, nowMs(), "sign-in-start-global");
    return c.json(await deviceStart(ctx, c.get("requestId")));
  });
  app.post("/api/v1/auth/device/poll", async (c) => {
    const body = await json(c);
    if (typeof body.poll_token !== "string") throw new ApiError("invalid-input", "poll_token");
    const r = await devicePoll(ctx, body.poll_token, c.get("requestId"));
    if (r.body.status === "ok") {
      const person = (r.body.person as { id: number }).id;
      run(ctx.db, "INSERT INTO signin_addresses (addr_hash, person, at) VALUES (?,?,?)", addrKey(c), person, iso(ctx.now()));
    }
    return c.json(r.body, r.status as 200);
  });
  app.post("/api/v1/auth/refresh", async (c) => {
    const body = await json(c);
    if (typeof body.refresh_token !== "string") throw new ApiError("invalid-input", "refresh_token");
    return c.json(refreshSession(ctx, body.refresh_token, c.get("requestId")));
  });
  app.post("/api/v1/auth/recheck-tier", (c) => mutate(c, (a) => recheckTier(ctx, a.person, c.get("requestId"))));
  // Sessions (protocol Part 13, base /api/v1). `current` = the session of the bearer token itself (no ID needed; works
  // for device, run and browser sessions). /auth/sessions[/...] without /api/v1 are aliases: /auth/* is routed to the
  // API too, and agents reading the Part 13 table without its base got a route 404 there (session 22).
  for (const base of ["/api/v1/auth/sessions", "/auth/sessions"]) {
    app.get(base, (c) => {
      const a = requireAuth(c);
      return c.json({ sessions: listSessions(ctx, a.person, a.session.id) });
    });
    app.delete(`${base}/:id`, (c) => mutate(c, (a) => {
      const id = c.req.param("id");
      return revokeSession(ctx, a.person, id === "current" ? a.session.id : id, c.get("requestId"));
    }));
  }

  // Browser web flow (maintainers, badge confirmations). GitHub interaction is behind GitHubClient.
  app.get("/auth/github/login", (c) => {
    unauthCall(c, "oauth_start");
    const state = randomToken(18);
    // States are only deleted by a successful callback; drop abandoned ones past the 10-minute window so the meta
    // table can't grow without bound.
    run(ctx.db, "DELETE FROM meta WHERE key LIKE 'oauth-state:%' AND value < ?", iso(new Date(nowMs() - 10 * MIN)));
    run(ctx.db, "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `oauth-state:${sha256(state)}`, iso(ctx.now()));
    c.header("Set-Cookie", `__Host-shrincs_oauth=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`);
    return c.redirect(ctx.github.webAuthorizeUrl(state), 302);
  });
  app.get("/auth/github/callback", async (c) => {
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const cookieState = /(?:^|;\s*)__Host-shrincs_oauth=([^;]+)/.exec(c.req.header("cookie") ?? "")?.[1];
    const stored = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = ?", `oauth-state:${sha256(state)}`);
    if (!state || cookieState !== state || !stored || nowMs() - new Date(stored.value).getTime() > 10 * MIN) throw new ApiError("unauthenticated", "oauth-state-invalid");
    run(ctx.db, "DELETE FROM meta WHERE key = ?", `oauth-state:${sha256(state)}`);
    const tok = await ctx.github.exchangeWebCode(code);
    if (!tok) throw new ApiError("unauthenticated", "oauth-code-invalid");
    const r = await signIn(ctx, tok.token, "browser", c.get("requestId"));
    c.header("Set-Cookie", `__Host-shrincs_session=${String(r.access_token)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400`);
    return c.json({ session_id: r.session_id, role: r.role, csrf_token: r.csrf_token, person: r.person });
  });

  // ---- me ------------------------------------------------------------------------------------------
  app.get("/api/v1/me", (c) => c.json(me(ctx, requireAuth(c).person, c.get("requestId"))));
  app.put("/api/v1/me/profile", (c) => mutate(c, (a, b) => updateProfile(ctx, a.person, b, c.get("requestId"))));
  app.get("/api/v1/me/attention", (c) => c.json(attention(ctx, requireAuth(c).person)));
  app.get("/api/v1/me/ledger", (c) => c.json(myLedger(ctx, requireAuth(c).person)));
  app.post("/api/v1/me/implementer/accept", (c) => mutate(c, (a) => respond(ctx, a.person, true, c.get("requestId"))));
  app.post("/api/v1/me/implementer/decline", (c) => mutate(c, (a) => respond(ctx, a.person, false, c.get("requestId"))));

  // ---- implementers (ADR 0025): add-only writes, no edit or delete route exists ----------------------------
  app.post("/api/v1/implementer/context", (c) => mutate(c, (a, b) => addContext(ctx, a.person, b, c.get("requestId"))));
  app.post("/api/v1/implementer/addressed", (c) => mutate(c, (a, b) => addAddressed(ctx, a.person, b, c.get("requestId"))));
  app.post("/api/v1/implementer/second-look", (c) => mutate(c, (a, b) => requestSecondLook(ctx, a.person, b, c.get("requestId"))));
  app.post("/api/v1/implementer/focus", (c) => mutate(c, (a, b) => proposeFocus(ctx, a.person, b, c.get("requestId"))));
  app.post("/api/v1/implementer/answers", (c) => mutate(c, (a, b) => addAnswer(ctx, a.person, b, c.get("requestId"))));

  // ---- leasing -------------------------------------------------------------------------------------
  app.post("/api/v1/leases/next", (c) => mutate(c, (a, b) => {
    limiter.interval(`next:${a.person}`, personLimit(a.person, "next_task_min_interval_seconds", rates.next_task_min_interval_seconds ?? 10) * 1000, nowMs(), "next-task-interval");
    sweep(ctx);
    return nextTask(ctx, a.person, b, c.get("requestId"));
  }));
  app.post("/api/v1/leases/claim", (c) => mutate(c, (a, b) => {
    sweep(ctx);
    return claimTask(ctx, a.person, b, c.get("requestId"));
  }));
  app.post("/api/v1/leases/:id/heartbeat", (c) => mutate(c, (a, b) => {
    sweep(ctx);
    return heartbeat(ctx, a.person, c.req.param("id"), b, c.get("requestId"));
  }));
  app.post("/api/v1/leases/:id/extend", (c) => mutate(c, (a, b) => extend(ctx, a.person, c.req.param("id"), b, c.get("requestId"))));
  app.post("/api/v1/leases/:id/notes", (c) => mutate(c, (a, b) => postNote(ctx, a.person, c.req.param("id"), b, c.get("requestId"))));
  app.post("/api/v1/leases/:id/release", (c) => mutate(c, (a, b) => release(ctx, a.person, c.req.param("id"), b, c.get("requestId"))));
  app.post("/api/v1/leases/:id/submissions", (c) => mutate(c, (a, b) => {
    sweep(ctx);
    const l = leaseRow(ctx, c.req.param("id"));
    if (!l || l.holder !== a.person) throw new ApiError("invalid-input", "not-found: lease", undefined, 404);
    return linkSubmission(ctx, `u${a.person}`, l, b, c.get("requestId"));
  }));
  app.get("/api/v1/leases/:id", (c) => cached(c, () => {
    const l = leaseRow(ctx, c.req.param("id"));
    return l ? { status: 200, body: leasePublic(ctx, l) } : { status: 404, body: { error: "invalid-input", reason: "not-found: lease" } };
  }));
  app.post("/api/v1/ids/reserve", (c) => mutate(c, (a, b) => reserveIds(ctx, a.person, b, c.get("requestId"))));

  // ---- reviews, questions, reports ----------------------------------------------------------------
  app.post("/api/v1/reviews/:id/confirm-human", (c) => mutate(c, (a) => {
    if (a.session.channel !== "browser") throw new ApiError("not-eligible", "browser-confirmation-required");
    return confirmHuman(ctx, a.person, c.req.param("id"), c.get("requestId"));
  }));
  // ADR 0039: ask the swarm. The collection route; `/questions/:n/accept-answer` below is the Discussions answer route.
  app.post("/api/v1/questions", (c) => mutate(c, (a, b) => askQuestion(ctx, a.person, b, c.get("requestId"))));
  app.post("/api/v1/questions/:n/accept-answer", (c) => mutate(c, (a, b) => {
    const rawN = c.req.param("n");
    const n = /^[1-9]\d*$/.test(rawN) ? Number(rawN) : Number.NaN;
    return acceptAnswer(ctx, a.person, n, b, c.get("requestId"));
  }));
  app.post("/api/v1/reports/prior-work", (c) => mutate(c, (a, b) => report(ctx, a.person, "prior-work", b, c.get("requestId"))));
  app.post("/api/v1/reports/bug", (c) => mutate(c, (a, b) => fileBug(ctx, a.person, b, c.get("requestId"), ctx.issueFiler, { absence: ctx.issueFilerAbsence, budgetMs: ctx.issueFilingBudgetMs })));
  app.post("/api/v1/reports/content-concern", (c) => mutate(c, (a, b) => report(ctx, a.person, "content-concern", b, c.get("requestId"))));

  // ---- admin -----------------------------------------------------------------------------------------
  app.post("/api/v1/admin/leases/:id/reassign", (c) => mutate(c, (a, b) => reassign(ctx, actor(a), c.req.param("id"), b, c.get("requestId")), { maintainer: true, orchestratorOk: true }));
  app.post("/api/v1/admin/leases/:id/revoke", (c) => mutate(c, (a, b) => revoke(ctx, actor(a), c.req.param("id"), b, c.get("requestId")), { maintainer: true }));
  app.post("/api/v1/admin/prs/:pr/approve-runner", (c) => mutate(c, (a, b) => approveRunner(ctx, a.person, Number(c.req.param("pr")), b, c.get("requestId")), { maintainer: true }));
  // Control routes are off unless ADMIN_HTTP_CONTROLS=1 (ADR 0030): not registered, so they answer the normal 404
  // route-not-found. The operator path is `hostctl control` / `hostctl controls` on the API host.
  if (ctx.config.adminHttpControls) {
    app.post("/api/v1/admin/control", (c) => mutate(c, (a, b) => control(ctx, a.person, b, c.get("requestId")), { maintainer: true }));
    // The maintainer's own controls listing: the only response that contains implementer reservations (ADR 0025).
    app.get("/api/v1/admin/controls", (c) => {
      const a = requireAuth(c);
      checkMaintainerFresh(ctx, a);
      return c.json(listControls(ctx), 200, { "Cache-Control": "no-store" });
    });
  }

  // ---- internal (HMAC) -------------------------------------------------------------------------------
  // Rate-limit before any body read or signature check, so unsigned floods cost one map lookup each.
  app.use("/internal/*", async (c, next) => {
    unauthCall(c, "internal");
    await next();
  });
  const hmacHeaders = (c: Context<Env>) => ({ timestamp: c.req.header("x-shrincs-timestamp"), delivery: c.req.header("x-shrincs-delivery"), signature: c.req.header("x-shrincs-signature-256") });
  app.post("/internal/events", async (c) => {
    const raw = await readBody(c, INTERNAL_BODY_LIMIT);
    const delivery = verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    const ev = parseJsonObject(raw);
    recordDelivery(ctx, delivery);
    return c.json({ delivery, result: handleEvent(ctx, ev, `delivery:${delivery}`) });
  });
  app.post("/internal/quotas/consume", async (c) => {
    const raw = await readBody(c, PUBLIC_BODY_LIMIT);
    const delivery = verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    const body = parseJsonObject(raw);
    recordDelivery(ctx, delivery);
    return c.json(consumeQuota(ctx, body, `delivery:${delivery}`));
  });
  app.get("/internal/leases/verify", (c) => {
    verifyHmac(ctx, hmacHeaders(c), "", { dedupe: false });
    sweep(ctx);
    return c.json(verifyLease(ctx, { lease: c.req.query("lease"), holder: c.req.query("holder"), finding: c.req.query("finding") }));
  });
  // hygiene approval gate (REQ-755, REQ-813): tier + involvement per approver. Read-only, so no delivery dedupe.
  app.post("/internal/approvals/involvement", async (c) => {
    const raw = await readBody(c, PUBLIC_BODY_LIMIT);
    verifyHmac(ctx, hmacHeaders(c), raw, { dedupe: false });
    return c.json(approverInvolvement(ctx, parseJsonObject(raw)));
  });
  // orchestrator lease steward (01 §8.4): expired/released, not yet reassigned; paged by lease ID.
  app.get("/internal/leases/reassignable", (c) => {
    verifyHmac(ctx, hmacHeaders(c), "", { dedupe: false });
    sweep(ctx);
    return c.json(reassignableLeases(ctx, { after: c.req.query("after"), limit: c.req.query("limit") }));
  });
  app.post("/internal/orchestrator/credential", async (c) => {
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
    return c.json(out);
  });

  // ---- intake HTML fallback (REQ-1211) ---------------------------------------------------------------
  // CloudFront's origin-group fallback forwards the URI its viewer function already rewrote for S3
  // (`/findings/<id>/index.html`), so the API accepts that form and the trailing-slash form too.
  const intake = (c: Context) => {
    publicRead(c);
    const r = renderIntake(ctx, c.req.param("id") ?? "");
    c.header("Content-Security-Policy", INTAKE_CSP);
    c.header("X-Robots-Tag", "noindex, nofollow");
    c.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
    c.header("Cache-Control", "public, max-age=60");
    return c.html(r.html, r.status as 200);
  };
  app.get("/findings/:id", intake);
  app.get("/findings/:id/", intake);
  app.get("/findings/:id/index.html", intake);

  return { app, ctx, limiter, sweep: (now?: Date) => sweep(ctx, now ?? ctx.now()) };
}

export type { LeaseRow };
