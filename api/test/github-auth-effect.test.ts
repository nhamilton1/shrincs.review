import { expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Latch } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { allAudit } from "../src/audit.ts";
import {
  devicePollEffect,
  deviceStartEffect,
  recheckTierEffect,
  signInEffect,
  type AuthCancellation,
} from "../src/auth.ts";
import {
  HttpGitHubClient,
  type DeviceFlowPoll,
  type DeviceFlowStart,
  type GitHubClient,
  type ReadCredential,
  type Viewer,
} from "../src/github.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

const CALLBACK = "https://example.test/callback";
const FROM = new Date("2025-12-01T00:00:00Z");
const TO = new Date("2026-12-01T00:00:00Z");
const DEVICE_REPLY: DeviceFlowStart = {
  device_code: "dc_secret_code_999",
  user_code: "WXYZ-5678",
  verification_uri: "https://github.com/login/device",
  interval: 5,
  expires_in: 900,
};

function graphqlViewerReply(id = 42, login = "alice") {
  return {
    data: {
      u: {
        databaseId: id,
        login,
        createdAt: "2020-01-01T00:00:00Z",
        contributionsCollection: {
          contributionCalendar: {
            weeks: [{ contributionDays: [{ date: "2026-10-01", contributionCount: 4 }] }],
          },
        },
      },
    },
  };
}

function makeMockGitHub(
  replies: unknown[],
  opts: { credential?: ReadCredential | null; timeoutMs?: number; shutdownSignal?: AbortSignal } = {},
) {
  const requests: { url: string; method?: string; headers: Record<string, string>; body: unknown }[] = [];
  const client = new HttpGitHubClient("client-id", "top-secret-client-secret", CALLBACK, opts.credential ?? null, {
    timeoutMs: opts.timeoutMs,
    shutdownSignal: opts.shutdownSignal,
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        headers: Object.fromEntries(new Headers(init?.headers)),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json(replies.shift());
    },
  });
  return { client, requests };
}

it.effect("native *Effect methods execute directly with isolated per-client Fetch and no trace headers", () =>
  Effect.gen(function* () {
    const a = makeMockGitHub(
      [DEVICE_REPLY, { access_token: "tok_device" }, { access_token: "tok_web" }, graphqlViewerReply(42, "alice")],
      { credential: "app_tok_a" },
    );
    const b = makeMockGitHub([graphqlViewerReply(77, "bob")], { credential: "app_tok_b" });

    const [start, poll, exchanged, viewerA, userB] = yield* Effect.all([
      a.client.startDeviceFlowEffect(),
      a.client.pollDeviceFlowEffect(DEVICE_REPLY.device_code),
      a.client.exchangeWebCodeEffect("web_code"),
      a.client.fetchViewerEffect("tok_device", FROM, TO),
      b.client.fetchUserEffect("bob", FROM, TO),
    ]);

    expect(start).toEqual(DEVICE_REPLY);
    expect(poll).toEqual({ status: "ok", token: "tok_device" });
    expect(exchanged).toEqual({ token: "tok_web" });
    expect(viewerA).toMatchObject({ databaseId: 42, login: "alice", contributionsByMonth: { "2026-10": 4 } });
    expect(userB).toMatchObject({ databaseId: 77, login: "bob", contributionsByMonth: { "2026-10": 4 } });

    for (const req of [...a.requests, ...b.requests]) {
      expect(req.headers).not.toHaveProperty("traceparent");
      expect(req.headers).not.toHaveProperty("b3");
    }
    expect(b.requests).toHaveLength(1);
    expect(b.requests[0]?.headers.authorization).toBe("bearer app_tok_b");
  }),
);

