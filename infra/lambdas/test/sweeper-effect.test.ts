// Effect-level tests for sweeper archive scoped cleanup, port adapters, Clock deadline, and handler orchestration.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import { TestClock } from "effect/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AnonymousTokenSource } from "../lib/broker-client.ts";
import { makeLogger, silentLogger } from "../lib/env.ts";
import { FakeInvoker, MemoryObjectStore, StaticSecrets, fakeFetch, jsonResponse } from "../lib/fakes.ts";
import { BaseBranchMissingError, BudgetExhaustedError, GitHubClient, GitHubError, RateLimitedError } from "../lib/github.ts";
import type { FetchLike } from "../lib/ports.ts";
import { extractTarGz } from "../lib/tar.ts";
import { writeTar } from "../result-collector/result.ts";
import { MIN_REMAINING_MS, isTrustedMaintainerPull } from "../sweeper/handler.ts";
import {
  DEFAULT_LAMBDA_DEADLINE_MS,
  cleanupLeakedScratchDirs,
  githubPort,
  loadMainArchiveEffect,
  makeSweeperHandler,
  makeSweeperHandlerEffect,
  shouldKeepSweeperPath,
  type ScratchFs,
} from "../sweeper/main.ts";

const REPO = "shrincsnet/shrincs.review";
const GH = "https://github.test";
const API = "https://api.test";
const SHA = "a".repeat(40);
const BASE_ENV = {
  AWS_REGION: "us-east-1",
  CONTENT_REPO: REPO,
  TASK_API_BASE: API,
  INTERNAL_HMAC_SECRET_ARN: "arn:hmac",
  BROKER_FUNCTION_NAME: "broker-sweeper",
  CHECKPOINT_BUCKET: "audit",
  GITHUB_API_BASE: GH,
};

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
}

function makeScratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sweeper-effect-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const realFs: ScratchFs = { mkdirSync, readdirSync, lstatSync, rmSync };

/** Real node:fs calls behind a spy, passed to the loader instead of mocking the module. */
function spyFs() {
  return { mkdirSync, readdirSync, lstatSync, rmSync: vi.fn<ScratchFs["rmSync"]>(rmSync) };
}

function makeGh(fetchFn: ReturnType<typeof fakeFetch>, maxRetries = 0) {
  return new GitHubClient({
    repo: REPO,
    baseUrl: GH,
    tokens: new AnonymousTokenSource(),
    fetch: fetchFn,
    maxRetries,
  });
}

function minimalMainFiles(): [string, Buffer][] {
  return [
    ["repo/policy/quorum.yaml", Buffer.from("version: 1\nquorum: 2\n")],
    ["repo/policy/severity.yaml", Buffer.from("version: 1\nseverities: [critical, high, medium, low, info]\n")],
    ["repo/policy/points.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/tiers.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/leases.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/rates.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/dispatch.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/paths.yaml", Buffer.from("version: 1\nplatform: [\"infra/**\"]\n")],
    ["repo/policy/labels.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/link-types.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/content-lint.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/quotes.yaml", Buffer.from("version: 1\n")],
    ["repo/policy/throughput.yaml", Buffer.from("version: 1\n")],
    ["repo/baseline/CURRENT", Buffer.from("R4\n")],
  ];
}

function minimalMainTarGz(): Buffer {
  return gzipSync(writeTar(minimalMainFiles()));
}

