import { Schema } from "effect";
import { HttpApiSchema } from "effect/http-api";

const RateLimited = Schema.Struct({
  error: Schema.Literal("rate-limited"),
  reason: Schema.String,
  retry_after: Schema.Int,
}).pipe(HttpApiSchema.status(429));

/** The generated client sees the JSON error; Retry-After is the same delay in seconds. */
export const ReadRateLimited = RateLimited.pipe(HttpApiSchema.encodeToWithHeaders({
  body: RateLimited,
  headers: { "retry-after": Schema.Int },
}, {
  decode: ({ body }) => body,
  encode: (body) => ({ body, headers: { "retry-after": body.retry_after } }),
}));

/** Read failures at the outer HTTP boundary never expose the underlying defect. */
export const ReadUnavailable = Schema.Struct({
  error: Schema.Literal("unavailable"), reason: Schema.optionalKey(Schema.String),
}).pipe(HttpApiSchema.status(503));

/** Public snapshot reads can fail before the endpoint handler runs. */
export const readErrors = [ReadRateLimited, ReadUnavailable] as const;
