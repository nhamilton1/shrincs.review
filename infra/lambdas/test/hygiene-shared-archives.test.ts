// Base archives shared through S3 (2026-12-24): after each merge-train push every warm hygiene instance downloaded
// the whole 442 MB archive from GitHub again. The first instance now uploads it and the others read that copy.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeadTrees, StepTimes } from "../hygiene/adapters.ts";
import { s3SharedArchives, sharedArchiveKey, teeToFile, type SharedArchives } from "../hygiene/shared-archives.ts";
import type { GitHubClient } from "../lib/github.ts";

const BASE = "b".repeat(40);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "hygiene-shared-archives-"));
  dirs.push(d);
  return d;
}

function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const h = Buffer.alloc(512);
    h.write(`repo/${name}`, 0, 100, "utf8");
    h.write("0000644\0", 100, 8, "ascii");
    h.write("0000000\0", 108, 8, "ascii");
    h.write("0000000\0", 116, 8, "ascii");
    h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    h.write("00000000000\0", 136, 12, "ascii");
    h.fill(0x20, 148, 156);
    h.write("0", 156, 1, "ascii");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i]!;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function stream(bytes: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(new Uint8Array(bytes.subarray(i, i + 7)));
      c.close();
    },
  });
}

const MAIN = { "tasks/TASK-000001/task.md": "one\n", "graveyard/GRV-000001.md": "two\n", "rust-api/src/lib.rs": "skipped\n" };

function github(bytes = tarGz(MAIN)) {
  const downloadArchive = vi.fn(async () => ({ body: stream(bytes) }));
  return { gh: { downloadArchive } as unknown as GitHubClient, downloadArchive, bytes };
}

/** An in-memory `SharedArchives` that records what was put. `claimed`: another instance already claimed the download. */
function memoryArchives(initial?: Buffer, putFails = false, claimed = false) {
  const stored = new Map<string, Buffer>();
  if (initial) stored.set(BASE, initial);
  const puts: Buffer[] = [];
  let gets = 0;
  const archives: SharedArchives = {
    waitMs: 50,
    pollMs: 5,
    claim: () => Effect.succeed(!claimed),
    get: (sha) => Effect.sync(() => {
      gets++;
      return stored.has(sha) ? stream(stored.get(sha)!) : undefined;
    }),
    put: (sha, file) =>
      Effect.suspend(() => {
        if (putFails) return Effect.fail(new Error("s3 down"));
        const bytes = readFileSync(file);
        puts.push(bytes);
        stored.set(sha, bytes);
        return Effect.succeed("stored" as const);
      }),
  };
  return { archives, stored, puts, gets: () => gets };
}

function trees(gh: GitHubClient, dir: string, archives: SharedArchives, times = new StepTimes()) {
  return { trees: new HeadTrees(gh, dir, undefined, times, undefined, undefined, undefined, archives), times };
}

