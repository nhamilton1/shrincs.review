import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Latch } from "effect";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ContentSync, GitHubContentFetcher } from "../src/contentsync.ts";
import { makeEnv } from "./helpers.ts";

const files = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, ...files, rm: vi.fn(fs.rm) };
});

const sha = "a".repeat(40);
const privateText = "https://private.invalid/path?token=secret";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function setup() {
  const { ctx } = makeEnv();
  const stateDir = mkdtempSync(join(tmpdir(), "sync-errors-"));
  const lines: string[] = [];
  const fetcher = new GitHubContentFetcher("owner/repo");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ sha }))
    .mockResolvedValueOnce(new Response("abc")));
  const sync = new ContentSync(ctx, { stateDir, fetcher, log: (line) => lines.push(line) });
  return { ctx, sync, stateDir, lines, fetcher };
}

it.each([
  ["ordinary", new Error(privateText), privateText],
  ["message getter", Object.defineProperty(new Error(), "message", { get() { throw new Error(privateText); } }), "commit failed"],
  ["coercion", { toString() { throw new Error(privateText); } }, "commit failed"],
] as const)("isolates a rejected latest lookup from diagnostics: %s", async (_, failure, error) => {
  const { ctx, sync, stateDir, lines, fetcher } = setup();
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  vi.spyOn(fetcher, "latest").mockRejectedValueOnce(failure);
  expect(await sync.sync()).toEqual({ status: "failed", sha: null, error });
  expect(lines).toEqual(['ALERT content-sync-failed {"msg":"content-sync.failed","stage":"commit","reason":"commit failed"}']);
  expect(ctx.db.prepare("SELECT object, reason FROM audit WHERE op = 'content.sync'").all()).toEqual([{ object: "main", reason: "commit failed" }]);
});

it.each(["direct", "latest"])("keeps invalid %s commit IDs out of the audit and alert", async (source) => {
  const { ctx, sync, stateDir, lines, fetcher } = setup();
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  vi.spyOn(fetcher, "latest").mockResolvedValueOnce({ sha: privateText, date: "" });
  expect(await sync.sync(source === "direct" ? privateText : undefined)).toEqual({
    status: "failed", sha: privateText, error: source === "direct" ? `not a commit sha: ${privateText}` : "invalid commit sha",
  });
  expect(lines).toEqual(['ALERT content-sync-failed {"msg":"content-sync.failed","stage":"commit","reason":"commit failed"}']);
  expect(ctx.db.prepare("SELECT object, reason FROM audit WHERE op = 'content.sync'").all()).toEqual([{ object: "main", reason: "commit failed" }]);
});

it("audits a failed comparison even when the logger throws", async () => {
  const { ctx, stateDir, fetcher } = setup();
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  vi.spyOn(fetcher, "contains").mockRejectedValueOnce(new Error(privateText));
  const log = vi.fn(() => { throw new Error(privateText); });
  const sync = new ContentSync(ctx, { stateDir, fetcher, log }, { sha: "b".repeat(40) });
  expect(await sync.sync()).toEqual({ status: "failed", sha, error: privateText });
  expect(log.mock.calls).toEqual([['ALERT content-sync-failed {"msg":"content-sync.failed","stage":"compare","reason":"compare failed"}']]);
  expect(ctx.db.prepare("SELECT actor, object, request_id, reason FROM audit WHERE op = 'content.sync'").all()).toEqual([
    { actor: "system:content-sync", object: sha, request_id: "content-sync", reason: "compare failed" },
  ]);
});

it.each([
  ["ENOSPC", "verify failed: ENOSPC"],
  [privateText, "verify failed"],
  [null, "verify failed"],
] as const)("allows only fixed file codes in verification diagnostics: %s", async (code, reason) => {
  const { ctx, sync, stateDir, lines, fetcher } = setup();
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const failure = Object.defineProperty(new Error(privateText), "code", { get() {
    if (code === null) throw new Error(privateText);
    return code;
  } });
  vi.spyOn(fetcher, "tarballToFile").mockRejectedValueOnce(failure);
  expect(await sync.sync()).toEqual({ status: "failed", sha, error: privateText });
  expect(lines).toEqual([`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", stage: "verify", reason })}`]);
  expect(ctx.db.prepare("SELECT reason FROM audit WHERE op = 'content.sync'").all()).toEqual([{ reason }]);
});

it.each(["open", "write", "close"] as const)("keeps the primary %s failure safe in the outcome, alert and audit", async (stage) => {
  const { ctx, sync, stateDir, lines } = setup();
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const close = vi.fn().mockRejectedValue(new Error(privateText));
  const warning = vi.spyOn(console, "log").mockImplementation(() => {});
  const write = vi.fn().mockResolvedValue({ bytesWritten: 3 });
  if (stage === "open") files.open.mockRejectedValueOnce(new Error(privateText));
  else {
    if (stage === "write") write.mockRejectedValueOnce(new Error(privateText));
    files.open.mockResolvedValueOnce({ write, close });
  }
  const error = `tarball/${sha}: ${stage === "close" ? "tarball file close failed" : "request failed"}`;
  expect(await sync.sync()).toEqual({ status: "failed", sha, error });
  expect(lines).toEqual(['ALERT content-sync-failed {"msg":"content-sync.failed","stage":"verify","reason":"verify failed"}']);
  expect(ctx.db.prepare("SELECT reason FROM audit WHERE op = 'content.sync'").all()).toEqual([{ reason: "verify failed" }]);
  expect(close).toHaveBeenCalledTimes(stage === "open" ? 0 : 1);
  expect(warning).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
  if (stage === "write") {
    expect(JSON.stringify(warning.mock.calls)).toContain("tarball_close");
    expect(JSON.stringify(warning.mock.calls)).not.toContain(privateText);
  }
  expect(readdirSync(stateDir)).toEqual([]);
});

