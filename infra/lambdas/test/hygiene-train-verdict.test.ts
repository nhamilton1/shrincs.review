// Merge-train verdict (ADR 5098): the merge-group gate for a batch's PRs, with no writes.
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { GithubPort, HygieneDeps, PrDetails, TaskApiPort } from "../hygiene/handler.ts";
import { isTrainVerdictRequest, MAX_TRAIN_VERDICT_PRS, TRAIN_VERDICT_PR_CONCURRENCY, trainVerdict, trainVerdictPrs, type TrainVerdictRequest } from "../hygiene/train-verdict.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const FORM = "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: FND-000010\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const MSG = "FND-000010 sec: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n";
const FINDING = "---\nid: FND-000010\ntitle: A short claim\nclaim: The bound is loose.\nfinding_type: sec\nclaimed_severity: low\npins:\n  - {pin: PIN-R4-bip, path: SHRINCS.md}\n---\nDetails.\n";
const HEAD = "b".repeat(40);

function fake(over: { pr?: Partial<PrDetails>; api?: Partial<TaskApiPort>; gh?: Partial<GithubPort> } = {}) {
  const writes: string[] = [];
  const pr: PrDetails = { number: 5, head_sha: HEAD, head_ref: "t/TASK-000001/7/FND-000010", title: "FND-000010 sec: a short claim summary", body: FORM, author_id: 42, author_login: "alice", changed_files: 1, ...over.pr };
  const github: GithubPort = {
    getPr: async () => pr,
    listCommits: async () => [{ sha: "c".repeat(40), message: MSG }],
    listFiles: async () => [{ path: "findings/FND-000010/finding.md", status: "added", bytes: 300 }],
    readFile: async (_sha, path) => (path === "findings/FND-000010/finding.md" ? FINDING : undefined),
    listApprovals: async () => [],
    prsForMergeGroup: async () => [5],
    isMaintainer: async () => false,
    postCheckRun: async () => void writes.push("check"),
    setLabels: async () => void writes.push("labels"),
    close: async () => void writes.push("close"),
    ...over.gh,
  };
  const api: TaskApiPort = {
    verifyLease: async () => ({ valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000010"] }),
    postEvent: async () => void writes.push("event"),
    person: async () => ({ tier: "T1", open_prs: 1 }),
    approvers: async () => [],
    ...over.api,
  };
  // The tree is the train's to check: a verdict must never reach validateTree.
  const deps: HygieneDeps = { policy, github, api, isQueueTip: async () => false, validateTree: async () => { throw new Error("tree validated"); }, repoUrl: "https://github.com/example/repo" };
  return { deps, writes };
}

describe("hygiene train.verdict (ADR 5098)", () => {
  it("passes an eligible PR without writing anything or validating a tree", async () => {
    const { deps, writes } = fake();
    expect(await trainVerdict(deps, [{ number: 5, head_sha: HEAD }])).toEqual({ verdicts: [{ number: 5, head_sha: HEAD, conclusion: "success", reasons: ["ok"] }] });
    expect(writes).toEqual([]);
  });

  it("fails a PR whose lease is no longer valid, as its merge group would", async () => {
    const { deps, writes } = fake({ api: { verifyLease: async () => ({ valid: false, reason: "expired", in_grace: false, kind: "area-review", reserved_ids: [] }) } });
    const [v] = (await trainVerdict(deps, [{ number: 5, head_sha: HEAD }])).verdicts;
    expect(v?.conclusion).toBe("failure");
    expect(v?.reasons.length).toBeGreaterThan(0);
    expect(writes).toEqual([]);
  });

  // 2026-12-25: 283 queued PRs failed here once their date-only `created` was two days old, and the train
  // closed them (PR 177794 passed at 18:05Z and was closed at 00:14Z on the same head).
  it("judges a new record's created date against when the PR was opened", async () => {
    const dated = FINDING.replace("---\nid: FND-000010\n", "---\nid: FND-000010\nauthors:\n  - 42\ncreated: 2026-12-22\n");
    const verdict = async (created_at?: string) => {
      const { deps } = fake({
        pr: { number: 177794, ...(created_at !== undefined ? { created_at } : {}) },
        gh: { readFile: async (_sha, path) => (path === "findings/FND-000010/finding.md" ? dated : undefined) },
      });
      const [v] = (await trainVerdict({ ...deps, nowMs: () => Date.parse("2026-12-25T00:14:00Z") }, [{ number: 177794, head_sha: HEAD }])).verdicts;
      return v;
    };
    expect(await verdict("2026-12-22T17:50:00Z")).toMatchObject({ conclusion: "success", reasons: ["ok"] });
    // Without the PR's opening time the evaluation time is the bound, as before.
    expect(await verdict()).toMatchObject({ conclusion: "failure", reasons: ["schema"] });
  });

  it("fails a PR whose head is not the one the train built", async () => {
    const { deps } = fake();
    expect((await trainVerdict(deps, [{ number: 5, head_sha: "a".repeat(40) }])).verdicts[0]).toMatchObject({ conclusion: "failure", reasons: ["head-moved"] });
  });

  it("answers unavailable, never success, when the PR cannot be read", async () => {
    const { deps } = fake({ gh: { getPr: async () => { throw new Error("502"); } } });
    expect((await trainVerdict(deps, [{ number: 5, head_sha: HEAD }])).verdicts[0]).toMatchObject({ conclusion: "unavailable" });
  });

  it("accepts only well-formed requests", () => {
    const req = (prs: unknown): TrainVerdictRequest => ({ kind: "train.verdict", delivery: "b1", repo: "example/repo", train: { prs } } as TrainVerdictRequest);
    expect(isTrainVerdictRequest(req([]))).toBe(true);
    expect(isTrainVerdictRequest({ kind: "pull_request.opened" })).toBe(false);
    expect(trainVerdictPrs(req([{ number: 5, head_sha: HEAD }]))).toEqual([{ number: 5, head_sha: HEAD }]);
    for (const bad of [[], [{ number: 5, head_sha: "x" }], [{ number: 0, head_sha: HEAD }], [{ number: 5, head_sha: HEAD }, { number: 5, head_sha: HEAD }],
      Array.from({ length: MAX_TRAIN_VERDICT_PRS + 1 }, (_, i) => ({ number: i + 1, head_sha: HEAD }))]) {
      expect(() => trainVerdictPrs(req(bad)), JSON.stringify(bad).slice(0, 40)).toThrow();
    }
  });

  it("bounds per-invocation PR evaluation concurrency to TRAIN_VERDICT_PR_CONCURRENCY", async () => {
    let inFlight = 0;
    let peak = 0;
    const { deps } = fake({
      gh: {
        getPr: async (n) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight--;
          return { number: n, head_sha: HEAD, head_ref: "t/TASK-000001/7/FND-000010", title: "FND-000010 sec: a short claim summary", body: FORM, author_id: 42, author_login: "alice", changed_files: 1 };
        },
      },
    });
    const batch = Array.from({ length: MAX_TRAIN_VERDICT_PRS }, (_, i) => ({ number: i + 1, head_sha: HEAD }));
    const res = await trainVerdict(deps, batch);
    expect(res.verdicts).toHaveLength(MAX_TRAIN_VERDICT_PRS);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(TRAIN_VERDICT_PR_CONCURRENCY);
  });
});
