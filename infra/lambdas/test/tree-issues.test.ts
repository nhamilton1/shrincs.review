// ADR 0016: follow-up tree-wide errors fail the PR even when they land on a path the PR did not change.
import { describe, expect, it } from "vitest";
import { keepTreeIssues, MergeResultPendingError, resolveMergeResult } from "../hygiene/adapters.ts";
import type { GitHubClient } from "../lib/github.ts";
import type { Issue } from "../../../checker/src/issues.ts";

const i = (path: string, rule: string): Issue => ({ path, rule, message: "m", level: "error" });

describe("keepTreeIssues", () => {
  it("keeps changed-path issues and follow-up tree rules, drops other unrelated issues", () => {
    const issues = [
      i("findings/FND-000010/finding.md", "schema.required"),
      i("findings/FND-000002/finding.md", "schema.required"),
      i("findings/FND-000002/finding.md", "follow-up.rate-limit"),
      i("findings/FND-000001/finding.md", "follow-up.duplicate"),
      i("leads/LEAD-000003.md", "follow-up.promotes-unknown"),
    ];
    expect(keepTreeIssues(issues, ["findings/FND-000010/finding.md"]).map((x) => `${x.path} ${x.rule}`)).toEqual([
      "findings/FND-000010/finding.md schema.required",
      "findings/FND-000002/finding.md follow-up.rate-limit",
      "findings/FND-000001/finding.md follow-up.duplicate",
      "leads/LEAD-000003.md follow-up.promotes-unknown",
    ]);
  });
});

// The gate validates GitHub's test merge commit only when it is a merge of this PR head.
describe("resolveMergeResult", () => {
  const HEAD = "b".repeat(40);
  const BASE = "f".repeat(40);
  const MERGE = "e".repeat(40);
  type Read = { state?: string; head?: string; mergeable?: boolean | null; merge_commit_sha?: string | null };
  function gh(reads: Read[], parents = [BASE, HEAD]) {
    const calls = { pr: 0, sleeps: [] as number[] };
    const client = {
      getPr: async () => {
        const r = reads[Math.min(calls.pr++, reads.length - 1)]!;
        return { state: r.state ?? "open", head: { sha: r.head ?? HEAD }, base: { ref: "main" }, mergeable: r.mergeable, merge_commit_sha: r.merge_commit_sha };
      },
      getCommitParents: async () => parents,
    } as unknown as GitHubClient;
    return { client, calls, sleep: async (ms: number) => void calls.sleeps.push(ms) };
  }

  it("returns the test merge commit when it merges this head, whichever base commit GitHub built it on", async () => {
    const older = gh([{ mergeable: true, merge_commit_sha: MERGE }], ["9".repeat(40), HEAD]);
    expect(await resolveMergeResult(older.client, 5, HEAD, { sleep: older.sleep })).toEqual({ state: "merged", sha: MERGE, baseSha: "9".repeat(40) });
    const g = gh([{ mergeable: true, merge_commit_sha: MERGE }]);
    expect(await resolveMergeResult(g.client, 5, HEAD, { sleep: g.sleep })).toEqual({ state: "merged", sha: MERGE, baseSha: BASE });
    expect(g.calls).toEqual({ pr: 1, sleeps: [] });
  });
  it("reads the PR again while the merge is unknown, and gives up after the configured attempts", async () => {
    const later = gh([{ mergeable: null }, { mergeable: true, merge_commit_sha: MERGE }]);
    expect(await resolveMergeResult(later.client, 5, HEAD, { sleep: later.sleep, delayMs: 7 })).toEqual({ state: "merged", sha: MERGE, baseSha: BASE });
    expect(later.calls).toEqual({ pr: 2, sleeps: [7] });
    const never = gh([{ mergeable: null, merge_commit_sha: MERGE }]);
    await expect(resolveMergeResult(never.client, 5, HEAD, { sleep: never.sleep, attempts: 3 })).rejects.toBeInstanceOf(MergeResultPendingError);
    expect(never.calls.pr).toBe(3);
    const defaults = gh([{ mergeable: null, merge_commit_sha: MERGE }]);
    await expect(resolveMergeResult(defaults.client, 5, HEAD, { sleep: defaults.sleep })).rejects.toBeInstanceOf(MergeResultPendingError);
    expect(defaults.calls.pr).toBe(9);
    // Ramped default: 1 s, 2 s, then 3 s, 21 s in all as before.
    expect(defaults.calls.sleeps).toEqual([1000, 2000, ...Array(6).fill(3000)]);
  });
  it("never accepts a test merge of another head, or a malformed one", async () => {
    for (const parents of [[BASE, "9".repeat(40)], [HEAD, BASE], [HEAD], [BASE], [BASE, HEAD, HEAD]]) {
      const g = gh([{ mergeable: true, merge_commit_sha: MERGE }], parents);
      await expect(resolveMergeResult(g.client, 5, HEAD, { sleep: g.sleep, attempts: 2 })).rejects.toBeInstanceOf(MergeResultPendingError);
    }
    const bad = gh([{ mergeable: true, merge_commit_sha: "main" }]);
    await expect(resolveMergeResult(bad.client, 5, HEAD, { sleep: bad.sleep, attempts: 2 })).rejects.toBeInstanceOf(MergeResultPendingError);
  });
  it("reports a conflict, a PR that is no longer open, and a head that moved", async () => {
    expect(await resolveMergeResult(gh([{ mergeable: false, merge_commit_sha: MERGE }]).client, 5, HEAD)).toEqual({ state: "conflict" });
    expect(await resolveMergeResult(gh([{ state: "closed", mergeable: null }]).client, 5, HEAD)).toEqual({ state: "closed" });
    await expect(resolveMergeResult(gh([{ head: "9".repeat(40), mergeable: true, merge_commit_sha: MERGE }]).client, 5, HEAD)).rejects.toThrow("PR head changed");
  });
});