describe("loadMainArchiveEffect (acquireRelease / scoped)", () => {
  it("creates scratch dir, loads archive + policy, and removes scratch dir on success", async () => {
    const scratchDir = makeScratchDir();
    const tarball = minimalMainTarGz();
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/tarball/${SHA}`) {
        expect(readdirSync(scratchDir)).toEqual([expect.stringMatching(`^sweeper-${SHA}-`)]);
        return new Response(new Uint8Array(tarball), { status: 200 });
      }
      return undefined;
    });
    const gh = makeGh(f);

    const loaded = await Effect.runPromise(loadMainArchiveEffect(gh, SHA, scratchDir));
    expect(loaded.sha).toBe(SHA);
    expect(loaded.findings).toEqual([]);
    expect(loaded.policy.paths.platform).toEqual(["infra/**"]);
    expect(readdirSync(scratchDir)).toEqual([]);
  });

  it("keeps only the front matter of finding records (bodies were 58% of their heap on 2026-12-25)", async () => {
    const scratchDir = makeScratchDir();
    const body = "# Claim\n\n" + "x".repeat(64 * 1024) + "\n";
    const files: [string, Buffer][] = [
      ...minimalMainFiles(),
      ["repo/findings/FND-000001/finding.md", Buffer.from(`---\nid: FND-000001\nclaimed_severity: high\n---\n${body}`)],
      ["repo/findings/FND-000001/reviews/REV-000001.md", Buffer.from(`---\nid: REV-000001\nfinding: FND-000001\n---\n${body}`)],
      ["repo/findings/FND-000001/evidence/witness.json", Buffer.from("{\"ok\":true}")],
    ];
    const tarball = gzipSync(writeTar(files));
    const f = fakeFetch((req) => req.url.pathname === `/repos/${REPO}/tarball/${SHA}` ? new Response(new Uint8Array(tarball), { status: 200 }) : undefined);

    const loaded = await Effect.runPromise(loadMainArchiveEffect(makeGh(f), SHA, scratchDir));
    expect(loaded.findings).toHaveLength(1);
    const [b] = loaded.findings;
    expect(b!.finding).toEqual({ path: "findings/FND-000001/finding.md", data: { id: "FND-000001", claimed_severity: "high" }, body: "" });
    expect(b!.reviews).toEqual([{ path: "findings/FND-000001/reviews/REV-000001.md", data: { id: "REV-000001", finding: "FND-000001" }, body: "" }]);
    expect(b!.evidence).toEqual(["findings/FND-000001/evidence/witness.json"]);
    expect(b!.witnessRaw).toBe("{\"ok\":true}");
  });

  it("filters out everything but findings, policy and governance while loading", async () => {
    expect(shouldKeepSweeperPath("findings/FND-000001/finding.md")).toBe(true);
    expect(shouldKeepSweeperPath("policy/quorum.yaml")).toBe(true);
    expect(shouldKeepSweeperPath("governance/maintainers.yaml")).toBe(true);
    expect(shouldKeepSweeperPath("reviews/REV-000001.md")).toBe(false);
    expect(shouldKeepSweeperPath("graveyard/GRV-000001.md")).toBe(false);
    expect(shouldKeepSweeperPath("baseline/CURRENT")).toBe(false);
    expect(shouldKeepSweeperPath("decisions/DEC-000001.md")).toBe(false);
    expect(shouldKeepSweeperPath("leads/LEAD-000001.md")).toBe(false);
    expect(shouldKeepSweeperPath("graph/concepts/CON-a.md")).toBe(false);
    expect(shouldKeepSweeperPath("config/repo.yaml")).toBe(false);
    expect(shouldKeepSweeperPath("tasks/TASK-000001.md")).toBe(false);
    expect(shouldKeepSweeperPath("site/src/pages/index.astro")).toBe(false);
    expect(shouldKeepSweeperPath("rust-api/src/main.rs")).toBe(false);
    expect(shouldKeepSweeperPath("infra/lambdas/sweeper/main.ts")).toBe(false);
    expect(shouldKeepSweeperPath("docs/README.md")).toBe(false);
    expect(shouldKeepSweeperPath("tests/fixtures/x.md")).toBe(false);
    expect(shouldKeepSweeperPath("scripts/build.ts")).toBe(false);

    const scratchDir = makeScratchDir();
    const extractedEntries: string[] = [];
    const finding = "---\nid: FND-000001\ntitle: Demo\nclaimed_severity: medium\n---\nbody\n";
    const task = "---\nid: TASK-000001\nkind: lead-research\ntitle: Skipped\n---\nbody\n";
    const tarball = gzipSync(writeTar([
      ["repo/policy/quorum.yaml", Buffer.from("version: 1\nquorum: 2\n")],
      ["repo/policy/severity.yaml", Buffer.from("version: 1\nseverities: [critical, high, medium, low, info]\n")],
      ["repo/policy/points.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/tiers.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/leases.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/rates.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/dispatch.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/paths.yaml", Buffer.from("version: 1\nplatform: [\"infra/**\"]\n")],
      ["repo/policy/labels.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/link-types.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/content-lint.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/quotes.yaml", Buffer.from("version: 1\n")],
      ["repo/policy/throughput.yaml", Buffer.from("version: 1\n")],
      ["repo/baseline/CURRENT", Buffer.from("R4\n")],
      ["repo/findings/FND-000001/finding.md", Buffer.from(finding)],
      ["repo/tasks/TASK-000001.md", Buffer.from(task)],
      ["repo/site/index.html", Buffer.from("<html></html>")],
    ]));
    const fs: ScratchFs = {
      ...realFs,
      rmSync: (path, opts) => {
        extractedEntries.push(...readdirSync(path).sort());
        rmSync(path, opts);
      },
    };
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/tarball/${SHA}`) {
        return new Response(new Uint8Array(tarball), { status: 200 });
      }
      return undefined;
    });

    const loaded = await Effect.runPromise(loadMainArchiveEffect(makeGh(f), SHA, scratchDir, fs));
    expect(loaded.findings.map((b) => b.finding.data.id)).toEqual(["FND-000001"]);
    expect(loaded.governance).toEqual({
      maintainers: [], badges: [], exceptions: [], conflicts: [], throughput: [],
      implementers: [], org_admins: [], bug_credits: [], trusted_reporters: [], unranked: [],
    });
    expect(extractedEntries).toEqual(["findings", "policy"]);
    expect(readdirSync(scratchDir)).toEqual([]);
  });

  it("propagates cleanup failure (including falsy values) over read failure with exact identity", async () => {
    for (const cleanupErr of [new Error("rmSync denied"), null, false] as const) {
      const scratchDir = makeScratchDir();
      const f = fakeFetch(() => new Response("not-gzip", { status: 200 }));
      const gh = makeGh(f);
      const fs = spyFs();
      fs.rmSync.mockImplementationOnce(() => { throw cleanupErr; });

      const exit = await Effect.runPromiseExit(loadMainArchiveEffect(gh, SHA, scratchDir, fs));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBe(cleanupErr);
      }
    }
  });

  it("aborts in-flight archive download before removing scratch dir on interruption", async () => {
    const scratchDir = makeScratchDir();
    const events: string[] = [];
    const started = Latch.makeUnsafe(false);
    const fetchFn: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        events.push("fetch.abort");
        reject(init.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
      started.openUnsafe();
    });
    const gh = new GitHubClient({
      repo: REPO,
      baseUrl: GH,
      tokens: new AnonymousTokenSource(),
      fetch: fetchFn,
      maxRetries: 0,
    });
    const fs = spyFs();
    fs.rmSync.mockImplementationOnce((path, options) => {
      events.push("rmSync");
      rmSync(path, options);
    });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(loadMainArchiveEffect(gh, SHA, scratchDir, fs));
      yield* started.await;
      expect(readdirSync(scratchDir)).toEqual([expect.stringMatching(`^sweeper-${SHA}-`)]);

      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(events).toEqual(["fetch.abort", "rmSync"]);
      expect(readdirSync(scratchDir)).toEqual([]);
    }));
  });

  it("destroys stalled extraction stream and stops writes before scratch dir cleanup on interruption", async () => {
    const scratchDir = makeScratchDir();
    const tarball = gzipSync(writeTar([
      ["repo/first.bin", randomBytes(64 * 1024)],
      ["repo/second.bin", randomBytes(64 * 1024)],
    ]));
    const splitAt = Math.floor(tarball.length / 2);
    const firstChunk = new Uint8Array(tarball.subarray(0, splitAt));
    const secondChunk = new Uint8Array(tarball.subarray(splitAt));

    const events: string[] = [];
    const pullingSecond = Latch.makeUnsafe(false);
    let pulls = 0;
    let cancelled = false;
    let cancelReason: unknown;
    let releaseStalledPull: (() => void) | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      pull(controller) {
        pulls++;
        if (pulls === 1) {
          controller.enqueue(firstChunk);
          return;
        }
        pullingSecond.openUnsafe();
        return new Promise<void>((resolve) => {
          releaseStalledPull = () => {
            try {
              controller.enqueue(secondChunk);
              controller.close();
            } catch {
              // Stream is already cancelled/closed after abort.
            }
            resolve();
          };
        });
      },
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
        events.push("stream.cancel");
      },
    }, { highWaterMark: 0 });

    const gh = makeGh(fakeFetch());
    const downloadSpy = vi.spyOn(gh, "downloadArchiveEffect").mockReturnValue(Effect.succeed({ body, length: tarball.length }));
    const fs = spyFs();
    fs.rmSync.mockImplementationOnce((path, options) => {
      events.push("rmSync");
      rmSync(path, options);
    });

    await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(loadMainArchiveEffect(gh, SHA, scratchDir, fs));
      yield* pullingSecond.await;
      expect(downloadSpy).toHaveBeenCalledWith(SHA);
      expect(readdirSync(scratchDir)).toEqual([expect.stringMatching(`^sweeper-${SHA}-`)]);

      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(cancelled).toBe(true);
      expect(cancelReason).toBeInstanceOf(Error);
      expect(events).toEqual(["stream.cancel", "rmSync"]);
      expect(readdirSync(scratchDir)).toEqual([]);
    }));

    // Even if the stalled producer later tries to emit more chunks, no files are written into the deleted scratch dir.
    releaseStalledPull?.();
    expect(() => streamController?.enqueue(secondChunk)).toThrow();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(readdirSync(scratchDir)).toEqual([]);
  });

  it("falls back to Promise-based downloadArchive when downloadArchiveEffect is unavailable", async () => {
    const scratchDir = makeScratchDir();
    const tarball = minimalMainTarGz();
    const promiseOnlyGh = {
      downloadArchive: vi.fn(async (sha: string) => {
        expect(sha).toBe(SHA);
        return {
          body: new Response(new Uint8Array(tarball)).body!,
          length: tarball.length,
        };
      }),
    } as unknown as GitHubClient;

    const loaded = await Effect.runPromise(loadMainArchiveEffect(promiseOnlyGh, SHA, scratchDir));
    expect(loaded.sha).toBe(SHA);
    expect(loaded.policy.paths.platform).toEqual(["infra/**"]);
    expect(readdirSync(scratchDir)).toEqual([]);
  });

  it("extractTarGz stops pulling and writes nothing when aborted before or during extraction", async () => {
    const scratchDir = makeScratchDir();
    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-aborted"));
    let pulledPre = 0;
    const preSource = {
      async *[Symbol.asyncIterator]() {
        pulledPre++;
        yield minimalMainTarGz();
      },
    };
    await expect(extractTarGz(preSource, scratchDir, undefined, undefined, undefined, preAborted.signal)).rejects.toThrow("pre-aborted");
    expect(pulledPre).toBe(0);
    expect(readdirSync(scratchDir)).toEqual([]);

    const midController = new AbortController();
    const written: string[] = [];
    let closed = false;
    let releaseWait!: () => void;
    const stalled = Latch.makeUnsafe(false);
    const midSource = {
      async *[Symbol.asyncIterator]() {
        try {
          stalled.openUnsafe();
          await new Promise<void>((resolve) => { releaseWait = resolve; });
          yield minimalMainTarGz();
        } finally {
          closed = true;
        }
      },
    };
    const extraction = extractTarGz(
      midSource,
      scratchDir,
      undefined,
      undefined,
      (abs) => void written.push(abs),
      midController.signal,
    );
    await Effect.runPromise(stalled.await);
    midController.abort();
    await expect(extraction).rejects.toMatchObject({ name: "AbortError" });
    releaseWait();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(closed).toBe(true);
    expect(written).toEqual([]);
    expect(readdirSync(scratchDir)).toEqual([]);
  });

  it("removes leaked sweeper-* scratch trees before fetching a new tarball and logs count and bytes", async () => {
    const scratchDir = makeScratchDir();
    const staleOne = join(scratchDir, "sweeper-old-1");
    const staleTwo = join(scratchDir, "sweeper-old-2");
    const unrelated = join(scratchDir, "other-dir");
    const staleFile = join(scratchDir, "sweeper-not-a-dir");
    mkdirSync(join(staleOne, "findings"), { recursive: true });
    writeFileSync(join(staleOne, "findings", "FND.md"), "1234567890"); // 10 bytes
    writeFileSync(join(staleOne, "policy.yaml"), "abcde"); // 5 bytes
    mkdirSync(staleTwo, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, "keep.txt"), "keep");
    writeFileSync(staleFile, "not a directory");
    const lines: [string, Record<string, unknown> | undefined][] = [];
    const tarball = minimalMainTarGz();
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/tarball/${SHA}`) {
        // Cleanup ran before the download and before the new tree was created.
        const entries = readdirSync(scratchDir);
        expect(entries).toHaveLength(3);
        expect(entries).toContain("other-dir");
        expect(entries).toContain("sweeper-not-a-dir");
        expect(entries).toContainEqual(expect.stringMatching(`^sweeper-${SHA}-`));
        return new Response(new Uint8Array(tarball), { status: 200 });
      }
      return undefined;
    });

    const loaded = await Effect.runPromise(loadMainArchiveEffect(makeGh(f), SHA, scratchDir, realFs, (msg, data) => void lines.push([msg, data])));
    expect(loaded.sha).toBe(SHA);
    expect(readdirSync(scratchDir).sort()).toEqual(["other-dir", "sweeper-not-a-dir"]);
    expect(readdirSync(unrelated)).toEqual(["keep.txt"]);
    expect(existsSync(staleOne)).toBe(false);
    expect(existsSync(staleTwo)).toBe(false);
    expect(lines).toEqual([["sweeper.scratch_cleanup", { dirs: 2, bytes: 15, failed: 0 }]]);
  });

  it("does not log scratch cleanup when there are no leaked sweeper-* directories", async () => {
    const scratchDir = makeScratchDir();
    mkdirSync(join(scratchDir, "other-dir"));
    const lines: [string, Record<string, unknown> | undefined][] = [];
    const tarball = minimalMainTarGz();
    const f = fakeFetch((req) => req.url.pathname === `/repos/${REPO}/tarball/${SHA}`
      ? new Response(new Uint8Array(tarball), { status: 200 })
      : undefined);

    const loaded = await Effect.runPromise(loadMainArchiveEffect(makeGh(f), SHA, scratchDir, realFs, (msg, data) => void lines.push([msg, data])));
    expect(loaded.sha).toBe(SHA);
    expect(readdirSync(scratchDir)).toEqual(["other-dir"]);
    expect(lines).toEqual([]);
  });

  it("cleanupLeakedScratchDirs ignores a missing root (ENOENT) and reports non-ENOENT failures without throwing", () => {
    const scratchDir = makeScratchDir();
    const missingRoot: ScratchFs = {
      ...realFs,
      readdirSync: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    };
    expect(cleanupLeakedScratchDirs(join(scratchDir, "missing"), missingRoot)).toEqual({ dirs: 0, bytes: 0, failed: 0 });

    const entries = [{ name: "sweeper-old", isDirectory: () => true, isFile: () => false }];
    const readdir = (path: string) => (path === scratchDir ? entries : []);
    const alreadyGone: ScratchFs = {
      ...realFs,
      readdirSync: readdir,
      rmSync: () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); },
    };
    expect(cleanupLeakedScratchDirs(scratchDir, alreadyGone)).toEqual({ dirs: 0, bytes: 0, failed: 0 });

    const denied: ScratchFs = {
      ...realFs,
      readdirSync: readdir,
      rmSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    };
    expect(cleanupLeakedScratchDirs(scratchDir, denied)).toEqual({ dirs: 0, bytes: 0, failed: 1 });
  });

  it("does not fail the run when a leaked tree cannot be removed (best-effort cleanup)", async () => {
    const scratchDir = makeScratchDir();
    const stale = join(scratchDir, "sweeper-old");
    mkdirSync(stale);
    writeFileSync(join(stale, "finding.md"), "abc");
    const tarball = minimalMainTarGz();
    const f = fakeFetch((req) => req.url.pathname === `/repos/${REPO}/tarball/${SHA}`
      ? new Response(new Uint8Array(tarball), { status: 200 })
      : undefined);
    const fs: ScratchFs = {
      ...realFs,
      rmSync: (path, opts) => {
        if (path === stale) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        rmSync(path, opts);
      },
    };
    const lines: [string, Record<string, unknown> | undefined][] = [];

    const loaded = await Effect.runPromise(loadMainArchiveEffect(makeGh(f), SHA, scratchDir, fs, (msg, data) => void lines.push([msg, data])));
    expect(loaded.sha).toBe(SHA);
    expect(readdirSync(scratchDir)).toEqual(["sweeper-old"]);
    expect(existsSync(stale)).toBe(true);
    expect(lines).toEqual([["sweeper.scratch_cleanup", { dirs: 0, bytes: 0, failed: 1 }]]);
  });
});

describe("githubPort Effect adapters", () => {
  it("caches discussion categories across pages and handles missing category without extra GraphQL calls", async () => {
    let categoryQueries = 0;
    let discussionQueries = 0;
    const f = fakeFetch((req) => {
      if (req.url.pathname !== "/graphql") return undefined;
      const { query, variables } = JSON.parse(req.body);
      if (query.includes("discussionCategories")) {
        categoryQueries++;
        return jsonResponse({
          data: {
            repository: {
              id: "R_1",
              discussionCategories: { nodes: [{ id: "C_fnd", slug: "findings" }] },
            },
          },
        });
      }
      if (query.includes("discussions(categoryId:")) {
        discussionQueries++;
        if (variables.a === null) {
          return jsonResponse({
            data: {
              repository: {
                discussions: {
                  nodes: [{ id: "D_1", number: 10, title: "FND-000001", labels: { nodes: [{ name: "state:open" }] } }],
                  pageInfo: { endCursor: "cursor-1", hasNextPage: true },
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            repository: {
              discussions: {
                nodes: [],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        });
      }
      return undefined;
    });

    const port = githubPort(makeGh(f), REPO);
    const p1 = await port.listDiscussions({ category: "findings", first: 50 });
    expect(p1).toEqual({
      nodes: [{ id: "D_1", number: 10, title: "FND-000001", labels: ["state:open"] }],
      hasNextPage: true,
      endCursor: "cursor-1",
    });

    const p2 = await port.listDiscussions({ category: "findings", first: 50, after: "cursor-1" });
    expect(p2).toEqual({ nodes: [], hasNextPage: false });
    expect("endCursor" in p2).toBe(false);

    const missing = await port.listDiscussions({ category: "nonexistent", first: 50 });
    expect(missing).toEqual({ nodes: [], hasNextPage: false });
    expect(categoryQueries).toBe(1);
    expect(discussionQueries).toBe(2);
  });

  it("caches resolved label IDs, skips missing labels, and omits mutations when no IDs resolve", async () => {
    const labelLookups: string[] = [];
    const mutations: { op: string; id: string; l: string[] }[] = [];
    const f = fakeFetch((req) => {
      if (req.url.pathname !== "/graphql") return undefined;
      const { query, variables } = JSON.parse(req.body);
      if (query.includes("label(name: $l)")) {
        labelLookups.push(variables.l);
        return jsonResponse({
          data: { repository: { label: variables.l === "state:in-review" ? { id: "L_1" } : null } },
        });
      }
      if (query.includes("addLabelsToLabelable")) {
        mutations.push({ op: "add", id: variables.id, l: variables.l });
        return jsonResponse({ data: { addLabelsToLabelable: { clientMutationId: null } } });
      }
      if (query.includes("removeLabelsFromLabelable")) {
        mutations.push({ op: "remove", id: variables.id, l: variables.l });
        return jsonResponse({ data: { removeLabelsFromLabelable: { clientMutationId: null } } });
      }
      return undefined;
    });

    const port = githubPort(makeGh(f), REPO);
    await port.addLabelsToLabelable("D_1", ["state:in-review", "missing:label"]);
    await port.removeLabelsFromLabelable("D_1", ["state:in-review"]);
    await port.addLabelsToLabelable("D_1", ["still-missing"]);

    expect(labelLookups).toEqual(["state:in-review", "missing:label", "still-missing"]);
    expect(mutations).toEqual([
      { op: "add", id: "D_1", l: ["L_1"] },
      { op: "remove", id: "D_1", l: ["L_1"] },
    ]);
  });

  it("keeps the author and both repositories of a listed PR, so maintainer m/* PRs stay exempt from closure", async () => {
    const listed = (number: number, user: { id: number; login: string }, headRepo: string | null) => ({
      number, draft: false, user, labels: [],
      head: { sha: SHA, ref: "m/change", repo: headRepo ? { full_name: headRepo } : null },
      base: { repo: { full_name: REPO } },
    });
    const f = fakeFetch((req) => req.url.pathname === `/repos/${REPO}/pulls`
      ? jsonResponse([listed(1, { id: 100, login: "rob" }, REPO), listed(2, { id: 999, login: "mallory" }, "mallory/shrincs.review"), listed(3, { id: 999, login: "mallory" }, null)])
      : undefined);
    const pulls = await githubPort(makeGh(f), REPO).listPulls({ state: "open", per_page: 50, page: 1 });
    const trusted = (ids: number[]) => pulls.map((p) => isTrustedMaintainerPull(p, { ids: new Set(ids), logins: new Set() }));
    expect(trusted([100])).toEqual([true, false, false]);
    expect(trusted([])).toEqual([true, false, false]);
  });

  it("preserves exact GitHub error identity across REST and GraphQL port calls", async () => {
    const errors = [
      new GitHubError(500, "GET", `/repos/${REPO}/pulls`, "server error"),
      new RateLimitedError(30_000, "core"),
      new BudgetExhaustedError(10),
    ];
    for (const expected of errors) {
      const gh = makeGh(fakeFetch());
      vi.spyOn(gh, "request").mockRejectedValue(expected);
      vi.spyOn(gh, "graphql").mockRejectedValue(expected);
      const port = githubPort(gh, REPO);
      await expect(port.listPulls({ state: "open", per_page: 50, page: 1 })).rejects.toBe(expected);
      await expect(port.listDiscussions({ category: "findings", first: 10 })).rejects.toBe(expected);
    }
  });
});

describe("makeSweeperHandlerEffect (TestClock & orchestration)", () => {
  it("handles BaseBranchMissingError cleanly, logs sweeper.base-missing only, and leaks no secrets", async () => {
    const scratchDir = makeScratchDir();
    const lines: string[] = [];
    const secretValue = "super-secret-hmac-key-never-log";
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/git/ref/heads/main`) {
        return jsonResponse({ message: "Git Repository is empty." }, 409);
      }
      return undefined;
    });
    const store = new MemoryObjectStore();
    const handle = makeSweeperHandlerEffect(BASE_ENV, {
      secrets: new StaticSecrets({ "arn:hmac": secretValue }),
      invoker: new FakeInvoker(),
      store,
      tokens: { token: async () => "ghs_secret_token_never_log" },
      fetch: f,
      sleep: async () => {},
      scratchDir,
      logger: makeLogger({ fn: "sweeper" }, (line) => void lines.push(line)),
    });

    const result = await runWithTestClock(handle());
    expect(result).toEqual({
      phase: "discussions",
      done: false,
      relabelled: 0,
      warned: [],
      closed: [],
      calls: 1,
      skipped: "base-missing",
    });

    const parsed = lines.map((l) => JSON.parse(l) as { level: string; msg: string; branch?: string; status?: number });
    expect(parsed).toEqual([
      expect.objectContaining({ level: "warn", msg: "sweeper.base-missing", branch: "main", status: 409 }),
    ]);
    expect(lines.join("\n")).not.toContain(secretValue);
    expect(lines.join("\n")).not.toContain("ghs_secret_token_never_log");
  });

  it("propagates non-BaseBranchMissingError failures with exact identity without logging sweeper.done", async () => {
    const scratchDir = makeScratchDir();
    const lines: string[] = [];
    const boom = new Error("s3 checkpoint unavailable");
    const store = new MemoryObjectStore();
    vi.spyOn(store, "get").mockRejectedValue(boom);

    const run = makeSweeperHandler(BASE_ENV, {
      secrets: new StaticSecrets({ "arn:hmac": "hmac" }),
      invoker: new FakeInvoker(),
      store,
      tokens: { token: async () => "fake" },
      fetch: fakeFetch(),
      scratchDir,
      logger: makeLogger({ fn: "sweeper" }, (line) => void lines.push(line)),
    });

    await expect(run()).rejects.toBe(boom);
    expect(lines).toEqual([]);
  });

  it("uses Effect Clock for fallback deadline and postEvent delivery ID date", async () => {
    const scratchDir = makeScratchDir();
    const fixedNowMs = Date.parse("2026-12-14T15:30:00Z");
    const store = new MemoryObjectStore();
    // Pre-seed checkpoint in prs phase with a 4-day-old merge conflict so PR #7 closes immediately.
    await store.put(
      "audit",
      "sweeper/state.json",
      JSON.stringify({
        version: 1,
        day: "2026-12-14",
        phase: "prs",
        cursor: "1",
        conflict_since: { "7": "2026-12-10T00:00:00.000Z" },
      }),
    );

    const deliveredIds: string[] = [];
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/pulls`) {
        return jsonResponse([
          { number: 7, draft: false, head: { sha: SHA, ref: "p/proposal" }, labels: [{ name: "hygiene:conflict" }, { name: "kind:proposal" }] },
        ]);
      }
      if (req.url.pathname === `/repos/${REPO}/commits/${SHA}/check-runs`) {
        return jsonResponse({ check_runs: [] });
      }
      if (req.url.pathname === `/repos/${REPO}/pulls/7`) {
        if (req.method === "GET") return jsonResponse({ mergeable: false, mergeable_state: "dirty" });
        if (req.method === "PATCH") return jsonResponse({ number: 7, state: "closed" });
      }
      if (req.url.origin === API && req.url.pathname === "/internal/events") {
        const delivery = req.headers["x-shrincs-delivery"];
        if (delivery) deliveredIds.push(delivery);
        return jsonResponse({ ok: true }, 200);
      }
      return undefined;
    });

    const handle = makeSweeperHandlerEffect(BASE_ENV, {
      secrets: new StaticSecrets({ "arn:hmac": "test-hmac-secret" }),
      invoker: new FakeInvoker(),
      store,
      tokens: { token: async () => "fake" },
      fetch: f,
      sleep: async () => {},
      scratchDir,
      logger: silentLogger,
    });

    const result = await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(fixedNowMs);
      return yield* handle();
    }));

    expect(result).toMatchObject({
      phase: "done",
      done: true,
      closed: [{ pr: 7, reason: "conflict-unresolved" }],
    });
    expect(deliveredIds).toEqual(["sweeper-prclosed-7-2026-12-14"]);
  });

  it("closes as stale from the first gate run on the head, though re-evaluations posted newer failing runs", async () => {
    const scratchDir = makeScratchDir();
    const fixedNowMs = Date.parse("2026-12-14T15:30:00Z");
    const store = new MemoryObjectStore();
    await store.put("audit", "sweeper/state.json", JSON.stringify({ version: 1, day: "2026-12-14", phase: "prs", cursor: "1", conflict_since: {} }));
    const summary = "```\nstatus: failure\nreasons: schema\nerrors: 1\nflags: 0\n```";
    // The first failing run is 8 days old; the sweeper's own stale-warning label and later edits re-ran the gate since.
    const run = (id: number, daysAgo: number) => ({
      id, head_sha: SHA, status: "completed", conclusion: "failure", started_at: new Date(fixedNowMs - daysAgo * 86_400_000).toISOString(),
      app: { slug: "shrincs-review-bot" }, external_id: "pr:7", output: { summary },
    });
    const runs = [run(1, 8), run(2, 4), run(3, 0.01)];
    const listed: (string | null)[] = [];
    const deliveredIds: string[] = [];
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/pulls`) {
        return jsonResponse([{ number: 7, draft: false, head: { sha: SHA, ref: "p/proposal" }, labels: [{ name: "hygiene:stale-warning" }, { name: "kind:proposal" }] }]);
      }
      if (req.url.pathname === `/repos/${REPO}/commits/${SHA}/check-runs`) {
        // As GitHub: `latest` (the default) lists only the newest run of the name, `all` lists every run.
        listed.push(req.url.searchParams.get("filter"));
        const all = req.url.searchParams.get("filter") === "all";
        return jsonResponse({ total_count: all ? runs.length : 1, check_runs: all ? [...runs].reverse() : [runs[2]] });
      }
      if (req.url.pathname === `/repos/${REPO}/pulls/7`) {
        if (req.method === "GET") return jsonResponse({ mergeable: true, mergeable_state: "clean" });
        if (req.method === "PATCH") return jsonResponse({ number: 7, state: "closed" });
      }
      if (req.method === "DELETE" && req.url.pathname === `/repos/${REPO}/issues/7/labels/hygiene%3Astale-warning`) return jsonResponse([]);
      if (req.url.origin === API && req.url.pathname === "/internal/events") {
        const delivery = req.headers["x-shrincs-delivery"];
        if (delivery) deliveredIds.push(delivery);
        return jsonResponse({ ok: true }, 200);
      }
      return undefined;
    });
    const handle = makeSweeperHandlerEffect(BASE_ENV, {
      secrets: new StaticSecrets({ "arn:hmac": "test-hmac-secret" }),
      invoker: new FakeInvoker(),
      store,
      tokens: { token: async () => "fake" },
      fetch: f,
      sleep: async () => {},
      scratchDir,
      logger: silentLogger,
    });
    const result = await runWithTestClock(Effect.gen(function* () {
      yield* TestClock.setTime(fixedNowMs);
      return yield* handle();
    }));
    expect(listed).toEqual(["all"]);
    expect(result).toMatchObject({ done: true, closed: [{ pr: 7, reason: "stale" }] });
    expect(deliveredIds).toEqual(["sweeper-prclosed-7-2026-12-14"]);
  });

  it("stops cleanly when TestClock advances past fallback DEFAULT_LAMBDA_DEADLINE_MS safety margin", async () => {
    const scratchDir = makeScratchDir();
    const store = new MemoryObjectStore();
    await store.put(
      "audit",
      "sweeper/state.json",
      JSON.stringify({ version: 1, day: "2026-12-14", phase: "prs", cursor: "1", conflict_since: {} }),
    );
    const pullCalls: number[] = [];
    const handle = makeSweeperHandlerEffect(BASE_ENV, {
      secrets: new StaticSecrets({ "arn:hmac": "test-hmac-secret" }),
      invoker: new FakeInvoker(),
      store,
      tokens: { token: async () => "fake" },
      fetch: fakeFetch((req) => {
        if (req.url.pathname === `/repos/${REPO}/pulls`) {
          pullCalls.push(1);
          return jsonResponse([]);
        }
        return undefined;
      }),
      sleep: async () => {},
      scratchDir,
      logger: silentLogger,
    });

    const originalGet = store.get.bind(store);
    const readingState = Latch.makeUnsafe(false);
    let releaseState!: () => void;
    vi.spyOn(store, "get").mockImplementationOnce(async (bucket, key) => {
      readingState.openUnsafe();
      await new Promise<void>((resolve) => { releaseState = resolve; });
      return originalGet(bucket, key);
    });

    await runWithTestClock(Effect.gen(function* () {
      expect(DEFAULT_LAMBDA_DEADLINE_MS).toBe(600_000);
      yield* TestClock.setTime(Date.parse("2026-12-14T10:00:00Z"));
      const fiber = yield* Effect.forkChild(handle());
      yield* readingState.await;
      // Advance virtual clock past fallback deadline minus MIN_REMAINING_MS with no LambdaContext.
      yield* TestClock.adjust(DEFAULT_LAMBDA_DEADLINE_MS - (MIN_REMAINING_MS - 1));
      releaseState();

      const r1 = yield* Fiber.join(fiber);
      expect(r1).toMatchObject({ done: false, calls: 0, phase: "prs" });
      expect(pullCalls).toHaveLength(0);

      // Context.getRemainingTimeInMillis takes precedence when provided.
      const r2 = yield* handle(undefined, { getRemainingTimeInMillis: () => MIN_REMAINING_MS - 1 });
      expect(r2).toMatchObject({ done: false, calls: 0, phase: "prs" });
      expect(pullCalls).toHaveLength(0);

      // BaseBranchMissingError identity check.
      expect(new BaseBranchMissingError("main", 404)).toBeInstanceOf(BaseBranchMissingError);
    }));
  });

  it("logs startup cleanup of leaked sweeper-* trees through the handler logger", async () => {
    const scratchDir = makeScratchDir();
    const stale = join(scratchDir, "sweeper-old");
    mkdirSync(stale);
    writeFileSync(join(stale, "finding.md"), "xyz"); // 3 bytes
    const lines: string[] = [];
    const tarball = minimalMainTarGz();
    const f = fakeFetch((req) => {
      if (req.url.pathname === `/repos/${REPO}/git/ref/heads/main`) return jsonResponse({ object: { sha: SHA } });
      if (req.url.pathname === `/repos/${REPO}/tarball/${SHA}`) return new Response(new Uint8Array(tarball), { status: 200 });
      if (req.url.pathname === "/graphql") {
        const { query } = JSON.parse(req.body) as { query: string };
        if (query.includes("discussionCategories")) {
          return jsonResponse({ data: { repository: { id: "R_1", discussionCategories: { nodes: [{ id: "C_fnd", slug: "findings" }] } } } });
        }
        return jsonResponse({ data: { repository: { discussions: { nodes: [], pageInfo: { endCursor: null, hasNextPage: false } } } } });
      }
      if (req.url.pathname === `/repos/${REPO}/pulls`) return jsonResponse([]);
      return undefined;
    });
    const handle = makeSweeperHandlerEffect(BASE_ENV, {
      secrets: new StaticSecrets({ "arn:hmac": "test-hmac-secret" }),
      invoker: new FakeInvoker(),
      store: new MemoryObjectStore(),
      tokens: { token: async () => "fake" },
      fetch: f,
      sleep: async () => {},
      scratchDir,
      logger: makeLogger({ fn: "sweeper" }, (line) => void lines.push(line)),
    });

    const result = await runWithTestClock(handle());
    expect(result).toMatchObject({ phase: "done", done: true });
    const parsed = lines.map((l) => JSON.parse(l) as { msg: string; dirs?: number; bytes?: number; failed?: number });
    expect(parsed).toEqual(expect.arrayContaining([
      expect.objectContaining({ msg: "sweeper.scratch_cleanup", dirs: 1, bytes: 3, failed: 0 }),
    ]));
    expect(readdirSync(scratchDir)).toEqual([]);
  });
});