describe("shared base archives", () => {
  it("uploads the GitHub archive byte for byte when there is no copy, and leaves no file behind", async () => {
    const dir = scratch();
    const { gh, downloadArchive, bytes } = github();
    const shared = memoryArchives();
    const { trees: t, times } = trees(gh, dir, shared.archives);
    const checkout = await Effect.runPromise(t.loadBaseCheckoutEffect(BASE));
    expect(checkout.read(join(checkout.root, "tasks/TASK-000001/task.md"))).toBe("one\n");
    expect(checkout.exists(join(checkout.root, "rust-api/src/lib.rs"))).toBe(false);
    expect(downloadArchive).toHaveBeenCalledTimes(1);
    expect(shared.puts).toEqual([bytes]);
    expect(Object.keys(times.report())).toEqual(expect.arrayContaining(["archive_shared_miss", "archives", "archive_shared_stored"]));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("reads the shared copy instead of GitHub", async () => {
    const dir = scratch();
    const { gh, downloadArchive } = github();
    const shared = memoryArchives(tarGz(MAIN));
    const { trees: t, times } = trees(gh, dir, shared.archives);
    const checkout = await Effect.runPromise(t.loadBaseCheckoutEffect(BASE));
    expect(checkout.read(join(checkout.root, "graveyard/GRV-000001.md"))).toBe("two\n");
    expect(downloadArchive).not.toHaveBeenCalled();
    expect(shared.puts).toEqual([]);
    expect(times.report()).toHaveProperty("archive_shared_hit");
  });

  it("falls back to GitHub, into an emptied checkout, when the shared copy does not unpack", async () => {
    const dir = scratch();
    const { gh, downloadArchive } = github();
    // Cut short after its first file: that file reaches the checkout before the error.
    const whole = tarGz({ "tasks/TASK-000009/task.md": "stale\n", ...MAIN });
    const shared = memoryArchives(whole.subarray(0, whole.length - 20));
    const { trees: t, times } = trees(gh, dir, shared.archives);
    const checkout = await Effect.runPromise(t.loadBaseCheckoutEffect(BASE));
    expect(downloadArchive).toHaveBeenCalledTimes(1);
    expect(checkout.exists(join(checkout.root, "tasks/TASK-000009/task.md"))).toBe(false);
    expect(checkout.read(join(checkout.root, "tasks/TASK-000001/task.md"))).toBe("one\n");
    expect(times.report()).toHaveProperty("archive_shared_bad");
  });

  it("keeps the checkout when the upload fails", async () => {
    const dir = scratch();
    const { gh } = github();
    const shared = memoryArchives(undefined, true);
    const { trees: t, times } = trees(gh, dir, shared.archives);
    const checkout = await Effect.runPromise(t.loadBaseCheckoutEffect(BASE));
    expect(checkout.read(join(checkout.root, "tasks/TASK-000001/task.md"))).toBe("one\n");
    expect(times.report()).toHaveProperty("archive_shared_put_failed");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("waits for the copy of the instance that claimed the download, instead of downloading too", async () => {
    const dir = scratch();
    const { gh, downloadArchive } = github();
    const shared = memoryArchives(undefined, false, true);
    // The claiming instance uploads after the third look.
    const get = shared.archives.get;
    shared.archives.get = (sha) => Effect.suspend(() => {
      if (shared.gets() === 3) shared.stored.set(BASE, tarGz(MAIN));
      return get(sha);
    });
    const { trees: t, times } = trees(gh, dir, shared.archives);
    const checkout = await Effect.runPromise(t.loadBaseCheckoutEffect(BASE));
    expect(checkout.read(join(checkout.root, "tasks/TASK-000001/task.md"))).toBe("one\n");
    expect(downloadArchive).not.toHaveBeenCalled();
    expect(Object.keys(times.report())).toEqual(expect.arrayContaining(["archive_shared_miss", "archive_shared_wait", "archive_shared_waited"]));
  });

  it("downloads it itself when the claimed copy does not come in time", async () => {
    const dir = scratch();
    const { gh, downloadArchive } = github();
    const shared = memoryArchives(undefined, false, true);
    const { trees: t, times } = trees(gh, dir, shared.archives);
    const checkout = await Effect.runPromise(t.loadBaseCheckoutEffect(BASE));
    expect(checkout.read(join(checkout.root, "tasks/TASK-000001/task.md"))).toBe("one\n");
    expect(downloadArchive).toHaveBeenCalledTimes(1);
    expect(shared.gets()).toBeGreaterThan(2);
    expect(times.report()).toHaveProperty("archive_shared_wait_timeout");
  });

  it("is used only for base checkouts of a commit SHA", async () => {
    const dir = scratch();
    const { gh, downloadArchive } = github();
    const shared = memoryArchives(tarGz(MAIN));
    const get = vi.spyOn(shared.archives, "get");
    const { trees: t } = trees(gh, dir, shared.archives);
    await t.root(BASE);
    await Effect.runPromise(t.loadValidationRepoEffect("main", []));
    expect(get).not.toHaveBeenCalled();
    expect(downloadArchive).toHaveBeenCalledTimes(2);
    t.cleanup();
  });
});

describe("s3SharedArchives", () => {
  it("keys by commit SHA, and uploads with If-None-Match so a copy is never replaced", async () => {
    expect(sharedArchiveKey(BASE)).toBe(`archives/${BASE}.tar.gz`);
    expect(() => sharedArchiveKey("../x")).toThrow();
    const file = join(scratch(), "a.tar.gz");
    const src = Buffer.from("archive bytes");
    for await (const _ of teeToFile(stream(src), file)) { /* drain */ }
    expect(readFileSync(file)).toEqual(src);

    // putIfAbsentEffect sends If-None-Match: * and answers false on 412: the object is already there.
    const objects = new Map<string, Buffer>();
    const store = {
      getStreamEffect: vi.fn((_b: string, key: string) => Effect.succeed(key.endsWith(`${BASE}.tar.gz`) ? { body: stream(src) } : undefined)),
      putIfAbsentEffect: vi.fn((_b: string, key: string, body: string | Buffer | Readable, _opts?: { contentType?: string; contentLength?: number }) =>
        Effect.promise(async () => {
          const bytes = typeof body === "string" || Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.concat(await body.toArray());
          if (objects.has(key)) return false;
          objects.set(key, bytes);
          return true;
        })),
    };
    const archives = s3SharedArchives(store as never, "bucket");
    expect(await Effect.runPromise(archives.put(BASE, file))).toBe("stored");
    expect(objects.get(`archives/${BASE}.tar.gz`)).toEqual(src);
    // The archive is streamed from the file with its length, never read into one Buffer: at ~442 MB that pushed a heap
    // already at hygiene's 10 GB limit over it (2026-12-24/25).
    const [, putKey, putBody, putOpts] = store.putIfAbsentEffect.mock.calls[0]!;
    expect(putKey).toBe(`archives/${BASE}.tar.gz`);
    expect(putBody).toBeInstanceOf(Readable);
    expect(putOpts).toEqual({ contentType: "application/gzip", contentLength: src.length });
    expect((putBody as Readable).destroyed).toBe(true);
    // A claim is a conditional put in a two-minute window: the first instance gets it, the others wait.
    expect(await Effect.runPromise(archives.claim(BASE))).toBe(true);
    expect(await Effect.runPromise(archives.claim(BASE))).toBe(false);
    expect([...objects.keys()].filter((k) => k.startsWith(`archives/${BASE}.tar.gz.claim-`))).toHaveLength(1);
    // The empty claim body carries its length: without it the SDK sends no content-length header and warns "Stream of
    // unknown length" on every claim, which was misread as the archive upload during timeout triage (2026-12-28).
    const claimCall = store.putIfAbsentEffect.mock.calls[1]!;
    expect(claimCall[1]).toMatch(new RegExp(`^archives/${BASE}\\.tar\\.gz\\.claim-\\d+$`));
    expect(claimCall[2]).toBe("");
    expect(claimCall[3]).toEqual({ contentType: "text/plain", contentLength: 0 });
    writeFileSync(file, "something else");
    expect(await Effect.runPromise(archives.put(BASE, file))).toBe("present");
    expect(objects.get(`archives/${BASE}.tar.gz`)).toEqual(src);
    expect(await Effect.runPromise(archives.get(BASE))).toBeDefined();
    expect(await Effect.runPromise(archives.get("c".repeat(40)))).toBeUndefined();
    expect(existsSync(file)).toBe(true);
  });
});
