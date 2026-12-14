import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { allAudit } from "../src/audit.ts";
import { devicePollEffect, deviceStartEffect, recheckTierEffect, signInEffect } from "../src/auth.ts";
import type { ApiError } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

for (const flow of ["browser", "device", "recheck"] as const) {
  it.effect(`forced shutdown discards a late ${flow} lookup before any identity write`, () =>
    Effect.gen(function* () {
      const { ctx, gh, signIn } = makeEnv();
      if (flow === "recheck") yield* Effect.promise(() => signIn(102, "late", { ageDays: 10 }));
      const token = gh.addUser(102, "late");
      gh.next = token;
      const entered = Latch.makeUnsafe();
      const release = Latch.makeUnsafe();
      const viewer = gh.fetchViewer.bind(gh);
      const lateViewer = async () => {
        entered.openUnsafe();
        await Effect.runPromise(release.await);
        return viewer(token);
      };
      const lookup = vi.spyOn(gh, flow === "recheck" ? "fetchUser" : "fetchViewer");
      lookup.mockImplementationOnce(lateViewer);
      const shutdown = new AbortController();
      const cancellation = { signal: new AbortController().signal, shutdown: shutdown.signal };
      const device = flow === "device" ? yield* deviceStartEffect(ctx, "start") : undefined;
      const work: Effect.Effect<unknown, ApiError> = device
        ? devicePollEffect(ctx, device.poll_token, "poll", cancellation)
        : flow === "browser"
        ? signInEffect(ctx, token, "browser", "callback", undefined, cancellation)
        : recheckTierEffect(ctx, 102, "tier", cancellation);
      const snapshot = () => ({
        audit: allAudit(ctx.db),
        flows: ctx.db.prepare("SELECT done FROM device_flows").all(),
        sessions: ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get(),
        tiers: ctx.db.prepare("SELECT tier FROM people").all(),
        quota: ctx.db.prepare("SELECT key FROM meta WHERE key LIKE 'recheck:%'").all(),
      });
      const before = snapshot();
      const fiber = yield* Effect.forkScoped(Effect.flip(work));
      yield* entered.await;
      shutdown.abort();
      expect(yield* Fiber.join(fiber)).toMatchObject({ category: "unavailable", reason: "request-aborted" });
      lookup.mockRestore();
      yield* release.open;
      yield* TestClock.adjust("1 second");
      expect(snapshot()).toEqual(before);
      if (device) {
        vi.spyOn(gh, "pollDeviceFlow").mockResolvedValueOnce({ status: "expired" });
        expect((yield* devicePollEffect(ctx, device.poll_token, "retry")).body.status).toBe("expired");
      }
    }));
}

for (const stage of ["exchange", "viewer"] as const) {
  it.effect(`disconnect during device ${stage} leaves one replay without another exchange`, () =>
    Effect.gen(function* () {
      const { ctx, gh, req } = makeEnv();
      gh.next = gh.addUser(104, "retry");
      const { poll_token, interval } = yield* deviceStartEffect(ctx, "start");
      const entered = Latch.makeUnsafe();
      const release = Latch.makeUnsafe();
      const wait = async (signal?: AbortSignal) => {
        entered.openUnsafe();
        await Effect.runPromise(release.await);
        signal?.throwIfAborted();
      };
      const poll = gh.pollDeviceFlow.bind(gh);
      const viewer = gh.fetchViewer.bind(gh);
      const exchange = vi.spyOn(ctx.github, "pollDeviceFlow")
        .mockResolvedValue({ status: "expired" })
        .mockImplementationOnce(async (code, signal) => {
          if (stage === "exchange") await wait(signal);
          return poll(code);
        });
      vi.spyOn(ctx.github, "fetchViewer").mockImplementation(async (token, _from, _to, signal) => {
        if (stage === "viewer") await wait(signal);
        return viewer(token);
      });
      const client = new AbortController();
      const cancellation = { signal: client.signal, shutdown: new AbortController().signal };
      const fiber = yield* Effect.forkScoped(devicePollEffect(ctx, poll_token, "poll", cancellation));
      yield* entered.await;
      client.abort();
      const busy = yield* Effect.promise(async () => {
        const response = await req("POST", "/api/v1/auth/device/poll", { body: { poll_token }, key: null });
        return { status: response.status, body: await response.json() };
      }).pipe(Effect.ensuring(release.open));
      expect(busy).toEqual({ status: 200, body: { status: "pending", interval } });
      const result = yield* Fiber.join(fiber);
      expect(result.body).toMatchObject({ status: "ok", access_token: expect.any(String), refresh_token: expect.any(String) });
      const retry = devicePollEffect(ctx, poll_token, "retry");
      expect(yield* retry).toEqual(result);
      expect((yield* Effect.flip(retry)).reason).toBe("poll-token-already-exchanged");
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
    }));
}

it.effect("a disconnected device poll skips the exchange", () =>
  Effect.gen(function* () {
    const { ctx } = makeEnv();
    const { poll_token } = yield* deviceStartEffect(ctx, "start");
    const exchange = vi.spyOn(ctx.github, "pollDeviceFlow");
    const cancellation = { signal: AbortSignal.abort(), shutdown: new AbortController().signal };
    expect((yield* Effect.flip(devicePollEffect(ctx, poll_token, "poll", cancellation))).reason).toBe("request-aborted");
    expect(exchange).not.toHaveBeenCalled();
  }));

it.effect("slow_down persists for the next poll and denial consumes the code", () =>
  Effect.gen(function* () {
    const { ctx, gh } = makeEnv();
    const { poll_token } = yield* deviceStartEffect(ctx, "start");
    const poll = devicePollEffect(ctx, poll_token, "poll");
    const transport = vi.spyOn(gh, "pollDeviceFlow").mockResolvedValueOnce({ status: "slow_down", interval: 12 });
    for (let i = 0; i < 2; i++) {
      expect((yield* poll).body).toEqual({ status: "pending", interval: 12 });
    }
    transport.mockResolvedValueOnce({ status: "denied" });
    expect((yield* poll).body).toEqual({ status: "denied" });
    expect(ctx.db.prepare("SELECT done, device_code FROM device_flows").get()).toEqual({ done: 1, device_code: "" });
    expect((yield* Effect.flip(poll)).reason).toBe("poll-token-already-exchanged");
    expect(transport).toHaveBeenCalledTimes(3);
  }));

it.effect("session audit failure rolls back the person, tier audit and poll consumption", () =>
  Effect.gen(function* () {
    const { ctx, gh } = makeEnv();
    gh.next = gh.addUser(103, "rollback");
    const { poll_token } = yield* deviceStartEffect(ctx, "start");
    const before = allAudit(ctx.db);
    ctx.db.exec(`CREATE TEMP TRIGGER fail_session BEFORE INSERT ON audit WHEN NEW.op = 'auth.session.create'
      BEGIN SELECT RAISE(ABORT, 'session audit failed'); END`);
    const poll = devicePollEffect(ctx, poll_token, "poll");
    expect((yield* Effect.flip(poll)).category).toBe("unavailable");
    expect(allAudit(ctx.db)).toEqual(before);
    expect(ctx.db.prepare("SELECT id FROM people WHERE id = 103").get()).toBeUndefined();
    expect(ctx.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
    ctx.db.exec("DROP TRIGGER fail_session");
    expect((yield* poll).body.status).toBe("ok");
  }));
