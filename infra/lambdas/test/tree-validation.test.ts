// TreeValidation: a warm hygiene instance reuses parsed records between trees and skips a tree it already validated.
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { HeadTrees, TreeValidation, validateHeadTree, type TrustedConfig } from "../hygiene/adapters.ts";
import type { GitHubClient } from "../lib/github.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const FIXTURE = join(REPO, "tests", "fixtures", "content");
const SHA = "a".repeat(40);

function trusted(): TrustedConfig {
  return { sha: "f".repeat(40), policy: loadPolicy(REPO), governance: loadGovernance(REPO) };
}

function trees(): { trees: HeadTrees; root: ReturnType<typeof vi.fn> } {
  const t = new HeadTrees({} as GitHubClient);
  const root = vi.fn<HeadTrees["loadValidationRepo"]>(async (_, issues, cache) => loadRepo(FIXTURE, issues, cache));
  t.loadValidationRepo = root;
  return { trees: t, root };
}

describe("validateHeadTree with TreeValidation", () => {
  it("gives the uncached issues, and does not fetch or validate a tree it already validated", async () => {
    const cfg = trusted();
    const paths = ["tasks/TASK-000001.md", "graph/concepts/CON-a.md"];
    const plain = await validateHeadTree(trees().trees, cfg, SHA, paths);
    const memo = new TreeValidation();
    const t = trees();
    expect(await validateHeadTree(t.trees, cfg, SHA, paths, { memo })).toEqual(plain);
    expect(t.root).toHaveBeenCalledTimes(1);
    const parsed = memo.records.stats.misses;
    expect(await validateHeadTree(t.trees, cfg, SHA, paths, { memo })).toEqual(plain);
    expect(t.root).toHaveBeenCalledTimes(1); // second evaluation of the same tree: no download
    // Another tree with the same files: downloaded and validated, but nothing parsed again.
    expect(await validateHeadTree(t.trees, cfg, "b".repeat(40), paths, { memo })).toEqual(plain);
    expect(t.root).toHaveBeenCalledTimes(2);
    expect(memo.records.stats.misses).toBe(parsed);
  });

  it("validates again when the trusted policy or the day changes", async () => {
    let day = "2026-12-13";
    const memo = new TreeValidation(32, () => day);
    const t = trees();
    const cfg = trusted();
    await validateHeadTree(t.trees, cfg, SHA, [], { memo });
    await validateHeadTree(t.trees, { ...cfg, sha: "e".repeat(40) }, SHA, [], { memo }); // same policy objects, newer main
    expect(t.root).toHaveBeenCalledTimes(1);
    await validateHeadTree(t.trees, trusted(), SHA, [], { memo }); // policy reloaded from changed files: new objects
    expect(t.root).toHaveBeenCalledTimes(2);
    day = "2026-12-14"; // eligibility exceptions expire by date
    await validateHeadTree(t.trees, cfg, SHA, [], { memo });
    expect(t.root).toHaveBeenCalledTimes(3);
  });

  it("validates again when the live tiers change, not when they are only reordered", async () => {
    const memo = new TreeValidation();
    const t = trees();
    const cfg = trusted();
    await validateHeadTree(t.trees, cfg, SHA, [], { memo, tiers: new Map([[1, "T1"], [2, "T2"]]) });
    await validateHeadTree(t.trees, cfg, SHA, [], { memo, tiers: new Map([[2, "T2"], [1, "T1"]]) });
    expect(t.root).toHaveBeenCalledTimes(1);
    await validateHeadTree(t.trees, cfg, SHA, [], { memo, tiers: new Map([[1, "T2"], [2, "T2"]]) });
    expect(t.root).toHaveBeenCalledTimes(2);
  });

  it("keeps at most maxResults trees", () => {
    const memo = new TreeValidation(2);
    const cfg = trusted();
    for (const c of ["1", "2", "3"]) memo.set(c.repeat(40), cfg, []);
    expect(memo.get("1".repeat(40), cfg)).toBeUndefined();
    expect(memo.get("3".repeat(40), cfg)).toEqual([]);
  });
});
