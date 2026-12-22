// CloudFront adapter for Cdn (site-deployer: invalidations only).
import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Cdn } from "../ports.ts";
import { httpStatus, type SdkClient } from "./sdk.ts";

/** Closed classification of CloudFront SDK and adapter error kinds. */
export type CloudFrontErrorKind =
  | "too_many_invalidations_in_progress"
  | "batch_too_large"
  | "access_denied"
  | "invalid_request"
  | "unknown";

/** Typed CloudFront operation error carrying operation context, classified kind, and original cause. */
export class CloudFrontOperationError extends Schema.TaggedError<CloudFrontOperationError>()(
  "Lambda.CloudFrontOperationError",
  {
    operation: Schema.String,
    distributionId: Schema.String,
    kind: Schema.Literals([
      "too_many_invalidations_in_progress",
      "batch_too_large",
      "access_denied",
      "invalid_request",
      "unknown",
    ]),
    status: Schema.optionalKey(Schema.Number),
    cause: Schema.Defect(),
  },
) {}

function cloudFrontErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  for (const field of ["Code", "code", "name"] as const) {
    const value = record[field];
    if (typeof value === "string" && value.length > 0) {
      const hash = value.lastIndexOf("#");
      return hash >= 0 ? value.slice(hash + 1) : value;
    }
  }
  return undefined;
}

/** Classifies a CloudFront SDK error by error code/name and HTTP status code. */
export function classifyCloudFrontError(error: unknown): CloudFrontErrorKind {
  const status = httpStatus(error);
  const code = cloudFrontErrorCode(error);
  if (code === "TooManyInvalidationsInProgress") return "too_many_invalidations_in_progress";
  if (code === "BatchTooLarge") return "batch_too_large";
  if (code === "AccessDenied" || code === "AccessDeniedException" || status === 403) return "access_denied";
  if (code === "InvalidArgument" || code === "InconsistentQuantities") return "invalid_request";
  return "unknown";
}

function toCloudFrontOperationError(
  operation: string,
  distributionId: string,
  cause: unknown,
  kind: CloudFrontErrorKind = classifyCloudFrontError(cause),
): CloudFrontOperationError {
  const status = httpStatus(cause);
  return new CloudFrontOperationError({
    operation,
    distributionId,
    kind,
    ...(status !== undefined ? { status } : {}),
    cause,
  });
}

function sendCloudFrontCommand<A>(
  operation: string,
  distributionId: string,
  run: () => Promise<A>,
): Effect.Effect<A, CloudFrontOperationError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => toCloudFrontOperationError(operation, distributionId, cause),
  });
}

// Promise callers inspect the exact original SDK or validation errors.
function runCloudFrontPromise<A>(effect: Effect.Effect<A, CloudFrontOperationError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) => error.cause)));
}

/** Effect-first CloudFront CDN operations with typed CloudFrontOperationError failures. */
export interface CloudFrontCdnEffect {
  invalidateEffect(distributionId: string, paths: string[], callerReference?: string): Effect.Effect<string, CloudFrontOperationError>;
}

/** Builds Effect-first CloudFront CDN operations backed by the given SDK client. */
export function makeCloudFrontCdnEffect(client: SdkClient = new CloudFrontClient({})): CloudFrontCdnEffect {
  const invalidateEffect = Effect.fn("CloudFrontCdn.invalidate")(function* (
    distributionId: string,
    paths: string[],
    callerReference: string = randomUUID(),
  ) {
    if (paths.length === 0) {
      return yield* toCloudFrontOperationError(
        "CloudFrontCdn.invalidate",
        distributionId,
        new Error("cloudfront: no paths"),
        "invalid_request",
      );
    }
    for (const p of paths) {
      if (!p.startsWith("/")) {
        return yield* toCloudFrontOperationError(
          "CloudFrontCdn.invalidate",
          distributionId,
          new Error(`cloudfront: path must start with / (${JSON.stringify(p)})`),
          "invalid_request",
        );
      }
    }
    const r = yield* sendCloudFrontCommand(
      "CloudFrontCdn.invalidate",
      distributionId,
      () => client.send(new CreateInvalidationCommand({
        DistributionId: distributionId,
        InvalidationBatch: { CallerReference: callerReference, Paths: { Quantity: paths.length, Items: paths } },
      })),
    );
    return String(r.Invalidation?.Id ?? "");
  });

  return { invalidateEffect };
}

/** CloudFront adapter implementing the Cdn port with Effect-first internals and Promise compatibility. */
export class CloudFrontCdn implements Cdn, CloudFrontCdnEffect {
  private readonly ops: CloudFrontCdnEffect;

  readonly invalidateEffect: CloudFrontCdnEffect["invalidateEffect"];

  constructor(client: SdkClient = new CloudFrontClient({})) {
    this.ops = makeCloudFrontCdnEffect(client);
    this.invalidateEffect = this.ops.invalidateEffect;
  }

  invalidate(distributionId: string, paths: string[], callerReference?: string): Promise<string> {
    return runCloudFrontPromise(this.invalidateEffect(distributionId, paths, callerReference));
  }
}