it.effect("native fiber interruption aborts in-flight fetch and credential reads cleanly", () =>
  Effect.gen(function* () {
    const fetchEntered = Latch.makeUnsafe();
    let fetchSignal: AbortSignal | null | undefined;
    const fetchClient = new HttpGitHubClient("id", "sec", CALLBACK, null, {
      fetch: (_url, init) => {
        fetchSignal = init?.signal;
        fetchEntered.openUnsafe();
        return new Promise<Response>(() => {});
      },
    });

    const fetchFiber = yield* Effect.forkScoped(fetchClient.startDeviceFlowEffect());
    yield* fetchEntered.await;
    expect(fetchSignal?.aborted).toBe(false);
    yield* Fiber.interrupt(fetchFiber);
    const fetchExit = yield* Fiber.await(fetchFiber);
    expect(Exit.isFailure(fetchExit) && Cause.hasInterrupts(fetchExit.cause)).toBe(true);
    expect(fetchSignal?.aborted).toBe(true);

    const credEntered = Latch.makeUnsafe();
    let credSignal: AbortSignal | undefined;
    const credFetch = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const credClient = new HttpGitHubClient(
      "id",
      "sec",
      CALLBACK,
      (signal) => {
        credSignal = signal;
        credEntered.openUnsafe();
        return new Promise<string>(() => {});
      },
      { fetch: credFetch },
    );

    const credFiber = yield* Effect.forkScoped(credClient.fetchUserEffect("alice", FROM, TO));
    yield* credEntered.await;
    expect(credSignal?.aborted).toBe(false);
    yield* Fiber.interrupt(credFiber);
    const credExit = yield* Fiber.await(credFiber);
    expect(Exit.isFailure(credExit) && Cause.hasInterrupts(credExit.cause)).toBe(true);
    expect(credSignal?.aborted).toBe(true);
    expect(credFetch).not.toHaveBeenCalled();
  }),
);

it.effect("TestClock drives native timeouts for dispatch, stalled body, and credential lookup", () =>
  Effect.gen(function* () {
    // 1. Stalled dispatch timeout
    let dispatchSignal: AbortSignal | null | undefined;
    const dispatchClient = new HttpGitHubClient("id", "sec", CALLBACK, null, {
      timeoutMs: 250,
      fetch: (_url, init) => {
        dispatchSignal = init?.signal;
        return new Promise<Response>(() => {});
      },
    });
    const dispatchFiber = yield* Effect.forkScoped(Effect.flip(dispatchClient.startDeviceFlowEffect()));
    yield* TestClock.adjust("249 millis");
    expect(dispatchFiber.pollUnsafe()).toBeUndefined();
    expect(dispatchSignal?.aborted).toBe(false);
    yield* TestClock.adjust("1 millis");
    const dispatchErr = yield* Fiber.join(dispatchFiber);
    expect(dispatchErr).toBeInstanceOf(ApiError);
    expect(dispatchErr).toMatchObject({ category: "unavailable", reason: "github-device-start-timeout", httpStatus: 503 });
    expect(dispatchSignal?.aborted).toBe(true);

    // 2. Stalled response body timeout
    let bodySignal: AbortSignal | null | undefined;
    const stalledBody = new Response(new ReadableStream());
    const bodyClient = new HttpGitHubClient("id", "sec", CALLBACK, null, {
      timeoutMs: 200,
      fetch: async (_url, init) => {
        bodySignal = init?.signal;
        return stalledBody;
      },
    });
    const bodyFiber = yield* Effect.forkScoped(Effect.flip(bodyClient.pollDeviceFlowEffect("dc")));
    yield* TestClock.adjust("199 millis");
    expect(bodyFiber.pollUnsafe()).toBeUndefined();
    expect(bodySignal?.aborted).toBe(false);
    yield* TestClock.adjust("1 millis");
    const bodyErr = yield* Fiber.join(bodyFiber);
    expect(bodyErr).toMatchObject({ category: "unavailable", reason: "github-device-poll-timeout", httpStatus: 503 });
    expect(bodySignal?.aborted).toBe(true);

    // 3. Stalled broker credential lookup timeout
    let credSignal: AbortSignal | undefined;
    const credClient = new HttpGitHubClient(
      "id",
      "sec",
      CALLBACK,
      (signal) => {
        credSignal = signal;
        return new Promise<string>(() => {});
      },
      { timeoutMs: 150, fetch: vi.fn<typeof fetch>() },
    );
    const credFiber = yield* Effect.forkScoped(Effect.flip(credClient.fetchUserEffect("alice", FROM, TO)));
    yield* TestClock.adjust("149 millis");
    expect(credFiber.pollUnsafe()).toBeUndefined();
    expect(credSignal?.aborted).toBe(false);
    yield* TestClock.adjust("1 millis");
    const credErr = yield* Fiber.join(credFiber);
    expect(credErr).toMatchObject({ category: "unavailable", reason: "github-app-credential-unavailable", httpStatus: 503 });
    expect(credSignal?.aborted).toBe(true);
  }),
);

