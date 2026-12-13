import { Context, Effect, Schema, SchemaIssue } from "effect";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiSchema } from "effect/http-api";
import { ApiError, notFound, randomToken } from "./util.ts";

const RateLimitedBody = Schema.Struct({
  error: Schema.Literal("rate-limited"),
  reason: Schema.String,
  retry_after: Schema.Int,
}).pipe(HttpApiSchema.status(429));

/** Shared 429 response contract carrying the Retry-After header alongside the JSON body. */
export const RateLimited = RateLimitedBody.pipe(
  HttpApiSchema.encodeToWithHeaders(
    { body: RateLimitedBody, headers: { "retry-after": Schema.Int } },
    {
      decode: ({ body }) => body,
      encode: (body) => ({ body, headers: { "retry-after": body.retry_after } }),
    },
  ),
);

/** Shared 503 response contract for internal or shutdown unavailability. */
export const Unavailable = Schema.Struct({
  error: Schema.Literal("unavailable"),
  reason: Schema.optionalKey(Schema.String),
}).pipe(HttpApiSchema.status(503));

/** Runtime boundary errors that every HttpApi endpoint can return via rate limiting or middleware. */
export const commonErrors = [RateLimited, Unavailable] as const;

/** Request metadata shared by the rate limiter, cache and authenticated handlers. */
export interface TaskRequest {
  readonly request: Request;
  readonly headers: HttpServerRequest.HttpServerRequest["headers"];
  readonly path: string;
  readonly query: URLSearchParams;
  readonly requestId: string;
}

/** Set once by the global middleware, including for unmatched routes. */
export const CurrentRequest = Context.Service<TaskRequest>("TaskApi.CurrentRequest");

const formatSchemaIssue = SchemaIssue.makeFormatterDefault();

function apiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound") return notFound("route");
  if (error instanceof Error && SchemaIssue.isIssue(error.cause)) {
    console.error(formatSchemaIssue(error.cause), error);
  } else {
    console.error(error);
  }
  return new ApiError("unavailable", "internal-error");
}

function errorResponse(error: unknown) {
  const e = apiError(error);
  return HttpServerResponse.raw(JSON.stringify(e.toJSON()), {
    status: e.httpStatus,
    contentType: "application/json",
    headers: e.retryAfter === undefined ? {} : { "Retry-After": String(e.retryAfter) },
  });
}

function responseHeaders({ request, requestId, path, query }: TaskRequest): Record<string, string> {
  const headers: Record<string, string> = { "X-Request-Id": requestId, "X-Content-Type-Options": "nosniff" };
  const privatePath = path.startsWith("/api/v1/auth") || path.startsWith("/auth") || path.startsWith("/internal")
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
  const params = yield* HttpRouter.params;
  if (Object.values(params).includes("")) return yield* Effect.fail(notFound("route"));
  return yield* next;
})).layer;

/** Apply the internal rate limit before any body read, even on a route miss. */
export function taskMiddleware(limitInternal: (request: TaskRequest) => void) {
  return HttpRouter.middleware<{ provides: TaskRequest; handles: ApiError | HttpServerError.HttpServerError }>()(
    (next) => Effect.gen(function*() {
      const incoming = yield* HttpServerRequest.HttpServerRequest;
      const request = yield* HttpServerRequest.toWeb(incoming);
      const url = new URL(request.url);
      const encoded = routingPath(url.pathname);
      const path = requestPath(url.pathname);
      const current = { request, path, headers: incoming.headers, query: url.searchParams, requestId: `req_${randomToken(9)}` };
      const route = encoded === url.pathname ? next : Effect.provideService(
        next, HttpServerRequest.HttpServerRequest, incoming.modify({ url: encoded + url.search }),
      );
      const response = yield* Effect.try({
        try: () => {
          if (path === "/internal" || path.startsWith("/internal/")) limitInternal(current);
        },
        catch: apiError,
      }).pipe(
        Effect.andThen(Effect.provideService(route, CurrentRequest, current)),
        // Catch every non-interrupt typed failure (not just ApiError/HttpServerError) so all error responses get security headers.
        Effect.catchIf(
          (_e): _e is ApiError | HttpServerError.HttpServerError => true,
          (e) => Effect.succeed(errorResponse(e)),
        ),
        Effect.catchDefect((e) => Effect.succeed(errorResponse(e))),
      );
      return HttpServerResponse.setHeaders(response, responseHeaders(current));
    }),
    { global: true },
  );
}

type Params = Readonly<Record<string, string | undefined>>;

/** Lift Web handlers without consuming a body or re-encoding MCP responses and Set-Cookie headers. */
export function taskHandler(handle: (request: TaskRequest, params: Params) => Response | Promise<Response>) {
  return Effect.gen(function*() {
    const request = yield* CurrentRequest;
    const params = yield* HttpRouter.params;
    // A disconnect cannot cancel a started Web handler. Join it through its last SQLite write.
    const response = yield* Effect.uninterruptible(
      Effect.tryPromise({ try: async () => handle(request, params), catch: apiError }),
    );
    return HttpServerResponse.raw(response, { status: response.status });
  });
}
