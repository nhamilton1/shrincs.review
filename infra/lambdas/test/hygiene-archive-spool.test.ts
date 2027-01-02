// ArchiveCheckout's block spool: decoded blocks must not outlive the read cache inside one synchronous job (the base
// build is one job of minutes), and its read counters must describe the reads.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v8 from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { ArchiveCheckout } from "../hygiene/archive-checkout.ts";

v8.setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A spooled checkout of `n` markdown files of `size` bytes each, sealed like a base. */
function spooled(n: number, size: number): { checkout: ArchiveCheckout; paths: string[]; body: (i: number) => Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "hygiene-spool-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  const checkout = new ArchiveCheckout(root, 512 * 1024 * 1024, undefined, dir);
  const body = (i: number) => Buffer.alloc(size, `record ${i} `);
  const paths: string[] = [];
  for (let i = 0; i < n; i++) {
    const p = join(root, "findings", `FND-${String(i).padStart(6, "0")}`, "finding.md");
    checkout.add(p, body(i));
    paths.push(p);
  }
  checkout.seal();
  return { checkout, paths, body };
}

describe("ArchiveCheckout spool reads", () => {
  it("keeps no decoded block alive past the read cache within one synchronous job", () => {
    // 256 files of 100 KiB: ~50 blocks of 512 KiB (25 MiB decoded). The read cache holds 4 blocks (2 MiB).
    const { checkout, paths } = spooled(256, 100 * 1024);
    gc();
    const before = process.memoryUsage().arrayBuffers;
    let sum = 0;
    for (const p of paths) sum += checkout.readBytes(p)[0]!;
    gc();
    const heldMb = (process.memoryUsage().arrayBuffers - before) / 2 ** 20;
    expect(sum).toBeGreaterThan(0);
    // With a WeakRef per read, every decoded block stayed until the job ended (~25 MiB here).
    expect(heldMb).toBeLessThan(6);
    checkout.close();
  });

  it("returns the right bytes, the same Buffer for a repeated read, and counts each block decoded once in order", () => {
    const { checkout, paths, body } = spooled(64, 100 * 1024);
    for (let i = 0; i < paths.length; i++) expect(checkout.readBytes(paths[i]!).equals(body(i))).toBe(true);
    const s = checkout.spoolStats!;
    expect(s.blocks).toBeGreaterThan(10);
    expect(s.misses).toBe(s.blocks_read);
    expect(s.redecodes).toBe(0);
    expect(s.blocks_read).toBe(s.blocks);
    expect(s.decoded_mb).toBeGreaterThan(0);
    const again = checkout.readBytes(paths[10]!);
    expect(checkout.readBytes(paths[10]!)).toBe(again);
    expect(checkout.spoolStats!.memo_hits).toBe(1);
    checkout.close();
  });

  it("re-decodes a block read again after it left the cache, and counts it", () => {
    const { checkout, paths } = spooled(64, 100 * 1024);
    checkout.readBytes(paths[0]!);
    for (const p of paths.slice(30)) checkout.readBytes(p);
    checkout.readBytes(paths[0]!);
    expect(checkout.spoolStats!.redecodes).toBe(1);
    checkout.close();
  });
});
