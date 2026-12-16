import { Context, Effect, Schema, type Types } from "effect";
import * as Console from "effect/Console";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { schemaFailurePath } from "./http-schema-path.ts";
import type { ApiLoad } from "./api-load.ts";
import type { AuthCancellation } from "./auth.ts";
import { ApiError, notFound, randomToken } from "./util.ts";

/** Request metadata shared by the rate limiter, cache and authenticated handlers. */
export interface TaskRequest {
  readonly request: Request;
  readonly cancellation?: AuthCancellation;
  readonly headers: HttpServerRequest.HttpServerRequest["headers"];
  readonly path: string;
  readonly rawPathWithQuery: string;
  readonly query: URLSearchParams;
  readonly requestId: string;
  /** The matched route as registered ("GET /api/v1/tasks/:id"), for the load log; unset on a route miss. */
  route?: string;
}

/** Set once by the global middleware, including for unmatched routes. */
export const CurrentRequest = Context.Service<TaskRequest>("TaskApi.CurrentRequest");

/**
 * The error's kind and code, enough to tell a SQLite busy error from a broken invariant. Never its message or stack:
 * those can embed the URL, params or stored data. Only identifier-shaped tags, names and codes are kept, so a tag or
 * code built from input is dropped rather than logged.
 */
function errorIdentity(error: unknown): { error: string; code?: string | number } {
  try {
    if (typeof error !== "object" || error === null) return { error: typeof error };
    const tag: unknown = (error as { _tag?: unknown })._tag;
    const name: unknown = error.constructor?.name;
    const kind = isIdentifier(tag) ? tag : isIdentifier(name) ? name : "object";
    const code: unknown = (error as { code?: unknown }).code;
    if (isIdentifier(code) || (typeof code === "number" && Number.isSafeInteger(code))) return { error: kind, code };
    return { error: kind };
  } catch {
    // A proxy or accessor can throw; the log line must still be written.
    return { error: "unknown" };
  }
}

const isIdentifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z_$][\w$.-]{0,63}$/.test(value);

const apiError = Effect.fnUntraced(function* (error: unknown, source: "sync" | "failure" | "defect") {
  try {
    if (error instanceof ApiError) return error;
    if (error instanceof HttpServerError.HttpServerError && error.reason._tag === "RouteNotFound") return notFound("route");
  } catch {
    // A thrown proxy or accessor can itself throw during classification.
    error = undefined;
  }
  // Only the server-generated ID and registered route definition are safe, never the URL or params.
  const context = yield* Effect.context<never>();
  const requestId = Context.getOrUndefined(context, CurrentRequest)?.requestId;
  const route = Context.getOrUndefined(context, HttpRouter.RouteContext)?.route;
  const fields = { requestId, source, method: route?.method, route: route?.path };
  const path = schemaFailurePath(error);
  yield* path === undefined
    ? Console.error("http.unexpected_failure", { ...fields, ...errorIdentity(error) })
    : Console.error("http.schema_mismatch", path, fields);
  return new ApiError("unavailable", "internal-error");
});

function errorResponse(e: ApiError) {
  return HttpServerResponse.raw(JSON.stringify(e.toJSON()), {
    status: e.httpStatus,
    contentType: "application/json",
    headers: e.retryAfter === undefined ? {} : { "Retry-After": String(e.retryAfter) },
  });
}

/** A started write must finish through its last SQLite write, even after a disconnect. */
export function finishRequest<R>(work: Effect.Effect<HttpServerResponse.HttpServerResponse, ApiError, R>) {
  return work.pipe(Effect.catch((e) => Effect.map(apiError(e, "failure"), errorResponse)), Effect.uninterruptible);
}

/** Synchronous transactions run to completion; only protocol errors are recoverable. */
export function attemptSync<A>(work: () => A) {
  // Mutation replay and MCP consume typed failures before the global handler sees them.
  return Effect.try({ try: work, catch: (error) => error }).pipe(
    Effect.catch((error) => Effect.flatMap(apiError(error, "sync"), Effect.fail)),
  );
}

export const PUBLIC_BODY_LIMIT = 64 * 1024;
export const INTERNAL_BODY_LIMIT = 512 * 1024;

