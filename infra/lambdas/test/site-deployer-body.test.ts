import { expect, it, vi } from "vitest";
import { AnonymousTokenSource } from "../lib/broker-client.ts";
import { GitHubClient, RateLimitedError } from "../lib/github.ts";
import { githubPort, peekPointerPublic, readCapped } from "../site-deployer/main.ts";

it("unlocks at EOF without cancelling and concatenates chunks exactly at the cap", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2));
      controller.enqueue(Uint8Array.of(3));
      controller.close();
    },
    cancel,
  });
  await expect(readCapped(body, 3, 3)).resolves.toEqual(Buffer.from([1, 2, 3]));
  expect(body.locked).toBe(false);
  expect(cancel).not.toHaveBeenCalled();
});

it("cancels a declared oversize body before acquiring a reader, even if cancellation rejects", async () => {
  const cancel = vi.fn(async () => { throw new Error("cancel failed"); });
  const body = new ReadableStream<Uint8Array>({ cancel });
  const acquire = vi.spyOn(body, "getReader");
  await expect(readCapped(body, 4, 3)).rejects.toStrictEqual(new Error("download: 4 bytes exceeds the 3-byte cap"));
  expect(acquire).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("stops at the first overflowing chunk and holds the lock until cancellation settles", async () => {
  let startCancel!: () => void;
  let rejectCancel!: (error: Error) => void;
  const started = new Promise<void>((resolve) => { startCancel = resolve; });
  const cancelled = new Promise<void>((_, reject) => { rejectCancel = reject; });
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(Uint8Array.of(1, 2));
    },
    cancel() {
      startCancel();
      return cancelled;
    },
  }, { highWaterMark: 0 });
  const result = readCapped(body, 1, 3);
  await started;
  expect(body.locked).toBe(true);
  rejectCancel(new Error("cancel failed"));
  await expect(result).rejects.toStrictEqual(new Error("download: more than the 3-byte cap"));
  expect(pulls).toBe(2);
  expect(body.locked).toBe(false);
});

it.each([null, undefined, false, new RateLimitedError(2500)])("unlocks and propagates the original read failure (case %#)", async (failure) => {
  const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(failure); } });
  await expect(readCapped(body, undefined, 3)).rejects.toBe(failure);
  expect(body.locked).toBe(false);
});

it("does not release another consumer's reader when acquisition fails", async () => {
  const body = new ReadableStream<Uint8Array>();
  const owner = body.getReader();
  await expect(readCapped(body, undefined, 3)).rejects.toBeInstanceOf(TypeError);
  expect(body.locked).toBe(true);
  owner.releaseLock();
});

it("public pointer reads fall back quietly while release downloads propagate the same body failure", async () => {
  const failure = new RateLimitedError(2500);
  const failedBody = () => new ReadableStream<Uint8Array>({ pull(controller) { controller.error(failure); } });
  const pointer = failedBody();
  await expect(peekPointerPublic(async () => new Response(pointer), "shrincsnet/site", "current")).resolves.toBeUndefined();
  expect(pointer.locked).toBe(false);

  const asset = failedBody();
  const fetch = vi.fn(async () => new Response(asset));
  const github = githubPort(new GitHubClient({ repo: "shrincsnet/site", tokens: new AnonymousTokenSource(), fetch, budget: 1 }));
  await expect(github.downloadAsset({ id: 1, name: "site", size: 4 }, 3)).rejects.toThrow("download: site is 4 bytes, cap 3");
  expect(fetch).not.toHaveBeenCalled();
  await expect(github.downloadAsset({ id: 1, name: "site", size: 3 }, 3)).rejects.toBe(failure);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(asset.locked).toBe(false);
});