it("resumes a partial write at the next byte and fails on zero progress", async () => {
  const write = vi.fn().mockResolvedValueOnce({ bytesWritten: 1 }).mockResolvedValueOnce({ bytesWritten: 0 });
  const close = vi.fn().mockResolvedValue(undefined);
  files.open.mockResolvedValueOnce({ write, close });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response("abc")));
  const fetcher = new GitHubContentFetcher("owner/repo");
  await expect(fetcher.tarballToFile(sha, privateText)).rejects.toMatchObject({ message: `tarball/${sha}: request failed` });
  expect(write.mock.calls.map(([, offset, length]) => [offset, length])).toEqual([[0, 3], [1, 2]]);
  expect(close).toHaveBeenCalledOnce();
});

it.each([false, true])("preserves a body read error when close throws (warning sink throws: %s)", async (throws) => {
  const warning = vi.spyOn(console, "log").mockImplementation(() => {
    if (throws) throw new Error("warning sink failed");
  });
  const close = vi.fn(() => { throw new Error(privateText); });
  files.open.mockResolvedValueOnce({ close });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
    start(controller) { controller.error(new Error(privateText)); },
  }))));
  const fetcher = new GitHubContentFetcher("owner/repo");
  await expect(fetcher.tarballToFile(sha, privateText)).rejects.toMatchObject({ message: `tarball/${sha}: invalid response body or JSON` });
  expect(close).toHaveBeenCalledOnce();
  expect(JSON.stringify(warning.mock.calls)).toContain("tarball_close");
  expect(JSON.stringify(warning.mock.calls)).not.toContain(privateText);
});

it.each(["drain", "forced close"])("keeps the workspace through late file close during %s", async (mode) => {
  const { sync, stateDir, lines, fetcher } = setup();
  const writing = Latch.makeUnsafe(), finishWrite = Latch.makeUnsafe();
  const closing = Latch.makeUnsafe(), finishClose = Latch.makeUnsafe();
  const removing = Latch.makeUnsafe(), finishRemoval = Latch.makeUnsafe();
  onTestFinished(() => {
    finishWrite.openUnsafe();
    finishClose.openUnsafe();
    finishRemoval.openUnsafe();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rm).mockImplementationOnce(async (path, options) => {
    removing.openUnsafe();
    await Effect.runPromise(finishRemoval.await);
    await fs.rm(path, options);
  });
  const close = vi.fn(() => {
    closing.openUnsafe();
    return Effect.runPromise(finishClose.await);
  });
  files.open.mockResolvedValueOnce({ close, write: async () => {
    writing.openUnsafe();
    await Effect.runPromise(finishWrite.await);
    return { bytesWritten: 3 };
  } });
  const download = vi.spyOn(fetcher, "tarballToFile");
  const result = sync.sync();
  await Effect.runPromise(writing.await);
  const drained = vi.fn();
  const drain = sync.drain().then(drained);
  if (mode === "forced close") {
    await sync.close();
    await drain;
  }
  expect(await result).toMatchObject({ status: "failed", error: "content sync cancelled" });
  expect(readdirSync(stateDir)).toEqual([expect.stringMatching(/^\.tmp-/)]);
  expect(close).not.toHaveBeenCalled();
  finishWrite.openUnsafe();
  await Effect.runPromise(closing.await);
  expect(rm).not.toHaveBeenCalled();
  finishClose.openUnsafe();
  await expect(download.mock.results[0]!.value).rejects.toMatchObject({ message: `tarball/${sha}: aborted` });
  await Effect.runPromise(removing.await);
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (mode === "drain") expect(drained).not.toHaveBeenCalled();
  finishRemoval.openUnsafe();
  await drain;
  if (mode === "forced close") await vi.mocked(rm).mock.results[0]!.value;
  expect(close).toHaveBeenCalledOnce();
  expect(rm).toHaveBeenCalledOnce();
  expect(readdirSync(stateDir)).toEqual([]);
  expect(sync.currentSha).toBeNull();
  expect(lines).toEqual([]);
});

it("joins a started write and closes once without resuming partial writes after abort", async () => {
  const fetcher = new GitHubContentFetcher("owner/repo");
  const controller = new AbortController();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response("abc")));
  const writing = Latch.makeUnsafe(), finishWrite = Latch.makeUnsafe();
  const closing = Latch.makeUnsafe(), finishClose = Latch.makeUnsafe();
  onTestFinished(() => {
    finishWrite.openUnsafe();
    finishClose.openUnsafe();
  });
  const write = vi.fn(async () => {
    writing.openUnsafe();
    await Effect.runPromise(finishWrite.await);
    return { bytesWritten: 1 };
  });
  const close = vi.fn(() => {
    closing.openUnsafe();
    return Effect.runPromise(finishClose.await);
  });
  files.open.mockResolvedValueOnce({ write, close });
  const settled = vi.fn();
  const result = fetcher.tarballToFile(sha, privateText, controller.signal).finally(settled);
  const aborted = expect(result).rejects.toMatchObject({ message: `tarball/${sha}: aborted` });
  await Effect.runPromise(writing.await);
  controller.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(close).not.toHaveBeenCalled();
  finishWrite.openUnsafe();
  await Effect.runPromise(closing.await);
  expect(settled).not.toHaveBeenCalled();
  finishClose.openUnsafe();
  await aborted;
  expect(write).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
