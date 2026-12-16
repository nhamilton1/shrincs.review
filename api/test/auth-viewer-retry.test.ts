import { expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { allAudit } from "../src/audit.ts";
import { devicePollEffect, deviceStartEffect, signInEffect } from "../src/auth.ts";
import { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

for (const [label, failure] of [
  ["timeout", new ApiError("unavailable", "github-graphql-timeout")],
  ["network", new ApiError("unavailable", "github-graphql-network")],
  ["5xx", new ApiError("unavailable", "github-graphql-502")],
  ["429", new ApiError("unavailable", "github-graphql-429")],
] as const) {
  it.effect(`device sign-in retries a transient viewer ${label} failure once after the approved exchange`, () =>
    Effect.gen(function* () {
      const { ctx, gh } = makeEnv();
      const githubToken = gh.addUser(106, "retry-viewer");
      gh.next = githubToken;
      const { poll_token } = yield* deviceStartEffect(ctx, "start");
      const exchange = vi.spyOn(ctx.github, "pollDeviceFlow");
      const viewer = gh.fetchViewer.bind(gh);
      const lookup = vi.spyOn(ctx.github, "fetchViewer")
        .mockRejectedValueOnce(failure)
        .mockImplementationOnce((token) => viewer(token));
      const result = yield* devicePollEffect(ctx, poll_token, "poll");
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ status: "ok", person: { id: 106, login: "retry-viewer" } });
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup.mock.calls[0]?.[0]).toBe(githubToken);
      expect(lookup.mock.calls[1]?.[0]).toBe(githubToken);
      expect(ctx.db.prepare("SELECT done, device_code FROM device_flows").get()).toEqual({ done: 1, device_code: "" });
      expect(JSON.stringify(allAudit(ctx.db))).not.toContain(githubToken);
    }));
}

it.effect("device sign-in stops after one retry when the viewer failure is still transient", () =>
  Effect.gen(function* () {
    const { ctx, gh } = makeEnv();
    gh.next = gh.addUser(107, "still-down");
    const { poll_token } = yield* deviceStartEffect(ctx, "start");
    const exchange = vi.spyOn(ctx.github, "pollDeviceFlow");
    const lookup = vi.spyOn(ctx.github, "fetchViewer")
      .mockRejectedValueOnce(new ApiError("unavailable", "github-graphql-timeout"))
      .mockRejectedValueOnce(new ApiError("unavailable", "github-graphql-503"));
    const error = yield* Effect.flip(devicePollEffect(ctx, poll_token, "poll"));
    expect(error).toMatchObject({ category: "unavailable", reason: "github-graphql-503", httpStatus: 503 });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(ctx.db.prepare("SELECT done FROM device_flows").get()).toEqual({ done: 0 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  }));

for (const failure of [
  new ApiError("unavailable", "github-graphql-401"),
  new ApiError("unavailable", "github-graphql-errors"),
  new ApiError("unavailable", "github-graphql-empty"),
  new ApiError("unavailable", "github-graphql-invalid-json"),
  new ApiError("invalid-input", "login-not-found"),
] as const) {
  it.effect(`device sign-in does not retry permanent viewer failure ${failure.reason}`, () =>
    Effect.gen(function* () {
      const { ctx, gh } = makeEnv();
      gh.next = gh.addUser(108, "permanent");
      const { poll_token } = yield* deviceStartEffect(ctx, "start");
      const exchange = vi.spyOn(ctx.github, "pollDeviceFlow");
      const lookup = vi.spyOn(ctx.github, "fetchViewer").mockRejectedValueOnce(failure);
      const error = yield* Effect.flip(devicePollEffect(ctx, poll_token, "poll"));
      expect(error).toBe(failure);
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(ctx.db.prepare("SELECT done FROM device_flows").get()).toEqual({ done: 0 });
      expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    }));
}

it.effect("device sign-in does not retry the exchange when it fails transiently", () =>
  Effect.gen(function* () {
    const { ctx, gh } = makeEnv();
    gh.next = gh.addUser(109, "exchange-down");
    const { poll_token } = yield* deviceStartEffect(ctx, "start");
    const exchange = vi.spyOn(ctx.github, "pollDeviceFlow").mockRejectedValueOnce(new ApiError("unavailable", "github-device-poll-timeout"));
    const lookup = vi.spyOn(ctx.github, "fetchViewer");
    const error = yield* Effect.flip(devicePollEffect(ctx, poll_token, "poll"));
    expect(error).toMatchObject({ category: "unavailable", reason: "github-device-poll-timeout" });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(ctx.db.prepare("SELECT done, device_code FROM device_flows").get()).toEqual({ done: 0, device_code: expect.any(String) });
  }));

it.effect("browser sign-in does not retry a transient viewer failure outside the approved device exchange", () =>
  Effect.gen(function* () {
    const { ctx, gh } = makeEnv();
    const githubToken = gh.addUser(110, "browser");
    const lookup = vi.spyOn(ctx.github, "fetchViewer")
      .mockRejectedValueOnce(new ApiError("unavailable", "github-graphql-timeout"))
      .mockResolvedValueOnce(gh.users.get(githubToken)!);
    const error = yield* Effect.flip(signInEffect(ctx, githubToken, "browser", "callback"));
    expect(error).toMatchObject({ category: "unavailable", reason: "github-graphql-timeout" });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  }));

it.effect("shutdown during the first viewer read prevents the retry", () =>
  Effect.gen(function* () {
    const { ctx, gh } = makeEnv();
    gh.next = gh.addUser(111, "shutdown");
    const { poll_token } = yield* deviceStartEffect(ctx, "start");
    const shutdown = new AbortController();
    const exchange = vi.spyOn(ctx.github, "pollDeviceFlow");
    const lookup = vi.spyOn(ctx.github, "fetchViewer").mockImplementationOnce(async () => {
      shutdown.abort();
      throw new ApiError("unavailable", "github-graphql-timeout");
    });
    const cancellation = { signal: new AbortController().signal, shutdown: shutdown.signal };
    const error = yield* Effect.flip(devicePollEffect(ctx, poll_token, "poll", cancellation));
    expect(error).toMatchObject({ category: "unavailable", reason: "request-aborted" });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(ctx.db.prepare("SELECT done FROM device_flows").get()).toEqual({ done: 0 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  }));
