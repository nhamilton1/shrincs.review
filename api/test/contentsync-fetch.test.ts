import { afterEach, expect, it, vi } from "vitest";
import { ContentSync, GitHubContentFetcher, type ContentFetcher, type SyncOutcome } from "../src/contentsync.ts";
import { defaultConfig, makeCtx } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { FakeClock, FakeGitHub, FIXTURE, makeEnv, POLICY } from "./helpers.ts";

const head = "a".repeat(40);
const candidate = "b".repeat(40);
const repo = "shrincsnet/shrincs.review";

afterEach(() => {
  vi.useRealTimers();
});

it("rejects a pre-aborted content request before acquiring credentials or starting HTTP", async () => {
  const token = vi.fn(async () => "unused");
  const requests = vi.fn<typeof fetch>();
  const github = new GitHubContentFetcher(repo, token, 30_000, requests);
  const signal = AbortSignal.abort(new Error("cancelled"));
  await expect(github.latest(signal)).rejects.toThrow("cancelled");
  await expect(github.commit(candidate, signal)).rejects.toThrow("cancelled");
  await expect(github.contains(head, candidate, signal)).rejects.toThrow("cancelled");
  await expect(github.tarball(candidate, signal)).rejects.toThrow("cancelled");
  expect(token).not.toHaveBeenCalled();
  expect(requests).not.toHaveBeenCalled();
});

it("bounds credential acquisition and reports only the operation and sanitized reason", async () => {
  vi.useFakeTimers();
  const token = vi.fn<(signal?: AbortSignal) => Promise<string>>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockRejectedValueOnce(new Error("secret provider payload"));
  const github = new GitHubContentFetcher(repo, token, 100);
  const first = expect(github.latest()).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(100);
  await first;
  expect(token.mock.calls[0]?.[0]?.aborted).toBe(true);
  await expect(github.latest()).rejects.toMatchObject({ message: "commits/main: GitHub read credential unavailable" });
});

it("refreshes the credential for each GET and leaves the tarball redirect to Fetch", async () => {
  const requests = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ sha: candidate, commit: { committer: null } }))
    .mockResolvedValueOnce(new Response(new Uint8Array([0, 255])));
  let token = 0;
  const github = new GitHubContentFetcher(repo, async () => String(++token), 30_000, requests);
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

it("streams tarballs directly to disk via tarballToFile without buffering the full response", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7])];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  const requests = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(stream));
  const dir = mkdtempSync(join(tmpdir(), "tarball-stream-"));
  try {
    const dest = join(dir, "out.tar.gz");
    const github = new GitHubContentFetcher(repo, null, 30_000, requests);
    await github.tarballToFile(candidate, dest);
    expect(new Uint8Array(readFileSync(dest))).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("only treats a 304 as unchanged on main and rejects malformed commit metadata", async () => {
  const requests = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ sha: [candidate] }))
    .mockResolvedValueOnce(Response.json({ sha: candidate, commit: { committer: { date: 123 } } }));
  const github = new GitHubContentFetcher(repo, null, 30_000, requests);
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
  const github = new GitHubContentFetcher(repo, null, 30_000, requests);
  expect(await github.contains(head, candidate)).toBe(false);
  expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(await github.contains(head, candidate)).toBe(true);
  await expect(github.contains(head, candidate)).rejects.toThrow("invalid response");
  await expect(github.contains(head, candidate)).rejects.toThrow(`compare/${candidate}...${head}: HTTP 403`);
});

