import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vitest";
import { silentLogger } from "../lib/env.ts";
import { FakeInvoker, MemoryObjectStore, StaticSecrets, fakeFetch, jsonResponse } from "../lib/fakes.ts";
import { writeTar } from "../result-collector/result.ts";
import { makeSweeperHandler } from "../sweeper/main.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

const sha = "a".repeat(40);
const repo = "shrincsnet/shrincs.review";
const ref = `/repos/${repo}/git/ref/heads/main`;
const archive = `/repos/${repo}/tarball/${sha}`;

function sweepWith(response: Response) {
  const scratchDir = mkdtempSync(join(tmpdir(), "sweeper-main-"));
  onTestFinished(() => {
    vi.mocked(rmSync).mockReset();
    rmSync(scratchDir, { recursive: true, force: true });
  });
  const fetch = fakeFetch(({ url }) => {
    if (url.pathname === ref) return jsonResponse({ object: { sha } });
    if (url.pathname === archive) {
      expect(readdirSync(scratchDir)).toEqual([expect.stringMatching(`^sweeper-${sha}-`)]);
      return response;
    }
    return undefined;
  });
  const run = makeSweeperHandler({
    AWS_REGION: "us-east-1", CONTENT_REPO: repo, TASK_API_BASE: "https://api.test",
    INTERNAL_HMAC_SECRET_ARN: "unused", BROKER_FUNCTION_NAME: "unused", CHECKPOINT_BUCKET: "audit",
    GITHUB_API_BASE: "https://github.test",
  }, {
    scratchDir, fetch, logger: silentLogger, sleep: async () => {},
    tokens: { token: async () => "fake" }, secrets: new StaticSecrets({}),
    invoker: new FakeInvoker(), store: new MemoryObjectStore(),
  });
  return { scratchDir, fetch, run };
}

it.each([
  ["download", () => jsonResponse({ message: "Gone" }, 410), { status: 410 }],
  ["extraction", () => new Response("not gzip"), { code: "Z_DATA_ERROR" }],
  ["policy loading", () => new Response(gzipSync(writeTar([["repo/README.md", Buffer.from("x")]]))), { code: "ENOENT" }],
] as const)("removes the scratch tree after %s fails", async (_, response, error) => {
  const { scratchDir, fetch, run } = sweepWith(response());
  await expect(run()).rejects.toMatchObject(error);
  expect(fetch.requests.map((r) => r.url.pathname)).toEqual([ref, archive]);
  expect(readdirSync(scratchDir)).toEqual([]);
});

it("rejects with the exact cleanup error even when extraction also failed", async () => {
  const { run } = sweepWith(new Response("not gzip"));
  const failure = new Error("cannot remove scratch directory");
  vi.mocked(rmSync).mockImplementationOnce(() => { throw failure; });
  await expect(run()).rejects.toBe(failure);
});
