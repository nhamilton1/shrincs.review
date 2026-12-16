// Content sync from main (ADR 0031): fetch, verify, import, swap; keep the last good content on any failure.
import { ChildProcess, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { loadRepo } from "@shrincs/checker";
import { ApiLoad } from "../src/api-load.ts";
import { startApiWorkers } from "../src/api-workers.ts";
import { bootContentRoot, ContentSync, GitHubContentFetcher, type CommitInfo, type ContentFetcher } from "../src/contentsync.ts";
import { ContentSyncRuntime } from "../src/contentsync-runtime.ts";
import { taskRow } from "../src/tasks.ts";
import { FIXTURE, REAL_ROOT, makeEnv } from "./helpers.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const tmps: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "csync-"));
  tmps.push(d);
  return d;
};
const clockScopes: Scope.Closeable[] = [];
/** A TestClock outside any test fiber: ContentSync reads it directly and forks its gap timer under it. */
function testClock(): TestClock.TestClock {
  const scope = Scope.makeUnsafe();
  clockScopes.push(scope);
  return Effect.runSync(TestClock.make().pipe(Scope.provide(scope)));
}
/** Advance the TestClock, waking due gap timers, then let the sync each one starts settle. */
async function adjust(clock: TestClock.TestClock, millis: number): Promise<void> {
  await Effect.runPromise(clock.adjust(millis));
  await new Promise<void>((resolve) => setImmediate(resolve));
}
/** Armed gap timers are pending TestClock sleeps. */
const armedTimers = (clock: TestClock.TestClock): number => clock.stateUnsafe().sleeps.length;
afterEach(() => {
  vi.useRealTimers();
  for (const scope of clockScopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void));
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The fixture repo plus policy/ and config/ from the real repo, i.e. a loadable content root. */
function contentTree(extraTask?: string): string {
  const d = tmp();
  cpSync(FIXTURE, d, { recursive: true });
  cpSync(join(REAL_ROOT, "policy"), join(d, "policy"), { recursive: true });
  cpSync(join(REAL_ROOT, "config"), join(d, "config"), { recursive: true });
  if (extraTask) {
    const src = readFileSync(join(FIXTURE, "tasks", "TASK-000001.md"), "utf8").replace("TASK-000001", extraTask).replace("Area review of the signing state machine", "Synced task");
    writeFileSync(join(d, "tasks", `${extraTask}.md`), src);
  }
  return d;
}

function tarOf(tree: string, top: string): Uint8Array {
  const stage = tmp();
  cpSync(tree, join(stage, top), { recursive: true });
  const out = join(tmp(), "c.tar.gz");
  const r = spawnSync("tar", ["-czf", out, "-C", stage, top]);
  expect(r.status).toBe(0);
  return readFileSync(out);
}

class StubFetcher implements ContentFetcher {
  head: CommitInfo | null = null;
  tars = new Map<string, Uint8Array>();
  dates = new Map<string, string>();
  calls = 0;
  async latest(): Promise<CommitInfo | null> {
    this.calls++;
    return this.head;
  }
  async commit(sha: string): Promise<CommitInfo> {
    this.calls++;
    return { sha, date: this.dates.get(sha) ?? "2026-12-11T03:00:00Z" };
  }
  async tarball(sha: string): Promise<Uint8Array> {
    const t = this.tars.get(sha);
    if (!t) throw new Error("HTTP 404");
    return t;
  }
}

function setup(minGapMs = 0, throwOnLog = false, runtime?: Partial<ContentSyncRuntime.Interface>, clock?: Clock.Clock, load?: ApiLoad) {
  const env = makeEnv();
  const stateDir = join(tmp(), "content");
  const f = new StubFetcher();
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
    if (throwOnLog) throw new Error("injected logger failure");
  };
  const sync = new ContentSync(
    env.ctx,
    { stateDir, fetcher: f, minGapMs, log, ...(runtime ? { runtime: ContentSyncRuntime.make(runtime) } : {}), ...(clock ? { clock } : {}), ...(load ? { load } : {}) },
    { sha: SHA_A, date: "2026-12-10T16:00:00Z" },
  );
  env.ctx.contentSync = sync;
  return { env, stateDir, f, sync, lines };
}

