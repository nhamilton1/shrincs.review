import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { SHARD_MERGE_DIRS, SHARD_WORKER_PAGES } from "../../scripts/site/build.ts";
import { NODE_PRIMARY_SHARD_SHARE, partitionItemsForShard } from "../src/lib/route-partition.ts";

const PAGES_ROOT = join(import.meta.dirname, "../src/pages");

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...collectFiles(abs));
    else out.push(abs);
  }
  return out;
}

/** Static output directory prefix before the first dynamic `[param]` segment for a page under `site/src/pages/`. */
function routeOutputDir(pageAbsPath: string): string {
  const rel = relative(PAGES_ROOT, pageAbsPath).split(sep);
  const staticParts: string[] = [];
  for (const seg of rel) {
    if (seg.includes("[")) break;
    staticParts.push(seg);
  }
  return staticParts.join("/");
}

describe("sharded site route merge contract", () => {
  it("merges every output directory produced by a page that calls partitionShardedRoute", () => {
    const shardedPages = collectFiles(PAGES_ROOT).filter((file) =>
      /\bpartitionShardedRoute\s*\(/.test(readFileSync(file, "utf8")),
    );
    expect(shardedPages.length).toBeGreaterThanOrEqual(6);

    const shardedDirs = [...new Set(shardedPages.map(routeOutputDir))].sort();
    const mergedDirs = SHARD_MERGE_DIRS.map((d) => d.split(sep).join("/")).sort();

    for (const dir of shardedDirs) {
      expect(mergedDirs, `scripts/site/build.ts SHARD_MERGE_DIRS is missing sharded route directory "${dir}"`).toContain(dir);
    }
    expect(mergedDirs).toEqual(shardedDirs);

    const shardedRelPages = shardedPages.map((p) => relative(PAGES_ROOT, p).split(sep).join("/")).sort();
    expect([...SHARD_WORKER_PAGES].sort()).toEqual(shardedRelPages);
  });

  it("ensures none of the 6 worker shard pages import atlas.ts, atlas-pages.ts, export.ts, or graph-data.ts", () => {
    for (const rel of SHARD_WORKER_PAGES) {
      const src = readFileSync(join(PAGES_ROOT, rel), "utf8");
      expect(src, rel).not.toMatch(/\/(?:atlas|atlas-pages|export|graph-data)\.ts/);
    }
  });

  it("guards QST-* static paths in questions/[id].astro with isPrimaryShard()", () => {
    const src = readFileSync(join(PAGES_ROOT, "questions/[id].astro"), "utf8");
    expect(src).toMatch(/\bisPrimaryShard\s*\(\s*\)/);
    expect(src).toMatch(/qstPaths\s*=\s*isPrimaryShard\s*\(\s*\)/);
  });

  it("assigns every item to exactly one shard with zero drops and zero duplicates for shardCount 1..8 (weighted and unweighted)", () => {
    for (const primaryShare of [undefined, NODE_PRIMARY_SHARD_SHARE]) {
      for (const n of [0, 1, 7, 13, 100, 1000]) {
        const items = Array.from({ length: n }, (_, i) => i);
        for (let shardCount = 1; shardCount <= 8; shardCount++) {
          const seen = new Map<number, number>();
          const sizes: number[] = [];
          for (let shard = 0; shard < shardCount; shard++) {
            const slice = partitionItemsForShard(items, shard, shardCount, primaryShare);
            sizes.push(slice.length);
            for (const x of slice) {
              expect(seen.has(x), `duplicate item ${x} (n=${n}, shardCount=${shardCount}, share=${String(primaryShare)})`).toBe(false);
              seen.set(x, shard);
            }
          }
          expect(seen.size, `missing items (n=${n}, shardCount=${shardCount}, share=${String(primaryShare)})`).toBe(n);
          for (const x of items) expect(seen.has(x)).toBe(true);

          if (n === 1000 && primaryShare === NODE_PRIMARY_SHARD_SHARE && shardCount >= 3) {
            expect(sizes[0]).toBe(140);
            const expectedWorker = 860 / (shardCount - 1);
            for (let s = 1; s < shardCount; s++) {
              expect(Math.abs(sizes[s]! - expectedWorker)).toBeLessThanOrEqual(1);
            }
          }
        }
      }
    }
  });
});