/** Keep the exact Web text for HMAC and idempotency, including whitespace and key order. */
export function readBody(c: TaskRequest, limit: number) {
  return Effect.tryPromise({
    try: (interrupt) => readRequestText(c, limit, interrupt),
    catch: (error) => error,
  }).pipe(Effect.catch((error) => error instanceof ApiError ? Effect.fail(error) : Effect.die(error)));
}

async function readRequestText(c: TaskRequest, limit: number, interrupt: AbortSignal): Promise<string> {
  const tooLarge = () => new ApiError("invalid-input", `body larger than ${limit} bytes`, undefined, 413);
  const len = Number(c.headers["content-length"] ?? "0");
  if (len > limit) throw tooLarge();
  const signal = AbortSignal.any([c.cancellation?.signal ?? c.request.signal, interrupt]);
  const aborted = () => new ApiError("unavailable", c.cancellation?.shutdown.aborted ? "shutting-down" : "request-aborted");
  if (signal.aborted) throw aborted();
  if (!c.request.body) return "";
  const reader = c.request.body.getReader();
  // cancel settles pending reads immediately, even when the source's cleanup never resolves.
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (signal.aborted) throw aborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        cancel();
        throw tooLarge();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    // Invalid UTF-8 can expand to three-byte replacement characters, including at EOF.
    text += decoder.decode();
    if (Buffer.byteLength(text) > limit) throw tooLarge();
    return text;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

const isBody = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

/** Blank bodies mean {}; preserve unknown keys for alias conflicts and domain diagnostics. */
export function parseJsonObject(text: string) {
  return Effect.try({
    try: () => {
      const body: unknown = text.trim() ? JSON.parse(text) : {};
      if (!isBody(body)) throw new Error("not an object");
      return body;
    },
    catch: () => new ApiError("invalid-input", "body must be a JSON object"),
  });
}

/** Validate in place: re-encoding would reorder keys and drop extension fields on replay. */
export function checkedOutput<S extends Schema.Constraint>(schema: S) {
  const valid = Schema.is(schema);
  return (value: unknown): S["Type"] => {
    if (!valid(value)) throw new Error("Task API output does not match its contract");
    return value;
  };
}

/** No implicit Content-Length or charset, including on HEAD. */
export function jsonReply(body: unknown, status = 200) {
  return HttpServerResponse.raw(JSON.stringify(body), { status, contentType: "application/json" });
}

function responseHeaders({ request, requestId, path, query }: TaskRequest): Record<string, string> {
  const headers: Record<string, string> = { "X-Request-Id": requestId, "X-Content-Type-Options": "nosniff" };
  const privatePath = path.startsWith("/api/v1/auth") || path.startsWith("/auth") || path.startsWith("/internal")
    || path.startsWith("/api/v1/missions/graveyard")
    || (path === "/api/v1/leases" && query.get("include_grace") === "1");
  if (privatePath || path.startsWith("/api/v1/me") || path.startsWith("/api/v1/admin")) {
    headers["Cache-Control"] = "no-store";
    headers["X-Frame-Options"] = "DENY";
    headers["Referrer-Policy"] = "no-referrer";
  }
  if (request.method !== "GET" || privatePath) headers["X-Robots-Tag"] = "noindex, nofollow"; // REQ-605
  return headers;
}

/** Preserve literal malformed escapes in parameter values instead of rejecting the whole route. */
function routingPath(path: string): string {
  try {
    decodeURI(path);
    return path;
  } catch {
    return path.replace(/(?:%[\da-f]{2})+|%/gi, (part) => {
      try {
        decodeURI(part);
        return part;
      } catch {
        return part.replaceAll("%", "%25");
      }
    });
  }
}

function decodePathRun(part: string): string {
  try {
    return decodeURI(part.replaceAll("%25", "%2525"));
  } catch {
    return part.replaceAll("%", "%25");
  }
}

/** Keep encoded separators and percent signs intact in cache and idempotency keys. */
export function requestPath(path: string): string {
  if (!path.includes("%")) return path;
  const parts: string[] = [];
  const bare: Array<{ readonly index: number; readonly offset: number }> = [];
  let last = 0;
  let length = 0;
  for (const match of path.matchAll(/(?:%[\da-f]{2})+|%/gi)) {
    const start = match.index;
    if (start > last) {
      const literal = path.slice(last, start);
      parts.push(literal);
      length += literal.length;
    }
    const part = match[0];
    if (part === "%") {
      bare.push({ index: parts.length, offset: length });
      parts.push("%");
      length += 1;
    } else {
      const decoded = decodePathRun(part);
      parts.push(decoded);
      length += decoded.length;
    }
    last = start + part.length;
  }
  if (last < path.length) parts.push(path.slice(last));
  const decoded = parts.join("");
  if (bare.length === 0) return decoded;
  // Escape any bare '%' that synthesizes a %XX escape with adjacent decoded text without re-merging runs.
  let changed = false;
  for (const { index, offset } of bare) {
    if (/^%[\da-f]{2}/i.test(decoded.slice(offset, offset + 3))) {
      parts[index] = "%25";
      changed = true;
    }
  }
  return changed ? parts.join("") : decoded;
}

/** FindMyWay accepts empty parameter values, but every Task API path parameter is required. */
export const requiredPathParams = HttpRouter.middleware((next) => Effect.gen(function*() {
  const context = yield* Effect.context<HttpRouter.RouteContext>();
  const { route, params } = Context.get(context, HttpRouter.RouteContext);
  const current = Context.getOrUndefined(context, CurrentRequest);
  if (current) current.route = routeLabel(route);
  if (Object.values(params).includes("")) return yield* Effect.fail(notFound("route"));
  return yield* next;
})).layer;

const routeLabels = new WeakMap<HttpRouter.Route<unknown, unknown>, string>();

/** Method and path pattern of a registered route. It holds no request data. */
function routeLabel(route: HttpRouter.Route<unknown, unknown>): string {
  let label = routeLabels.get(route);
  if (label === undefined) routeLabels.set(route, label = `${route.method} ${route.path}`);
  return label;
}

/** Apply the internal rate limit before any body read, even on a route miss. */
export function taskMiddleware(limitInternal: (request: TaskRequest) => void, shutdown = new AbortController().signal, load?: ApiLoad) {
  return HttpRouter.middleware<{ provides: TaskRequest; handles: unknown }>()(
    (next) => Effect.gen(function*() {
      const startedAt = load?.begin() ?? 0;
      const incoming = yield* HttpServerRequest.HttpServerRequest;
      const request = yield* HttpServerRequest.toWeb(incoming);
      const url = new URL(request.url);
      const path = requestPath(url.pathname);
      const encoded = routingPath(url.pathname);
      const cancellation = { shutdown, signal: AbortSignal.any([request.signal, shutdown]) };
      const current: TaskRequest = {
        request,
        path,
        rawPathWithQuery: `${url.pathname}${url.search}`,
        cancellation,
        headers: incoming.headers,
        query: url.searchParams,
        requestId: `req_${randomToken(9)}`,
      };
      const handle = Effect.try({
        try: () => {
          if (path === "/internal" || path.startsWith("/internal/")) limitInternal(current);
        },
        catch: (error) => error,
      }).pipe(
        Effect.andThen(next),
        // HttpRouter requires its unhandled type marker even when handles is unknown.
        Effect.catch((e): Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled> => Effect.map(apiError(e, "failure"), errorResponse)),
        Effect.catchDefect((e) => Effect.map(apiError(e, "defect"), errorResponse)),
        // Recover before either provider restores the outer context, including on repaired paths.
        Effect.provideService(CurrentRequest, current),
      );
      const routed = encoded === url.pathname ? handle : Effect.provideService(
        handle, HttpServerRequest.HttpServerRequest, incoming.modify({ url: encoded + url.search }),
      );
      // Also on interruption: a request the client gave up on still used the thread.
      const response = yield* load
        ? Effect.ensuring(routed, Effect.sync(() => load.route(current.route ?? "unmatched", startedAt)))
        : routed;
      return HttpServerResponse.setHeaders(response, responseHeaders(current));
    }),
    { global: true },
  );
}

type Params = Readonly<Record<string, string | undefined>>;

/** Lift Web handlers without consuming a body or re-encoding MCP responses and Set-Cookie headers. */
export function taskHandler(handle: (request: TaskRequest, params: Params) => Response) {
  return Effect.gen(function*() {
    const request = yield* CurrentRequest;
    const params = yield* HttpRouter.params;
    const response = yield* attemptSync(() => handle(request, params));
    return HttpServerResponse.raw(response, { status: response.status });
  });
}