it.each([
  [new Error("getaddrinfo ENOTFOUND private-host"), "ENOTFOUND"],
  [new Error("DNS lookup failed for private-host"), "DNS lookup failed"],
  [new Error("TLS handshake failed for private-host"), "TLS failure"],
  [Object.assign(new Error("private-host"), { code: "CERT_HAS_EXPIRED" }), "CERT_HAS_EXPIRED"],
  [Object.assign(new Error("private-host"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
  [new Error("private-host"), null],
] as const)("keeps only safe transport diagnostics in the alert and audit row: %s", async (cause, diagnostic) => {
  const { ctx } = makeEnv();
  const token = "test-read-credential";
  const requests = vi.fn<typeof fetch>().mockRejectedValue(new TypeError(`fetch failed: Bearer ${token}`, { cause }));
  const lines: string[] = [];
  const sync = new ContentSync(ctx, {
    stateDir: "", fetcher: new GitHubContentFetcher(repo, token, 30_000, requests), log: (line) => lines.push(line),
  }, { sha: head });
  const error = `commits/main: Transport error${diagnostic ? `: ${diagnostic}` : ""}`;
  expect(await sync.sync()).toEqual({ status: "failed", sha: null, error });
  expect(lines).toEqual([`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", stage: "commit", reason: "commit failed", detail: error })}`]);
  expect(ctx.db.prepare("SELECT object, new_state, reason, json_extract(data, '$.detail') AS detail FROM audit WHERE op = 'content.sync'").all()).toEqual([{ object: "main", new_state: "failed", reason: "commit failed", detail: error }]);
});

it("aborts stalled headers and bodies at the request deadline, with four times as long for tarballs", async () => {
  vi.useFakeTimers();
  const requests = vi.fn<typeof fetch>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce(new Response(new ReadableStream()));
  const github = new GitHubContentFetcher(repo, null, 100, requests);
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

it.each([
  [new Error("getaddrinfo ENOTFOUND private-host"), "ENOTFOUND"],
  [new Error("DNS lookup failed for private-host"), "DNS lookup failed"],
  [new Error("TLS handshake failed for private-host"), "TLS failure"],
  [Object.assign(new Error("private-host"), { code: "CERT_HAS_EXPIRED" }), "CERT_HAS_EXPIRED"],
  [Object.assign(new Error("private-host"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
  [new Error("private-host"), null],
] as const)("keeps only safe transport diagnostics for a pushed commit: %s", async (cause, diagnostic) => {
  const { ctx } = makeEnv();
  const token = "test-read-credential";
  const requests = vi.fn<typeof fetch>().mockRejectedValue(new TypeError(`fetch failed: Bearer ${token}`, { cause }));
  const lines: string[] = [];
  const sync = new ContentSync(ctx, {
    stateDir: "", fetcher: new GitHubContentFetcher(repo, token, 30_000, requests), log: (line) => lines.push(line),
  }, { sha: head });
  const error = `commits/${candidate}: Transport error${diagnostic ? `: ${diagnostic}` : ""}`;
  expect(await sync.sync(candidate)).toEqual({ status: "failed", sha: candidate, error });
  expect(lines).toEqual([`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", stage: "commit", reason: "commit failed", detail: error })}`]);
  expect(ctx.db.prepare("SELECT object, new_state, reason, json_extract(data, '$.detail') AS detail FROM audit WHERE op = 'content.sync'").all()).toEqual([{ object: candidate, new_state: "failed", reason: "commit failed", detail: error }]);
});

it("aborts credential acquisition and hides broker errors", async () => {
  const controller = new AbortController();
  const credential = vi.fn((signal: AbortSignal) => new Promise<string>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("private-host")), { once: true });
  })).mockRejectedValueOnce(new Error("private-host"));
  const github = new GitHubContentFetcher(repo, credential);
  await expect(github.latest()).rejects.toThrow(/^commits\/main: GitHub read credential unavailable$/);
  const request = github.latest(controller.signal);
  controller.abort();
  await expect(request).rejects.toThrow("commits/main: aborted");
  expect(credential.mock.calls[1]![0].aborted).toBe(true);
});

it("preserves transport and decode error root causes without leaking auth headers", async () => {
  const token = "ghs_secret_do_not_log";
  const dnsErr = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.github.com") });
  const requests = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.1:3128"))
    .mockRejectedValueOnce(dnsErr)
    .mockResolvedValueOnce(new Response("<html>bad gateway</html>", { status: 200, headers: { "Content-Type": "text/html" } }));
  const github = new GitHubContentFetcher(repo, token, 30_000, requests);
  const err1 = await github.latest().catch((e: Error) => e.message);
  expect(err1).toContain("commits/main:");
  expect(err1).toBe("commits/main: Transport error: ECONNREFUSED");
  expect(err1).not.toContain(token);

  const err2 = await github.commit(candidate).catch((e: Error) => e.message);
  expect(err2).toBe(`commits/${candidate}: Transport error: ENOTFOUND`);
  expect(err2).not.toContain(token);

  const err3 = await github.latest().catch((e: Error) => e.message);
  expect(err3).toContain("commits/main:");
  expect(err3).toMatch(/JSON|Unexpected token|parse/i);
  expect(err3).not.toContain("bad gateway");
  expect(err3).not.toContain(token);
});

it("aborts an in-flight GitHubContentFetcher request immediately when the caller AbortSignal aborts", async () => {
  let fetchAborted = false;
  const requests = vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      fetchAborted = true;
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    }, { once: true });
  }));
  const controller = new AbortController();
  const github = new GitHubContentFetcher(repo, null, 30_000, requests);
  const req = github.tarball(candidate, controller.signal);
  await Promise.resolve();
  controller.abort();
  await expect(req).rejects.toThrow(`tarball/${candidate}: aborted`);
  expect(fetchAborted).toBe(true);
});
