import { afterEach, expect, it, vi } from "vitest";
import { ContentSync, GitHubContentFetcher, type ContentFetcher, type SyncOutcome } from "../src/contentsync.ts";
import { defaultConfig, makeCtx } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { FakeClock, FakeGitHub, FIXTURE, POLICY } from "./helpers.ts";

const head = "a".repeat(40);
const candidate = "b".repeat(40);
const repo = "shrincsnet/shrincs.review";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("refreshes the credential for each GET and leaves the tarball redirect to Fetch", async () => {
  const requests = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ sha: candidate, commit: { committer: null } }))
    .mockResolvedValueOnce(new Response(new Uint8Array([0, 255])));
  vi.stubGlobal("fetch", requests);
  let token = 0;
  const github = new GitHubContentFetcher(repo, async () => String(++token));
  expect(await github.commit(candidate)).toEqual({ sha: candidate, date: "" });
  expect(await github.tarball(candidate)).toEqual(new Uint8Array([0, 255]));
  expect(requests.mock.calls.map(([url]) => String(url))).toEqual([
    `https://api.github.com/repos/${repo}/commits/${candidate}`,
    `https://api.github.com/repos/${repo}/tarball/${candidate}`,
  ]);
  for (const [index, [, init]] of requests.mock.calls.entries()) {
    const headers = new Headers(init?.headers);
    expect(init?.method).toBe("GET");
    expect(headers.get("user-agent")).toBe("shrincs-review-api");
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.get("authorization")).toBe(`Bearer ${index + 1}`);
    expect(headers.has("if-none-match")).toBe(false);
  }
  expect(requests.mock.calls[1]?.[1]?.redirect).toBe("follow");
});

it("only treats a 304 as unchanged on main and rejects malformed commit metadata", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ sha: [candidate] }))
    .mockResolvedValueOnce(Response.json({ sha: candidate, commit: { committer: { date: 123 } } })));
  const github = new GitHubContentFetcher(repo);
  await expect(github.commit(candidate)).rejects.toThrow(`commits/${candidate}: HTTP 304`);
  await expect(github.latest()).rejects.toThrow("commits/main: no sha");
  await expect(github.latest()).rejects.toThrow("commits/main: no sha or invalid commit metadata");
});

it("distinguishes a missing comparison from an invalid or unavailable ancestry answer", async () => {
  const requests = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ status: "ahead" }))
    .mockResolvedValueOnce(Response.json({ status: "unknown" }))
    .mockResolvedValueOnce(new Response("private body", { status: 403 }));
  vi.stubGlobal("fetch", requests);
  const github = new GitHubContentFetcher(repo);
  expect(await github.contains(head, candidate)).toBe(false);
  expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(await github.contains(head, candidate)).toBe(true);
  await expect(github.contains(head, candidate)).rejects.toThrow("invalid response");
  await expect(github.contains(head, candidate)).rejects.toThrow(`compare/${candidate}...${head}: HTTP 403`);
});

it("aborts stalled headers and bodies at the request deadline, with four times as long for tarballs", async () => {
  vi.useFakeTimers();
  const requests = vi.fn<typeof fetch>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce(new Response(new ReadableStream()));
  vi.stubGlobal("fetch", requests);
  const github = new GitHubContentFetcher(repo, null, 100);
  const lookup = expect(github.latest()).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(100);
  expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await lookup;
  const download = expect(github.tarball(candidate)).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(399);
  expect(requests.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(requests.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  await download;
});

it("joins even a reentrant sync and coalesces triggers to one latest poll after failure", async ({ onTestFinished }) => {
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  const ctx = makeCtx({
    db, clock: new FakeClock(), github: new FakeGitHub(), repoRoot: FIXTURE, config: defaultConfig(), policy: POLICY,
    secrets: { internalHmacKey: "", addressHashKey: "", botRequestKey: "" },
  });
  let joined: Promise<SyncOutcome> | undefined;
  const settled: boolean[] = [];
  const latest = vi.fn(async () => null);
  const fetcher: ContentFetcher = {
    async commit(sha) {
      if (sha !== candidate) throw new Error("superseded trigger ran");
      joined = sync.sync();
      sync.trigger(head);
      sync.trigger();
      return { sha: head, date: "" }; // wrong commit for the pushed SHA
    },
    latest,
    async tarball() { throw new Error("unexpected download"); },
    settle(ok) { settled.push(ok); },
  };
  const sync = new ContentSync(ctx, { stateDir: "", fetcher, log: () => {} }, { sha: head });
  const first = sync.sync(candidate);
  expect(sync.sync()).toBe(first);
  expect(await first).toMatchObject({ status: "failed", error: `commit lookup returned ${head}, expected ${candidate}` });
  expect(joined).toBe(first);
  expect(latest).toHaveBeenCalledOnce();
  expect(await sync.sync()).toEqual({ status: "unchanged", sha: head });
  expect(settled).toEqual([false, true]);
  expect(db.prepare("SELECT new_state FROM audit WHERE op = 'content.sync'").all()).toEqual([{ new_state: "failed" }]);
});

it("preserves transport and decode error root causes without leaking auth headers", async () => {
  const token = "ghs_secret_do_not_log";
  const dnsErr = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.github.com") });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.1:3128"))
    .mockRejectedValueOnce(dnsErr)
    .mockResolvedValueOnce(new Response("<html>bad gateway</html>", { status: 200, headers: { "Content-Type": "text/html" } })));
  const github = new GitHubContentFetcher(repo, token);
  const err1 = await github.latest().catch((e: Error) => e.message);
  expect(err1).toContain("commits/main:");
  expect(err1).toContain("connect ECONNREFUSED 10.0.0.1:3128");
  expect(err1).not.toContain(token);

  const err2 = await github.commit(candidate).catch((e: Error) => e.message);
  expect(err2).toContain("getaddrinfo ENOTFOUND api.github.com");
  expect(err2).not.toContain(token);

  const err3 = await github.latest().catch((e: Error) => e.message);
  expect(err3).toContain("commits/main:");
  expect(err3).toMatch(/JSON|Unexpected token|parse/i);
  expect(err3).not.toContain(token);
});

it("aborts an in-flight GitHubContentFetcher request immediately when the caller AbortSignal aborts", async () => {
  let fetchAborted = false;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      fetchAborted = true;
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    }, { once: true });
  })));
  const controller = new AbortController();
  const github = new GitHubContentFetcher(repo, null, 30_000);
  const req = github.tarball(candidate, controller.signal);
  await Promise.resolve();
  controller.abort();
  await expect(req).rejects.toThrow(`tarball/${candidate}: aborted`);
  expect(fetchAborted).toBe(true);
});
