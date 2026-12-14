import { describe, expect, it, vi } from "vitest";
import { devicePoll, deviceStart } from "../src/auth.ts";
import { get } from "../src/db.ts";
import { HttpGitHubClient, type ReadCredential } from "../src/github.ts";
import { GitHubContentFetcher } from "../src/contentsync.ts";
import { brokerReadToken, type Invoker } from "../src/issuefiler.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

const callback = "https://example.test/callback";
const from = new Date("2025-12-01T00:00:00Z");
const to = new Date("2026-12-01T00:00:00Z");
const identity = { databaseId: 42, login: "Alice", createdAt: "2020-01-01T00:00:00Z" };
const device = {
  device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900,
};

function github(replies: unknown[], credential: ReadCredential | null = null) {
  const requests: { url: string; method?: string; headers: Record<string, string>; body: unknown }[] = [];
  const client = new HttpGitHubClient("id", "secret", callback, credential, {
    fetch: async (url, init) => {
      requests.push({
        url: String(url), method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json(replies.shift());
    },
  });
  return { client, requests };
}

describe("HttpGitHubClient", () => {
  it("a timed-out lookup leaves a shared broker read alive until the last content caller cancels", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const invoke = vi.fn<Invoker["invoke"]>(() => new Promise(() => {}));
    const credential = brokerReadToken({ invoke }, "broker");
    const client = new HttpGitHubClient("id", "secret", callback, credential, { timeoutMs: 100 });
    const content = new GitHubContentFetcher("owner/repo", credential, 200);
    const lookup = expect(client.fetchUser("alice", from, to)).rejects.toMatchObject({ reason: "github-app-credential-unavailable" });
    const poll = expect(content.latest()).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await lookup;
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[2]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await poll;
    expect(invoke.mock.calls[0]?.[2]?.aborted).toBe(true);
  });
  it("sends the client secret only on web exchange, with no trace headers or extra scopes", async () => {
    const { client, requests } = github([device, { access_token: "user" }, { access_token: "web" }]);
    expect(Object.fromEntries(new URL(client.webAuthorizeUrl("a&b")).searchParams)).toEqual({
      client_id: "id", redirect_uri: callback, state: "a&b",
    });
    expect(await client.startDeviceFlow()).toEqual(device);
    expect(await client.pollDeviceFlow(device.device_code)).toEqual({ status: "ok", token: "user" });
    expect(await client.exchangeWebCode("code")).toEqual({ token: "web" });
    const headers = { accept: "application/json", "content-type": "application/json" };
    const tokenUrl = "https://github.com/login/oauth/access_token";
    expect(requests).toEqual([
      { url: "https://github.com/login/device/code", method: "POST", headers, body: { client_id: "id" } },
      { url: tokenUrl, method: "POST", headers, body: {
        client_id: "id", device_code: "dc", grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      } },
      { url: tokenUrl, method: "POST", headers, body: {
        client_id: "id", client_secret: "secret", code: "code", redirect_uri: callback,
      } },
    ]);
  });

  it("keeps OAuth denials, expiry and polling instructions distinct from transport failures", async () => {
    const { client } = github([
      { error: "authorization_pending" }, { error: "slow_down" }, { error: "slow_down", interval: 15 },
      { error: "access_denied" }, { error: "expired_token" }, { error: "incorrect_device_code" }, { error: "bad_verification_code" },
      { error: "bad_verification_code" }, { error: "incorrect_client_credentials" }, { error: "redirect_uri_mismatch" }, { error: "access_denied" },
    ]);
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "pending" });
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "slow_down", interval: 10 });
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "slow_down", interval: 15 });
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "denied" });
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "expired" });
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "expired" });
    expect(await client.pollDeviceFlow("dc")).toEqual({ status: "expired" });
    expect(await client.exchangeWebCode("bad")).toBeNull();
    expect(await client.exchangeWebCode("bad")).toBeNull();
    expect(await client.exchangeWebCode("bad")).toBeNull();
    expect(await client.exchangeWebCode("bad")).toBeNull();
  });

  it.for(["temporarily_unavailable", "server_error", "upstream_error"])(
    "maps transient or unrecognized OAuth error %s to retryable 503 instead of expiry",
    async (errorCode) => {
      const { client } = github([{ error: errorCode }, { error: errorCode }]);
      await expect(client.pollDeviceFlow("dc")).rejects.toMatchObject({
        category: "unavailable", reason: "github-device-poll-unavailable", httpStatus: 503,
      });
      await expect(client.exchangeWebCode("code")).rejects.toMatchObject({
        category: "unavailable", reason: "github-oauth-exchange-unavailable", httpStatus: 503,
      });
    },
  );

  it("returns 503 and preserves the poll token across transient/unknown OAuth errors in createApp", async ({ onTestFinished }) => {
    const { client } = github([
      device,
      { error: "temporarily_unavailable" },
      { error: "server_error" },
      { error: "upstream_error" },
      { error: "authorization_pending" },
      { error: "expired_token" },
    ]);
    const env = makeEnv();
    env.ctx.github = client;
    onTestFinished(async () => {
      await env.app.dispose();
      env.ctx.db.close();
    });
    const startRes = await env.req("POST", "/api/v1/auth/device/start", { body: {}, key: null });
    expect(startRes.status).toBe(200);
    const { poll_token } = (await startRes.json()) as { poll_token: string };

    for (let i = 0; i < 3; i++) {
      const res = await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token }, key: null });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "unavailable", reason: "github-device-poll-unavailable" });
      const row = get<{ done: number; device_code: string }>(env.ctx.db, "SELECT done, device_code FROM device_flows");
      expect(row).toEqual({ done: 0, device_code: device.device_code });
    }

    const pending = await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token }, key: null });
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ status: "pending", interval: 5 });

    const expired = await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token }, key: null });
    expect(expired.status).toBe(200);
    expect(await expired.json()).toEqual({ status: "expired" });
    expect(get<{ done: number; device_code: string }>(env.ctx.db, "SELECT done, device_code FROM device_flows")).toEqual({ done: 1, device_code: "" });
  });

  it("uses the viewer credential only for sign-in and a fresh broker credential for each public lookup", async () => {
    const weeks = [
      { contributionDays: [{ date: "2026-09-30", contributionCount: 0 }, { date: "2026-10-01", contributionCount: 2 }] },
      { contributionDays: [{ date: "2026-10-15", contributionCount: 3 }] },
    ];
    const reply = { data: { u: { ...identity, contributionsCollection: { contributionCalendar: { weeks } } } } };
    let issued = 0;
    const { client, requests } = github([reply, reply, reply], async () => `app-${++issued}`);
    const viewer = { ...identity, contributionsByMonth: { "2026-10": 5 } };
    expect(await client.fetchViewer("user", from, to)).toEqual(viewer);
    expect(await client.fetchUser("alice", from, to)).toEqual(viewer);
    expect(await client.fetchUser("alice", from, to)).toEqual(viewer);
    const dates = { from: from.toISOString(), to: to.toISOString() };
    expect(requests).toEqual(["user", "app-1", "app-2"].map((token, index) => ({
      url: "https://api.github.com/graphql", method: "POST",
      headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
      body: {
        query: expect.stringContaining(index ? "u: user(login: $login)" : "u: viewer"),
        variables: index ? { ...dates, login: "alice" } : dates,
      },
    })));
  });

  it("prioritizes GraphQL errors over partial data and never interprets viewer NOT_FOUND as a missing login", async () => {
    const reply = { errors: [{ type: "NOT_FOUND" }], data: { u: { login: "partial" } } };
    const { client } = github([reply, reply], "app");
    await expect(client.fetchViewer("user", from, to)).rejects.toMatchObject({ reason: "github-graphql-errors", httpStatus: 503 });
    await expect(client.fetchUser("alice", from, to)).rejects.toMatchObject({ reason: "login-not-found", httpStatus: 400 });
  });

  it("rejects invalid device and token fields without exposing decoder inputs", async () => {
    const { client } = github([{ ...device, interval: "5" }, { error: "slow_down", interval: "15" }, { access_token: ["private"] }]);
    await expect(client.startDeviceFlow()).rejects.toMatchObject({ reason: "github-device-start-invalid-json" });
    await expect(client.pollDeviceFlow("dc")).rejects.toMatchObject({ reason: "github-device-poll-invalid-json" });
    const exchange = client.exchangeWebCode("code");
    await expect(exchange).rejects.toBeInstanceOf(ApiError);
    await expect(exchange).rejects.toMatchObject({ message: "unavailable: github-oauth-exchange-invalid-json" });
    await expect(exchange).rejects.not.toHaveProperty("cause");
  });

  it("keeps the same poll token usable after malformed, transient and unknown GitHub errors", async ({ onTestFinished }) => {
    const env = makeEnv();
    onTestFinished(async () => {
      await env.app.dispose();
      env.ctx.db.close();
    });
    const failures = [{}, ...["temporarily_unavailable", "server_error", "upstream_error"].map((error) => ({ error }))];
    const { client } = github([device, ...failures, { error: "authorization_pending" }, { error: "incorrect_device_code" }]);
    const ctx = { ...env.ctx, github: client };
    const poll = String((await deviceStart(ctx, "start")).poll_token);
    for (const failure of failures) {
      await expect(devicePoll(ctx, poll, "first")).rejects.toMatchObject({
        reason: "error" in failure ? "github-device-poll-unavailable" : "github-device-poll-invalid-json", httpStatus: 503,
      });
      await expect(github([failure]).client.exchangeWebCode("code")).rejects.toMatchObject({ httpStatus: 503 });
    }
    expect((await devicePoll(ctx, poll, "retry")).body).toEqual({ status: "pending", interval: 5 });
    expect((await devicePoll(ctx, poll, "expired")).body).toEqual({ status: "expired" });
    await expect(devicePoll(ctx, poll, "spent")).rejects.toMatchObject({ reason: "poll-token-already-exchanged" });
  });

  it.for(["broker", "oauth"])("interrupts stalled %s I/O even if the transport ignores abort", async (stage) => {
    const controller = new AbortController();
    let transport: AbortSignal | null | undefined;
    function stall<A>(signal?: AbortSignal | null): Promise<A> {
      transport = signal;
      queueMicrotask(() => controller.abort());
      return new Promise(() => {});
    }
    const fetch = vi.fn<typeof globalThis.fetch>((_, init) => stall<Response>(init?.signal));
    const client = new HttpGitHubClient("id", "secret", callback, (signal) => stall<string>(signal), { fetch });
    const request = stage === "broker" ? client.fetchUser("alice", from, to, controller.signal)
      : client.exchangeWebCode("code", controller.signal);
    await expect(request).rejects.toMatchObject({ httpStatus: 503, reason: "request-aborted" });
    expect(transport?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(stage === "broker" ? 0 : 1);
  });

  it.for([[], {}, { access_token: "" }, { error: " " }, { access_token: "user", error: "access_denied" }])(
    "rejects malformed OAuth replies: %j", async (reply) => {
      const { client } = github([reply, reply]);
      await expect(client.pollDeviceFlow("dc")).rejects.toMatchObject({ reason: "github-device-poll-invalid-json" });
      await expect(client.exchangeWebCode("code")).rejects.toMatchObject({ reason: "github-oauth-exchange-invalid-json" });
    },
  );

  it.each([
    { databaseId: "42" }, { databaseId: 42.5 }, { login: null }, { createdAt: "invalid" },
    { contributionsCollection: { contributionCalendar: { weeks: [
      { contributionDays: [{ date: "2026-10-01", contributionCount: "3" }] },
    ] } } },
  ])("rejects malformed GraphQL fields: %j", async (fields) => {
    const u = { ...identity, contributionsCollection: { contributionCalendar: { weeks: [] } }, ...fields };
    const { client } = github([{ data: { u } }]);
    await expect(client.fetchViewer("user", from, to)).rejects.toMatchObject({ reason: "github-graphql-invalid-json", httpStatus: 503 });
  });

  it.for(["dispatch", "body"])("aborts a stalled %s at the original deadline", async (stage, { onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const response = new Response(new ReadableStream());
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>((resolve) => {
      if (stage === "body") setTimeout(() => resolve(response), 75);
    }));
    const client = new HttpGitHubClient("id", "secret", callback, null, { fetch, timeoutMs: 100 });
    const result = expect(client.startDeviceFlow()).rejects.toMatchObject({ reason: "github-device-start-timeout", httpStatus: 503 });
    await vi.advanceTimersByTimeAsync(99);
    expect(response.bodyUsed).toBe(stage === "body");
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