describe("content sync (ADR 0031)", () => {
  it("reclaims only dead owners' extraction directories even on an unchanged poll", async () => {
    const dead = process.pid + 1, live = process.pid + 2, denied = process.pid + 3;
    const probe = vi.fn((pid: number) => {
      if (pid === live) return;
      throw Object.assign(new Error("probe"), { code: pid === denied ? "EPERM" : "ESRCH" });
    });
    const { sync, stateDir } = setup(0, false, { probePid: probe });
    const prefix = `.tmp-${SHA_B}-`;
    const stale = join(stateDir, `${prefix}${dead}`);
    mkdirSync(stale, { recursive: true });
    const keep = [
      `${prefix}${process.pid}`, `${prefix}${live}`, `${prefix}${denied}`,
      `${prefix}0`, `${prefix}0${dead}`, `${prefix}2147483648`, `${prefix}${dead}.old`, `.tmp-abc-${dead}`,
    ];
    for (const name of keep) mkdirSync(join(stateDir, name));
    const target = tmp();
    writeFileSync(join(target, "keep"), "untouched");
    symlinkSync(target, join(stale, "nested"));
    const link = `.tmp-${SHA_A}-${dead}`;
    symlinkSync(target, join(stateDir, link));
    const file = `.tmp-${SHA_C}-${dead}`;
    writeFileSync(join(stateDir, file), "keep");
    expect(await sync.sync()).toEqual({ status: "unchanged", sha: SHA_A });
    expect(probe.mock.calls.sort()).toEqual([[dead], [live], [denied]].sort());
    expect(readdirSync(stateDir).sort()).toEqual([...keep, link, file].sort());
    expect(readlinkSync(join(stateDir, link))).toBe(target);
    expect(readFileSync(join(target, "keep"), "utf8")).toBe("untouched");
  });

  it("stop before dispatch drops queued and late zero-gap pushes without touching SQLite", async () => {
    const { sync, env, f, lines } = setup();
    const settle = vi.fn();
    (f as ContentFetcher).settle = settle;
    const prepare = vi.spyOn(env.ctx.db, "prepare");
    try {
      const first = sync.sync();
      sync.trigger(SHA_B);
      sync.stop();
      await sync.drain();
      sync.trigger(SHA_C);
      expect(await sync.sync()).toMatchObject({ status: "failed" });
      expect(await first).toMatchObject({ status: "failed", error: "content sync cancelled" });
      expect(settle).toHaveBeenCalledExactlyOnceWith(false);
      expect(f.calls).toBe(0);
      expect(lines).toEqual([]);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
    }
  });

  it("stop aborts the GitHub tarball body and drain removes its workspace", async () => {
    const { env, stateDir } = setup();
    let started!: (signal: AbortSignal) => void;
    const downloading = new Promise<AbortSignal>((resolve) => { started = resolve; });
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ sha: SHA_B }))
      .mockImplementationOnce(async (_, init) => {
        started(init!.signal!);
        return new Response(new ReadableStream());
      });
    const sync = new ContentSync(env.ctx, { stateDir, fetcher: new GitHubContentFetcher("owner/repo", null, undefined, fetchFn) });
    const first = sync.sync();
    const signal = await Promise.race([downloading, first.then(() => { throw new Error("sync ended before download"); })]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(false);
    sync.stop();
    await sync.drain();
    expect(signal.aborted).toBe(true);
    expect(await first).toMatchObject({ status: "failed", error: "content sync cancelled" });
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("kills tar and waits for close before removing the extraction directory", async () => {
    let started!: () => void;
    const extracting = new Promise<void>((resolve) => { started = resolve; });
    const child = Object.assign(new ChildProcess(), { stderr: new PassThrough(), kill: vi.fn(() => true) }) as unknown as ContentSyncRuntime.TarChildProcess;
    const spawn = vi.fn<ContentSyncRuntime.Interface["spawn"]>(() => {
      started();
      return child;
    });
    const { sync, stateDir, f } = setup(0, false, { spawn });
    f.tars.set(SHA_B, new Uint8Array());
    const first = sync.sync(SHA_B);
    await Promise.race([extracting, first.then(() => { throw new Error("sync ended before extraction"); })]);
    sync.stop();
    const finished = vi.fn();
    const drained = sync.drain().then(finished);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(finished).not.toHaveBeenCalled();
    expect(readdirSync(stateDir)).toEqual([expect.stringMatching(/^\.tmp-/)]);
    child.emit("close", null, "SIGKILL");
    await drained;
    expect(await first).toMatchObject({ status: "failed", error: "content sync cancelled" });
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it.each([true, false])("joins the cooperative reader without publishing after stop (cached: %s)", async (cached) => {
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { sync, env, f, stateDir } = setup(0, false, {
      loadRepoAsync: async (root) => {
        started();
        await pending;
        return loadRepo(root);
      },
    });
    const tree = contentTree("TASK-000912");
    if (cached) cpSync(tree, join(stateDir, SHA_B), { recursive: true });
    else f.tars.set(SHA_B, tarOf(tree, `owner-repo-${SHA_B.slice(0, 7)}`));
    try {
      const first = sync.sync(SHA_B);
      await Promise.race([reading, first.then(() => { throw new Error("sync ended before loading"); })]);
      sync.stop();
      const finished = vi.fn();
      const drained = sync.drain().then(finished);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).not.toHaveBeenCalled();
      release();
      await drained;
      expect(await first).toMatchObject({ status: "failed", error: "content sync cancelled" });
      expect(sync.currentSha).toBe(SHA_A);
      expect(taskRow(env.ctx, "TASK-000912")).toBeFalsy();
      expect(readdirSync(stateDir)).toEqual(cached ? [SHA_B] : []);
    } finally {
      release();
    }
  });

  it("closing before the first microtask settles once without fetching or touching SQLite", async () => {
    const { sync, env, f } = setup();
    const settle = vi.fn();
    (f as ContentFetcher).settle = settle;
    const prepare = vi.spyOn(env.ctx.db, "prepare");
    const first = sync.sync();
    sync.trigger(SHA_B);
    await sync.close();
    expect(await first).toMatchObject({ status: "failed", error: "content sync cancelled" });
    expect(settle).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.calls).toBe(0);
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockRestore();
  });

  it("joins a cached reader on close without importing its late result", async () => {
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { sync, env, f, stateDir } = setup(0, false, {
      loadRepoAsync: async (root) => {
        started();
        await pending;
        return loadRepo(root);
      },
    });
    const cached = join(stateDir, SHA_B);
    cpSync(contentTree("TASK-000912"), cached, { recursive: true });
    f.head = { sha: SHA_B, date: "" };
    try {
      const first = sync.sync();
      await reading;
      const finished = vi.fn();
      const closed = sync.close().then(finished);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).not.toHaveBeenCalled();
      release();
      await closed;
      expect(await first).toMatchObject({ status: "failed", error: "content sync cancelled" });
      expect(sync.currentSha).toBe(SHA_A);
      expect(taskRow(env.ctx, "TASK-000912")).toBeFalsy();
    } finally {
      release();
    }
  });

  it.each([false, true])("restores state and keeps the link backup after rollback fails (throwing logger: %s)", async (throwOnLog) => {
    const { sync, env, f, stateDir, lines } = setup(0, throwOnLog);
    const current = join(stateDir, "current");
    const state = join(stateDir, "state.json");
    mkdirSync(stateDir);
    symlinkSync(SHA_A, current);
    writeFileSync(state, "prior");
    f.head = { sha: SHA_B, date: "" };
    f.tars.set(SHA_B, tarOf(contentTree(), `review-${SHA_B.slice(0, 7)}`));
    const exec = env.ctx.db.exec.bind(env.ctx.db);
    const fault = vi.spyOn(env.ctx.db, "exec").mockImplementation((sql) => {
      if (sql === "COMMIT" && readlinkSync(current) === SHA_B) {
        rmSync(current);
        mkdirSync(current); // POSIX rename cannot replace a directory with a symlink.
        throw new Error("injected commit failure");
      }
      return exec(sql);
    });
    try {
      expect(await sync.sync()).toMatchObject({ status: "failed", error: "injected commit failure" });
      expect(readFileSync(state, "utf8")).toBe("prior");
      const backup = readdirSync(stateDir).find((path) => path.startsWith(".publish-"));
      expect(readlinkSync(join(stateDir, backup!, "prior-current"))).toBe(SHA_A);
      expect(lines).toEqual([
        'ALERT content-sync-failed {"msg":"content-sync.rollback_failed","target":"current"}',
        'ALERT content-sync-failed {"msg":"content-sync.failed","stage":"publish","reason":"publish failed"}',
      ]);
      expect(env.ctx.db.prepare("SELECT object, new_state, reason FROM audit WHERE op = 'content.sync'").all()).toEqual([
        { object: SHA_B, new_state: "failed", reason: "publish failed" },
      ]);
      expect(sync.currentSha).toBe(SHA_A);
    } finally {
      fault.mockRestore();
    }
  });

  it("rejects cached symlinks and invalid main SHAs before reading outside the state directory", async () => {
    const { sync, f, stateDir } = setup();
    mkdirSync(stateDir);
    symlinkSync(contentTree(), join(stateDir, SHA_B));
    f.head = { sha: SHA_B, date: "" };
    expect(await sync.sync()).toMatchObject({ status: "failed", error: "cached content is not a directory" });
    f.head = { sha: "../escape", date: "" };
    expect(await sync.sync()).toMatchObject({ status: "failed", error: "invalid commit sha" });
    expect(sync.currentSha).toBe(SHA_A);
  });

  it("rolls back the imported task and removes staging files if the publication audit fails", async () => {
    const { env, sync, f, stateDir } = setup();
    const before = env.ctx.repo;
    env.ctx.db.exec(`CREATE TRIGGER refuse_publish BEFORE INSERT ON audit
      WHEN NEW.op = 'content.sync' AND NEW.new_state = 'imported' BEGIN SELECT RAISE(ABORT, 'publication failed'); END`);
    f.head = { sha: SHA_B, date: "" };
    f.tars.set(SHA_B, tarOf(contentTree("TASK-000912"), `review-${SHA_B.slice(0, 7)}`));
    expect(await sync.sync()).toMatchObject({ status: "failed", error: expect.stringContaining("publication failed") });
    expect(taskRow(env.ctx, "TASK-000912")).toBeFalsy();
    expect(env.ctx.repo).toBe(before);
    expect(sync.currentSha).toBe(SHA_A);
    expect(readdirSync(stateDir)).toEqual([SHA_B]);
  });
  it.each(["fresh", "cached"])("validates a %s project before importing or activating it", async (source) => {
    const { env, stateDir, f } = setup();
    const before = env.ctx.repoRoot;
    const tree = contentTree("TASK-000900");
    if (source === "cached") cpSync(tree, join(stateDir, SHA_B), { recursive: true });
    else f.tars.set(SHA_B, tarOf(tree, `repo-${SHA_B.slice(0, 7)}`));
    const validateProject = vi.fn((root: string) => {
      expect(existsSync(join(root, "config/project.json"))).toBe(true);
      return Effect.fail(new Error("invalid project"));
    });
    const sync = new ContentSync(env.ctx, { stateDir, fetcher: f, log: () => {} }, { sha: SHA_A, validateProject });
    expect(await sync.sync(SHA_B)).toMatchObject({ status: "failed", error: "invalid project" });
    expect(validateProject).toHaveBeenCalledOnce();
    expect(sync.currentSha).toBe(SHA_A);
    expect(env.ctx.repoRoot).toBe(before);
    expect(taskRow(env.ctx, "TASK-000900")).toBeFalsy();
    expect(existsSync(join(stateDir, "current"))).toBe(false);
    expect(existsSync(join(stateDir, SHA_B))).toBe(source === "cached");
  });

  it("imports the latest main into a versioned dir, then swaps current", async () => {
    const { env, stateDir, f, sync } = setup();
    expect(taskRow(env.ctx, "TASK-000900")).toBeFalsy();
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    f.tars.set(SHA_B, tarOf(contentTree("TASK-000900"), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`));
    const out = await sync.sync();
    expect(out.status).toBe("imported");
    expect(taskRow(env.ctx, "TASK-000900")?.title).toBe("Synced task");
    expect(readlinkSync(join(stateDir, "current"))).toBe(SHA_B);
    expect(env.ctx.repoRoot).toBe(join(stateDir, SHA_B));
    expect(env.ctx.repo?.root).toBe(env.ctx.repoRoot);
    expect(JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8")).sha).toBe(SHA_B);
    expect((await sync.sync()).status).toBe("unchanged");
  });

  it("rejects a tarball whose top directory names another commit, and keeps the last good content", async () => {
    const { env, stateDir, f, sync, lines } = setup();
    const before = env.ctx.repoRoot;
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    f.tars.set(SHA_B, tarOf(contentTree("TASK-000901"), `shrincsnet-shrincs.review-${SHA_C.slice(0, 7)}`));
    const out = await sync.sync();
    expect(out.status).toBe("failed");
    expect(env.ctx.repoRoot).toBe(before);
    expect(taskRow(env.ctx, "TASK-000901")).toBeFalsy();
    expect(existsSync(join(stateDir, "current"))).toBe(false);
    expect(lines.some((l) => l.startsWith("ALERT content-sync-failed"))).toBe(true);
  });

  it("rejects content the repo's own loader refuses (malformed front matter)", async () => {
    const { env, f, sync } = setup();
    const tree = contentTree();
    writeFileSync(join(tree, "tasks", "TASK-000902.md"), "---\nid: [unclosed\n---\n");
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    f.tars.set(SHA_B, tarOf(tree, `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`));
    expect((await sync.sync()).status).toBe("failed");
    expect(env.ctx.repoRoot).toBe(FIXTURE);
  });

  it("keeps the last good content when the fetch fails, and never goes back to an older commit", async () => {
    const { env, f, sync } = setup();
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    expect((await sync.sync()).status).toBe("failed"); // no tarball: HTTP 404
    f.head = { sha: SHA_C, date: "2026-12-01T00:00:00Z" };
    expect((await sync.sync()).status).toBe("older");
    expect(env.ctx.repoRoot).toBe(FIXTURE);
  });

  it("an earlier commit date does not block main when the content in use does not contain it", async () => {
    // Merge-queue commits carry the date their group was built, and a release can be cut from a later-dated commit.
    const { env, f, sync } = setup();
    f.tars.set(SHA_C, tarOf(contentTree("TASK-000904"), `shrincsnet-shrincs.review-${SHA_C.slice(0, 7)}`));
    f.head = { sha: SHA_C, date: "2026-12-01T00:00:00Z" };
    const asked: string[] = [];
    (f as ContentFetcher).contains = async (head, sha) => { asked.push(`${head}>${sha}`); return false; };
    expect((await sync.sync()).status).toBe("imported");
    expect(asked).toHaveLength(1);
    expect(taskRow(env.ctx, "TASK-000904")).toBeTruthy();
    // Contained in what is in use: still skipped.
    f.head = { sha: SHA_B, date: "2026-11-30T00:00:00Z" };
    (f as ContentFetcher).contains = async () => true;
    expect((await sync.sync()).status).toBe("older");
  });

  it("a delayed push for a parent dated after its child does not roll the child back", async () => {
    // Merge queue: the child C was built in a group dated before its parent P was committed, so dates run backwards.
    const { env, stateDir, f, sync } = setup();
    const [P, C] = [SHA_B, SHA_C];
    f.dates.set(P, "2026-12-11T05:00:00Z");
    f.dates.set(C, "2026-12-11T04:00:00Z");
    f.tars.set(P, tarOf(contentTree("TASK-000905"), `shrincsnet-shrincs.review-${P.slice(0, 7)}`));
    f.tars.set(C, tarOf(contentTree("TASK-000906"), `shrincsnet-shrincs.review-${C.slice(0, 7)}`));
    const parent = new Map([[P, SHA_A], [C, P]]);
    (f as ContentFetcher).contains = async (head, sha) => {
      for (let h: string | undefined = head; h; h = parent.get(h)) if (h === sha) return true;
      return false;
    };
    expect((await sync.sync(C)).status).toBe("imported"); // C's push arrives first
    expect((await sync.sync(P)).status).toBe("older"); // P's delayed push: C already contains it
    expect(sync.currentSha).toBe(C);
    expect(readlinkSync(join(stateDir, "current"))).toBe(C);
    expect(env.ctx.repoRoot).toBe(join(stateDir, C));
    expect(taskRow(env.ctx, "TASK-000906")).toBeTruthy();
  });

  it("a failed sync is retried by the next poll of an unchanged main, without another push", async () => {
    // GitHubContentFetcher against a fake GitHub: main stays at B with one ETag throughout.
    const env = makeEnv();
    const stateDir = join(tmp(), "content");
    const tgz = tarOf(contentTree("TASK-000907"), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`);
    let compareFails = 1;
    let tarballFails = 1;
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const path = new URL(String(url)).pathname.replace("/repos/shrincsnet/shrincs.review/", "");
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth !== "Bearer t") return new Response("", { status: 401 });
      if (path === "commits/main") {
        const hit = new Headers(init?.headers).get("If-None-Match") === '"e-b"';
        calls.push(`${path} ${hit ? 304 : 200}`);
        if (hit) return new Response(null, { status: 304 });
        return Response.json({ sha: SHA_B, commit: { committer: { date: "2026-12-11T03:00:00Z" } } }, { headers: { etag: '"e-b"' } });
      }
      calls.push(path.split("/")[0] as string);
      if (path === `compare/${SHA_B}...${SHA_A}`) return compareFails-- > 0 ? new Response("", { status: 502 }) : Response.json({ status: "diverged" });
      if (path === `tarball/${SHA_B}`) return tarballFails-- > 0 ? new Response("", { status: 502 }) : new Response(tgz);
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const sync = new ContentSync(env.ctx, { stateDir, fetcher: new GitHubContentFetcher("shrincsnet/shrincs.review", async () => "t", undefined, fetchFn), log: () => {} }, { sha: SHA_A, date: "2026-12-10T16:00:00Z" });
    expect((await sync.sync()).status).toBe("failed"); // the compare fails
    expect((await sync.sync()).status).toBe("failed"); // main again (no 304), then the tarball fails
    expect(taskRow(env.ctx, "TASK-000907")).toBeFalsy();
    expect((await sync.sync()).status).toBe("imported"); // main again, same head, no push in between
    expect(taskRow(env.ctx, "TASK-000907")).toBeTruthy();
    expect(calls).toEqual(["commits/main 200", "compare", "commits/main 200", "compare", "tarball", "commits/main 200", "compare", "tarball"]);
    // Dealt with: now the ETag holds, and an unchanged main costs one conditional request and no compare.
    calls.length = 0;
    expect((await sync.sync()).status).toBe("unchanged");
    expect(calls).toEqual(["commits/main 304"]);
  });

  it("a push event to main triggers a sync of the pushed commit", async () => {
    const { env, f, sync } = setup();
    f.tars.set(SHA_B, tarOf(contentTree("TASK-000903"), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`));
    const res = await env.internal("/internal/events", { type: "push", ref: "refs/heads/main", after: SHA_B });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain(SHA_B);
    await sync.sync(SHA_B); // joins the run the push started
    expect(taskRow(env.ctx, "TASK-000903")).toBeTruthy();
  });

  it("boot uses synced content only when it is newer than the release", () => {
    const rel = tmp();
    mkdirSync(join(rel, "content"));
    writeFileSync(join(rel, "release.json"), JSON.stringify({ git_commit: SHA_A, git_commit_date: "2026-12-11T02:50:00Z" }));
    const state = tmp();
    mkdirSync(join(state, SHA_B));
    writeFileSync(join(state, "state.json"), JSON.stringify({ sha: SHA_B, date: "2026-12-11T03:10:00Z", at: "x" }));
    expect(bootContentRoot(join(rel, "content"), state).source).toBe("synced");
    writeFileSync(join(state, "state.json"), JSON.stringify({ sha: SHA_B, date: "2026-12-11T01:00:00Z", at: "x" }));
    expect(bootContentRoot(join(rel, "content"), state).source).toBe("release");
    writeFileSync(join(rel, "release.json"), JSON.stringify({ git_commit: SHA_A })); // no date: the release wins
    expect(bootContentRoot(join(rel, "content"), state).source).toBe("release");
  });

  it("boot keeps synced merge-queue content whose committer.date is older than release.json when synced_at is newer", () => {
    // Regression: a direct push R at 15:24Z was packaged into release.json, then a merge-queue commit M built at 14:34Z
    // merged and synced at 15:30Z. On restart, bootContentRoot must NOT roll back from M to R.
    const rel = tmp();
    mkdirSync(join(rel, "content"));
    writeFileSync(join(rel, "release.json"), JSON.stringify({ git_commit: SHA_A, git_commit_date: "2026-12-14T15:24:00Z" }));
    const state = tmp();
    mkdirSync(join(state, SHA_B));
    writeFileSync(join(state, "state.json"), JSON.stringify({
      sha: SHA_B,
      date: "2026-12-14T14:34:00Z",
      at: "2026-12-14T15:30:00Z",
      synced_at: "2026-12-14T15:30:00Z",
    }));
    const chosen = bootContentRoot(join(rel, "content"), state);
    expect(chosen).toEqual({
      root: join(state, SHA_B),
      source: "synced",
      sha: SHA_B,
      date: "2026-12-14T14:34:00Z",
    });
    // When a brand-new release C is cut AFTER state.json was synced (16:00Z > 15:30Z), the new release still wins.
    writeFileSync(join(rel, "release.json"), JSON.stringify({ git_commit: SHA_C, git_commit_date: "2026-12-14T16:00:00Z" }));
    expect(bootContentRoot(join(rel, "content"), state).source).toBe("release");
  });

  it("minGapMs: triggers inside the gap collapse into one later run of the latest main", async () => {
    const clock = testClock();
    const { sync, f } = setup(300, false, undefined, clock);
    const latest = vi.spyOn(f, "latest");
    const first = sync.sync();
    sync.trigger(SHA_B);
    await first;
    for (let i = 0; i < 20; i++) sync.trigger(SHA_C);
    await adjust(clock, 299);
    expect(f.calls).toBe(1);
    await adjust(clock, 1);
    await vi.waitFor(() => expect(f.calls).toBe(2));
    expect(latest).toHaveBeenCalledTimes(2);
  });

  it("minGapMs counts from the end of a run longer than the gap, and pushes inside it collapse into one run", async () => {
    const clock = testClock();
    const { sync, f } = setup(300, false, undefined, clock);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let finish!: () => void;
    const latest = vi.spyOn(f, "latest").mockImplementationOnce(() => {
      f.calls++;
      entered();
      return new Promise<null>((resolve) => { finish = () => resolve(null); });
    });
    const first = sync.sync();
    await started;
    await adjust(clock, 1_000); // the run takes longer than the gap
    sync.trigger(SHA_B);
    finish();
    await first;
    for (let i = 0; i < 5; i++) sync.trigger(SHA_C);
    await adjust(clock, 299);
    expect(f.calls).toBe(1);
    await adjust(clock, 1);
    await vi.waitFor(() => expect(f.calls).toBe(2));
    await adjust(clock, 1_000);
    expect(f.calls).toBe(2);
    expect(latest).toHaveBeenCalledTimes(2); // one latest-main lookup for every push in the gap
  });

  it("the first trigger after boot runs at once, and stop during the gap cancels the held run", async () => {
    const clock = testClock();
    const { sync, f } = setup(300, false, undefined, clock);
    sync.trigger();
    expect(armedTimers(clock)).toBe(0);
    await vi.waitFor(() => expect(f.calls).toBe(1));
    sync.trigger(SHA_B);
    expect(armedTimers(clock)).toBe(1);
    sync.stop();
    expect(armedTimers(clock)).toBe(0);
    await adjust(clock, 1_000);
    expect(f.calls).toBe(1);
  });

  it("logs how long an imported run took", async () => {
    const clock = testClock();
    const { f, sync, lines } = setup(0, false, undefined, clock);
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    const tar = tarOf(contentTree(), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`);
    vi.spyOn(f, "tarball").mockImplementationOnce(async () => {
      await Effect.runPromise(clock.adjust(1_234));
      return tar;
    });
    expect((await sync.sync()).status).toBe("imported");
    const imported = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { msg: string; duration_ms?: unknown })
      .find((line) => line.msg === "content-sync.imported");
    expect(imported?.duration_ms).toBe(1_234);
  });

  it("logs how long the fetch, the load and the import each took, and counts the run in the load log", async () => {
    const clock = testClock();
    const cpu = { now: 0, thread: 0 };
    const load = new ApiLoad({ now: () => cpu.now, threadCpu: () => cpu.thread, processCpu: () => 0 });
    let loaded = false;
    // The import is synchronous and a TestClock only moves asynchronously, so the import's time is added on top.
    let importMs = 0;
    const withImport: Clock.Clock = Object.assign(Object.create(clock) as Clock.Clock, {
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + importMs,
      currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + importMs),
    });
    const { env, f, sync, lines } = setup(0, false, {
      loadRepoAsync: async (...args) => {
        await Effect.runPromise(clock.adjust(500));
        const repo = await ContentSyncRuntime.live.loadRepoAsync(...args);
        loaded = true;
        return repo;
      },
    }, withImport, load);
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    const tar = tarOf(contentTree(), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`);
    vi.spyOn(f, "tarball").mockImplementationOnce(async () => {
      await Effect.runPromise(clock.adjust(1_234));
      cpu.now += 1_734; // the download and the load: wall time, and CPU that other work used meanwhile
      cpu.thread += 400;
      return tar;
    });
    // Its first read of the app clock stands in for the work it does.
    const now = env.clock.now.bind(env.clock);
    vi.spyOn(env.clock, "now").mockImplementation(() => {
      if (loaded) {
        loaded = false;
        importMs = 70;
        cpu.now += 70;
        cpu.thread += 60;
      }
      return now();
    });
    expect((await sync.sync()).status).toBe("imported");
    const imported = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { msg: string; duration_ms?: unknown; stage_ms?: unknown })
      .find((line) => line.msg === "content-sync.imported");
    expect(imported?.stage_ms).toEqual({ fetch: 1_234, load: 500, import: 70 });
    expect(imported?.duration_ms).toBe(1_804);
    expect(load.flush().jobs).toEqual({ "content-sync": { n: 1, ms: 1_804, cpu_ms: 60, max_ms: 1_804 } });
    expect((await sync.sync()).status).toBe("unchanged");
    expect(load.flush().jobs).toEqual({});
  });

  it("logs resident and heap memory before the load, after it and after the import", async () => {
    const { f, sync, lines } = setup(0, false);
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    const tar = tarOf(contentTree(), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`);
    vi.spyOn(f, "tarball").mockImplementationOnce(async () => tar);
    const usage = [100, 300, 450].map((mib) => ({ rss: mib * 2 ** 20 * 2, heapTotal: 0, heapUsed: mib * 2 ** 20, external: 0, arrayBuffers: 0 }));
    const memory = vi.spyOn(process, "memoryUsage").mockImplementation(() => usage.shift() ?? { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 });
    try {
      expect((await sync.sync()).status).toBe("imported");
    } finally {
      memory.mockRestore();
    }
    const imported = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { msg: string; memory_mib?: unknown })
      .find((line) => line.msg === "content-sync.imported");
    expect(imported?.memory_mib).toEqual({
      before: { rss: 200, heap: 100 }, loaded: { rss: 600, heap: 300 }, imported: { rss: 900, heap: 450 },
    });
  });

  it("shutdown cancels a held import before a slow HTTP stop and ignores delayed pushes during it", async () => {
    const { sync, f } = setup(300);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* startApiWorkers({
        fetch: async () => new Response(), sweep() {}, contentSync: sync,
        listen: () => ({
          async stop() {
            sync.trigger(SHA_C);
            await vi.advanceTimersByTimeAsync(500);
          },
        }),
      });
      yield* Effect.promise(() => sync.sync());
      sync.trigger(SHA_B);
    })));
    expect(f.calls).toBe(1);
  });

  it("a direct sync supersedes the armed gap timer", async () => {
    const clock = testClock();
    const { sync, f } = setup(300, false, undefined, clock);
    await sync.sync();
    sync.trigger(SHA_B);
    await adjust(clock, 250);
    await sync.sync();
    expect(armedTimers(clock)).toBe(0);
    await adjust(clock, 300);
    expect(f.calls).toBe(2);
  });

  it("drain cancels a held latest-main lookup", async () => {
    const clock = testClock();
    const { sync, f } = setup(300_000, false, undefined, clock);
    await sync.sync();
    sync.trigger(SHA_B);
    expect(armedTimers(clock)).toBe(1);
    await sync.drain();
    expect(armedTimers(clock)).toBe(0);
    await adjust(clock, 300_000);
    expect(f.calls).toBe(1);
  });

  it("drain waits for an active sync without letting its queued push re-arm the timer", async () => {
    const clock = testClock();
    const { sync, f } = setup(300_000, false, undefined, clock);
    let finish!: () => void;
    const pending = new Promise<null>((resolve) => { finish = () => resolve(null); });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const latest = vi.spyOn(f, "latest").mockImplementationOnce(() => {
      entered();
      return pending;
    });
    const commit = vi.spyOn(f, "commit");
    sync.trigger();
    await started;
    sync.trigger(SHA_B);
    const drained = vi.fn();
    const done = sync.drain().then(drained);
    await adjust(clock, 1);
    expect(drained).not.toHaveBeenCalled();
    finish();
    await done;
    expect(armedTimers(clock)).toBe(0);
    await adjust(clock, 300_000);
    expect(latest).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("zero gap: a reentrant sync joins the active run and drain cancels any queued follow-up", async () => {
    const { sync, f } = setup();
    let joined: ReturnType<ContentSync["sync"]> | undefined;
    const settled = vi.fn();
    (f as ContentFetcher).settle = settled;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const latest = vi.spyOn<ContentFetcher, "latest">(f, "latest").mockImplementationOnce(async (signal) => {
      joined = sync.sync();
      sync.trigger(SHA_B);
      sync.trigger();
      entered();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return null;
    });
    const first = sync.sync();
    await started;
    await sync.drain();
    expect(joined).toBe(first);
    expect(latest).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("stop blocks trigger in both zero-gap and minGapMs modes", async () => {
    const zero = setup(0);
    zero.sync.stop();
    zero.sync.trigger(SHA_B);
    zero.sync.trigger();
    await zero.sync.drain();
    expect(zero.f.calls).toBe(0);

    const clock = testClock();
    const gapped = setup(300, false, undefined, clock);
    await gapped.sync.sync();
    expect(gapped.f.calls).toBe(1);
    gapped.sync.stop();
    gapped.sync.trigger(SHA_B);
    expect(armedTimers(clock)).toBe(0);
    await adjust(clock, 1_000);
    expect(gapped.f.calls).toBe(1);
  });

  it("sync clears any armed minGapMs timer so no premature follow-up fires", async () => {
    const clock = testClock();
    const { sync, f } = setup(300, false, undefined, clock);
    await sync.sync();
    sync.trigger(SHA_B); // arms 300ms timer
    expect(armedTimers(clock)).toBe(1);
    await adjust(clock, 200);
    await sync.sync(); // direct sync must clear the armed timer
    expect(armedTimers(clock)).toBe(0);
    expect(f.calls).toBe(2);
    await adjust(clock, 500);
    expect(f.calls).toBe(2);
  });

  it("stop aborts an in-flight tarball download, cleans up .tmp-* dirs, and skips importAndSwap", async () => {
    const { env, stateDir, f, sync, lines } = setup();
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    let tarballStarted!: () => void;
    const started = new Promise<void>((resolve) => { tarballStarted = resolve; });
    let sawSignalAborted = false;
    f.tarball = async (_sha: string, signal?: AbortSignal) => {
      tarballStarted();
      return await new Promise<Uint8Array>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          sawSignalAborted = true;
          reject(new Error("tarball aborted"));
        }, { once: true });
      });
    };
    const running = sync.sync();
    await started;
    // Temp directory was created before tarball() started.
    expect(readdirSync(stateDir).some((d) => d.startsWith(".tmp-"))).toBe(true);
    await sync.drain();
    expect(await running).toMatchObject({ status: "failed", error: "content sync cancelled" });
    expect(sawSignalAborted).toBe(true);
    expect(readdirSync(stateDir).filter((d) => d.startsWith(".tmp-"))).toEqual([]);
    expect(existsSync(join(stateDir, SHA_B))).toBe(false);
    expect(env.ctx.repoRoot).toBe(FIXTURE);
    expect(lines.some((l) => l.startsWith("ALERT content-sync-failed"))).toBe(false);
  });

  it("stop after tarball fetch skips rename and synchronous importAndSwap", async () => {
    const { env, stateDir, f, sync, lines } = setup();
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    const tgz = tarOf(contentTree("TASK-000913"), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`);
    f.tarball = async () => {
      sync.stop();
      return tgz;
    };
    const out = await sync.sync();
    expect(out).toMatchObject({ status: "failed", error: "content sync cancelled" });
    expect(taskRow(env.ctx, "TASK-000913")).toBeFalsy();
    expect(existsSync(join(stateDir, SHA_B))).toBe(false);
    expect(readdirSync(stateDir).filter((d) => d.startsWith(".tmp-"))).toEqual([]);
    expect(lines.some((l) => l.startsWith("ALERT content-sync-failed"))).toBe(false);
  });

  it("re-import skips no-op task UPDATE writes when task definitions are unchanged", async () => {
    const { env, f, sync } = setup();
    const before = taskRow(env.ctx, "TASK-000001")?.imported_at;
    expect(before).toBeTruthy();
    env.clock.advance(60_000);
    f.head = { sha: SHA_B, date: "2026-12-11T03:00:00Z" };
    f.tars.set(SHA_B, tarOf(contentTree("TASK-000912"), `shrincsnet-shrincs.review-${SHA_B.slice(0, 7)}`));
    const out = await sync.sync();
    expect(out.status).toBe("imported");
    expect(taskRow(env.ctx, "TASK-000912")).toBeTruthy();
    expect(taskRow(env.ctx, "TASK-000001")?.imported_at).toBe(before);
  });
});

describe("failure detail in the ALERT and audit row", () => {
  const failedSync = (fetcher: ContentFetcher, clock?: Clock.Clock) => {
    const { ctx } = makeEnv();
    const lines: string[] = [];
    const sync = new ContentSync(ctx, { stateDir: "", fetcher, log: (line) => lines.push(line), clock }, { sha: SHA_A });
    const audit = () => ctx.db.prepare("SELECT reason, data FROM audit WHERE op = 'content.sync'").all();
    return { sync, lines, audit };
  };

  it("names an unavailable read credential", async () => {
    const credential = Object.assign(async () => "unused", {
      getEffect: () => Effect.fail(new Error("broker invoke timed out")),
    });
    const { sync, lines, audit } = failedSync(new GitHubContentFetcher("owner/repo", credential, 30_000, vi.fn<typeof fetch>()));
    const detail = "commits/main: GitHub read credential unavailable";
    expect(await sync.sync()).toEqual({ status: "failed", sha: null, error: detail });
    expect(lines).toEqual([`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", stage: "commit", reason: "commit failed", detail })}`]);
    expect(audit()).toEqual([{ reason: "commit failed", data: JSON.stringify({ kept: SHA_A, detail }) }]);
  });

  it("names a request that never answers within the 30 s timeout", async () => {
    const clock = testClock();
    const requests = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const { sync, lines, audit } = failedSync(new GitHubContentFetcher("owner/repo", null, 30_000, requests), clock);
    const result = sync.sync();
    await vi.waitFor(() => expect(requests).toHaveBeenCalledOnce());
    await adjust(clock, 30_000);
    const detail = "commits/main: request timed out";
    expect(await result).toEqual({ status: "failed", sha: null, error: detail });
    expect(lines).toEqual([`ALERT content-sync-failed ${JSON.stringify({ msg: "content-sync.failed", stage: "commit", reason: "commit failed", detail })}`]);
    expect(audit()).toEqual([{ reason: "commit failed", data: JSON.stringify({ kept: SHA_A, detail }) }]);
  });
});
