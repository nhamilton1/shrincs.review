// TokenSource backed by the caller's own broker Lambda (`BROKER_FUNCTION_NAME`, 03 §2.3 D "where keys live" step 3).
// The caller sends no scope: the broker's scope is fixed by its own configuration. The token is reused until
// 5 minutes before `expires_at` (the broker itself caches for 50 minutes).
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { FunctionInvoker, TokenSource } from "./ports.ts";

export interface BrokerToken {
  token: string;
  expires_at: string;
  permissions: Record<string, string>;
}

export class BrokerTimeoutError extends Error {
  readonly _tag = "Lambda.BrokerTimeoutError";
  constructor(
    readonly functionName: string,
    readonly timeoutMs: number,
  ) {
    super(`broker ${functionName} timed out after ${timeoutMs} ms`);
    this.name = "BrokerTimeoutError";
  }
}

export class BrokerTokenSource implements TokenSource {
  private cached: BrokerToken | undefined;
  private pending: Deferred.Deferred<Exit.Exit<BrokerToken, unknown>> | undefined;
  private generation = 0;

  constructor(
    private readonly invoker: FunctionInvoker,
    private readonly functionName: string,
    private readonly now?: () => number,
    private readonly marginMs = 5 * 60_000,
    private readonly timeoutMs?: number,
  ) {}

  private readonly fetchToken = Effect.fn("BrokerTokenSource.fetchToken")(function* (
    self: BrokerTokenSource,
    gen: number,
  ): Effect.fn.Return<BrokerToken, unknown> {
    const invoked = Effect.tryPromise({
      try: () => self.invoker.invoke<BrokerToken>(self.functionName, { action: "token" }),
      catch: (cause) => cause,
    });
    const r = self.timeoutMs !== undefined
      ? yield* invoked.pipe(
          Effect.timeoutOrElse({
            duration: self.timeoutMs,
            orElse: () => Effect.fail(new BrokerTimeoutError(self.functionName, self.timeoutMs!)),
          }),
        )
      : yield* invoked;
    if (!r || typeof r.token !== "string" || !r.token || typeof r.expires_at !== "string") {
      return yield* Effect.fail(new Error("broker: malformed token response"));
    }
    if (self.generation === gen) {
      self.cached = r;
    }
    return r;
  });

  private readonly runGet = Effect.fn("BrokerTokenSource.get")(function* (
    self: BrokerTokenSource,
  ): Effect.fn.Return<BrokerToken, unknown> {
    for (;;) {
      const nowMs = self.now ? self.now() : yield* Clock.currentTimeMillis;
      const c = self.cached;
      if (c && Date.parse(c.expires_at) - self.marginMs > nowMs) return c;

      const existing = self.pending;
      if (existing) {
        const exit = yield* Deferred.await(existing);
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          // The leader fiber was interrupted before completing; retry as a new leader.
          continue;
        }
        return yield* exit;
      }

      return yield* Effect.uninterruptibleMask((restore) => {
        const gen = self.generation;
        const inflight = Deferred.makeUnsafe<Exit.Exit<BrokerToken, unknown>>();
        self.pending = inflight;
        return restore(self.fetchToken(self, gen)).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (self.pending === inflight) self.pending = undefined;
            }).pipe(Effect.andThen(Deferred.succeed(inflight, exit))),
          ),
        );
      });
    }
  });

  private readonly runToken = Effect.fn("BrokerTokenSource.token")(function* (
    self: BrokerTokenSource,
  ): Effect.fn.Return<string, unknown> {
    return (yield* self.getEffect()).token;
  });

  /** Bearer token string (Effect). Reuses the cached token until `marginMs` before `expires_at`. */
  tokenEffect(): Effect.Effect<string, unknown> {
    return this.runToken(this);
  }

  token(): Promise<string> {
    return Effect.runPromise(this.tokenEffect());
  }

  /** Full broker answer (Effect: token, expiry, granted permissions). */
  getEffect(): Effect.Effect<BrokerToken, unknown> {
    return this.runGet(this);
  }

  /** Full broker answer (token, expiry, granted permissions). */
  get(): Promise<BrokerToken> {
    return Effect.runPromise(this.getEffect());
  }

  /** Forget the cached token (e.g. after a 401). */
  invalidate(): void {
    this.cached = undefined;
    this.pending = undefined;
    this.generation++;
  }

  /** Forget the cached token (Effect; e.g. after a 401). */
  invalidateEffect(): Effect.Effect<void> {
    return Effect.sync(() => this.invalidate());
  }
}

/** A fixed token (tests, or a JWT minted once per call inside the broker). */
export class StaticTokenSource implements TokenSource {
  constructor(private readonly value: string | (() => Promise<string>)) {}

  private readonly runToken = Effect.fn("StaticTokenSource.token")(function* (
    self: StaticTokenSource,
  ): Effect.fn.Return<string, unknown> {
    const value = self.value;
    return typeof value === "string"
      ? value
      : yield* Effect.tryPromise({ try: () => value(), catch: (cause) => cause });
  });

  tokenEffect(): Effect.Effect<string, unknown> {
    return this.runToken(this);
  }

  token(): Promise<string> {
    return Effect.runPromise(this.tokenEffect());
  }
}

/** No credentials: GitHub requests go out unauthenticated (public repository after the launch flip). */
export class AnonymousTokenSource {
  tokenEffect(): Effect.Effect<string> {
    return Effect.succeed("");
  }

  token(): Promise<string> {
    return Effect.runPromise(this.tokenEffect());
  }
}
