// Where the train's GitHub token comes from (ADR 5098): broker-train on the host, or GH_TOKEN for a local dry run.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { TrainAws } from "./aws.ts";

export class TokenError extends Schema.TaggedError<TokenError>()(
  "TrainGitHub.TokenError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export interface Interface {
  readonly token: () => Effect.Effect<Redacted.Redacted<string>, TokenError>;
  readonly invalidate: () => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/train/TokenSource",
) {}

const BrokerTokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  expires_at: Schema.NonEmptyString,
});
const decodeBrokerToken = Schema.decodeUnknownEffect(BrokerTokenResponse);

/** Tokens from broker-train, cached until 5 minutes before they expire. */
export const brokerLayer = (fn: string) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const aws = yield* TrainAws.Service;
      const cache = yield* Ref.make<Option.Option<{ readonly token: Redacted.Redacted<string>; readonly expiresAtMs: number }>>(Option.none());
      const lock = Semaphore.makeUnsafe(1);

      const token = Effect.fn("TrainGitHub.BrokerTokens.token")(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(cache);
        if (Option.isSome(cached) && cached.value.expiresAtMs - 5 * 60_000 > nowMs) {
          return cached.value.token;
        }
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const innerNow = yield* Clock.currentTimeMillis;
            const again = yield* Ref.get(cache);
            if (Option.isSome(again) && again.value.expiresAtMs - 5 * 60_000 > innerNow) {
              return again.value.token;
            }
            const raw = yield* aws.invoke<unknown>(fn, { action: "token" }).pipe(
              Effect.mapError((cause) => new TokenError({ message: "broker-train: invoke failed", cause })),
            );
            const decoded = yield* decodeBrokerToken(raw).pipe(
              Effect.mapError((cause) => new TokenError({ message: "broker-train: malformed token response", cause })),
            );
            const expiresAtMs = Date.parse(decoded.expires_at);
            const redacted = Redacted.make(decoded.token);
            yield* Ref.set(cache, Option.some({ token: redacted, expiresAtMs }));
            return redacted;
          }),
        );
      });

      const invalidate = Effect.fn("TrainGitHub.BrokerTokens.invalidate")(function* () {
        yield* Ref.set(cache, Option.none());
      });

      return Service.of({ token, invalidate });
    }),
  );

/** A fixed token (GH_TOKEN) that never needs refreshing. */
export const envLayer = (value: Redacted.Redacted<string>) =>
  Layer.succeed(
    Service,
    Service.of({
      token: () => Effect.succeed(value),
      invalidate: () => Effect.void,
    }),
  );

export * as TrainTokenSource from "./token-source.ts";