it.effect("shutdownSignal abort maps to ApiError(unavailable, request-aborted) before and during native *Effect calls", () =>
  Effect.gen(function* () {
    // Pre-aborted shutdownSignal skips transport entirely.
    const preAborted = new AbortController();
    preAborted.abort();
    const skippedFetch = vi.fn<typeof fetch>();
    const preClient = new HttpGitHubClient("id", "sec", CALLBACK, "tok", {
      fetch: skippedFetch,
      shutdownSignal: preAborted.signal,
    });
    const preErr = yield* Effect.flip(preClient.startDeviceFlowEffect());
    expect(preErr).toBeInstanceOf(ApiError);
    expect(preErr).toMatchObject({ category: "unavailable", reason: "request-aborted", httpStatus: 503 });
    expect(skippedFetch).not.toHaveBeenCalled();

    // Mid-flight shutdownSignal aborts even when fetch ignores its AbortSignal.
    const shutdown = new AbortController();
    const entered = Latch.makeUnsafe();
    let transportSignal: AbortSignal | null | undefined;
    const midClient = new HttpGitHubClient("id", "sec", CALLBACK, "tok", {
      shutdownSignal: shutdown.signal,
      fetch: (_url, init) => {
        transportSignal = init?.signal;
        entered.openUnsafe();
        return new Promise<Response>(() => {});
      },
    });
    const fiber = yield* Effect.forkScoped(Effect.flip(midClient.exchangeWebCodeEffect("code")));
    yield* entered.await;
    expect(transportSignal?.aborted).toBe(false);
    shutdown.abort();
    const midErr = yield* Fiber.join(fiber);
    expect(midErr).toBeInstanceOf(ApiError);
    expect(midErr).toMatchObject({ category: "unavailable", reason: "request-aborted", httpStatus: 503 });
    expect(transportSignal?.aborted).toBe(true);
  }),
);

it.effect("auth.ts calls native *Effect methods directly on HttpGitHubClient without Promise round-trips", () =>
  Effect.gen(function* () {
    const env = makeEnv();
    const { client } = makeMockGitHub(
      [
        DEVICE_REPLY,
        { access_token: "gho_direct_token" },
        graphqlViewerReply(201, "native-user"),
        graphqlViewerReply(201, "native-user"),
      ],
      { credential: "ghs_app_read" },
    );
    env.ctx.github = client;

    const startEffectSpy = vi.spyOn(client, "startDeviceFlowEffect");
    const pollEffectSpy = vi.spyOn(client, "pollDeviceFlowEffect");
    const viewerEffectSpy = vi.spyOn(client, "fetchViewerEffect");
    const userEffectSpy = vi.spyOn(client, "fetchUserEffect");

    const started = yield* deviceStartEffect(env.ctx, "req-start");
    expect(started.user_code).toBe(DEVICE_REPLY.user_code);
    expect(startEffectSpy).toHaveBeenCalledOnce();

    const polled = yield* devicePollEffect(env.ctx, started.poll_token, "req-poll");
    expect(polled.status).toBe(200);
    expect(polled.body).toMatchObject({ status: "ok", person: { id: 201, login: "native-user" } });
    expect(pollEffectSpy).toHaveBeenCalledOnce();
    expect(viewerEffectSpy).toHaveBeenCalledOnce();

    const rechecked = yield* recheckTierEffect(env.ctx, 201, "req-recheck");
    expect(rechecked).toMatchObject({ changed: false, tier: "T1" });
    expect(userEffectSpy).toHaveBeenCalledOnce();
  }),
);

