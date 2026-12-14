import * as Effect from "effect/Effect";
import type { FetchLike, Sleep } from "./ports.ts";

/** Keep port exceptions distinct from HTTP statuses until the Promise boundary. */
export class HttpPortFailure {
  readonly _tag = "Lambda.HttpPortFailure";
  constructor(readonly phase: "fetch" | "body" | "token" | "sleep" | "decode", readonly cause: unknown) {}
}

/** Only the local HTTP attempt deadline, never a timeout reported by a port. */
export class HttpAttemptTimeout extends HttpPortFailure {
  constructor() {
    super("fetch", new DOMException("HTTP request timed out", "TimeoutError"));
  }
}

/** Preserve original exceptions (including identity) for existing Promise consumers. */
export function runHttpClient<A, E>(program: Effect.Effect<A, E>) {
  return Effect.runPromise(Effect.mapError(program, (e) => e instanceof HttpPortFailure ? e.cause : e));
}

/** Use the injected delay for deterministic retries; production sleeps are interruptible. */
export function retryDelay(ms: number, sleep?: Sleep) {
  return sleep
    ? Effect.tryPromise({ try: () => sleep(ms), catch: (e) => new HttpPortFailure("sleep", e) })
    : Effect.sleep(ms);
}

/**
 * One deadline covers headers and body. Keep FetchLike for the production undici
 * proxy. Only an explicitly transferred stream outlives the attempt; its native
 * timeout stays attached while the caller reads it.
 */
export function httpAttempt(fetchFn: FetchLike, url: string, init: RequestInit, timeoutMs: number, options: {
  transfer?: (res: Response) => boolean;
  onHeaders?: (res: Response) => void;
} = {}) {
  return Effect.gen(function* () {
    const controller = new AbortController();
    const signal = options.transfer ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) : controller.signal;
    let body: Response["body"] = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let complete = false;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (complete) return;
      controller.abort();
      // A headers/transfer hook can fail before we acquire a reader. Injected
      // streams need not observe the signal, so cancel whichever handle we own.
      void (reader ?? body)?.cancel().catch(() => {});
    }));
    const res = yield* Effect.tryPromise({
      try: async () => {
        const response = await fetchFn(url, { ...init, signal });
        body = response.body;
        // The deadline may have closed the scope while a port ignored abort.
        if (controller.signal.aborted) void body?.cancel().catch(() => {});
        return response;
      },
      catch: (e) => new HttpPortFailure("fetch", e),
    });
    options.onHeaders?.(res);
    const text = !res.body || options.transfer?.(res) ? "" : yield* Effect.tryPromise({
      try: async () => {
        const stream = res.body!.getReader();
        reader = stream;
        const decoder = new TextDecoder();
        let result = "";
        try {
          for (;;) {
            const chunk = await stream.read();
            if (chunk.done) return result + decoder.decode();
            result += decoder.decode(chunk.value, { stream: true });
          }
        } finally {
          stream.releaseLock();
        }
      },
      catch: (e) => new HttpPortFailure("body", e),
    });
    complete = true;
    return { res, text };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(new HttpAttemptTimeout()),
    }),
  );
}