for (const flow of ["device-start", "device-poll", "browser", "recheck"] as const) {
  it.effect(`forced shutdown fences late HttpGitHubClient ${flow} results before any SQLite write`, () =>
    Effect.gen(function* () {
      const env = makeEnv();
      if (flow === "recheck") {
        yield* Effect.promise(() => env.signIn(305, "fenced", { ageDays: 10 }));
      }
      const entered = Latch.makeUnsafe();
      const release = Latch.makeUnsafe();
      const fetchCalls = { count: 0 };
      const client = new HttpGitHubClient("id", "sec", CALLBACK, "ghs_app", {
        fetch: async (url) => {
          fetchCalls.count++;
          const target = String(url);
          if (flow === "device-poll" && target.includes("/login/device/code")) {
            return Response.json(DEVICE_REPLY);
          }
          entered.openUnsafe();
          await Effect.runPromise(release.await);
          if (target.includes("/login/device/code")) return Response.json(DEVICE_REPLY);
          if (target.includes("/login/oauth/access_token")) return Response.json({ access_token: "gho_late" });
          return Response.json(graphqlViewerReply(305, "fenced"));
        },
      });
      env.ctx.github = client;

      const device = flow === "device-poll" ? yield* deviceStartEffect(env.ctx, "start") : undefined;
      const shutdown = new AbortController();
      const cancellation: AuthCancellation = { signal: new AbortController().signal, shutdown: shutdown.signal };
      const snapshot = () => ({
        audit: allAudit(env.ctx.db),
        flows: env.ctx.db.prepare("SELECT poll_hash, done FROM device_flows").all(),
        sessions: env.ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get(),
        people: env.ctx.db.prepare("SELECT id, tier FROM people").all(),
        quota: env.ctx.db.prepare("SELECT key FROM meta WHERE key LIKE 'recheck:%'").all(),
      });
      const before = snapshot();

      const work: Effect.Effect<unknown, ApiError> =
        flow === "device-start"
          ? deviceStartEffect(env.ctx, "start", cancellation)
          : flow === "device-poll"
            ? devicePollEffect(env.ctx, device!.poll_token, "poll", cancellation)
            : flow === "browser"
              ? signInEffect(env.ctx, "gho_browser", "browser", "cb", undefined, cancellation)
              : recheckTierEffect(env.ctx, 305, "recheck", cancellation);

      const fiber = yield* Effect.forkScoped(Effect.flip(work));
      yield* entered.await;
      shutdown.abort();
      const error = yield* Fiber.join(fiber);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ category: "unavailable", reason: "request-aborted", httpStatus: 503 });

      yield* release.open;
      yield* TestClock.adjust("1 second");
      expect(snapshot()).toEqual(before);
    }),
  );
}

it.effect("client disconnect during native devicePollEffect still completes and preserves one replay", () =>
  Effect.gen(function* () {
    const env = makeEnv();
    const entered = Latch.makeUnsafe();
    const release = Latch.makeUnsafe();
    let pollCalls = 0;
    const client = new HttpGitHubClient("id", "sec", CALLBACK, "ghs_app", {
      fetch: async (url) => {
        const target = String(url);
        if (target.includes("/login/device/code")) return Response.json(DEVICE_REPLY);
        if (target.includes("/login/oauth/access_token")) {
          pollCalls++;
          entered.openUnsafe();
          await Effect.runPromise(release.await);
          return Response.json({ access_token: "gho_replay_ok" });
        }
        return Response.json(graphqlViewerReply(404, "disconnect-ok"));
      },
    });
    env.ctx.github = client;

    const { poll_token } = yield* deviceStartEffect(env.ctx, "start");
    const clientAbort = new AbortController();
    const cancellation: AuthCancellation = { signal: clientAbort.signal, shutdown: new AbortController().signal };
    const fiber = yield* Effect.forkScoped(devicePollEffect(env.ctx, poll_token, "poll", cancellation));
    yield* entered.await;
    clientAbort.abort();
    yield* release.open;
    const first = yield* Fiber.join(fiber);
    expect(first.body).toMatchObject({ status: "ok", person: { id: 404, login: "disconnect-ok" } });
    const replay = yield* devicePollEffect(env.ctx, poll_token, "retry");
    expect(replay).toEqual(first);
    expect(pollCalls).toBe(1);
  }),
);

it.effect("zero token, client secret, or payload leakage in errors or console output", () =>
  Effect.gen(function* () {
    const secrets = [
      "client_secret_DO_NOT_LEAK",
      "device_code_DO_NOT_LEAK",
      "user_token_DO_NOT_LEAK",
      "app_token_DO_NOT_LEAK",
      "raw_payload_DO_NOT_LEAK",
    ];
    const checkRedacted = (err: ApiError) => {
      expect(err).toBeInstanceOf(ApiError);
      expect(err).not.toHaveProperty("cause");
      const serialized = JSON.stringify({ message: err.message, reason: err.reason, json: err.toJSON(), stack: err.stack });
      for (const secret of secrets) {
        expect(serialized).not.toContain(secret);
      }
    };

    // 1. Network error containing secrets
    const netClient = new HttpGitHubClient("id", secrets[0]!, CALLBACK, async () => {
      throw new Error(`broker failed for ${secrets[3]}`);
    }, {
      fetch: async () => {
        throw new Error(`network failed with ${secrets[0]} ${secrets[1]} ${secrets[2]}`);
      },
    });
    checkRedacted(yield* Effect.flip(netClient.startDeviceFlowEffect()));
    checkRedacted(yield* Effect.flip(netClient.pollDeviceFlowEffect(secrets[1]!)));
    checkRedacted(yield* Effect.flip(netClient.exchangeWebCodeEffect("web_code")));
    checkRedacted(yield* Effect.flip(netClient.fetchViewerEffect(secrets[2]!, FROM, TO)));
    checkRedacted(yield* Effect.flip(netClient.fetchUserEffect("alice", FROM, TO)));

    // 2. Malformed JSON / GraphQL error payloads containing secrets
    const badJsonClient = new HttpGitHubClient("id", secrets[0]!, CALLBACK, secrets[3]!, {
      fetch: async () => Response.json({ access_token: [secrets[4]], errors: [{ message: secrets[4] }] }),
    });
    checkRedacted(yield* Effect.flip(badJsonClient.exchangeWebCodeEffect("code")));
    checkRedacted(yield* Effect.flip(badJsonClient.fetchViewerEffect(secrets[2]!, FROM, TO)));

    // 3. Non-2xx status
    const http502Client = new HttpGitHubClient("id", secrets[0]!, CALLBACK, secrets[3]!, {
      fetch: async () => new Response(`upstream error ${secrets[4]}`, { status: 502 }),
    });
    const err502 = yield* Effect.flip(http502Client.fetchViewerEffect(secrets[2]!, FROM, TO));
    expect(err502).toMatchObject({ category: "unavailable", reason: "github-graphql-502", httpStatus: 503 });
    checkRedacted(err502);

    expect(yield* TestConsole.logLines).toEqual([]);
    expect(yield* TestConsole.errorLines).toEqual([]);
  }),
);

it.effect("Promise-only GitHubClient fakes and spied HttpGitHubClient Promise methods remain fully compatible", () =>
  Effect.gen(function* () {
    const env = makeEnv();
    const viewer: Viewer = {
      databaseId: 505,
      login: "promise-only",
      createdAt: "2020-01-01T00:00:00Z",
      contributionsByMonth: { "2026-10": 6 },
    };
    const calls: string[] = [];
    const promiseOnlyFake: GitHubClient = {
      async startDeviceFlow(): Promise<DeviceFlowStart> {
        calls.push("start");
        return DEVICE_REPLY;
      },
      async pollDeviceFlow(): Promise<DeviceFlowPoll> {
        calls.push("poll");
        return { status: "ok", token: "gho_promise_only" };
      },
      webAuthorizeUrl: (state) => `https://github.com/login/oauth/authorize?state=${state}`,
      async exchangeWebCode() {
        return { token: "gho_promise_only" };
      },
      async fetchViewer(): Promise<Viewer> {
        calls.push("viewer");
        return viewer;
      },
      async fetchUser(): Promise<Viewer> {
        calls.push("user");
        return viewer;
      },
    };
    env.ctx.github = promiseOnlyFake;

    const started = yield* deviceStartEffect(env.ctx, "p-start");
    const polled = yield* devicePollEffect(env.ctx, started.poll_token, "p-poll");
    const rechecked = yield* recheckTierEffect(env.ctx, 505, "p-recheck");
    expect(polled.body).toMatchObject({ status: "ok", person: { id: 505, login: "promise-only" } });
    expect(rechecked).toMatchObject({ changed: false, tier: "T1" });
    expect(calls).toEqual(["start", "poll", "viewer", "user"]);

    // Spying on HttpGitHubClient.prototype.startDeviceFlow (legacy test pattern) still intercepts deviceStartEffect.
    const spyClient = new HttpGitHubClient("id", "sec", CALLBACK, null, { fetch: vi.fn<typeof fetch>() });
    const spy = vi.spyOn(spyClient, "startDeviceFlow").mockResolvedValueOnce(DEVICE_REPLY);
    env.ctx.github = spyClient;
    const spiedStart = yield* deviceStartEffect(env.ctx, "spy-start");
    expect(spiedStart.user_code).toBe(DEVICE_REPLY.user_code);
    expect(spy).toHaveBeenCalledOnce();
  }),
);
